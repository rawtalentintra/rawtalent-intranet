// Customer.io journey metrics for HeartBeat (Joy, 1 Dec 2026).
// Read-only: pulls running journeys + per-email numbers from the Customer.io
// App API (CUSTOMERIO_APP_API_KEY), keeps one snapshot per Melbourne day in
// cio_journey_snapshots, powers the Desktop "Journeys" page, and sends Joy a
// morning Slack DM with yesterday's numbers and anything that needs a look.
const { getDb } = require('../db/database');

const API = (process.env.CUSTOMERIO_REGION === 'eu') ? 'https://api-eu.customer.io' : 'https://api.customer.io';
const TZ = 'Australia/Melbourne';
const DAYS = 30;
const CACHE_MS = 30 * 60 * 1000;
const REPORT_TO = ['joy@rawtalent.com.au'];
const SKIP_IDS = new Set(['54']); // SMS replies → HeartBeat inbox (plumbing, not a journey)
const SKIP_NAME = /centre name sync/i;

function key() { return process.env.CUSTOMERIO_APP_API_KEY; }

async function get(path, params = {}) {
  const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null)).toString();
  const url = `${API}${path}${qs ? '?' + qs : ''}`;
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await fetch(url, { headers: { Authorization: `Bearer ${key()}`, Accept: 'application/json' } });
    if (r.status === 429) { await new Promise(res => setTimeout(res, 1200 * (attempt + 1))); continue; }
    const text = await r.text();
    if (!r.ok) { const e = new Error(`Customer.io ${r.status} on ${path}: ${text.slice(0, 200)}`); e.status = r.status; throw e; }
    try { return JSON.parse(text); } catch { return {}; }
  }
  throw new Error(`Customer.io rate limit on ${path}`);
}

const melbDay = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(d);
function melbMidnightUnix(daysAgo) {
  // Midnight Melbourne `daysAgo` days before today, as Unix seconds.
  const day = melbDay(new Date(Date.now() - daysAgo * 86400000));
  for (const off of [11, 10]) { // AEDT / AEST
    const t = Date.parse(`${day}T00:00:00+${String(off).padStart(2, '0')}:00`) / 1000;
    if (melbDay(new Date(t * 1000)) === day && melbDay(new Date((t - 3600) * 1000)) !== day) return t;
  }
  return Date.parse(`${day}T00:00:00+10:00`) / 1000;
}

const arr = v => Array.isArray(v) ? v.map(n => +n || 0) : [];
const sum = a => a.reduce((s, n) => s + n, 0);
function lastN(a, n) { return a.slice(Math.max(0, a.length - n)); }
// Customer.io's metric arrays run oldest → newest with today last.
function windows(a) {
  const today = a.length ? a[a.length - 1] : 0;
  const yesterday = a.length > 1 ? a[a.length - 2] : 0;
  return { today, yesterday, d7: sum(lastN(a, 7)), d30: sum(a) };
}
const EMAIL_KEYS = ['sent', 'delivered', 'human_opened', 'human_clicked', 'bounced', 'unsubscribed', 'failed', 'spammed', 'converted', 'suppressed'];
function emailStats(m) {
  const out = {}; const series = {};
  for (const k of EMAIL_KEYS) { const a = arr(m?.[k]); series[k] = a; out[k] = windows(a); }
  return { totals: out, series };
}

function classify(name) {
  const n = String(name || '');
  const segment = /^OSHC/i.test(n) ? 'OSHC' : /^ECEC/i.test(n) ? 'ECEC' : 'Other';
  const short = n.split('|')[0].trim();
  return { segment, short, detail: n.includes('|') ? n.split('|').slice(1).join('|').trim() : '' };
}

async function listActions(id) {
  const out = [];
  let start;
  for (let i = 0; i < 10; i++) {
    const r = await get(`/v1/campaigns/${id}/actions`, { start });
    out.push(...(r.actions || []));
    if (!r.next) break; start = r.next;
  }
  return out;
}

