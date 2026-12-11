const express = require('express');
const router = express.Router();
const { requireAdmin } = require('../middleware/authMiddleware');
const { getDb } = require('../db/database');
const { getCentresAndBookings } = require('./centres');

// Uniform tracker (Liam, 8 Dec 2026): educators on Bambini shifts, with a
// checklist of whether they already have a RawTalent shirt and hat.
router.use(requireAdmin);

const FILLED = new Set([2, 3, 5]); // assigned, accepted, completed
const CLIENT_RE = /bambini/i;
const SIZES = ['XS', 'S', 'M', 'L', 'XL', '2XL', '3XL', '4XL', '5XL'];

// Performance score (Joy, 9 Dec 2026), past 12 months of RT bookings:
//   +1 per completed shift, +1 more if it was in the past 90 days
//   +5 per booking a centre requested them on by name
//   +10 per centre that has them tagged as a favourite in HeartBeat
//   -5 per shift the educator cancelled
const cancelReasons = require('../services/cancelReasons');
const W = { shift: 1, recent: 1, requested: 5, favourite: 10, cancelled: -5 };

router.get('/', async (req, res) => {
  try {
    const scope = req.query.scope === 'all' ? 'all' : 'bambini';
    const db = getDb();
    const [{ bookings, centres }, uniRows, favRows] = await Promise.all([
      getCentresAndBookings(),
      db.execute({ sql: 'SELECT * FROM educator_uniforms', args: [] }),
      db.execute({ sql: "SELECT candidate_user_id, count(DISTINCT centre_key)::int AS n FROM centre_educator_relationships WHERE relationship_type = 'favourite' GROUP BY 1", args: [] })
    ]);
    const nameByKey = new Map(centres.map(c => [c.centreKey, c.name]));
    const centreName = b => nameByKey.get(`loc:${b.locationId}`) || nameByKey.get(`client:${b.clientId}`) || '';
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Australia/Melbourne' });
    const recentFrom = new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10);
    const yearFrom = new Date(Date.now() - 366 * 86400000).toISOString().slice(0, 10);
    const favById = new Map(favRows.rows.map(r => [String(r.candidate_user_id), r.n]));
    const uniById = new Map(uniRows.rows.map(r => [String(r.educator_user_id), r]));

    const eds = new Map();
    const get = (id, nm) => {
      let e = eds.get(id);
      if (!e) eds.set(id, e = { educatorUserId: id, name: nm || '', completed: 0, recent: 0, requested: 0, cancelled: 0, upcoming: 0, bambiniShifts: 0, lastShift: null, nextShift: null, bambiniCentres: new Set() });
      if (!e.name && nm) e.name = nm;
      return e;
    };
    for (const b of bookings) {
      const d = String(b.bookingDate || '').slice(0, 10);
      if (!d || d < yearFrom) continue;
      if (b.requestedCandidateId && [2, 3, 5].includes(b.statusId) && String(b.requestedCandidateId) === String(b.assignedUserId)) get(String(b.assignedUserId), b.assignedCandidateName).requested++;
      if (b.statusId === 6) {
        // RT clears assignedUserId on cancel; the educator is the last one assigned in the booking history.
        if (d < today && cancelReasons.classify(b).group === 'educator') {
          const h = [...(Array.isArray(b.history) ? b.history : [])].reverse().find(x => Number(x.assignedUserId) > 0);
          if (h) get(String(h.assignedUserId), h.assignedUserName).cancelled++;
        }
        continue;
      }
      if (!b.assignedUserId) continue;
      const id = String(b.assignedUserId);
      if (!FILLED.has(b.statusId)) continue;
      const e = get(id, b.assignedCandidateName);
      const bam = CLIENT_RE.test(centreName(b));
      if (bam) { e.bambiniShifts++; e.bambiniCentres.add(centreName(b).replace(/^Bambini Early Learning Centre\s*-\s*/i, '')); }
      if (d >= today) { e.upcoming++; if (!e.nextShift || d < e.nextShift) e.nextShift = d; }
      else if (b.statusId === 5) { e.completed++; if (d >= recentFrom) e.recent++; if (!e.lastShift || d > e.lastShift) e.lastShift = d; }
    }
    const keep = [...eds.values()].filter(e => scope === 'all' ? (e.completed > 0 || uniById.has(e.educatorUserId)) : (e.bambiniShifts > 0 || uniById.has(e.educatorUserId)));
    for (const id of uniById.keys()) if (!eds.has(id)) keep.push(get(id, ''));
    const ids = keep.map(e => e.educatorUserId);
    const cand = ids.length ? (await db.execute({ sql: `SELECT user_id::text AS user_id, first_name, last_name, contact_no, email, suburb, raw->'banHistory' AS bans FROM rt_candidates_cache WHERE user_id::text = ANY(?)`, args: [ids] })).rows : [];
    const candById = new Map(cand.map(r => [r.user_id, r]));
    let educators = keep.map(e => {
      const c = candById.get(e.educatorUserId) || {};
      const u = uniById.get(e.educatorUserId) || {};
      const favourites = favById.get(e.educatorUserId) || 0;
      const score = e.completed * W.shift + e.recent * W.recent + e.requested * W.requested + favourites * W.favourite + e.cancelled * W.cancelled;
      return {
        ...e, bambiniCentres: [...e.bambiniCentres].sort(), favourites, score,
        name: [c.first_name, c.last_name].filter(Boolean).join(' ').trim() || e.name || `RT ${e.educatorUserId}`,
        phone: c.contact_no || null, suburb: c.suburb || null,
        banned: (Array.isArray(c.bans) ? c.bans : []).filter(x => x && x.isCurrentlyBanned).map(x => ({
          centre: String(x.locationName || x.clientName || '').trim(), reason: x.banMessage && x.banMessage !== 'N/A' ? x.banMessage : null,
          date: x.createdDate ? String(x.createdDate).slice(0, 10) : null })),
        hasShirt: !!u.has_shirt, hasHat: !!u.has_hat, shirtSize: u.shirt_size || null, notes: u.notes || null, onUniformList: uniById.has(e.educatorUserId),
        email: c.email || null, sendStatus: u.send_status || null, hatSize: u.hat_size || null, postalAddress: u.postal_address || null,
        emailVerified: !!u.email_verified, sentAt: u.sent_at || null, sentBy: u.sent_by || null
      };
    }).sort((a, b) => (b.score - a.score) || a.name.localeCompare(b.name));
    if (scope === 'all') educators = educators.filter((e, i) => i < 300 || e.onUniformList);
    educators.forEach((e, i) => { e.rank = i + 1; });
    res.json({ scope, educators, sizes: SIZES, weights: W, generatedAt: new Date().toISOString() });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// Only the fields sent change, so each checkbox saves on its own.
// Only the fields sent change, so each checkbox saves on its own.
const SEND = ['prep', 'ready', 'sent'];
router.put('/:educatorUserId', async (req, res) => {
  const b = req.body || {};
  if ('shirtSize' in b && b.shirtSize && !SIZES.includes(b.shirtSize)) return res.status(400).json({ error: 'Invalid size' });
  if ('sendStatus' in b && b.sendStatus && !SEND.includes(b.sendStatus)) return res.status(400).json({ error: 'Invalid send status' });
  try {
    const db = getDb();
    const id = String(req.params.educatorUserId);
    const ex = (await db.execute({ sql: 'SELECT * FROM educator_uniforms WHERE educator_user_id = ?', args: [id] })).rows[0] || {};
    const bool = (k, col) => (k in b ? !!b[k] : !!ex[col]);
    const val = (k, col) => (k in b ? (b[k] === '' || b[k] == null ? null : String(b[k]).trim() || null) : (ex[col] ?? null));
    const status = val('sendStatus', 'send_status');
    const row = { shirt: val('shirtSize', 'shirt_size'), addr: val('postalAddress', 'postal_address'), ev: bool('emailVerified', 'email_verified') };
    // Liam: nothing reaches his list without a verified email, a physical address and sizes.
    if ((status === 'ready' || status === 'sent') && 'sendStatus' in b && status !== ex.send_status && (!row.ev || !row.addr || !(row.shirt || (ex.has_shirt && val('hatSize', 'hat_size')))))
      return res.status(400).json({ error: 'Verify the email and add the physical address and shirt size (or hat size, if they already have a shirt) first' });
    const sentNow = status === 'sent' && ex.send_status !== 'sent';
    await db.execute({
      sql: `INSERT INTO educator_uniforms (educator_user_id, has_shirt, has_hat, shirt_size, notes, updated_by, send_status, hat_size, postal_address, email_verified, sent_at, sent_by)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (educator_user_id) DO UPDATE SET has_shirt = excluded.has_shirt, has_hat = excluded.has_hat,
              shirt_size = excluded.shirt_size, notes = excluded.notes, updated_by = excluded.updated_by, updated_at = now(),
              send_status = excluded.send_status, hat_size = excluded.hat_size, postal_address = excluded.postal_address,
              email_verified = excluded.email_verified, sent_at = excluded.sent_at, sent_by = excluded.sent_by`,
      args: [id, sentNow ? true : bool('hasShirt', 'has_shirt'), sentNow ? true : bool('hasHat', 'has_hat'), row.shirt, val('notes', 'notes'), req.user.email,
        status, val('hatSize', 'hat_size'), row.addr, row.ev,
        status === 'sent' ? (sentNow ? new Date().toISOString() : ex.sent_at) : null,
        status === 'sent' ? (sentNow ? req.user.email : ex.sent_by) : null]
    });
    res.json((await db.execute({ sql: 'SELECT * FROM educator_uniforms WHERE educator_user_id = ?', args: [id] })).rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
