// SMS health check + end-of-day SMS report (Joy, 3 Dec 2026).
//
// Why: from 25 Nov to 3 Dec, 17 of 19 educator replies never reached the
// HeartBeat inbox. Customer.io's inbound-SMS automation (#54) failed on an
// undefined Liquid variable, and nothing told anyone. Joy: "The text replies
// are very important and this should never happen again."
//
//  - checkReplies(): every 15 min. Any failed reply webhook in Customer.io
//    (#54) gets an immediate Slack DM to Joy (once per failure, kept in
//    sms_reply_alerts so a redeploy doesn't repeat it).
//  - runDailyReport(): once a day from 6pm Melbourne (EOD), Slack DM to Joy:
//    texts sent / delivered / failed, replies received vs. landed in
//    HeartBeat, unread replies, and Twilio cost for today, 7 days, 30 days.
//
// Read-only on Customer.io (App API, CUSTOMERIO_APP_API_KEY). Writes only to
// HeartBeat's own sms_reply_alerts / sms_report_runs.
const { getDb } = require('../db/database');

const TZ = 'Australia/Melbourne';
const REPORT_TO = ['joy@rawtalent.com.au'];
const REPORT_HOUR = 18; // EOD (Joy, 3 Dec 2026)
const REPLY_CAMPAIGN = 54; // "HeartBeat SMS replies → HeartBeat inbox"
const API = (process.env.CUSTOMERIO_REGION === 'eu') ? 'https://api-eu.customer.io' : 'https://api.customer.io';

// Twilio prices in USD per segment (checked 24 Nov 2026). Anything not +63 is
// priced as an Australian mobile.
const PRICE = { auOut: 0.0515, phOut: 0.241, in: 0.0075 };

const melbDay = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(d);
const melbHour = (d = new Date()) => +new Intl.DateTimeFormat('en-AU', { timeZone: TZ, hour: 'numeric', hourCycle: 'h23' }).format(d);
const usd = n => `US$${n.toFixed(2)}`;

