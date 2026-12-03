// QLD new applicants sheet (Joy, 1 Dec 2026).
// Every 2 hours in business hours (Mon–Fri 8am–6pm Brisbane) this pulls everyone
// who applied to the open QLD JobAdder ads, drops anyone already on the original
// "QLD ad applicants" tab, and rewrites the "QLD new applicants (auto)" tab.
// People first seen in this refresh get "NEW". Called by / Call notes typed into
// the auto tab are kept across refreshes (matched by JobAdder candidate ID).
// Needs: GOOGLE_SERVICE_ACCOUNT_KEY, and the sheet shared (Editor) with that
// service account's email. Read-only on JobAdder and RT.
const { google } = require('googleapis');
const { getDb } = require('../db/database');
const jobAdder = require('./jobAdderService');

const SHEET_ID = process.env.QLD_APPLICANTS_SHEET_ID || '1dLYZ0uGkDg6EqqQME_8okJiRQ7ergCl4H5Obljt-iac';
const BASE_TAB = 'QLD ad applicants';
const AUTO_TAB = 'QLD new applicants';
const TZ = 'Australia/Brisbane';
const QLD_AD = /crestmead|nundah|bilinga|burpengary|burpergary|brisbane|gold coast|sunshine coast|ipswich|logan|toowoomba|townsville|cairns|\bqld\b|queensland/i;
const HEADERS = ['NEW?', 'Applied (QLD time)', 'Added to this list', 'JobAdder ad', 'Name', 'Phone', 'Email', 'JobAdder stage',
  'Registered on app (RT)?', 'RT status', 'RT ID', 'RT Portal link', 'JobAdder candidate ID', 'Called by (name + date)', 'Call notes'];
const RT_STATUS = { 0: 'Vetting Call', 1: 'Active', 2: 'In Progress', 4: 'Do Not Use', 5: 'Awaiting Activation', 8: 'Not Interested', 9: 'Student', 10: 'Pending Reference' };

let running = false;
const resumeCache = new Map(); // JobAdder candidate ID -> resume link ('' = none on file)
let resumeFill = null;
async function fillResumes(ids) {
  const getAtt = async id => {
    for (let n = 0; ; n++) {
      try { return await jaGet(`/candidates/${id}/attachments`); }
      catch (e) { if (n >= 3) throw e; await new Promise(r => setTimeout(r, 1500 * (n + 1))); }
    }
  };
  for (let i = 0; i < ids.length; i += 4) {
    await Promise.all(ids.slice(i, i + 4).map(async id => {
      try {
        const items = ((await getAtt(id)).items || []).filter(a => a.type === 'Resume').sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
        resumeCache.set(id, items[0] ? `https://rawtalent-internal.app/api/jobadder/candidates/${id}/attachments/${items[0].attachmentId}?filename=${encodeURIComponent(items[0].fileName || 'resume')}` : '');
      } catch { /* try again next refresh */ }
    }));
  }
}
let lastRunSlot = null;

function sheetsClient() {
  if (!process.env.GOOGLE_SERVICE_ACCOUNT_KEY) return null;
  const credentials = JSON.parse(Buffer.from(process.env.GOOGLE_SERVICE_ACCOUNT_KEY, 'base64').toString());
  const auth = new google.auth.GoogleAuth({ credentials, scopes: ['https://www.googleapis.com/auth/spreadsheets'] });
  return { sheets: google.sheets({ version: 'v4', auth }), email: credentials.client_email };
}

const fmt = (d) => new Intl.DateTimeFormat('en-AU', { timeZone: TZ, day: '2-digit', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true }).format(d);
const normPhone = (p) => { const d = String(p || '').replace(/\D/g, ''); return d.length >= 9 ? d.slice(-9) : ''; };

async function jaGet(path) {
  const t = await jobAdder.getValidAccessToken();
  for (let n = 0; ; n++) {
    const r = await fetch(`${t.apiBaseUrl}${path}`, { headers: { Authorization: `Bearer ${t.accessToken}` } });
    if (r.ok) return r.json();
    // JobAdder rate limit: wait (Retry-After if given) and try again, up to 4 times.
    if (r.status === 429 && n < 4) { await new Promise(res => setTimeout(res, (Number(r.headers.get('retry-after')) || 2 * (n + 1)) * 1000)); continue; }
    throw new Error(`JobAdder ${path} ${r.status}`);
  }
}

