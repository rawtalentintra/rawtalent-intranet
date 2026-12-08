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

router.get('/', async (req, res) => {
  try {
    const db = getDb();
    const [{ bookings, centres }, uniRows] = await Promise.all([
      getCentresAndBookings(),
      db.execute({ sql: 'SELECT * FROM educator_uniforms', args: [] })
    ]);
    const nameByKey = new Map(centres.map(c => [c.centreKey, c.name]));
    const centreName = b => nameByKey.get(`loc:${b.locationId}`) || nameByKey.get(`client:${b.clientId}`) || '';
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Australia/Melbourne' });
    const byEdu = new Map();
    for (const b of bookings) {
      if (!FILLED.has(b.statusId) || !b.assignedUserId) continue;
      const centre = centreName(b);
      if (!CLIENT_RE.test(centre)) continue;
      const id = String(b.assignedUserId);
      const d = String(b.bookingDate || '').slice(0, 10);
      const e = byEdu.get(id) || { educatorUserId: id, name: b.assignedCandidateName || '', shifts: 0, upcoming: 0, lastShift: null, nextShift: null, centres: new Set() };
      e.shifts++;
      e.centres.add(centre.replace(/^Bambini Early Learning Centre\s*-\s*/i, ''));
      if (d >= today) { e.upcoming++; if (!e.nextShift || d < e.nextShift) e.nextShift = d; }
      else if (!e.lastShift || d > e.lastShift) e.lastShift = d;
      byEdu.set(id, e);
    }
    const ids = [...byEdu.keys()];
    const cand = ids.length ? (await db.execute({ sql: `SELECT user_id::text AS user_id, first_name, last_name, contact_no, email FROM rt_candidates_cache WHERE user_id::text = ANY(?)`, args: [ids] })).rows : [];
    const candById = new Map(cand.map(r => [r.user_id, r]));
    const uniById = new Map(uniRows.rows.map(r => [String(r.educator_user_id), r]));
    const educators = [...byEdu.values()].map(e => {
      const c = candById.get(e.educatorUserId) || {};
      const u = uniById.get(e.educatorUserId) || {};
      return {
        ...e, centres: [...e.centres].sort(),
        name: [c.first_name, c.last_name].filter(Boolean).join(' ') || e.name,
        phone: c.contact_no || null, email: c.email || null,
        hasShirt: !!u.has_shirt, hasHat: !!u.has_hat, shirtSize: u.shirt_size || null, notes: u.notes || null,
        updatedBy: u.updated_by || null, updatedAt: u.updated_at || null
      };
    }).sort((a, b) => (b.upcoming - a.upcoming) || (b.shifts - a.shifts) || a.name.localeCompare(b.name));
    res.json({ educators, sizes: SIZES, generatedAt: new Date().toISOString() });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// Only the fields sent change, so each checkbox saves on its own.
router.put('/:educatorUserId', async (req, res) => {
  const b = req.body || {};
  if ('shirtSize' in b && b.shirtSize && !SIZES.includes(b.shirtSize)) return res.status(400).json({ error: 'Invalid size' });
  try {
    const db = getDb();
    const id = String(req.params.educatorUserId);
    const ex = (await db.execute({ sql: 'SELECT * FROM educator_uniforms WHERE educator_user_id = ?', args: [id] })).rows[0] || {};
    const bool = (k, col) => (k in b ? !!b[k] : !!ex[col]);
    const val = (k, col) => (k in b ? (b[k] === '' ? null : b[k]) : (ex[col] ?? null));
    await db.execute({
      sql: `INSERT INTO educator_uniforms (educator_user_id, has_shirt, has_hat, shirt_size, notes, updated_by)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT (educator_user_id) DO UPDATE SET has_shirt = excluded.has_shirt, has_hat = excluded.has_hat,
              shirt_size = excluded.shirt_size, notes = excluded.notes, updated_by = excluded.updated_by, updated_at = now()`,
      args: [id, bool('hasShirt', 'has_shirt'), bool('hasHat', 'has_hat'), val('shirtSize', 'shirt_size'), val('notes', 'notes'), req.user.email]
    });
    res.json((await db.execute({ sql: 'SELECT * FROM educator_uniforms WHERE educator_user_id = ?', args: [id] })).rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
