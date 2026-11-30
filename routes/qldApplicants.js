// GET /api/qld-applicants — JSON list of everyone who applied to the open QLD JobAdder ads,
// with their RT registration. Called every 2h by the Apps Script in the QLD applicants Google
// Sheet (Joy, 1 Dec 2026). Auth: a HeartBeat personal access token (Settings → access tokens)
// as "Authorization: Bearer ...", same rule as the MCP endpoint. Read-only.
const express = require('express');
const router = express.Router();
const mcpTokens = require('../services/mcpTokenService');
const svc = require('../services/qldApplicantsSheetService');

router.get('/', async (req, res) => {
  const auth = req.headers['authorization'] || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : null;
  const user = token ? await mcpTokens.verifyToken(token) : null;
  if (!user || !mcpTokens.canConnectMcp(user.email, user.role)) return res.status(401).json({ error: 'Invalid or missing access token' });
  try {
    res.json({ generatedAt: new Date().toISOString(), applicants: await svc.collect() });
  } catch (err) {
    console.error('QLD applicants endpoint error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
