const { getDb, transaction } = require('../db/database');
const rtApi = require('./rtApiReportService');

// A sync "stuck" in 'running' for longer than this is treated as dead (a
// crashed/redeployed process, not an actual slow sync — a real full sync
// is well under 2 minutes) and can be started over rather than blocking
// Sync Now forever.
const STALE_RUNNING_MS = 20 * 60 * 1000;
const UPSERT_BATCH_SIZE = 500;

async function getSyncState() {
  const row = (await getDb().execute('SELECT * FROM rt_candidates_sync_state WHERE id = 1')).rows[0];
  return row || null;
}

function isSyncRunning(state) {
  if (!state || state.status !== 'running') return false;
  if (!state.started_at) return false;
  return Date.now() - new Date(state.started_at).getTime() < STALE_RUNNING_MS;
}

// Same 30-days-out rule the Candidate detail view already uses client-side
// (candidateExpiringDocsCount in admin.html) — kept in sync deliberately so
// the cached count always means the same thing as what a reviewer sees when
// they actually open the candidate.
//
// isExpiry is NOT "already expired" — verified against real production data
// (2026-08-30): 18,392 of 25,818 isExpiry=true requirements have a real,
// non-expired expiryDate (most just a normal future date), vs. 7,426 that
// are genuinely expired. It means "this requirement TYPE tracks an expiry
// date at all" (as opposed to a one-time document with no expiry concept),
// not a live expired/expiring flag — a previous version of this function
// (and 3 other copies of the same logic, in routes/micropods.js and twice
// in admin.html) treated isExpiry=true alone as "expiring", which massively
// over-counted compliance issues company-wide and, in routes/micropods.js,
// pushed a huge share of Micropods' educator segmentation into "Onboarding
// Supply" that should have landed in "Available & Engaged" (confirmed live:
// fixing just this took Onboarding Supply in SA from 159 down to 80, and
// surfaced 78 real Available & Engaged educators that had been invisible).
// Real expiryDate, compared to the actual date, is the only signal that
// means anything here — excluding RT's two sentinel dates, which aren't
// real dates at all: '0001-01-01' (unset) and '9999-12-31' (this instance
// never expires).
// Qualification/Course of Study has NO real expiry concept at all (see
// admin.html's NO_EXPIRY_REQUIREMENT_NAMES comment for the full evidence —
// a childcare qualification, once conferred, never expires, unlike WWCC/
// Police Check/First Aid which have real renewal cycles). Excluded by name
// on top of the two sentinel dates below, since a handful of real
// candidates carry a human-typed far-future placeholder here instead of
// RT's usual '9999-12-31' sentinel (confirmed by OCR-checking 22 real
// submitted certificates: zero print any expiry date at all).
const NO_EXPIRY_REQUIREMENT_NAMES = new Set(['Qualification/Course of Study']);

function expiringDocsCount(candidate) {
  const soon = Date.now() + 30 * 24 * 60 * 60 * 1000;
  return (candidate.attachedRequirements || []).filter(req => {
    if (NO_EXPIRY_REQUIREMENT_NAMES.has(req.requirementName)) return false;
    if (!req.expiryDate) return false;
    const dateStr = String(req.expiryDate).slice(0, 10);
    if (dateStr === '0001-01-01' || dateStr === '9999-12-31') return false;
    const t = new Date(req.expiryDate).getTime();
    return !isNaN(t) && t < soon;
  }).length;
}

function firstSuburb(candidate) {
  return (candidate.addresses || []).map(a => a.suburb).find(Boolean) || null;
}

