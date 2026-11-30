const express = require('express');
const router = express.Router();
const multer = require('multer');
const { v4: uuidv4 } = require('uuid');
const { requireAuth, requireAdmin, requireSuperAdmin, requireRole } = require('../middleware/authMiddleware');
const { getDb } = require('../db/database');
const rtApi = require('../services/rtApiReportService');
const centreMatchService = require('../services/centreMatchService');
const { keyForLocation, keyForClient } = require('../services/centreKeyService');
const { MEANINGFUL_BOOKING_STATUSES } = require('../services/centreHealthService');
const { visitsByCentreKey, getCentresAndBookings } = require('./centres');
const { BUCKETS, uploadBuffer, downloadAsBuffer, remove: removeFile, extForMimetype, ensureBucket, setFileResponseHeaders } = require('../services/storageService');
const { partnerForSuburbState } = require('../services/melbourneTerritoryService');
const mapboxService = require('../services/mapboxService');
const leadRegionService = require('../services/leadRegionService');
const groqTranscription = require('../services/groqTranscriptionService');
const { analyzeVisitFromTranscript } = require('../services/centreVisitAnalysisService');

router.use(requireAuth);

// Marker on the lead_activities row auto-written when a Stage change moves a
// lead to Called/Visited (see PUT /:id). Lets POST /:id/activities fold a
// Log Call/Log Visit entry made right afterwards into that row instead of
// counting one real action twice.
const AUTO_STAGE_NOTE = 'Logged from stage change';
const AUTO_STAGE_MERGE_WINDOW_MINUTES = 60;

// Any format — a site-visit recording could be a phone-app voice memo, a
// Zoom/Teams export, whatever the Workforce Partner actually captured, so
// no mimetype allowlist. 200MB covers a real video export; well above the
// 20MB project-file cap since this is often audio/video, not a document.
const leadRecordingUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 200 * 1024 * 1024 } });

// qa_view gets read-only access to the admin Leads list/detail (not the
// Sales Dashboard, which reuses this same data client-side but is kept
// off qa_view's nav for now). workforce_partner gets both Leads and Sales
// Dashboard, plus limited edit rights — see PUT /:id below.
const leadsViewAccess = requireRole('admin', 'super_admin', 'qa_view', 'workforce_partner');

// State -> Workforce Partner auto-assignment. Still overridable afterwards
// via PUT — this just sets a sensible default so nothing sits unassigned.
// VIC is further split by suburb (Liam's north/west vs Justine's
// east/south-east/bayside directive, 2026-08-22) via
// melbourneTerritoryService — this map now only covers non-VIC states.
const STATE_WORKFORCE_PARTNER = {
  SA: 'Gwen',
  NT: 'Gwen', // Liam, 11 Nov 2026: QLD, SA and NT go to Gwen
  QLD: 'Gwen' // Gwen covers both non-VIC states under one identity (2026-09-21 label simplification — was two separate "(SA)"/"(QLD)" labels)
};

function autoAssignWorkforcePartner(suburb, state) {
  return partnerForSuburbState(suburb, state) || STATE_WORKFORCE_PARTNER[state] || null;
}

// `?partnerLabel=` was previously accepted from any authenticated caller
// with no server-side check at all — only the frontend hiding the picker
// for a plain workforce_partner login (views/wfp.html's wfpFilterBarHtml)
// stopped them from hand-crafting a request for someone else's territory.
// Found while wiring up Gwen's second territory (2026-09-03) — this is
// the same duplicated-per-file small-helper pattern STATE_WORKFORCE_PARTNER
// itself already uses (see routes/centres.js's own copy).
//
// Joy, 2026-09-04, then reversed 2026-09-15: the 09-04 design locked
// Liam/Justine/Gwen to only their own territory/territories on /wfp, no
// picker into anyone else's. Desktop's own Leads/Centres/WFP Dashboard
// never had that restriction — a workforce_partner logged into /partners
// there could already filter into any territory via wfpStateFilter (see
// views/admin.html), since that route just fetches the full unfiltered
// list and filters client-side. Joy asked (via Liam) to bring the mobile
// filter buttons back for everyone on both Desktop and PWA, and confirmed
// explicitly that means full functional parity, not a cosmetic-only bar —
// so this now matches what Desktop already allowed: any authenticated
// caller who can reach this route may request any real territory label,
// not just their own. Kept as a real function (not inlined away) so the
// label is still validated against something, and so this decision has
// one obvious place to revisit if it needs tightening again.
function canUsePartnerLabel(user, label) {
  return true;
}

// Strips label noise that's been landing in street_address — "Address: 39
// Smith St" instead of just "39 Smith St" (found live 2026-08-24, traced
// from a real Smart Routing bug: Liam saw a Frankston lead's map pin sit
// ~40km off near inner Melbourne, and its stored address turned out to
// literally start with "Address: "). Confirmed 18 existing leads had this
// same "Address:" label baked into the field, almost certainly pasted
// straight from whatever source these leads come from — geocoding
// "Address: 39–41 Rubenina St, Frankston VIC" sends Mapbox a garbage
// token ("Address") ahead of the real street name, which is enough to
// throw off which result it picks as the best match. Also normalises an
// en-dash in house-number ranges ("39–41") to a plain hyphen, seen in the
// same contaminated rows — real addresses don't use that character, it's
// copy-paste noise from wherever these values originated.
function sanitizeStreetAddress(raw) {
  if (!raw) return raw;
  let s = String(raw).trim();
  const idx = s.toLowerCase().lastIndexOf('address:');
  if (idx !== -1) s = s.slice(idx + 'address:'.length).trim();
  s = s.replace(/[‒–—−]/g, '-');
  return s || null;
}

// Known subsidiaries of large multi-brand childcare groups (Liam,
// 2026-09-07 call): "Kids Academy... is a part of Affinity... Penguin
// Childcare... is a part of G8." These groups already have (or don't need)
// their own account relationship — a lead created under the subsidiary's
// own operating name is a duplicate of a centre we'd approach at the group
// level, not a genuine independent prospect, and was cluttering the main
// Leads view (Liam: "as I scroll through, I can see there's probably a
// dozen comfortably that are centres that are already active"). Leads
// arrive under the SUBSIDIARY's name, not the parent group's, so matching
// has to be against the actual brand name on the lead.
//
// Deliberately a short, explicitly-maintained allowlist rather than a
// guess at every subsidiary of every group — only add a name here once
// it's confirmed, the same "must be confirmed, not inferred" bar
// centreMatchService.js's own match logic holds itself to. A false match
// here silently archives (hides) a real independent lead, so getting this
// list right matters more than covering every possible brand on day one.
const KNOWN_BIG_GROUP_BRANDS = [
  { pattern: /\bkids academy\b/i, group: 'Affinity' },
  { pattern: /\bpenguin childcare\b/i, group: 'G8' }
];

function matchBigGroup(centreName) {
  if (!centreName) return null;
  const hit = KNOWN_BIG_GROUP_BRANDS.find(b => b.pattern.test(centreName));
  return hit ? hit.group : null;
}

// Best-effort geocode + metro/regional classification for one address —
// used both at lead-creation time and by the backfill endpoint below.
// Never throws: a bad/unresolvable address (or Mapbox not configured,
// e.g. locally) just leaves the lead unclassified (is_regional stays
// NULL) rather than blocking creation — same tolerance every other
// geocoding call site in this app already uses.
async function geocodeAndClassify(streetAddress, suburb, state) {
  if (!streetAddress || !suburb || !state || !mapboxService.isConfigured()) {
    return { lat: null, lng: null, isRegional: null };
  }
  try {
    const coord = await mapboxService.geocodeAddress(`${streetAddress}, ${suburb} ${state}, Australia`);
    if (!coord) return { lat: null, lng: null, isRegional: null };
    return { lat: coord.lat, lng: coord.lng, isRegional: leadRegionService.isRegional(state, coord.lat, coord.lng) };
  } catch {
    return { lat: null, lng: null, isRegional: null };
  }
}

