// FrogFish internal admin for the Schall, Brown & Schwartz INTC campaign.
// Routes (via vercel.json rewrites): /admin, /admin/pipeline, /admin/analytics, /admin/export
// Auth: /admin/login with ADMIN_USER + ADMIN_PASSWORD, signed session cookie (lib/adminAuth.js).
// Legacy private-link key (?k=) still accepted until the new login is confirmed; remove in a follow-up.
// Data: our own lead store (Redis, written by /api/lead) joined live with Pipedrive (deals, stages, deal history).

const crypto = require('crypto');
const pd = require('../lib/pipedrive');
const auth = require('../lib/adminAuth');

const TZ = 'America/Los_Angeles';
const NAVY = '#15274e', RED = '#9d2121', GRN = '#0a7d4f', AMB = '#b25e00', MUT = '#8a93a3', INK = '#1f2937';
const TIER_LABEL = { A: '$1M+', B: '$500K to $1M', C: '$100K to $500K', D: 'Under $100K' };

// Pipedrive stages, in the order a case moves (ids from the firm's "Ongoing Cases" pipeline).
// Milestones drive the funnel; unknown stages still show, by Pipedrive order.
const MILESTONES = [
  { key: 'engaged', label: 'Connected', ids: [1, 62, 2, 49, 50, 44] },
  { key: 'retainer', label: 'Retainer signed', ids: [62, 49, 50, 44] },
  { key: 'trades', label: 'Trades received', ids: [2, 49, 50, 44] },
  { key: 'alldocs', label: 'All docs signed', ids: [44] },
];

/* ---------------- auth ---------------- */
// Until ADMIN_PASSWORD is set, access is by a private link: /admin?k=<key>. The key is
// generated once (by /admin/claim, which only works while no key exists) and kept in Redis;
// after first use it is remembered in a cookie.
async function keyAuthed(req, res) {
  const stored = await pd.redis(['GET', 'admin:key']).catch(() => null);
  if (!stored) return false;
  const cookie = (req.headers.cookie || '').match(/(?:^|;\s*)sbs_admin=([^;]+)/);
  const given = (req.query && req.query.k) || (cookie && decodeURIComponent(cookie[1])) || '';
  const a = Buffer.from(crypto.createHash('sha256').update(String(given)).digest('hex'));
  const b = Buffer.from(crypto.createHash('sha256').update(stored).digest('hex'));
  if (!crypto.timingSafeEqual(a, b)) return false;
  if (req.query && req.query.k) res.setHeader('Set-Cookie', `sbs_admin=${encodeURIComponent(stored)}; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Lax`);
  return true;
}

/* ---------------- helpers ---------------- */
const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtDT = (v) => { const d = new Date(v); return isNaN(d) ? '' : d.toLocaleString('en-US', { timeZone: TZ, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); };
const fmtDay = (v) => { const d = new Date(v); return isNaN(d) ? '' : d.toLocaleDateString('en-CA', { timeZone: TZ }); };
const money = (n) => (Number(n) > 0 ? '$' + Math.round(Number(n)).toLocaleString('en-US') : '$0');
const pct = (a, b) => (b ? Math.round((a / b) * 100) + '%' : '–');
function dur(ms) {
  if (ms == null || !isFinite(ms)) return '–';
  const m = Math.round(ms / 60000);
  if (m < 60) return m + 'm';
  const h = m / 60;
  if (h < 48) return (Math.round(h * 10) / 10) + 'h';
  return Math.round(h / 24) + 'd';
}
const median = (arr) => { const a = arr.filter((x) => x != null && isFinite(x)).sort((x, y) => x - y); if (!a.length) return null; const m = Math.floor(a.length / 2); return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2; };

function channelOf(l) {
  const s = String(l.utm_source || '').toLowerCase();
  if (l.gclid || l.gbraid || l.wbraid || s === 'google') return 'Google';
  if (l.fbclid || /meta|facebook|fb|ig|instagram/.test(s)) return 'Meta';
  if (s) return s;
  return 'Direct';
}
function isTest(l) {
  return /frogfish|test/i.test(`${l.first_name} ${l.last_name} ${l.email}`) || /frogfish_qa|test/i.test(String(l.utm_source || '') + String(l.utm_medium || ''));
}

/* ---------------- data ---------------- */
async function loadLeads() {
  const ids = (await pd.redis(['ZREVRANGE', 'leads', '0', '1999'])) || [];
  if (!ids.length) return [];
  const out = [];
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    const vals = await pd.redis(['MGET', ...chunk.map((x) => 'lead:' + x)]);
    vals.forEach((v) => { if (v) { try { out.push(JSON.parse(v)); } catch (e) {} } });
  }
  return out;
}

async function cached(key, ttl, fn) {
  try { const v = await pd.redis(['GET', key]); if (v) return JSON.parse(v); } catch (e) {}
  const v = await fn();
  try { await pd.redis(['SET', key, JSON.stringify(v), 'EX', String(ttl)]); } catch (e) {}
  return v;
}

async function loadPipedrive() {
  const tokens = await pd.loadTokens().catch(() => null);
  if (!tokens) return { connected: false, deals: [], stages: {}, users: {}, flows: {} };
  return cached('admin:pd:v1', 90, async () => {
    const [dealsRes, stagesRes, usersRes] = await Promise.all([
      pd.api('GET', '/api/v1/deals?status=all_not_deleted&limit=500&sort=add_time%20DESC'),
      pd.api('GET', '/api/v1/stages'),
      pd.api('GET', '/api/v1/users').catch(() => ({ data: [] })),
    ]);
    const deals = (dealsRes.data || []).filter((d) => /^INTC \|/.test(d.title || '')).map((d) => ({
      id: d.id, title: d.title, stage_id: d.stage_id, pipeline_id: d.pipeline_id, status: d.status,
      owner: d.owner_name || d.user_id?.name || '', add_time: d.add_time, update_time: d.update_time,
      stage_change_time: d.stage_change_time, activities: d.activities_count || 0, done_activities: d.done_activities_count || 0,
      emails: d.email_messages_count || 0, notes: d.notes_count || 0, last_activity_date: d.last_activity_date,
      next_activity_date: d.next_activity_date, lost_reason: d.lost_reason, value: d.value,
      person: d.person_id ? { name: d.person_id.name, email: (d.person_id.email || [])[0]?.value, phone: (d.person_id.phone || [])[0]?.value } : null,
    }));
    const stages = {};
    (stagesRes.data || []).forEach((s) => { stages[s.id] = { id: s.id, name: s.name, order: s.order_nr, pipeline_id: s.pipeline_id, pipeline: s.pipeline_name }; });
    const users = {};
    (usersRes.data || []).forEach((u) => { users[u.id] = u.name; });
    // Deal history (who did what, when). Capped to the 150 newest INTC deals.
    const flows = {};
    const list = deals.slice(0, 150);
    for (let i = 0; i < list.length; i += 6) {
      await Promise.all(list.slice(i, i + 6).map(async (d) => {
        try { const f = await pd.api('GET', `/api/v1/deals/${d.id}/flow?limit=100`); flows[d.id] = summarizeFlow(f.data || [], d, users); }
        catch (e) { flows[d.id] = { error: e.message.slice(0, 120) }; }
      }));
    }
    return { connected: true, deals, stages, users, flows };
  });
}

