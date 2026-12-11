// Webex caller ID sync, Joy only (super_admin). See services/webexContactsService.js.
const express = require('express');
const router = express.Router();
const { requireSuperAdmin } = require('../middleware/authMiddleware');
const svc = require('../services/webexContactsService');

router.get('/status', requireSuperAdmin, async (req, res) => {
  try { res.json(await svc.status()); } catch (e) { res.status(500).json({ error: e.message }); }
});

// ?dry=1 shows what would change without touching Webex.
router.post('/sync', requireSuperAdmin, async (req, res) => {
  try { res.json(await svc.sync({ dryRun: req.query.dry === '1' })); } catch (e) { res.status(500).json({ error: e.message }); }
});
router.get('/sync', requireSuperAdmin, async (req, res) => {
  try { res.json(await svc.sync({ dryRun: req.query.dry !== '0' })); } catch (e) { res.status(500).json({ error: e.message }); }
});

// Paste a new RawTalent-WF refresh token (from developer.webex.com → RawTalent-WF →
// Org Authorizations) after the app's scopes change. Joy only; the token is never shown back.
router.get('/token', requireSuperAdmin, (req, res) => {
  res.send(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Webex token</title>
  <body style="font-family:system-ui;background:#f5f7fb;padding:24px;max-width:640px;margin:auto">
  <h2>Update HeartBeat's Webex token</h2>
  <ol><li>developer.webex.com → My Webex Apps → <b>RawTalent-WF</b></li>
  <li>Org Authorizations → pick <b>Raw Talent Recruitment</b> → copy the <b>Refresh token</b></li>
  <li>Paste it below and save.</li></ol>
  <form method="post"><textarea name="refresh" rows="4" style="width:100%" required></textarea>
  <p><button style="padding:8px 16px">Save token</button></p></form></body>`);
});
router.post('/token', requireSuperAdmin, express.urlencoded({ extended: false }), async (req, res) => {
  const refresh = String(req.body.refresh || '').trim();
  if (refresh.length < 40) return res.status(400).send('That does not look like a refresh token.');
  try {
    const { getDb } = require('../db/database');
    await getDb().execute({ sql: `UPDATE webex_auth_state SET refresh_token = ?, access_token = NULL, access_token_expires_at = 0, updated_at = now() WHERE id = 1`, args: [refresh] });
    const st = await svc.status();
    res.send(`<p style="font-family:system-ui;padding:24px">Saved. Webex connection: ${st.connected ? 'working' : 'NOT working, check the token'}. <a href="/auth/webex-contacts/sync">Run a dry run</a></p>`);
  } catch (e) { res.status(500).send('Failed: ' + e.message); }
});


// CSV route: upload Control Hub's contacts export, download only new/changed contacts.
router.get('/csv', requireSuperAdmin, (req, res) => {
  res.send(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Webex contacts CSV</title>
  <body style="font-family:system-ui;background:#f5f7fb;padding:24px;max-width:680px;margin:auto">
  <h2>Webex contacts: weekly CSV</h2>
  <ol><li>Control Hub → Users → <b>Contacts</b> → Manage contacts → Create or edit via CSV → <b>Export</b> the current contacts.</li>
  <li>Pick that file below and click <b>Build CSV</b> (takes a minute, it reads RT educators and centres).</li>
  <li>Back in Control Hub → Manage contacts → <b>Create or edit via CSV</b> → upload the downloaded file.</li></ol>
  <p><input type="file" id="f" accept=".csv"> <button id="b" style="padding:8px 16px">Build CSV</button></p><p id="s"></p>
  <script>
  document.getElementById('b').onclick = async () => {
    const f = document.getElementById('f').files[0]; const s = document.getElementById('s');
    if (!f) { s.textContent = 'Pick the export first.'; return; }
    s.textContent = 'Working…';
    const r = await fetch('/auth/webex-contacts/csv', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: await f.text() });
    if (!r.ok) { s.textContent = 'Failed: ' + await r.text(); return; }
    const st = JSON.parse(r.headers.get('X-Stats') || '{}');
    const a = document.createElement('a'); a.href = URL.createObjectURL(await r.blob());
    a.download = 'webex-contacts-update-' + new Date().toISOString().slice(0, 10) + '.csv'; a.click();
    s.textContent = 'Done: ' + st.created + ' new, ' + st.edited + ' changed (' + st.inExport + ' numbers already in Webex). JobAdder: ' + st.jobAdder;
  };
  </script></body>`);
});
router.post('/csv', requireSuperAdmin, express.text({ type: '*/*', limit: '25mb' }), async (req, res) => {
  try {
    const { csv, stats } = await svc.buildCsv(typeof req.body === 'string' ? req.body : '');
    res.set('Content-Type', 'text/csv; charset=utf-8').set('X-Stats', JSON.stringify(stats)).send(csv);
  } catch (e) { res.status(500).send(e.message); }
});

module.exports = router;
