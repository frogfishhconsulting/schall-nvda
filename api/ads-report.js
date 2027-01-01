// 8am, 12pm, 4pm and 8pm Pacific (cron in UTC: 16, 20, 0, 4; PST) (Vercel Schedules, private function target): Google + Meta report for the SBS Open Cases
// campaigns, posted to the lead notifications Slack channel (SLACK_WEBHOOK_URL).
// Spend comes from a fresh ad spend sync (same source as the hourly spend-sync); leads come from our own
// lead records (cases:leads), so counts are unique leads, not pixel events. Read only: nothing writes to the ad accounts.
const { handleSchedule } = require('@vercel/schedules');
const adspend = require('../lib/adspend');
const pd = require('../lib/pipedrive');
const slackUrl = require('../lib/slackurl');

const LAUNCH = '2026-12-30';                 // SBS Open Cases went live
const CAMP = /SBS Open Cases/i;               // matches "Search · SBS Open Cases" and "Meta · SBS Open Cases · Website Leads"
const INTC_SPENT = 3816.25;                   // INTC lifetime spend (Google $2,602.27 + Meta $1,213.98), campaigns paused
const CAP = 10000;                            // lifetime ad spend cap
const PLAN = { google: 3000, meta: 3000 };    // Google ends Jan 18 at $150/day; Meta has a $3,000 campaign spending limit
const TZ = 'America/Los_Angeles';
// Confirmed spam bursts, left out of every lead count (records stay in the store). [from, to) by received_at.
const SPAM_WINDOWS = [['2026-12-31T23:56:30Z', '2026-12-31T23:59:00Z']]; // 5 fake leads, no real ones in this window
const isSpam = (l) => { const t = Date.parse(l.received_at); return SPAM_WINDOWS.some(([a, b]) => t >= Date.parse(a) && t < Date.parse(b)); };

const usd = (n) => '$' + Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const int = (n) => Number(n || 0).toLocaleString('en-US');
const per = (a, b) => (b ? usd(a / b) : 'n/a');
const pct = (a, b) => (b ? (100 * a / b).toFixed(1) + '%' : 'n/a');
const todayPT = () => new Date().toLocaleDateString('en-CA', { timeZone: TZ });

function sum(rows) {
  return rows.reduce((a, r) => ({ spend: a.spend + r.spend, impr: a.impr + r.impr, clicks: a.clicks + (r.link_clicks || r.clicks), conv: a.conv + (r.conv || 0) }),
    { spend: 0, impr: 0, clicks: 0, conv: 0 });
}

async function leadsSince(ms) {
  const ids = (await pd.redis(['ZRANGEBYSCORE', 'cases:leads', String(ms), '+inf', 'LIMIT', '0', '5000'])) || [];
  if (!ids.length) return [];
  const vals = (await pd.redis(['MGET', ...ids.map((id) => 'cases:lead:' + id)])) || [];
  return vals.map((v) => { try { return JSON.parse(v); } catch (e) { return null; } })
    .filter((l) => l && !l.test && !l.qa && !isSpam(l));
}
const srcOf = (l) => {
  const s = String(l.utm_source || '').toLowerCase();
  if (l.gclid || s === 'google') return 'google';
  if (l.fbclid || /meta|facebook|fb|ig|instagram/.test(s)) return 'meta';
  return 'other';
};

