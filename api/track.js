// First-party landing page metrics for /admin/landing.
// The page sends a snapshot of one visit (sendBeacon, text/plain JSON) at key moments: load, form start,
// step change, contact field blur, submit, and when the tab is hidden or closed. We merge snapshots per visit:
// flags only turn on, numbers only grow. Stored in Redis for 90 days.
//
// Partial contact details (typed but not submitted) are kept ONLY here, for the admin's "Abandoned" list.
// They are never sent to Pipedrive, Slack or ad platforms. They are dropped once the visit submits.

const pd = require('../lib/pipedrive');
const auth = require('../lib/adminAuth');
const internal = require('../lib/internal');

const TTL = 90 * 864e2; // seconds
const SID = /^[a-z0-9]{8,40}$/i;
const STAGES = ['started', 'step2', 'typed', 'submitted'];
const ATTR = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'];
const CLICK = ['gclid', 'gbraid', 'wbraid', 'fbclid', 'msclkid'];
const CLICKS = ['call_click', 'li_book_click', 'gated_shown', 'gated_share']; // tracked clicks; gated_* = under-$500K screen shown / share link copied
const BOT = /bot|crawl|spider|slurp|preview|headless|lighthouse|pingdom|uptime|facebookexternalhit|adsbot/i;

const str = (v, n) => (v == null ? '' : String(v).slice(0, n)).trim();
const num = (v, max) => { const n = Math.round(Number(v)); return isFinite(n) && n > 0 ? Math.min(n, max) : 0; };

function clean(b) {
  const out = { attr: {}, contact: {} };
  ATTR.forEach((k) => { if (b.attr && b.attr[k]) out.attr[k] = str(b.attr[k], 120); });
  CLICK.forEach((k) => { if (b.attr && b.attr[k]) out.attr[k] = '1'; }); // presence only
  STAGES.forEach((k) => { out[k] = !!b[k]; });
  out.time_ms = num(b.time_ms, 6 * 36e5);
  out.scroll = num(b.scroll, 100);
  out.block = ['no_window', 'outside_only', 'no_amount'].includes(b.block) ? b.block : '';
  out.amount = str(b.amount, 20);
  out.windows = Array.isArray(b.windows) ? b.windows.slice(0, 6).map((w) => str(w, 12)) : [];
  out.consent = !!b.consent;
  out.test = !!b.test;
  out.mobile = !!b.mobile;
  out.variant = ['a', 'b', 'i'].includes(b.variant) ? b.variant : ''; // i = large-investor page (/large-investors)
  out.clicks = Array.isArray(b.clicks) ? b.clicks.filter((k) => CLICKS.includes(k)) : [];
  const c = b.contact || {};
  out.contact = { first_name: str(c.first_name, 60), last_name: str(c.last_name, 60), email: str(c.email, 120), phone: str(c.phone, 30) };
  return out;
}

function merge(prev, s, now, extra = {}) {
  const d = prev || { first_at: now, blocks: {}, sid: extra.sid, iph: extra.iph };
  if (extra.internal) d.internal = true;
  d.last_at = now;
  d.attr = Object.keys(d.attr || {}).length ? d.attr : s.attr;
  STAGES.forEach((k) => { d[k] = !!(d[k] || s[k]); });
  d.time_ms = Math.max(d.time_ms || 0, s.time_ms);
  d.scroll = Math.max(d.scroll || 0, s.scroll);
  if (s.block) d.blocks[s.block] = true;
  if (s.amount) d.amount = s.amount;
  if (s.windows.length) d.windows = s.windows;
  d.consent = s.consent || !!d.consent;
  d.test = d.test || s.test || !!d.internal;
  d.mobile = d.mobile || s.mobile;
  if (s.variant && !d.variant) d.variant = s.variant;
  if (s.clicks.length) { d.clicks = d.clicks || {}; s.clicks.forEach((k) => { d.clicks[k] = true; }); }
  if (d.submitted) delete d.contact; // the real lead record has it; no second copy
  else {
    d.contact = d.contact || {};
    Object.keys(s.contact).forEach((k) => { if (s.contact[k]) d.contact[k] = s.contact[k]; });
  }
  return d;
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).end();
  try {
    if (BOT.test(String(req.headers['user-agent'] || ''))) return res.status(204).end();
    let b = req.body;
    if (typeof b === 'string') { if (b.length > 6000) return res.status(413).end(); b = JSON.parse(b); }
    if (!b || typeof b !== 'object' || !SID.test(String(b.sid || '')) || b.hp) return res.status(204).end();
    if (!pd.redisCfg()) return res.status(204).end();
    const key = 'lp:s:' + b.sid, now = Date.now();
    const raw = await pd.redis(['GET', key]);
    const ip = internal.clientIp(req), iph = internal.netHash(ip);
    const isInternal = auth.sessionValid(req) || internal.hasCookie(req, 'sbs_internal', '1') || internal.excludedHashes().has(iph);
    const doc = merge(raw ? JSON.parse(raw) : null, clean(b), now, { sid: b.sid, iph, internal: isInternal });
    await pd.redis(['SET', key, JSON.stringify(doc), 'EX', String(TTL)]);
    if (!raw) {
      await pd.redis(['ZADD', 'lp:sessions', String(doc.first_at), b.sid]);
      if (Math.random() < 0.02) await pd.redis(['ZREMRANGEBYSCORE', 'lp:sessions', '0', String(now - TTL * 1000)]);
    }
    return res.status(204).end();
  } catch (e) {
    console.error('[track]', e.message);
    return res.status(204).end(); // never surface errors to the page
  }
};
