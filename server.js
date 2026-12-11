require('dotenv').config();
const express = require('express');
const session = require('express-session');
const passport = require('passport');
const path = require('path');
const compression = require('compression');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');

const { initDatabase, getDb } = require('./db/database');
const { syncFromDrive } = require('./services/driveService');
const PgSessionStore = require('./services/sessionStore');
const webexService = require('./services/webexService');
const dubberService = require('./services/dubberService');
const rtCandidatesSync = require('./services/rtCandidatesSyncService');
const rtApiService = require('./services/rtApiReportService');
const leadAutoSignService = require('./services/leadAutoSignService');
const centreReactivationService = require('./services/centreReactivationService');
const centreOwnershipService = require('./services/centreOwnershipService');
const recordingTranscriptService = require('./services/recordingTranscriptService');
const acecqaSync = require('./services/acecqaSyncService');

const app = express();
const PORT = process.env.PORT || 3000;

app.set('trust proxy', 1);

// Security headers (X-Frame-Options, X-Content-Type-Options, HSTS,
// Referrer-Policy, etc. all come from helmet's defaults). CSP is hand-built
// rather than left default because the frontend is plain inline-<script>
// HTML with no build step — 'unsafe-inline' on script-src is a deliberate,
// known trade-off, not an oversight: a real nonce/hash-based policy would
// need every inline handler in views/*.html rewritten first. What this
// still buys us: frame-ancestors blocks clickjacking (the login page is the
// obvious target), object-src/base-uri close two classic injection
// sideChannels, and everything else is restricted to the small, real list
// of external hosts this app actually loads (Google Fonts, the DOMPurify
// CDN script, Mapbox GL JS for Smart Routing). COEP/CORP are turned off —
// their strict defaults block cross-origin font/tile loads from the hosts
// above and this app has no cross-origin isolation requirement to justify
// the breakage.
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      // esm.sh is where public/js/richEditor.js imports TipTap (the rich
      // text editor for articles/SOPs) as native ES modules — found by
      // actually exercising the admin panel with the CSP live, not by
      // grepping HTML for <script src>, since these are JS-level import
      // statements.
      scriptSrc: ["'self'", "'unsafe-inline'", 'https://cdn.jsdelivr.net', 'https://api.mapbox.com', 'https://esm.sh'],
      // helmet's own defaults set this to 'none', which would silently break
      // every onclick="..." (and similar) attribute in views/*.html — this
      // whole app is built on inline event-handler attributes. Must match
      // scriptSrc's 'unsafe-inline' trade-off, not the stricter default.
      scriptSrcAttr: ["'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com', 'https://api.mapbox.com'],
      fontSrc: ["'self'", 'https://fonts.gstatic.com'],
      imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
      connectSrc: ["'self'", 'https://api.mapbox.com', 'https://events.mapbox.com', 'https://*.tiles.mapbox.com'],
      workerSrc: ["'self'", 'blob:'],
      frameAncestors: ["'self'"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"]
    }
  },
  crossOriginEmbedderPolicy: false,
  crossOriginResourcePolicy: false
}));

// Login is the one endpoint an attacker can hammer without already holding
// a valid session — cap attempts per IP so credential stuffing/brute force
// costs real time instead of being free. Counts failed AND successful
// attempts the same way (simplest correct option); a legitimate user
// mistyping their password a few times in 15 minutes is not meaningfully
// affected by a 20-attempt window.
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many login attempts. Please wait a few minutes and try again.' }
});

// Skip compression for SSE (Ask AI streaming) — gzip buffers chunks until it
// has enough data to compress, which would turn the token-by-token typing
// effect into occasional large bursts instead of a smooth stream.
app.use(compression({
  filter: (req, res) => {
    if (String(res.getHeader('Content-Type')).includes('event-stream')) return false;
    return compression.filter(req, res);
  }
}));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

app.use(session({
  store: new PgSessionStore(),
  secret: process.env.SESSION_SECRET || 'rt-kb-change-this-secret',
  resave: false,
  saveUninitialized: false,
  cookie: {
    secure: process.env.NODE_ENV === 'production',
    // Explicit rather than relying on the browser's own unset-cookie
    // default — 'lax' still allows normal top-level navigation (clicking a
    // link into the app) while blocking the cookie from being sent on
    // cross-site requests a malicious page might trigger (CSRF).
    sameSite: 'lax',
    httpOnly: true,
    maxAge: 7 * 24 * 60 * 60 * 1000
  }
}));

require('./config/passport');
app.use(passport.initialize());
app.use(passport.session());
app.use(require('./services/userActivityService').middleware);
// Temporary password set by Joy: nothing but the change-password page until they pick their own.
app.use((req, res, next) => {
  if (!req.user || !req.user.must_change_password) return next();
  if (req.path.startsWith('/auth/') || req.path === '/change-password.html' || /\.(css|js|png|svg|ico|woff2?)$/.test(req.path)) return next();
  if (req.path.startsWith('/api/')) return res.status(403).json({ error: 'Please set a new password first.' });
  return res.redirect('/change-password.html');
});

// `index: false` matters here, not just cosmetically — without it,
// express.static auto-serves public/index.html for GET '/' itself, before
// the request ever reaches the guardRoute-protected app.get('/') below,
// which would silently defeat the entire app's authentication check. The
// three authenticated page shells (index/admin/article) deliberately live
// outside public/, in views/, and are only ever served via guardRoute()'s
// own res.sendFile below — never through this static mount.
// no-store on the manifest specifically (2026-09-02, same "still shows RT
// Partner" chase as wfpGuard's own no-store above) — it's small and rarely
// changes, exactly the kind of response a cache holds onto longest, and
// it's one of the couple of places the OS's "Add to Home Screen" naming
// could plausibly be reading from. Registered before the static mount so
// it wins; everything else under public/wfp/ (icons, sw.js) is unaffected.
// Build id for open tabs to notice a new deploy (public/js/autoUpdate.js).
// Changes on every Railway deploy/restart; tells nothing else.
const BUILD_ID = process.env.RAILWAY_DEPLOYMENT_ID || String(Date.now());
app.get('/api/build-version', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ build: BUILD_ID });
});
app.get('/wfp/manifest.json', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'public', 'wfp', 'manifest.json'));
});
// Public, unauthenticated documentation pages — needed as the "Application
// privacy policy link"/"Application Terms of Service link" on the Google
// Cloud OAuth consent screen (required there to switch the Calendar Sync
// OAuth client from Internal to External/Testing), and just genuinely
// useful for HeartBeat to have regardless. Deliberately plain static HTML,
// no auth check — Google's own servers need to be able to fetch these.
app.get('/documentation/privacy-policy', (req, res) => {
  res.sendFile(path.join(__dirname, 'views', 'documentation-privacy-policy.html'));
});
app.get('/documentation/terms-of-service', (req, res) => {
  res.sendFile(path.join(__dirname, 'views', 'documentation-terms-of-service.html'));
});
// Public "Create my first booking" confirm page, opened by every Journey 1 email
// button (Liam, 16 Nov 2026). See services/firstBookingRequestService.js.
app.get('/first-booking', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'views', 'first-booking.html'));
});
{
  const rateLimit = require('express-rate-limit');
  const fbLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: true });
  app.post('/api/public/first-booking', fbLimiter, express.json({ limit: '4kb' }), async (req, res) => {
    try { res.json(await require('./services/firstBookingRequestService').createRequest(req.body || {})); }
    catch (err) { console.error('First booking request failed:', err.message); res.status(500).json({ error: 'failed' }); }
  });
}