// Fetches every candidate from RT (the slow part, ~60s+ for ~25k records)
// FIRST, entirely in memory, before touching the database at all — if RT
// times out or errors partway through, this throws and the existing cache
// is never touched, so a failed sync degrades to "a bit stale," never to
// "half overwritten." The actual DB write then happens as one transaction
// (db/database.js's transaction helper) so a crash mid-write rolls back
// completely rather than leaving some rows from this sync and some from
// the last one.
async function syncAllCandidates(triggeredBy) {
  const current = await getSyncState();
  if (isSyncRunning(current)) {
    throw new Error(`A sync is already in progress (started ${current.started_at}).`);
  }

  const db = getDb();
  const startedAt = new Date();
  await db.execute({
    sql: `UPDATE rt_candidates_sync_state SET status = 'running', started_at = ?, finished_at = NULL, error_message = NULL, triggered_by = ? WHERE id = 1`,
    args: [startedAt.toISOString(), triggeredBy || 'schedule']
  });

  let candidates, failedPages;
  try {
    ({ items: candidates, failedPages } = await rtApi.fetchAllPages('candidates', {}, { tolerateFailures: true }));
  } catch (err) {
    await db.execute({
      sql: `UPDATE rt_candidates_sync_state SET status = 'failed', finished_at = now(), error_message = ? WHERE id = 1`,
      args: [err.message.slice(0, 2000)]
    });
    throw err;
  }

  const COLUMNS_PER_ROW = 12;
  try {
    await transaction(async (tx) => {
      for (let i = 0; i < candidates.length; i += UPSERT_BATCH_SIZE) {
        const batch = candidates.slice(i, i + UPSERT_BATCH_SIZE);
        const values = [];
        const rowPlaceholders = batch.map(c => {
          values.push(
            c.userId, c.firstName || null, c.lastName || null, c.email || null, c.contactNo || null,
            !!c.isActive, !!c.isDeleted, c.status ?? null, firstSuburb(c),
            c.createdDate || null, expiringDocsCount(c), JSON.stringify(c)
          );
          return `(${Array(COLUMNS_PER_ROW).fill('?').join(',')})`;
        });
        await tx.execute({
          sql: `INSERT INTO rt_candidates_cache
                  (user_id, first_name, last_name, email, contact_no, is_active, is_deleted, status, suburb, created_date, expiring_docs_count, raw)
                VALUES ${rowPlaceholders.join(',')}
                ON CONFLICT (user_id) DO UPDATE SET
                  first_name = excluded.first_name, last_name = excluded.last_name, email = excluded.email,
                  contact_no = excluded.contact_no, is_active = excluded.is_active, is_deleted = excluded.is_deleted,
                  status = excluded.status, suburb = excluded.suburb, created_date = excluded.created_date,
                  expiring_docs_count = excluded.expiring_docs_count, raw = CASE WHEN rt_candidates_cache.raw IS DISTINCT FROM excluded.raw THEN excluded.raw ELSE rt_candidates_cache.raw END, synced_at = now()`,
          args: values
        });
      }

      // Anything not touched by this sync (still carrying the OLD
      // synced_at) no longer exists in RT's result set — remove it so the
      // cache doesn't accumulate candidates RT has actually deleted. Only
      // safe when EVERY page came back — a page RT genuinely couldn't
      // serve (see fetchAllPages' tolerateFailures) means we don't
      // actually know the true current population, so skipping this on a
      // partial fetch is the difference between "stale row cleanup" and
      // wrongly deleting real, valid candidates just because their page
      // happened to fail this run.
      if (!failedPages.length) {
        await tx.execute({ sql: 'DELETE FROM rt_candidates_cache WHERE synced_at < ?', args: [startedAt.toISOString()] });
      }
    });
  } catch (err) {
    await db.execute({
      sql: `UPDATE rt_candidates_sync_state SET status = 'failed', finished_at = now(), error_message = ? WHERE id = 1`,
      args: [err.message.slice(0, 2000)]
    });
    throw err;
  }

  // Status still reads 'success' even with skipped pages — candidate_count
  // is honestly the count actually synced, not a lie, and the admin UI
  // only ever renders error_message when status is 'failed' (see
  // views/admin.html's loadCandidatesSyncStatus). The note still lands in
  // the DB/API response for anyone who checks directly, and every skipped
  // page is already logged server-side (see fetchAllPages' console.error).
  const finishedAt = new Date();
  const partialNote = failedPages.length
    ? `Synced with ${failedPages.length} page(s) skipped (RT returned a persistent error for pages: ${failedPages.join(', ')}) — cache cleanup was skipped this run so no real candidates got dropped.`
    : null;
  await db.execute({
    sql: `UPDATE rt_candidates_sync_state SET status = 'success', finished_at = ?, candidate_count = ?, duration_ms = ?, error_message = ? WHERE id = 1`,
    args: [finishedAt.toISOString(), candidates.length, finishedAt.getTime() - startedAt.getTime(), partialNote]
  });

  return { count: candidates.length, durationMs: finishedAt.getTime() - startedAt.getTime(), failedPages, startedAt };
}