async function campaignData(c, start, end) {
  const params = { version: 2, res: 'days', tz: TZ, start, end };
  const m = await get(`/v1/campaigns/${c.id}/metrics`, params);
  // Journey entries/finishes (separate endpoint on the public API).
  // Public App API shape: resolution=days, start/end in Unix seconds; it adds a day
  // to end itself, so pass today's Melbourne midnight to make today the last bucket.
  let jm = null;
  try {
    const j = await get(`/v1/campaigns/${c.id}/journey_metrics`, { resolution: 'days', tz: TZ, start, end: melbMidnightUnix(0) });
    jm = j.journey_metric || j.journey_metrics || j.data || null;
  } catch { jm = null; }
  // Per-email numbers.
  let actions = [];
  try { actions = await listActions(c.id); } catch { actions = []; }
  const names = Object.fromEntries(actions.map(a => [String(a.id), a]));
  let am = m.action_metrics || null;
  if (!am) {
    am = {};
    for (const a of actions.filter(a => /email|sms|twilio/i.test(a.type || ''))) {
      try { const r = await get(`/v1/campaigns/${c.id}/actions/${a.id}/metrics`, params); am[a.id] = r.metric || r.action_metrics?.[a.id] || r; } catch { /* skip one email */ }
    }
  }
  const emails = Object.entries(am || {}).map(([aid, v]) => {
    const meta = names[aid] || {};
    const s = emailStats(v.series || v);
    return { id: aid, name: meta.name || meta.subject || `Email ${aid}`, subject: meta.subject || '', type: v.type || meta.type || 'email', totals: s.totals, sentSeries: s.series.sent };
  }).filter(e => /email|sms|twilio/i.test(e.type) || e.totals.sent.d30 > 0)
    .sort((a, b) => (+a.id) - (+b.id));

  const metric = m.metric?.series || m.metric || m.campaign_metrics?.email || {};
  const emailTotals = emailStats(metric);
  const journey = {};
  for (const k of ['started', 'messaged', 'finished', 'exited_early', 'converted', 'activated']) journey[k] = windows(arr(jm?.[k]));
  return {
    id: String(c.id), name: c.name, ...classify(c.name), state: c.state, type: c.type,
    updated: c.updated || null,
    journey,
    totals: emailTotals.totals,
    series: { sent: emailTotals.series.sent, opened: emailTotals.series.human_opened, clicked: emailTotals.series.human_clicked, started: arr(jm?.started) },
    emails,
  };
}

function flagsFor(journeys) {
  const flags = [];
  for (const j of journeys) {
    const t = j.totals;
    if (t.bounced.yesterday) flags.push(`${j.short}: ${t.bounced.yesterday} bounced yesterday`);
    if (t.failed.yesterday) flags.push(`${j.short}: ${t.failed.yesterday} failed to send yesterday`);
    if (t.spammed.yesterday) flags.push(`${j.short}: ${t.spammed.yesterday} spam complaint(s) yesterday`);
    if (t.unsubscribed.yesterday) flags.push(`${j.short}: ${t.unsubscribed.yesterday} unsubscribed yesterday`);
    if (j.state === 'running' && t.sent.d30 > 0 && t.sent.d7 === 0) flags.push(`${j.short}: running but nothing sent in 7 days`);
    if (t.delivered.d7 >= 20 && t.human_opened.d7 === 0) flags.push(`${j.short}: ${t.delivered.d7} delivered this week, no opens`);
  }
  return flags;
}

function rollup(journeys) {
  const tot = {};
  for (const k of EMAIL_KEYS) tot[k] = { today: 0, yesterday: 0, d7: 0, d30: 0 };
  const started = { today: 0, yesterday: 0, d7: 0, d30: 0 };
  for (const j of journeys) {
    for (const k of EMAIL_KEYS) for (const w of Object.keys(tot[k])) tot[k][w] += j.totals[k]?.[w] || 0;
    for (const w of Object.keys(started)) started[w] += j.journey.started?.[w] || 0;
  }
  return { ...tot, started };
}