// Turn a deal's history into touches made by a person (not by our landing page's API write).
function summarizeFlow(items, deal, users) {
  const created = new Date(String(deal.add_time).replace(' ', 'T') + 'Z').getTime();
  const touches = [];
  for (const it of items) {
    const d = it.data || {};
    const ts = new Date(String(it.timestamp || d.log_time || d.add_time || '').replace(' ', 'T') + (String(it.timestamp || '').endsWith('Z') ? '' : 'Z')).getTime();
    if (!isFinite(ts)) continue;
    const who = users[d.user_id] || users[d.owner_id] || d.user_name || '';
    if (it.object === 'dealChange') {
      if (d.change_source === 'api' || ts - created < 90000) continue;
      if (d.field_key === 'stage_id') touches.push({ ts, who, kind: 'stage', text: `Stage: ${d.additional_data?.old_value_formatted || d.old_value} → ${d.additional_data?.new_value_formatted || d.new_value}` });
      else if (['status', 'user_id', 'value', 'title'].includes(d.field_key)) touches.push({ ts, who, kind: 'edit', text: `${d.field_key} changed` });
    } else if (it.object === 'activity') {
      if (ts - created < 90000) continue;
      touches.push({ ts, who, kind: d.type === 'call' ? 'call' : 'activity', text: `${d.done ? 'Done' : 'Planned'} ${d.type || 'activity'}: ${d.subject || ''}` });
    } else if (it.object === 'note') {
      if (ts - created < 90000) continue;
      touches.push({ ts, who, kind: 'note', text: 'Note added' });
    } else if (it.object === 'mailMessage' || it.object === 'mail') {
      touches.push({ ts, who, kind: 'email', text: 'Email' });
    }
  }
  touches.sort((a, b) => a.ts - b.ts);
  const first = touches[0] || null;
  return {
    touches: touches.length,
    first_at: first ? first.ts : null, first_by: first ? first.who : null, first_kind: first ? first.kind : null,
    last_at: touches.length ? touches[touches.length - 1].ts : null,
    calls: touches.filter((t) => t.kind === 'call').length,
    timeline: touches.slice(-8).map((t) => ({ ...t, at: t.ts })),
  };
}

async function loadSpend() {
  try { const v = await pd.redis(['GET', 'admin:spend']); return v ? JSON.parse(v) : {}; } catch (e) { return {}; }
}

// One row per lead (and per CRM-only INTC deal), everything the views need.
function joinRows(leads, P) {
  const byDeal = {};
  P.deals.forEach((d) => { byDeal[d.id] = d; });
  const used = new Set();
  const rows = leads.map((l) => {
    const dealId = l.pd?.deal_id || null;
    const d = dealId ? byDeal[dealId] : null;
    if (d) used.add(d.id);
    const f = d ? P.flows[d.id] || {} : {};
    const created = new Date(l.received_at || l.submitted_at).getTime();
    const st = d ? P.stages[d.stage_id] : null;
    return {
      src: 'form', id: l.lead_id, created, name: `${l.first_name || ''} ${l.last_name || ''}`.trim(), email: l.email, phone: l.phone,
      tier: l.lead_tier, priority: !!l.priority, value: l.value, basis: l.est_cost_basis_min || 0, amount: l.amount_label,
      windows: (l.purchase_window_labels || []).join(', '), outside: l.also_bought_outside_period,
      consent: !!l.consent?.sms_calls, channel: channelOf(l), utm: { s: l.utm_source, m: l.utm_medium, c: l.utm_campaign, t: l.utm_term, ct: l.utm_content },
      click: ['gclid', 'gbraid', 'wbraid', 'fbclid'].filter((k) => l[k]).join(', '), test: isTest(l),
      pdOk: !!l.pd?.ok, pdError: l.pd?.error || null, dealId, deal: d,
      stage: st ? st.name : (d ? String(d.stage_id) : null), stageOrder: st ? (st.pipeline_id === 1 ? st.order : 100 + st.order) : 0,
      stageId: d ? d.stage_id : null, pipelineId: st ? st.pipeline_id : null, owner: d?.owner || '', dealStatus: d?.status || '',
      firstAt: f.first_at || null, firstBy: f.first_by || null, firstKind: f.first_kind || null, lastAt: f.last_at || null,
      touches: f.touches || 0, calls: f.calls || 0, timeline: f.timeline || [],
      acts: d ? `${d.done_activities}/${d.activities}` : '', emails: d?.emails || 0, notes: d?.notes || 0,
      stageSince: d?.stage_change_time || d?.add_time || null,
    };
  });
  // INTC deals in Pipedrive with no matching form record (e.g. created before the lead store existed).
  P.deals.filter((d) => !used.has(d.id)).forEach((d) => {
    const f = P.flows[d.id] || {};
    const st = P.stages[d.stage_id];
    const m = /Tier ([ABCD])/.exec(d.title || '');
    rows.push({
      src: 'crm', id: 'deal-' + d.id, created: new Date(String(d.add_time).replace(' ', 'T') + 'Z').getTime(), name: d.person?.name || ((d.title || '').split('|')[2] || d.title).trim(),
      email: d.person?.email, phone: d.person?.phone, tier: m ? m[1] : '', priority: /PRIORITY/.test(d.title), value: 0, basis: Number(d.value) || 0,
      amount: (d.title.split('|')[3] || '').trim(), windows: '', consent: null, channel: 'Unknown', utm: {}, click: '',
      test: /test|frogfish/i.test(d.title + (d.person?.email || '')), pdOk: true, pdError: null, dealId: d.id, deal: d,
      stage: st ? st.name : String(d.stage_id), stageOrder: st ? (st.pipeline_id === 1 ? st.order : 100 + st.order) : 0, stageId: d.stage_id,
      pipelineId: st ? st.pipeline_id : null, owner: d.owner, dealStatus: d.status, firstAt: f.first_at || null, firstBy: f.first_by || null,
      firstKind: f.first_kind || null, lastAt: f.last_at || null, touches: f.touches || 0, calls: f.calls || 0, timeline: f.timeline || [],
      acts: `${d.done_activities}/${d.activities}`, emails: d.emails, notes: d.notes, stageSince: d.stage_change_time || d.add_time,
    });
  });
  rows.sort((a, b) => b.created - a.created);
  return rows;
}
const reached = (r, ms) => r.stageId != null && (ms.ids.includes(r.stageId) || r.pipelineId === 2);

