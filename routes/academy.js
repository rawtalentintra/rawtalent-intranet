const express = require('express');
const router = express.Router();
const { requireAdmin } = require('../middleware/authMiddleware');
const { getDb } = require('../db/database');

// Sales Academy progress (Joy, 10 Dec 2026). Content lives in views/academy.html.
router.use((req, res, next) => req.isAuthenticated() ? next() : res.status(401).json({ error: 'Not signed in' }));

router.get('/progress', async (req, res) => {
  try {
    const rows = (await getDb().execute({ sql: 'SELECT lesson_id, score, total, completed_at FROM academy_progress WHERE user_email = ?', args: [req.user.email] })).rows;
    res.json({ name: req.user.name || '', progress: rows });
  } catch (e) { console.error('academy progress', e); res.status(500).json({ error: 'Could not load progress' }); }
});

router.post('/progress', async (req, res) => {
  try {
    const lessonId = String(req.body.lessonId || '');
    if (!/^[a-z0-9-]{1,60}$/.test(lessonId)) return res.status(400).json({ error: 'Bad lesson' });
    const score = Number.isInteger(req.body.score) ? req.body.score : null;
    const total = Number.isInteger(req.body.total) ? req.body.total : null;
    await getDb().execute({
      sql: `INSERT INTO academy_progress (user_email, lesson_id, score, total, completed_at) VALUES (?, ?, ?, ?, now())
            ON CONFLICT (user_email, lesson_id) DO UPDATE SET
              score = GREATEST(COALESCE(academy_progress.score, 0), COALESCE(EXCLUDED.score, 0)),
              total = COALESCE(EXCLUDED.total, academy_progress.total), completed_at = now()`,
      args: [req.user.email, lessonId, score, total]
    });
    res.json({ ok: true });
  } catch (e) { console.error('academy save', e); res.status(500).json({ error: 'Could not save' }); }
});

// Team view for admins: who has finished what.
router.get('/team', requireAdmin, async (req, res) => {
  try {
    const rows = (await getDb().execute({ sql: `SELECT p.user_email, u.name, p.lesson_id, p.score, p.total, p.completed_at
      FROM academy_progress p LEFT JOIN users u ON lower(u.email) = lower(p.user_email) ORDER BY p.user_email, p.completed_at`, args: [] })).rows;
    res.json({ rows });
  } catch (e) { console.error('academy team', e); res.status(500).json({ error: 'Could not load' }); }
});

module.exports = router;
