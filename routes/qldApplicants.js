// GET /api/qld-applicants — JSON list of everyone who applied to the open QLD JobAdder ads,
// with their RT registration. Called every 2h by the Apps Script in the QLD applicants Google
// Sheet (Joy, 1 Dec 2026). Auth: a HeartBeat personal access token (Settings → access tokens)
// as "Authorization: Bearer ...", same rule as the MCP endpoint. Read-only.
const express = require('express');
const router = express.Router();
const mcpTokens = require('../services/mcpTokenService');
const svc = require('../services/qldApplicantsSheetService');
const { getDb } = require('../db/database');

// Also accepts a Google identity token from the sheet's Apps Script (ScriptApp.getIdentityToken(),
// 3 Dec 2026), so no HeartBeat token has to be pasted: Google signs it for whoever installed the
// script, and that person must be a HeartBeat user allowed to connect MCP.
async function googleUser(idToken) {
  const r = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(idToken));
  if (!r.ok) return null;
  const t = await r.json();
  if (!['accounts.google.com', 'https://accounts.google.com'].includes(t.iss) || String(t.email_verified) !== 'true' || !/\.apps\.googleusercontent\.com$/.test(t.aud || '')) return null;
  const u = (await getDb().execute({ sql: 'SELECT email, role FROM users WHERE lower(email) = lower(?) AND COALESCE(active, TRUE)', args: [t.email] })).rows[0];
  return u || null;
}

router.get('/', async (req, res) => {
  const auth = req.headers['authorization'] || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : null;
  const user = !token ? null : token.split('.').length === 3 ? await googleUser(token).catch(() => null) : await mcpTokens.verifyToken(token);
  if (!user || !mcpTokens.canConnectMcp(user.email, user.role)) return res.status(401).json({ error: 'Invalid or missing access token' });
  try {
    res.json({ generatedAt: new Date().toISOString(), applicants: await svc.collect() });
  } catch (err) {
    console.error('QLD applicants endpoint error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