async function qldAds() {
  const ads = [];
  for (let offset = 0; ; offset += 100) {
    const j = await jaGet(`/jobads?limit=100&offset=${offset}`);
    const items = j.items || [];
    for (const a of items) if (a.state === 'Current' && QLD_AD.test(a.title || '')) ads.push({ id: a.adId, label: (a.title.split(' - ').pop() || a.title).replace('Burpergary', 'Burpengary') + (/\bECT\b/.test(a.title) ? ' (ECT)' : /bilinga/i.test(a.title) ? ' (Educators)' : '') });
    if (items.length < 100) break;
  }
  return ads;
}

async function run({ force = false } = {}) {
  if (running) return { skipped: 'running' };
  const client = sheetsClient();
  if (!client) return { skipped: 'no_service_account' };
  running = true;
  try {
    const { sheets } = client;
    const meta = await sheets.spreadsheets.get({ spreadsheetId: SHEET_ID, fields: 'sheets.properties' });
    const tabs = meta.data.sheets.map(s => s.properties);
    if (!tabs.find(t => t.title === AUTO_TAB)) {
      await sheets.spreadsheets.batchUpdate({ spreadsheetId: SHEET_ID, requestBody: { requests: [{ addSheet: { properties: { title: AUTO_TAB, gridProperties: { frozenRowCount: 1 } } } }] } });
    }
    const vals = await sheets.spreadsheets.values.batchGet({ spreadsheetId: SHEET_ID, ranges: [`'${BASE_TAB}'!A1:Z2000`, `'${AUTO_TAB}'!A1:Z5000`] });
    const [baseRows, autoRows] = vals.data.valueRanges.map(v => v.values || []);
    const baseIdCol = (baseRows[0] || []).indexOf('JobAdder candidate ID');
    const onBase = new Set(baseRows.slice(1).map(r => String(r[baseIdCol] || '').replace(/\.0$/, '')).filter(Boolean));
    const prev = {};
    const H = autoRows[0] || [];
    for (const r of autoRows.slice(1)) {
      const id = r[H.indexOf('JobAdder candidate ID')];
      if (id) prev[id] = { added: r[H.indexOf('Added to this list')], calledBy: r[H.indexOf('Called by (name + date)')] || '', notes: r[H.indexOf('Call notes')] || '' };
    }

    const people = {};
    for (const ad of await qldAds()) {
      for (let offset = 0; ; offset += 100) {
        const j = await jaGet(`/jobads/${ad.id}/applications?limit=100&offset=${offset}`);
        const items = j.items || [];
        for (const a of items) {
          const c = a.candidate || {};
          const id = String(c.candidateId || '');
          if (!id || onBase.has(id)) continue;
          const p = people[id] || (people[id] = { id, name: `${c.firstName || ''} ${c.lastName || ''}`.trim(), phone: c.mobile || c.phone || '', email: c.email || '', ads: new Set(), applied: a.createdAt, stage: a.status && a.status.name || '' });
          p.ads.add(ad.label);
          if (a.createdAt && a.createdAt < p.applied) p.applied = a.createdAt;
        }
        if (items.length < 100) break;
      }
    }

    // RT registration: match on email, then phone (read-only cache lookup).
    const list = Object.values(people);
    const emails = list.map(p => p.email.toLowerCase()).filter(Boolean);
    const rt = emails.length ? (await getDb().execute({
      sql: `SELECT user_id, lower(email) AS email, contact_no, status FROM rt_candidates_cache WHERE is_deleted IS NOT TRUE AND (lower(email) = ANY(?) OR right(regexp_replace(coalesce(contact_no,''),'\\D','','g'),9) = ANY(?))`,
      args: [emails, list.map(p => normPhone(p.phone)).filter(Boolean)]
    })).rows : [];
    const byEmail = new Map(rt.map(r => [r.email, r]));
    const byPhone = new Map(rt.map(r => [normPhone(r.contact_no), r]).filter(([k]) => k));

    const nowLabel = fmt(new Date());
    const rows = list.sort((a, b) => String(b.applied).localeCompare(String(a.applied))).map(p => {
      const was = prev[p.id];
      const m = byEmail.get(p.email.toLowerCase()) || byPhone.get(normPhone(p.phone));
      return [was ? '' : 'NEW', p.applied ? fmt(new Date(p.applied)) : '', was ? was.added : nowLabel, [...p.ads].join(' + '), p.name, p.phone, p.email, p.stage,
        m ? 'Registered' : 'Not registered', m ? (RT_STATUS[m.status] || String(m.status ?? '')) : '', m ? String(m.user_id) : '',
        m ? `https://backoffice.rawtalent.com.au/#/candidateDetails?userID=${m.user_id}` : '', p.id, was ? was.calledBy : 'OB Team', was ? was.notes : ''];
    });
    // NEW rows first, then newest applications.
    rows.sort((a, b) => (b[0] === 'NEW') - (a[0] === 'NEW'));

    await sheets.spreadsheets.values.clear({ spreadsheetId: SHEET_ID, range: `'${AUTO_TAB}'!A1:Z5000` });
    await sheets.spreadsheets.values.update({
      spreadsheetId: SHEET_ID, range: `'${AUTO_TAB}'!A1`, valueInputOption: 'RAW',
      requestBody: { values: [[...HEADERS], ...rows, [], [`Last refreshed ${nowLabel} (QLD time). Refreshes every 2 hours, Mon–Fri 8am–6pm. Shows QLD ad applicants not on the "${BASE_TAB}" tab. Type in Called by / Call notes; they are kept.`]] }
    });
    const newCount = rows.filter(r => r[0] === 'NEW').length;
    return { total: rows.length, new: newCount };
  } finally { running = false; }
}


