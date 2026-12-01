const express = require('express');
const { COMPLETED_VISITS_DEDUPED, COUNTED_CENTRE_ACTIVITY, FBF_CENTRE_VISITS, dedupeVisitRows } = require('../services/centreVisitDedup');
const router = express.Router();
const path = require('path');
const multer = require('multer');
const { v4: uuidv4 } = require('uuid');
const { requireAuth, requireRole, requirePwaAccess } = require('../middleware/authMiddleware');
const { getDb } = require('../db/database');
const rtApi = require('../services/rtApiReportService');
const { flattenCentres, parseCentreKey } = require('../services/centreKeyService');
const { computeCentreHealth, bucketBookingsForCentre, lastMeaningfulBookingDate, MEANINGFUL_BOOKING_STATUSES } = require('../services/centreHealthService');
const { computeCentreNurture } = require('../services/centreNurtureService');
const { detectTimestampFromText } = require('../services/transcriptDateService');
const { extractPlainText } = require('../services/documentTextExtractor');
const { analyzeVisitFromTranscript } = require('../services/centreVisitAnalysisService');
const groqTranscription = require('../services/groqTranscriptionService');
const { BUCKETS, uploadBuffer, downloadAsBuffer, remove: removeFile, extForMimetype, ensureBucket, setFileResponseHeaders } = require('../services/storageService');
const { MELBOURNE_SUBURB_PARTNER, partnerForSuburbState } = require('../services/melbourneTerritoryService');
const { getGeocodesForCentres, getCachedGeocodesOnly } = require('../services/centreGeoService');
const { shortState } = require('../services/centreMatchService');
const { computeSystemMilestones } = require('../services/centreMilestoneService');
const { CALL_ACTIVITY_TYPES, VISIT_ACTIVITY_TYPES, DECISIONS_REQUIRED } = require('../services/centreActivityTypeService');
const { createTask } = require('./tasks');

// Any format — a site-visit recording could be a phone-app voice memo, a
// Zoom/Teams export, a plain-text transcript, whatever the Workforce
// Partner actually captured, so no mimetype allowlist. Same 200MB cap as
// leadRecordingUpload (routes/leads.js) for the same reason (often audio/
// video, not a small document). Capped at 10 files per drop — plenty for
// "a recording plus its transcript", not meant for bulk archiving.
const centreRecordingUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 200 * 1024 * 1024 } });

// RT resets assignedUserId to 0 (not null) on a cancelled booking that had
// someone assigned before it was pulled — verified against real data
// (statusId 6 "Cancelled" bookings with notes like "Last Min - Unwell").
// 0 isn't a real candidate id, so it has to be excluded explicitly
// wherever "was this booking actually filled by someone" matters —
// `!= null` alone lets it through.
function isRealAssignment(assignedUserId) {
  return assignedUserId != null && assignedUserId !== 0;
}

// Same inferred map admin.html's RT API Data Reference documents
// (BOOKING_STATUS_LABELS there) — duplicated here rather than shared
// since that copy lives in a big inline <script>, not a requirable
// module; both describe the same RT statusId values and should be kept
// in sync if either changes.
const BOOKING_STATUS_LABELS = { 1: 'Created', 2: 'Assigned', 3: 'Accepted', 5: 'Completed', 6: 'Cancelled', 7: 'Unfilled', 11: 'Requested' }; // RT Portal's own names
function bookingStatusLabel(statusId) {
  return BOOKING_STATUS_LABELS[statusId] || `Status ${statusId}`;
}

// Resolves a compact list of RT bookings (already filtered to a single
// centre + date range by the caller) into the shape the WFP app's Today/
// Upcoming booking lists need — status label + assigned educator name,
// soonest first. Named lookups are deduped across the whole list (a
// centre with several shifts filled by the same educator only costs one
// RT candidate call), matching topEducatorsForCentre's own "only resolve
// the handful actually present" approach just above it.
async function resolveBookingsForDisplay(bookings) {
  const ids = [...new Set(bookings.filter(b => isRealAssignment(b.assignedUserId)).map(b => b.assignedUserId))];
  const names = {};
  await Promise.all(ids.map(async id => {
    try {
      const candidate = await rtApi.fetchById('candidates', id);
      names[id] = [candidate.firstName, candidate.lastName].filter(Boolean).join(' ') || `Educator #${id}`;
    } catch {
      names[id] = `Educator #${id}`;
    }
  }));
  return bookings
    .slice()
    .sort((a, b) => new Date(a.bookingDate) - new Date(b.bookingDate))
    .map(b => ({
      bookingDate: b.bookingDate,
      startTime: b.startTime || null,
      endTime: b.endTime || null,
      statusId: b.statusId,
      statusLabel: bookingStatusLabel(b.statusId),
      filled: isRealAssignment(b.assignedUserId),
      assignedEducatorName: isRealAssignment(b.assignedUserId) ? (names[b.assignedUserId] || null) : null
    }));
}

// My Centres/Centre 360 — a Workforce Partner's real, live RT client book
// of business (~360 active centres today; RT has no per-partner
// assignment field, so this is unfiltered by partner for now — see the
// wfp_label column comment in db/schema.sql for the intended future hook).
// Narrower than routes/reports.js's requireAdmin (that route exposes the
// full Candidates/Timesheets surface, which workforce_partner shouldn't
// get). requirePwaAccess (not the plain role check this used to be) so
// this also covers a plain-role person granted can_use_wfp_pwa for the
// Workforce Partner PWA — that shell's own page-load gate (server.js)
// checks the exact same condition, so a person who can open the app can
// actually call its APIs too.
router.use(requireAuth, requirePwaAccess);

const BOOKING_WINDOW_DAYS = 100; // covers the 90-day health window with a few days' slack
const DORMANCY_LOOKBACK_DAYS = 366; // covers the 12-month dormancy window — see getLastBookingDates below
const CACHE_TTL_MS = 5 * 60 * 1000;

// Bulk-fetching every RT client + a year of bookings costs one pair of API
// calls regardless of portfolio size (RT has no per-client booking filter
// — see rtApiReportService's parseFilters). At ~360 active centres this is
// cheap enough not to need a real sync table (contrast with
// rt_candidates_cache, justified by ~25k rows hit on every list load) — a
// short in-memory cache just avoids re-pulling on every page load within
// a few minutes of each other.
//
// Fetches DORMANCY_LOOKBACK_DAYS (366), not just the 100-day window
// healthForCentre's 30/90-day buckets actually need — until 2026-09-08
// this fetched 100 days here and a SEPARATE, independent 366-day set in
// getLastBookingDates below, on the reasoning that the much-more-frequently-
// hit 100-day fetch shouldn't get slower for a signal only dormancy
// classification needs (same "different time window = separate cache"
// convention educatorEngagementService.js uses for its own 6-month fetch).
// That reasoning didn't hold up against a real measurement: a cold
// GET /api/centres was taking ~18s in practice (confirmed live 2026-09-08,
// Liam/Gwen both hit a stuck spinner on Today on the Sept 7 call), and the
// 366-day fetch alone accounts for ~15s of that — a second, fully
// redundant paginated RT pull covering data the 100-day fetch had already
// asked for a subset of. bucketBookingsForCentre (centreHealthService.js)
// filters its 30/90-day buckets by each booking's real elapsed age, not by
// assuming the input array is pre-truncated, so feeding it this wider
// array changes nothing about its output — same for Territory Strategy and
// advertisingOpportunityService, the only other two consumers of `bookings`
// from this cache. Combined with indexBookingsByCentre below (the other
// real cost this surfaced — see its own comment), took the measured cold
// load from ~18s to ~13s; the rest is the RT fetch itself plus real
// per-centre DB/geocode work, which is what the stale-while-revalidate
// wrapper right below actually solves — see its own comment for why
// shaving the fetch further wasn't the more valuable fix.
let cache = { centres: null, bookings: null, rawClients: null, expiresAt: 0 };
// A refresh already running (background or foreground) — reused by any
// request that lands while it's in flight so a burst of requests during a
// cold/stale moment triggers exactly one RT pull, not one per request.
let refreshInFlight = null;

