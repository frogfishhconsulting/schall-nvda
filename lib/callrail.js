// CallRail call sync -> Redis, for the admin's call reporting.
// Env: CALLRAIL_API_KEY (required), [CALLRAIL_ACCOUNT_ID] (defaults to the Schall account).
// Each call keeps the landing page URL's UTM tags, so it joins to channels and ads the same way form leads do.
// Read-only against CallRail. Recording links are not stored (they carry access keys).

const pd = require('./pipedrive');
const adspend = require('./adspend');

const DAY = 864e5;
const ymd = (t) => new Date(t).toISOString().slice(0, 10);
const TEST_NUMBERS = new Set(['+18886757190']); // CallRail's own test-call line

function cfg() {
  const key = process.env.CALLRAIL_API_KEY;
  const acct = process.env.CALLRAIL_ACCOUNT_ID || 'ACC01a26c68d69272c2ba241612ccb92bca'; // Schall, Brown, & Schwartz LLP (not a secret)
  return key ? { key, acct } : null;
}

function attrFromUrl(u) {
  const out = {};
  try {
    const q = new URL(u).searchParams;
    ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'].forEach((k) => { if (q.get(k)) out[k] = q.get(k); });
    ['gclid', 'gbraid', 'wbraid', 'fbclid', 'msclkid'].forEach((k) => { if (q.get(k)) out[k] = '1'; });
  } catch (e) {}
  return out;
}

function clean(c) {
  const attr = attrFromUrl(c.landing_page_url);
  if (c.gclid && !attr.gclid) attr.gclid = '1';
  if (!attr.utm_source && /google/i.test(c.source || '')) attr.utm_source = 'google';
  if (!attr.utm_source && /facebook|meta|instagram/i.test(c.source || '')) attr.utm_source = 'meta';
  return {
    id: c.id, at: Date.parse(c.start_time), answered: !!c.answered, voicemail: !!c.voicemail, duration: Number(c.duration) || 0,
    first_call: !!c.first_call, direction: c.direction, source: c.source || '', campaign: c.campaign || '', keywords: c.keywords || '',
    name: c.customer_name || '', phone: c.customer_phone_number || '', city: c.customer_city || '', state: c.customer_state || '',
    lead_status: c.lead_status || '', attr, key: adspend.adKey(attr),
    test: TEST_NUMBERS.has(c.customer_phone_number) || /^callrail$/i.test(c.customer_name || ''),
  };
}

async function sync(days = 3) {
  const c = cfg();
  if (!c) return { ok: false, note: 'not configured' };
  const since = ymd(Date.now() - (Math.max(1, days) - 1) * DAY), until = ymd(Date.now());
  const fields = 'source,campaign,first_call,gclid,landing_page_url,keywords,lead_status';
  let page = 1, pages = 1, n = 0;
  try {
    while (page <= pages && page <= 40) {
      const url = `https://api.callrail.com/v3/a/${c.acct}/calls.json?start_date=${since}&end_date=${until}&fields=${fields}&per_page=250&page=${page}`;
      const r = await fetch(url, { headers: { Authorization: `Token token="${c.key}"` } });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(`callrail ${r.status}: ${String(j.error || j.errors || '').slice(0, 160)}`);
      pages = j.total_pages || 1;
      for (const call of j.calls || []) {
        if (call.direction && call.direction !== 'inbound') continue;
        const doc = clean(call);
        await pd.redis(['SET', 'call:' + doc.id, JSON.stringify(doc)]);
        await pd.redis(['ZADD', 'calls', String(doc.at), doc.id]);
        n++;
      }
      page++;
    }
    const st = { ok: true, rows: n, since, until, at: new Date().toISOString() };
    await pd.redis(['SET', 'calls:status', JSON.stringify(st)]);
    return st;
  } catch (e) {
    const st = { ok: false, error: e.message, at: new Date().toISOString() };
    await pd.redis(['SET', 'calls:status', JSON.stringify(st)]).catch(() => {});
    return st;
  }
}

async function load(sinceMs = 0) {
  const ids = (await pd.redis(['ZREVRANGEBYSCORE', 'calls', '+inf', String(sinceMs), 'LIMIT', '0', '5000'])) || [];
  const out = [];
  for (let i = 0; i < ids.length; i += 200) {
    const vals = await pd.redis(['MGET', ...ids.slice(i, i + 200).map((x) => 'call:' + x)]);
    (vals || []).forEach((v) => { if (v) { try { out.push(JSON.parse(v)); } catch (e) {} } });
  }
  return out;
}
async function lastStatus() { try { return JSON.parse((await pd.redis(['GET', 'calls:status'])) || 'null'); } catch (e) { return null; } }

module.exports = { sync, load, lastStatus, cfg, attrFromUrl };