async function build() {
  if (!key()) throw new Error('CUSTOMERIO_APP_API_KEY not set');
  const list = (await get('/v1/campaigns')).campaigns || [];
  const running = list.filter(c => c.state === 'running' && !SKIP_IDS.has(String(c.id)) && !SKIP_NAME.test(c.name || ''));
  const start = melbMidnightUnix(DAYS - 1);
  const end = Math.floor(Date.now() / 1000);
  const journeys = [];
  const errors = [];
  const queue = [...running];
  await Promise.all([0, 1, 2].map(async () => {
    while (queue.length) {
      const c = queue.shift();
      try { journeys.push(await campaignData(c, start, end)); } catch (e) { errors.push({ id: String(c.id), name: c.name, error: e.message }); }
    }
  }));
  journeys.sort((a, b) => a.segment.localeCompare(b.segment) || a.name.localeCompare(b.name));
  const days = [];
  for (let i = DAYS - 1; i >= 0; i--) days.push(melbDay(new Date((melbMidnightUnix(i) + 3600) * 1000)));
  return {
    generatedAt: new Date().toISOString(), day: melbDay(), days,
    totals: rollup(journeys), flags: flagsFor(journeys), journeys, errors,
    drafts: list.filter(c => c.state === 'draft').map(c => ({ id: String(c.id), name: c.name })),
  };
}

let cache = null;
async function latest({ refresh = false } = {}) {
  if (!refresh && cache && Date.now() - cache.at < CACHE_MS) return cache.data;
  const data = await build();
  cache = { at: Date.now(), data };
  await getDb().execute({
    sql: `INSERT INTO cio_journey_snapshots (day, generated_at, data) VALUES (?, NOW(), ?)
          ON CONFLICT (day) DO UPDATE SET generated_at = NOW(), data = EXCLUDED.data`,
    args: [data.day, JSON.stringify(data)],
  }).catch(err => console.error('Journey snapshot save failed:', err.message));
  return data;
}

const pct = (a, b) => b ? `${Math.round((a / b) * 100)}%` : '–';
function reportText(d) {
  const y = d.totals;
  const lines = [];
  lines.push(`*Customer.io journeys: yesterday* (${new Date(Date.now() - 86400000).toLocaleDateString('en-AU', { timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short' })})`);
  lines.push(`${y.started.yesterday} entered a journey · ${y.sent.yesterday} emails sent · ${y.human_opened.yesterday} opened · ${y.human_clicked.yesterday} clicked · ${y.bounced.yesterday} bounced · ${y.unsubscribed.yesterday} unsubscribed`);
  lines.push(`Last 7 days: ${y.sent.d7} sent, open rate ${pct(y.human_opened.d7, y.delivered.d7)}, click rate ${pct(y.human_clicked.d7, y.delivered.d7)}`);
  const active = d.journeys.filter(j => j.totals.sent.yesterday || j.journey.started.yesterday)
    .sort((a, b) => b.totals.sent.yesterday - a.totals.sent.yesterday);
  if (active.length) {
    lines.push('', '*By journey (yesterday)*');
    for (const j of active) lines.push(`• ${j.short}: ${j.journey.started.yesterday} in, ${j.totals.sent.yesterday} sent, ${j.totals.human_opened.yesterday} opened, ${j.totals.human_clicked.yesterday} clicked`);
  } else lines.push('', 'No journey sent anything yesterday.');
  lines.push('', d.flags.length ? '*Needs a look*' : '✅ Nothing unusual');
  for (const f of d.flags) lines.push(`• ${f}`);
  if (d.errors.length) lines.push(`• Couldn't read ${d.errors.length} journey(s) from Customer.io: ${d.errors.map(e => e.name).join(', ')}`);
  lines.push('', `<https://rawtalent-internal.app/admin?section=cio-journeys|Open the Journeys dashboard>`);
  return lines.join('\n');
}