// Educator Texts: Customer.io's inbound-SMS automation posts each reply here.
// The path secret is derived from SESSION_SECRET (services/educatorTextService.js).
{
  const rateLimit = require('express-rate-limit');
  const smsLimiter = rateLimit({ windowMs: 60 * 1000, limit: 120, standardHeaders: true });
  app.post('/api/public/sms-inbound/:secret', smsLimiter, express.json({ limit: '16kb' }), async (req, res) => {
    const svc = require('./services/educatorTextService');
    if (req.params.secret !== svc.inboundSecret()) return res.status(404).json({ error: 'Not found' });
    try {
      const b = req.body || {};
      const id = await svc.recordInbound({ customerId: b.customer_id || b.id, from: b.from, body: b.body });
      res.json({ ok: true, id });
    } catch (err) { console.error('SMS inbound failed:', err.message); res.status(500).json({ error: 'failed' }); }
  });
}

// CSS/JS get 'no-cache' (not 'no-store') — every load still revalidates
// with the server (a fast 304 when unchanged), but a real style.css/app.js
// change is picked up on the very next normal reload instead of silently
// serving a stale cached copy until the user thinks to hard-refresh.
// Real live bug (Joy, 2026-09-13): a shipped CSS change was confirmed live
// on the server (curled directly) but her browser kept rendering the old
// styling — no explicit Cache-Control here left the browser free to reuse
// its own default heuristic caching instead of checking back in.
app.use(express.static(path.join(__dirname, 'public'), {
  index: false,
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.css') || filePath.endsWith('.js')) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  }
}));

app.use('/auth/login', loginLimiter);
app.use('/auth/setup-password', loginLimiter);
app.use('/auth', require('./routes/auth'));
// JobAdder's registered "Authorized redirect URI" for this application is
// fixed at /auth/jobadder/callback — mounted under the same /auth prefix
// as HeartBeat's own login OAuth for that reason, even though this is a
// completely different kind of OAuth (granting HeartBeat server-to-server
// access to JobAdder data, not logging a person into HeartBeat itself).
// routes/auth.js above has no /jobadder route of its own, so requests fall
// through to this router untouched — order here matters for that reason.
app.use('/auth/jobadder', require('./routes/jobadderOAuth'));
app.use('/auth/webex-contacts', require('./routes/webexContacts'));
app.use('/sms-approval', require('./routes/smsApproval'));
app.use('/api/articles', require('./routes/articles'));
app.use('/api/admin', require('./routes/admin'));
app.use('/api/sources', require('./routes/sources'));
app.use('/api/faq', require('./routes/faq'));
app.use('/api/calls', require('./routes/calls'));
app.use('/api/team', require('./routes/team'));
app.use('/api/notifications', require('./routes/notifications'));
app.use('/api/workforce', require('./routes/workforce'));
app.use('/api/training', require('./routes/training'));
app.use('/api/projects', require('./routes/projects'));
app.use('/api/meetings', require('./routes/meetings'));
app.use('/api/leave-requests', require('./routes/leaveRequests'));
app.use('/api/timesheets', require('./routes/timesheets'));
app.use('/api/payslips', require('./routes/payslips'));
app.use('/api/ideas', require('./routes/ideas'));
app.use('/api/leads', require('./routes/leads'));
app.use('/api/centres', require('./routes/centres'));
app.use('/api/first-shift', require('./routes/firstShift'));
app.use('/api/uniforms', require('./routes/uniforms'));
app.use('/api/academy', require('./routes/academy'));
// QR Code Educator Recruitment (Liam, 13 Oct 2026): public landing-page form + Operations view.
app.use('/api/public/qr-referrals', require('./routes/qrReferrals').publicRouter);
app.use('/api/first-booking-free', require('./routes/firstBookingFree'));
app.use('/api/signed-contracts', require('./routes/signedContracts'));
app.use('/api/terms-of-business', require('./routes/termsOfBusiness'));
app.use('/api/educator-texts', require('./routes/educatorTexts'));
app.use('/api/wfp-reports', require('./routes/wfpReports'));
app.use('/api/rto-lookup', require('./routes/rtoLookup'));
app.use('/api/lead-quality', require('./routes/leadQuality'));
// RT data health (28 Oct): RT's new API key returns slimmed records. Screens use
// this to show an honest banner instead of misleading zeros.
app.get('/api/rt-data-health', async (req, res) => {
  if (!req.user) return res.status(401).json({ error: 'Not signed in' });
  try { res.json(await require('./services/rtDataHealthService').check()); } catch (err) { res.status(500).json({ error: err.message }); }
});
// OSHC-ready / DoFoodSafely (services/oshcReadyService.js) — staff only, read-only.
app.get('/api/oshc-ready', async (req, res) => {
  if (!req.user || !['admin', 'super_admin', 'qa_view'].includes(req.user.role)) return res.status(403).json({ error: 'Not allowed' });
  try {
    const all = await require('./services/oshcReadyService').list();
    const st = String(req.query.state || '').toUpperCase();
    const inState = all.filter(p => !st || st === 'ALL' || p.state === st);
    const counts = { active: inState.length, hasDfs: inState.filter(p => p.hasDfs).length, dfsValid: inState.filter(p => p.dfsValid).length, oshcReady: inState.filter(p => p.oshcReady).length };
    const show = String(req.query.show || 'ready');
    const people = show === 'ready' ? inState.filter(p => p.oshcReady) : show === 'missing' ? inState.filter(p => !p.hasDfs) : show === 'gap' ? inState.filter(p => p.dfsValid && !p.compliant) : inState.filter(p => p.hasDfs);
    res.json({ counts, people });
  } catch (err) { res.status(500).json({ error: err.message }); }
});
// Customer.io journeys dashboard (services/cioJourneyReportService.js) — Joy only for now.
app.get('/api/cio-journeys', async (req, res) => {
  if (!req.user || req.user.role !== 'super_admin') return res.status(404).json({ error: 'Not found' });
  try { res.json(await require('./services/cioJourneyReportService').latest({ refresh: req.query.refresh === '1' })); }
  catch (err) { res.status(500).json({ error: err.message }); }
});
app.get('/api/cio-journeys/history', async (req, res) => {
  if (!req.user || req.user.role !== 'super_admin') return res.status(404).json({ error: 'Not found' });
  try { res.json(await require('./services/cioJourneyReportService').history()); }
  catch (err) { res.status(500).json({ error: err.message }); }
});
app.get('/api/cio-journeys/people', async (req, res) => {
  if (!req.user || req.user.role !== 'super_admin') return res.status(404).json({ error: 'Not found' });
  const q = k => String(req.query[k] || '').slice(0, 20);
  try { res.json(await require('./services/cioJourneyReportService').people({ metric: q('metric'), w: q('w'), segment: q('segment'), campaign: q('campaign'), action: q('action') })); }
  catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});
