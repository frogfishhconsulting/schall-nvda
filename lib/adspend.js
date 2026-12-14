// Ad spend sync: Google Ads API + Meta Marketing API -> Redis, one key per day.
// Rows carry a join key that matches what the ads put in the landing page URL:
//   Google: utm_content={adgroupid} (Search) or {adgroupid}_{creative} (Demand Gen) -> key "g:<adgroupid>"
//   Meta:   utm_content=<slug> from each ad's url_tags (video_a, static_crash...)   -> key "m:<slug>"
// Env: GOOGLE_ADS_CLIENT_ID, GOOGLE_ADS_CLIENT_SECRET, GOOGLE_ADS_REFRESH_TOKEN,
//      GOOGLE_ADS_LOGIN_CUSTOMER_ID, GOOGLE_ADS_CUSTOMER_ID, [GOOGLE_ADS_API_VERSION], [GOOGLE_ADS_DEVELOPER_TOKEN]
//      (Developer tokens were sunset Sep 2026: access comes from the Cloud project that owns the OAuth client.)
//      META_ADS_TOKEN, META_AD_ACCOUNT_ID, [META_API_VERSION]
// A platform with missing env is skipped and reported as "not configured". Nothing here writes to the ad accounts.

const pd = require('./pipedrive');

const DAY = 864e5;
const ymd = (t) => new Date(t).toISOString().slice(0, 10);
const num = (v) => { const n = Number(v); return isFinite(n) ? n : 0; };

/* ---------- join keys (shared with admin) ---------- */
function adKey(attr) {
  const a = attr || {};
  const src = String(a.utm_source || '').toLowerCase();
  const c = String(a.utm_content || '').trim();
  if (!c) return null;
  if (a.gclid || a.gbraid || a.wbraid || src === 'google') { const m = /^(\d{6,})/.exec(c); return 'g:' + (m ? m[1] : c.toLowerCase()); }
  if (a.fbclid || /meta|facebook|fb|ig|instagram/.test(src)) return 'm:' + c.toLowerCase();
  return null;
}
const utmContent = (tags) => { try { return new URLSearchParams(String(tags || '')).get('utm_content') || ''; } catch (e) { return ''; } };

/* ---------- Google Ads ---------- */
function googleCfg() {
  const e = process.env;
  const c = { dev: e.GOOGLE_ADS_DEVELOPER_TOKEN, id: e.GOOGLE_ADS_CLIENT_ID, secret: e.GOOGLE_ADS_CLIENT_SECRET, refresh: e.GOOGLE_ADS_REFRESH_TOKEN,
    login: String(e.GOOGLE_ADS_LOGIN_CUSTOMER_ID || '').replace(/\D/g, ''), cid: String(e.GOOGLE_ADS_CUSTOMER_ID || '').replace(/\D/g, ''), v: e.GOOGLE_ADS_API_VERSION || 'v26' };
  return c.id && c.secret && c.refresh && c.cid ? c : null;
}
async function googleRows(since, until) {
  const c = googleCfg();
  if (!c) return { skipped: 'not configured' };
  const tok = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: c.id, client_secret: c.secret, refresh_token: c.refresh, grant_type: 'refresh_token' }) }).then((r) => r.json());
  if (!tok.access_token) throw new Error('google oauth: ' + (tok.error_description || tok.error || 'no access token'));
  const query = `SELECT segments.date, campaign.id, campaign.name, campaign.status, ad_group.id, ad_group.name, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions FROM ad_group WHERE segments.date BETWEEN '${since}' AND '${until}'`;
  const headers = { Authorization: 'Bearer ' + tok.access_token, 'Content-Type': 'application/json' };
  if (c.dev) headers['developer-token'] = c.dev; // optional, ignored by the API since Sep 2026
  if (c.login) headers['login-customer-id'] = c.login;
  const r = await fetch(`https://googleads.googleapis.com/${c.v}/customers/${c.cid}/googleAds:searchStream`, { method: 'POST', headers, body: JSON.stringify({ query }) });
  const j = await r.json().catch(() => null);
  if (!r.ok) {
    const err = Array.isArray(j) ? j[0]?.error : j?.error;
    const detail = err?.details?.[0]?.errors?.[0]?.message || err?.message || r.status;
    throw new Error(`google ads ${r.status}: ${String(detail).slice(0, 200)}`);
  }
  const rows = [];
  (Array.isArray(j) ? j : [j]).forEach((batch) => (batch?.results || []).forEach((x) => {
    const spend = num(x.metrics?.costMicros) / 1e6, impr = num(x.metrics?.impressions), clicks = num(x.metrics?.clicks);
    if (!spend && !impr && !clicks) return;
    rows.push({ p: 'google', date: x.segments.date, camp_id: String(x.campaign.id), camp: x.campaign.name, grp_id: String(x.adGroup.id), grp: x.adGroup.name,
      ad_id: '', ad: '', key: 'g:' + x.adGroup.id, spend, impr, clicks, link_clicks: clicks, conv: num(x.metrics?.conversions) });
  }));
  return { rows };
}