// Once per Melbourne day, from 8am. The DB row stops a redeploy re-sending it.
async function runDailyReport({ force = false, to = REPORT_TO } = {}) {
  const now = new Date();
  const h = +new Intl.DateTimeFormat('en-AU', { timeZone: TZ, hour: 'numeric', hourCycle: 'h23' }).format(now);
  const day = melbDay(now);
  const db = getDb();
  if (!force) {
    if (h < 8) return { skipped: 'before 8am' };
    const r = await db.execute({ sql: 'SELECT reported_at FROM cio_journey_snapshots WHERE day = ?', args: [day] });
    if (r.rows[0]?.reported_at) return { skipped: 'already sent today' };
  }
  const data = await latest({ refresh: true });
  const text = reportText(data);
  const slack = require('./slackService');
  for (const email of to) await slack.sendDmByEmail(email, text);
  if (!force) await db.execute({ sql: 'UPDATE cio_journey_snapshots SET reported_at = NOW() WHERE day = ?', args: [day] });
  return { sent: to.length, flags: data.flags.length };
}

async function history(limit = 60) {
  const r = await getDb().execute({ sql: `SELECT day, data->'totals' AS totals FROM cio_journey_snapshots ORDER BY day DESC LIMIT ?`, args: [limit] });
  return r.rows;
}


