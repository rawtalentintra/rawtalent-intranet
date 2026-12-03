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
  const failed = msgs.filter(failedState);
  if (!failed.length) return { checked: msgs.length, failed: 0 };
  const known = new Set((await db.execute({ sql: 'SELECT message_id FROM sms_reply_alerts WHERE message_id = ANY(?)', args: [failed.map(m => String(m.id))] })).rows.map(r => r.message_id));
  const fresh = failed.filter(m => !known.has(String(m.id)));
  if (!fresh.length) return { checked: msgs.length, failed: failed.length, new: 0 };
  const reasons = [...new Set(fresh.map(m => m.failure_message || 'no reason given'))];
  const text = [
    `🚨 *SMS replies are not reaching HeartBeat*`,
    `${fresh.length} educator ${fresh.length === 1 ? 'reply' : 'replies'} failed to land in the HeartBeat inbox in the last few hours.`,
    `Reason from Customer.io: ${reasons.slice(0, 3).map(r => '`' + String(r).slice(0, 150) + '`').join(', ')}`,
    `Where: Customer.io → Automation #${REPLY_CAMPAIGN} "HeartBeat SMS replies → HeartBeat inbox" → Sent → filter Failed. Fix the cause, then Retry each failed message so the replies come through.`
  ].join('\n');
  if (await dm(text)) {
    for (const m of fresh) {
      await db.execute({ sql: 'INSERT INTO sms_reply_alerts (message_id, failure, created_at) VALUES (?, ?, to_timestamp(?)) ON CONFLICT DO NOTHING', args: [String(m.id), m.failure_message || null, m.created || 0] });
    }
  }
  return { checked: msgs.length, failed: failed.length, new: fresh.length };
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

module.exports = { checkReplies, runDailyReport, build, reportText };