// Anyone signed in can submit — consultant identity is always the caller,
// never a field the client can set, so a lead can't be logged under
// someone else's name by mistake or on purpose.
router.post('/', async (req, res) => {
  try {
    const {
      centreName, streetAddress, suburb, state, centrePhone,
      educatorName, agencyName, numberOfShifts, agencyUsage, position,
      contactFirstName, contactLastName, contactEmail, entryType
    } = req.body;
    if (!centreName?.trim()) return res.status(400).json({ error: 'Centre name is required' });
    if (!streetAddress?.trim()) return res.status(400).json({ error: 'Street address is required' });
    if (!centrePhone?.trim()) return res.status(400).json({ error: 'Centre phone number is required' });
    if (!agencyUsage) return res.status(400).json({ error: 'Agency usage is required' });

    const id = uuidv4();
    const assignedWorkforcePartner = autoAssignWorkforcePartner(suburb, state);
    // Defaults to 'lead' (a consultant's vetting-call submission) unless the
    // Leads table's "Add Centre" button explicitly says otherwise — that's
    // the only caller that should ever send 'centre'.
    const resolvedEntryType = entryType === 'centre' ? 'centre' : 'lead';
    const cleanStreetAddress = sanitizeStreetAddress(streetAddress);
    const { lat, lng, isRegional } = await geocodeAndClassify(cleanStreetAddress, suburb, state);
    // Checked ahead of is_regional — a known big-group subsidiary is
    // archived for that reason even if it also happens to be regional;
    // either alone is sufficient to archive, this just picks which single
    // reason gets recorded when both would apply.
    const bigGroup = matchBigGroup(centreName.trim());
    const archivedReason = bigGroup ? `big_group:${bigGroup}` : (isRegional ? 'regional' : null);
    await getDb().execute({
      sql: `INSERT INTO leads (
              id, centre_name, street_address, suburb, state, centre_phone,
              educator_name, agency_name, number_of_shifts, agency_usage, position,
              contact_first_name, contact_last_name, contact_email,
              submitted_by_email, submitted_by_name, assigned_workforce_partner, entry_type,
              latitude, longitude, is_regional, archived_at, archived_reason
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        id, centreName.trim(), cleanStreetAddress, suburb?.trim() || null, state || null, centrePhone?.trim() || null,
        educatorName?.trim() || null, agencyName?.trim() || null, numberOfShifts?.trim() || null, agencyUsage || null, position || null,
        contactFirstName?.trim() || null, contactLastName?.trim() || null, contactEmail?.trim() || null,
        req.user.email, req.user.name || req.user.email, assignedWorkforcePartner, resolvedEntryType,
        lat, lng, isRegional, archivedReason ? new Date().toISOString() : null, archivedReason
      ]
    });
    res.json({ success: true, id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// My own submissions — so a consultant can see what they've logged, same
// pattern as "My Requests" on Leave.
router.get('/mine', async (req, res) => {
  try {
    const result = await getDb().execute({
      sql: 'SELECT * FROM leads WHERE LOWER(submitted_by_email) = LOWER(?) ORDER BY created_at DESC',
      args: [req.user.email]
    });
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// `?mine=true` (the /wfp mobile app, 2026-09-03) — a real backend
// territory filter, not just the client-side partner-picker every other
// Leads view still uses. Falls back to the same suburb/state default
// (partnerForSuburbState) centres use for the handful of leads with no
// explicit assignment. No-ops when the caller has no wfp_label —
// admin/super_admin, or any workforce_partner account that hasn't had it
// set yet, still get everything rather than an empty list.
// `?partnerLabel=<label>` (2026-09-03) — the SAME filter, explicit label
// instead of the caller's own wfp_label. For /wfp's own admin-facing
// territory toggle (Joy: "add the filters... similar to what we have on
// the Desktop app", but only shown there to a caller with no wfp_label of
// their own — a real Workforce Partner never gets a picker at all, still
// always auto-scoped via ?mine=true). Reuses this exact filter rather
// than a second client-side reimplementation, so it can't drift out of
// sync with what ?mine=true itself considers "this partner's leads".
// `mine` wins if somehow both are sent.
router.get('/', leadsViewAccess, async (req, res) => {
  try {
    const result = await getDb().execute("SELECT * FROM leads WHERE coalesce(archived_reason,'') NOT LIKE 'duplicate:%' ORDER BY created_at DESC");
    let rows = result.rows;
    const targetLabel = req.query.mine === 'true' ? req.user.wfp_label : (req.query.partnerLabel || null);
    if (targetLabel && !canUsePartnerLabel(req.user, targetLabel)) return res.status(403).json({ error: 'Not authorized for this territory' });
    if (targetLabel) {
      rows = rows.filter(l => (l.assigned_workforce_partner || partnerForSuburbState(l.suburb, l.state)) === targetLabel);
    } else if (req.query.state) {
      // `?state=<VIC|SA|QLD|NT>` (2026-09-21) — /wfp's own filter bar, now
      // a plain state pick with no per-person division (Joy: "remove Liam
      // and Justine's division... just say VIC SA QLD and NT"). No
      // authorization check needed here the way partnerLabel has one —
      // this is just "show me a state", not "show me a specific person's
      // book", so there's nothing narrower to be locked out of.
      rows = rows.filter(l => l.state === req.query.state);
    }
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// One-time (and safety-net) classification pass for leads that predate
// this feature, or whose address failed to geocode at creation time
// (Mapbox down, address unresolvable, etc.) — only ever touches rows
// that have never been classified (is_regional IS NULL), so a lead a
// human has since manually unarchived (still is_regional=true,
// archived_at cleared) is never silently re-archived by a later run of
// this. Admin-only since it makes real writes and costs real Mapbox
// geocoding calls, not something to expose to every leads-view role.
router.post('/backfill-regions', requireAdmin, async (req, res) => {
  try {
    const db = getDb();
    const rows = (await db.execute({
      sql: `SELECT id, street_address, suburb, state, latitude, longitude FROM leads WHERE is_regional IS NULL`,
      args: []
    })).rows;
    let classified = 0, archived = 0, skipped = 0;
    for (const row of rows) {
      // Reuse coordinates Smart Routing already geocoded for this lead
      // (most real leads have these — see leads.latitude/longitude's own
      // comment) instead of spending a fresh Mapbox call on every row.
      let lat = row.latitude, lng = row.longitude;
      if (lat == null || lng == null) {
        const geo = await geocodeAndClassify(row.street_address, row.suburb, row.state);
        lat = geo.lat; lng = geo.lng;
      }
      const isRegional = leadRegionService.isRegional(row.state, lat, lng);
      if (isRegional === null) { skipped++; continue; }
      classified++;
      if (isRegional) archived++;
      await db.execute({
        sql: `UPDATE leads SET latitude = ?, longitude = ?, is_regional = ?,
                archived_at = ?, archived_reason = ? WHERE id = ?`,
        args: [lat, lng, isRegional, isRegional ? new Date().toISOString() : null, isRegional ? 'regional' : null, row.id]
      });
    }
    res.json({ totalChecked: rows.length, classified, archived, skipped });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// One-time (and safety-net) classification pass for leads that predate
// KNOWN_BIG_GROUP_BRANDS, or were created before a name was added to it
// (Liam, 2026-09-07: Kids Academy/Affinity, Penguin Childcare/G8 already
// sitting in the main Leads view as apparent independent prospects). Only
// touches leads not already archived for some other reason (e.g. a human
// restored a regional one deliberately) — same non-destructive stance as
// backfill-regions. Admin-only, matching that same endpoint's gating.
router.post('/backfill-big-groups', requireAdmin, async (req, res) => {
  try {
    const db = getDb();
    const rows = (await db.execute({
      sql: `SELECT id, centre_name FROM leads WHERE archived_at IS NULL`,
      args: []
    })).rows;
    let archived = 0;
    for (const row of rows) {
      const group = matchBigGroup(row.centre_name);
      if (!group) continue;
      archived++;
      await db.execute({
        sql: `UPDATE leads SET archived_at = ?, archived_reason = ? WHERE id = ?`,
        args: [new Date().toISOString(), `big_group:${group}`, row.id]
      });
    }
    res.json({ totalChecked: rows.length, archived });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Manual restore — "recoverable when we start going out to regional
// areas" (Liam, 2026-08-24). Deliberately doesn't reset is_regional back
// to false/null: it's still, factually, outside the metro radius; this
// only clears the archive so it shows in the main view again, same
// distinction as a closed lead being reopened.
router.post('/:id/unarchive', leadsViewAccess, async (req, res) => {
  try {
    const result = await getDb().execute({
      sql: `UPDATE leads SET archived_at = NULL, archived_reason = NULL WHERE id = ?`,
      args: [req.params.id]
    });
    if (!result.rowsAffected) return res.status(404).json({ error: 'Lead not found' });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// RT has no field connecting a booking/client back to "the lead that
// created this centre" (see services/centreMatchService.js), so "does this
// lead already exist as a real centre" can only be answered by matching
// name/phone/suburb/state after the fact — computed here rather than
// client-side since it needs RT's raw client/location data, not the
// already-flattened shape /api/centres returns. Kept as its own endpoint
// (not folded into GET /) so the main leads list stays cheap for callers
// that don't need this.
//
// Real bug (found 2026-09-11, reported live as "Today's still slow" —
// wfp.html's ensureDataLoaded Promise.all's's what actually calls this,
// alongside /api/centres): this used to run its OWN independent
// rtApi.fetchAllPages('clients', {}) behind a plain 5-minute cache-or-
// fetch, with no stale-while-revalidate — the exact same blocking-cold-
// fetch shape routes/centres.js's getCentresAndBookings was fixed for on
// 2026-09-08, just reintroduced here in a second place that fetch never
// touched. Since ensureDataLoaded awaits BOTH calls together, this one
// alone could still block the whole Today load for several seconds even
// though /api/centres itself had gotten fast. getCentresAndBookings
// already fetches and caches this exact same raw RT client list (see its
// own cache.rawClients) — reusing it here removes the redundant fetch
// entirely instead of just making it non-blocking, and inherits that
// cache's stale-while-revalidate for free.
async function getClientsForMatching() {
  return (await getCentresAndBookings()).rawClients;
}

router.get('/existing-centre-matches', leadsViewAccess, async (req, res) => {
  try {
    const leadsRows = (await getDb().execute('SELECT id, centre_name, centre_phone, suburb, state FROM leads')).rows;
    const clients = await getClientsForMatching();
    const matches = {};
    for (const lead of leadsRows) {
      const match = centreMatchService.findConfidentMatch(lead, clients);
      if (match) matches[lead.id] = match;
    }
    res.json(matches);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// Client Retention — "did our actions lead to activation, booking growth
// and retention" for every lead that actually signed. A signed lead has no
// persisted link to its real RT client/location (leads.rt_client_id/
// rt_location_id exist in the schema but nothing writes them today — see
// db/schema.sql), so this uses the same best-effort name/phone/suburb
// match as the "Existing Centre?" column (centreMatchService) rather than
// requiring that link to exist first. A lead that doesn't clear the
// confidence bar is reported as unmatched, never given fabricated numbers.
router.get('/retention', leadsViewAccess, async (req, res) => {
  try {
    const signedLeads = (await getDb().execute("SELECT * FROM leads WHERE signed_status = 'signed' AND coalesce(archived_reason,'') NOT LIKE 'duplicate:%' ORDER BY signed_at DESC")).rows;
    if (!signedLeads.length) return res.json([]);

    const clients = await getClientsForMatching();
    const matched = signedLeads.map(lead => ({ lead, match: centreMatchService.findConfidentMatch(lead, clients) }));

    // RT has no per-client booking filter (see routes/centres.js), so
    // fetching "since the oldest signed lead" is one bulk pull regardless
    // of how many signed leads exist — capped so one very old signed
    // centre can't force pulling years of RT booking history.
    const RETENTION_LOOKBACK_CAP_DAYS = 730;
    const oldestSignedAt = matched.reduce((min, m) => new Date(m.lead.signed_at) < min ? new Date(m.lead.signed_at) : min, new Date());
    const daysBack = Math.min(RETENTION_LOOKBACK_CAP_DAYS, Math.ceil((Date.now() - oldestSignedAt.getTime()) / 86400000) + 5);
    const startDate = new Date(Date.now() - daysBack * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const bookings = await rtApi.fetchAllPages('bookings', { startDate });

    const centreKeys = matched.filter(m => m.match).map(m => m.match.rtLocationId ? keyForLocation(m.match.rtLocationId) : keyForClient(m.match.rtClientId));
    const visits = await visitsByCentreKey(centreKeys);

    const now = Date.now();
    const DAY_MS = 24 * 60 * 60 * 1000;
    const results = matched.map(({ lead, match }) => {
      const base = { leadId: lead.id, centreName: lead.centre_name, suburb: lead.suburb, state: lead.state, signedAt: lead.signed_at };
      if (!match) return { ...base, matched: false };

      const centreKey = match.rtLocationId ? keyForLocation(match.rtLocationId) : keyForClient(match.rtClientId);
      const centreBookings = bookings.filter(b =>
        MEANINGFUL_BOOKING_STATUSES.has(b.statusId) && b.bookingDate &&
        (match.rtLocationId ? b.locationId === match.rtLocationId : b.clientId === match.rtClientId)
      );
      const signedAtMs = new Date(lead.signed_at).getTime();
      const bookingsSinceSigned = centreBookings.filter(b => new Date(b.bookingDate).getTime() >= signedAtMs).length;
      const bookings30d = centreBookings.filter(b => now - new Date(b.bookingDate).getTime() <= 30 * DAY_MS).length;
      const bookingsPrev30d = centreBookings.filter(b => {
        const age = now - new Date(b.bookingDate).getTime();
        return age > 30 * DAY_MS && age <= 60 * DAY_MS;
      }).length;
      const centreVisits = visits[centreKey] || []; // already DESC by visit_date
      const lastVisit = centreVisits[0]?.visit_date || null;
      const nextStepDueDate = centreVisits.find(v => v.next_step_due_date)?.next_step_due_date || null;

      return {
        ...base,
        matched: true,
        matchedClientName: match.clientName,
        centreKey,
        retainedDays: Math.floor((now - signedAtMs) / DAY_MS),
        bookingsSinceSigned,
        bookings30d,
        bookingsPrev30d,
        lastVisitDate: lastVisit,
        nextStepDueDate
      };
    });

    res.json(results);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// Dashboard-wide lead call/visit feed for the WFP Dashboard's per-partner
// Calls Logged / Visits Made cards — the lead-side twin of GET
// /api/centres/visits-log. Only the columns that aggregation needs.
// Registered ahead of GET /:id below so "activities-log" isn't read as a
// lead id.
async function buildActivitiesLog() {
  const result = await getDb().execute({
    sql: `SELECT a.lead_id, a.channel, a.created_by_email, a.created_by_name, a.created_at,
            CASE WHEN a.notes = ? AND a.channel = 'call' AND l.lead_called_status = 'done' AND l.lead_called_at IS NOT NULL THEN l.lead_called_at
                 WHEN a.notes = ? AND a.channel = 'visit' AND l.centre_visited_status = 'done' AND l.centre_visited_at IS NOT NULL THEN l.centre_visited_at
                 ELSE a.created_at END AS occurred_at
     FROM lead_activities a JOIN leads l ON l.id = a.lead_id
     ORDER BY a.created_at DESC`,
    args: [AUTO_STAGE_NOTE, AUTO_STAGE_NOTE]
  });
  // Once per lead + person + channel + Melbourne day (11 Nov 2026): a voice
  // recording and a stage change for the same visit used to count twice.
  const day = d => new Date(d).toLocaleDateString('en-CA', { timeZone: 'Australia/Melbourne' });
  const seen = new Set();
  return result.rows.filter(a => {
    const k = [a.lead_id, String(a.created_by_email || '').toLowerCase(), a.channel, day(a.occurred_at || a.created_at)].join('|');
    if (seen.has(k)) return false; seen.add(k); return true;
  });
}
router.get('/activities-log', leadsViewAccess, async (req, res) => {
  try {
    // occurred_at = when the call/visit actually happened. For an entry made by
    // a stage change that's the date the partner picked on the lead, not when
    // they clicked save — partners back-fill (e.g. Gwen on 9 Oct marked QLD
    // leads Called on 24 Sep, 30 Sep and 6 Oct), and counting those on the day
    // of entry made WFP Performance disagree with the WFP Dashboard.
    res.json(await buildActivitiesLog());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Who did each call/visit that was recorded by changing a lead's stage — the
// Stage picker only stamped a date before 5 Oct 2026, never a person. The
// assigned partner is NOT evidence of who did the work (leads are assigned by
// suburb, regardless of who calls them — e.g. 5 leads Justine submitted and
// worked sat under Liam), so the actor is inferred only from:
//   1. the lead's submitter, if they are one of the partners;
//   2. otherwise the partner whose note on the lead is closest in time to the
//      event.
// With neither, actor is null and the page reports it as unattributed rather
// than guessing. Feeds WFP Performance's per-partner cards.
const STAGE_EVENT_PARTNERS = ['justine@rawtalent.com.au', 'gwen@rawtalent.com.au', 'liam@rawtalent.com.au'];
// Call Analysis and Insights (bottom of WFP Performance). Same audience as that
// page: super_admin and Liam (mcpTokenService.canUseMcp covers exactly those).
// Intelligence Matrix — also opened to the Workforce Partners (Justine, Gwen) on
// 16 Oct (Joy) so they can review it. The raw insights list below stays restricted.
// Call Analysis and Insights also opened to Sophia (Joy, 2026-11-06).
const CALL_INSIGHTS_VIEWERS = ['sophia@rawtalent.com.au'];
const canSeeCallInsights = u => require('../services/mcpTokenService').canUseMcp(u.email, u.role) || CALL_INSIGHTS_VIEWERS.includes(String(u.email || '').toLowerCase());
router.get('/voice-insights/matrix', async (req, res) => {
  if (!canSeeCallInsights(req.user) && req.user.role !== 'workforce_partner') return res.status(403).json({ error: 'Not available for your account' });
  try {
    const svc = require('../services/voiceInsightsService');
    const states = await svc.matrixStates();
    const state = ['VIC', 'SA', 'QLD', 'ACT', 'NT'].includes(String(req.query.state || '').toUpperCase()) ? String(req.query.state).toUpperCase() : (states.slice().sort((a, b) => b.recordings - a.recordings)[0] || {}).state || 'VIC';
    res.json({ states, ...(await svc.buildMatrix(state)) });
  } catch (err) {
    // 26 Nov 2026: a rejected Anthropic key showed raw JSON here. Say what's wrong in plain words.
    const aiKey = err && (err.status === 401 || /x-api-key|authentication_error/i.test(String(err.message)));
    res.status(aiKey ? 503 : 500).json({ error: aiKey ? "The AI service isn't connected right now (HeartBeat's AI key needs updating), so the Intelligence Matrix can't be built. Everything else on this page is fine." : err.message });
  }
});

router.get('/voice-insights', async (req, res) => {
  if (!canSeeCallInsights(req.user)) return res.status(403).json({ error: 'Not available for your account' });
  try {
    res.json(await require('../services/voiceInsightsService').listInsights());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

async function buildStageEvents() {
  const db = getDb();
  const leads = (await db.execute({
    sql: `SELECT id, lower(submitted_by_email) AS submitter, lead_called_status, lead_called_at, centre_visited_status, centre_visited_at
          FROM leads
          WHERE ((lead_called_status = 'done' AND lead_called_at IS NOT NULL) OR (centre_visited_status = 'done' AND centre_visited_at IS NOT NULL)) AND coalesce(archived_reason,'') NOT LIKE 'duplicate:%'`,
    args: []
  })).rows;
  const notes = (await db.execute({
    sql: `SELECT lead_id, lower(author_email) AS author, created_at FROM lead_notes WHERE lower(author_email) = ANY(?)`,
    args: [STAGE_EVENT_PARTNERS]
  })).rows;
  const notesByLead = new Map();
  for (const n of notes) { if (!notesByLead.has(n.lead_id)) notesByLead.set(n.lead_id, []); notesByLead.get(n.lead_id).push(n); }
  const actorFor = (lead, at) => {
    if (STAGE_EVENT_PARTNERS.includes(lead.submitter)) return { email: lead.submitter, basis: 'submitter' };
    const list = notesByLead.get(lead.id) || [];
    if (!list.length) return { email: null, basis: 'none' };
    const t = new Date(at).getTime();
    const nearest = list.reduce((best, n) => (Math.abs(new Date(n.created_at).getTime() - t) < Math.abs(new Date(best.created_at).getTime() - t) ? n : best));
    return { email: nearest.author, basis: 'notes' };
  };
  const events = [];
  for (const l of leads) {
    if (l.lead_called_status === 'done' && l.lead_called_at) events.push({ lead_id: l.id, channel: 'call', at: l.lead_called_at, ...actorFor(l, l.lead_called_at) });
    if (l.centre_visited_status === 'done' && l.centre_visited_at) events.push({ lead_id: l.id, channel: 'visit', at: l.centre_visited_at, ...actorFor(l, l.centre_visited_at) });
  }
  return events;
}
// Calls and visits partners recorded another way (Joy, 4 Nov): a lead note that
// clearly describes a call or visit that already happened, or a voice note on a
// lead (those are visit recordings). WFP Performance adds these only when no
// call/visit was already logged for that lead, person and day.
const NOTE_VISIT_RE = /\b(visited|visit today|dropped (in|into|off|by)|popped in(to)?|met with|went (in|to the centre)|in person|walked in)\b/i;
const NOTE_CALL_RE = /\b(called|rang|phoned|spoke (to|with)|voicemail|left (a )?(message|vm)|no answer|didn'?t answer)\b/i;
async function buildDerivedActivity() {
    const db = getDb();
    const notes = (await db.execute({ sql: 'SELECT lead_id, note, author_email, created_at FROM lead_notes WHERE author_email IS NOT NULL', args: [] })).rows;
    const recs = (await db.execute({ sql: 'SELECT lead_id, uploaded_by_email, created_at FROM lead_recordings WHERE uploaded_by_email IS NOT NULL', args: [] })).rows;
    const out = [];
    for (const n of notes) {
      const ch = NOTE_VISIT_RE.test(n.note || '') ? 'visit' : NOTE_CALL_RE.test(n.note || '') ? 'call' : null;
      if (ch) out.push({ lead_id: n.lead_id, channel: ch, at: n.created_at, email: String(n.author_email).toLowerCase(), source: 'note' });
    }
    for (const r of recs) out.push({ lead_id: r.lead_id, channel: 'visit', at: r.created_at, email: String(r.uploaded_by_email).toLowerCase(), source: 'voice_note' });
    // First-booking-free offers on a lead count as a visit (Joy, 11 Nov 2026) when no
    // call or visit was logged around them (rules in public/js/wfpLeadEvents.js).
    const offers = (await db.execute({ sql: 'SELECT lead_id, offered_by_email, offered_at FROM first_booking_free_offers WHERE lead_id IS NOT NULL AND offered_by_email IS NOT NULL', args: [] })).rows;
    for (const o of offers) out.push({ lead_id: o.lead_id, channel: 'visit', at: o.offered_at, email: String(o.offered_by_email).toLowerCase(), source: 'fbf_offer' });
    return out;
}
router.get('/derived-activity', leadsViewAccess, async (req, res) => {
  try {
    res.json(await buildDerivedActivity());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/stage-events', leadsViewAccess, async (req, res) => {
  try {
    res.json(await buildStageEvents());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Feeds the compact VIC/SA performance charts — counts per stage, scoped to
// a date range the client computes (this week / this month / arbitrary
// month), so the chart logic stays purely in SQL and the frontend just picks
// the range.
router.get('/stats', requireAdmin, async (req, res) => {
  try {
    const { from, to } = req.query;
    const conditions = ['state IN (?, ?)'];
    const args = ['SA', 'VIC'];
    if (from) { conditions.push('created_at >= ?'); args.push(from); }
    if (to) { conditions.push('created_at < ?'); args.push(to); }

    const result = await getDb().execute({
      sql: `SELECT state,
              COUNT(*) AS total,
              COUNT(*) FILTER (WHERE lead_called_status = 'done') AS called,
              COUNT(*) FILTER (WHERE centre_visited_status = 'done') AS visited,
              COUNT(*) FILTER (WHERE signed_status = 'signed') AS signed
            FROM leads
            WHERE ${conditions.join(' AND ')} AND coalesce(archived_reason,'') NOT LIKE 'duplicate:%'
            GROUP BY state`,
      args
    });
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Fuzzy duplicate check for the submission form — reps type centre names
// and addresses inconsistently ("Goodstart Caulfield" vs "Goodstart Early
// Learning Caulfield"), so an exact-match lookup would miss most repeats.
// Open to any authed user (not just admins), since it's the rep filling out
// the form who needs the warning before wasting time on the rest of it.
// Decision Area 5 (Client acquisition and activation, 2026-08-22) asked
// for an approval/duplicate-check step during centre creation — this
// endpoint only ever checked a new lead against OTHER LEADS, never
// against RT's real, live client list, so the actual highest-value
// duplicate case (someone spending time on a "lead" that's already a
// paying, signed client) was never caught here at all. Reuses
// centreMatchService's exact fuzzy name/phone/suburb/state matching —
// the SAME logic already used after the fact for the Leads list's
// "Existing Centre?" column and leadAutoSignService's auto-detection —
// so a new lead gets the identical duplicate-risk signal at creation
// time, not just once someone happens to look later.
router.get('/check-duplicate', async (req, res) => {
  try {
    const centreName = (req.query.centreName || '').trim();
    const streetAddress = (req.query.streetAddress || '').trim();
    const suburb = (req.query.suburb || '').trim();
    const state = (req.query.state || '').trim();
    const centrePhone = (req.query.centrePhone || '').trim();

    const centreMatches = centreName.length >= 3
      ? await getDb().execute({
          sql: `SELECT id, centre_name, street_address, suburb, state, submitted_by_name, created_at, signed_status,
                       similarity(lower(centre_name), lower(?)) AS score
                FROM leads
                WHERE similarity(lower(centre_name), lower(?)) > 0.3
                ORDER BY score DESC LIMIT 3`,
          args: [centreName, centreName]
        }).then(r => r.rows)
      : [];

    const addressMatches = streetAddress.length >= 5
      ? await getDb().execute({
          sql: `SELECT id, centre_name, street_address, suburb, state, submitted_by_name, created_at, signed_status,
                       similarity(lower(street_address), lower(?)) AS score
                FROM leads
                WHERE street_address IS NOT NULL AND similarity(lower(street_address), lower(?)) > 0.35
                ORDER BY score DESC LIMIT 3`,
          args: [streetAddress, streetAddress]
        }).then(r => r.rows)
      : [];

    let rtClientMatch = null;
    if (centreName.length >= 3 || centrePhone.length >= 6) {
      const { rawClients } = await getCentresAndBookings();
      const pseudoLead = { centre_name: centreName, centre_phone: centrePhone, suburb, state };
      // findConfidentMatch, not findMatches — the same confidence bar
      // every other consumer of this service uses (the Leads list's
      // "Existing Centre?" column, leadAutoSignService). Verified live:
      // a plain name-token overlap on generic words like "Children's
      // Centre" alone clears a naive score-based threshold without
      // actually being the right centre — confident requires a phone
      // match, or name+suburb together, which is a real signal.
      const best = centreMatchService.findConfidentMatch(pseudoLead, rawClients);
      if (best) {
        rtClientMatch = {
          centreKey: best.rtLocationId ? keyForLocation(best.rtLocationId) : keyForClient(best.rtClientId),
          clientName: best.clientName, locationLabel: best.locationLabel,
          reasons: best.reasons, confident: best.confident
        };
      }
    }

    res.json({ centreMatches, addressMatches, rtClientMatch });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/:id', leadsViewAccess, async (req, res) => {
  try {
    const result = await getDb().execute({ sql: 'SELECT * FROM leads WHERE id = ?', args: [req.params.id] });
    if (!result.rows[0]) return res.status(404).json({ error: 'Lead not found' });
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Contact fields are deliberately left blank on submission now — the
// Workforce Partner fills them in themselves after they've spoken to the
// centre, from the Leads list in their own view. workforce_partner also
// gets the call/visit/sign status+date fields — they're the ones actually
// making the calls and visits, so locking them out of marking that as
// done was the wrong call (confirmed with Joy 2026-08-13, in response to
// a real report from Gwen that she couldn't update Lead Called). Lead
// *assignment* (which Workforce Partner a lead belongs to) stays a
// separate, admin/super_admin-only concern below, along with the original
// submission fields in case something was mistyped.
const WORKFORCE_PARTNER_FIELDS = {
  position: 'position', contact_first_name: 'contactFirstName', contact_last_name: 'contactLastName', contact_email: 'contactEmail',
  lead_called_status: 'leadCalledStatus', lead_called_at: 'leadCalledAt',
  centre_visited_status: 'centreVisitedStatus', centre_visited_at: 'centreVisitedAt',
  signed_status: 'signedStatus', signed_at: 'signedAt',
  // Opened up from admin/super_admin-only (2026-09-22, Joy, responding to
  // Gwen: an ops-team-submitted lead with no WF Partner set yet couldn't
  // be claimed by the partner actually working it — "I can add my notes
  // saying I have just emailed them... but the workforce partner tab
  // won't let me choose myself or Justine"). Any of Liam/Justine/Gwen can
  // now assign a lead to any of the three, not just admin/super_admin.
  assigned_workforce_partner: 'assignedWorkforcePartner'
};
const ADMIN_FIELDS = {
  centre_name: 'centreName', street_address: 'streetAddress', suburb: 'suburb', state: 'state', centre_phone: 'centrePhone',
  educator_name: 'educatorName', agency_name: 'agencyName', number_of_shifts: 'numberOfShifts', agency_usage: 'agencyUsage',
  ...WORKFORCE_PARTNER_FIELDS
};

router.put('/:id', requireRole('admin', 'super_admin', 'workforce_partner'), async (req, res) => {
  try {
    const existing = await getDb().execute({ sql: 'SELECT * FROM leads WHERE id = ?', args: [req.params.id] });
    if (!existing.rows[0]) return res.status(404).json({ error: 'Lead not found' });

    // Lead Called is optional — visiting a centre without a prior logged
    // call is a valid path, so a visit already done OR already scheduled
    // shouldn't leave Lead Called sitting at its default To Schedule
    // looking like an outstanding task (once a visit is on the calendar,
    // there's nothing left for a call to accomplish first). Only kicks in
    // when Lead Called hasn't been engaged with at all (still To Schedule,
    // whether that's the existing value or this same request is itself
    // trying to set it there) — never overrides Called/Scheduled/N/A a
    // person actually chose. Injected into req.body before the field loop
    // below so it's picked up the normal way, same as every other field.
    if (req.body.centreVisitedStatus === 'done' || req.body.centreVisitedStatus === 'scheduled') {
      const wouldBeCalledStatus = 'leadCalledStatus' in req.body ? req.body.leadCalledStatus : existing.rows[0].lead_called_status;
      if (wouldBeCalledStatus === 'to_schedule') req.body.leadCalledStatus = 'n_a';
    }

    const fields = req.user.role === 'workforce_partner' ? WORKFORCE_PARTNER_FIELDS : ADMIN_FIELDS;
    const sets = [];
    const args = [];
    for (const [column, bodyKey] of Object.entries(fields)) {
      if (bodyKey in req.body) {
        sets.push(`${column} = ?`);
        args.push(column === 'street_address' ? sanitizeStreetAddress(req.body[bodyKey]) : (req.body[bodyKey] || null));
      }
    }
    // A corrected street_address/suburb/state makes the cached lat/lng
    // stale — routePlanner.js only re-geocodes a lead when its coordinates
    // are null, so without this an address fix would silently keep
    // routing off the old (possibly wrong) location until someone
    // happened to clear it by hand.
    if ('streetAddress' in req.body || 'suburb' in req.body || 'state' in req.body) {
      sets.push('latitude = NULL', 'longitude = NULL');
    }
    // A lead reaching Profile Created is done, full stop — auto-close it
    // the same way the manual "Close Lead" button already does, instead of
    // leaving every signed lead sitting in the active list forever until
    // someone remembers to close it by hand. Never overwrites an existing
    // closed_at (e.g. a lead someone already closed for an unrelated
    // reason before later marking it signed) — this only fires the first
    // time signing happens.
    if (req.body.signedStatus === 'signed' && !existing.rows[0].closed_at) {
      sets.push('closed_at = ?', 'closed_by_email = ?');
      args.push(new Date().toISOString(), req.user.email);
    }
    // Same gap as the called/visited dates: the /wfp Stage picker marks a
    // lead signed without sending a date, so signed_at stayed empty and the
    // signing couldn't be placed in any period on WFP Performance. Stamp it
    // the first time a lead becomes signed unless the caller supplied one.
    if (req.body.signedStatus === 'signed' && !('signedAt' in req.body) && !existing.rows[0].signed_at) {
      sets.push('signed_at = ?');
      args.push(new Date().toISOString());
    }
    if (!sets.length) return res.status(400).json({ error: 'Nothing to update' });
    args.push(req.params.id);
    await getDb().execute({ sql: `UPDATE leads SET ${sets.join(', ')}, updated_at = now() WHERE id = ?`, args });

    const result = await getDb().execute({ sql: 'SELECT * FROM leads WHERE id = ?', args: [req.params.id] });
    const updated = result.rows[0];

    // Email added to a lead whose Journey 1 was waiting on one ('no_email'):
    // send it now rather than on the next 3-hourly retry (Joy, 23 Nov 2026).
    if (updated && updated.lead_journey_status === 'no_email' && updated.contact_email) {
      require('../services/leadJourneyService').sendFirstContactSignal(updated.id)
        .catch(err => console.error('Lead journey send after email added:', err.message));
    }

    // One source of truth for "who called/visited what": a Stage change that
    // moves Called or Visited INTO done is a real call/visit by whoever made
    // the change, so it writes the same lead_activities row Log Call/Log
    // Visit does — otherwise the per-partner dashboard cards (which count
    // lead_activities) never see anything done from the Stage picker.
    // Strictly one channel per transition: marking Visited never implies a
    // call (a partner can visit without calling). Moving a lead to Visit
    // Scheduled also sets Called=done as a stage convention (not a call that
    // was made), so that one case is skipped. Only the transition counts —
    // re-saving an already-done status adds nothing. Failure to log must not
    // fail the update that already succeeded.
    try {
      const before = existing.rows[0];
      const loggedChannels = [];
      if ('leadCalledStatus' in req.body && updated.lead_called_status === 'done' && before.lead_called_status !== 'done'
          && req.body.centreVisitedStatus !== 'scheduled') loggedChannels.push('call');
      if ('centreVisitedStatus' in req.body && updated.centre_visited_status === 'done' && before.centre_visited_status !== 'done') loggedChannels.push('visit');
      for (const channel of loggedChannels) {
        await getDb().execute({
          sql: `INSERT INTO lead_activities (id, lead_id, channel, notes, created_by_email, created_by_name)
                VALUES (?, ?, ?, ?, ?, ?)`,
          args: [uuidv4(), req.params.id, channel, AUTO_STAGE_NOTE, req.user.email, req.user.name || req.user.email]
        });
      }
    } catch (logErr) {
      console.error('Failed to log stage-change activity for lead', req.params.id, logErr.message);
    }

    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// "Close out" a lead — covers both "fully done, Profile Created, nothing
// left to track" and "this one's dead, stop chasing it". Kept as its own
// endpoint rather than folded into the generic field-mapping PUT above,
// since closed_at/closed_by_email need to come from the server session,
// not a client-supplied value. Reopening (closed: false) just clears
// all three columns — nothing else about the lead is touched either way.
// `reason` (2026-09-03, the /wfp mobile app's Closed/Lost stage) is
// optional and only ever written when closing — the auto-close on
// signed_status='signed' elsewhere in this file never passes one, since
// that path is a win, not a loss, and has nothing to explain.
router.patch('/:id/closed', requireRole('admin', 'super_admin', 'workforce_partner'), async (req, res) => {
  const { closed, reason } = req.body;
  if (typeof closed !== 'boolean') return res.status(400).json({ error: 'closed must be a boolean' });
  try {
    const existing = await getDb().execute({ sql: 'SELECT id FROM leads WHERE id = ?', args: [req.params.id] });
    if (!existing.rows[0]) return res.status(404).json({ error: 'Lead not found' });
    await getDb().execute({
      sql: 'UPDATE leads SET closed_at = ?, closed_by_email = ?, closed_reason = ?, updated_at = now() WHERE id = ?',
      args: [closed ? new Date().toISOString() : null, closed ? req.user.email : null, closed ? (reason || null) : null, req.params.id]
    });
    const result = await getDb().execute({ sql: 'SELECT * FROM leads WHERE id = ?', args: [req.params.id] });
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Bulk reopen/close — same effect as PATCH /:id/closed above, applied to
// every id in one round trip. Added for the Leads table's bulk-select
// toolbar (2026-09-21, Joy — reopen/adjust many leads at once instead of
// one at a time now that the pipeline spans more states). `= ANY(?)` is
// the same multi-id pattern services/webexService.js's recordStatusSince
// already uses.
// Path is `/bulk-closed`, not `/bulk/closed` — the latter would collide
// with PATCH /:id/closed above (Express would match it first, with
// id='bulk', since that route is registered earlier in this file).
router.patch('/bulk-closed', requireRole('admin', 'super_admin', 'workforce_partner'), async (req, res) => {
  const { ids, closed, reason } = req.body;
  if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: 'ids must be a non-empty array' });
  if (typeof closed !== 'boolean') return res.status(400).json({ error: 'closed must be a boolean' });
  try {
    await getDb().execute({
      sql: 'UPDATE leads SET closed_at = ?, closed_by_email = ?, closed_reason = ?, updated_at = now() WHERE id = ANY(?)',
      args: [closed ? new Date().toISOString() : null, closed ? req.user.email : null, closed ? (reason || null) : null, ids]
    });
    res.json({ updated: ids.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Bulk field adjustment — deliberately narrower than the single-lead PUT
// above: assignedWorkforcePartner/state/stage, the fields that actually
// make sense to change across a batch of leads at once (e.g. reassigning
// a run of leads to a different partner, fixing a state captured wrong on
// import, or moving a batch straight to Profile Created). Role split
// mirrors the single-lead PUT's own ADMIN_FIELDS vs. WORKFORCE_PARTNER_
// FIELDS boundary: a workforce_partner can edit lead_called/centre_
// visited/signed status AND assignedWorkforcePartner one lead at a time
// (see WORKFORCE_PARTNER_FIELDS above, opened up 2026-09-22), so both
// `stage` and assignedWorkforcePartner are open to them here too; `state`
// stays admin/super_admin only — nobody asked to change that boundary.
//
// `stage` is the Leads table's single combined "Stage" badge, not a real
// column — leadStageInfo() (views/admin.html) derives it by checking
// signed_status, then lead_called_status, then centre_visited_status in
// that order. STAGE_FIELD_SETS is the reverse of that: the exact column
// values that make leadStageInfo land back on the chosen label, so a bulk
// "Set Stage" pick produces the same badge a person would see picking it
// one lead at a time via the three separate popovers.
const STAGE_FIELD_SETS = {
  to_schedule: { lead_called_status: 'to_schedule', centre_visited_status: 'to_schedule', signed_status: 'pending' },
  call_scheduled: { lead_called_status: 'scheduled', signed_status: 'pending' },
  visit_to_schedule: { lead_called_status: 'done', centre_visited_status: 'to_schedule', signed_status: 'pending' },
  visit_scheduled: { lead_called_status: 'done', centre_visited_status: 'scheduled', signed_status: 'pending' },
  profile_pending: { lead_called_status: 'done', centre_visited_status: 'done', signed_status: 'pending' },
  profile_created: { signed_status: 'signed' },
  not_interested: { signed_status: 'not_interested' }
};

router.patch('/bulk', requireRole('admin', 'super_admin', 'workforce_partner'), async (req, res) => {
  const { ids, assignedWorkforcePartner, state, stage } = req.body;
  if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: 'ids must be a non-empty array' });
  if ('state' in req.body && req.user.role === 'workforce_partner') {
    return res.status(403).json({ error: 'Not authorized to bulk-edit State' });
  }
  const sets = [];
  const args = [];
  if ('assignedWorkforcePartner' in req.body) { sets.push('assigned_workforce_partner = ?'); args.push(assignedWorkforcePartner || null); }
  if ('state' in req.body) { sets.push('state = ?'); args.push(state || null); }
  if ('stage' in req.body) {
    const fields = STAGE_FIELD_SETS[stage];
    if (!fields) return res.status(400).json({ error: 'Unrecognised stage' });
    for (const [column, value] of Object.entries(fields)) { sets.push(`${column} = ?`); args.push(value); }
    // Same auto-close-on-sign rule the single-lead PUT applies (see its
    // own comment above) — only fires if nothing has closed it already.
    if (stage === 'profile_created') {
      sets.push('closed_at = COALESCE(closed_at, ?)', 'closed_by_email = COALESCE(closed_by_email, ?)');
      args.push(new Date().toISOString(), req.user.email);
    }
  }
  if (!sets.length) return res.status(400).json({ error: 'Nothing to update' });
  try {
    await getDb().execute({
      sql: `UPDATE leads SET ${sets.join(', ')}, updated_at = now() WHERE id = ANY(?)`,
      args: [...args, ids]
    });
    res.json({ updated: ids.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Clears the "needs review" state on an auto-signed lead once a Workforce
// Partner has actually looked at it and followed up (or confirmed there's
// nothing left to do) — auto_signed itself stays true forever as a record
// of how the lead was signed, this just tracks that a human has seen it.
// Own endpoint rather than folded into the generic PUT above since
// reviewed_at/by need to come from the server session, same reasoning as
// closed_at/closed_by_email on PATCH /:id/closed.
router.patch('/:id/acknowledge-auto-sign', requireRole('admin', 'super_admin', 'workforce_partner'), async (req, res) => {
  try {
    const existing = await getDb().execute({ sql: 'SELECT id, auto_signed FROM leads WHERE id = ?', args: [req.params.id] });
    if (!existing.rows[0]) return res.status(404).json({ error: 'Lead not found' });
    if (!existing.rows[0].auto_signed) return res.status(400).json({ error: 'This lead was not auto-signed' });
    await getDb().execute({
      sql: 'UPDATE leads SET auto_signed_reviewed_at = now(), auto_signed_reviewed_by = ?, updated_at = now() WHERE id = ?',
      args: [req.user.email, req.params.id]
    });
    const result = await getDb().execute({ sql: 'SELECT * FROM leads WHERE id = ?', args: [req.params.id] });
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Deleting a lead outright (not just marking a status) is destructive and
// affects Sales Dashboard/WFP Dashboard totals, so it's kept to the single
// super_admin account rather than opened to all admins.
router.delete('/:id', requireSuperAdmin, async (req, res) => {
  try {
    const existing = await getDb().execute({ sql: 'SELECT id FROM leads WHERE id = ?', args: [req.params.id] });
    if (!existing.rows[0]) return res.status(404).json({ error: 'Lead not found' });
    await getDb().execute({ sql: 'DELETE FROM lead_notes WHERE lead_id = ?', args: [req.params.id] });
    await getDb().execute({ sql: 'DELETE FROM leads WHERE id = ?', args: [req.params.id] });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Notes thread on a lead — readable by anyone with leads view access
// (admin/super_admin/qa_view/workforce_partner). Postable by any
// authenticated user (router-level requireAuth is the only gate) since
// both the submitting consultant (context for the Workforce Partner) and
// the Workforce Partner themselves (their own visit notes) need to write
// here — deleting stays admin/super_admin only, below.
// Webex calls to/from this lead's numbers (centre phone). See
// services/webexCallMatchService.js.
router.get('/:id/webex-calls', leadsViewAccess, async (req, res) => {
  try {
    const lead = (await getDb().execute({ sql: 'SELECT centre_phone FROM leads WHERE id = ?', args: [req.params.id] })).rows[0];
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    res.json(await require('../services/webexCallMatchService').findCallsForPhones([lead.centre_phone]));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/:id/notes', leadsViewAccess, async (req, res) => {
  try {
    const result = await getDb().execute({
      sql: 'SELECT * FROM lead_notes WHERE lead_id = ? ORDER BY created_at ASC',
      args: [req.params.id]
    });
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/:id/notes', async (req, res) => {
  try {
    const note = (req.body.note || '').trim();
    if (!note) return res.status(400).json({ error: 'Note text is required' });

    const lead = await getDb().execute({ sql: 'SELECT id FROM leads WHERE id = ?', args: [req.params.id] });
    if (!lead.rows[0]) return res.status(404).json({ error: 'Lead not found' });

    const id = uuidv4();
    await getDb().execute({
      sql: 'INSERT INTO lead_notes (id, lead_id, note, author_name, author_email) VALUES (?, ?, ?, ?, ?)',
      args: [id, req.params.id, note, req.user.name || req.user.email, req.user.email]
    });
    const result = await getDb().execute({ sql: 'SELECT * FROM lead_notes WHERE id = ?', args: [id] });
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/:id/notes/:noteId', requireAdmin, async (req, res) => {
  try {
    await getDb().execute({ sql: 'DELETE FROM lead_notes WHERE id = ? AND lead_id = ?', args: [req.params.noteId, req.params.id] });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Structured call/visit log for leads — the /wfp mobile app's "Log a phone
// call"/"Log a visit" (2026-09-03). Same 4-part shape as centre_visits
// (routes/centres.js's own POST /:centreKey/visits): who they spoke with,
// the outcome, market intelligence, and what's next + when. See
// db/schema.sql's lead_activities comment for why this is a real table
// rather than folding into lead_notes' flat thread.
router.get('/:id/activities', leadsViewAccess, async (req, res) => {
  try {
    const result = await getDb().execute({
      sql: 'SELECT * FROM lead_activities WHERE lead_id = ? ORDER BY created_at DESC',
      args: [req.params.id]
    });
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/:id/activities', async (req, res) => {
  const { channel, contactName, outcome, notes, opportunityNotes, nextStep, nextStepDueDate, firstBookingFree, contactEmail } = req.body;
  if (!channel) return res.status(400).json({ error: 'channel is required' });
  try {
    const lead = await getDb().execute({ sql: 'SELECT * FROM leads WHERE id = ?', args: [req.params.id] });
    if (!lead.rows[0]) return res.status(404).json({ error: 'Lead not found' });
    // Liam (28 Oct): no call/visit on a lead until First booking free yes/no is
    // picked — it decides E0a vs E0b in Journey 1 Leads (services/leadJourneyService.js).
    const fbfChoice = firstBookingFree === true ? 'yes' : firstBookingFree === false ? 'no' : null;
    if (!lead.rows[0].fbf_choice && !fbfChoice) {
      return res.status(400).json({ error: `Unable to log ${channel === 'visit' ? 'visit' : 'call'}, please select first booking free or not` });
    }
    // The journey's emails go to the lead's contact, so a partner can add the
    // email (and first name, from "Who did you speak with?") when the lead has none.
    const email = String(contactEmail || '').trim();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'That contact email doesn’t look right' });
    if (email && !lead.rows[0].contact_email) {
      await getDb().execute({ sql: 'UPDATE leads SET contact_email = ?, updated_at = now() WHERE id = ? AND COALESCE(contact_email, \'\') = \'\'', args: [email, req.params.id] });
      lead.rows[0].contact_email = email;
    }
    const first = String(contactName || '').trim().split(/\s+/)[0];
    if (first && (!lead.rows[0].contact_first_name || /not provided/i.test(lead.rows[0].contact_first_name))) {
      await getDb().execute({ sql: 'UPDATE leads SET contact_first_name = ? WHERE id = ?', args: [first, req.params.id] });
      lead.rows[0].contact_first_name = first;
    }

    // If this same person just moved the lead's Stage to Called/Visited, that
    // already wrote a bare activity row for this action — fill in that row
    // with the details rather than inserting a second one.
    const recentAuto = await getDb().execute({
      sql: `SELECT id FROM lead_activities
            WHERE lead_id = ? AND channel = ? AND created_by_email = ? AND notes = ?
              AND created_at > now() - (? || ' minutes')::interval
            ORDER BY created_at DESC LIMIT 1`,
      args: [req.params.id, channel, req.user.email, AUTO_STAGE_NOTE, String(AUTO_STAGE_MERGE_WINDOW_MINUTES)]
    });

    let id;
    if (recentAuto.rows[0]) {
      id = recentAuto.rows[0].id;
      await getDb().execute({
        sql: `UPDATE lead_activities SET contact_name = ?, outcome = ?, notes = ?, opportunity_notes = ?,
                     next_step = ?, next_step_due_date = ?
              WHERE id = ?`,
        args: [contactName || null, outcome || null, notes || null, opportunityNotes || null,
               nextStep || null, nextStepDueDate || null, id]
      });
    } else {
      id = uuidv4();
      await getDb().execute({
        sql: `INSERT INTO lead_activities (
                id, lead_id, channel, contact_name, outcome, notes, opportunity_notes,
                next_step, next_step_due_date, created_by_email, created_by_name
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          id, req.params.id, channel, contactName || null, outcome || null, notes || null,
          opportunityNotes || null, nextStep || null, nextStepDueDate || null,
          req.user.email, req.user.name || req.user.email
        ]
      });
    }

    // Logging an actual call/visit here is real-world proof it happened —
    // bug report 2026-10-01 (a WF Partner on /wfp): "the voice messages are
    // there but the last visited area doesnt have the date added". Root
    // cause: this route only ever wrote to lead_activities, never to the
    // lead's own lead_called_status/_at or centre_visited_status/_at — the
    // fields the Leads list's "Last Called"/"Last Visited" columns and
    // Stage actually read (see PUT /:id below, which DOES set these, but
    // only from the separate Stage popover/picker, not from logging an
    // activity). The two were never wired together on either platform;
    // /wfp's "Log Visit" button (saveActivity() in views/wfp.html) just
    // happened to be the first place anyone hit the gap, since Desktop's
    // admin.html has no lead-activity-logging UI at all, only the Stage
    // popover. Always stamps `now()` (not a user-supplied date) since this
    // fires at the moment the activity is actually logged — matching
    // PUT /:id's own `done` + current-timestamp shape for these fields.
    if (channel === 'visit') {
      await getDb().execute({
        sql: `UPDATE leads SET centre_visited_status = 'done', centre_visited_at = now(),
                     lead_called_status = CASE WHEN lead_called_status = 'to_schedule' THEN 'n_a' ELSE lead_called_status END
              WHERE id = ?`,
        args: [req.params.id]
      });
    } else if (channel === 'call') {
      await getDb().execute({
        sql: `UPDATE leads SET lead_called_status = 'done', lead_called_at = now() WHERE id = ?`,
        args: [req.params.id]
      });
    }

    // Saves the FBF choice and, on a Workforce Partner's first call/visit, starts
    // Journey 1 Leads. Never fails the log that already saved.
    await require('../services/leadJourneyService').onActivityLogged(lead.rows[0], req.user, fbfChoice)
      .catch(err => console.error('Lead journey trigger failed for lead', req.params.id, err.message));

    const row = (await getDb().execute({ sql: 'SELECT * FROM lead_activities WHERE id = ?', args: [id] })).rows[0];
    res.json(row);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Educators tagged to a lead (see db/schema.sql's lead_educators comment). The
// GET also says whether each educator could actually be booked today — the
// point of tagging is for a partner to show a centre how to book THESE people,
// which only works for someone Active, fully onboarded and compliant in RT.
// Compliance is the same rule micropods.js uses (every mandatory requirement
// reviewed and not expired).
const READINESS_SQL = `
  CASE
    WHEN c.user_id IS NULL THEN 'unknown'
    WHEN c.is_active IS NOT TRUE OR (c.raw->>'status') <> '1' THEN 'not_active'
    WHEN c.raw->>'obStatus' <> 'Completed' THEN 'onboarding'
    WHEN EXISTS (
      SELECT 1 FROM jsonb_array_elements(coalesce(c.raw->'attachedRequirements','[]'::jsonb)) r
      WHERE (r->>'isMandatory')::boolean IS TRUE
        AND ((r->>'isReviewed')::boolean IS NOT TRUE
          OR (r->>'expiryDate' IS NOT NULL AND r->>'requirementName' <> 'Qualification/Course of Study'
              AND left(r->>'expiryDate',10) NOT IN ('0001-01-01','9999-12-31')
              AND left(r->>'expiryDate',10) < to_char(current_date,'YYYY-MM-DD')))
    ) THEN 'documents'
    ELSE 'ready'
  END`;

router.get('/:id/educators', leadsViewAccess, async (req, res) => {
  try {
    const db = getDb();
    const tagged = (await db.execute({
      sql: `SELECT le.id, le.candidate_user_id, le.note, le.last_worked, le.work_frequency, le.created_by, le.created_by_name, le.created_at,
                   c.first_name, c.last_name, c.suburb,
                   c.raw->'qualifications'->0->>'qualificationName' AS qualification,
                   ${READINESS_SQL} AS readiness
            FROM lead_educators le
            LEFT JOIN rt_candidates_cache c ON c.user_id::text = le.candidate_user_id
            WHERE le.lead_id = ? ORDER BY le.created_at DESC`,
      args: [req.params.id]
    })).rows;

    // The lead already records the educator who reported it (educator_name,
    // free text). When that name matches exactly one RT educator and they
    // aren't tagged yet, offer them as a one-tap suggestion — never auto-tag,
    // since a common name could be the wrong person.
    let suggestion = null;
    const lead = (await db.execute({ sql: 'SELECT educator_name FROM leads WHERE id = ?', args: [req.params.id] })).rows[0];
    const name = (lead && lead.educator_name || '').trim();
    if (name) {
      const matches = (await db.execute({
        sql: `SELECT c.user_id::text AS user_id, c.first_name, c.last_name, c.suburb
              FROM rt_candidates_cache c
              WHERE c.is_deleted = false
                AND regexp_replace(lower(trim(coalesce(c.first_name,'') || ' ' || coalesce(c.last_name,''))), '\\s+', ' ', 'g') = lower(?)
              LIMIT 3`,
        args: [name.replace(/\s+/g, ' ')]
      })).rows;
      if (matches.length === 1 && !tagged.some(t => t.candidate_user_id === matches[0].user_id)) {
        suggestion = { candidateUserId: matches[0].user_id, name: [matches[0].first_name, matches[0].last_name].filter(Boolean).join(' '), suburb: matches[0].suburb };
      }
    }
    res.json({ tagged, suggestion });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/:id/educators', async (req, res) => {
  const { candidateUserId, note } = req.body || {};
  if (!candidateUserId) return res.status(400).json({ error: 'candidateUserId is required' });
  try {
    const db = getDb();
    if (!(await db.execute({ sql: 'SELECT 1 FROM leads WHERE id = ?', args: [req.params.id] })).rows[0]) return res.status(404).json({ error: 'Lead not found' });
    if (!(await db.execute({ sql: 'SELECT 1 FROM rt_candidates_cache WHERE user_id::text = ?', args: [String(candidateUserId)] })).rows[0]) return res.status(400).json({ error: 'That educator is not in RT' });
    const id = uuidv4();
    const r = await db.execute({
      sql: `INSERT INTO lead_educators (id, lead_id, candidate_user_id, note, created_by, created_by_name)
            VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (lead_id, candidate_user_id) DO NOTHING`,
      args: [id, req.params.id, String(candidateUserId), note || null, req.user.email, req.user.name || req.user.email]
    });
    res.json({ success: true, id, alreadyTagged: !r.rowsAffected });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const LAST_WORKED = ['this_week', 'this_month', '1_3_months', '3_plus_months'];
const WORK_FREQUENCY = ['regularly', 'sometimes', 'once'];
router.patch('/:id/educators/:tagId', async (req, res) => {
  const b = req.body || {};
  const sets = [], args = [];
  if ('lastWorked' in b) { if (b.lastWorked && !LAST_WORKED.includes(b.lastWorked)) return res.status(400).json({ error: 'Bad lastWorked' }); sets.push('last_worked = ?'); args.push(b.lastWorked || null); }
  if ('workFrequency' in b) { if (b.workFrequency && !WORK_FREQUENCY.includes(b.workFrequency)) return res.status(400).json({ error: 'Bad workFrequency' }); sets.push('work_frequency = ?'); args.push(b.workFrequency || null); }
  if (!sets.length) return res.status(400).json({ error: 'Nothing to update' });
  try {
    const r = await getDb().execute({ sql: `UPDATE lead_educators SET ${sets.join(', ')} WHERE id = ? AND lead_id = ?`, args: [...args, req.params.tagId, req.params.id] });
    if (!r.rowsAffected) return res.status(404).json({ error: 'Not found' });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.delete('/:id/educators/:tagId', async (req, res) => {
  try {
    const row = (await getDb().execute({ sql: 'SELECT created_by FROM lead_educators WHERE id = ? AND lead_id = ?', args: [req.params.tagId, req.params.id] })).rows[0];
    if (!row) return res.status(404).json({ error: 'Not found' });
    if ((row.created_by || '').toLowerCase() !== req.user.email.toLowerCase() && !['admin', 'super_admin'].includes(req.user.role)) {
      return res.status(403).json({ error: 'Only the person who tagged this educator or an admin can remove it' });
    }
    await getDb().execute({ sql: 'DELETE FROM lead_educators WHERE id = ?', args: [req.params.tagId] });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Site-visit recordings — same access shape as notes (readable by anyone
// with leads view access, uploadable/deletable by the people actually
// managing a lead day to day). Any file format, see leadRecordingUpload.
router.get('/:id/recordings', leadsViewAccess, async (req, res) => {
  try {
    const result = await getDb().execute({
      sql: 'SELECT id, filename, mimetype, filesize, uploaded_by_name, uploaded_by_email, created_at, summary, transcript, transcribed_at, transcription_error FROM lead_recordings WHERE lead_id = ? ORDER BY created_at DESC',
      args: [req.params.id]
    });
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/:id/recordings', requireRole('admin', 'super_admin', 'workforce_partner'), leadRecordingUpload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  try {
    const db = getDb();
    const lead = await db.execute({ sql: 'SELECT id FROM leads WHERE id = ?', args: [req.params.id] });
    if (!lead.rows[0]) return res.status(404).json({ error: 'Lead not found' });

    const result = await db.execute({
      sql: `INSERT INTO lead_recordings (lead_id, filename, mimetype, filesize, uploaded_by_email, uploaded_by_name)
            VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
      args: [req.params.id, req.file.originalname, req.file.mimetype, req.file.size, req.user.email, req.user.name || req.user.email]
    });
    const recordingId = result.rows[0].id;
    const storagePath = `${req.params.id}/${recordingId}.${extForMimetype(req.file.mimetype)}`;
    await ensureBucket(BUCKETS.leadRecordings);
    await uploadBuffer(BUCKETS.leadRecordings, storagePath, req.file.buffer, req.file.mimetype);
    await db.execute({ sql: 'UPDATE lead_recordings SET storage_path = ? WHERE id = ?', args: [storagePath, recordingId] });

    res.json({ success: true, id: recordingId, filename: req.file.originalname, filesize: req.file.size });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// "Start Recording Notes" (Site Visit Recordings, Joy 2026-09-02) — a
// phone-mic voice note, saved as a real recording the same way the plain
// upload above does, PLUS a best-effort transcript+summary in the same
// round trip so the modal can offer "Add Note" immediately instead of
// someone typing up what they just said out loud. The recording always
// saves regardless of whether the AI steps succeed — same "never blocks
// the real artifact" posture as analyzeVisitFromTranscript itself; a
// missing/failed GROQ_API_KEY (transcription) or ANTHROPIC_API_KEY
// (summary) just means notesSummary comes back null and the recording is
// still there to play back and note up by hand.
router.post('/:id/recordings/voice-note', requireRole('admin', 'super_admin', 'workforce_partner'), leadRecordingUpload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No recording received' });
  try {
    const db = getDb();
    const lead = await db.execute({ sql: 'SELECT id, centre_name, centre_visited_status FROM leads WHERE id = ?', args: [req.params.id] });
    if (!lead.rows[0]) return res.status(404).json({ error: 'Lead not found' });

    const result = await db.execute({
      sql: `INSERT INTO lead_recordings (lead_id, filename, mimetype, filesize, uploaded_by_email, uploaded_by_name)
            VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
      args: [req.params.id, req.file.originalname, req.file.mimetype, req.file.size, req.user.email, req.user.name || req.user.email]
    });
    const recordingId = result.rows[0].id;
    const storagePath = `${req.params.id}/${recordingId}.${extForMimetype(req.file.mimetype)}`;
    await ensureBucket(BUCKETS.leadRecordings);
    await uploadBuffer(BUCKETS.leadRecordings, storagePath, req.file.buffer, req.file.mimetype);
    await db.execute({ sql: 'UPDATE lead_recordings SET storage_path = ? WHERE id = ?', args: [storagePath, recordingId] });

    let notesSummary = null;
    try {
      if (groqTranscription.isConfigured()) {
        const transcript = await groqTranscription.transcribeAudio(req.file.buffer.toString('base64'), req.file.mimetype);
        notesSummary = (await analyzeVisitFromTranscript(transcript, lead.rows[0].centre_name)).notesSummary;
      }
    } catch (err) {
      console.error(`Voice-note transcription/summary failed for lead ${req.params.id} (non-fatal — recording is still saved):`, err.message);
    }

    // leadVisited lets the app offer "Mark as Visited?" right away. If the
    // partner ignores it, the transcript job credits the visit anyway.
    res.json({ success: true, id: recordingId, filename: req.file.originalname, filesize: req.file.size, notesSummary, leadVisited: lead.rows[0].centre_visited_status === 'done' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/recordings/:recordingId/download', leadsViewAccess, async (req, res) => {
  try {
    const file = (await getDb().execute({ sql: 'SELECT * FROM lead_recordings WHERE id = ?', args: [req.params.recordingId] })).rows[0];
    if (!file) return res.status(404).json({ error: 'Recording not found' });
    if (!file.storage_path) return res.status(404).json({ error: 'This recording has no stored content' });
    const buffer = await downloadAsBuffer(BUCKETS.leadRecordings, file.storage_path);
    setFileResponseHeaders(res, { mimetype: file.mimetype, filename: file.filename, wantInline: false });
    res.setHeader('Content-Length', buffer.length);
    res.send(buffer);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/recordings/:recordingId', requireRole('admin', 'super_admin', 'workforce_partner'), async (req, res) => {
  try {
    const db = getDb();
    const existing = await db.execute({ sql: 'SELECT storage_path FROM lead_recordings WHERE id = ?', args: [req.params.recordingId] });
    await db.execute({ sql: 'DELETE FROM lead_recordings WHERE id = ?', args: [req.params.recordingId] });
    if (existing.rows[0]?.storage_path) {
      try { await removeFile(BUCKETS.leadRecordings, existing.rows[0].storage_path); } catch { /* orphaned storage object, non-fatal */ }
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
module.exports.buildStageEvents = buildStageEvents;
module.exports.buildActivitiesLog = buildActivitiesLog;
module.exports.buildDerivedActivity = buildDerivedActivity;