// RT's paged candidate list fails on the same ~80 pages every night (see
// rtApiReportService.fetchAllPages), so about a third of candidates never
// refreshed and Micropods drifted from RT (found 2026-10-21: 1,807 of 4,865
// Active/In Progress educators were 3+ days stale, some since mid-September).
// RT's by-id endpoint serves those same people fine, so after each sync every
// row the paged fetch missed is re-fetched one by one. Upserts only into our
// own cache; never writes to RT.
async function upsertCandidates(list) {
  const db = getDb();
  for (const c of list) {
    await db.execute({
      sql: `INSERT INTO rt_candidates_cache
              (user_id, first_name, last_name, email, contact_no, is_active, is_deleted, status, suburb, created_date, expiring_docs_count, raw)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT (user_id) DO UPDATE SET
              first_name = excluded.first_name, last_name = excluded.last_name, email = excluded.email,
              contact_no = excluded.contact_no, is_active = excluded.is_active, is_deleted = excluded.is_deleted,
              status = excluded.status, suburb = excluded.suburb, created_date = excluded.created_date,
              expiring_docs_count = excluded.expiring_docs_count, raw = CASE WHEN rt_candidates_cache.raw IS DISTINCT FROM excluded.raw THEN excluded.raw ELSE rt_candidates_cache.raw END, synced_at = now()`,
      args: [c.userId, c.firstName || null, c.lastName || null, c.email || null, c.contactNo || null,
        !!c.isActive, !!c.isDeleted, c.status ?? null, firstSuburb(c), c.createdDate || null, expiringDocsCount(c), JSON.stringify(c)]
    });
  }
}

// Fetch a list of candidates live from RT by id (a few at a time), refresh
// them in the cache, and return the fresh records.
async function fetchCandidatesLive(ids, { concurrency = 6, onProgress } = {}) {
  const out = [], failed = [];
  let i = 0, done = 0;
  async function worker() {
    while (i < ids.length) {
      const id = ids[i++];
      try { const c = await rtApi.fetchById('candidates', id); if (c) out.push(c); }
      catch (err) { failed.push(id); }
      done++; if (onProgress && done % 25 === 0) onProgress(done, ids.length);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  for (let k = 0; k < out.length; k += 200) await upsertCandidates(out.slice(k, k + 200));
  return { candidates: out, failed };
}

let staleRefreshRunning = false;
async function refreshStaleCandidates({ olderThanHours = 20 } = {}) {
  if (staleRefreshRunning) return { skipped: true };
  staleRefreshRunning = true;
  try {
    const ids = (await getDb().execute({
      sql: `SELECT user_id FROM rt_candidates_cache
            WHERE is_deleted IS NOT TRUE AND synced_at < now() - make_interval(hours => ?)
            ORDER BY (status = 8), synced_at`,
      args: [olderThanHours]
    })).rows.map(r => r.user_id);
    const started = Date.now();
    const { candidates, failed } = await fetchCandidatesLive(ids);
    console.log(`RT stale candidate refresh: ${candidates.length}/${ids.length} refreshed by id, ${failed.length} failed, ${Math.round((Date.now() - started) / 1000)}s.`);
    return { stale: ids.length, refreshed: candidates.length, failed: failed.length };
  } finally { staleRefreshRunning = false; }
}

// After a daytime sync (Joy, 30 Nov 2026: RT showed 30 VIC Awaiting Activation, HeartBeat 28).
// RT's paged list skips the same ~80 pages every run, so people on them only refreshed at night.
// Re-fetch by id everyone this sync missed who is still in the pipeline (not Do Not Use / Not
// Interested, still active): a few hundred, a few minutes.
async function refreshSkippedPipeline(since) {
  if (staleRefreshRunning) return { skipped: true };
  staleRefreshRunning = true;
  try {
    const ids = (await getDb().execute({
      sql: `SELECT user_id FROM rt_candidates_cache
            WHERE is_deleted IS NOT TRUE AND is_active = true AND coalesce(status, -1) NOT IN (4, 8) AND synced_at < ?
            ORDER BY synced_at`,
      args: [new Date(since).toISOString()]
    })).rows.map(r => r.user_id);
    const { candidates, failed } = await fetchCandidatesLive(ids);
    console.log(`RT skipped-pipeline refresh: ${candidates.length}/${ids.length} refreshed by id, ${failed.length} failed.`);
    return { missed: ids.length, refreshed: candidates.length, failed: failed.length };
  } finally { staleRefreshRunning = false; }
}

module.exports = { refreshSkippedPipeline, syncAllCandidates, getSyncState, isSyncRunning, refreshStaleCandidates, fetchCandidatesLive, upsertCandidates };