async function build() {
  const sync = await adspend.sync(2).catch((e) => ({ error: e.message }));
  const rows = (await adspend.load(LAUNCH)).filter((r) => CAMP.test(r.camp || ''));
  const today = todayPT();
  const g = rows.filter((r) => r.p === 'google'), m = rows.filter((r) => r.p === 'meta');
  const gAll = sum(g), mAll = sum(m), gDay = sum(g.filter((r) => r.date === today)), mDay = sum(m.filter((r) => r.date === today));

  const launchMs = Date.parse(LAUNCH + 'T08:00:00Z');
  const leads = await leadsSince(launchMs);
  const recent = leads.filter((l) => Date.parse(l.received_at) >= Date.now() - 4 * 36e5);
  const q = (arr) => arr.filter((l) => (l.qualified_cases || []).length);
  const by = (arr, p) => arr.filter((l) => srcOf(l) === p);
  const caseCounts = {};
  q(leads).forEach((l) => l.qualified_cases.forEach((t) => { caseCounts[t] = (caseCounts[t] || 0) + 1; }));

  const spent = gAll.spend + mAll.spend, total = INTC_SPENT + spent;
  const status = (p) => (sync?.[p] && !sync[p].ok ? `  _(sync issue: ${sync[p].error || sync[p].note})_` : '');
  const groups = Object.values(g.reduce((acc, r) => { const k = r.grp || r.grp_id; (acc[k] = acc[k] || { name: k, rows: [] }).rows.push(r); return acc; }, {}))
    .map((x) => ({ name: x.name, ...sum(x.rows) })).sort((a, b) => b.spend - a.spend);

  const lines = [
    `:bar_chart: *SBS Open Cases: ad report* (${new Date().toLocaleString('en-US', { timeZone: TZ, dateStyle: 'medium', timeStyle: 'short' })} PT)`,
    '',
    `*Leads since launch (Dec 30):* ${leads.length} total, *${q(leads).length} qualified*  ·  last 4 hours: ${recent.length} total, ${q(recent).length} qualified`,
    `Qualified by source: Google ${q(by(leads, 'google')).length}  ·  Meta ${q(by(leads, 'meta')).length}  ·  Other ${q(by(leads, 'other')).length}`,
    `Qualified by case: ${Object.keys(caseCounts).length ? Object.entries(caseCounts).map(([k, v]) => `${k} ${v}`).join('  ·  ') : 'none yet'}`,
    '',
    `*Google Search*${status('google')}`,
    `Today: ${usd(gDay.spend)} spend  ·  ${int(gDay.clicks)} clicks  ·  ${int(gDay.impr)} impr`,
    `Since launch: ${usd(gAll.spend)} spend  ·  ${int(gAll.clicks)} clicks (CTR ${pct(gAll.clicks, gAll.impr)}, CPC ${per(gAll.spend, gAll.clicks)})  ·  cost per qualified lead ${per(gAll.spend, q(by(leads, 'google')).length)}`,
    groups.length ? 'By case: ' + groups.map((x) => `${x.name} ${usd(x.spend)} / ${int(x.clicks)} clicks`).join('  ·  ') : '',
    '',
    `*Meta*${status('meta')}`,
    `Today: ${usd(mDay.spend)} spend  ·  ${int(mDay.clicks)} link clicks  ·  ${int(mDay.impr)} impr`,
    `Since launch: ${usd(mAll.spend)} spend  ·  ${int(mAll.clicks)} link clicks (CTR ${pct(mAll.clicks, mAll.impr)}, CPC ${per(mAll.spend, mAll.clicks)})  ·  cost per qualified lead ${per(mAll.spend, q(by(leads, 'meta')).length)}`,
    '',
    `*Budget:* ${usd(total)} of ${usd(CAP)} lifetime spent (INTC ${usd(INTC_SPENT)} + new ${usd(spent)})  ·  ${usd(CAP - total)} left`,
    `Caps: Google ${usd(gAll.spend)} of ${usd(PLAN.google)} (ends Jan 18)  ·  Meta ${usd(mAll.spend)} of ${usd(PLAN.meta)}`,
  ].filter((l, i, a) => !(l === '' && a[i - 1] === ''));
  return lines.join('\n');
}

async function send() {
  const text = await build();
  if (!slackUrl()) { console.log('[ads-report] no Slack webhook\n' + text); return { ok: false, text }; }
  const r = await fetch(slackUrl(), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
  console.log('[ads-report] posted', r.status);
  return { ok: r.ok, text };
}

exports.POST = handleSchedule(async (meta) => { await send(); console.log('[ads-report] run', meta.executionId); });
exports.build = build;
exports.send = send;