// ── Who got it: the people behind a number on the Journeys page ─────────────
// Read-only. Lists Customer.io messages for one metric (sent / opened /
// clicked / bounced / unsubscribed) in a Melbourne-day window, for one email,
// one journey, or every running journey, and names each recipient from RT
// clients (Customer.io id = RT person id, or the client email) or HeartBeat leads.
const PEOPLE_METRICS = {
  sent: { filter: 'sent', ts: 'sent', label: 'Sent' },
  delivered: { filter: 'delivered', ts: 'delivered', label: 'Delivered' },
  opened: { filter: 'opened', ts: 'human_opened', label: 'Opened' },
  clicked: { filter: 'clicked', ts: 'human_clicked', label: 'Clicked' },
  bounced: { filter: 'bounced', ts: 'bounced', label: 'Bounced' },
  unsubscribed: { filter: 'unsubscribed', ts: 'unsubscribed', label: 'Unsubscribed' },
};
function windowRange(w) {
  const now = Math.floor(Date.now() / 1000);
  if (w === 'today') return [melbMidnightUnix(0), now + 60];
  if (w === 'yesterday') return [melbMidnightUnix(1), melbMidnightUnix(0)];
  if (w === 'd30') return [melbMidnightUnix(29), now + 60];
  return [melbMidnightUnix(6), now + 60];
}
async function campaignMessages(cid, filter, from) {
  const out = [];
  let start;
  const stopBefore = from - 45 * 86400; // opens/clicks can land weeks after the send
  for (let i = 0; i < 15; i++) {
    const r = await get(`/v1/campaigns/${cid}/messages`, { metric: filter, limit: 1000, start });
    const msgs = r.messages || [];
    out.push(...msgs);
    if (!r.next || !msgs.length || Math.min(...msgs.map(m => m.created || 0)) < stopBefore) break;
    start = r.next;
  }
  return out;
}
async function nameLookup() {
  const byId = new Map(), byEmail = new Map(), byLocation = new Map();
  try {
    const { centres, rawClients } = await require('../routes/centres').getCentresAndBookings();
    const cByClient = new Map((centres || []).map(c => [String(c.rtClientId), c]));
    for (const c of centres || []) if (c.rtLocationId) byLocation.set(String(c.rtLocationId), c);
    for (const cl of rawClients || []) {
      const c = cByClient.get(String(cl.clientId));
      const v = { kind: 'Centre', name: c?.name || cl.name || cl.clientName || null, state: c?.state || null, centreKey: c?.centreKey || null };
      if (cl.primaryUserId) byId.set(String(cl.primaryUserId), v);
      if (cl.email) byEmail.set(String(cl.email).toLowerCase(), v);
    }
  } catch (_) { /* RT down: fall back to leads + email only */ }
  try {
    const r = await getDb().execute({ sql: `SELECT id, centre_name, state, lower(contact_email) AS email FROM leads WHERE contact_email IS NOT NULL ORDER BY created_at`, args: [] });
    for (const l of r.rows) if (l.email && !byEmail.has(l.email)) byEmail.set(l.email, { kind: 'Lead', name: l.centre_name, state: l.state || null, leadId: l.id });
  } catch (_) { /* leads table unavailable */ }
  return { byId, byEmail, byLocation };
}
// Customer.io's own profile (centre_name, location_state, primary_centre_id),
// for site-level contacts RT's client list doesn't name. Cached 6h per person.
const attrCache = new Map();
async function cioProfile(cid) {
  const hit = attrCache.get(cid);
  if (hit && Date.now() - hit.at < 6 * 3600 * 1000) return hit.v;
  let v = null;
  try { v = (await get(`/v1/customers/${encodeURIComponent(cid)}/attributes`, { id_type: 'id' })).customer?.attributes || null; } catch (_) { v = null; }
  attrCache.set(cid, { at: Date.now(), v });
  return v;
}
const peopleCache = new Map();
async function people({ metric = 'sent', w = 'd7', segment = '', campaign = '', action = '' } = {}) {
  const M = PEOPLE_METRICS[metric];
  if (!M) throw Object.assign(new Error('Unknown metric'), { status: 400 });
  const ck = JSON.stringify([metric, w, segment, campaign, action]);
  const hit = peopleCache.get(ck);
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.data;
  const d = await latest();
  let js = d.journeys.filter(j => !segment || j.segment === segment);
  if (campaign) js = js.filter(j => j.id === String(campaign));
  const [from, to] = windowRange(w);
  const lookup = await nameLookup();
  const rows = [];
  const errors = [];
  for (const j of js) {
    let msgs;
    try { msgs = await campaignMessages(j.id, M.filter, from); } catch (e) { errors.push({ name: j.short, error: e.message }); continue; }
    const emailName = Object.fromEntries((j.emails || []).map(e => [String(e.id), e.name]));
    for (const m of msgs) {
      if (action && String(m.action_id) !== String(action)) continue;
      const t = m.metrics?.[M.ts];
      if (!t || t < from || t >= to) continue;
      const email = String(m.customer_identifiers?.email || m.recipient || '').toLowerCase();
      const cid = String(m.customer_identifiers?.id || m.customer_id || '');
      const who = lookup.byId.get(cid) || lookup.byEmail.get(email) || { kind: '', name: null, state: null };
      rows.push({
        at: t, name: who.name, kind: who.kind, state: who.state, centreKey: who.centreKey || null, leadId: who.leadId || null,
        email, cioId: cid, journey: j.short, segment: j.segment, emailName: emailName[String(m.action_id)] || m.subject || '', subject: m.subject || '',
        opened: !!m.metrics?.human_opened, clicked: !!m.metrics?.human_clicked,
        bounced: !!m.metrics?.bounced, unsubscribed: !!m.metrics?.unsubscribed, failure: m.failure_message || null,
      });
    }
  }
  // Name anyone still unnamed (or matched only as a lead) from their Customer.io profile.
  const need = [...new Set(rows.filter(r => r.cioId && r.kind !== 'Centre').map(r => r.cioId))];
  for (let i = 0; i < need.length; i += 6) await Promise.all(need.slice(i, i + 6).map(cioProfile));
  for (const r of rows) {
    if (r.kind === 'Centre' || !r.cioId) continue;
    const a = attrCache.get(r.cioId)?.v;
    if (!a) continue;
    const c = a.primary_centre_id ? lookup.byLocation.get(String(a.primary_centre_id)) : null;
    if (c) Object.assign(r, { kind: 'Centre', name: c.name, state: c.state || a.location_state || null, centreKey: c.centreKey });
    else if (!r.name && (a.centre_name || a.company_name)) Object.assign(r, { kind: r.kind || 'Centre', name: a.centre_name || a.company_name, state: a.location_state || a.state || null });
  }
  rows.sort((a, b) => b.at - a.at);
  const data = { metric, label: M.label, window: w, from, to, count: rows.length, people: new Set(rows.map(r => r.email || r.cioId)).size, rows, errors };
  peopleCache.set(ck, { at: Date.now(), data });
  return data;
}

module.exports = { latest, runDailyReport, reportText, history, people, _get: get };