/* ---------- Meta ---------- */
function metaCfg() {
  const e = process.env;
  const acct = String(e.META_AD_ACCOUNT_ID || '1792432502244145').replace(/\D/g, ''); // Schall Brown & Schwartz - INTC (not a secret)
  return e.META_ADS_TOKEN && acct ? { token: e.META_ADS_TOKEN, acct, v: e.META_API_VERSION || 'v21.0' } : null;
}
async function metaGet(url) {
  const out = [];
  let next = url, pages = 0;
  while (next && pages++ < 30) {
    const j = await fetch(next).then((r) => r.json());
    if (j.error) throw new Error('meta: ' + String(j.error.message || j.error.type).slice(0, 200));
    out.push(...(j.data || []));
    next = j.paging?.next || null;
  }
  return out;
}
async function metaRows(since, until) {
  const c = metaCfg();
  if (!c) return { skipped: 'not configured' };
  const base = `https://graph.facebook.com/${c.v}/act_${c.acct}`;
  const auth = 'access_token=' + encodeURIComponent(c.token);
  const [ads, ins] = await Promise.all([
    metaGet(`${base}/ads?fields=id,name,creative{url_tags}&limit=200&${auth}`),
    metaGet(`${base}/insights?level=ad&time_increment=1&time_range=${encodeURIComponent(JSON.stringify({ since, until }))}&fields=ad_id,ad_name,adset_id,adset_name,campaign_id,campaign_name,spend,impressions,clicks,inline_link_clicks&limit=500&${auth}`),
  ]);
  const slug = {};
  ads.forEach((a) => { const s = utmContent(a.creative?.url_tags); if (s) slug[a.id] = s.toLowerCase(); });
  const rows = ins.map((x) => ({ p: 'meta', date: x.date_start, camp_id: x.campaign_id, camp: x.campaign_name, grp_id: x.adset_id, grp: x.adset_name,
    ad_id: x.ad_id, ad: x.ad_name, key: slug[x.ad_id] ? 'm:' + slug[x.ad_id] : 'm:ad:' + x.ad_id,
    spend: num(x.spend), impr: num(x.impressions), clicks: num(x.clicks), link_clicks: num(x.inline_link_clicks), conv: 0 }))
    .filter((r) => r.spend || r.impr || r.clicks);
  return { rows };
}

/* ---------- sync + read ---------- */
// Re-pulls the last `days` days (platforms revise recent numbers) and replaces those day keys.
async function sync(days = 3) {
  const until = ymd(Date.now()), since = ymd(Date.now() - (Math.max(1, days) - 1) * DAY);
  const status = { at: new Date().toISOString(), since, until };
  const byDay = {};
  for (const [name, fn] of [['google', googleRows], ['meta', metaRows]]) {
    try {
      const r = await fn(since, until);
      if (r.skipped) { status[name] = { ok: false, note: r.skipped }; continue; }
      r.rows.forEach((row) => { (byDay[row.date] = byDay[row.date] || { google: [], meta: [] })[name].push(row); });
      status[name] = { ok: true, rows: r.rows.length, spend: Math.round(r.rows.reduce((a, x) => a + x.spend, 0) * 100) / 100 };
    } catch (e) { status[name] = { ok: false, error: e.message }; }
  }
  // Write each day in range: replace only the platforms that synced OK, keep the other's last good rows.
  for (let t = Date.parse(since); t <= Date.parse(until); t += DAY) {
    const d = ymd(t);
    const prev = JSON.parse((await pd.redis(['GET', 'spend:day:' + d])) || '{"google":[],"meta":[]}');
    const next = { google: status.google?.ok ? byDay[d]?.google || [] : prev.google || [], meta: status.meta?.ok ? byDay[d]?.meta || [] : prev.meta || [] };
    await pd.redis(['SET', 'spend:day:' + d, JSON.stringify(next)]);
  }
  await pd.redis(['SET', 'spend:status', JSON.stringify(status)]);
  return status;
}

async function load(sinceDate) {
  const days = [];
  for (let t = Date.parse(sinceDate); t <= Date.now(); t += DAY) days.push(ymd(t));
  if (!days.length) return [];
  const vals = await pd.redis(['MGET', ...days.map((d) => 'spend:day:' + d)]);
  const rows = [];
  (vals || []).forEach((v) => { if (v) { try { const o = JSON.parse(v); rows.push(...(o.google || []), ...(o.meta || [])); } catch (e) {} } });
  return rows;
}
async function lastStatus() { try { return JSON.parse((await pd.redis(['GET', 'spend:status'])) || 'null'); } catch (e) { return null; } }

module.exports = { sync, load, lastStatus, adKey, googleCfg, metaCfg };