async function cio(path, params = {}) {
  const key = process.env.CUSTOMERIO_APP_API_KEY;
  if (!key) throw new Error('CUSTOMERIO_APP_API_KEY is not set');
  const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString();
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await fetch(`${API}${path}${qs ? '?' + qs : ''}`, { headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' } });
    if (r.status === 429) { await new Promise(res => setTimeout(res, 1500 * (attempt + 1))); continue; }
    const text = await r.text();
    if (!r.ok) throw new Error(`Customer.io ${r.status} on ${path}: ${text.slice(0, 200)}`);
    try { return JSON.parse(text); } catch { return {}; }
  }
  throw new Error(`Customer.io rate limit on ${path}`);
}

// Every message matching params since startTs (App API /v1/messages, paged).
async function messages(params, startTs) {
  const out = [];
  let start;
  for (let page = 0; page < 40; page++) {
    const d = await cio('/v1/messages', { ...params, start_ts: startTs, limit: 1000, start });
    out.push(...(d.messages || []));
    if (!d.next || !(d.messages || []).length) break;
    start = d.next;
  }
  return out;
}

// Failed only if no successful send came after the failure (a manual Retry
// keeps the old 'failed' time and adds a newer 'sent').
const failedState = m => {
  const k = m.metrics || {};
  const bad = Math.max(+k.failed || 0, +k.undeliverable || 0, +k.bounced || 0, +k.dropped || 0);
  return bad > 0 && !(+k.sent > bad || +k.delivered > bad);
};

// Tables live in db/schema.sql (sms_reply_alerts, sms_report_runs).
const ready = async () => {};

async function dm(text) {
  const slack = require('./slackService');
  let ok = false;
  for (const email of REPORT_TO) ok = (await slack.sendDmByEmail(email, text)) || ok;
  return ok;
}

// ---- 15-minute reply check -------------------------------------------------
let lastCheckError = null;
async function checkReplies() {
  await ready();
  const db = getDb();
  let msgs;
  try {
    msgs = await messages({ campaign_id: REPLY_CAMPAIGN }, Math.floor(Date.now() / 1000) - 3 * 86400);
    lastCheckError = null;
  } catch (err) {
    // Can't see Customer.io: say so once, not every 15 minutes.
    if (lastCheckError !== err.message) { lastCheckError = err.message; console.error('SMS reply check:', err.message); }
    return { error: err.message };
  }
  await retimeLateReplies(msgs).catch(err => console.error('SMS retime:', err.message));
  const byId = new Map(msgs.map(m => [String(m.id), m]));
  const failed = msgs.filter(failedState);

  // 1) Earlier alerts whose replies have since come through → say it's fixed.
  const open = (await db.execute({ sql: 'SELECT message_id FROM sms_reply_alerts WHERE resolved_at IS NULL', args: [] })).rows.map(r => r.message_id);
  const nowOk = open.filter(id => byId.has(id) && !failedState(byId.get(id)));
  if (nowOk.length) {
    const stillOpen = open.length - nowOk.length;
    const text = [
      `✅ *Fixed: SMS replies are reaching HeartBeat again*`,
      `${nowOk.length} ${nowOk.length === 1 ? 'reply' : 'replies'} from the earlier alert ${nowOk.length === 1 ? 'is' : 'are'} now in the HeartBeat inbox.`,
      stillOpen ? `⚠️ ${stillOpen} still ${stillOpen === 1 ? 'needs' : 'need'} resending.` : 'Nothing left to do.'
    ].join('\n');
    if (await dm(text)) await db.execute({ sql: 'UPDATE sms_reply_alerts SET resolved_at = now() WHERE message_id = ANY(?)', args: [nowOk] });
  }

  // 2) New failures → alert once, saying exactly what's wrong and what to do.
  if (!failed.length) return { checked: msgs.length, failed: 0, resolved: nowOk.length };
  const known = new Set((await db.execute({ sql: 'SELECT message_id FROM sms_reply_alerts WHERE message_id = ANY(?)', args: [failed.map(m => String(m.id))] })).rows.map(r => r.message_id));
  const fresh = failed.filter(m => !known.has(String(m.id)));
  if (!fresh.length) return { checked: msgs.length, failed: failed.length, new: 0, resolved: nowOk.length };
  const who = await names(fresh.map(m => m.customer_id).filter(Boolean));
  const when = t => new Intl.DateTimeFormat('en-AU', { timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }).format(new Date((t || 0) * 1000));
  const reasons = [...new Set(fresh.map(m => m.failure_message).filter(Boolean))];
  const n = fresh.length;
  const text = [
    `🚨 *Needs fixing: ${n} SMS ${n === 1 ? 'reply has' : 'replies have'} NOT reached the HeartBeat inbox*`,
    `The ${n === 1 ? 'person texted' : 'people texted'} back, but the team can't see ${n === 1 ? 'it' : 'them'} in HeartBeat yet:`,
    ...fresh.slice(0, 10).map(m => `• ${who.get(String(m.customer_id)) || 'Unknown sender'}, ${when(m.created)}`),
    n > 10 ? `• …and ${n - 10} more` : '',
    `Why: ${reasons.length ? reasons.slice(0, 2).map(r => '`' + String(r).slice(0, 150) + '`').join(', ') : "Customer.io didn't give a reason (often HeartBeat was briefly down or restarting)."}`,
    `*What to do:* ask Claude to "fix and resend the failed SMS replies". Or in Customer.io → Automation #${REPLY_CAMPAIGN} "HeartBeat SMS replies → HeartBeat inbox" → Sent → Failed → Retry each one.`,
    `You'll get a ✅ message here once they're in HeartBeat.`
  ].filter(Boolean).join('\n');
  if (await dm(text)) {
    for (const m of fresh) {
      await db.execute({ sql: 'INSERT INTO sms_reply_alerts (message_id, failure, created_at) VALUES (?, ?, to_timestamp(?)) ON CONFLICT DO NOTHING', args: [String(m.id), m.failure_message || null, m.created || 0] });
    }
  }
  return { checked: msgs.length, failed: failed.length, new: fresh.length, resolved: nowOk.length };
}

// Joy, 3 Dec 2026: reply times must be exact. HeartBeat stamps a reply when it
// arrives, so one that came through late (a Retry, or HeartBeat restarting)
// would show the wrong time. Customer.io's message 'created' is when the
// educator's text actually arrived: for any reply delivered 60s+ after that,
// find the HeartBeat row recorded when it landed and set its time to 'created'.
async function retimeLateReplies(msgs) {
  const db = getDb();
  let fixed = 0;
  for (const m of msgs) {
    const k = m.metrics || {};
    const landed = Math.max(+k.sent || 0, +k.delivered || 0);
    if (!landed || !m.created || landed - m.created < 60) continue;
    const ids = [m.customer_id, m.customer_identifiers?.id, m.customer_identifiers?.cio_id].filter(Boolean).map(String);
    if (!ids.length) continue;
    const r = await db.execute({
      sql: `UPDATE sms_messages SET created_at = to_timestamp(?)
            WHERE id = (SELECT id FROM sms_messages WHERE direction = 'in' AND (educator_id = ANY(?) OR cio_id = ANY(?))
                          AND abs(extract(epoch FROM created_at) - ?) <= 90 ORDER BY abs(extract(epoch FROM created_at) - ?) LIMIT 1)
            RETURNING id`,
      args: [m.created, ids, ids, landed, landed]
    });
    fixed += r.rows.length;
  }
  if (fixed) console.log(`SMS retime: ${fixed} late replies set to the time they were sent`);
  return fixed;
}

// Customer.io id → name, from HeartBeat's own texts (educators by id, centres by cio_id).
async function names(ids) {
  const out = new Map();
  if (!ids.length) return out;
  const r = await getDb().execute({ sql: `SELECT DISTINCT ON (k) k, educator_name FROM (
      SELECT educator_id AS k, educator_name, id FROM sms_messages WHERE educator_id = ANY(?) AND educator_name IS NOT NULL
      UNION ALL SELECT cio_id AS k, educator_name, id FROM sms_messages WHERE cio_id = ANY(?) AND educator_name IS NOT NULL) x ORDER BY k, id DESC`, args: [ids.map(String), ids.map(String)] });
  for (const row of r.rows) out.set(String(row.k), row.educator_name);
  return out;
}

// ---- End-of-day report -----------------------------------------------------
function costOf(rows) {
  let out = 0;
  for (const r of rows) {
    const segs = Number(r.segments) || 1;
    if (r.direction === 'in') out += segs * PRICE.in;
    else out += segs * (/^\+?63/.test(String(r.phone || '').replace(/[^\d+]/g, '')) ? PRICE.phOut : PRICE.auOut);
  }
  return out;
}

async function build() {
  await ready();
  const db = getDb();
  const today = melbDay();
  const since30 = Math.floor(Date.now() / 1000) - 31 * 86400;

  // HeartBeat's own record of every text (out = sent by reps, in = replies that landed).
  const rows = (await db.execute({
    sql: `SELECT id, direction, status, segments, phone, cio_delivery_id, read_at,
                 (created_at AT TIME ZONE '${TZ}')::date::text AS day
          FROM sms_messages WHERE created_at > now() - interval '31 days'`, args: []
  })).rows;

  // Customer.io's view: outbound delivery result + every reply it received.
  let outMsgs = [], replyMsgs = [], cioError = null;
  try {
    replyMsgs = await messages({ campaign_id: REPLY_CAMPAIGN }, since30);
    // Texts go out as transactional messages, which /v1/messages?type= doesn't
    // list, so look each one up by its delivery id (a few dozen a month).
    const ids = rows.filter(r => r.direction === 'out' && r.status === 'sent' && r.cio_delivery_id).map(r => String(r.cio_delivery_id)).slice(0, 400);
    for (let i = 0; i < ids.length; i += 8) {
      const got = await Promise.all(ids.slice(i, i + 8).map(id => cio(`/v1/messages/${encodeURIComponent(id)}`).then(d => d.message || null).catch(() => null)));
      outMsgs.push(...got.filter(Boolean));
    }
  } catch (err) { cioError = err.message; }
  const outById = new Map(outMsgs.map(m => [String(m.id), m]));
  const lookedUp = outMsgs.length;
  const dayOfUnix = t => melbDay(new Date(t * 1000));

  const dayDiff = d => Math.round((Date.parse(today) - Date.parse(d)) / 86400000);
  const windows = { today: d => dayDiff(d) === 0, '7 days': d => dayDiff(d) < 7, '30 days': d => dayDiff(d) < 30 };

  const out = {};
  for (const [name, inWin] of Object.entries(windows)) {
    const sent = rows.filter(r => r.direction === 'out' && r.status === 'sent' && inWin(r.day));
    const hbFailed = rows.filter(r => r.direction === 'out' && r.status === 'failed' && inWin(r.day)).length;
    const skipped = rows.filter(r => r.direction === 'out' && r.status === 'skipped' && inWin(r.day)).length;
    let delivered = 0, undelivered = 0;
    for (const r of sent) {
      const m = r.cio_delivery_id && outById.get(String(r.cio_delivery_id));
      if (!m) continue;
      if (failedState(m)) undelivered++; else if ((m.metrics || {}).delivered) delivered++;
    }
    const landed = rows.filter(r => r.direction === 'in' && inWin(r.day));
    const received = replyMsgs.filter(m => inWin(dayOfUnix(m.created || 0)));
    const lost = received.filter(failedState).length;
    out[name] = {
      sent: sent.length, segments: sent.reduce((s, r) => s + (Number(r.segments) || 1), 0),
      delivered, undelivered, failed: hbFailed + undelivered, skipped,
      repliesReceived: received.length, repliesInHeartBeat: landed.length, repliesFailed: lost,
      cost: costOf([...sent, ...landed])
    };
  }
  const unread = rows.filter(r => r.direction === 'in' && !r.read_at).length;
  const openFailures = replyMsgs.filter(failedState).filter(m => Date.now() / 1000 - (m.created || 0) < 7 * 86400).length;
  return { day: today, windows: out, unread, openFailures, cioError };
}

function reportText(d) {
  const t = d.windows.today;
  const ok = !d.cioError && t.repliesFailed === 0 && d.openFailures === 0;
  const line = (name, w) => `*${name}:* ${w.sent} sent (${w.segments} segments) · ${w.delivered} delivered · ${w.failed} failed${w.skipped ? ` · ${w.skipped} skipped` : ''} · ${w.repliesInHeartBeat} replies in HeartBeat${w.repliesFailed ? ` · ⚠️ ${w.repliesFailed} replies failed` : ''} · ${usd(w.cost)}`;
  const lines = [
    `${ok ? '✅' : '⚠️'} *SMS report, ${d.day}*`,
    ok ? 'Every reply Customer.io received reached the HeartBeat inbox.' : '',
    d.cioError ? `⚠️ Couldn't read Customer.io, so delivery and reply checks are missing: ${d.cioError.slice(0, 150)}` : '',
    !d.cioError && d.openFailures ? `⚠️ ${d.openFailures} ${d.openFailures === 1 ? 'reply' : 'replies'} in the last 7 days failed to reach HeartBeat. Retry them in Customer.io → Automation #${REPLY_CAMPAIGN} → Sent → Failed.` : '',
    line('Today', t),
    line('Last 7 days', d.windows['7 days']),
    line('Last 30 days', d.windows['30 days']),
    `Unread replies in HeartBeat: ${d.unread}`,
    `_Cost is Twilio's list price in USD (AU mobile US$0.0515 per segment sent, Philippines US$0.241, replies US$0.0075). The Twilio invoice is the final figure._`
  ];
  return lines.filter(Boolean).join('\n');
}

// Once per Melbourne day, from 6pm. The DB row stops a redeploy re-sending it.
async function runDailyReport({ force = false } = {}) {
  await ready();
  const day = melbDay();
  if (!force) {
    if (melbHour() < REPORT_HOUR) return { skipped: 'before 6pm' };
    const r = await getDb().execute({ sql: 'SELECT 1 FROM sms_report_runs WHERE day = ?', args: [day] });
    if (r.rows.length) return { skipped: 'already sent today' };
  }
  const data = await build();
  const sent = await dm(reportText(data));
  if (sent && !force) await getDb().execute({ sql: 'INSERT INTO sms_report_runs (day, summary) VALUES (?, ?) ON CONFLICT (day) DO NOTHING', args: [day, JSON.stringify(data)] });
  return { sent, day };
}


// ---- SMS audit page (Joy, 8 Dec 2026) --------------------------------------
// Everything for the SMS → Report tab: spend, patterns, delivery and an error
// list that says plainly what needs fixing and what is already fixed.
// Read-only on Customer.io. Cached 2 minutes so opening the tab twice is cheap.
let auditCache = { at: 0, data: null };
const GSM_RE = /^[@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&'()*+,\-./0-9:;<=>?¡A-ZÄÖÑÜ§¿a-zäöñüà^{}\\[~\]|€]*$/;
const smartFix = t => String(t || '').replace(/[‘’‚′]/g, "'").replace(/[“”„″]/g, '"').replace(/[–—‒−]/g, '-').replace(/…/g, '...').replace(/ /g, ' ');
const gsmSegs = n => (n <= 160 ? 1 : Math.ceil(n / 153));

async function buildAudit({ fresh = false } = {}) {
  if (!fresh && auditCache.data && Date.now() - auditCache.at < 120000) return auditCache.data;
  const db = getDb();
  const rows = (await db.execute({
    sql: `SELECT id, direction, status, error, segments, phone, educator_id, trim(educator_name) AS person, recipient_type,
                 cio_delivery_id, read_at, body,
                 coalesce(nullif(regexp_replace(sent_by_name, ' — .*$', ''), ''), sent_by_email) AS staff,
                 extract(epoch FROM created_at)::bigint AS ts,
                 (created_at AT TIME ZONE '${TZ}')::date::text AS day,
                 extract(hour FROM created_at AT TIME ZONE '${TZ}')::int AS hour,
                 extract(isodow FROM created_at AT TIME ZONE '${TZ}')::int AS dow
          FROM sms_messages ORDER BY created_at`, args: []
  })).rows.map(r => ({ ...r, ts: Number(r.ts) }));

  // Customer.io: delivery result of each text sent, and every reply received.
  let cioError = null, replyMsgs = [];
  const outById = new Map();
  try {
    replyMsgs = await messages({ campaign_id: REPLY_CAMPAIGN }, Math.floor(Date.now() / 1000) - 120 * 86400);
    const ids = rows.filter(r => r.direction === 'out' && r.status === 'sent' && r.cio_delivery_id).map(r => String(r.cio_delivery_id)).slice(-600);
    for (let i = 0; i < ids.length; i += 8) {
      const got = await Promise.all(ids.slice(i, i + 8).map(id => cio(`/v1/messages/${encodeURIComponent(id)}`).then(d => d.message || null).catch(() => null)));
      got.filter(Boolean).forEach(m => outById.set(String(m.id), m));
    }
  } catch (err) { cioError = err.message; }

  const today = melbDay();
  const month = today.slice(0, 7);
  const dayDiff = d => Math.round((Date.parse(today) - Date.parse(d)) / 86400000);
  const isPh = r => /^\+?63/.test(String(r.phone || '').replace(/[^\d+]/g, ''));
  const costRow = r => r.direction === 'in' ? (Number(r.segments) || 1) * PRICE.in
    : r.status === 'sent' ? (Number(r.segments) || 1) * (isPh(r) ? PRICE.phOut : PRICE.auOut) : 0;
  const out = rows.filter(r => r.direction === 'out' && r.status === 'sent');
  const inn = rows.filter(r => r.direction === 'in');
  const sum = (a, f) => a.reduce((s, r) => s + f(r), 0);

  const win = pred => {
    const o = out.filter(r => pred(r.day)), i = inn.filter(r => pred(r.day));
    return { sent: o.length, segments: sum(o, r => Number(r.segments) || 1), replies: i.length, cost: +(sum(o, costRow) + sum(i, costRow)).toFixed(2) };
  };
  const [yy, mm] = month.split('-').map(Number);
  const daysInMonth = new Date(Date.UTC(yy, mm, 0)).getUTCDate();
  const dayOfMonth = Number(today.slice(8, 10));
  const monthW = win(d => d.startsWith(month));
  const windows = {
    today: win(d => d === today), last7: win(d => dayDiff(d) < 7), month: monthW,
    all: win(() => true),
    monthPace: +(monthW.cost / dayOfMonth * daysInMonth).toFixed(2), monthLabel: new Intl.DateTimeFormat('en-AU', { month: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(yy, mm - 1, 1)))
  };

  // Day by day, from the first text to today (days with nothing show as 0).
  const daily = [];
  if (rows.length) {
    for (let d = new Date(rows[0].day + 'T00:00:00Z'); d.toISOString().slice(0, 10) <= today; d.setUTCDate(d.getUTCDate() + 1)) {
      const k = d.toISOString().slice(0, 10);
      const w = win(x => x === k);
      daily.push({ day: k, ...w });
    }
  }

  // Who sends, and how much it costs.
  const staffMap = new Map();
  for (const r of rows.filter(x => x.direction === 'out')) {
    const k = r.staff || 'Unknown';
    const s = staffMap.get(k) || { staff: k, sent: 0, segments: 0, cost: 0, people: new Set(), long: 0, emoji: 0, skipped: 0, failed: 0 };
    if (r.status === 'sent') { s.sent++; s.segments += Number(r.segments) || 1; s.cost += costRow(r); s.people.add(r.educator_id); if ((Number(r.segments) || 1) > 1) s.long++; }
    if (r.status === 'skipped') s.skipped++;
    if (r.status === 'failed') s.failed++;
    staffMap.set(k, s);
  }

  // Emoji / special characters turn a text into the 70-character alphabet,
  // so the same words cost 2-3x the segments.
  const emoji = [];
  for (const r of out) {
    const t = smartFix(r.body);
    if (GSM_RE.test(t)) continue;
    const plain = gsmSegs([...t.replace(/[^\x00-\x7F£€¥èéùìòÇØøÅåÆæßÉÄÖÑÜäöñüà§¿¡]/gu, '')].length);
    const extra = Math.max(0, (Number(r.segments) || 1) - plain);
    emoji.push({ id: r.id, staff: r.staff, day: r.day, segments: Number(r.segments) || 1, plain, extra, extraCost: +(extra * (isPh(r) ? PRICE.phOut : PRICE.auOut)).toFixed(4) });
  }
  for (const e of emoji) { const s = staffMap.get(e.staff); if (s) s.emoji++; }
  const staff = [...staffMap.values()].map(s => ({ ...s, people: s.people.size, cost: +s.cost.toFixed(2) })).sort((a, b) => b.cost - a.cost);

  // When texts go out and when replies come back.
  const hours = Array.from({ length: 24 }, (_, h) => ({ hour: h, sent: 0, replies: 0 }));
  out.forEach(r => hours[r.hour].sent++); inn.forEach(r => hours[r.hour].replies++);
  const weekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((d, i) => ({ day: d, sent: out.filter(r => r.dow === i + 1).length, replies: inn.filter(r => r.dow === i + 1).length }));

  // Replies: who wrote back, and how fast (first reply within 48h of a text to them).
  const textedPeople = new Set(out.map(r => r.educator_id));
  const repliedPeople = new Set(inn.filter(r => textedPeople.has(r.educator_id)).map(r => r.educator_id));
  const waits = [];
  for (const r of out) {
    const nextOut = out.find(o => o.educator_id === r.educator_id && o.ts > r.ts);
    const rep = inn.find(i => i.educator_id === r.educator_id && i.ts > r.ts && i.ts - r.ts < 48 * 3600 && (!nextOut || i.ts < nextOut.ts));
    if (rep) waits.push((rep.ts - r.ts) / 60);
  }
  waits.sort((a, b) => a - b);
  const median = a => a.length ? a[Math.floor(a.length / 2)] : null;
  const unreadRows = inn.filter(r => !r.read_at);

  // Delivery, from Customer.io's record of each text.
  const fmtWhen = t => new Intl.DateTimeFormat('en-AU', { timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }).format(new Date(t * 1000));
  let delivered = 0, notDelivered = 0, noReceipt = 0, notChecked = 0;
  const deliverySecs = [];
  const errors = [];
  for (const r of out) {
    const m = r.cio_delivery_id && outById.get(String(r.cio_delivery_id));
    if (!m) { notChecked++; continue; }
    const k = m.metrics || {};
    if (failedState(m)) {
      notDelivered++;
      errors.push({ status: 'Needs fixing', ts: r.ts, what: 'Text did not reach the phone', who: r.person, staff: r.staff,
        detail: m.failure_message || 'The phone network rejected it (often a wrong or disconnected number).', todo: 'Check the number in RT, then call or text again.' });
    } else if (+k.delivered) {
      delivered++;
      const secs = +k.delivered - (+k.sent || m.created);
      deliverySecs.push(secs);
      if (secs > 600) errors.push({ status: 'Info', ts: r.ts, what: 'Slow to arrive', who: r.person, staff: r.staff,
        detail: `Reached the phone ${Math.round(secs / 60)} minutes after it was sent (phone off or no signal).`, todo: 'Nothing to do.' });
    } else if (Date.now() / 1000 - r.ts > 3600) {
      noReceipt++;
      errors.push({ status: 'Check', ts: r.ts, what: 'No delivery receipt', who: r.person, staff: r.staff,
        detail: 'Sent more than an hour ago and the phone network has not confirmed it arrived.', todo: 'If it matters, call to confirm.' });
    }
  }
  deliverySecs.sort((a, b) => a - b);

  // Texts HeartBeat held back or couldn't send.
  for (const r of rows.filter(x => x.direction === 'out' && ['skipped', 'failed'].includes(x.status))) {
    errors.push(r.status === 'failed'
      ? { status: 'Needs fixing', ts: r.ts, what: 'Text failed to send', who: r.person, staff: r.staff, detail: r.error || 'No reason given.', todo: 'Try sending it again. If it fails again, ask Claude to look.' }
      : { status: 'Info', ts: r.ts, what: 'Not sent (HeartBeat safety check)', who: r.person, staff: r.staff, detail: r.error || '', todo: 'Nothing to do. HeartBeat stopped it on purpose.' });
  }

  // Replies that didn't reach the HeartBeat inbox (Customer.io automation #54).
  const who = await names(replyMsgs.map(m => m.customer_id).filter(Boolean));
  let repliesFailedNow = 0, repliesFixed = 0;
  for (const m of replyMsgs) {
    const k = m.metrics || {};
    const everFailed = (m.archived_metrics && m.archived_metrics.failed) || k.failed || k.manual_retry;
    const nowFailed = failedState(m);
    if (nowFailed) {
      repliesFailedNow++;
      errors.push({ status: 'Needs fixing', ts: m.created, what: 'Reply did not reach HeartBeat', who: who.get(String(m.customer_id)) || 'A number not in RT', staff: '',
        detail: m.failure_message || 'Customer.io could not hand the reply to HeartBeat.', todo: `Ask Claude to "fix and resend the failed SMS replies", or retry it in Customer.io automation #${REPLY_CAMPAIGN}.` });
    } else if (everFailed) {
      repliesFixed++;
      const at = +k.sent || +k.manual_retry;
      errors.push({ status: 'Fixed', ts: m.created, what: 'Reply was late reaching HeartBeat', who: who.get(String(m.customer_id)) || 'A number not in RT', staff: '',
        detail: `Failed at first${at ? `, resent ${fmtWhen(at)}` : ''}. It is in the inbox with the time the educator actually sent it.`, todo: 'Nothing to do.' });
    }
  }
  const order = { 'Needs fixing': 0, Check: 1, Fixed: 2, Info: 3 };
  errors.sort((a, b) => order[a.status] - order[b.status] || b.ts - a.ts);
  errors.forEach(e => { e.when = fmtWhen(e.ts); });

  const data = {
    generatedAt: new Date().toISOString(), today, firstDay: rows[0]?.day || null, cioError,
    prices: PRICE, windows, daily, staff, hours, weekdays,
    emoji: { texts: emoji.length, segments: sum(emoji, e => e.segments), plainSegments: sum(emoji, e => e.plain), extraSegments: sum(emoji, e => e.extra), extraCost: +sum(emoji, e => e.extraCost).toFixed(2) },
    long: (() => { const em = new Set(emoji.map(e => e.id)); const l = out.filter(r => (Number(r.segments) || 1) > 1 && !em.has(r.id)); return { texts: l.length, segments: sum(l, r => Number(r.segments)) }; })(),
    replies: { received: inn.length, peopleTexted: textedPeople.size, peopleReplied: repliedPeople.size, medianMinutes: median(waits), unread: unreadRows.length,
      oldestUnread: unreadRows.length ? fmtWhen(Math.min(...unreadRows.map(r => r.ts))) : null, cioReceived: replyMsgs.length, failedNow: repliesFailedNow, fixed: repliesFixed },
    delivery: { sent: out.length, delivered, notDelivered, noReceipt, notChecked, medianSeconds: median(deliverySecs) },
    numbersOnly: out.filter(r => r.recipient_type === 'number').length,
    errors, needsFixing: errors.filter(e => e.status === 'Needs fixing').length
  };
  auditCache = { at: Date.now(), data };
  return data;
}

module.exports = { checkReplies, runDailyReport, build, reportText, buildAudit };