/* ---------------- layout ---------------- */
function page(title, active, body, opts = {}) {
  const qs = (extra) => { const p = []; if (opts.demo) p.push('demo=1'); if (extra) p.push(extra); return p.length ? '?' + p.join('&') : ''; };
  const tab = (href, label, key) => `<a href="${href}${qs(opts.test ? 'test=1' : '')}" class="${active === key ? 'on' : ''}">${label}</a>`;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>${esc(title)} · SBS INTC Admin</title>
<script>try{if(localStorage.getItem('sbs_demo_blur')==='1')document.documentElement.classList.add('demo-blur')}catch(e){}</script>
<style>
*{box-sizing:border-box}body{margin:0;font:14px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:${INK};background:#f5f6f9}
header{background:${NAVY};color:#fff;padding:14px 24px;display:flex;align-items:center;gap:22px;flex-wrap:wrap;position:sticky;top:0;z-index:5}
header img{height:30px}header .sub{font-size:12px;color:#b9c4dc;letter-spacing:.06em;text-transform:uppercase}
nav{display:flex;gap:4px}nav a{color:#cfd8ea;text-decoration:none;padding:7px 12px;border-radius:8px;font-weight:600}nav a.on,nav a:hover{background:rgba(255,255,255,.12);color:#fff}
.tools{margin-left:auto;display:flex;gap:12px;align-items:center;font-size:13px}.tools a,.tools button{color:#cfd8ea;background:none;border:1px solid rgba(255,255,255,.25);border-radius:8px;padding:6px 10px;cursor:pointer;font:inherit;text-decoration:none}
main{padding:22px 24px 60px;max-width:1700px;margin:0 auto}
h1{font-size:22px;margin:0 0 4px;color:${NAVY}}h2{font-size:15px;margin:28px 0 10px;color:${NAVY};text-transform:uppercase;letter-spacing:.05em}
.muted{color:#5b6472}.small{font-size:12px}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;margin:16px 0 6px}
.kpi{background:#fff;border:1px solid #e3e7ef;border-radius:12px;padding:14px 16px}.kpi .l{font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:#6b7485;font-weight:700}
.kpi .v{font-size:26px;font-weight:800;color:${NAVY};margin-top:4px}.kpi .s{font-size:12px;color:#6b7485;margin-top:2px}
.card{background:#fff;border:1px solid #e3e7ef;border-radius:12px;overflow:auto}
table{border-collapse:collapse;width:100%}th{background:${NAVY};color:#b9c4dc;text-align:left;font-size:11px;text-transform:uppercase;letter-spacing:.04em;padding:9px 10px;white-space:nowrap;position:sticky;top:0}
td{padding:9px 10px;border-bottom:1px solid #eef1f7;white-space:nowrap;vertical-align:top}tr.test td{background:#f7f9ff}tr:hover td{background:#fafbfe}
.pill{display:inline-block;padding:2px 8px;border-radius:99px;font-size:11px;font-weight:800}
.tA{background:#e7f6ee;color:${GRN}}.tB{background:#e8f0ff;color:#204ce5}.tC{background:#fdf2e3;color:${AMB}}.tD{background:#eef1f7;color:${MUT}}
.ok{color:${GRN};font-weight:700}.bad{color:${RED};font-weight:700}.warn{color:${AMB};font-weight:700}
details summary{cursor:pointer;color:#204ce5;font-size:12px}details ul{margin:6px 0 0;padding-left:16px;font-size:12px;white-space:normal;min-width:280px}
.board{display:flex;align-items:flex-start;gap:12px;overflow-x:auto;padding-bottom:10px}.col{min-width:250px;max-width:270px;background:#eceff5;border-radius:12px;padding:10px;flex-shrink:0}
.col h3{font-size:12px;margin:2px 4px 10px;color:${NAVY};display:flex;justify-content:space-between;gap:8px;text-transform:uppercase;letter-spacing:.03em}
.deal{background:#fff;border-radius:10px;padding:10px 11px;margin-bottom:8px;border:1px solid #e3e7ef;font-size:13px}.deal .n{font-weight:700;color:${NAVY}}.deal .m{color:#5b6472;font-size:12px;margin-top:3px}
.deal.stale{border-left:4px solid ${RED}}.deal.watch{border-left:4px solid ${AMB}}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:16px}@media(max-width:1000px){.grid2{grid-template-columns:1fr}}
.bar{display:flex;align-items:center;gap:8px;margin:5px 0}.bar .b{height:22px;background:${NAVY};border-radius:4px;min-width:2px}.bar .lbl{width:170px;font-size:12px;color:#5b6472}
.note{background:#fff8e6;border:1px solid #f3dfae;border-radius:10px;padding:10px 14px;margin:12px 0;font-size:13px}
form.spend{display:flex;gap:10px;align-items:end;flex-wrap:wrap}form.spend label{font-size:12px;color:#5b6472;display:flex;flex-direction:column;gap:4px}
form.spend input{border:1px solid #cfd6e3;border-radius:8px;padding:7px 9px;width:140px;font:inherit}form.spend button{background:${NAVY};color:#fff;border:0;border-radius:8px;padding:8px 14px;font-weight:700;cursor:pointer}
html.demo-blur td,html.demo-blur .kpi .v,html.demo-blur .deal .n,html.demo-blur .deal .m{filter:blur(5px)}html.demo-blur td:hover,html.demo-blur .deal:hover .n,html.demo-blur .deal:hover .m{filter:none}
</style></head><body>
<header><img src="/assets/sbs-logo-white.png" alt="Schall, Brown &amp; Schwartz"><div class="sub">Intel (INTC) campaign · FrogFish admin</div>
<nav>${tab('/admin', 'Leads', 'leads')}${tab('/admin/pipeline', 'Pipeline', 'pipeline')}${tab('/admin/analytics', 'Analytics', 'analytics')}</nav>
<div class="tools"><a href="${qs(opts.test ? '' : 'test=1')}">${opts.test ? 'Hide test leads' : 'Show test leads'}</a><a href="/admin/export${qs(opts.test ? 'test=1' : '')}">Export CSV</a><button onclick="var r=document.documentElement;r.classList.toggle('demo-blur');try{localStorage.setItem('sbs_demo_blur',r.classList.contains('demo-blur')?'1':'0')}catch(e){}">Blur data</button><a href="/admin/logout">Sign out</a></div></header>
<main>${opts.demo ? '<div class="note"><b>Demo data.</b> Made-up investors and Pipedrive activity to show how this view works. <a href="?">Switch to live data</a></div>' : ''}${body}<p class="muted small" style="margin-top:30px">Pipedrive data refreshes every 90 seconds. Times are Pacific. ${esc(opts.stamp || '')}</p></main></body></html>`;
}
const tierPill = (t) => (t ? `<span class="pill t${esc(t)}" title="${esc(TIER_LABEL[t] || '')}">${esc(t)}</span>` : '<span class="muted">–</span>');
const kpi = (l, v, s) => `<div class="kpi"><div class="l">${esc(l)}</div><div class="v">${v}</div>${s ? `<div class="s">${s}</div>` : ''}</div>`;

/* ---------------- views ---------------- */
function viewLeads(rows, P, test) {
  const live = rows.filter((r) => test || !r.test);
  const form = live.filter((r) => r.src === 'form');
  const synced = form.filter((r) => r.pdOk).length;
  const acted = live.filter((r) => r.firstAt).length;
  const resp = median(live.filter((r) => r.firstAt).map((r) => r.firstAt - r.created));
  const waiting = live.filter((r) => !r.firstAt && r.dealStatus !== 'lost');
  const prio = live.filter((r) => r.priority);
  let h = `<h1>Leads</h1><div class="muted">Every intake submission, its score, and what happened to it in Schall's Pipedrive.</div>`;
  if (!P.connected) h += `<div class="note">Pipedrive is not connected, so stage and follow-up columns are empty.</div>`;
  h += `<div class="kpis">${kpi('Leads', live.length, `${form.length} from the form`)}${kpi('Priority (A/B, $500K+)', prio.length, pct(prio.length, live.length) + ' of leads')}${kpi('In Pipedrive', `${synced}/${form.length}`, form.length - synced ? `<span class="bad">${form.length - synced} failed to sync</span>` : 'all synced')}${kpi('Acted on by the firm', `${acted}/${live.length}`, `${waiting.length} still untouched`)}${kpi('Median time to first touch', dur(resp), 'form submit to first call, note, email or stage move')}</div>`;
  h += `<div class="card"><table><thead><tr><th>Received</th><th>Tier</th><th>Name</th><th>Phone</th><th>Email</th><th>Invested (class period)</th><th>Bought</th><th>OK to call/text</th><th>Pipedrive</th><th>Stage</th><th>Owner</th><th>First touch</th><th>Response</th><th>Touches</th><th>Activities</th><th>Channel</th><th>Campaign</th><th>Ad / term</th><th>Click ID</th></tr></thead><tbody>`;
  if (!live.length) h += `<tr><td colspan="19" class="muted">No leads yet.</td></tr>`;
  for (const r of live) {
    const pdCell = r.src === 'crm' ? `<span class="warn" title="In Pipedrive, but no form record here (submitted before the lead store went live)">CRM only</span>` : r.pdOk ? (r.deal ? `<a class="ok" href="${esc(P.domain || '')}/deal/${r.dealId}" target="_blank">✓ #${r.dealId}</a>` : `<span class="warn" title="Created, but not found in Pipedrive now (deleted?)">✓ sent, not found</span>`) : `<span class="bad" title="${esc(r.pdError)}">✗ not synced</span>`;
    const tl = r.timeline.length ? `<details><summary>${r.touches}</summary><ul>${r.timeline.map((t) => `<li>${esc(fmtDT(t.at))} · ${esc(t.who || '?')} · ${esc(t.text)}</li>`).join('')}</ul></details>` : '0';
    const respMs = r.firstAt ? r.firstAt - r.created : Date.now() - r.created;
    const respCls = r.firstAt ? (respMs > 864e5 ? 'warn' : 'ok') : (r.priority && respMs > 4 * 36e5 ? 'bad' : 'warn');
    h += `<tr class="${r.test ? 'test' : ''}"><td>${esc(fmtDT(r.created))}${r.test ? ' <span class="small warn">TEST</span>' : ''}</td><td>${tierPill(r.tier)}${r.priority ? ' <span title="Shown the booking link">★</span>' : ''}</td>
<td><b>${esc(r.name)}</b></td><td>${esc(r.phone || '')}</td><td>${esc(r.email || '')}</td><td>${esc(r.amount || '')}</td><td>${esc(r.windows)}${r.outside ? ' <span class="small muted">(+ outside)</span>' : ''}</td>
<td>${r.consent == null ? '–' : r.consent ? '<span class="ok">Yes</span>' : '<span class="muted">No</span>'}</td><td>${pdCell}</td><td>${esc(r.stage || '–')}${r.dealStatus && r.dealStatus !== 'open' ? ` <span class="small muted">(${esc(r.dealStatus)})</span>` : ''}</td><td>${esc(r.owner || '–')}</td>
<td>${r.firstAt ? `${esc(fmtDT(r.firstAt))}<div class="small muted">${esc(r.firstBy || '')} · ${esc(r.firstKind || '')}</div>` : '<span class="muted">Not yet</span>'}</td><td class="${respCls}">${r.firstAt ? dur(respMs) : 'waiting ' + dur(respMs)}</td>
<td>${tl}</td><td>${esc(r.acts || '–')}</td><td>${esc(r.channel)}</td><td>${esc(r.utm.c || '–')}</td><td>${esc(r.utm.ct || r.utm.t || '–')}</td><td class="small">${esc(r.click || '–')}</td></tr>`;
  }
  return h + '</tbody></table></div>';
}

function viewPipeline(rows, P, test) {
  const live = rows.filter((r) => (test || !r.test) && r.dealId && r.dealStatus !== 'deleted');
  const stageList = Object.values(P.stages).filter((s) => s.pipeline_id === 1 || live.some((r) => r.stageId === s.id))
    .sort((a, b) => (a.pipeline_id - b.pipeline_id) || (a.order - b.order));
  const now = Date.now();
  const days = (v) => (v ? Math.floor((now - new Date(String(v).replace(' ', 'T') + 'Z').getTime()) / 864e5) : null);
  const newForm = live.filter((r) => r.stageId === 7);
  const untouchedPrio = live.filter((r) => r.priority && !r.firstAt);
  let h = `<h1>Pipeline</h1><div class="muted">INTC cases in Pipedrive, by stage. Red = untouched priority lead or 7+ days in stage; amber = 3+ days.</div>`;
  h += `<div class="kpis">${kpi('Open INTC cases', live.filter((r) => r.dealStatus === 'open').length)}${kpi('Waiting in New Form', newForm.length, newForm.length ? 'oldest ' + dur(now - Math.min(...newForm.map((r) => r.created))) : '')}${kpi('Priority leads not touched', untouchedPrio.length, untouchedPrio.length ? '<span class="bad">need a call</span>' : 'none')}`;
  MILESTONES.forEach((m) => { h += kpi(m.label, live.filter((r) => reached(r, m)).length, pct(live.filter((r) => reached(r, m)).length, live.length) + ' of cases'); });
  h += `</div><div class="board">`;
  for (const s of stageList) {
    const items = live.filter((r) => r.stageId === s.id).sort((a, b) => (b.priority - a.priority) || (a.created - b.created));
    h += `<div class="col"><h3><span>${esc(s.name)}${s.pipeline_id !== 1 ? ` <span class="muted">(${esc(s.pipeline || '')})</span>` : ''}</span><span>${items.length}</span></h3>`;
    for (const r of items) {
      const ds = days(r.stageSince);
      const cls = (r.priority && !r.firstAt) || (ds != null && ds >= 7) ? 'stale' : ds != null && ds >= 3 ? 'watch' : '';
      h += `<div class="deal ${cls}"><div class="n">${tierPill(r.tier)} ${esc(r.name)}</div><div class="m">${esc(r.amount || '')} · ${esc(r.channel)}</div>
<div class="m">${ds != null ? ds + 'd in stage' : ''} · ${r.firstAt ? 'last touch ' + esc(fmtDT(r.lastAt)) : '<span class="bad">no touch yet</span>'}</div><div class="m">${esc(r.owner || '')}${r.calls ? ` · ${r.calls} call${r.calls > 1 ? 's' : ''}` : ''}</div></div>`;
    }
    h += `</div>`;
  }
  return h + '</div>';
}

function viewAnalytics(rows, P, spend, test) {
  const live = rows.filter((r) => test || !r.test);
  const totalSpend = (Number(spend.google) || 0) + (Number(spend.meta) || 0);
  const prio = live.filter((r) => r.priority);
  const acted = live.filter((r) => r.firstAt);
  let h = `<h1>Analytics</h1><div class="muted">Lead flow, quality and how far leads get in Schall's pipeline, by channel.</div>`;
  h += `<div class="kpis">${kpi('Leads', live.length)}${kpi('Priority leads', prio.length, pct(prio.length, live.length))}${kpi('Est. class-period cost basis', (() => { const v = live.reduce((a, r) => a + (r.basis || 0), 0); return v >= 1e6 ? '$' + (Math.round(v / 1e5) / 10) + 'M' : money(v); })(), 'sum of the low end of each lead\'s range')}${kpi('Spend to date', money(totalSpend), spend.updated_at ? 'updated ' + esc(fmtDT(spend.updated_at)) : 'enter below')}${kpi('Cost per lead', live.length && totalSpend ? money(totalSpend / live.length) : '–')}${kpi('Cost per priority lead', prio.length && totalSpend ? money(totalSpend / prio.length) : '–')}${kpi('Contacted', pct(acted.length, live.length), `${acted.length} of ${live.length}`)}${kpi('Retainer signed', live.filter((r) => reached(r, MILESTONES[1])).length)}</div>`;

  // By channel
  const chans = [...new Set(live.map((r) => r.channel))].sort();
  h += `<h2>By channel</h2><div class="card"><table><thead><tr><th>Channel</th><th>Leads</th><th>Priority</th><th>Priority %</th><th>Spend</th><th>CPL</th><th>Cost / priority</th><th>Contacted</th><th>Median response</th>${MILESTONES.map((m) => `<th>${esc(m.label)}</th>`).join('')}</tr></thead><tbody>`;
  for (const c of chans) {
    const g = live.filter((r) => r.channel === c), gp = g.filter((r) => r.priority), sp = Number(spend[c.toLowerCase()]) || 0;
    h += `<tr><td><b>${esc(c)}</b></td><td>${g.length}</td><td>${gp.length}</td><td>${pct(gp.length, g.length)}</td><td>${sp ? money(sp) : '–'}</td><td>${sp && g.length ? money(sp / g.length) : '–'}</td><td>${sp && gp.length ? money(sp / gp.length) : '–'}</td><td>${pct(g.filter((r) => r.firstAt).length, g.length)}</td><td>${dur(median(g.filter((r) => r.firstAt).map((r) => r.firstAt - r.created)))}</td>${MILESTONES.map((m) => `<td>${g.filter((r) => reached(r, m)).length}</td>`).join('')}</tr>`;
  }
  if (!chans.length) h += `<tr><td colspan="13" class="muted">No leads yet.</td></tr>`;
  h += `</tbody></table></div>`;

  // Funnel + tier mix
  const steps = [['Leads', live.length], ['In Pipedrive', live.filter((r) => r.dealId).length], ['Contacted', acted.length], ...MILESTONES.map((m) => [m.label, live.filter((r) => reached(r, m)).length])];
  const maxS = Math.max(1, ...steps.map((s) => s[1]));
  const tiers = ['A', 'B', 'C', 'D'].map((t) => [t, live.filter((r) => r.tier === t).length]);
  const maxT = Math.max(1, ...tiers.map((t) => t[1]));
  h += `<div class="grid2"><div><h2>Funnel</h2><div class="card" style="padding:14px 16px">${steps.map(([l, n]) => `<div class="bar"><div class="lbl">${esc(l)}</div><div class="b" style="width:${(n / maxS) * 70}%"></div><b>${n}</b> <span class="muted small">${pct(n, live.length)}</span></div>`).join('')}</div></div>
<div><h2>Lead quality (tier = class-period investment)</h2><div class="card" style="padding:14px 16px">${tiers.map(([t, n]) => `<div class="bar"><div class="lbl">${tierPill(t)} ${esc(TIER_LABEL[t])}</div><div class="b" style="width:${(n / maxT) * 70}%;background:${t === 'A' ? GRN : t === 'B' ? '#204ce5' : t === 'C' ? AMB : MUT}"></div><b>${n}</b></div>`).join('')}</div></div></div>`;

  // Daily
  const byDay = {};
  live.forEach((r) => { const d = fmtDay(r.created); byDay[d] = byDay[d] || { all: 0, prio: 0 }; byDay[d].all++; if (r.priority) byDay[d].prio++; });
  const dayKeys = Object.keys(byDay).sort().slice(-45);
  const maxD = Math.max(1, ...dayKeys.map((d) => byDay[d].all));
  h += `<h2>Leads per day</h2><div class="card" style="padding:16px"><div style="display:flex;align-items:flex-end;gap:6px;height:160px">${dayKeys.map((d) => `<div title="${d}: ${byDay[d].all} leads, ${byDay[d].prio} priority" style="flex:1;max-width:40px;display:flex;flex-direction:column;justify-content:flex-end;height:100%"><div style="background:${GRN};height:${(byDay[d].prio / maxD) * 100}%"></div><div style="background:${NAVY};height:${((byDay[d].all - byDay[d].prio) / maxD) * 100}%;border-radius:4px 4px 0 0"></div></div>`).join('') || '<span class="muted">No leads yet.</span>'}</div><div class="small muted" style="margin-top:6px">${dayKeys[0] || ''} to ${dayKeys[dayKeys.length - 1] || ''} · green = priority</div></div>`;

  // By ad / campaign
  const adKey = (r) => `${r.channel} · ${r.utm.c || '(no campaign)'} · ${r.utm.ct || r.utm.t || '(no ad tag)'}`;
  const ads = {};
  live.forEach((r) => { const k = adKey(r); ads[k] = ads[k] || []; ads[k].push(r); });
  h += `<h2>By campaign and ad</h2><div class="card"><table><thead><tr><th>Channel · campaign · ad</th><th>Leads</th><th>Priority</th><th>Contacted</th><th>Retainer signed</th></tr></thead><tbody>${Object.entries(ads).sort((a, b) => b[1].length - a[1].length).map(([k, g]) => `<tr><td>${esc(k)}</td><td>${g.length}</td><td>${g.filter((r) => r.priority).length}</td><td>${g.filter((r) => r.firstAt).length}</td><td>${g.filter((r) => reached(r, MILESTONES[1])).length}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">No leads yet.</td></tr>'}</tbody></table></div>`;

  // Speed to lead by owner
  const owners = [...new Set(live.filter((r) => r.owner).map((r) => r.owner))];
  h += `<h2>Speed to lead (firm follow-up)</h2><div class="card"><table><thead><tr><th>Owner</th><th>Leads</th><th>Touched</th><th>Median first response</th><th>Within 1 hour</th><th>Within 24 hours</th><th>Calls logged</th></tr></thead><tbody>${owners.map((o) => { const g = live.filter((r) => r.owner === o), t = g.filter((r) => r.firstAt); return `<tr><td><b>${esc(o)}</b></td><td>${g.length}</td><td>${t.length}</td><td>${dur(median(t.map((r) => r.firstAt - r.created)))}</td><td>${t.filter((r) => r.firstAt - r.created <= 36e5).length}</td><td>${t.filter((r) => r.firstAt - r.created <= 864e5).length}</td><td>${g.reduce((a, r) => a + r.calls, 0)}</td></tr>`; }).join('') || '<tr><td colspan="7" class="muted">No Pipedrive owners yet.</td></tr>'}</tbody></table></div>`;

  h += `<h2>Spend to date</h2><div class="card" style="padding:16px"><form class="spend" method="post" action="/admin/analytics"><label>Google Ads ($)<input name="google" inputmode="decimal" value="${esc(spend.google || '')}"></label><label>Meta ($)<input name="meta" inputmode="decimal" value="${esc(spend.meta || '')}"></label><button type="submit">Save spend</button><span class="small muted">Total spend since launch. Used for cost per lead above.</span></form></div>`;
  return h;
}

function csv(rows) {
  const cols = ['received_pt', 'tier', 'priority', 'name', 'email', 'phone', 'invested', 'bought', 'consent', 'pipedrive_deal', 'stage', 'owner', 'first_touch_pt', 'first_touch_by', 'response_minutes', 'touches', 'channel', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'click_id', 'test'];
  const q = (v) => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`;
  return [cols.join(',')].concat(rows.map((r) => [fmtDT(r.created), r.tier, r.priority ? 'yes' : '', r.name, r.email, r.phone, r.amount, r.windows, r.consent ? 'yes' : 'no', r.dealId || (r.pdOk ? '' : 'NOT SYNCED'), r.stage, r.owner, r.firstAt ? fmtDT(r.firstAt) : '', r.firstBy, r.firstAt ? Math.round((r.firstAt - r.created) / 60000) : '', r.touches, r.channel, r.utm.s, r.utm.m, r.utm.c, r.utm.ct, r.utm.t, r.click, r.test ? 'yes' : ''].map(q).join(','))).join('\n');
}


/* ---------------- demo data (?demo=1) ---------------- */
function mockData() {
  let seed = 42; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const FN = ['Michael', 'Linda', 'Robert', 'Susan', 'David', 'Karen', 'James', 'Patricia', 'Richard', 'Nancy', 'Thomas', 'Barbara', 'Steven', 'Elaine', 'Mark', 'Diane', 'Paul', 'Carol', 'Gary', 'Janet', 'Howard', 'Ruth', 'Kenneth', 'Gail', 'Alan', 'Joan', 'Martin', 'Ellen'];
  const LN = ['Whitaker', 'Okafor', 'Lindqvist', 'Brennan', 'Castellano', 'Hargrove', 'Nakamura', 'Feldman', 'Abernathy', 'Rosales', 'Pemberton', 'Kowalski', 'Delacroix', 'Sorensen', 'Iyer', 'Gallagher', 'Moreau', 'Thibodeaux', 'Vasquez', 'Holloway'];
  const AMT = [['under_100k', 'Under $100K', 0, 'D'], ['100k_250k', '$100K to $250K', 100000, 'C'], ['250k_500k', '$250K to $500K', 250000, 'C'], ['500k_1m', '$500K to $1M', 500000, 'B'], ['1m_5m', '$1M to $5M', 1000000, 'A'], ['over_5m', 'Over $5M', 5000000, 'A']];
  const AMTW = [0.30, 0.24, 0.17, 0.14, 0.12, 0.03];
  const WIN = ['Jul 23 to 31', 'August', 'September', 'Oct 1 to 29'];
  const ADS = { google: ['1 · Intel lawsuit (core)', '2 · Lead plaintiff / deadline', '3 · Securities fraud / losses', '4 · Lawyer / attorney'], meta: ['video_a', 'video_b', 'video_c', 'static_500k', 'static_crash', 'static_paper', 'static_deadline'] };
  const stages = {};
  [[7, 'New Form', 1], [40, 'No Form Data', 2], [23, 'No Response: No Data', 3], [15, 'Call for LP', 4], [6, 'No Response: LP', 5], [45, 'Connect via Email Only', 6], [1, 'Connected, Awaiting Trades', 7], [62, 'Awaiting Trades, Signed Retainer', 8], [2, "Trades Rec'd, No Retainer", 9], [49, "Retn Signed & Trades Rec'd, Need Cert and Decl", 10], [50, 'Cert and Retn Signed, Need Decl', 11], [44, 'All Docs Signed', 12]]
    .forEach(([id, name, o]) => { stages[id] = { id, name, order: o, pipeline_id: 1, pipeline: 'Ongoing Cases' }; });
  const now = Date.now(), leads = [], deals = [], flows = {};
  const OWNERS = ['Adam Rosen', 'Adam Rosen', 'Adam Rosen', 'Intake Team'];
  for (let i = 0; i < 64; i++) {
    const ago = Math.pow(rnd(), 0.8) * 21 * 864e5 + rnd() * 36e5;
    const created = now - ago;
    let r = rnd(), k = 0; while (k < AMTW.length - 1 && r > AMTW[k]) { r -= AMTW[k]; k++; }
    const [bucket, label, basis, tier] = AMT[k];
    const ch = rnd() < 0.58 ? 'google' : 'meta';
    const fn = pick(FN), ln = pick(LN), id = 'demo_' + i;
    const prio = basis >= 500000;
    const syncFail = rnd() < 0.03;
    const dealId = syncFail ? null : 90000 + i;
    leads.push({ lead_id: id, first_name: fn, last_name: ln, email: `${fn}.${ln}`.toLowerCase() + '@example.com', phone: `(555) ${String(200 + i).padStart(3, '0')}-${String(1000 + Math.floor(rnd() * 8999))}`,
      lead_tier: tier, priority: prio, value: { A: 1000, B: 400, C: 100, D: 10 }[tier], est_cost_basis_min: basis, amount_label: label, amount_bucket: bucket,
      purchase_window_labels: [pick(WIN)].concat(rnd() < 0.3 ? [pick(WIN)] : []).filter((v, j, a) => a.indexOf(v) === j), also_bought_outside_period: rnd() < 0.2,
      consent: { sms_calls: rnd() < 0.86 }, utm_source: ch, utm_medium: ch === 'google' ? 'cpc' : 'paid_social', utm_campaign: ch === 'google' ? 'intc_class_action' : 'intc_lead_plaintiff',
      utm_content: pick(ADS[ch]), gclid: ch === 'google' ? 'demo' : undefined, fbclid: ch === 'meta' ? 'demo' : undefined,
      received_at: new Date(created).toISOString(), pd: { ok: !syncFail, deal_id: dealId, error: syncFail ? 'pipedrive POST /api/v2/deals 429: rate limited' : null } });
    if (!dealId) continue;
    // How far it got, weighted by tier and age.
    const days = ago / 864e5;
    const q = (prio ? 0.35 : tier === 'C' ? 0.15 : 0) + Math.min(days / 14, 1) * 0.5 + rnd() * 0.4;
    const path = q < 0.35 ? [7] : q < 0.5 ? [7, pick([40, 23, 15])] : q < 0.65 ? [7, 15, pick([6, 45, 1])] : q < 0.8 ? [7, 15, 1, pick([62, 2])] : q < 0.92 ? [7, 15, 1, 62, 49] : [7, 15, 1, 62, 49, 50, 44];
    const touched = !(path.length === 1 && rnd() < (prio ? 0.3 : 0.6));
    const owner = pick(OWNERS);
    const respMs = prio ? (0.2 + rnd() * 3) * 36e5 : (1 + rnd() * 30) * 36e5;
    const touches = [];
    let t = created + respMs;
    if (touched) {
      touches.push({ ts: Math.min(t, now - 6e5), who: owner, kind: 'call', text: 'Done call: Intro call re INTC losses' });
      for (let s = 1; s < path.length; s++) {
        t += (0.3 + rnd() * 2.5) * 864e5; if (t > now) break;
        touches.push({ ts: t, who: owner, kind: 'stage', text: `Stage: ${stages[path[s - 1]].name} → ${stages[path[s]].name}` });
        if (rnd() < 0.5) touches.push({ ts: t + 36e5, who: owner, kind: rnd() < 0.5 ? 'note' : 'email', text: rnd() < 0.5 ? 'Note added' : 'Email' });
      }
    }
    const reachedStage = touched ? (touches.filter((x) => x.kind === 'stage').length ? path[touches.filter((x) => x.kind === 'stage').length] : 7) : 7;
    const stageAt = touches.filter((x) => x.kind === 'stage').slice(-1)[0]?.ts || created;
    const fmt = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
    deals.push({ id: dealId, title: `INTC | Tier ${tier}${prio ? ' PRIORITY' : ''} | ${fn} ${ln} | ${label}`, stage_id: reachedStage, pipeline_id: 1, status: 'open', owner,
      add_time: fmt(created), update_time: fmt(touches.slice(-1)[0]?.ts || created), stage_change_time: fmt(stageAt), activities: touches.filter((x) => x.kind === 'call').length + (touched ? 1 : 0),
      done_activities: touches.filter((x) => x.kind === 'call').length, emails: touches.filter((x) => x.kind === 'email').length, notes: 1 + touches.filter((x) => x.kind === 'note').length, value: basis });
    const ts = touches.filter((x) => x.ts <= now).sort((a, b) => a.ts - b.ts);
    flows[dealId] = { touches: ts.length, first_at: ts[0]?.ts || null, first_by: ts[0]?.who || null, first_kind: ts[0]?.kind || null, last_at: ts.slice(-1)[0]?.ts || null,
      calls: ts.filter((x) => x.kind === 'call').length, timeline: ts.slice(-8).map((x) => ({ ...x, at: x.ts })) };
  }
  return { leads: leads.sort((a, b) => new Date(b.received_at) - new Date(a.received_at)), P: { connected: true, deals, stages, users: {}, flows, domain: '' }, spend: { google: 2140, meta: 1385, updated_at: new Date(now - 3 * 36e5).toISOString() } };
}

/* ---------------- login ---------------- */
const VIEW_PATH = { leads: '/admin', pipeline: '/admin/pipeline', analytics: '/admin/analytics', export: '/admin/export' };
function requestedPath(req, view) {
  const q = new URLSearchParams();
  ['demo', 'test'].forEach((k) => { if (req.query && req.query[k]) q.set(k, String(req.query[k])); });
  const s = q.toString();
  return (VIEW_PATH[view] || '/admin') + (s ? '?' + s : '');
}

function loginPage({ error, next, notConfigured, user }) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>Sign in · SBS INTC Admin</title>
<style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:flex;flex-direction:column;font:14px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:${INK};background:#f5f6f9}
header{background:${NAVY};color:#fff;padding:14px 24px;display:flex;align-items:center;gap:22px}header img{height:30px}header .sub{font-size:12px;color:#b9c4dc;letter-spacing:.06em;text-transform:uppercase}
main{flex:1;display:flex;align-items:center;justify-content:center;padding:40px 16px}
.box{background:#fff;border:1px solid #e3e7ef;border-radius:12px;padding:28px 28px 24px;width:100%;max-width:380px}
h1{font-size:20px;margin:0 0 4px;color:${NAVY}}.muted{color:#5b6472;font-size:13px;margin:0 0 18px}
label{display:block;font-size:12px;font-weight:700;color:#5b6472;text-transform:uppercase;letter-spacing:.04em;margin:14px 0 6px}
input{width:100%;border:1px solid #cfd6e3;border-radius:8px;padding:10px 11px;font:inherit}input:focus{outline:2px solid ${NAVY};outline-offset:-1px;border-color:${NAVY}}
button{margin-top:20px;width:100%;background:${NAVY};color:#fff;border:0;border-radius:8px;padding:11px 14px;font:inherit;font-weight:700;cursor:pointer}button:hover{background:#1d3566}
.err{background:#fdecec;border:1px solid #f1c2c2;color:${RED};border-radius:8px;padding:9px 12px;font-size:13px;font-weight:600;margin-bottom:6px}
</style></head><body>
<header><img src="/assets/sbs-logo-white.png" alt="Schall, Brown &amp; Schwartz"><div class="sub">Intel (INTC) campaign · FrogFish admin</div></header>
<main><div class="box"><h1>Sign in</h1><p class="muted">Internal dashboard. Authorized users only.</p>
${error ? `<div class="err" role="alert">${esc(error)}</div>` : ''}
${notConfigured ? '' : `<form method="post" action="/admin/login" autocomplete="on">
<input type="hidden" name="next" value="${esc(next)}">
<label for="u">Username</label><input id="u" name="username" autocomplete="username" required autofocus value="${esc(user || '')}">
<label for="p">Password</label><input id="p" name="password" type="password" autocomplete="current-password" required>
<button type="submit">Sign in</button></form>`}
</div></main></body></html>`;
}

async function loginRoute(req, res) {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  const c = auth.config();
  if (!c) return res.status(503).send(loginPage({ notConfigured: true, error: 'Admin login is not configured.' }));
  if (req.method !== 'POST') {
    if (auth.sessionValid(req)) { res.setHeader('Location', auth.safeNext(req.query && req.query.next)); return res.status(302).end(); }
    return res.status(200).send(loginPage({ next: auth.safeNext(req.query && req.query.next) }));
  }
  let body = req.body || {};
  if (typeof body === 'string') body = Object.fromEntries(new URLSearchParams(body));
  const next = auth.safeNext(body.next);
  const rl = await auth.rateLimited(req);
  if (rl.blocked) {
    return res.status(rl.error ? 503 : 429).send(loginPage({ next, user: body.username, error: rl.error ? 'Sign-in is temporarily unavailable. Try again shortly.' : 'Too many failed attempts. Try again in 15 minutes.' }));
  }
  if (!auth.checkCredentials(c, String(body.username || ''), String(body.password || ''))) {
    await auth.recordFail(req);
    return res.status(401).send(loginPage({ next, user: body.username, error: 'Incorrect username or password.' }));
  }
  await auth.clearFails(req);
  res.setHeader('Set-Cookie', auth.sessionCookie(auth.makeSession(c)));
  res.setHeader('Location', next);
  return res.status(303).end();
}

/* ---------------- handler ---------------- */
module.exports = async (req, res) => {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Cache-Control', 'no-store');
  if (req.query && req.query.view === 'claim') {
    const existing = await pd.redis(['GET', 'admin:key']).catch(() => null);
    if (existing) return res.status(403).send('Already claimed.');
    const key = crypto.randomBytes(24).toString('base64url');
    await pd.redis(['SET', 'admin:key', key, 'NX']);
    const now = await pd.redis(['GET', 'admin:key']);
    if (now !== key) return res.status(403).send('Already claimed.');
    return res.status(200).send(key);
  }
  const view = (req.query && req.query.view) || 'leads';

  if (view === 'logout') {
    res.setHeader('Set-Cookie', auth.clearCookies());
    res.setHeader('Location', '/admin/login'); return res.status(303).end();
  }
  if (view === 'login') return loginRoute(req, res);

  // Every other admin view needs a valid session (or, for now, the legacy ?k= key).
  const ok = auth.sessionValid(req) || (await keyAuthed(req, res).catch(() => false));
  if (!ok) {
    if (view === 'export' || req.method !== 'GET') return res.status(401).send('Authentication required.');
    res.setHeader('Location', '/admin/login?next=' + encodeURIComponent(requestedPath(req, view)));
    return res.status(302).end();
  }

  const test = req.query && req.query.test === '1';
  const demo = req.query && req.query.demo === '1';
  try {
    if (req.method === 'POST' && view === 'analytics' && !demo) {
      let body = req.body || {};
      if (typeof body === 'string') body = Object.fromEntries(new URLSearchParams(body));
      const num = (v) => { const n = Number(String(v || '').replace(/[$,\s]/g, '')); return isFinite(n) && n >= 0 ? n : 0; };
      await pd.redis(['SET', 'admin:spend', JSON.stringify({ google: num(body.google), meta: num(body.meta), updated_at: new Date().toISOString() })]);
      res.setHeader('Location', '/admin/analytics'); return res.status(303).end();
    }
    let leads, P, spend;
    if (demo) ({ leads, P, spend } = mockData());
    else {
      let tokens;
      [leads, P, spend, tokens] = await Promise.all([loadLeads(), loadPipedrive(), loadSpend(), pd.loadTokens().catch(() => null)]);
      P.domain = tokens?.api_domain || '';
    }
    const rows = joinRows(leads, P);
    if (view === 'export') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="sbs-intc-leads-${fmtDay(Date.now())}.csv"`);
      return res.status(200).send(csv(rows.filter((r) => test || !r.test)));
    }
    const stamp = `Loaded ${fmtDT(Date.now())}.`;
    const html = view === 'pipeline' ? page('Pipeline', 'pipeline', viewPipeline(rows, P, test), { test, demo, stamp })
      : view === 'analytics' ? page('Analytics', 'analytics', viewAnalytics(rows, P, spend, test), { test, demo, stamp })
      : page('Leads', 'leads', viewLeads(rows, P, test), { test, demo, stamp });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(200).send(html);
  } catch (e) {
    console.error('[admin]', e);
    return res.status(500).send('Admin error: ' + esc(e.message));
  }
};