// Used by GET /api/qld-applicants (the Apps Script in the sheet calls it every 2h).
async function collect() {
  const people = {};
  for (const ad of await qldAds()) {
    for (let offset = 0; ; offset += 100) {
      const j = await jaGet(`/jobads/${ad.id}/applications?limit=100&offset=${offset}`);
      const items = j.items || [];
      for (const a of items) {
        const c = a.candidate || {};
        const id = String(c.candidateId || '');
        if (!id) continue;
        const p = people[id] || (people[id] = { id, name: `${c.firstName || ''} ${c.lastName || ''}`.trim(), phone: c.mobile || c.phone || '', email: c.email || '', ads: new Set(), applied: a.createdAt, stage: a.status && a.status.name || '' });
        p.ads.add(ad.label);
        if (a.createdAt && a.createdAt < p.applied) p.applied = a.createdAt;
      }
      if (items.length < 100) break;
    }
  }
  const list = Object.values(people);
  const rt = list.length ? (await getDb().execute({
    sql: `SELECT user_id, lower(email) AS email, contact_no, status FROM rt_candidates_cache WHERE is_deleted IS NOT TRUE AND (lower(email) = ANY(?) OR right(regexp_replace(coalesce(contact_no,''),'\\D','','g'),9) = ANY(?))`,
    args: [list.map(p => p.email.toLowerCase()).filter(Boolean), list.map(p => normPhone(p.phone)).filter(Boolean)]
  })).rows : [];
  const byEmail = new Map(rt.map(r => [r.email, r]));
  const byPhone = new Map(rt.map(r => [normPhone(r.contact_no), r]).filter(([k]) => k));
  // Resume link (Joy, 3 Dec): newest JobAdder "Resume" attachment, opened through HeartBeat's
  // existing attachment viewer (needs a HeartBeat login; .docx renders as PDF).
  // Looked up in the background and cached: ~280 JobAdder calls take ~2 min, longer than the
  // sheet script waits. Each refresh shows every resume found so far; new people fill in by the next one.
  for (const p of list) p.resume = resumeCache.get(p.id) || '';
  const missing = list.filter(p => !resumeCache.has(p.id)).map(p => p.id);
  if (missing.length && !resumeFill) resumeFill = fillResumes(missing).finally(() => { resumeFill = null; });
  return list.sort((a, b) => String(b.applied).localeCompare(String(a.applied))).map(p => {
    const m = byEmail.get(p.email.toLowerCase()) || byPhone.get(normPhone(p.phone));
    return { jobAdderId: p.id, applied: p.applied ? fmt(new Date(p.applied)) : '', appliedIso: p.applied || '', ad: [...p.ads].join(' + '), name: p.name, resume: p.resume || '', phone: p.phone, email: p.email, stage: p.stage,
      registered: m ? 'Registered' : 'Not registered', rtStatus: m ? (RT_STATUS[m.status] || String(m.status ?? '')) : '', rtId: m ? String(m.user_id) : '',
      rtLink: m ? `https://backoffice.rawtalent.com.au/#/candidateDetails?userID=${m.user_id}` : '' };
  });
}

// Called every 15 min from server.js; runs at 8,10,12,14,16,18 Brisbane time on weekdays.
async function runScheduled() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-AU', { timeZone: TZ, weekday: 'short', hour: 'numeric', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date()).map(p => [p.type, p.value]));
  const h = Number(parts.hour);
  if (['Sat', 'Sun'].includes(parts.weekday) || h < 8 || h > 18 || h % 2) return null;
  const slot = `${parts.year}-${parts.month}-${parts.day}-${h}`;
  if (lastRunSlot === slot) return null;
  lastRunSlot = slot;
  return run();
}

module.exports = { collect, run, runScheduled, serviceAccountEmail: () => { try { return sheetsClient()?.email || null; } catch { return null; } } };