app.post('/api/cio-journeys/report/test', async (req, res) => {
  if (!req.user || req.user.role !== 'super_admin') return res.status(404).json({ error: 'Not found' });
  try { res.json(await require('./services/cioJourneyReportService').runDailyReport({ force: true, to: [req.user.email] })); }
  catch (err) { res.status(500).json({ error: err.message }); }
});
// SMS report (services/smsReportService.js), super_admin: preview the numbers, or send the DM now.
app.get('/api/sms-report', async (req, res) => {
  if (!req.user || req.user.role !== 'super_admin') return res.status(404).json({ error: 'Not found' });
  try { const d = await require('./services/smsReportService').build(); res.json({ ...d, text: require('./services/smsReportService').reportText(d) }); }
  catch (err) { res.status(500).json({ error: err.message }); }
});
app.post('/api/sms-report/test', async (req, res) => {
  if (!req.user || req.user.role !== 'super_admin') return res.status(404).json({ error: 'Not found' });
  try { res.json(await require('./services/smsReportService').runDailyReport({ force: true })); }
  catch (err) { res.status(500).json({ error: err.message }); }
});
// Read-only probe of Customer.io App API campaign paths (super_admin), for checking response shapes.
app.get('/api/cio-journeys/probe', async (req, res) => {
  if (!req.user || req.user.role !== 'super_admin') return res.status(404).json({ error: 'Not found' });
  const p = String(req.query.path || '');
  if (!/^\/v1\/campaigns(\/[\w/]*)?$/.test(p)) return res.status(400).json({ error: 'Only /v1/campaigns paths' });
  const { path, ...params } = req.query;
  try { res.json(await require('./services/cioJourneyReportService')._get(p, params)); }
  catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});