async function fetchCentresAndBookings() {
  const startDate = new Date(Date.now() - DORMANCY_LOOKBACK_DAYS * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const [clients, bookings] = await Promise.all([
    rtApi.fetchAllPages('clients', {}),
    rtApi.fetchAllPages('bookings', { startDate })
  ]);
  // Deactivated/deleted/test client records (RT's own migration left ~925
  // of these, mostly locationless placeholder rows like "TEST Mabel" —
  // confirmed against real data) aren't centres a Workforce Partner
  // manages, so they're excluded before anything else sees this list.
  const centres = flattenCentres(clients).filter(c => c.isActive);
  // rawClients (pre-flatten, with each client's own locations[] intact) is
  // kept alongside the flattened `centres` shape — centreMatchService's
  // findMatches/findConfidentMatch (routes/leads.js's duplicate-check and
  // leadAutoSignService) need the nested locations[] shape, not one row
  // per location, so flattening it away here would lose what they need.
  cache = { centres, bookings, rawClients: clients, expiresAt: Date.now() + CACHE_TTL_MS };
  return cache;
}

// Stale-while-revalidate — the actual fix for the spinner Liam/Gwen both
// hit live on the Sept 7 call (confirmed 2026-09-08: a genuinely cold
// GET /api/centres took ~18s even before the fetch/indexing fixes above,
// ~13s after). Shaving the fetch itself only ever helps the one unlucky
// request that lands right after the 5-minute cache expires or right
// after a deploy restart — every request after that first one still paid
// the full cost too, since the plain cache-or-fetch check above blocks
// the whole response on a fresh RT pull. Once there's ANY previously-
// fetched data sitting in `cache` (even expired), serve it immediately and
// kick off the refresh in the background instead — the requester who
// happens to trigger the refresh never waits on it, only the very next
// request benefits from what they started. Only a true cold start (server
// just booted, cache genuinely empty) has nothing to serve yet and still
// blocks, same as before.
async function getCentresAndBookings() {
  if (cache.centres && Date.now() < cache.expiresAt) return cache;
  if (cache.centres) {
    if (!refreshInFlight) {
      refreshInFlight = fetchCentresAndBookings()
        .catch(err => { console.error('Background centres/bookings refresh failed, keeping stale cache:', err.message); })
        .finally(() => { refreshInFlight = null; });
    }
    return cache;
  }
  if (!refreshInFlight) refreshInFlight = fetchCentresAndBookings().finally(() => { refreshInFlight = null; });
  return refreshInFlight;
}

// Dormancy (Decision Area 3, 2026-08-22: 12 months with no meaningful
// booking — see centreHealthService.js's DORMANCY_DAYS) needs a real last-
// booking date across the full DORMANCY_LOOKBACK_DAYS window — a centre
// with zero bookings in 90 days might have booked plenty 4-11 months ago,
// or not at all. `bookings` is now that same wider array getCentresAndBookings
// already fetched (see its comment) — this is a pure local computation, no
// RT call of its own any more, kept behind its own longer-lived cache
// purely so the O(centres × bookings) scan itself doesn't re-run on every
// request even when the underlying fetch is warm.
const DORMANCY_CACHE_TTL_MS = 30 * 60 * 1000;
let dormancyCache = { lastBookingByCentreKey: null, expiresAt: 0 };

// One O(bookings) pass building locationId/clientId -> that centre's own
// bookings, instead of every centre independently scanning the FULL
// bookings array (bucketBookingsForCentre/lastMeaningfulBookingDate's own
// per-call filter step). At ~360 active centres this is the difference
// between ~360 full scans of the array and one — confirmed live
// 2026-09-08: after widening `bookings` to the 366-day window (see
// getCentresAndBookings' comment) but BEFORE this indexing, a cold
// GET /api/centres only dropped from ~18s to ~14s, not the ~3x the raw
// RT-fetch numbers implied — this O(centres × bookings) scan, now over a
// 3.66x bigger array, was most of what ate the difference. Safe to reuse
// bucketBookingsForCentre/lastMeaningfulBookingDate completely unchanged:
// handing them an already-filtered-to-one-centre array just means their
// own internal locationId/clientId check has nothing left to filter out.
function indexBookingsByCentre(bookings) {
  const byKey = new Map();
  for (const b of bookings) {
    const key = b.locationId != null ? `loc:${b.locationId}` : (b.clientId != null ? `client:${b.clientId}` : null);
    if (!key) continue;
    let list = byKey.get(key);
    if (!list) { list = []; byKey.set(key, list); }
    list.push(b);
  }
  return byKey;
}
function bookingsForCentre(index, centre) {
  const key = centre.rtLocationId != null ? `loc:${centre.rtLocationId}` : `client:${centre.rtClientId}`;
  return index.get(key) || [];
}

async function getLastBookingDates(centres, bookings) {
  if (dormancyCache.lastBookingByCentreKey && Date.now() < dormancyCache.expiresAt) return dormancyCache.lastBookingByCentreKey;
  const index = indexBookingsByCentre(bookings);
  const byKey = {};
  for (const c of centres) {
    byKey[c.centreKey] = lastMeaningfulBookingDate(bookingsForCentre(index, c), { rtLocationId: c.rtLocationId, rtClientId: c.rtClientId });
  }
  dormancyCache = { lastBookingByCentreKey: byKey, expiresAt: Date.now() + DORMANCY_CACHE_TTL_MS };
  return byKey;
}

// Tiny table, queried fresh each time rather than cached alongside the RT
// centre/booking cache above — a "delete" should take effect immediately,
// not wait out a stale cache window.
async function getHiddenCentreKeys() {
  const rows = (await getDb().execute('SELECT centre_key FROM hidden_centres')).rows;
  return new Set(rows.map(r => r.centre_key));
}

// Same "tiny table, queried fresh each time" reasoning as getHiddenCentreKeys
// above — a manual reassignment should be reflected immediately, not wait
// out a cache window.
async function getCentrePartnerAssignments() {
  const rows = (await getDb().execute('SELECT centre_key, workforce_partner FROM centre_partner_assignments')).rows;
  const byKey = {};
  for (const row of rows) byKey[row.centre_key] = row.workforce_partner;
  return byKey;
}

async function visitsByCentreKey(centreKeys) {
  if (!centreKeys.length) return {};
  const placeholders = centreKeys.map(() => '?').join(',');
  const rows = (await getDb().execute({
    sql: `SELECT * FROM centre_visits WHERE centre_key IN (${placeholders}) ORDER BY visit_date DESC`,
    args: centreKeys
  })).rows;
  const byKey = {};
  for (const row of rows) {
    (byKey[row.centre_key] ||= []).push(row);
  }
  return byKey;
}

// YYYY-MM-DD in the SERVER's local calendar day — matches how the
// frontend's own todayDateStr()/routeBuilderDate work (a scheduled visit
// is a calendar day, not an instant), so a straight string comparison on
// either side lines up correctly.
function dateOnlyStr(d) {
  const dt = new Date(d);
  return dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0') + '-' + String(dt.getDate()).padStart(2, '0');
}

function healthForCentre(centre, bookings, visits, lastBookingDate = null) {
  const now = new Date();
  const buckets = bucketBookingsForCentre(bookings, { rtLocationId: centre.rtLocationId, rtClientId: centre.rtClientId });
  const health = computeCentreHealth(centre, { visits, ...buckets, lastBookingDate }, now);
  const nurture = computeCentreNurture(centre, visits, health.category, now, { isStrategic: health.isStrategic, isEscalated: health.isEscalated });
  // A confirmed-in-advance visit — logged (Desktop or mobile) as a Visit
  // with Status = Planned, whether or not it's ever been actually built
  // into a Smart Routing route. Joy, 2026-09-06: "there are also times
  // when the lead or centre was called in advance and a scheduled visit
  // is already confirmed... these should be notified when planning
  // routes, and on Today if there's no planned route yet." Every such
  // upcoming date, not just the soonest — Plan Route can be browsing any
  // day on the week-strip, not only today.
  const scheduledVisitDates = visits
    .filter(v => v.channel === 'visit' && v.status === 'planned')
    .map(v => dateOnlyStr(v.visit_date));
  return {
    ...centre,
    health: health.category,
    healthReasons: health.reasons,
    isStrategic: health.isStrategic,
    isEscalated: health.isEscalated,
    escalationNote: health.escalationNote,
    nurture,
    scheduledVisitDates,
    bookings30dCount: buckets.bookings30d.length,
    bookingsPrev30dCount: buckets.bookingsPrev30d.length,
    bookings90dCount: buckets.bookings90d.length,
    // Latest completed call or visit logged for this centre (any partner) — mobile's
    // "log your centre contact" reminder uses it to surface centres not touched lately.
    lastContactAt: (visits || []).filter(v => v.status === 'completed').map(v => v.visit_date).sort().pop() || null
  };
}

// Shared by the due-centres endpoint below and Smart Routing's /optimize
// centre lookup (routes/routePlanner.js) — computes health+nurture for a
// subset (or all) of the live centre list without a second RT fetch
// (getCentresAndBookings is already cached ~5min). `filterKeys`, when
// given, narrows to just those centreKeys before the (cheaper) visits
// lookup and health computation — no extra RT call either way.
async function centresWithNurture(filterKeys) {
  const { centres, bookings } = await getCentresAndBookings();
  const hidden = await getHiddenCentreKeys();
  let visible = hidden.size ? centres.filter(c => !hidden.has(c.centreKey)) : centres;
  if (filterKeys) {
    const keySet = new Set(filterKeys);
    visible = visible.filter(c => keySet.has(c.centreKey));
  }
  const visits = await visitsByCentreKey(visible.map(c => c.centreKey));
  const lastBookingByCentreKey = await getLastBookingDates(visible, bookings);
  const bookingsIndex = indexBookingsByCentre(bookings);
  return visible.map(c => healthForCentre(c, bookingsForCentre(bookingsIndex, c), visits[c.centreKey] || [], lastBookingByCentreKey[c.centreKey] || null));
}

// Normalizes a healthForCentre(...) result into the exact "stop" field
// names Smart Routing's leads already use (id/centre_name/street_address/
// suburb/state/latitude/longitude) — see routes/routePlanner.js and
// public/admin.html's buildItinerary/drag-reorder/Google Maps export, all
// of which only read those fields regardless of what kind of stop it is.
// state is normalised to the short code (shortState) here, once, so
// nothing downstream (frontend state filter, formatLeadAddress) has to
// think about RT's full-name form again.
function toRouteStop(centreWithHealth, geocodes) {
  const coord = geocodes[centreWithHealth.centreKey];
  return {
    id: centreWithHealth.centreKey,
    type: 'centre',
    centre_name: centreWithHealth.name,
    street_address: centreWithHealth.streetAddress,
    suburb: centreWithHealth.suburb,
    state: shortState(centreWithHealth.state),
    latitude: coord ? coord.lat : null,
    longitude: coord ? coord.lng : null,
    rtClientId: centreWithHealth.rtClientId,
    rtLocationId: centreWithHealth.rtLocationId,
    nurture: centreWithHealth.nurture,
    health: centreWithHealth.health,
    // Decision Area 4's Route Modes/priority order/recommendation card all
    // need these — health/nurture alone weren't enough for Smart Routing
    // to distinguish e.g. a Strategic Declining centre from an ordinary
    // one, or to show a real reason/trend in the recommendation card.
    healthReasons: centreWithHealth.healthReasons,
    isStrategic: centreWithHealth.isStrategic,
    isEscalated: centreWithHealth.isEscalated,
    bookings30dCount: centreWithHealth.bookings30dCount,
    bookingsPrev30dCount: centreWithHealth.bookingsPrev30dCount
  };
}

// Every centre currently due for a call/visit (nurture.status !== 'on_track'),
// normalized to routing-stop shape and geocoded via the SAME cache
// Territory Strategy uses (centre_geocodes table) — never the leads
// geocode loop. Consumed directly by Smart Routing's /geofence (no HTTP
// round-trip — same in-process reuse pattern as getCentresAndBookings/
// visitsByCentreKey, already exported for micropods.js/leads.js) and via
// GET /due-for-routing below for the picker.
//
// Dormant centres are deliberately excluded here even though their status
// is never 'on_track' either (it's 'reactivation_candidate', see
// centreNurtureService.js) — Decision Area 3, Liam: "a blanket visit
// cadence for every dormant historical centre would consume time without
// necessarily creating value." They're still fully visible/selectable
// from My Centres' own health filter; this pool is just the automatic
// "due" suggestion, not the full centre list. An escalated dormant centre
// (status 'escalated' overrides 'reactivation_candidate') still comes
// through, since an active issue/allegation outranks even that exception.

// Christmas visits (Liam, 25 Nov 2026 Project Update): every Melbourne or Adelaide
// centre that has booked in the last 6 months, to tick off (visited) or strike off
// (skipped). Pending ones also join Smart Routing's centre pool, flagged christmasVisit.
const CHRISTMAS_DAYS = 183;
async function christmasVisitList() {
  const { isRegional } = require('../services/leadRegionService');
  const { centres, bookings } = await getCentresAndBookings();
  const hidden = await getHiddenCentreKeys();
  const inState = centres.filter(c => !hidden.has(c.centreKey) && ['VIC', 'SA'].includes(shortState(c.state)));
  const [lastByKey, assignments, marks] = await Promise.all([
    getLastBookingDates(inState, bookings), getCentrePartnerAssignments(),
    getDb().execute('SELECT * FROM christmas_visits').then(r => Object.fromEntries(r.rows.map(x => [x.centre_key, x])))
  ]);
  const cutoff = Date.now() - CHRISTMAS_DAYS * 864e5;
  const recent = inState.filter(c => lastByKey[c.centreKey] && new Date(lastByKey[c.centreKey]).getTime() >= cutoff);
  const geocodes = await getCachedGeocodesOnly(recent);
  return recent.map(c => {
    const g = geocodes[c.centreKey]; const st = shortState(c.state); const m = marks[c.centreKey];
    return {
      centreKey: c.centreKey, name: c.name, streetAddress: c.streetAddress || '', suburb: c.suburb || '', state: st,
      city: st === 'VIC' ? 'Melbourne' : 'Adelaide',
      owner: assignments[c.centreKey] || defaultCentreOwner(c),
      lastBookingDate: new Date(lastByKey[c.centreKey]).toISOString().slice(0, 10),
      latitude: g?.lat ?? null, longitude: g?.lng ?? null,
      status: m ? m.status : 'to_visit', note: m?.note || null,
      updatedByName: m?.updated_by_name || null, updatedAt: m?.updated_at || null
    };
  }).filter(c => c.latitude == null || !isRegional(c.state, c.latitude, c.longitude))
    .sort((a, b) => a.state.localeCompare(b.state) || a.suburb.localeCompare(b.suburb) || a.name.localeCompare(b.name));
}

async function getDueCentreStops() {
  const withHealth = await centresWithNurture();
  const xmas = new Set(await christmasVisitList().then(l => l.filter(c => c.status === 'to_visit').map(c => c.centreKey)).catch(() => []));
  const due = withHealth.filter(c => xmas.has(c.centreKey) || (c.nurture.status !== 'on_track' && c.nurture.status !== 'reactivation_candidate'));
  const geocodes = await getGeocodesForCentres(due);
  return due.map(c => ({ ...toRouteStop(c, geocodes), christmasVisit: xmas.has(c.centreKey) }));
}

// Resolves specific centres by key, WITHOUT re-filtering by due-status —
// once a Workforce Partner has picked a centre in Smart Routing, /optimize
// trusts that selection the same way it already trusts a selected lead's
// DB row (never re-validates the lead's pipeline status either).
async function getCentreStopsByKeys(centreKeys) {
  if (!centreKeys.length) return [];
  const withHealth = await centresWithNurture(centreKeys);
  const geocodes = await getGeocodesForCentres(withHealth);
  return withHealth.map(c => toRouteStop(c, geocodes));
}

// Non-VIC state default — partnerForSuburbState only covers VIC (split by
// suburb between Liam/Justine); mirrors the identical constant in
// routes/leads.js's own autoAssignWorkforcePartner. Found missing here
//2026-09-03 while verifying the /wfp mobile app: every SA centre lacking
// an explicit centre_partner_assignments row (apparently all of them
// today) was falling through to `undefined`, so `?mine=true` returned
// zero centres for Gwen — leads never showed this bug since a lead's
// assigned_workforce_partner is set explicitly at creation time
// (autoAssignWorkforcePartner), so this fallback rarely even runs there.
// (Superseded 11 Nov 2026, see below.) Joy, 6 Nov 2026: unclaimed centres belonged to Liam;
// Justine and Gwen keep the centres they own or have called/visited.
// Liam, 11 Nov 2026 (replaces Joy's 6 Nov "unclaimed = Liam"): a centre nobody
// has claimed belongs to the state's partner: VIC -> Justine, QLD/SA/NT -> Gwen.
// Liam keeps only centres explicitly assigned to him. Other states (NSW, ACT, WA)
// aren't covered by that ruling and still fall back to Liam.
const FALLBACK_CENTRE_OWNER = 'Liam';
const STATE_WORKFORCE_PARTNER = { VIC: 'Liam', SA: 'Gwen', QLD: 'Gwen', NT: 'Gwen' }; // Justine left 24 Nov 2026: VIC default is Liam
function defaultCentreOwner(c) {
  return (c && STATE_WORKFORCE_PARTNER[shortState(c.state)]) || FALLBACK_CENTRE_OWNER;
} // Gwen covers both non-VIC states under one identity (2026-09-21 label simplification — was two separate "(SA)"/"(QLD)" labels)

// `?partnerLabel=` was previously accepted from any authenticated caller
// with no server-side check at all — only the frontend hiding the picker
// for a plain workforce_partner login stopped them from hand-crafting a
// request for someone else's territory. Found while wiring up Gwen's
// second territory (2026-09-03) — same small duplicated-per-file helper
// as routes/leads.js's own copy.
//
// Joy, 2026-09-04, then reversed 2026-09-15: see routes/leads.js's own
// copy of this function for the full history. Short version — the 09-04
// lockdown never matched Desktop (which already let a workforce_partner
// filter into any territory via wfpStateFilter/views/admin.html), and Joy
// confirmed she wants full functional parity restored on mobile too, not
// just the buttons redrawn cosmetically. Any authenticated caller who can
// reach this route may now request any real territory label.
function canUsePartnerLabel(user, label) {
  return true;
}

// The full My Centres portfolio — matches the pattern of other full-
// dataset list endpoints in this app (Leads, Reports): compute everything
// once server-side, let the frontend filter/sort/search client-side
// rather than adding query-param plumbing for a ~360-row list.
// `?mine=true` (Workforce Partner PWA) — the only backend-enforced
// territory scoping this route has ever had; the existing state-filter
// buttons in My Centres are purely cosmetic client-side filters over the
// same unfiltered list every caller already receives (confirmed — see the
// PWA plan). Scopes to a real centre_partner_assignments row matching the
// caller's own wfp_label, falling back to the same suburb-default
// (partnerForSuburbState) the frontend already uses cosmetically for a
// centre with no explicit assignment, and to STATE_WORKFORCE_PARTNER for
// the non-VIC states partnerForSuburbState doesn't cover. A caller with no
// wfp_label at all (Liam and every admin/super_admin today) has nothing to
// scope by, so `mine=true` is a no-op for them rather than returning an
// empty list.
// `?partnerLabel=<label>` (2026-09-03) — the SAME filter, explicit label
// instead of the caller's own wfp_label. Backs /wfp's own admin-facing
// territory toggle (only shown there to a caller with no wfp_label — a
// real Workforce Partner stays auto-scoped via ?mine=true, never gets a
// picker) — reuses this exact filter rather than a second client-side
// reimplementation of the assignment/suburb/state fallback chain, so it
// can't drift out of sync with what ?mine=true itself shows that partner.
// `mine` wins if somehow both are sent.
router.get('/', async (req, res) => {
  try {
    const { centres, bookings } = await getCentresAndBookings();
    // getCentrePartnerAssignments doesn't depend on hidden/visible at all,
    // and neither visitsByCentreKey nor getLastBookingDates depend on each
    // other — only on `visible`, which only needs `hidden`. Two small,
    // independent round-trips each, no reason they were ever sequential.
    const [hidden, assignments] = await Promise.all([getHiddenCentreKeys(), getCentrePartnerAssignments()]);
    let visible = hidden.size ? centres.filter(c => !hidden.has(c.centreKey)) : centres;
    const [visits, lastBookingByCentreKey] = await Promise.all([
      visitsByCentreKey(visible.map(c => c.centreKey)),
      getLastBookingDates(visible, bookings)
    ]);
    const targetLabel = req.query.mine === 'true' ? req.user.wfp_label : (req.query.partnerLabel || null);
    if (targetLabel && !canUsePartnerLabel(req.user, targetLabel)) return res.status(403).json({ error: 'Not authorized for this territory' });
    if (targetLabel) {
      // c.state on the raw RT object is inconsistent — sometimes 'SA',
      // sometimes 'South Australia' (confirmed live 2026-09-03: 'Victoria'/
      // 'VIC', 'South Australia', 'Western Australia', etc. all appear) —
      // shortState() (already used elsewhere in this file) normalizes it
      // before the STATE_WORKFORCE_PARTNER lookup; partnerForSuburbState
      // does its own normalizing internally already.
      visible = visible.filter(c => (assignments[c.centreKey] || defaultCentreOwner(c)) === targetLabel);
    } else if (req.query.state) {
      // `?state=<VIC|SA|QLD|NT>` (2026-09-21) — /wfp's own filter bar, now
      // a plain state pick with no per-person division (Joy: "remove Liam
      // and Justine's division... just say VIC SA QLD and NT"). Same
      // shortState() normalization as the targetLabel branch above, no
      // authorization check needed — this is just "show me a state".
      visible = visible.filter(c => shortState(c.state) === req.query.state);
    }
    // Coordinates (2026-09-03, the /wfp mobile app's "nearby centres" on
    // Today) — cache/RT-coordinate-only, never triggers a live Mapbox
    // geocode the way the routing endpoints above do (getGeocodesForCentres
    // itself now just wraps this for their fuller "geocode whatever's
    // still missing" needs — see centreGeoService.js). Absent entirely for
    // a centre with neither an RT coordinate nor a cache hit, same "just
    // omit it" contract those endpoints already follow.
    const geocodes = await getCachedGeocodesOnly(visible);
    // See indexBookingsByCentre's comment — the same O(centres × bookings)
    // cost getLastBookingDates had, this time in healthForCentre's own
    // bucketBookingsForCentre call, run fresh on every request (not behind
    // a cache the way the fetch/dormancy computation are).
    const bookingsIndex = indexBookingsByCentre(bookings);
    const withHealth = visible.map(c => ({
      ...healthForCentre(c, bookingsForCentre(bookingsIndex, c), visits[c.centreKey] || [], lastBookingByCentreKey[c.centreKey] || null),
      assignedWorkforcePartner: assignments[c.centreKey] || null,
      latitude: geocodes[c.centreKey]?.lat ?? null,
      longitude: geocodes[c.centreKey]?.lng ?? null,
      bookingTrend: require('../services/dormantService').computeTrend(bookingsForCentre(bookingsIndex, c))
    }));
    // Dormant call list (Liam, 19 Oct): 6+ months since the last booking, and
    // whether a dormant touch point has been done since. See dormantService.
    // Morning-after first booking call still open (Liam, 11 Nov 2026) -> Urgent on Today.
    const fbFollow = await require('../services/firstBookingAlertService').openFollowUps().catch(() => ({}));
    for (const c of withHealth) if (fbFollow[c.centreKey]) c.firstBookingFollowUp = fbFollow[c.centreKey];
    res.json(await require('../services/dormantService').annotateDormancy(withHealth, lastBookingByCentreKey));
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// Lightweight, dashboard-wide activity feed — every centre_visits row's
// channel/date/logger, with NO centre_key filter, unlike every other
// centre_visits read in this file (all scoped to one centre's own
// history). Powers the WFP Dashboard's per-partner "Calls Logged" /
// "Visits Made" cards (2026-09-21), which need to count across every
// centre at once, not any one centre's timeline. Only the columns that
// aggregation actually needs — notes/outcome/etc. stay scoped to a
// specific centre's own visit history, not exposed dashboard-wide.
// Completed only — a Planned/Rescheduled entry is a future intention, not a
// call or visit that happened (as of 2026-10-05, 10 of the 11 rows ever
// logged were Planned, all counted as visits made before this filter).
router.get('/visits-log', async (req, res) => {
  try {
    const result = await getDb().execute(
      `SELECT channel, created_by_email, created_by_name, visit_date FROM ${COUNTED_CENTRE_ACTIVITY} WHERE centre_key NOT IN (SELECT centre_key FROM hidden_centres) ORDER BY visit_date DESC`
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// The Melbourne suburb->partner map (Liam north/west vs Justine east/
// south-east/bayside, see melbourneTerritoryService) so the frontend's
// display-only defaultCentrePartner() fallback can do the same suburb
// lookup as the backend, for the rare centre with no real
// centre_partner_assignments row (e.g. a brand new RT client synced in
// after the one-time backfill). Registered ahead of GET /:centreKey for
// the same reason as /due-for-routing below.
router.get('/territory-map', (req, res) => {
  res.json(MELBOURNE_SUBURB_PARTNER);
});

// Smart Routing's due-centres pool — see routes/routePlanner.js and
// public/admin.html's Smart Routing section. Deliberately a separate
// endpoint from GET /, not a `?due=true` query param on it: that route's
// consumers (My Centres, WFP Dashboard) expect the flattened-centre shape
// (name/streetAddress/contactName/...); this one returns routing-stop
// shape (centre_name/street_address/...) so Smart Routing needs no
// translation layer of its own. Registered ahead of GET /:centreKey below
// — otherwise that route would swallow this literal path segment as an
// (invalid) centreKey.
router.get('/due-for-routing', async (req, res) => {
  try {
    res.json(await getDueCentreStops());
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// Decision Area 6's two activity-type taxonomies, straight from
// centreActivityTypeService.js — one call so the frontend never hardcodes
// a copy that could drift from the real list. Registered ahead of GET
// /:centreKey below for the same reason as due-for-routing above.
router.get('/activity-types', (req, res) => {
  res.json({
    callTypes: CALL_ACTIVITY_TYPES,
    visitTypes: VISIT_ACTIVITY_TYPES,
    decisionsRequired: DECISIONS_REQUIRED
  });
});

// Aggregate call/visit activity across ALL centres, for the WFP
// Dashboard's Team Activity section (Liam, 2026-09-02 — the KPI row was
// "just leads", he wants total activity for the day including centres
// visited, not just the new-business funnel). Same "fetch everything
// once, filter client-side" shape as GET / and /api/leads (state-filter
// buttons re-slice already-fetched data instantly rather than re-hitting
// the server), so no date range is applied here — the frontend buckets
// by today/this week itself. Registered ahead of GET /:centreKey below
// for the same reason as /activity-types above.
router.get('/activity-log', async (req, res) => {
  try {
    const { centres } = await getCentresAndBookings();
    const hidden = await getHiddenCentreKeys();
    const visible = hidden.size ? centres.filter(c => !hidden.has(c.centreKey)) : centres;
    const visits = await visitsByCentreKey(visible.map(c => c.centreKey));
    const rows = Object.entries(visits).flatMap(([centreKey, list]) =>
      dedupeVisitRows(list.filter(v => v.status === 'completed')).map(v => ({
        centreKey,
        channel: v.channel || 'visit',
        visitDate: v.visit_date,
        createdAt: v.created_at,
        createdByEmail: v.created_by_email,
        createdByName: v.created_by_name
      }))
    );
    // First-booking-free offers with no logged call/visit around them count as a visit.
    const keys = new Set(visible.map(c => c.centreKey));
    for (const o of (await getDb().execute({ sql: `SELECT * FROM ${FBF_CENTRE_VISITS} f`, args: [] })).rows) {
      if (keys.has(o.centre_key)) rows.push({ centreKey: o.centre_key, channel: 'visit', visitDate: o.visit_date, createdAt: o.visit_date, createdByEmail: o.created_by_email, createdByName: o.created_by_name, fbfOffer: true });
    }
    res.json(rows);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// Fill rate by partner (Liam, 7 Sep: "real-time bookings and fill rates for all
// partners"). filled = Assigned or Completed shifts. unfilled = shifts ops
// could not fill: RT never uses status 7 (Failed/Unfilled) in practice, so
// they are bookings cancelled with RT's "Unfilled" cancellation reason (code
// 50, read from the booking's own cancel log). That code is INFERRED, not
// documented — every code-50 cancellation checked carries a note like "No C3
// found" / "Unfilled: NO educ found" / "No takers" (same inferred-from-data
// caveat as BOOKING_STATUS_LABELS). It also catches shifts ops then re-posted
// as another qualification and filled — RT doesn't link those by hand — so
// this reads lower than the weekly figure ops quote (e.g. 97.4% vs 99.12% for
// 21-27 Sep): it's the share filled FIRST TIME, i.e. unmet demand, which is
// what Liam asked to track. Rate = filled / (filled + unfilled). Other
// cancellations (the client pulled it, test bookings, mistakes) and ones still
// Open/Requested are reported separately and left out.
// A booking belongs to the partner its centre is assigned to: an explicit
// centre_partner_assignments row, else the VIC suburb split, else the state's
// default partner (the same chain the ?mine/?partnerLabel filter on GET /
// uses), else "Unassigned" (NT/ACT/WA have no default). Hidden centres are
// excluded.
// RT booking statuses as RT Portal names them (checked against RT's own bookingStatus text and its dashboard's
// "Filled Booking" count, 5 Nov 2026): 1 Created (open), 2 Assigned, 3 Accepted, 5 Completed, 6 Cancelled.
// Filled = an educator is on it = 2, 3 or 5. Status 2 was wrongly treated as "Requested / pending" before.
const FILLED_STATUS_IDS = new Set([2, 3, 5]);
const UNFILLED_STATUS_ID = 7;
const CANCELLED_STATUS_ID = 6;
const UNFILLED_CANCEL_REASON = 50;
const PENDING_STATUS_IDS = new Set([1, 11]); // 11 = Requested (centre asked for a named educator, not assigned yet)
// Same reading as services/cancelReasons.js: the latest cancel entry WITH a reason
// (RT adds a reason-0 duplicate entry after many cancellations).
function lastCancelReason(b) {
  const logs = (Array.isArray(b.history) ? b.history : []).filter(h => h.statusId === CANCELLED_STATUS_ID);
  if (!logs.length) return null;
  return require('../services/cancelReasons').reasonCode(b);
}
async function computeFillRateByPartner(fromQ, toQ) {
  const isDay = v => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
  const today = new Date(); const dayMs = 86400000;
  const ymd = d => d.toLocaleDateString('en-CA', { timeZone: 'Australia/Melbourne' });
  const from = isDay(fromQ) ? fromQ : ymd(new Date(today.getTime() - 30 * dayMs));
  const to = isDay(toQ) ? toQ : ymd(new Date(today.getTime() + dayMs)); // exclusive
  const { centres, bookings } = await getCentresAndBookings();
  const [hidden, assignments] = await Promise.all([getHiddenCentreKeys(), getCentrePartnerAssignments()]);
  const partnerByKey = new Map();
  const stateByKey = new Map();
  for (const c of centres) {
    if (hidden.has(c.centreKey)) continue;
    const st = shortState(c.state) || '';
    stateByKey.set(c.centreKey, ['VIC', 'SA', 'QLD', 'NT'].includes(st) ? st : 'Other');
    const label = assignments[c.centreKey] || defaultCentreOwner(c);
    // The old Liam (north/west) / Justine (east) VIC split is over — all of VIC is Justine's (Joy, 2026-10-08).
    partnerByKey.set(c.centreKey, label);
  }
  const rows = new Map();
  const mk = name => ({ partner: name, centres: new Set(), filled: 0, unfilled: 0, cancelled: 0, open: 0, other: 0 });
  const row = name => { if (!rows.has(name)) rows.set(name, mk(name)); return rows.get(name); };
  // By state (11 Nov 2026): the same bookings bucketed by the centre's state, so
  // the numbers don't depend on who owns which centre.
  const stateRows = new Map(['VIC', 'SA', 'QLD', 'NT', 'Other'].map(k => [k, mk(k)]));
  for (const b of bookings) {
    // Melbourne day when RT sends a full timestamp; a plain date stays as is.
    const raw = String(b.bookingDate || '');
    const d = raw.length > 10 && /[zZ]|[+-]\d\d:?\d\d$/.test(raw) ? new Date(raw).toLocaleDateString('en-CA', { timeZone: 'Australia/Melbourne' }) : raw.slice(0, 10);
    if (!d || d < from || d >= to) continue;
    const key = partnerByKey.has(`loc:${b.locationId}`) ? `loc:${b.locationId}` : `client:${b.clientId}`;
    if (!partnerByKey.has(key)) continue; // hidden centre, or one RT no longer lists
    for (const r of [row(partnerByKey.get(key)), stateRows.get(stateByKey.get(key) || 'Other')]) {
      r.centres.add(key);
      if (FILLED_STATUS_IDS.has(b.statusId)) r.filled++;
      else if (b.statusId === UNFILLED_STATUS_ID) r.unfilled++;
      else if (b.statusId === CANCELLED_STATUS_ID) { if (lastCancelReason(b) === UNFILLED_CANCEL_REASON) r.unfilled++; else r.cancelled++; }
      else if (PENDING_STATUS_IDS.has(b.statusId)) r.open++;
      else r.other++;
    }
  }
  const withRate = r => ({ partner: r.partner, centres: r.centres.size, filled: r.filled, unfilled: r.unfilled, cancelled: r.cancelled, open: r.open, other: r.other,
    fillRate: (r.filled + r.unfilled) ? Math.round((r.filled / (r.filled + r.unfilled)) * 10000) / 100 : null });
  const list = [...rows.values()].map(withRate).sort((a, b) => (b.filled + b.unfilled) - (a.filled + a.unfilled));
  const sum = k => list.reduce((n, r) => n + r[k], 0);
  const total = { partner: 'All centres', centres: sum('centres'), filled: sum('filled'), unfilled: sum('unfilled'), cancelled: sum('cancelled'), open: sum('open'), other: sum('other') };
  total.fillRate = (total.filled + total.unfilled) ? Math.round((total.filled / (total.filled + total.unfilled)) * 10000) / 100 : null;
  const states = [...stateRows.values()].map(withRate).map(r => ({ ...r, state: r.partner }));
  return { from, to, partners: list, states, total };
}
router.get('/fill-rate-by-partner', async (req, res) => {
  try {
    res.json(await computeFillRateByPartner(req.query.from, req.query.to));
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// Centre 360 overview — re-fetches this one client live from RT so the
// name/contact/active status shown is always current even if the bulk
// list cache is a few minutes stale (same "list can lag, detail is
// live" principle as Candidates/Document Checker), but reuses the cached
// bulk bookings fetch for the trend computation since RT has no
// per-client booking filter to fetch just this one centre's bookings.
// "Dormant touch point complete" (Liam, 19 Oct). Body: { touchpointType:
// 'call'|'visit', firstBookingFree, pricingNote, discountPerHour }.
// Dormant Centre Call List (Liam, 22 Oct + 3 Nov 2026; built 10 Nov). Desktop only.
// Every centre with no booking in 6+ months, ranked so the heaviest past agency
// users come first (Liam: classify barely / moderately / a lot, concentrate on
// the heavy users with First Booking Free). Same centres, owners and dormancy
// rules as My Centres; the touch point itself is still logged on the centre.
const DORMANT_LIST_VIEWERS = ['gwen@rawtalent.com.au', 'justine@rawtalent.com.au', 'liam@rawtalent.com.au', 'sophia@rawtalent.com.au', 'joy@rawtalent.com.au'];
// First booking alert test (super_admin only): sends a sample alert email + Slack DM
// to the caller only, never to a Workforce Partner.
router.post('/first-booking-alert/test', async (req, res) => {
  if (!req.user || req.user.role !== 'super_admin') return res.status(403).json({ error: 'You do not have access to this' });
  const fba = require('../services/firstBookingAlertService');
  const email = await fba.sendEmail(req.user.email, 'TEST First booking: Sample Centre', fba.firstBookingEmail({ ownerName: (req.user.name || 'there').split(' ')[0], centreName: 'Sample Centre', when: 'Thursday 20 November, 8:30am to 5:00pm', bookedBy: 'Sample Director', status: 'Open', bookingId: '123456', heartbeatLink: 'https://rawtalent-internal.app/admin' }));
  const dm = await require('../services/slackService').sendDmByEmail(req.user.email, 'TEST First booking alert', [{ type: 'section', text: { type: 'mrkdwn', text: ':tada: *TEST First booking: Sample Centre*\nThis is what the centre owner gets.' } }]);
  res.json({ email, slackDm: dm });
});

router.get('/christmas-visits', async (req, res) => {
  try { res.json({ centres: await christmasVisitList(), months: 6 }); }
  catch (err) { res.status(502).json({ error: err.message }); }
});
router.put('/:centreKey/christmas-visit', async (req, res) => {
  try {
    const status = req.body && req.body.status;
    if (status === 'to_visit') {
      await getDb().execute({ sql: 'DELETE FROM christmas_visits WHERE centre_key = ?', args: [req.params.centreKey] });
      return res.json({ success: true, status });
    }
    if (!['visited', 'skipped'].includes(status)) return res.status(400).json({ error: 'status must be visited, skipped or to_visit' });
    await getDb().execute({ sql: `INSERT INTO christmas_visits (centre_key, status, note, updated_by_email, updated_by_name) VALUES (?,?,?,?,?)
      ON CONFLICT (centre_key) DO UPDATE SET status = EXCLUDED.status, note = EXCLUDED.note, updated_by_email = EXCLUDED.updated_by_email, updated_by_name = EXCLUDED.updated_by_name, updated_at = now()`,
      args: [req.params.centreKey, status, String(req.body.note || '').slice(0, 500) || null, req.user.email, req.user.name || req.user.email] });
    res.json({ success: true, status });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/dormant-call-list', async (req, res) => {
  if (!DORMANT_LIST_VIEWERS.includes(String(req.user && req.user.email || '').toLowerCase())) return res.status(403).json({ error: 'Not available' });
  try {
    const layer = router.stack.find(l => l.route && l.route.path === '/' && l.route.methods.get);
    const rows = await new Promise((resolve, reject) => layer.route.stack[layer.route.stack.length - 1].handle(
      { query: {}, user: req.user },
      { json: resolve, status() { return { json: d => reject(new Error(d && d.error || 'centres unavailable')) }; } }));
    const { bookings } = await getCentresAndBookings();
    const index = indexBookingsByCentre(bookings);
    const assignments = await getCentrePartnerAssignments();
    const LIVE = new Set([2, 3, 5]);
    const hidden = new Set((await getDb().execute({ sql: 'SELECT centre_key FROM dormant_list_hidden', args: [] })).rows.map(r => r.centre_key));
    // Liam, 3 Nov: dormant = no booking in 6+ months OR never booked. RT history here is ~12 months,
    // so 'no booking at all' = nothing in the last 12+ months (or never booked).
    const out = rows.filter(c => (c.isDormant || !c.lastBookingDate) && !hidden.has(c.centreKey)).map(c => {
      const bs = bookingsForCentre(index, c).filter(b => LIVE.has(b.statusId) && b.bookingDate);
      const n = bs.length;
      const usage = !c.lastBookingDate ? 'none' : n >= 20 ? 'high' : n >= 5 ? 'moderate' : 'light';
      return {
        centreKey: c.centreKey, name: c.name, suburb: c.suburb || '', state: shortState(c.state) || '',
        owner: assignments[c.centreKey] || defaultCentreOwner(c),
        lastBookingDate: c.lastBookingDate, daysSinceLastBooking: c.daysSinceLastBooking,
        pastBookings: n, usage,
        lastContactAt: c.lastContactAt || null,
        needsContact: c.lastBookingDate ? !!c.dormantNeedsContact : !c.lastContactAt,
        noRecentBookings: !c.lastBookingDate,
        lastTouchpoint: c.lastDormantTouchpoint || null
      };
    }).sort((a, b) => (b.needsContact - a.needsContact) || (b.pastBookings - a.pastBookings) || a.name.localeCompare(b.name));
    res.json({ centres: out, historyNote: 'RT booking history in HeartBeat goes back about 12 months.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Remove a centre from the Dormant Call List (10 Nov 2026): soft-hide with who/when,
// only affects this list. DELETE undoes it.
router.post('/:centreKey/dormant-list-hide', async (req, res) => {
  if (!DORMANT_LIST_VIEWERS.includes(String(req.user && req.user.email || '').toLowerCase())) return res.status(403).json({ error: 'Not available' });
  try {
    await getDb().execute({ sql: `INSERT INTO dormant_list_hidden (centre_key, reason, hidden_by_email, hidden_by_name) VALUES (?,?,?,?)
            ON CONFLICT (centre_key) DO UPDATE SET reason = EXCLUDED.reason, hidden_by_email = EXCLUDED.hidden_by_email, hidden_by_name = EXCLUDED.hidden_by_name, hidden_at = now()`,
      args: [req.params.centreKey, String(req.body && req.body.reason || '').slice(0, 500) || null, req.user.email, req.user.name || req.user.email] });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});
router.delete('/:centreKey/dormant-list-hide', async (req, res) => {
  if (!DORMANT_LIST_VIEWERS.includes(String(req.user && req.user.email || '').toLowerCase())) return res.status(403).json({ error: 'Not available' });
  try { await getDb().execute({ sql: 'DELETE FROM dormant_list_hidden WHERE centre_key = ?', args: [req.params.centreKey] }); res.json({ success: true }); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/:centreKey/dormant-touchpoint', async (req, res) => {
  try {
    const { centres, bookings } = await getCentresAndBookings();
    const c = centres.find(x => x.centreKey === req.params.centreKey);
    if (!c) return res.status(404).json({ error: 'Centre not found' });
    const [assignments, lastByKey] = await Promise.all([getCentrePartnerAssignments(), getLastBookingDates(centres, bookings)]);
    const last = lastByKey[c.centreKey] || null;
    const days = last ? (Date.now() - new Date(last).getTime()) / 864e5 : null;
    const dormant = require('../services/dormantService');
    const after = dormant.computeTrend(bookingsForCentre(indexBookingsByCentre(bookings), c)).dormantAfterDays;
    if (days == null || days < after) return res.status(409).json({ error: `This centre isn't dormant yet (it usually books within ${after} days).` });
    const label = assignments[c.centreKey] || defaultCentreOwner(c);
    const row = await dormant.completeTouchpoint({ ...c, stateShort: shortState(c.state), partnerLabel: label, lastBookingDate: new Date(last).toISOString().slice(0, 10) }, req.user, req.body || {});
    res.status(201).json({ id: row.id, completedAt: row.completed_at, firstBookingFree: row.first_booking_free, discountNeedsApproval: !!row.approval_task_id, emailStatus: row.cio_status });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Check-in call talking points (Liam, 26 Oct) — services/centreHistoryService.js talkingPoints.
router.get('/:centreKey/talking-points', async (req, res) => {
  try { res.json(await require('../services/centreHistoryService').talkingPoints(req.params.centreKey)); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

// Centre History tab (Liam, 19 Oct): one timeline per centre. See
// services/centreHistoryService.js.
router.get('/:centreKey/history', async (req, res) => {
  try {
    const out = await require('../services/centreHistoryService').buildCentreHistory(req.params.centreKey, { noTranscripts: req.query.mobile === '1' });
    if (!out) return res.status(404).json({ error: 'Centre not found' });
    res.json(out);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Webex calls to/from this centre's numbers: RT contact number, RT landline
// and any contact override a partner saved. See webexCallMatchService.js.
router.get('/:centreKey/webex-calls', async (req, res) => {
  try {
    const { centres } = await getCentresAndBookings();
    const centre = centres.find(c => c.centreKey === req.params.centreKey);
    const phones = [centre?.contactNo, ...(centre?.allPhones || [])];
    const ov = (await getDb().execute({ sql: 'SELECT phone FROM centre_contact_overrides WHERE centre_key = ?', args: [req.params.centreKey] })).rows[0];
    if (ov?.phone) phones.push(ov.phone);
    res.json(await require('../services/webexCallMatchService').findCallsForPhones(phones));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/:centreKey', async (req, res) => {
  const parsed = parseCentreKey(req.params.centreKey);
  if (!parsed) return res.status(400).json({ error: 'Invalid centre key' });
  try {
    if ((await getHiddenCentreKeys()).has(req.params.centreKey)) return res.status(404).json({ error: 'Centre not found' });
    const client = await rtApi.fetchById('clients', parsed.type === 'loc'
      ? (await findClientIdForLocation(parsed.id))
      : parsed.id
    );
    if (!client) return res.status(404).json({ error: 'Centre not found' });
    const [centre] = flattenCentres([client]).filter(c => c.centreKey === req.params.centreKey);
    if (!centre) return res.status(404).json({ error: 'Centre not found' });

    const { bookings } = await getCentresAndBookings();
    const visits = (await visitsByCentreKey([centre.centreKey]))[centre.centreKey] || [];
    const assignments = await getCentrePartnerAssignments();
    const lastBookingByCentreKey = await getLastBookingDates([centre], bookings);
    const dormantSvc = require('../services/dormantService');
    const [withDormancy] = await dormantSvc.annotateDormancy([{
      ...healthForCentre(centre, bookings, visits, lastBookingByCentreKey[centre.centreKey] || null),
      assignedWorkforcePartner: assignments[centre.centreKey] || null,
      bookingTrend: dormantSvc.computeTrend(bookingsForCentre(indexBookingsByCentre(bookings), centre))
    }], lastBookingByCentreKey);
    res.json(withDormancy);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// "Delete" a centre — really just excludes it from every My Centres/WFP
// Dashboard query from now on (see the hidden_centres comment in
// db/schema.sql for why this can't be a real delete: a centre is live RT
// data, not a row we own). admin/super_admin only, matching the visit-
// delete precedent below.
router.delete('/:centreKey', requireRole('admin', 'super_admin'), async (req, res) => {
  const parsed = parseCentreKey(req.params.centreKey);
  if (!parsed) return res.status(400).json({ error: 'Invalid centre key' });
  try {
    await getDb().execute({
      sql: `INSERT INTO hidden_centres (centre_key, reason, hidden_by_email, hidden_by_name)
            VALUES (?, ?, ?, ?)
            ON CONFLICT (centre_key) DO NOTHING`,
      args: [req.params.centreKey, req.body?.reason || null, req.user.email, req.user.name || req.user.email]
    });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Manual per-centre Workforce Partner assignment. Opened up from admin/
// super_admin-only to workforce_partner too (2026-09-22, Joy — same fix
// as Leads' own "Change Workforce Partner" control: a partner should be
// able to claim/reassign a centre themselves). Body `{ workforcePartner }`
// — omit/null to unassign back to "everyone sees it" (My Centres' default,
// unfiltered-by-partner view).
router.put('/:centreKey/assign-partner', requireRole('admin', 'super_admin', 'workforce_partner'), async (req, res) => {
  const parsed = parseCentreKey(req.params.centreKey);
  if (!parsed) return res.status(400).json({ error: 'Invalid centre key' });
  try {
    const partner = req.body?.workforcePartner || null;
    if (partner) {
      await getDb().execute({
        sql: `INSERT INTO centre_partner_assignments (centre_key, workforce_partner, assigned_by_email, assigned_by_name)
              VALUES (?, ?, ?, ?)
              ON CONFLICT (centre_key) DO UPDATE SET workforce_partner = excluded.workforce_partner,
                assigned_by_email = excluded.assigned_by_email, assigned_by_name = excluded.assigned_by_name, assigned_at = now()`,
        args: [req.params.centreKey, partner, req.user.email, req.user.name || req.user.email]
      });
    } else {
      await getDb().execute({ sql: 'DELETE FROM centre_partner_assignments WHERE centre_key = ?', args: [req.params.centreKey] });
    }
    require('../services/firstBookingFreeService').syncOwnerAttributes(req.params.centreKey).catch(() => {});
    res.json({ success: true, assignedWorkforcePartner: partner });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// A locationId alone doesn't say which client it belongs to — resolve it
// once from the cached centre list (rebuilt at most every 5 minutes) so
// Centre 360 can still do a live single-client re-fetch by clientId.
async function findClientIdForLocation(rtLocationId) {
  const { centres } = await getCentresAndBookings();
  const match = centres.find(c => c.rtLocationId === rtLocationId);
  return match ? match.rtClientId : null;
}

// Booking performance tab — this centre's own bookings within `range`,
// most recent first, plus a simple fill-rate figure.
router.get('/:centreKey/bookings', async (req, res) => {
  const parsed = parseCentreKey(req.params.centreKey);
  if (!parsed) return res.status(400).json({ error: 'Invalid centre key' });
  try {
    const { bookings } = await getCentresAndBookings();
    // Re-scoped to the original ~100-day window this endpoint (and its
    // fillRate) was always meant to show — see the snapshot route's own
    // comment on why, now that `bookings` itself is wider (366 days).
    const bookingWindowCutoff = new Date(Date.now() - BOOKING_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const recentBookings = bookings.filter(b => b.bookingDate && b.bookingDate.slice(0, 10) >= bookingWindowCutoff);
    const forCentre = recentBookings.filter(b =>
      parsed.type === 'loc' ? b.locationId === parsed.id : b.clientId === parsed.id
    );
    const filled = forCentre.filter(b => isRealAssignment(b.assignedUserId)).length;
    res.json({
      bookings: forCentre.sort((a, b) => new Date(b.bookingDate) - new Date(a.bookingDate)),
      fillRate: forCentre.length ? Math.round((filled / forCentre.length) * 100) : null
    });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// Shared by GET /:centreKey/educators below and the snapshot endpoint —
// "recent" educators, ranked by how often they've actually worked this
// centre. Resolved via the same local rt_candidates_cache table
// routes/educators.js already reads for its own search/profile/Active
// badge (services/rtCandidatesSyncService.js keeps it synced) — one
// batched local query instead of N live RT calls, and it comes with
// isActive already attached, which the mobile Centre Detail educators
// panel needs (Liam, 2026-09-03: "are they active yet or currently
// onboarding" — this only answers active-or-not; RT's own numeric status
// code isn't mapped to a real "onboarding" meaning anywhere in this app,
// so that finer distinction isn't guessed at here). `limit` caps how many
// get resolved (the snapshot only wants a handful).
async function topEducatorsForCentre(parsed, bookings, limit = null) {
  const forCentre = bookings.filter(b =>
    (parsed.type === 'loc' ? b.locationId === parsed.id : b.clientId === parsed.id) &&
    isRealAssignment(b.assignedUserId) && MEANINGFUL_BOOKING_STATUSES.has(b.statusId)
  );
  const countByEducator = {};
  for (const b of forCentre) countByEducator[b.assignedUserId] = (countByEducator[b.assignedUserId] || 0) + 1;
  let educatorIds = Object.keys(countByEducator).sort((a, b) => countByEducator[b] - countByEducator[a]);
  if (limit) educatorIds = educatorIds.slice(0, limit);
  if (!educatorIds.length) return [];

  const numericIds = educatorIds.map(Number);
  const placeholders = numericIds.map(() => '?').join(',');
  const cached = (await getDb().execute({
    sql: `SELECT user_id, first_name, last_name, is_active FROM rt_candidates_cache WHERE user_id IN (${placeholders})`,
    args: numericIds
  })).rows;
  const byId = {};
  for (const row of cached) byId[row.user_id] = row;

  // A candidate not yet in the sync cache (brand new, or synced since the
  // last nightly run) falls back to a live RT fetch rather than showing a
  // blank name — same "only worth it for the handful who actually appear
  // here" reasoning this always had.
  const missingIds = educatorIds.filter(id => !byId[Number(id)]);
  const liveNames = {};
  await Promise.all(missingIds.map(async id => {
    try {
      const candidate = await rtApi.fetchById('candidates', id);
      liveNames[id] = [candidate.firstName, candidate.lastName].filter(Boolean).join(' ') || `Educator #${id}`;
    } catch {
      liveNames[id] = `Educator #${id}`;
    }
  }));

  return educatorIds
    .map(id => {
      const row = byId[Number(id)];
      const name = row ? ([row.first_name, row.last_name].filter(Boolean).join(' ') || `Educator #${id}`) : liveNames[id];
      return { userId: Number(id), name, bookingCount: countByEducator[id], isActive: row ? !!row.is_active : null };
    })
    .sort((a, b) => b.bookingCount - a.bookingCount);
}

// Educator relationships tab — who's actually worked this centre, ranked
// by how often.
router.get('/:centreKey/educators', async (req, res) => {
  const parsed = parseCentreKey(req.params.centreKey);
  if (!parsed) return res.status(400).json({ error: 'Invalid centre key' });
  try {
    // Unlike the snapshot route's own call to topEducatorsForCentre (which
    // deliberately re-scopes to ~100 days — a "who's working here lately"
    // phone-screen view), this one's own doc comment says "who's actually
    // worked this centre" with no "recently" — a full-history ranking, so
    // getCentresAndBookings' now-wider (366-day) `bookings` is a fine,
    // arguably more complete, input here as-is.
    const { bookings } = await getCentresAndBookings();
    res.json(await topEducatorsForCentre(parsed, bookings));
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// One-round-trip mobile "pre-meeting snapshot" (Workforce Partner PWA,
// Aug 26 meeting) — bundles what today takes 3 separate calls
// (GET /:centreKey, /:centreKey/bookings, /:centreKey/educators) into one,
// plus two fields that exist internally but were never returned as plain
// values before: a raw last-booking date, and today's/upcoming booking
// counts split out (rather than the caller counting the full booking
// list itself, wasteful on a slow mobile connection). "Live booking"
// (Liam's doc) is treated as "booking dated today" — RT has no concept of
// a currently-in-progress/checked-in shift to draw on instead; flag if
// something more real-time was actually meant.
router.get('/:centreKey/snapshot', async (req, res) => {
  const parsed = parseCentreKey(req.params.centreKey);
  if (!parsed) return res.status(400).json({ error: 'Invalid centre key' });
  try {
    if ((await getHiddenCentreKeys()).has(req.params.centreKey)) return res.status(404).json({ error: 'Centre not found' });
    const client = await rtApi.fetchById('clients', parsed.type === 'loc'
      ? (await findClientIdForLocation(parsed.id))
      : parsed.id
    );
    if (!client) return res.status(404).json({ error: 'Centre not found' });
    const [centre] = flattenCentres([client]).filter(c => c.centreKey === req.params.centreKey);
    if (!centre) return res.status(404).json({ error: 'Centre not found' });

    const { bookings } = await getCentresAndBookings();
    const visits = (await visitsByCentreKey([centre.centreKey]))[centre.centreKey] || [];
    const assignments = await getCentrePartnerAssignments();
    const lastBookingByCentreKey = await getLastBookingDates([centre], bookings);
    const withHealth = healthForCentre(centre, bookings, visits, lastBookingByCentreKey[centre.centreKey] || null);

    // `bookings` is now the wider DORMANCY_LOOKBACK_DAYS (366-day) array
    // (see getCentresAndBookings' comment) — fillRate and topEducatorsForCentre
    // below were both written expecting the original ~100-day window
    // (Fill Rate as "recently", top educators as "who's actually working
    // here lately", not a full year's history), so this re-derives that
    // same shape locally instead of a second RT fetch. bookingWindowCutoff
    // mirrors the exact `startDate` filter the old dedicated 100-day fetch
    // used — same lower bound, no upper bound, so future bookings still
    // count same as before.
    const bookingWindowCutoff = new Date(Date.now() - BOOKING_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const recentBookings = bookings.filter(b => b.bookingDate && b.bookingDate.slice(0, 10) >= bookingWindowCutoff);

    const forCentre = recentBookings.filter(b => (parsed.type === 'loc' ? b.locationId === parsed.id : b.clientId === parsed.id));
    const filled = forCentre.filter(b => isRealAssignment(b.assignedUserId)).length;
    const todayStr = new Date().toISOString().slice(0, 10);
    const todayRaw = forCentre.filter(b => b.bookingDate && b.bookingDate.slice(0, 10) === todayStr);
    // Capped rather than the full 100-day window's worth — this is a
    // phone-screen "what's coming up" list, not a report; 20 is generous
    // slack over what a single centre normally has booked ahead.
    const upcomingRaw = forCentre
      .filter(b => b.bookingDate && b.bookingDate.slice(0, 10) > todayStr)
      .sort((a, b) => new Date(a.bookingDate) - new Date(b.bookingDate))
      .slice(0, 20);
    const [todayBookings, upcomingBookings] = await Promise.all([
      resolveBookingsForDisplay(todayRaw),
      resolveBookingsForDisplay(upcomingRaw)
    ]);

    const educators = await topEducatorsForCentre(parsed, recentBookings, 5);
    const relationships = (await getDb().execute({
      sql: 'SELECT candidate_user_id, relationship_type, note FROM centre_educator_relationships WHERE centre_key = ?',
      args: [centre.centreKey]
    })).rows;
    const relByUserId = {};
    for (const r of relationships) (relByUserId[r.candidate_user_id] ||= []).push({ type: r.relationship_type, note: r.note });
    const educatorsWithTags = educators.map(e => ({ ...e, relationships: relByUserId[e.userId] || [] }));

    res.json({
      centreKey: centre.centreKey,
      name: centre.name,
      streetAddress: centre.streetAddress,
      suburb: centre.suburb,
      state: centre.state,
      contactName: centre.contactName,
      contactNo: centre.contactNo,
      email: centre.email,
      assignedWorkforcePartner: assignments[centre.centreKey] || null,
      health: withHealth.health,
      healthReasons: withHealth.healthReasons,
      nurture: withHealth.nurture,
      lastBookingDate: lastBookingByCentreKey[centre.centreKey] || null,
      fillRate: forCentre.length ? Math.round((filled / forCentre.length) * 100) : null,
      todayBookingsCount: todayRaw.length,
      upcomingBookingsCount: upcomingRaw.length,
      todayBookings,
      upcomingBookings,
      educators: educatorsWithTags
    });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// Favourite / "known to centre" educator tagging — see
// centre_educator_relationships' schema comment for why the label must
// never read as "previously worked here through Raw Talent" (that's a
// distinct, unverified claim this doesn't make). Any signed-in user with
// PWA/centres access can add one; matches centre_visits' own ownership
// model (creator recorded, admin/super_admin can remove any).
router.get('/:centreKey/educator-relationships', async (req, res) => {
  try {
    const rows = (await getDb().execute({
      sql: 'SELECT * FROM centre_educator_relationships WHERE centre_key = ? ORDER BY created_at DESC',
      args: [req.params.centreKey]
    })).rows;
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});
router.post('/:centreKey/educator-relationships', async (req, res) => {
  const { candidateUserId, relationshipType, note } = req.body;
  if (!candidateUserId) return res.status(400).json({ error: 'candidateUserId is required' });
  if (!['favourite', 'known_to_centre'].includes(relationshipType)) return res.status(400).json({ error: 'relationshipType must be favourite or known_to_centre' });
  try {
    const id = uuidv4();
    await getDb().execute({
      sql: `INSERT INTO centre_educator_relationships (id, centre_key, candidate_user_id, relationship_type, note, created_by, created_by_name)
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
      args: [id, req.params.centreKey, String(candidateUserId), relationshipType, note || null, req.user.email, req.user.name || req.user.email]
    });
    res.json({ success: true, id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});
router.delete('/:centreKey/educator-relationships/:id', async (req, res) => {
  try {
    const existing = await getDb().execute({ sql: 'SELECT created_by FROM centre_educator_relationships WHERE id = ? AND centre_key = ?', args: [req.params.id, req.params.centreKey] });
    const row = existing.rows[0];
    if (!row) return res.status(404).json({ error: 'Not found' });
    if (row.created_by.toLowerCase() !== req.user.email.toLowerCase() && !['admin', 'super_admin'].includes(req.user.role)) {
      return res.status(403).json({ error: 'Only the person who added this or an admin can remove it' });
    }
    await getDb().execute({ sql: 'DELETE FROM centre_educator_relationships WHERE id = ?', args: [req.params.id] });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// "Message Team" (Workforce Partner PWA) — was "Request Booking"/
// request-booking (raised a Bookings-department task, since RT has no
// booking-write API for this to call — see the PWA plan; still true,
// nothing here changed on that front). Renamed and repointed 2026-09-06
// (Joy): a general-purpose way for a WFP to flag anything to Management,
// not booking-specific — goes to the Management department instead, and
// assignedToEmails is the same fixed Joy/Sophia pool this app already
// uses for other Joy-and-Sophia-only actions (routes/leaveRequests.js,
// routes/timesheets.js, routes/payslips.js), which is also what scopes
// the notification bell's taskAlerts to just the two of them (see
// routes/notifications.js's assigned_to_emails check) — no separate
// notify step needed, assignment IS the notification here.
const MESSAGE_TEAM_RECIPIENTS = ['joy@rawtalent.com.au', 'sophia@rawtalent.com.au'];
router.post('/:centreKey/message-team', async (req, res) => {
  const { note } = req.body;
  const parsed = parseCentreKey(req.params.centreKey);
  if (!parsed) return res.status(400).json({ error: 'Invalid centre key' });
  if (!note?.trim()) return res.status(400).json({ error: 'A message is required' });
  try {
    const { centres } = await getCentresAndBookings();
    const centre = centres.find(c => c.centreKey === req.params.centreKey);
    if (!centre) return res.status(404).json({ error: 'Centre not found' });
    const title = `Message from ${req.user.name || req.user.email} — ${centre.name}`;
    const description = [
      `Sent from the Workforce Partner app by ${req.user.name || req.user.email}.`,
      `Centre: ${centre.name}${centre.suburb ? ` (${centre.suburb})` : ''}`,
      `Message: ${note.trim()}`
    ].join('\n');
    const id = await createTask({
      departmentId: 'management', title, description,
      assignedToEmails: MESSAGE_TEAM_RECIPIENTS,
      // Real Linked Centre (2026-09-17 — see db/schema.sql's linked_centres
      // comment) now that `centre` is already resolved right here, instead
      // of the centre only ever appearing as free text in the description.
      linkedCentres: [{ centreKey: centre.centreKey, name: centre.name, suburb: centre.suburb, state: centre.state, phone: centre.contactNo || null }],
      createdByEmail: req.user.email, createdByName: req.user.name
    });
    res.json({ success: true, taskId: id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Visits ──────────────────────────────────────────────────────────
router.get('/:centreKey/visits', async (req, res) => {
  try {
    const rows = (await getDb().execute({
      sql: 'SELECT * FROM centre_visits WHERE centre_key = ? ORDER BY visit_date DESC',
      args: [req.params.centreKey]
    })).rows;
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Attaches any recordings uploaded during this modal session (still
// visit_id = NULL at that point — see POST /:centreKey/recordings) to the
// visit that was just actually saved. Only fires once a person explicitly
// clicks Save, not the moment a file lands in the dropzone — matches
// "reachable by opening the specific visit they're attached to", never a
// standalone list.
async function linkRecordingsToVisit(centreKey, visitId, recordingIds) {
  if (!Array.isArray(recordingIds) || !recordingIds.length) return;
  const placeholders = recordingIds.map(() => '?').join(',');
  await getDb().execute({
    sql: `UPDATE centre_recordings SET visit_id = ? WHERE centre_key = ? AND id IN (${placeholders})`,
    args: [visitId, centreKey, ...recordingIds]
  });
}

// Mandatory fields, confirmed (Decision Area 6, 2026-08-24): visitDate +
// channel + activityType, plus outcome once the contact has actually
// happened (status 'completed') — a Planned/Rescheduled entry has no real
// outcome yet, so it isn't enforced there. Shared by POST/PUT below so the
// rule can't drift between create and edit.
function validateVisitFields({ visitDate, channel, activityType, outcome, status }) {
  if (!visitDate) return 'visitDate is required';
  if (!channel) return 'channel is required';
  if (!activityType) return 'activityType is required';
  if ((status || 'planned') === 'completed' && !outcome) return 'outcome is required once status is completed';
  return null;
}

// One-tap "Called" / "Visited" from the /wfp app (2026-10-07): the full Log
// Call/Log Visit form asks for contact, outcome and notes, and almost nobody
// filled it in — only 11 centre calls/visits had ever been logged, so the
// WFP Performance centre numbers read near zero. This records just the fact
// (who, which centre, call or visit, now) as a Completed entry; notes can
// still be added with the full form. Outcome is left empty on purpose —
// only 'issue_raised' means anything to the health logic, and a made-up
// "neutral" would be a claim nobody made. A second tap within 2 minutes by
// the same person on the same centre + channel returns the first entry
// instead of counting twice.
router.post('/:centreKey/quick-log', async (req, res) => {
  const { channel } = req.body;
  if (channel !== 'call' && channel !== 'visit') return res.status(400).json({ error: "channel must be 'call' or 'visit'" });
  if (!parseCentreKey(req.params.centreKey)) return res.status(400).json({ error: 'Invalid centre key' });
  try {
    const recent = (await getDb().execute({
      sql: `SELECT * FROM centre_visits
            WHERE centre_key = ? AND channel = ? AND created_by_email = ? AND status = 'completed'
              AND activity_type = 'Quick log' AND created_at > now() - interval '2 minutes'
            ORDER BY created_at DESC LIMIT 1`,
      args: [req.params.centreKey, channel, req.user.email]
    })).rows[0];
    if (recent) return res.json({ ...recent, duplicate: true });

    const id = uuidv4();
    await getDb().execute({
      sql: `INSERT INTO centre_visits (
              id, centre_key, visit_date, status, created_by_email, created_by_name,
              channel, activity_type, next_step_owner
            ) VALUES (?, ?, now(), 'completed', ?, ?, ?, 'Quick log', ?)`,
      args: [id, req.params.centreKey, req.user.email, req.user.name || req.user.email, channel, req.user.email]
    });
    await claimCentreOnFirstAction(req.params.centreKey, req.user);
    const row = (await getDb().execute({ sql: 'SELECT * FROM centre_visits WHERE id = ?', args: [id] })).rows[0];
    res.json(row);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// First-action ownership (Liam, 6 Nov 2026; confirmed by Joy): a centre with
// no owner yet belongs to the Workforce Partner who first logs a call or visit
// on it. Never overrides an existing owner.
async function claimCentreOnFirstAction(centreKey, user) {
  if (!user || !user.wfp_label) return;
  await getDb().execute({
    sql: `INSERT INTO centre_partner_assignments (centre_key, workforce_partner, assigned_by_email, assigned_by_name)
          VALUES (?, ?, ?, ?) ON CONFLICT (centre_key) DO NOTHING`,
    args: [centreKey, user.wfp_label, user.email, (user.name || user.email) + ' (first call/visit)']
  }).then(r => { if (r && r.rowsAffected) require('../services/firstBookingFreeService').syncOwnerAttributes(centreKey).catch(() => {}); })
    .catch(err => console.error('First-action claim failed:', err.message));
}

// Current contact (Justine, 13 Nov 2026: "edit the contacts ... no longer the director").
// HeartBeat never writes to RT, so this is HeartBeat's own note of who the contact is now,
// shown on Centre Overview above RT's contact, and sent to the RT Portal updater by Slack
// so a person updates RT itself.
router.get('/:centreKey/contact', async (req, res) => {
  try {
    const r = (await getDb().execute({ sql: 'SELECT * FROM centre_contact_overrides WHERE centre_key = ?', args: [req.params.centreKey] })).rows[0];
    res.json(r || null);
  } catch (err) { res.status(500).json({ error: err.message }); }
});
router.put('/:centreKey/contact', async (req, res) => {
  if (!req.user || !['admin', 'super_admin', 'workforce_partner'].includes(req.user.role)) return res.status(403).json({ error: 'You do not have access to this' });
  const clean = v => (v == null ? '' : String(v)).trim().slice(0, 200);
  const b = req.body || {};
  const name = clean(b.name), position = clean(b.position), phone = clean(b.phone), email = clean(b.email).toLowerCase();
  if (!name && !phone && !email) return res.status(400).json({ error: 'Add at least a name, phone or email' });
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'That email address does not look right' });
  try {
    const key = req.params.centreKey;
    const { centres } = await getCentresAndBookings();
    const c = centres.find(x => x.centreKey === key);
    await getDb().execute({ sql: `INSERT INTO centre_contact_overrides (centre_key, name, position, phone, email, updated_by_email, updated_by_name, updated_at)
      VALUES (?,?,?,?,?,?,?, now()) ON CONFLICT (centre_key) DO UPDATE SET name = EXCLUDED.name, position = EXCLUDED.position, phone = EXCLUDED.phone,
      email = EXCLUDED.email, updated_by_email = EXCLUDED.updated_by_email, updated_by_name = EXCLUDED.updated_by_name, updated_at = now()`,
      args: [key, name || null, position || null, phone || null, email || null, req.user.email, req.user.name || req.user.email] });
    let rtNotify = 'not_configured';
    const to = process.env.RT_PORTAL_UPDATE_EMAIL;
    if (to) {
      const lines = [
        `:bust_in_silhouette: *Centre contact changed: ${c ? c.name : key}*`,
        `Updated by ${req.user.name || req.user.email} in HeartBeat`,
        `New contact: ${[name, position, phone, email].filter(Boolean).join(' · ')}`,
        c && `RT currently has: ${[c.contactName, c.contactNo, c.email].filter(Boolean).join(' · ') || 'nothing'}`,
        'Please update RT Portal.'
      ].filter(Boolean);
      rtNotify = (await require('../services/slackService').sendDmByEmail(to, lines.join('\n'))) ? 'sent' : 'failed';
    }
    res.json({ ok: true, rtNotify });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// First booking outcome: Positive / Negative after the morning-after call (Liam, 16 Nov).
// Positive releases Journey 2 Email 3 onward in Customer.io. See firstBookingAlertService.
router.post('/:centreKey/first-booking-outcome', async (req, res) => {
  try {
    const out = await require('../services/firstBookingAlertService').registerOutcome(req.params.centreKey, (req.body || {}).outcome, req.user);
    res.json(out);
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

router.post('/:centreKey/visits', async (req, res) => {
  const {
    visitDate, status, preVisitBrief, outcome, notes, nextStep, nextStepDueDate, recordingIds,
    channel, activityType, contactName, opportunityNotes, commitment, nextStepOwner, attendees, checklistCompleted
  } = req.body;
  const fieldError = validateVisitFields({ visitDate, channel, activityType, outcome, status });
  if (fieldError) return res.status(400).json({ error: fieldError });
  try {
    // A one-tap Quick log then the full form for the same call/visit used to
    // leave two completed rows (11 Nov 2026). Fill in that day's Quick log
    // instead of adding a second row.
    if ((status || 'planned') === 'completed') {
      const ql = (await getDb().execute({
        sql: `SELECT id FROM centre_visits WHERE centre_key = ? AND lower(created_by_email) = lower(?) AND channel = ?
                AND status = 'completed' AND activity_type = 'Quick log'
                AND (visit_date AT TIME ZONE 'Australia/Melbourne')::date = (CAST(? AS timestamptz) AT TIME ZONE 'Australia/Melbourne')::date
              ORDER BY created_at DESC LIMIT 1`,
        args: [req.params.centreKey, req.user.email, channel || 'visit', visitDate]
      })).rows[0];
      if (ql) {
        await getDb().execute({
          sql: `UPDATE centre_visits SET visit_date = ?, pre_visit_brief = ?, outcome = ?, notes = ?, next_step = ?, next_step_due_date = ?,
                  activity_type = ?, contact_name = ?, opportunity_notes = ?, commitment = ?, next_step_owner = ?, attendees = ?,
                  checklist_completed = ?, updated_at = now() WHERE id = ?`,
          args: [visitDate, preVisitBrief || null, outcome || null, notes || null, nextStep || null, nextStepDueDate || null,
            activityType || null, contactName || null, opportunityNotes || null, commitment || null, nextStepOwner || req.user.email,
            attendees || null, typeof checklistCompleted === 'boolean' ? checklistCompleted : null, ql.id]
        });
        await linkRecordingsToVisit(req.params.centreKey, ql.id, recordingIds);
        if (req.body.firstBookingOutcome) await require('../services/firstBookingAlertService').registerOutcome(req.params.centreKey, req.body.firstBookingOutcome, req.user).catch(e => console.error('Outcome on visit log failed:', e.message));
        const row = (await getDb().execute({ sql: 'SELECT * FROM centre_visits WHERE id = ?', args: [ql.id] })).rows[0];
        return res.json(row);
      }
    }
    const id = uuidv4();
    await getDb().execute({
      sql: `INSERT INTO centre_visits (
              id, centre_key, visit_date, status, pre_visit_brief, outcome, notes,
              next_step, next_step_due_date, created_by_email, created_by_name,
              channel, activity_type, contact_name, opportunity_notes, commitment, next_step_owner, attendees, checklist_completed
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        id, req.params.centreKey, visitDate, status || 'planned', preVisitBrief || null,
        outcome || null, notes || null, nextStep || null, nextStepDueDate || null,
        req.user.email, req.user.name || req.user.email,
        channel || 'visit', activityType || null, contactName || null, opportunityNotes || null,
        commitment || null, nextStepOwner || req.user.email, attendees || null,
        typeof checklistCompleted === 'boolean' ? checklistCompleted : null
      ]
    });
    await linkRecordingsToVisit(req.params.centreKey, id, recordingIds);
    await claimCentreOnFirstAction(req.params.centreKey, req.user);
    if (req.body.firstBookingOutcome) await require('../services/firstBookingAlertService').registerOutcome(req.params.centreKey, req.body.firstBookingOutcome, req.user).catch(e => console.error('Outcome on visit log failed:', e.message));
    const row = (await getDb().execute({ sql: 'SELECT * FROM centre_visits WHERE id = ?', args: [id] })).rows[0];
    res.json(row);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/:centreKey/visits/:visitId', async (req, res) => {
  const {
    visitDate, status, preVisitBrief, outcome, notes, nextStep, nextStepDueDate, recordingIds,
    channel, activityType, contactName, opportunityNotes, commitment, nextStepOwner, attendees, checklistCompleted
  } = req.body;
  const fieldError = validateVisitFields({ visitDate, channel, activityType, outcome, status });
  if (fieldError) return res.status(400).json({ error: fieldError });
  try {
    const result = await getDb().execute({
      sql: `UPDATE centre_visits SET
              visit_date = coalesce(?, visit_date), status = coalesce(?, status),
              pre_visit_brief = ?, outcome = ?, notes = ?, next_step = ?, next_step_due_date = ?,
              channel = coalesce(?, channel), activity_type = ?, contact_name = ?, opportunity_notes = ?,
              commitment = ?, next_step_owner = ?, attendees = ?, checklist_completed = ?,
              updated_at = now()
            WHERE id = ? AND centre_key = ?`,
      args: [
        visitDate || null, status || null, preVisitBrief || null, outcome || null,
        notes || null, nextStep || null, nextStepDueDate || null,
        channel || null, activityType || null, contactName || null, opportunityNotes || null,
        commitment || null, nextStepOwner || null, attendees || null,
        typeof checklistCompleted === 'boolean' ? checklistCompleted : null,
        req.params.visitId, req.params.centreKey
      ]
    });
    if (result.rowsAffected === 0) return res.status(404).json({ error: 'Visit not found' });
    await linkRecordingsToVisit(req.params.centreKey, req.params.visitId, recordingIds);
    const row = (await getDb().execute({ sql: 'SELECT * FROM centre_visits WHERE id = ?', args: [req.params.visitId] })).rows[0];
    res.json(row);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// admin/super_admin can delete any entry. Anyone else can only undo their OWN
// entry, within 10 minutes of making it — so a mistaken one-tap Called/Visited
// can be taken back, without opening everyone's history to deletion.
router.delete('/:centreKey/visits/:visitId', async (req, res) => {
  try {
    const isAdmin = req.user.role === 'admin' || req.user.role === 'super_admin';
    if (isAdmin) {
      await getDb().execute({ sql: 'DELETE FROM centre_visits WHERE id = ?', args: [req.params.visitId] });
      return res.json({ success: true });
    }
    const result = await getDb().execute({
      sql: `DELETE FROM centre_visits
            WHERE id = ? AND centre_key = ? AND created_by_email = ? AND created_at > now() - interval '10 minutes'`,
      args: [req.params.visitId, req.params.centreKey, req.user.email]
    });
    if (result.rowsAffected === 0) return res.status(403).json({ error: 'You can only undo your own entry within 10 minutes of logging it' });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Recordings/transcripts ─────────────────────────────────────────
// Best-effort text extraction, used both to look for a real-world
// timestamp inside the file (transcriptDateService) and to feed
// analyzeVisitFromTranscript below — never blocks the upload itself if
// extraction fails, the format isn't text-based, or GROQ_API_KEY isn't
// configured (falls back to no detected date/summary either way).
// Real audio (a phone-recorded call/visit, or the "Start Recording
// Notes" mic capture in the Log a Call/Visit modal) goes through Groq
// Whisper first — same transcription service routes/leads.js's voice-
// note endpoint already uses — so it lands in the exact same
// text/analysis pipeline a .txt/.pdf transcript already gets, rather
// than needing a parallel one.
async function extractTextForDetection(file) {
  const ext = path.extname(file.originalname).toLowerCase();
  try {
    if (ext === '.txt' || ext === '.vtt' || ext === '.srt') return file.buffer.toString('utf8');
    if (ext === '.pdf' || ext === '.docx') return await extractPlainText(file.buffer, file.originalname);
    if (file.mimetype && file.mimetype.startsWith('audio/') && groqTranscription.isConfigured()) {
      return await groqTranscription.transcribeAudio(file.buffer.toString('base64'), file.mimetype);
    }
  } catch { /* unreadable/corrupt file, or transcription failed — treat as no text available */ }
  return null;
}

router.get('/:centreKey/recordings', async (req, res) => {
  try {
    const result = await getDb().execute({
      sql: `SELECT id, filename, mimetype, filesize, detected_at, visit_id, uploaded_by_name, uploaded_by_email, created_at
            FROM centre_recordings WHERE centre_key = ? ORDER BY created_at DESC`,
      args: [req.params.centreKey]
    });
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Stores the file(s) and returns what could be detected from them —
// timestamp, plus (new) an AI outcome/notes summary from whichever file
// yielded usable text — but does NOT create or touch any centre_visits row
// itself. Linking to a real visit only happens once the Log a Call/Visit
// modal is actually saved (see linkRecordingsToVisit above), so an upload
// is never silently attached to nothing the user reviewed.
router.post('/:centreKey/recordings', requireRole('admin', 'super_admin', 'workforce_partner'), centreRecordingUpload.array('files', 10), async (req, res) => {
  const files = req.files || [];
  if (!files.length) return res.status(400).json({ error: 'No files provided' });
  try {
    const db = getDb();
    const detections = await Promise.all(files.map(async file => {
      const text = await extractTextForDetection(file);
      return { file, text, detectedAt: detectTimestampFromText(text) };
    }));
    const detectedTimestamps = detections.map(d => d.detectedAt).filter(Boolean).sort();
    const detectedAt = detectedTimestamps[0] || null;

    // First file with usable text drives the AI summary — same "best
    // effort, never blocks the upload" posture as timestamp detection.
    const { centres } = await getCentresAndBookings();
    const centre = centres.find(c => c.centreKey === req.params.centreKey);
    const firstTextFile = detections.find(d => d.text && d.text.trim().length >= 20);
    const { outcome, notesSummary } = firstTextFile
      ? await analyzeVisitFromTranscript(firstTextFile.text, centre?.name)
      : { outcome: null, notesSummary: null };

    await ensureBucket(BUCKETS.centreRecordings);
    const saved = [];
    for (const { file, detectedAt: fileDetectedAt } of detections) {
      const result = await db.execute({
        sql: `INSERT INTO centre_recordings (centre_key, filename, mimetype, filesize, detected_at, uploaded_by_email, uploaded_by_name)
              VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        args: [req.params.centreKey, file.originalname, file.mimetype, file.size, fileDetectedAt, req.user.email, req.user.name || req.user.email]
      });
      const recordingId = result.rows[0].id;
      const storagePath = `${req.params.centreKey}/${recordingId}.${extForMimetype(file.mimetype)}`;
      await uploadBuffer(BUCKETS.centreRecordings, storagePath, file.buffer, file.mimetype);
      await db.execute({ sql: 'UPDATE centre_recordings SET storage_path = ? WHERE id = ?', args: [storagePath, recordingId] });
      saved.push({ id: recordingId, filename: file.originalname, detectedAt: fileDetectedAt });
    }

    res.json({ recordings: saved, detectedAt, outcome, notesSummary });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/recordings/:recordingId/download', async (req, res) => {
  try {
    const file = (await getDb().execute({ sql: 'SELECT * FROM centre_recordings WHERE id = ?', args: [req.params.recordingId] })).rows[0];
    if (!file) return res.status(404).json({ error: 'Recording not found' });
    if (!file.storage_path) return res.status(404).json({ error: 'This recording has no stored content' });
    const buffer = await downloadAsBuffer(BUCKETS.centreRecordings, file.storage_path);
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
    const existing = await db.execute({ sql: 'SELECT storage_path FROM centre_recordings WHERE id = ?', args: [req.params.recordingId] });
    await db.execute({ sql: 'DELETE FROM centre_recordings WHERE id = ?', args: [req.params.recordingId] });
    if (existing.rows[0]?.storage_path) {
      try { await removeFile(BUCKETS.centreRecordings, existing.rows[0].storage_path); } catch { /* orphaned storage object, non-fatal */ }
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Relationship history — visits merged with recent bookings into one
// chronological feed. No lead_notes here: this app's 0 leads have ever
// reached signed_status='signed' in production, so there's no real
// leads-history to merge in yet (see centreMatchService.js — built and
// ready for once a centre does originate from a closed lead).
router.get('/:centreKey/activity', async (req, res) => {
  const parsed = parseCentreKey(req.params.centreKey);
  if (!parsed) return res.status(400).json({ error: 'Invalid centre key' });
  try {
    const visits = (await getDb().execute({
      sql: 'SELECT * FROM centre_visits WHERE centre_key = ? ORDER BY visit_date DESC',
      args: [req.params.centreKey]
    })).rows;
    const { centres, bookings } = await getCentresAndBookings();
    const centre = centres.find(c => c.centreKey === req.params.centreKey);
    const allForCentre = bookings.filter(b => (parsed.type === 'loc' ? b.locationId === parsed.id : b.clientId === parsed.id));
    const forCentre = allForCentre
      .sort((a, b) => new Date(b.bookingDate) - new Date(a.bookingDate))
      .slice(0, 10);

    const events = [
      ...visits.map(v => ({ type: 'visit', date: v.visit_date, data: v })),
      ...forCentre.map(b => ({ type: 'booking', date: b.bookingDate, data: b }))
    ].sort((a, b) => new Date(b.date) - new Date(a.date));

    // Decision Area 5's "full client timeline" — see
    // centreMilestoneService.js's header for why these are computed live
    // here rather than stored. allForCentre (not the sliced-to-10
    // `forCentre`) so "first/second booking" is genuinely the earliest
    // ones on record, not whatever happens to be in the 10 most recent.
    const milestones = computeSystemMilestones(centre, allForCentre);

    res.json({ events, milestones });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

module.exports = router;
// Attached rather than re-fetched: Territory Strategy (routes/micropods.js)
// needs the same live RT clients+bookings pull this file already caches —
// exporting the function lets it share the one in-memory cache instead of
// doubling the RT API calls on every load.
module.exports.getCentresAndBookings = getCentresAndBookings;
// Manual "refresh now" (SMS page, 25 Nov 2026): reuses the in-flight fetch if one is running.
module.exports.refreshCentresAndBookings = () => {
  if (!refreshInFlight) refreshInFlight = fetchCentresAndBookings().finally(() => { refreshInFlight = null; });
  return refreshInFlight;
};
module.exports.computeFillRateByPartner = computeFillRateByPartner;
// Client Retention (routes/leads.js) needs the same centre_visits lookup
// this file already has — exported rather than duplicated.
module.exports.visitsByCentreKey = visitsByCentreKey;
// Smart Routing (routes/routePlanner.js) needs the exact same due/not-due
// classification Centre 360 shows, never a second inconsistent definition.
module.exports.getDueCentreStops = getDueCentreStops;
module.exports.getCentreStopsByKeys = getCentreStopsByKeys;
// centreReactivationService needs the exact same booking<->centre key
// matching this file already does for dormancy (getLastBookingDates) —
// exported rather than re-derived, so a reactivation detection can never
// disagree with what this file's own dormancy math considers "this
// centre's bookings".
module.exports.indexBookingsByCentre = indexBookingsByCentre;
module.exports.bookingsForCentre = bookingsForCentre;
module.exports.getCentrePartnerAssignments = getCentrePartnerAssignments;
// Shared with services/wfpReportService.js (weekly/monthly partner report).
module.exports.centresWithNurture = centresWithNurture;
module.exports.partnerLabelForCentre = (c, assignments) => assignments[c.centreKey] || defaultCentreOwner(c);
module.exports.defaultCentreOwner = defaultCentreOwner;
module.exports.shortState = shortState;
module.exports.getLastBookingDates = getLastBookingDates;
module.exports.lastCancelReason = lastCancelReason;
module.exports.getHiddenCentreKeys = getHiddenCentreKeys;