// Weekly security report (services/securityReportService.js) — Joy only.
app.get('/api/security-reports', async (req, res) => {
  if (!req.user || req.user.role !== 'super_admin') return res.status(404).json({ error: 'Not found' });
  try { res.json((await getDb().execute({ sql: 'SELECT id, period_start, period_end, generated_at, data FROM security_reports ORDER BY period_start DESC LIMIT 26', args: [] })).rows); }
  catch (err) { res.status(500).json({ error: err.message }); }
});
app.post('/api/security-reports/generate', async (req, res) => {
  if (!req.user || req.user.role !== 'super_admin') return res.status(404).json({ error: 'Not found' });
  try { res.json(await require('./services/securityReportService').generateAndSave(undefined, { createTask: false })); }
  catch (err) { res.status(500).json({ error: err.message }); }
});
app.put('/api/security-reports/keys/:keyName', async (req, res) => {
  if (!req.user || req.user.role !== 'super_admin') return res.status(404).json({ error: 'Not found' });
  const d = String((req.body || {}).lastRotatedOn || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return res.status(400).json({ error: 'Date must be YYYY-MM-DD' });
  try {
    await getDb().execute({ sql: `INSERT INTO key_rotation_schedule (key_name, last_rotated_on, cycle_days, note, updated_by) VALUES (?,?,?,?,?)
      ON CONFLICT (key_name) DO UPDATE SET last_rotated_on = excluded.last_rotated_on, cycle_days = excluded.cycle_days, note = 'Confirmed by ' || excluded.updated_by, updated_by = excluded.updated_by, updated_at = now()`,
      args: [req.params.keyName.slice(0, 80), d, Number(req.body.cycleDays) || 30, null, req.user.email] });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.use('/api/qr-referrals/familiar', require('./routes/qrReferrals').familiarRouter);
app.use('/api/qr-referrals', require('./routes/qrReferrals').router);
app.use('/api/centre-ownership', require('./routes/centreOwnership'));
app.use('/api/educators', require('./routes/educators'));
app.use('/api/micropods', require('./routes/micropods'));
app.use('/api/reports', require('./routes/reports'));
app.use('/api/route-planner', require('./routes/routePlanner'));
app.use('/api/document-checker', require('./routes/documentChecker'));
app.use('/api/vevo-check', require('./routes/vevoCheck'));
app.use('/api/vic-wwcc-export', require('./routes/vicWwccExport'));
app.use('/api/data-accuracy-check', require('./routes/dataAccuracyCheck'));
app.use('/api/outreach-lists', require('./routes/outreachLists'));
app.use('/api/tasks', require('./routes/tasks'));
app.use('/api/jobadder', require('./routes/jobadderCandidates'));
app.use('/api/onboarding-beta', require('./routes/onboardingBeta'));
// MCP Custom Connector — /mcp uses its own bearer-token auth (see
// routes/mcp.js), not the session cookie every other route above relies
// on; /api/mcp-tokens is the ordinary session-authenticated Settings UI
// for generating/revoking those tokens.
app.use('/mcp', require('./routes/mcp'));
app.use('/api/mcp-tokens', require('./routes/mcpTokens'));
app.use('/api/qld-applicants', require('./routes/qldApplicants'));
// OAuth discovery/authorize/token/register for the Custom Connector flow
// above — root-mounted, not under /mcp, since /.well-known/... is
// origin-scoped and /authorize|/token|/register are conventionally
// root-level too. See routes/mcpOAuth.js's header comment.
app.use('/', require('./routes/mcpOAuth'));

// 'qa_view' gets into the admin panel shell — the panel itself then hides
// everything except the small set of sections that role is scoped to
// (articles, FAQ management, call quality), enforced both client-side and
// on every underlying API route.
function guardRoute(req, res, file, adminOnly = false) {
  // Preserves wherever this link actually pointed (2026-09-02 — traced
  // from "Liam wasn't logged in, the /wfp link asked him to sign in, and
  // he ended up somewhere other than /wfp") — login.html already knows
  // how to honor a ?returnTo= (built for the MCP OAuth flow), this just
  // hadn't been wired up here yet. Without it, every not-yet-logged-in
  // recipient of ANY shared link (a /wfp link, a Task's Copy Link, a
  // Calibration Copy Link) loses that destination the moment they have
  // to log in first, landing on the plain homepage instead — from there
  // an admin like Liam naturally clicks into /admin (the only nav path
  // they have to "get anywhere"), which is unrestricted, and looks
  // exactly like "he could see everything" even though nothing about the
  // actual /wfp restriction was ever broken.
  if (!req.isAuthenticated()) return res.redirect(`/login.html?returnTo=${encodeURIComponent(req.originalUrl)}`);
  if (adminOnly && !['admin', 'super_admin', 'qa_view', 'workforce_partner'].includes(req.user.role)) {
    return res.status(403).sendFile(path.join(__dirname, 'public', '403.html'));
  }
  // These three page shells live in views/, not public/, specifically so
  // they can never be reached by a direct static-file request that skips
  // this auth check (see the express.static comment above).
  res.sendFile(path.join(__dirname, 'views', file));
}

// Safety net: an unwrapped `await` in a route handler that rejects becomes
// an unhandled rejection, not a caught Express error — without this, Node
// terminates the whole process (and every other in-flight request) over one
// bad request instead of just failing that request.
process.on('unhandledRejection', (err) => {
  console.error('Unhandled promise rejection:', err);
});

// A workforce_partner-role account has no real use for the full HeartBeat
// homepage — landing there was the actual bug Joy flagged (2026-09-01):
// "/" should go straight to their focused view instead. Points at /wfp,
// not /partners — same restricted content either way (see wfpGuard's own
// comment), but /wfp is also the installable PWA, so this is where the
// "Add to Home Screen" prompt actually shows up. Only touches the
// workforce_partner role itself — admin/super_admin still get the full
// homepage at "/" even though they can also visit /wfp or /partners
// directly, and a plain user with just can_use_wfp_pwa was never sent
// here via role anyway (they land on "/" as a normal 'user' account,
// same as before — this redirect is keyed off role, not the grant).
// One link for "open this centre" in emails and Slack (23 Nov 2026): phones open
// the centre in the /wfp app, everything else in Desktop's Centre 360. Logged-out
// clicks go through login and come back here (returnTo).
app.get('/go/centre/:key', (req, res) => {
  if (!req.isAuthenticated()) return res.redirect(`/login.html?returnTo=${encodeURIComponent(req.originalUrl)}`);
  const key = encodeURIComponent(req.params.key);
  const mobile = /Mobi|Android|iPhone|iPad|iPod/i.test(req.get('user-agent') || '');
  res.redirect(mobile && req.user.wfp_label ? `/wfp?openCentre=${key}` : `/admin?openCentre=${key}`);
});

app.get('/', (req, res) => {
  // Phones go to the /wfp app; a laptop/desktop gets the full Desktop view (Gwen, 9 Nov).
  // A task link (/?tab=tasks&task=…, from emails and Slack) stays here so the task
  // opens; redirecting dropped it, so Workforce Partners landed on a generic page.
  if (req.isAuthenticated() && req.user.role === 'workforce_partner' && !req.query.task) {
    return res.redirect(/Mobi|Android|iPhone|iPad|iPod/i.test(req.get('user-agent') || '') ? '/wfp' : '/admin');
  }
  guardRoute(req, res, 'index.html');
});
app.get('/article', (req, res) => guardRoute(req, res, 'article.html'));
// Onboarding Quick Links (Joy's task "HB | Onboarding Quick Links", 23 Oct): one page for the onboarding team.
app.get('/onboarding-links', (req, res) => guardRoute(req, res, 'onboarding-links.html'));
app.get('/api/onboarding-links/articles', async (req, res) => {
  if (!req.isAuthenticated()) return res.status(401).json({ error: 'Not signed in' });
  try {
    const rows = (await getDb().execute({ sql: "SELECT id, title FROM articles WHERE published = true AND category = 'Onboarding' ORDER BY title", args: [] })).rows;
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.get('/admin', (req, res) => guardRoute(req, res, 'admin.html', true));
app.get('/admin/*', (req, res) => guardRoute(req, res, 'admin.html', true));

// /allapp (Joy, 2026-09-01) — a plain additional alias for the exact same
// full admin panel /admin already serves (same file, same guard) — /admin
// itself keeps working unchanged, nothing existing breaks. Exists purely
// so "the complete app, everything" has its own memorable URL to
// contrast with /partners below (the new narrow Workforce-Partners-only
// view of this same file).
app.get('/allapp', (req, res) => guardRoute(req, res, 'admin.html', true));
app.get('/allapp/*', (req, res) => guardRoute(req, res, 'admin.html', true));

// /partners — the SAME admin.html file as /admin (not a separate view to
// build/maintain), restricted client-side to just the Workforce Partners
// nav group (WFP Dashboard, Leads, My Centres, Micropods, Smart Routing —
// see admin.html's IS_PARTNERS_VIEW/PARTNERS_VIEW_SECTIONS). The
// distinction is which route the request came in on, not a different
// file or a different auth rule — same guard as /admin/allapp.
app.get('/partners', (req, res) => guardRoute(req, res, 'admin.html', true));
app.get('/partners/*', (req, res) => guardRoute(req, res, 'admin.html', true));

// Workforce Partner PWA (Aug 26 meeting; repointed at admin.html 2026-09-02
// — Joy: "/wfp should be the same as /partners... standalone installable").
// Same session cookie as everywhere else (no separate login/token scheme).
// Serves the exact same file as /partners (restricted client-side to the
// Workforce Partners nav group — see admin.html's IS_PARTNERS_VIEW/
// PARTNERS_VIEW_SECTIONS) rather than the earlier standalone views/wfp.html
// shell, which this replaces — that file and its own /api/centres/
// :key/snapshot, /api/educators/* endpoints are unused now but left in
// place rather than deleted outright. Access is /partners' own four-role
// check, PLUS (this route only) a plain 'user' account Joy granted
// can_use_wfp_pwa to — matches requirePwaAccess (middleware/
// authMiddleware.js), the same check routes/centres.js/educators.js use to
// gate the APIs the My Centres section actually calls; Leads/Micropods/
// Smart Routing's own routes don't extend that same grant yet (pre-
// existing — qa_view has the identical gap at /partners today), so a
// can_use_wfp_pwa-only account can open this shell and use My Centres, but
// would 403 on those three sections until that's extended too. Static
// assets under public/wfp/ (manifest, service worker, icons) are already
// reachable via the express.static mount above — nothing in them is
// sensitive — only the app shell itself needs the auth check.
function wfpGuard(req, res) {
  // See guardRoute's own comment on this same returnTo fix — this is the
  // exact route Liam's link was for.
  if (!req.isAuthenticated()) return res.redirect(`/login.html?returnTo=${encodeURIComponent(req.originalUrl)}`);
  const hasAccess = ['admin', 'super_admin', 'qa_view', 'workforce_partner'].includes(req.user.role) || req.user.can_use_wfp_pwa;
  if (!hasAccess) return res.status(403).sendFile(path.join(__dirname, 'public', '403.html'));
  // Explicit no-store (2026-09-02, chasing the "still shows RT Partner"
  // report) — res.sendFile sets Last-Modified/ETag by default but no
  // Cache-Control, which is enough for Safari/an intermediate cache to
  // hold onto a stale copy of this document rather than always
  // revalidating. Ruling that out entirely; the real suspected culprit is
  // the service worker (see public/wfp/sw.js's own v3 comment), this is
  // just cheap, unconditional insurance alongside it.
  res.set('Cache-Control', 'no-store');
  // 2026-09-03: repointed from admin.html (the desktop panel, restricted
  // to 5 sections via IS_PARTNERS_VIEW but otherwise the same dense
  // desktop-table UI) to wfp.html — a genuinely separate, purpose-built
  // mobile shell (Today/Leads/My Centres/Educators), previously dormant.
  // /admin, /partners, /allapp are untouched, still on admin.html — only
  // this one route's target changed.
  res.sendFile(path.join(__dirname, 'views', 'wfp.html'));
}
// Sales Academy (Joy, 10 Dec 2026): any signed-in team member.
// Sales Academy: Joy (super_admin) plus Sophia and Liam for now (11 Dec 2026).
const ACADEMY_EMAILS = ['sophia@rawtalent.com.au', 'liam@rawtalent.com.au'];
app.get('/academy', (req, res) => {
  if (req.isAuthenticated && req.isAuthenticated() && !(req.user.role === 'super_admin' || ACADEMY_EMAILS.includes(String(req.user.email || '').toLowerCase()))) return res.redirect('/');
  guardRoute(req, res, 'academy.html');
});
app.get('/academy/content.js', (req, res) => {
  if (!req.isAuthenticated()) return res.status(401).end();
  res.set('Cache-Control', 'no-store');
  res.type('application/javascript').sendFile(path.join(__dirname, 'views', 'academy-content.js'));
});
app.get('/wfp', wfpGuard);
app.get('/wfp/*', wfpGuard);

// Short "Copy Link" URLs for Tasks — resolves a code minted by
// routes/tasks.js's POST /:id/short-link and redirects to the real
// ?tab=tasks&task=<uuid> deep link. Same auth requirement as every other
// page here; an unknown code (its task was deleted, or it was just made
// up) 404s in plain text rather than redirecting into a broken task view.
app.get('/t/:code', async (req, res) => {
  // Same returnTo fix as guardRoute/wfpGuard — a Task's own Copy Link had
  // the identical gap (whoever wasn't already logged in lost the task
  // link the moment they had to sign in first).
  if (!req.isAuthenticated()) return res.redirect(`/login.html?returnTo=${encodeURIComponent(req.originalUrl)}`);
  try {
    const result = await getDb().execute({ sql: 'SELECT task_id FROM task_short_links WHERE code = ?', args: [req.params.code] });
    const row = result.rows[0];
    if (!row) return res.status(404).send('This link is invalid or has expired.');
    res.redirect(`/?tab=tasks&task=${row.task_id}`);
  } catch (err) {
    res.status(500).send('Something went wrong loading this link.');
  }
});

const RT_CANDIDATES_SYNC_TZ = 'Australia/Melbourne';
async function maybeRunNightlyCandidatesSync() {
  const state = await rtCandidatesSync.getSyncState();
  if (rtCandidatesSync.isSyncRunning(state)) return;

  const nowMelbourne = new Date(new Date().toLocaleString('en-US', { timeZone: RT_CANDIDATES_SYNC_TZ }));
  // Daytime refresh (Joy, 5 Nov 2026: a once-a-night copy left statuses up to a day
  // behind RT Portal). Every 2 hours 8am-8pm Melbourne, a plain re-sync only; the
  // slower one-by-one gap fill and the nightly reports stay in the 2am run below.
  const hour = nowMelbourne.getHours();
  if (hour >= 8 && hour <= 20 && hour % 2 === 0) {
    if (state?.started_at && Date.now() - new Date(state.started_at).getTime() < 90 * 60 * 1000) return;
    console.log('Starting daytime RT candidates sync…');
    try {
      const { count, durationMs, startedAt } = await rtCandidatesSync.syncAllCandidates('daytime');
      console.log(`Daytime RT candidates sync complete — ${count} candidates in ${Math.round(durationMs / 1000)}s.`);
      await rtCandidatesSync.refreshSkippedPipeline(startedAt).catch(err => console.error('RT skipped-pipeline refresh failed:', err.message));
    } catch (err) { console.error('Daytime RT candidates sync failed:', err.message); }
    return;
  }
  if (nowMelbourne.getHours() !== 2) return; // only inside the 2-3am Melbourne window

  const lastRunDay = state?.started_at
    ? new Date(new Date(state.started_at).toLocaleString('en-US', { timeZone: RT_CANDIDATES_SYNC_TZ })).toDateString()
    : null;
  if (lastRunDay === nowMelbourne.toDateString()) return; // already ran today

  console.log('Starting nightly RT candidates sync…');
  try {
    const { count, durationMs } = await rtCandidatesSync.syncAllCandidates('schedule');
    console.log(`Nightly RT candidates sync complete — ${count} candidates in ${Math.round(durationMs / 1000)}s.`);
    // Then re-fetch, one by one, everyone RT's paged list skipped (see refreshStaleCandidates).
    await rtCandidatesSync.refreshStaleCandidates().catch(err => console.error('RT stale candidate refresh failed:', err.message));
    // Compliance safeguards: nightly snapshot + overnight-change alert (services/complianceSafeguardService.js).
    await require('./services/complianceSafeguardService').runNightly().catch(err => console.error('Compliance snapshot failed:', err.message));
    // Customer.io onboarding bridge while RT omits obStatus (read-only; skips itself once RT is back).
    await require('./services/cioOnboardingBridgeService').sync().catch(err => console.error('Customer.io onboarding bridge failed:', err.message));
    // Alert Joy once if RT restores missing fields or starts sending sensitive ones.
    await require('./services/rtDataHealthService').check({ fresh: true }).catch(err => console.error('RT data health check failed:', err.message));
  } catch (err) {
    console.error('Nightly RT candidates sync failed:', err.message);
  }
}

// ACECQA's approved-qualifications list changes rarely (a training package
// getting added/removed is a slow, infrequent real-world event, unlike RT's
// candidate pool which changes by the hour) — weekly, not nightly, is
// plenty fresh while running the browser-automation sync far less often
// than it would need to. Same 2-3am Melbourne window and same
// already-ran-today-style guard as the RT sync, just gated to Mondays too.
async function maybeRunWeeklyAcecqaSync() {
  const state = await acecqaSync.getSyncState();
  if (acecqaSync.isSyncRunning(state)) return;

  const nowMelbourne = new Date(new Date().toLocaleString('en-US', { timeZone: RT_CANDIDATES_SYNC_TZ }));
  if (nowMelbourne.getDay() !== 1) return; // Monday only
  if (nowMelbourne.getHours() !== 2) return; // only inside the 2-3am Melbourne window

  const lastRunDay = state?.started_at
    ? new Date(new Date(state.started_at).toLocaleString('en-US', { timeZone: RT_CANDIDATES_SYNC_TZ })).toDateString()
    : null;
  if (lastRunDay === nowMelbourne.toDateString()) return; // already ran today

  console.log('Starting weekly ACECQA qualifications sync…');
  try {
    const { rowCount, durationMs } = await acecqaSync.syncFromAcecqaLive('schedule');
    console.log(`Weekly ACECQA sync complete — ${rowCount} qualifications in ${Math.round(durationMs / 1000)}s.`);
  } catch (err) {
    console.error('Weekly ACECQA sync failed:', err.message);
  }
}

async function start() {
  await initDatabase();
  // A deploy restart kills any RT candidates sync mid-way; its "running" row would
  // otherwise block the next syncs (and the SMS Refresh button) for 20 minutes.
  require('./db/database').getDb().execute(`UPDATE rt_candidates_sync_state SET status = 'failed', finished_at = now(), error_message = 'Interrupted by a server restart' WHERE id = 1 AND status = 'running'`)
    .catch(err => console.error('RT sync state reset failed:', err.message));
  if (process.env.GOOGLE_SERVICE_ACCOUNT_KEY && process.env.DRIVE_FOLDER_ID) {
    syncFromDrive().catch(err => console.error('Drive sync error:', err.message));
  }
  // 6pm Melbourne: Joy's daily Slack DM of tracked (external) users' HeartBeat activity.
  let activityDay = null;
  setInterval(() => {
    const now = new Date();
    const h = +new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Melbourne', hour: 'numeric', hourCycle: 'h23' }).format(now);
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Melbourne' }).format(now);
    if (h === 18 && activityDay !== day) { activityDay = day; require('./services/userActivityService').dailyReport().catch(err => console.error('Activity report error:', err.message)); }
  }, 5 * 60 * 1000);
  // 5am Melbourne: open today's "HeartBeat Tasks for today" thread in #daily-check-in.
  setInterval(() => {
    const h = +new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Melbourne', hour: 'numeric', hourCycle: 'h23' }).format(new Date());
    if (h === 5) require('./services/slackService').dailyThreadTs().catch(err => console.error('Daily Slack thread error:', err.message));
  }, 5 * 60 * 1000);
  // Centre owner attributes on Customer.io profiles (10 Nov 2026): once per Melbourne day, first run 3 min after boot.
  let ownerSyncDay = null;
  const ownerSync = () => {
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Melbourne' }).format(new Date());
    if (ownerSyncDay === day) return;
    ownerSyncDay = day;
    require('./services/firstBookingFreeService').syncAllOwnerAttributes()
      .then(r => console.log('Customer.io owner sync:', JSON.stringify(r))).catch(err => console.error('Owner sync error:', err.message));
  };
  // Webex caller ID contacts (Joy, 25 Nov 2026): once a day after 2am Melbourne.
  let wxContactsDay = null;
  setInterval(() => {
    const now = new Date();
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Melbourne' }).format(now);
    const h = +new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Melbourne', hour: 'numeric', hourCycle: 'h23' }).format(now);
    if (h < 2 || wxContactsDay === day) return;
    wxContactsDay = day;
    const wxc = require('./services/webexContactsService');
    wxc.sync()
      .then(r => r && console.log('Webex contacts sync:', JSON.stringify(r))).catch(err => console.error('Webex contacts sync error:', err.message));
  }, 15 * 60 * 1000);
  setTimeout(ownerSync, 3 * 60 * 1000);
  setInterval(ownerSync, 60 * 60 * 1000);
  // initDatabase() only clears expired sessions on boot — keep sweeping
  // periodically too, since a process can run for weeks between deploys.
  setInterval(() => {
    getDb().execute({ sql: 'DELETE FROM sessions WHERE expires IS NOT NULL AND expires < ?', args: [Date.now()] })
      .catch(err => console.error('Session cleanup error:', err.message));
  }, 6 * 60 * 60 * 1000);
  // Agent status "since" timestamps used to only update while someone had the
  // Workforce Queue tab open and polling — with nobody watching for hours,
  // "time in status" effectively just meant "since I opened this page,"
  // which isn't a reliable duration. Polling here independently of any
  // browser session means the DB always reflects the real transition time.
  if (webexService.isConfigured()) {
    webexService.getAgentStatuses().catch(err => console.error('Webex agent status poll error:', err.message));
    setInterval(() => {
      webexService.getAgentStatuses().catch(err => console.error('Webex agent status poll error:', err.message));
    }, 20 * 1000);
    // Call History (CDRs) used to only refresh when an admin clicked "Sync
    // Calls Now" — fine for the Workforce Management Dashboard's own
    // reporting, but the Workforce Queue's "last call" direction indicator
    // needs this reasonably fresh on its own, not stale by however long
    // since someone last opened that admin page. syncCallHistory is
    // incremental (only pulls new records since last sync), so polling it
    // every 5 minutes is cheap.
    webexService.syncCallHistory('auto-sync').catch(err => console.error('Webex CDR auto-sync error:', err.message));
    setInterval(() => {
      webexService.syncCallHistory('auto-sync').catch(err => console.error('Webex CDR auto-sync error:', err.message));
    }, 5 * 60 * 1000);
  }
  // Call Quality Evaluator's "Sync Calls Now" is manual-only again — the
  // 15-minute background auto-sync introduced glitches for evaluators
  // actively grading a call (a mid-session refetch landing under them).
  // Reverted; the manual button (routes/calls.js) is unaffected.
  if (rtApiService.isConfigured()) {
    // First-ever boot (or a wiped cache) would otherwise show an empty
    // Candidates list until the next 2am window — bootstrap it once
    // immediately instead. Steady-state deploys/restarts skip this (cache
    // already has rows) so redeploying never triggers an unwanted extra
    // sync outside the nightly schedule.
    getDb().execute('SELECT count(*) AS n FROM rt_candidates_cache').then(r => {
      if (Number(r.rows[0].n) === 0) {
        console.log('RT candidates cache is empty — running an initial sync…');
        rtCandidatesSync.syncAllCandidates('initial-bootstrap').catch(err => console.error('Initial RT candidates sync error:', err.message));
      }
    }).catch(err => console.error('RT candidates cache check error:', err.message));

    // Checked every 30 min rather than computing a precise next-run delay —
    // simpler, and self-correcting across a redeploy or a missed tick,
    // which a one-shot setTimeout-until-2am wouldn't be. Runs once per
    // Melbourne calendar day, inside the 2-3am window, gated on the sync
    // job's own started_at so a restart mid-window can't double-trigger it.
    setInterval(() => {
      maybeRunNightlyCandidatesSync().catch(err => console.error('Nightly RT candidates sync check error:', err.message));
    }, 30 * 60 * 1000);

    // Catches a lead the moment its centre actually gets created in RT
    // (a Workforce Partner converting it) instead of waiting on someone to
    // remember to flip Profile Created by hand. Runs once on boot too, not
    // just the interval, so a deploy doesn't leave a same-day conversion
    // waiting up to 15 minutes for the first tick.
    const runLeadAutoSignCheck = () => leadAutoSignService.checkAndAutoSignLeads()
      .then(({ checked, signed }) => { if (signed) console.log(`Lead auto-sign: ${signed} of ${checked} pending leads matched a newly-created RT centre.`); })
      .catch(err => console.error('Lead auto-sign check error:', err.message));
    runLeadAutoSignCheck();
    setInterval(runLeadAutoSignCheck, 15 * 60 * 1000);

    // WFP attribution model's reactivation rule (2026-09-21) — see
    // centreReactivationService's own header comment for the full
    // reasoning. Reuses routes/centres.js's already-cached
    // centres+bookings pull (same 5-minute cache Today/My Centres/
    // Micropods already share), so this costs nothing extra on RT; only
    // real work is the DB reads/writes, which is why 15 minutes (same
    // cadence as lead auto-sign) is cheap enough here too.
    const runCentreReactivationCheck = () => centreReactivationService.detectAndCreditReactivations()
      .then(({ detected, credited }) => { if (detected) console.log(`Centre reactivation check: ${credited} of ${detected} dormant-centre reactivations credited to a partner.`); })
      .catch(err => console.error('Centre reactivation check error:', err.message));
    runCentreReactivationCheck();
    setInterval(runCentreReactivationCheck, 15 * 60 * 1000);

    // WFP attribution model's network-expansion rule (2026-10-07) — see
    // centreOwnershipService's header. Runs after the reactivation check on
    // the same cadence and the same cached centres/bookings pull; only ever
    // fills a centre with no owner.
    const runNetworkExpansionCheck = () => centreOwnershipService.applyNetworkExpansion()
      .then(({ credits, conflicts, applied }) => {
        if (applied) console.log(`Network expansion: ${applied} centre(s) credited to the partner who converted their network.`);
        if (conflicts.length) console.log(`Network expansion: ${conflicts.length} network(s) skipped — more than one partner has converted a centre there.`);
      })
      .catch(err => console.error('Network expansion check error:', err.message));
    setTimeout(runNetworkExpansionCheck, 60 * 1000);
    setInterval(runNetworkExpansionCheck, 15 * 60 * 1000);

    // Stored transcripts for partner voice notes (2026-10-12) — see
    // recordingTranscriptService's header. Picks up any audio recording that
    // has no transcript yet, a few at a time.
    const runRecordingTranscripts = () => recordingTranscriptService.transcribePending(5)
      .then(({ done, failed }) => { if (done || failed) console.log(`Recording transcripts: ${done} stored, ${failed} failed.`); })
      // Then pull industry insights from any newly transcribed recordings (WFP Performance → Call Analysis and Insights).
      .then(() => require('./services/voiceInsightsService').analysePending(10))
      .catch(err => console.error('Recording transcript job error:', err.message));
    setTimeout(runRecordingTranscripts, 90 * 1000);
    // QR referral $100 welcome bonus: create a Payroll task once an eligible
    // educator has accepted their first shift (services/qrBonusService.js).
    const runQrBonusCheck = () => require('./services/qrBonusService').processActivations()
      .then(({ activated, tasks }) => { if (activated || tasks) console.log(`QR referrals: ${activated} newly active, ${tasks} partner follow-up task(s).`); })
      .then(() => require('./services/qrBonusService').createBonusTasks())
      .then(({ created }) => { if (created) console.log(`QR welcome bonus: ${created} payroll task(s) created.`); })
      .then(() => require('./services/firstBookingFreeService').processFirstBookings())
      .then(({ tasks }) => { if (tasks) console.log(`First booking free: ${tasks} task(s) created for accounts.`); })
      .then(() => require('./services/dormantService').retryPendingSignals())
      .then(() => require('./services/leadJourneyService').retryPending())
      // Centre service type (0 ECEC / 1 OSHC / 2 Both) onto the Customer.io Centre object; only changes are sent.
      .then(() => require('./services/centreServiceTypeSync').syncCentreServiceTypes())
      .then(r => { if (r && r.sent) console.log(`Centre service type: ${r.sent} centre(s) updated in Customer.io.`); })
      .catch(err => console.error('QR welcome bonus check error:', err.message));
    setTimeout(runQrBonusCheck, 3 * 60 * 1000);
    // Micropods: build the educator points once at start-up and every 50 min,
    // so nobody waits on a cold 10–30s build (routes/micropods.js).
    // Fetch RT centres + bookings straight away after a restart (about 30s from RT),
    // so the first person to open Lead Wash, My Centres or the map after a deploy
    // isn't the one who waits for it. After this, stale-while-refresh keeps it warm.
    require('./routes/centres').getCentresAndBookings().catch(err => console.error('Boot bookings warm-up failed:', err.message));
    setTimeout(() => require('./routes/micropods').warmMicropods(), 60 * 1000);
    // Weekly/monthly WFP report (Mondays 8am → last week; the 1st 8am → last month) and the
    // Monday Bot activity summary for Joy. Checked every 20 min; each only runs once per period.
    let lastBotSummaryDay = null;
    setInterval(async () => {
      try {
        const avail = await require('./services/availableEducatorsService').runWeekly();
        if (avail) console.log('Available-educators weekly run:', JSON.stringify(avail));
        const sec = await require('./services/securityReportService').runScheduled();
        if (sec) console.log(`Security report generated for ${sec.periodStart}–${sec.periodEnd}.`);
        const done = await require('./services/wfpReportService').runScheduled();
        if (done.length) console.log('WFP report generated:', done.join(', '));
        const parts = Object.fromEntries(new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Melbourne', weekday: 'short', hour: 'numeric', hour12: false, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date()).map(p => [p.type, p.value]));
        const today = `${parts.year}-${parts.month}-${parts.day}`;
        if (parts.weekday === 'Mon' && Number(parts.hour) === 8 && lastBotSummaryDay !== today) {
          const already = (await getDb().execute({ sql: "SELECT 1 FROM tasks WHERE created_by_name = 'Auto — Bot activity' AND created_at > now() - interval '20 hours'", args: [] })).rows.length;
          lastBotSummaryDay = today;
          if (!already) await require('./services/complianceSafeguardService').weeklyBotActivity();
        }
      } catch (err) { console.error('Scheduled report error:', err.message); }
    }, 20 * 60 * 1000);
    setInterval(() => require('./routes/micropods').warmMicropods(), 50 * 60 * 1000);
    setInterval(runQrBonusCheck, 3 * 60 * 60 * 1000);
    // First booking alert (Liam + Sophia, 11 Nov 2026): owner email + Slack, Ops post,
    // morning-after call task once filled (services/firstBookingAlertService.js).
    const runFirstBookingAlerts = () => require('./services/firstBookingAlertService').run()
      .then(r => { if (r && (r.created || r.filled || r.dead || r.baseline || (r.followUps && (r.followUps.done || r.followUps.reminded || r.followUps.escalated)))) console.log('First booking alerts:', JSON.stringify(r)); });
    setTimeout(runFirstBookingAlerts, 2 * 60 * 1000);
    // One-off (17 Nov 2026): delete the test 'Elevation' first booking request post from #daily-check-in.
    setTimeout(() => require('./services/firstBookingRequestService').cleanupTestPost(), 45 * 1000);
    setInterval(runFirstBookingAlerts, 10 * 60 * 1000);
    // Customer.io journeys daily report (Joy, 1 Dec 2026): Slack DM from 8am Melbourne, once a day.
    const runJourneyReport = () => require('./services/cioJourneyReportService').runDailyReport()
      .then(r => { if (r && r.sent) console.log('Journey report:', JSON.stringify(r)); })
      .catch(err => console.error('Journey report error:', err.message));
    setInterval(runJourneyReport, 15 * 60 * 1000);
    // SMS (Joy, 3 Dec 2026, after replies silently failed 25 Nov–3 Dec): a failed reply
    // webhook in Customer.io DMs Joy within 15 min; EOD SMS report from 6pm Melbourne.
    const runSmsChecks = () => {
      const sms = require('./services/smsReportService');
      sms.checkReplies().then(r => { if (r && r.new) console.log('SMS reply check:', JSON.stringify(r)); }).catch(err => console.error('SMS reply check error:', err.message));
      sms.runDailyReport().then(r => { if (r && r.sent) console.log('SMS report:', JSON.stringify(r)); }).catch(err => console.error('SMS report error:', err.message));
    };
    setTimeout(runSmsChecks, 3 * 60 * 1000);
    setInterval(runSmsChecks, 15 * 60 * 1000);
    // JobAdder keep-alive (17 Nov 2026): refresh the token at least daily so it can't expire unused.
    const runJobAdderKeepAlive = () => require('./services/jobAdderService').keepAlive()
      .then(r => { if (r !== 'fresh' && r !== 'not_configured') console.log('JobAdder keep-alive:', r); })
      .catch(err => console.error('JobAdder keep-alive error:', err.message));
    setTimeout(runJobAdderKeepAlive, 5 * 60 * 1000);
    setInterval(runJobAdderKeepAlive, 6 * 60 * 60 * 1000);
    setInterval(runRecordingTranscripts, 10 * 60 * 1000);

    // Warm routes/centres.js's shared centres+bookings cache on boot, not
    // just on first request — reported live 2026-09-11 as "Today's still
    // slow on initial load" even after the stale-while-revalidate fix
    // (routes/centres.js's getCentresAndBookings): SWR only helps once
    // something has been fetched at least once since the process started —
    // it does nothing for the genuinely cold state right after a deploy
    // restart, which is exactly when someone opening /wfp's Today tab is
    // most likely to land (confirmed cold cost ~13s, see
    // getCentresAndBookings's own comment). Same "run once on boot, don't
    // make a redeploy wait on it" shape as the RT candidates bootstrap
    // just above — by the time a real request needs this, the fetch
    // is usually already done or at least already in flight instead of
    // starting from zero.
    require('./routes/centres').getCentresAndBookings()
      .catch(err => console.error('Centres/bookings cache warm-up error:', err.message));
  }

  // Independent of rtApiService.isConfigured() above — the Document
  // Checker's ACECQA cross-check needs none of RT's own credentials, only
  // Playwright + this app's own DB, so it shouldn't silently never schedule
  // itself in an environment where RT happens not to be configured.
  getDb().execute('SELECT count(*) AS n FROM acecqa_approved_qualifications').then(r => {
    if (Number(r.rows[0].n) === 0) {
      console.log('ACECQA qualifications table is empty — running an initial sync…');
      acecqaSync.syncFromAcecqaLive('initial-bootstrap').catch(err => console.error('Initial ACECQA sync error:', err.message));
    }
  }).catch(err => console.error('ACECQA table check error:', err.message));
  setInterval(() => {
    maybeRunWeeklyAcecqaSync().catch(err => console.error('Weekly ACECQA sync check error:', err.message));
  }, 30 * 60 * 1000);

  require('./services/educatorTextService').startWorker();
  app.listen(PORT, () => {
    console.log(`\n🚀 RawTalent Knowledge Base → http://localhost:${PORT}`);
    console.log(`   Admin: ${process.env.ADMIN_EMAIL || 'joy@rawtalent.com.au'}\n`);
  });
}

start().catch(err => { console.error('Startup failed:', err); process.exit(1); });
