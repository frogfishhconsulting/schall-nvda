// FrogFish internal admin for the Schall, Brown & Schwartz INTC campaign.
// Routes (via vercel.json rewrites): /admin, /admin/pipeline, /admin/analytics, /admin/export
// Auth: /admin/login with ADMIN_USER + ADMIN_PASSWORD, signed session cookie (lib/adminAuth.js).
// Data: our own lead store (Redis, written by /api/lead) joined live with Pipedrive (deals, stages, deal history).

const crypto = require('crypto');
const slackUrl = require('../lib/slackurl');
const pd = require('../lib/pipedrive');
const auth = require('../lib/adminAuth');
const adspend = require('../lib/adspend');
const callrail = require('../lib/callrail');
const internal = require('../lib/internal');
const calendly = require('../lib/calendly');

const TZ = 'America/Los_Angeles';
const NAVY = '#15274e', RED = '#9d2121', GRN = '#0a7d4f', AMB = '#b25e00', MUT = '#8a93a3', INK = '#1f2937';
const TIER_LABEL = { A: '$1M+', B: '$500K to $1M', C: '$250K to $500K', D: 'Under $250K' };

// Pipedrive stages, in the order a case moves (ids from the firm's "Ongoing Cases" pipeline).
// Milestones drive the funnel; unknown stages still show, by Pipedrive order.
const MILESTONES = [
  { key: 'engaged', label: 'Connected', ids: [1, 62, 2, 49, 50, 44] },
  { key: 'retainer', label: 'Retainer signed', ids: [62, 49, 50, 44] },
  { key: 'trades', label: 'Trades received', ids: [2, 49, 50, 44] },
  { key: 'alldocs', label: 'All docs signed', ids: [44] },
];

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
  if (s === 'referral') return 'Referral';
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

// knownIds: deal ids our lead store created. Those count as INTC deals even if renamed in Pipedrive.
async function loadPipedrive(knownIds = new Set()) {
  const tokens = await pd.loadTokens().catch(() => null);
  if (!tokens) return { connected: false, deals: [], stages: {}, users: {}, flows: {} };
  return cached('admin:pd:v2:' + knownIds.size, 90, async () => {
    const [dealsRes, stagesRes, usersRes] = await Promise.all([
      pd.api('GET', '/api/v1/deals?status=all_not_deleted&limit=500&sort=add_time%20DESC'),
      pd.api('GET', '/api/v1/stages'),
      pd.api('GET', '/api/v1/users').catch(() => ({ data: [] })),
    ]);
    const deals = (dealsRes.data || []).filter((d) => /^INTC \|/.test(d.title || '') || knownIds.has(d.id)).map((d) => ({
      id: d.id, title: d.title, stage_id: d.stage_id, pipeline_id: d.pipeline_id, status: d.status,
      owner: d.owner_name || d.user_id?.name || '', add_time: d.add_time, update_time: d.update_time,
      stage_change_time: d.stage_change_time, lost_time: d.lost_time || null, won_time: d.won_time || null, activities: d.activities_count || 0, done_activities: d.done_activities_count || 0,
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
      // Skip only the deal's first 90 seconds (our own form writing it). Everything after counts,
      // including moves made by Pipedrive automations or integrations (marked as such).
      const isStatus = d.field_key === 'status' && d.new_value && d.new_value !== 'open';
      if (ts - created < 90000 && !isStatus) continue;
      const via = d.change_source && d.change_source !== 'app' ? ` (via ${d.change_source})` : '';
      if (d.field_key === 'stage_id') touches.push({ ts, who, kind: 'stage', text: `Stage: ${d.additional_data?.old_value_formatted || d.old_value} → ${d.additional_data?.new_value_formatted || d.new_value}${via}` });
      else if (isStatus) touches.push({ ts, who, kind: 'status', text: `Marked ${d.new_value}${via}` });
      else if (['user_id', 'value', 'title'].includes(d.field_key)) touches.push({ ts, who, kind: 'edit', text: `${d.field_key} changed${via}` });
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

// Which landing page a lead or visit came from. variant 'i' = /large-investors; a/b (or none, before the copy test) = main page.
const PAGES = [['main', 'Main page'], ['li', 'Large-investor page']];
const pageOf = (v) => (v === 'i' ? 'li' : 'main');
const INV_LABEL = { individual: 'Individual', family_office: 'Family office', fund: 'Fund or institution', advisor: 'Advisor' };

// One row per lead (and per CRM-only INTC deal), everything the views need.
function joinRows(leads, P) {
  const byDeal = {};
  P.deals.forEach((d) => { byDeal[d.id] = d; });
  const used = new Set();
  const rows = leads.map((l) => {
    const dealId = l.pd?.deal_id || null;
    const d = dealId ? byDeal[dealId] : null;
    if (d) used.add(d.id);
    const f = d ? stageFallback(P.flows[d.id] || {}, d) : {};
    const created = new Date(l.received_at || l.submitted_at).getTime();
    const st = d ? P.stages[d.stage_id] : null;
    return {
      src: 'form', id: l.lead_id, created, name: `${l.first_name || ''} ${l.last_name || ''}`.trim(), email: l.email, phone: l.phone,
      page: pageOf(l.variant), investorType: l.investor_type || '', org: l.organization || '',
      tier: l.lead_tier, priority: !!l.priority, value: l.value, basis: l.est_cost_basis_min || 0, amount: l.amount_label,
      windows: (l.purchase_window_labels || []).join(', '), outside: l.also_bought_outside_period,
      consent: !!l.consent?.sms_calls, channel: channelOf(l), utm: { s: l.utm_source, m: l.utm_medium, c: l.utm_campaign, t: l.utm_term, ct: l.utm_content },
      click: ['gclid', 'gbraid', 'wbraid', 'fbclid'].filter((k) => l[k]).join(', '), test: isTest(l), adKey: adspend.adKey(l), booking: l.booking || null, bookClick: l.book_click_at || null,
      pdOk: !!l.pd?.ok, pdSkipped: l.pd?.skipped || null, pdError: l.pd?.error || null, dealId, deal: d,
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
    const f = stageFallback(P.flows[d.id] || {}, d);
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
// If the deal history shows no touch but Pipedrive says the stage changed after creation, count that move.
function stageFallback(f, d) {
  const pt = (v) => (v ? new Date(String(v).replace(' ', 'T') + (String(v).endsWith('Z') ? '' : 'Z')).getTime() : NaN);
  const created = pt(d.add_time);
  const closed = pt(d.lost_time || d.won_time);
  let moved = pt(d.stage_change_time);
  // A deal marked lost/won counts as touched at that moment, however soon after creation.
  if (isFinite(closed) && (!isFinite(moved) || moved - created < 90000)) moved = closed;
  if (!isFinite(moved) || !isFinite(created) || (moved - created < 90000 && moved !== closed)) return f;
  if (f.first_at && f.last_at >= moved) return f;
  const o = { ...f, timeline: (f.timeline || []).slice() };
  if (!o.first_at || moved < o.first_at) { o.first_at = moved; o.first_by = d.owner || ''; o.first_kind = moved === closed ? (d.status || 'lost') : 'stage'; }
  o.last_at = Math.max(o.last_at || 0, moved);
  if (!o.touches) { o.touches = 1; o.timeline.push({ ts: moved, at: moved, who: d.owner || '', kind: moved === closed ? 'status' : 'stage', text: moved === closed ? `Marked ${d.status || 'lost'} (from deal record)` : 'Stage changed (from deal record)' }); }
  return o;
}
const reached = (r, ms) => r.stageId != null && (ms.ids.includes(r.stageId) || r.pipelineId === 2);

// For form leads whose Pipedrive deal no longer shows up (it's not an open "INTC |" deal any more),
// ask Pipedrive what happened: deleted, merged away, or renamed. Cached 5 minutes per deal.
async function explainMissing(rows, P) {
  const missing = rows.filter((r) => r.src === 'form' && r.dealId && !r.deal).slice(0, 15);
  await Promise.all(missing.map(async (r) => {
    r.pdMissing = await cached('admin:pdmiss:v1:' + r.dealId, 300, async () => {
      let info;
      try {
        const d = (await pd.api('GET', `/api/v1/deals/${r.dealId}`)).data || {};
        info = { found: true, title: d.title || '', status: d.status || '', deleted: d.status === 'deleted' || d.active === false || !!d.deleted, update_time: d.update_time || null, owner: d.owner_name || '' };
      } catch (e) {
        const m = / (\d{3}):/.exec(e.message || '');
        return { found: false, http: m ? m[1] : '', note: m && (m[1] === '404' || m[1] === '410') ? 'gone' : 'lookup failed' };
      }
      try {
        const flow = (await pd.api('GET', `/api/v1/deals/${r.dealId}/flow?limit=50`)).data || [];
        const ch = flow.filter((it) => it.object === 'dealChange' && ['title', 'status', 'active_flag', 'deleted', 'stage_id'].includes(it.data?.field_key)).pop();
        if (ch) { info.change = ch.data.field_key; info.by = P.users[ch.data.user_id] || ''; info.at = ch.timestamp || ch.data.log_time || null; info.to = ch.data.new_value; }
      } catch (e) {}
      return info;
    }).catch(() => ({ found: false, note: 'lookup failed' }));
  }));
}
function missingCell(r) {
  const m = r.pdMissing;
  const tail = (x) => `${x.by ? ' by ' + esc(x.by) : ''}${x.at ? ' · ' + esc(fmtDT(String(x.at).replace(' ', 'T') + (String(x.at).endsWith('Z') ? '' : 'Z'))) : ''}`;
  if (!m) return `<span class="warn" title="Created, but not found in Pipedrive now">✓ sent, not found</span>`;
  if (m.found && m.deleted) return `<span class="bad">Deleted in Pipedrive</span><div class="small muted">#${r.dealId}${tail(m)}</div>`;
  if (m.found && !/^INTC \|/.test(m.title)) return `<a class="warn" href="${esc(r.pdDomain || '')}/deal/${r.dealId}" target="_blank">Renamed in Pipedrive</a><div class="small muted">now “${esc(m.title.slice(0, 60))}”${tail(m)}</div>`;
  if (m.found) return `<a class="warn" href="${esc(r.pdDomain || '')}/deal/${r.dealId}" target="_blank">#${r.dealId} · ${esc(m.status)}</a><div class="small muted">not in the INTC list${tail(m)}</div>`;
  if (m.note === 'gone') return `<span class="bad">Gone from Pipedrive</span><div class="small muted">#${r.dealId} deleted or merged into another deal (HTTP ${esc(m.http)})</div>`;
  return `<span class="warn" title="${esc(m.note)}">✓ sent, not found</span><div class="small muted">couldn't check</div>`;
}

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
<nav>${tab('/admin', 'Leads', 'leads')}${tab('/admin/pipeline', 'Pipeline', 'pipeline')}${tab('/admin/analytics', 'Analytics', 'analytics')}${tab('/admin/calls', 'Calls', 'calls')}${tab('/admin/landing', 'Landing page', 'landing')}</nav>
<div class="tools"><a href="${qs(opts.test ? '' : 'test=1')}">${opts.test ? 'Hide test leads' : 'Show test leads'}</a><a href="/admin/export${qs(opts.test ? 'test=1' : '')}">Export CSV</a><button onclick="var r=document.documentElement;r.classList.toggle('demo-blur');try{localStorage.setItem('sbs_demo_blur',r.classList.contains('demo-blur')?'1':'0')}catch(e){}">Blur data</button><a href="/admin/logout">Sign out</a></div></header>
<main>${opts.demo ? '<div class="note"><b>Demo data.</b> Made-up investors and Pipedrive activity to show how this view works. <a href="?">Switch to live data</a></div>' : ''}${body}<p class="muted small" style="margin-top:30px">Pipedrive data refreshes every 90 seconds. Times are Pacific. ${esc(opts.stamp || '')}</p></main></body></html>`;
}
const tierPill = (t) => (t ? `<span class="pill t${esc(t)}" title="${esc(TIER_LABEL[t] || '')}">${esc(t)}</span>` : '<span class="muted">–</span>');
const kpi = (l, v, s) => `<div class="kpi"><div class="l">${esc(l)}</div><div class="v">${v}</div>${s ? `<div class="s">${s}</div>` : ''}</div>`;

/* ---------------- views ---------------- */
const isBooked = (r) => r.booking && r.booking.status !== 'canceled';
function bookingCell(r) {
  const b = r.booking;
  if (!b && r.bookClick) return `<span class="warn">Clicked, didn't book</span> <span class="small muted">${esc(fmtDT(r.bookClick))}</span>`;
  if (!b) return r.priority ? '<span class="muted">Not clicked</span>' : '<span class="muted">–</span>';
  if (b.status === 'canceled') return '<span class="bad">Canceled</span>';
  const when = b.start_time ? `for ${esc(fmtDT(b.start_time))}` : `booked ${esc(fmtDT(b.at))}`;
  return `<span class="ok">✓ Call</span> <span class="small muted">${when}${b.verified ? '' : ' · unverified'}</span>`;
}
function viewLeads(rows, P, test, adRows = []) {
  // Ad platform campaign names per ad key (from the spend sync). One ad tag can map to more than one campaign
  // when campaigns share a creative (e.g. the Meta No SAC test reuses the main campaign's ads); we show all of them.
  const campsBy = {};
  adRows.forEach((x) => { if (x.key && x.camp) (campsBy[x.key] = campsBy[x.key] || new Set()).add(x.camp); });
  const campCell = (r) => {
    const names = r.adKey && campsBy[r.adKey] ? [...campsBy[r.adKey]] : [];
    const short = (n) => n.replace(/^(Meta|Google)\s*·\s*/, '');
    if (!names.length) return esc(r.utm.c || '–');
    return `${names.map((n) => esc(short(n))).join('<br><span class="small warn">or</span> ')}${names.length > 1 ? '<div class="small warn" title="These campaigns share the same ad, so the link tag cannot say which one sent this lead. Meta Ads Manager shows its own per-campaign lead count.">ad shared by ' + names.length + ' campaigns</div>' : ''}<div class="small muted">${esc(r.utm.c || '')}</div>`;
  };
  const live = rows.filter((r) => test || !r.test);
  const form = live.filter((r) => r.src === 'form');
  const synced = form.filter((r) => r.pdOk).length;
  const pdForm = form.filter((r) => !r.pdSkipped); // under-$250K (D) leads are deliberately not sent
  const acted = live.filter((r) => r.firstAt).length;
  const resp = median(live.filter((r) => r.firstAt).map((r) => r.firstAt - r.created));
  const waiting = live.filter((r) => !r.firstAt && r.dealStatus !== 'lost');
  const prio = live.filter((r) => r.priority);
  let h = `<h1>Leads</h1><div class="muted">Every intake submission, its score, and what happened to it in Schall's Pipedrive.</div>`;
  if (!P.connected) h += `<div class="note">Pipedrive is not connected, so stage and follow-up columns are empty.</div>`;
  h += `<div class="kpis">${kpi('Leads', live.length, `${form.length} from the form`)}${kpi('Priority (A/B, $500K+)', prio.length, pct(prio.length, live.length) + ' of leads')}${kpi('In Pipedrive', `${synced}/${pdForm.length}`, (pdForm.length - synced ? `<span class="bad">${pdForm.length - synced} failed to sync</span>` : 'all sent leads synced') + (form.length - pdForm.length ? ` · ${form.length - pdForm.length} not sent (D, under $250K)` : ''))}${kpi('Acted on by the firm', `${acted}/${live.length}`, `${waiting.length} still untouched`)}${kpi('Median time to first touch', dur(resp), 'form submit to first call, note, email or stage move')}${kpi('Calls booked (Calendly)', live.filter(isBooked).length, prio.length ? `${live.filter((r) => r.bookClick || r.booking).length} of ${prio.length} priority leads clicked Book` : 'offered to $500K+ leads')}</div>`;
  h += `<div class="card"><table><thead><tr><th>Received</th><th>Tier</th><th>Name</th><th>Phone</th><th>Email</th><th>Invested or lost (class period)</th><th>Bought</th><th>OK to call/text</th><th>Booked call</th><th>Pipedrive</th><th>Stage</th><th>Owner</th><th>First touch</th><th>Response</th><th>Since last touch</th><th>Touches</th><th>Activities</th><th>Channel</th><th>Campaign</th><th>Ad / term</th><th>Click ID</th></tr></thead><tbody>`;
  if (!live.length) h += `<tr><td colspan="21" class="muted">No leads yet.</td></tr>`;
  for (const r of live) {
    const pdCell = r.src === 'crm' ? `<span class="warn" title="In Pipedrive, but no form record here (submitted before the lead store went live)">CRM only</span>` : r.pdOk ? (r.deal ? `<a class="ok" href="${esc(P.domain || '')}/deal/${r.dealId}" target="_blank">✓ #${r.dealId}</a>${/^INTC \|/.test(r.deal.title || '') ? '' : `<div class="small muted" title="${esc(r.deal.title)}">renamed in Pipedrive</div>`}` : missingCell(Object.assign(r, { pdDomain: P.domain }))) : r.pdSkipped ? `<span class="muted" title="Under-$250K leads are not sent to Pipedrive automatically">Not sent</span>${r.tier === 'D' ? '' : `<form method="post" action="/admin/pdpush" style="margin:4px 0 0"><input type="hidden" name="id" value="${esc(r.id)}"><button type="submit" style="font:inherit;font-size:12px;border:1px solid #cfd6e3;background:#fff;border-radius:6px;padding:3px 8px;cursor:pointer">Send to Pipedrive</button></form>`}` : `<span class="bad" title="${esc(r.pdError)}">✗ not synced</span>`;
    const tl = r.timeline.length ? `<details><summary>${r.touches}</summary><ul>${r.timeline.map((t) => `<li>${esc(fmtDT(t.at))} · ${esc(t.who || '?')} · ${esc(t.text)}</li>`).join('')}</ul></details>` : '0';
    const respMs = r.firstAt ? r.firstAt - r.created : Date.now() - r.created;
    const respCls = r.firstAt ? (respMs > 864e5 ? 'warn' : 'ok') : (r.priority && respMs > 4 * 36e5 ? 'bad' : 'warn');
    h += `<tr class="${r.test ? 'test' : ''}"><td>${esc(fmtDT(r.created))}${r.test ? ' <span class="small warn">TEST</span>' : ''}</td><td>${tierPill(r.tier)}${r.priority ? ' <span title="Shown the booking link">★</span>' : ''}</td>
<td><b>${esc(r.name)}</b>${r.page === 'li' ? `<div class="small muted">Large-investor page${r.investorType || r.org ? ' · ' + esc([INV_LABEL[r.investorType], r.org].filter(Boolean).join(', ')) : ''}</div>` : ''}</td><td>${esc(r.phone || '')}</td><td>${esc(r.email || '')}</td><td>${esc(r.amount || '')}</td><td>${esc(r.windows)}${r.outside ? ' <span class="small muted">(+ outside)</span>' : ''}</td>
<td>${r.consent == null ? '–' : r.consent ? '<span class="ok">Yes</span>' : '<span class="muted">No</span>'}</td><td>${bookingCell(r)}</td><td>${pdCell}</td><td>${esc(r.stage || '–')}${r.dealStatus && r.dealStatus !== 'open' ? ` <span class="small muted">(${esc(r.dealStatus)})</span>` : ''}</td><td>${esc(r.owner || '–')}</td>
<td>${r.firstAt ? `${esc(fmtDT(r.firstAt))}<div class="small muted">${esc(r.firstBy || '')} · ${esc(r.firstKind || '')}</div>` : '<span class="muted">Not yet</span>'}</td><td class="${respCls}">${r.firstAt ? dur(respMs) : 'waiting ' + dur(respMs)}</td><td class="${r.lastAt ? (r.priority && Date.now() - r.lastAt > 864e5 && r.dealStatus === 'open' ? 'bad' : '') : 'muted'}">${r.lastAt ? dur(Date.now() - r.lastAt) + ' ago' : 'never'}</td>
<td>${tl}</td><td>${esc(r.acts || '–')}</td><td>${esc(r.channel)}</td><td style="min-width:200px">${campCell(r)}</td><td>${esc(r.utm.ct || r.utm.t || '–')}</td><td class="small">${esc(r.click || '–')}</td></tr>`;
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
<div class="m">${ds != null ? ds + 'd in stage' : ''} · ${r.firstAt ? 'last touch ' + esc(fmtDT(r.lastAt)) : '<span class="bad">no touch yet</span>'}</div><div class="m">${esc(r.owner || '')}${r.calls ? ` · ${r.calls} call${r.calls > 1 ? 's' : ''}` : ''}${isBooked(r) ? ' · <span class="ok">Calendly booked</span>' : ''}</div></div>`;
    }
    h += `</div>`;
  }
  return h + '</div>';
}

function viewAnalytics(rows, P, spend, test, X = {}) {
  const calls = (X.calls || []).filter((c) => test || !c.test);
  const live = rows.filter((r) => test || !r.test);
  const adRows = X.adRows || [], synced = adRows.length > 0;
  const spendBy = synced ? { google: adRows.filter((x) => x.p === 'google').reduce((a, x) => a + x.spend, 0), meta: adRows.filter((x) => x.p === 'meta').reduce((a, x) => a + x.spend, 0) }
    : { google: Number(spend.google) || 0, meta: Number(spend.meta) || 0 };
  const totalSpend = spendBy.google + spendBy.meta;
  const prio = live.filter((r) => r.priority);
  const acted = live.filter((r) => r.firstAt);
  let h = `<h1>Analytics</h1><div class="muted">Lead flow, quality and how far leads get in Schall's pipeline, by channel.</div>`;
  h += `<div class="kpis">${kpi('Leads', live.length)}${kpi('Priority leads', prio.length, pct(prio.length, live.length))}${kpi('Est. class-period cost basis', (() => { const v = live.reduce((a, r) => a + (r.basis || 0), 0); return v >= 1e6 ? '$' + (Math.round(v / 1e5) / 10) + 'M' : money(v); })(), 'sum of the low end of each lead\'s range')}${kpi('Spend to date', money(totalSpend), synced ? 'Google Ads + Meta, synced hourly' : spend.updated_at ? 'manual, updated ' + esc(fmtDT(spend.updated_at)) : 'not connected yet')}${kpi('Cost per lead', live.length && totalSpend ? money(totalSpend / live.length) : '–')}${kpi('Cost per priority lead', prio.length && totalSpend ? money(totalSpend / prio.length) : '–')}${kpi('Contacted', pct(acted.length, live.length), `${acted.length} of ${live.length}`)}${kpi('Retainer signed', live.filter((r) => reached(r, MILESTONES[1])).length)}${kpi('Calls booked (Calendly)', live.filter(isBooked).length, `${pct(live.filter((r) => r.priority && isBooked(r)).length, prio.length)} of priority leads`)}${kpi('Calls', calls.length, `${calls.filter((c) => c.first_call).length} first-time · ${pct(calls.filter((c) => c.answered).length, calls.length)} answered`)}${kpi('Cost per lead or call', totalSpend && (live.length + calls.filter((c) => c.first_call).length) ? money(totalSpend / (live.length + calls.filter((c) => c.first_call).length)) : '–', 'form leads + first-time callers')}</div>`;

  // By channel
  const chans = [...new Set(live.map((r) => r.channel).concat(calls.map((c) => channelOf(c.attr))).concat(spendBy.google ? ['Google'] : [], spendBy.meta ? ['Meta'] : []))].sort();
  h += `<h2>By channel</h2><div class="card"><table><thead><tr><th>Channel</th><th>Leads</th><th>Calls</th><th>Priority</th><th>Priority %</th><th>Spend</th><th>CPL</th><th>Cost / priority</th><th>Contacted</th><th>Median response</th>${MILESTONES.map((m) => `<th>${esc(m.label)}</th>`).join('')}</tr></thead><tbody>`;
  for (const c of chans) {
    const g = live.filter((r) => r.channel === c), gp = g.filter((r) => r.priority), sp = spendBy[c.toLowerCase()] || 0;
    h += `<tr><td><b>${esc(c)}</b></td><td>${g.length}</td><td>${calls.filter((x) => channelOf(x.attr) === c).length}</td><td>${gp.length}</td><td>${pct(gp.length, g.length)}</td><td>${sp ? money(sp) : '–'}</td><td>${sp && g.length ? money(sp / g.length) : '–'}</td><td>${sp && gp.length ? money(sp / gp.length) : '–'}</td><td>${pct(g.filter((r) => r.firstAt).length, g.length)}</td><td>${dur(median(g.filter((r) => r.firstAt).map((r) => r.firstAt - r.created)))}</td>${MILESTONES.map((m) => `<td>${g.filter((r) => reached(r, m)).length}</td>`).join('')}</tr>`;
  }
  if (!chans.length) h += `<tr><td colspan="14" class="muted">No leads yet.</td></tr>`;
  h += `</tbody></table></div>`;

  // By landing page (main page vs /large-investors). Every new page or test we run gets a row here.
  const sessions = (X.sessions || []).filter((v) => test || !v.test);
  h += `<h2>By landing page</h2><div class="muted small" style="margin:-4px 0 8px">Main page = intc.schallfirm.com (copy test A/B). Large-investor page = /large-investors. Leads before Dec 15 are all main page. Visit to lead uses tracked visits only.</div>
<div class="card"><table><thead><tr><th>Page</th><th>Visits</th><th>Visit to lead</th><th>Leads</th><th>Priority</th><th>Priority %</th>${['A', 'B', 'C', 'D'].map((t) => `<th>Tier ${t}</th>`).join('')}<th>Contacted</th><th>Clicked booking</th><th>Booked</th><th>Who (large-investor page)</th></tr></thead><tbody>${PAGES.map(([k, label]) => {
    const g = live.filter((r) => r.page === k), gp = g.filter((r) => r.priority), vs = sessions.filter((x) => pageOf(x.variant) === k), v = vs.length;
    const who = k === 'li' ? Object.entries(g.reduce((a, r) => { const t = INV_LABEL[r.investorType] || 'Not given'; a[t] = (a[t] || 0) + 1; return a; }, {})).map(([t, n]) => `${esc(t)} ${n}`).join(' · ') || '–' : '';
    return `<tr><td><b>${esc(label)}</b></td><td>${v || '–'}</td><td>${v ? pct(vs.filter((x) => x.submitted).length, v) : '–'}</td><td>${g.length}</td><td>${gp.length}</td><td>${pct(gp.length, g.length)}</td>${['A', 'B', 'C', 'D'].map((t) => `<td>${g.filter((r) => r.tier === t).length}</td>`).join('')}<td>${g.filter((r) => r.firstAt).length}</td><td>${g.filter((r) => r.bookClick).length}</td><td>${g.filter((r) => r.booking && r.booking.status !== 'canceled').length}</td><td class="small">${who}</td></tr>`;
  }).join('')}</tbody></table></div>`;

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

  h += adTable(live, adRows, X.sessions || [], test, calls);
  h += spendByDay(live, adRows, calls);

  // Speed to lead by owner
  const owners = [...new Set(live.filter((r) => r.owner).map((r) => r.owner))];
  h += `<h2>Speed to lead (firm follow-up)</h2><div class="card"><table><thead><tr><th>Owner</th><th>Leads</th><th>Touched</th><th>Median first response</th><th>Within 1 hour</th><th>Within 24 hours</th><th>Calls logged</th></tr></thead><tbody>${owners.map((o) => { const g = live.filter((r) => r.owner === o), t = g.filter((r) => r.firstAt); return `<tr><td><b>${esc(o)}</b></td><td>${g.length}</td><td>${t.length}</td><td>${dur(median(t.map((r) => r.firstAt - r.created)))}</td><td>${t.filter((r) => r.firstAt - r.created <= 36e5).length}</td><td>${t.filter((r) => r.firstAt - r.created <= 864e5).length}</td><td>${g.reduce((a, r) => a + r.calls, 0)}</td></tr>`; }).join('') || '<tr><td colspan="7" class="muted">No Pipedrive owners yet.</td></tr>'}</tbody></table></div>`;

  const st = X.status, line = (n, label) => { const v = st && st[n]; return `<div><b>${label}:</b> ${!v ? '<span class="muted">never synced</span>' : v.ok ? `<span class="ok">OK</span> · ${v.rows} rows · ${money(v.spend)} in ${esc(st.since)} to ${esc(st.until)}` : `<span class="${v.note ? 'warn' : 'bad'}">${esc(v.note || v.error)}</span>`}</div>`; };
  h += `<h2>Ad spend sync</h2><div class="card" style="padding:16px"><div class="small">${line('google', 'Google Ads')}${line('meta', 'Meta')}<div><b>Slack alerts:</b> ${slackUrl() ? '<span class="ok">configured</span>' : '<span class="warn">not configured (SLACK_WEBHOOK_URL)</span>'}${X.slackTest ? ` · last test ${esc(fmtDT(X.slackTest.at))}: ${X.slackTest.ok ? '<span class="ok">delivered</span>' : `<span class="bad">failed: ${esc(X.slackTest.why || '')}</span> <span class="small muted">(${esc(X.slackTest.shape || '')})</span>`}` : ''} <form method="post" action="/admin/slacktest${X.demo ? '?demo=1' : ''}" style="display:inline;margin-left:8px"><button type="submit" style="font:inherit;font-size:12px;border:1px solid #cfd6e3;background:#fff;border-radius:6px;padding:2px 8px;cursor:pointer">Send test alert</button></form></div><div><b>Pipedrive status alerts:</b> ${!X.hooks ? '<span class="muted">not checked yet (runs hourly, or Sync now)</span>' : X.hooks.ok ? X.hooks.hooks.map((h) => `${esc(h.ev)} <span class="small ${h.http && h.http >= 300 ? 'bad' : 'muted'}">(${h.last ? 'last ' + esc(fmtDT(String(h.last).replace(' ', 'T') + 'Z')) + (h.http ? ', HTTP ' + h.http : '') : 'no deliveries yet'})</span>`).join(' · ') + (X.hooks.added.length ? ` <span class="ok">added ${esc(X.hooks.added.join(', '))}</span>` : '') : `<span class="bad">${esc(X.hooks.note || X.hooks.error)}</span>`}</div><div><b>Calendly:</b> ${!X.calStatus ? '<span class="muted">not checked (bookings still show, unverified)</span>' : X.calStatus.ok ? `<span class="ok">OK</span> · ${X.calStatus.checked} bookings checked` : `<span class="${X.calStatus.note ? 'muted' : 'bad'}">${esc(X.calStatus.note === 'not configured' ? 'no token, bookings show as reported by the page (unverified)' : X.calStatus.error)}</span>`}</div><div><b>CallRail:</b> ${!X.callStatus ? '<span class="muted">never synced</span>' : X.callStatus.ok ? `<span class="ok">OK</span> · ${X.callStatus.rows} calls in ${esc(X.callStatus.since)} to ${esc(X.callStatus.until)}` : `<span class="${X.callStatus.note ? 'warn' : 'bad'}">${esc(X.callStatus.note || X.callStatus.error)}</span>`}</div><div class="muted" style="margin-top:4px">${st ? 'Last sync ' + esc(fmtDT(st.at)) + '. ' : ''}Runs every hour (last 3 days). "Sync now" re-pulls the last 90 days.</div></div>
<form method="post" action="/admin/sync${X.demo ? '?demo=1' : ''}" style="margin-top:12px"><button type="submit" style="background:${NAVY};color:#fff;border:0;border-radius:8px;padding:8px 14px;font-weight:700;cursor:pointer">Sync now</button></form>
${synced ? '' : `<div style="margin-top:16px"><div class="small muted" style="margin-bottom:6px">Until the sync is connected, cost figures use these manual totals:</div><form class="spend" method="post" action="/admin/analytics"><label>Google Ads ($)<input name="google" inputmode="decimal" value="${esc(spend.google || '')}"></label><label>Meta ($)<input name="meta" inputmode="decimal" value="${esc(spend.meta || '')}"></label><button type="submit">Save spend</button></form></div>`}</div>`;
  return h;
}


/* ---------------- spend joined to ads, visits, leads, pipeline ---------------- */
const SPEND_SINCE = '2026-11-01';
function adTable(live, adRows, sessions, test, calls = []) {
  const G = {};
  const g = (k) => (G[k] = G[k] || { k, p: '', camps: new Set(), grps: new Set(), ads: new Set(), spend: 0, impr: 0, clicks: 0, visits: 0, starts: 0, leads: [], calls: [] });
  adRows.forEach((x) => { const o = g(x.key); o.p = x.p; o.camps.add(x.camp); if (x.grp) o.grps.add(x.grp); if (x.ad) o.ads.add(x.ad); o.spend += x.spend; o.impr += x.impr; o.clicks += x.link_clicks || x.clicks; });
  sessions.filter((v) => test || !v.test).forEach((v) => { const k = adspend.adKey(v.attr); if (!k) return; const o = g(k); o.visits++; if (v.started) o.starts++; });
  live.forEach((r) => { const k = r.adKey || 'none:' + r.channel + ' · ' + (r.utm.c || '(no campaign)') + ' · ' + (r.utm.ct || r.utm.t || '(no ad tag)'); g(k).leads.push(r); });
  calls.forEach((c) => { const k = c.key || 'none:' + channelOf(c.attr) + ' · ' + (c.attr.utm_campaign || c.campaign || '(no campaign)') + ' · ' + (c.attr.utm_content || c.keywords || '(no ad tag)'); g(k).calls.push(c); });
  const label = (o) => {
    if (o.camps.size) return `<b>${o.p === 'google' ? 'Google' : 'Meta'}</b> · ${esc([...o.camps].join(', '))}<div class="small muted">${esc(o.p === 'google' ? [...o.grps].join(', ') : `${o.k.slice(2)} · ${[...o.ads].slice(0, 3).join(', ')}${o.ads.size > 3 ? ' +' + (o.ads.size - 3) : ''}`)}</div>`;
    if (o.k.startsWith('none:')) return `${esc(o.k.slice(5))}<div class="small muted">no ad tag to match</div>`;
    return `${esc(o.k)}<div class="small muted">no spend synced for this ad</div>`;
  };
  const list = Object.values(G).filter((o) => o.spend || o.leads.length || o.visits || o.calls.length).sort((a, b) => b.spend - a.spend || b.leads.length - a.leads.length);
  const T = { spend: 0, impr: 0, clicks: 0, visits: 0, starts: 0, leads: [], calls: [] };
  list.forEach((o) => { T.spend += o.spend; T.impr += o.impr; T.clicks += o.clicks; T.visits += o.visits; T.starts += o.starts; T.leads.push(...o.leads); T.calls.push(...o.calls); });
  const cell = (o) => { const L = o.leads, pr = L.filter((r) => r.priority).length;
    return `<td>${o.spend ? money(o.spend) : '–'}</td><td>${o.impr ? o.impr.toLocaleString('en-US') : '–'}</td><td>${o.clicks || '–'}</td><td>${o.impr ? pct(o.clicks, o.impr) : '–'}</td><td>${o.clicks && o.spend ? '$' + (o.spend / o.clicks).toFixed(2) : '–'}</td><td>${o.visits || '–'}</td><td>${o.starts || '–'}</td><td><b>${L.length}</b></td><td>${o.calls.length ? `${o.calls.length}<div class="small muted">${o.calls.filter((c) => c.first_call).length} new</div>` : '–'}</td><td>${pr}</td><td>${L.filter(isBooked).length || '–'}</td><td>${o.spend && L.length ? money(o.spend / L.length) : '–'}</td><td>${o.spend && pr ? money(o.spend / pr) : '–'}</td><td>${L.filter((r) => r.firstAt).length}</td><td>${L.filter((r) => reached(r, MILESTONES[1])).length}</td><td>${L.filter((r) => reached(r, MILESTONES[3])).length}</td>`; };
  return `<h2>By campaign and ad: spend to signed case</h2><div class="muted small" style="margin:-4px 0 8px">Spend, impressions and clicks from the ad platforms. Visits and form starts from this page's tracking. Leads, contact and retainers from the lead store and Pipedrive. Calls from CallRail, matched by the caller's landing page tags.</div>
<div class="card"><table><thead><tr><th>Ad (campaign · ad group or ad)</th><th>Spend</th><th>Impr.</th><th>Clicks</th><th>CTR</th><th>CPC</th><th>Visits</th><th>Form starts</th><th>Leads</th><th>Calls</th><th>Priority</th><th>Booked</th><th>Cost / lead</th><th>Cost / priority</th><th>Contacted</th><th>Retainer signed</th><th>All docs signed</th></tr></thead><tbody>
${list.map((o) => `<tr><td style="white-space:normal;min-width:260px">${label(o)}</td>${cell(o)}</tr>`).join('') || '<tr><td colspan="17" class="muted">No spend, leads or calls yet.</td></tr>'}
${list.length ? `<tr><td><b>Total</b></td>${cell(T)}</tr>` : ''}</tbody></table></div>`;
}

function spendByDay(live, adRows, calls = []) {
  if (!adRows.length) return '';
  const D = {};
  const d = (k) => (D[k] = D[k] || { g: 0, m: 0, clicks: 0, leads: 0, prio: 0, calls: 0 });
  adRows.forEach((x) => { const o = d(x.date); o[x.p === 'google' ? 'g' : 'm'] += x.spend; o.clicks += x.link_clicks || x.clicks; });
  live.forEach((r) => { const o = d(fmtDay(r.created)); o.leads++; if (r.priority) o.prio++; });
  calls.forEach((c) => { d(fmtDay(c.at)).calls++; });
  const keys = Object.keys(D).sort().reverse().slice(0, 45);
  return `<h2>Spend, leads and calls by day</h2><div class="card"><table><thead><tr><th>Day</th><th>Google</th><th>Meta</th><th>Total spend</th><th>Clicks</th><th>Leads</th><th>Calls</th><th>Priority</th><th>Cost / lead</th></tr></thead><tbody>${keys.map((k) => { const o = D[k], t = o.g + o.m; return `<tr><td>${k}</td><td>${o.g ? money(o.g) : '–'}</td><td>${o.m ? money(o.m) : '–'}</td><td><b>${t ? money(t) : '–'}</b></td><td>${o.clicks || '–'}</td><td>${o.leads}</td><td>${o.calls || '–'}</td><td>${o.prio}</td><td>${t && o.leads ? money(t / o.leads) : '–'}</td></tr>`; }).join('')}</tbody></table></div>`;
}

function mockAdRows(leads) {
  let seed = 11; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const keys = {};
  leads.forEach((l) => { const k = adspend.adKey(l); if (k) keys[k] = { p: k.startsWith('g:') ? 'google' : 'meta', content: l.utm_content, camp: l.utm_source === 'google' ? 'Search · INTC Class Action' : 'Meta · INTC Lead Plaintiff · Website Leads' }; });
  const rows = [], now = Date.now();
  for (let i = 0; i < 21; i++) {
    const date = new Date(now - i * 864e5).toISOString().slice(0, 10);
    Object.entries(keys).forEach(([key, v]) => { const impr = Math.round((v.p === 'google' ? 120 : 900) * (0.4 + rnd())), clicks = Math.round(impr * (v.p === 'google' ? 0.07 : 0.012) * (0.5 + rnd()));
      rows.push({ p: v.p, date, camp: v.camp, grp: v.p === 'google' ? v.content : 'US · Broad · Website Lead (Pixel)', ad: v.p === 'meta' ? v.content.replace('_', ' ') : '', key, spend: Math.round(clicks * (v.p === 'google' ? 6.5 : 2.8) * 100) / 100, impr, clicks, link_clicks: clicks }); });
  }
  return rows;
}


/* ---------------- calls (/admin/calls) ---------------- */
const digits10 = (p) => String(p || '').replace(/\D/g, '').slice(-10);
function viewCalls(all, leads, test, st) {
  const C = all.filter((c) => test || !c.test).sort((a, b) => b.at - a.at);
  const formPhones = new Set(leads.map((l) => digits10(l.phone)).filter((p) => p.length === 10));
  const answered = C.filter((c) => c.answered), first = C.filter((c) => c.first_call), long = C.filter((c) => c.duration >= 60);
  const missed = C.filter((c) => !c.answered);
  let h = `<h1>Calls</h1><div class="muted">Inbound calls to the landing page's CallRail numbers, with the ad that brought each caller. Synced hourly.</div>`;
  if (!st || st.ok === false) h += `<div class="note">CallRail sync: ${esc(st ? st.note || st.error : 'not run yet')}. Add <code>CALLRAIL_API_KEY</code> in Vercel, redeploy, then use Sync now on Analytics.</div>`;
  h += `<div class="kpis">${kpi('Calls', C.length)}${kpi('First-time callers', first.length, pct(first.length, C.length) + ' of calls')}${kpi('Answered', pct(answered.length, C.length), `${missed.length} missed or voicemail`)}${kpi('Calls 60s+', long.length, 'a real conversation')}${kpi('Median length', dur(median(answered.map((c) => c.duration * 1000))), 'answered calls')}${kpi('Also submitted the form', C.filter((c) => formPhones.has(digits10(c.phone))).length, 'same phone number')}</div>`;
  const by = {};
  C.forEach((c) => { const k = channelOf(c.attr); (by[k] = by[k] || []).push(c); });
  h += `<h2>By channel</h2><div class="card"><table><thead><tr><th>Channel</th><th>Calls</th><th>First-time</th><th>Answered</th><th>60s+</th><th>Median length</th></tr></thead><tbody>${Object.entries(by).sort((a, b) => b[1].length - a[1].length).map(([k, g]) => `<tr><td><b>${esc(k)}</b></td><td>${g.length}</td><td>${g.filter((c) => c.first_call).length}</td><td>${pct(g.filter((c) => c.answered).length, g.length)}</td><td>${g.filter((c) => c.duration >= 60).length}</td><td>${dur(median(g.filter((c) => c.answered).map((c) => c.duration * 1000)))}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">No calls yet.</td></tr>'}</tbody></table></div>`;
  h += `<h2>All calls</h2><div class="card"><table><thead><tr><th>When</th><th>Caller</th><th>Phone</th><th>From</th><th>Result</th><th>Length</th><th>First call</th><th>Channel</th><th>Campaign · keyword / ad</th><th>Also a form lead</th></tr></thead><tbody>${C.map((c) => `<tr class="${c.test ? 'test' : ''}"><td>${esc(fmtDT(c.at))}${c.test ? ' <span class="small warn">TEST</span>' : ''}</td><td><b>${esc(c.name || '–')}</b></td><td>${esc(c.phone)}</td><td>${esc([c.city, c.state].filter(Boolean).join(', ') || '–')}</td><td>${c.answered ? '<span class="ok">Answered</span>' : c.voicemail ? '<span class="warn">Voicemail</span>' : '<span class="bad">Missed</span>'}</td><td>${c.duration ? dur(c.duration * 1000).replace(/^0m$/, c.duration + 's') : '–'}</td><td>${c.first_call ? 'Yes' : '<span class="muted">Repeat</span>'}</td><td>${esc(channelOf(c.attr))}</td><td>${esc([c.attr.utm_campaign || c.campaign, c.keywords || c.attr.utm_term, c.attr.utm_content].filter(Boolean).join(' · ') || '–')}</td><td>${formPhones.has(digits10(c.phone)) ? '<span class="ok">Yes</span>' : '<span class="muted">No</span>'}</td></tr>`).join('') || '<tr><td colspan="10" class="muted">No calls yet.</td></tr>'}</tbody></table></div>`;
  return h;
}

function mockCalls(leads) {
  let seed = 23; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const now = Date.now(), out = [];
  const tagged = leads.filter((l) => l.utm_content).slice(0, 30);
  for (let i = 0; i < 26; i++) {
    const l = tagged[Math.floor(rnd() * tagged.length)] || {};
    const attr = { utm_source: l.utm_source, utm_campaign: l.utm_campaign, utm_content: l.utm_content, [l.utm_source === 'google' ? 'gclid' : 'fbclid']: '1' };
    const answered = rnd() < 0.72, sameAsLead = rnd() < 0.25;
    out.push({ id: 'democall' + i, at: now - rnd() * 21 * 864e5, answered, voicemail: !answered && rnd() < 0.6, duration: answered ? Math.round(30 + rnd() * 600) : Math.round(rnd() * 40),
      first_call: rnd() < 0.82, source: l.utm_source === 'google' ? 'Google Ads' : 'Facebook', campaign: l.utm_campaign || '', keywords: l.utm_source === 'google' ? 'intel stock lawsuit' : '',
      name: sameAsLead ? `${l.first_name} ${l.last_name}`.toUpperCase() : ['WIRELESS CALLER', 'M CHEN', 'R PATEL', 'D OKAFOR'][i % 4], phone: sameAsLead ? l.phone : `(555) 3${String(10 + i).padStart(2, '0')}-${String(2000 + i)}`,
      city: ['Austin', 'San Jose', 'Phoenix', 'Boston', 'Chicago'][i % 5], state: ['TX', 'CA', 'AZ', 'MA', 'IL'][i % 5], attr, key: adspend.adKey(attr), test: false });
  }
  return out.sort((a, b) => b.at - a.at);
}

/* ---------------- landing page metrics (/admin/landing) ---------------- */
// Visit snapshots written by /api/track. See that file for what is stored.
const AMOUNT_LABEL = { under_250k: 'Under $250K', under_500k: 'Under $500K', '1m_plus': '$1M or more', under_100k: 'Under $100K', '100k_250k': '$100K to $250K', '250k_500k': '$250K to $500K', '500k_1m': '$500K to $1M', '1m_5m': '$1M to $5M', over_5m: 'Over $5M', loss_under_250k: 'Lost under $250K', loss_250k_500k: 'Lost $250K to $500K', loss_500k_1m: 'Lost $500K to $1M', loss_1m_plus: 'Lost $1M or more' };
const WINDOW_LABEL = { '2026-07': 'Jul 23 to 31', '2026-08': 'August', '2026-09': 'September', '2026-10': 'Oct 1 to 29', outside: 'Other dates' };
const ABANDON_AFTER = 30 * 60000; // no activity for 30 min and not submitted

async function loadSessions(days) {
  const min = Date.now() - days * 864e5;
  const ids = (await pd.redis(['ZREVRANGEBYSCORE', 'lp:sessions', '+inf', String(min), 'LIMIT', '0', '20000'])) || [];
  const chunks = [];
  for (let i = 0; i < ids.length; i += 200) chunks.push(ids.slice(i, i + 200));
  const out = [];
  for (let i = 0; i < chunks.length; i += 5) {
    const res = await Promise.all(chunks.slice(i, i + 5).map((c) => pd.redis(['MGET', ...c.map((x) => 'lp:s:' + x)])));
    const flatIds = chunks.slice(i, i + 5).flat();
    res.flat().forEach((v, j) => { if (v) { try { const d = JSON.parse(v); d.sid = d.sid || flatIds[j]; out.push(d); } catch (e) {} } });
  }
  const ex = internal.excludedHashes();
  out.forEach((d) => { if (d.iph && ex.has(d.iph)) { d.test = true; d.internal = true; } });
  return out;
}

const digits = (p) => String(p || '').replace(/\D/g, '').slice(-10);
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
function secs(ms) { if (ms == null || !isFinite(ms)) return '–'; const s = Math.round(ms / 1000); return s < 60 ? s + 's' : Math.floor(s / 60) + 'm ' + String(s % 60).padStart(2, '0') + 's'; }

function viewLanding(all, leads, test, days, demo, adRows = [], pg = '') {
  const now = Date.now();
  const S0 = all.filter((s) => (test || !s.test) && s.first_at >= now - days * 864e5);
  const S = pg ? S0.filter((s) => pageOf(s.variant) === pg) : S0;
  const timed = S.map((s) => s.time_ms).filter((t) => t > 0);
  const n = S.length;
  const c = (k) => S.filter((s) => s[k]).length;
  const steps = [['Visited the page', n], ['Started the form', c('started')], ['Finished step 1 (when and how much)', c('step2')], ['Started contact details', c('typed')], ['Submitted', c('submitted')]];
  const qs = (extra, keepPg = true) => { const p = []; if (demo) p.push('demo=1'); if (test) p.push('test=1'); if (keepPg && pg) p.push('page=' + pg); if (extra) p.push(extra); return p.length ? '?' + p.join('&') : ''; };
  const dq = days !== 30 ? 'days=' + days : '';

  let h = `<h1>Landing page</h1><div class="muted">How visitors use intc.schallfirm.com: time on page, form starts, and where people drop out of the form. Last ${days} days.
  &nbsp;${[7, 30, 90].map((d) => d === days ? `<b>${d}d</b>` : `<a href="/admin/landing${qs('days=' + d)}">${d}d</a>`).join(' · ')}
  &nbsp;|&nbsp; Page: ${[['', 'All pages'], ...PAGES].map(([k, l]) => k === pg ? `<b>${esc(l)}</b>` : `<a href="/admin/landing${qs([dq, k ? 'page=' + k : ''].filter(Boolean).join('&'), false)}">${esc(l)}</a>`).join(' · ')}</div>`;

  // By landing page: same funnel for each page, side by side. Every new page or test gets a row here.
  {
    const L = leads.filter((l) => (test || !isTest(l)) && Date.parse(l.received_at || l.submitted_at || 0) >= now - days * 864e5);
    const rowsP = [['main:a', 'Main page · A current copy', (s) => pageOf(s.variant) === 'main' && s.variant === 'a', (l) => l.variant === 'a'],
      ['main:b', 'Main page · B plain English', (s) => s.variant === 'b', (l) => l.variant === 'b'],
      ['main:-', 'Main page · no version recorded', (s) => !s.variant, (l) => !l.variant],
      ['li', 'Large-investor page', (s) => s.variant === 'i', (l) => l.variant === 'i']];
    h += `<h2>By landing page</h2><div class="muted small" style="margin:-4px 0 8px">"No version recorded" = visits before the copy test, and large-investor visits before Dec 17 (they weren't tagged until then). Clicks: call = any phone link, booking = the "Book a confidential call" link on the large-investor page.</div>
<div class="card"><table><thead><tr><th>Page</th><th>Visits</th><th>Avg time</th><th>Started form</th><th>Finished step 1</th><th>Started contact</th><th>Submitted</th><th>Visit to lead</th><th>Leads</th><th>Tier A/B leads</th><th>Call clicks</th><th>Booking clicks</th></tr></thead><tbody>${rowsP.map(([k, label, fs, fl]) => {
      const g = S0.filter(fs), lv = L.filter(fl), sub = g.filter((s) => s.submitted).length, ab = lv.filter((l) => l.lead_tier === 'A' || l.lead_tier === 'B').length;
      if (!g.length && !lv.length && k === 'main:-') return '';
      return `<tr><td><b>${esc(label)}</b></td><td>${g.length}</td><td>${secs(mean(g.map((s) => s.time_ms).filter((x) => x > 0)))}</td><td>${pct(g.filter((s) => s.started).length, g.length)}</td><td>${pct(g.filter((s) => s.step2).length, g.length)}</td><td>${pct(g.filter((s) => s.typed).length, g.length)}</td><td>${sub}</td><td>${pct(sub, g.length)}</td><td>${lv.length}</td><td>${ab}</td><td>${g.filter((s) => s.clicks && s.clicks.call_click).length}</td><td>${k === 'li' ? g.filter((s) => s.clicks && s.clicks.li_book_click).length : '–'}</td></tr>`;
    }).join('')}</tbody></table></div>`;
  }
  // Under-$500K screen: how many saw it, how many copied/shared the link, and what the tagged link brought back.
  {
    const shown = S0.filter((s) => s.clicks && s.clicks.gated_shown), shared = S0.filter((s) => s.clicks && s.clicks.gated_share);
    const ref = S0.filter((s) => String(s.attr?.utm_source || '').toLowerCase() === 'referral');
    const refLeads = leads.filter((l) => (test || !isTest(l)) && String(l.utm_source || '').toLowerCase() === 'referral' && Date.parse(l.received_at || 0) >= now - days * 864e5);
    h += `<h2>Under-$500K screen and share link</h2><div class="muted small" style="margin:-4px 0 8px">Since Dec 21. "Saw the screen" = submitted under $500K and got the lead-plaintiff message. "Copied / shared" = tapped Copy link or Share. Referral = visits and leads that came in through that link (utm_source=referral, utm_medium=frogfish).</div>
<div class="card"><table><thead><tr><th>Saw the screen</th><th>Copied / shared link</th><th>Share rate</th><th>Referral visits</th><th>Referral leads</th><th>Referral A/B leads</th></tr></thead><tbody><tr><td>${shown.length}</td><td>${shared.length}</td><td>${pct(shared.length, shown.length)}</td><td>${ref.length}</td><td>${refLeads.length}</td><td>${refLeads.filter((l) => l.lead_tier === 'A' || l.lead_tier === 'B').length}</td></tr></tbody></table></div>`;
  }
  if (!n) h += `<div class="note">No visits recorded yet. Tracking runs when <b>metrics</b> is on in the page config, or on any visit with <code>?metrics_test=1</code> (counted as test).</div>`;
  h += `<div class="kpis">${kpi('Visits', n.toLocaleString('en-US'))}${kpi('Avg time on page', secs(mean(timed)), 'tab visible only')}${kpi('Median time on page', secs(median(timed)))}${kpi('Form start rate', pct(c('started'), n), `${c('started')} of ${n}`)}${kpi('Submit rate', pct(c('submitted'), n), `${c('submitted')} submitted`)}${kpi('Started form, then left', pct(c('started') - c('submitted'), c('started')), 'of form starts')}${kpi('Median scroll depth', (median(S.map((s) => s.scroll || 0)) ?? 0) + '%')}</div>`;

  // Funnel with step-to-step drop-off
  const maxS = Math.max(1, n);
  h += `<div class="grid2"><div><h2>Form funnel</h2><div class="card"><table><thead><tr><th>Step</th><th>Visits</th><th>% of visits</th><th>Lost at this step</th></tr></thead><tbody>${steps.map(([l, v], i) => {
    const prev = i ? steps[i - 1][1] : null, lost = prev != null ? prev - v : null;
    return `<tr><td><b>${esc(l)}</b><div class="bar" style="margin:4px 0 0"><div class="b" style="width:${(v / maxS) * 220}px;height:8px"></div></div></td><td>${v}</td><td>${pct(v, n)}</td><td>${lost == null ? '–' : `<span class="${lost && prev && lost / prev > 0.5 ? 'bad' : 'warn'}">${lost} (${pct(lost, prev)})</span>`}</td></tr>`;
  }).join('')}</tbody></table></div></div>`;
  const B = { outside_only: 'Bought only outside the class period', no_window: 'Clicked Continue without picking when they bought', no_amount: 'Clicked Continue without picking an amount' };
  const blocks = Object.keys(B).map((k) => [B[k], S.filter((s) => s.blocks && s.blocks[k]).length]);
  const dev = [['Mobile', S.filter((s) => s.mobile)], ['Desktop', S.filter((s) => !s.mobile)]];
  h += `<div><h2>Step 1 stoppers</h2><div class="card"><table><thead><tr><th>What happened</th><th>Visits</th></tr></thead><tbody>${blocks.map(([l, v]) => `<tr><td>${esc(l)}</td><td>${v}</td></tr>`).join('')}</tbody></table></div>
  <h2>By device</h2><div class="card"><table><thead><tr><th>Device</th><th>Visits</th><th>Avg time</th><th>Started</th><th>Submitted</th></tr></thead><tbody>${dev.map(([l, g]) => `<tr><td><b>${l}</b></td><td>${g.length}</td><td>${secs(mean(g.map((s) => s.time_ms).filter((t) => t > 0)))}</td><td>${pct(g.filter((s) => s.started).length, g.length)}</td><td>${pct(g.filter((s) => s.submitted).length, g.length)}</td></tr>`).join('')}</tbody></table></div></div></div>`;

  // Copy test (A current vs B plain English). Only visits and leads that recorded a version.
  const VS = S.filter((s) => s.variant === 'a' || s.variant === 'b');
  if (VS.length) {
    const since = Math.min(...VS.map((s) => s.first_at));
    const L = leads.filter((l) => (l.variant === 'a' || l.variant === 'b') && (test || !isTest(l)) && Date.parse(l.received_at || l.submitted_at || 0) >= now - days * 864e5);
    const VN = { a: 'A · current copy', b: 'B · plain English' };
    h += `<h2>Copy test: A vs B</h2><div class="muted small" style="margin:-4px 0 8px">Each visitor sees one version at random (50/50) and keeps it. Since ${esc(fmtDT(since))}. Judge B on A/B-tier leads, not just total leads; early numbers swing a lot.</div>
<div class="card"><table><thead><tr><th>Version</th><th>Visits</th><th>Avg time</th><th>Started form</th><th>Finished step 1</th><th>Started contact</th><th>Submitted</th><th>Visit to lead</th><th>Leads</th><th>Tier A/B leads</th><th>A/B per 100 visits</th></tr></thead><tbody>${['a', 'b'].map((v) => {
      const g = VS.filter((s) => s.variant === v), sub = g.filter((s) => s.submitted).length, lv = L.filter((l) => l.variant === v), ab = lv.filter((l) => l.lead_tier === 'A' || l.lead_tier === 'B').length;
      return `<tr><td><b>${VN[v]}</b></td><td>${g.length}</td><td>${secs(mean(g.map((s) => s.time_ms).filter((x) => x > 0)))}</td><td>${pct(g.filter((s) => s.started).length, g.length)}</td><td>${pct(g.filter((s) => s.step2).length, g.length)}</td><td>${pct(g.filter((s) => s.typed).length, g.length)}</td><td>${sub}</td><td>${pct(sub, g.length)}</td><td>${lv.length}</td><td>${ab}</td><td>${g.length ? (ab / g.length * 100).toFixed(1) : '–'}</td></tr>`;
    }).join('')}</tbody></table></div>`;
  }

  // By channel
  const ch = {};
  S.forEach((s) => { const k = channelOf(s.attr || {}); (ch[k] = ch[k] || []).push(s); });
  h += `<h2>By channel</h2><div class="card"><table><thead><tr><th>Channel</th><th>Spend</th><th>Visits</th><th>Cost / visit</th><th>Avg time</th><th>Median time</th><th>Started form</th><th>Finished step 1</th><th>Started contact</th><th>Submitted</th><th>Visit to lead</th><th>Cost / lead</th></tr></thead><tbody>${Object.entries(ch).sort((a, b) => b[1].length - a[1].length).map(([k, g]) => { const t = g.map((s) => s.time_ms).filter((x) => x > 0); const sp = adRows.filter((x) => x.date >= fmtDay(now - days * 864e5) && x.p === k.toLowerCase()).reduce((a, x) => a + x.spend, 0), sub = g.filter((s) => s.submitted).length; return `<tr><td><b>${esc(k)}</b></td><td>${sp ? money(sp) : '–'}</td><td>${g.length}</td><td>${sp ? '$' + (sp / g.length).toFixed(2) : '–'}</td><td>${secs(mean(t))}</td><td>${secs(median(t))}</td><td>${pct(g.filter((s) => s.started).length, g.length)}</td><td>${pct(g.filter((s) => s.step2).length, g.length)}</td><td>${pct(g.filter((s) => s.typed).length, g.length)}</td><td>${sub}</td><td>${pct(sub, g.length)}</td><td>${sp && sub ? money(sp / sub) : '–'}</td></tr>`; }).join('') || '<tr><td colspan="12" class="muted">No visits yet.</td></tr>'}</tbody></table></div>`;

  // By campaign / ad
  const ad = {};
  S.forEach((s) => { const a = s.attr || {}; const k = `${channelOf(a)} · ${a.utm_campaign || '(no campaign)'} · ${a.utm_content || a.utm_term || '(no ad tag)'}`; (ad[k] = ad[k] || []).push(s); });
  h += `<h2>By campaign and ad</h2><div class="card"><table><thead><tr><th>Channel · campaign · ad</th><th>Visits</th><th>Avg time</th><th>Started form</th><th>Submitted</th><th>Visit to lead</th></tr></thead><tbody>${Object.entries(ad).sort((a, b) => b[1].length - a[1].length).slice(0, 40).map(([k, g]) => `<tr><td>${esc(k)}</td><td>${g.length}</td><td>${secs(mean(g.map((s) => s.time_ms).filter((x) => x > 0)))}</td><td>${pct(g.filter((s) => s.started).length, g.length)}</td><td>${g.filter((s) => s.submitted).length}</td><td>${pct(g.filter((s) => s.submitted).length, g.length)}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">No visits yet.</td></tr>'}</tbody></table></div>`;

  // By day
  const byDay = {};
  S.forEach((s) => { const d = fmtDay(s.first_at); const r = (byDay[d] = byDay[d] || { v: 0, st: 0, sub: 0, t: [] }); r.v++; if (s.started) r.st++; if (s.submitted) r.sub++; if (s.time_ms > 0) r.t.push(s.time_ms); });
  h += `<h2>By day</h2><div class="card"><table><thead><tr><th>Day (Pacific)</th><th>Visits</th><th>Avg time</th><th>Form starts</th><th>Start rate</th><th>Submitted</th><th>Visit to lead</th></tr></thead><tbody>${Object.keys(byDay).sort().reverse().map((d) => { const r = byDay[d]; return `<tr><td>${d}</td><td>${r.v}</td><td>${secs(mean(r.t))}</td><td>${r.st}</td><td>${pct(r.st, r.v)}</td><td>${r.sub}</td><td>${pct(r.sub, r.v)}</td></tr>`; }).join('') || '<tr><td colspan="7" class="muted">No visits yet.</td></tr>'}</tbody></table></div>`;

  // Abandoned leads: typed an email or phone, never submitted, quiet for 30+ minutes
  const subEmails = new Set(leads.map((l) => String(l.email || '').toLowerCase()).filter(Boolean));
  const subPhones = new Set(leads.map((l) => digits(l.phone)).filter((p) => p.length === 10));
  const ab = S.filter((s) => !s.submitted && s.typed && s.contact && (s.contact.email || digits(s.contact.phone).length >= 7) && now - s.last_at > ABANDON_AFTER)
    .map((s) => ({ s, later: subEmails.has(String(s.contact.email || '').toLowerCase()) || subPhones.has(digits(s.contact.phone)) }))
    .sort((a, b) => b.s.last_at - a.s.last_at);
  h += `<h2>Abandoned leads (${ab.filter((x) => !x.later).length})</h2><div class="note">People who typed an email or phone into step 2 but never submitted, with no activity for 30 minutes. They did <b>not</b> submit the form, so the consent column shows only whether the box was ticked when they left. These are <b>not</b> sent to Pipedrive, Slack or ad platforms. Whether to contact them is the firm's decision.</div>`;
  h += `<div class="card"><table><thead><tr><th>Last active</th><th>Name</th><th>Email</th><th>Phone</th><th>Invested or lost</th><th>Bought</th><th>Consent box</th><th>Channel</th><th>Campaign / ad</th><th>Time on page</th><th>Later submitted?</th></tr></thead><tbody>${ab.map(({ s, later }) => `<tr class="${later || s.test ? 'test' : ''}"><td>${esc(fmtDT(s.last_at))}${s.test ? ' <span class="small warn">TEST</span>' : ''}</td><td><b>${esc(`${s.contact.first_name || ''} ${s.contact.last_name || ''}`.trim() || '–')}</b></td><td>${esc(s.contact.email || '–')}</td><td>${esc(s.contact.phone || '–')}</td><td>${esc(AMOUNT_LABEL[s.amount] || '–')}</td><td>${esc((s.windows || []).map((w) => WINDOW_LABEL[w] || w).join(', ') || '–')}</td><td>${s.consent ? '<span class="ok">Ticked</span>' : '<span class="muted">Not ticked</span>'}</td><td>${esc(channelOf(s.attr || {}))}</td><td>${esc([s.attr?.utm_campaign, s.attr?.utm_content || s.attr?.utm_term].filter(Boolean).join(' · ') || '–')}</td><td>${secs(s.time_ms)}</td><td>${later ? '<span class="ok">Yes, in Leads</span>' : '<span class="muted">No</span>'}</td></tr>`).join('') || '<tr><td colspan="11" class="muted">None yet.</td></tr>'}</tbody></table></div>`;

  // Recent visits, including test/internal ones, with a toggle to mark a visit as test.
  const recent = all.filter((v) => v.first_at >= now - days * 864e5).sort((a, b) => b.first_at - a.first_at).slice(0, 60);
  const stage = (v) => v.submitted ? 'Submitted' : v.typed ? 'Started contact details' : v.step2 ? 'Finished step 1' : v.started ? 'Started form' : 'Visited';
  h += `<h2 id="recent">Recent visits</h2><div class="muted small" style="margin:-4px 0 8px">Last 60 visits, newest first, including test and internal ones. Visits from a browser signed in to this admin${process.env.EXCLUDE_IPS ? ' or from an excluded IP' : ''} are marked internal automatically. Use "Mark as test" for anything else that's you.</div>
<div class="card"><table><thead><tr><th>Started</th><th>Channel</th><th>Campaign · ad</th><th>Device</th><th>Got to</th><th>Time on page</th><th>Status</th><th></th></tr></thead><tbody>${recent.map((v) => `<tr class="${v.test ? 'test' : ''}"><td>${esc(fmtDT(v.first_at))}</td><td>${esc(channelOf(v.attr || {}))}</td><td>${esc([v.attr?.utm_campaign, v.attr?.utm_content || v.attr?.utm_term].filter(Boolean).join(' · ') || '–')}</td><td>${v.mobile ? 'Mobile' : 'Desktop'}</td><td>${stage(v)}</td><td>${secs(v.time_ms)}</td><td>${v.internal ? '<span class="small warn">INTERNAL</span>' : v.test ? '<span class="small warn">TEST</span>' : '<span class="muted small">counted</span>'}</td><td>${v.internal || !v.sid ? '' : `<form method="post" action="/admin/marktest${demo ? '?demo=1' : ''}" style="margin:0"><input type="hidden" name="sid" value="${esc(v.sid)}"><button type="submit" style="font:inherit;font-size:12px;border:1px solid #cfd6e3;background:#fff;border-radius:6px;padding:3px 8px;cursor:pointer">${v.test && v.marked ? 'Unmark' : 'Mark as test'}</button></form>`}</td></tr>`).join('') || '<tr><td colspan="8" class="muted">No visits yet.</td></tr>'}</tbody></table></div>`;
  return h;
}

function mockSessions() {
  let seed = 7; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const now = Date.now(), out = [];
  const ADS = { google: ['1 · Intel lawsuit (core)', '2 · Lead plaintiff / deadline', '3 · Securities fraud / losses', '4 · Lawyer / attorney'], meta: ['video_a', 'video_b', 'video_c', 'static_500k', 'static_crash', 'static_paper', 'static_deadline'] };
  const FN = ['Gordon', 'Irene', 'Walter', 'Sylvia', 'Dennis', 'Maureen', 'Philip', 'Lorraine'], LN = ['Ashford', 'Bellamy', 'Crane', 'Draper', 'Ellison', 'Fairbanks'];
  for (let i = 0; i < 1400; i++) {
    const ago = rnd() * 21 * 864e5, first = now - ago, ch = rnd() < 0.55 ? 'google' : 'meta', mobile = rnd() < (ch === 'meta' ? 0.85 : 0.6);
    const s = { first_at: first, last_at: first, attr: { utm_source: ch, utm_campaign: ch === 'google' ? 'intc_class_action' : 'intc_lead_plaintiff', utm_content: pick(ADS[ch]), [ch === 'google' ? 'gclid' : 'fbclid']: '1' }, mobile, blocks: {} };
    s.scroll = Math.round(15 + rnd() * 85);
    if (ago < 10 * 864e5) { const r = rnd(); s.variant = r < 0.08 ? 'i' : r < 0.54 ? 'a' : 'b'; if (rnd() < 0.04) s.clicks = { call_click: true }; if (s.variant === 'i' && rnd() < 0.15) s.clicks = { li_book_click: true }; }
    s.started = rnd() < (ch === 'google' ? 0.34 : 0.22);
    if (s.started && rnd() < 0.07) s.blocks.outside_only = true;
    if (s.started && rnd() < 0.05) s.blocks.no_amount = true;
    s.step2 = s.started && !s.blocks.outside_only && rnd() < 0.62;
    if (s.step2) { s.amount = pick(Object.keys(AMOUNT_LABEL)); s.windows = [pick(['2026-07', '2026-08', '2026-09', '2026-10'])]; }
    s.typed = s.step2 && rnd() < 0.74;
    s.submitted = s.typed && rnd() < 0.68;
    s.time_ms = Math.round((s.submitted ? 150 : s.started ? 95 : 28) * 1000 * (0.3 + rnd() * 1.6));
    s.last_at = first + s.time_ms;
    if (s.typed && !s.submitted) {
      const fn = pick(FN), ln = pick(LN), r = rnd();
      s.contact = { first_name: fn, last_name: r < 0.8 ? ln : '', email: r < 0.85 ? `${fn}.${ln}`.toLowerCase() + '@example.com' : '', phone: r > 0.3 ? `(555) 01${i % 10}-${String(1000 + i).slice(-4)}` : '' };
      s.consent = rnd() < 0.3;
    }
    out.push(s);
  }
  return out;
}

function csv(rows) {
  const cols = ['received_pt', 'tier', 'priority', 'name', 'email', 'phone', 'invested', 'bought', 'consent', 'pipedrive_deal', 'stage', 'owner', 'first_touch_pt', 'first_touch_by', 'response_minutes', 'touches', 'channel', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'click_id', 'test', 'landing_page', 'investor_type', 'organization'];
  const q = (v) => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`;
  return [cols.join(',')].concat(rows.map((r) => [fmtDT(r.created), r.tier, r.priority ? 'yes' : '', r.name, r.email, r.phone, r.amount, r.windows, r.consent ? 'yes' : 'no', r.dealId || (r.pdOk ? '' : r.pdSkipped ? 'not sent' : 'NOT SYNCED'), r.stage, r.owner, r.firstAt ? fmtDT(r.firstAt) : '', r.firstBy, r.firstAt ? Math.round((r.firstAt - r.created) / 60000) : '', r.touches, r.channel, r.utm.s, r.utm.m, r.utm.c, r.utm.ct, r.utm.t, r.click, r.test ? 'yes' : '', r.page === 'li' ? 'large-investors' : r.page ? 'main' : '', INV_LABEL[r.investorType] || '', r.org || ''].map(q).join(','))).join('\n');
}


/* ---------------- demo data (?demo=1) ---------------- */
function mockData() {
  let seed = 42; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const FN = ['Michael', 'Linda', 'Robert', 'Susan', 'David', 'Karen', 'James', 'Patricia', 'Richard', 'Nancy', 'Thomas', 'Barbara', 'Steven', 'Elaine', 'Mark', 'Diane', 'Paul', 'Carol', 'Gary', 'Janet', 'Howard', 'Ruth', 'Kenneth', 'Gail', 'Alan', 'Joan', 'Martin', 'Ellen'];
  const LN = ['Whitaker', 'Okafor', 'Lindqvist', 'Brennan', 'Castellano', 'Hargrove', 'Nakamura', 'Feldman', 'Abernathy', 'Rosales', 'Pemberton', 'Kowalski', 'Delacroix', 'Sorensen', 'Iyer', 'Gallagher', 'Moreau', 'Thibodeaux', 'Vasquez', 'Holloway'];
  const AMT = [['under_250k', 'Under $250K', 0, 'D'], ['250k_500k', '$250K to $500K', 250000, 'C'], ['500k_1m', '$500K to $1M', 500000, 'B'], ['1m_plus', '$1M or more', 1000000, 'A']];
  const AMTW = [0.70, 0.18, 0.12];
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
      received_at: new Date(created).toISOString(), pd: { ok: !syncFail, deal_id: dealId, error: syncFail ? 'pipedrive POST /api/v2/deals 429: rate limited' : null },
      book_click_at: prio && rnd() < 0.7 ? new Date(created + 3e5).toISOString() : undefined,
      booking: prio && rnd() < 0.45 ? { at: new Date(created + 6e5).toISOString(), start_time: new Date(created + (1 + rnd() * 3) * 864e5).toISOString(), status: rnd() < 0.1 ? 'canceled' : 'booked', verified: true } : undefined });
    if (i % 9 === 4) Object.assign(leads[leads.length - 1], { variant: 'i', investor_type: ['fund', 'family_office', 'individual', 'advisor'][i % 4], organization: i % 4 === 2 ? '' : 'Demo Capital ' + i });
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
const VIEW_PATH = { leads: '/admin', pipeline: '/admin/pipeline', analytics: '/admin/analytics', landing: '/admin/landing', calls: '/admin/calls', export: '/admin/export' };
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
  res.setHeader('Set-Cookie', [auth.sessionCookie(auth.makeSession(c)), internal.internalCookie()]);
  res.setHeader('Location', next);
  return res.status(303).end();
}

/* ---------------- handler ---------------- */
module.exports = async (req, res) => {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Cache-Control', 'no-store');
  const view = (req.query && req.query.view) || 'leads';

  if (view === 'logout') {
    res.setHeader('Set-Cookie', auth.clearCookies());
    res.setHeader('Location', '/admin/login'); return res.status(303).end();
  }
  if (view === 'login') return loginRoute(req, res);

  // Every other admin view needs a valid session.
  if (!auth.sessionValid(req)) {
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
    if (view === 'landing') {
      const days = [7, 30, 90].includes(Number(req.query.days)) ? Number(req.query.days) : 30;
      const pg = PAGES.some(([k]) => k === req.query.page) ? req.query.page : '';
      const [sessions, lds, adRows] = demo ? [mockSessions(), mockData().leads, mockAdRows(mockData().leads)] : await Promise.all([loadSessions(days), loadLeads(), adspend.load(SPEND_SINCE).catch(() => [])]);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.status(200).send(page('Landing page', 'landing', viewLanding(sessions, lds, test, days, demo, adRows, pg), { test, demo, stamp: `Loaded ${fmtDT(Date.now())}.` }));
    }
    if (view === 'sync') {
      if (req.method !== 'POST') { res.setHeader('Location', '/admin/analytics'); return res.status(303).end(); }
      if (!demo) await Promise.all([adspend.sync(90), callrail.sync(90), calendly.refresh(), pd.ensureWebhooks()]);
      res.setHeader('Location', '/admin/analytics' + (demo ? '?demo=1' : '')); return res.status(303).end();
    }
    if (view === 'slacktest') {
      if (req.method !== 'POST') { res.setHeader('Location', '/admin/analytics'); return res.status(303).end(); }
      let ok = false;
      if (!demo && slackUrl()) {
        const r = await fetch(slackUrl(), { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: ':white_check_mark: INTC Lead Alerts connected. New leads and Pipedrive status changes will post here.' }) }).catch(() => null);
        ok = !!(r && r.ok);
        var why = r ? `HTTP ${r.status} ${(await r.text().catch(() => '')).slice(0, 60)}` : 'network error';
        var shape = (() => { const u = String(slackUrl()).trim(); return /^https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]+\/B[A-Z0-9]+\/[A-Za-z0-9]+$/.test(u) ? 'looks like a webhook URL' : `not a webhook URL shape (starts "${u.slice(0, 30)}…", length ${u.length})`; })();
        console.log('[slacktest]', ok, why, shape);
      }
      await pd.redis(['SET', 'slack:test', JSON.stringify({ ok, at: new Date().toISOString(), configured: !!slackUrl(), why: typeof why === 'string' ? why : '', shape: typeof shape === 'string' ? shape : '' })]).catch(() => {});
      res.setHeader('Location', '/admin/analytics' + (demo ? '?demo=1' : '')); return res.status(303).end();
    }
    if (view === 'pdpush') {
      // Send a stored lead to Pipedrive by hand (leads skipped under the old $500K-only rule).
      if (req.method !== 'POST') { res.setHeader('Location', '/admin'); return res.status(303).end(); }
      let body = req.body || {};
      if (typeof body === 'string') body = Object.fromEntries(new URLSearchParams(body));
      const id = String(body.id || '');
      if (!demo && /^[A-Za-z0-9_.:-]{4,80}$/.test(id)) {
        const raw = await pd.redis(['GET', 'lead:' + id]);
        const doc = raw ? JSON.parse(raw) : null;
        if (doc && !doc.pd?.ok) {
          const r = await require('./lead').pushPipedrive(doc, doc);
          doc.pd = { ok: !!r.ok, deal_id: r.deal_id || null, person_id: r.person_id || null, error: r.error || null, skipped: null, at: new Date().toISOString(), manual: true };
          await pd.redis(['SET', 'lead:' + id, JSON.stringify(doc)]);
          if (r.deal_id) {
            await pd.redis(['SET', 'intc:dealinfo:' + r.deal_id, JSON.stringify({ lead_id: id, name: `${doc.first_name || ''} ${doc.last_name || ''}`.trim(), tier: doc.lead_tier, amount: doc.amount_label, priority: !!doc.priority })]);
            await pd.redis(['SADD', 'intc:deals', String(r.deal_id)]);
          }
          console.log('[pdpush]', id, r.ok ? 'deal ' + r.deal_id : r.error);
        }
      }
      res.setHeader('Location', '/admin' + (demo ? '?demo=1' : '')); return res.status(303).end();
    }
    if (view === 'marktest') {
      if (req.method !== 'POST') { res.setHeader('Location', '/admin/landing'); return res.status(303).end(); }
      let body = req.body || {};
      if (typeof body === 'string') body = Object.fromEntries(new URLSearchParams(body));
      const sid = String(body.sid || '');
      if (!demo && /^[a-z0-9]{8,40}$/i.test(sid)) {
        const raw = await pd.redis(['GET', 'lp:s:' + sid]);
        if (raw) { const d = JSON.parse(raw); const on = !(d.test && d.marked); d.test = on || !!d.internal; d.marked = on; await pd.redis(['SET', 'lp:s:' + sid, JSON.stringify(d), 'KEEPTTL']); }
      }
      res.setHeader('Location', '/admin/landing?test=1' + (demo ? '&demo=1' : '') + '#recent'); return res.status(303).end();
    }
    if (view === 'calls') {
      const [calls, lds, st] = demo ? [mockCalls(mockData().leads), mockData().leads, { ok: true, rows: 0, since: 'demo', until: 'demo' }] : await Promise.all([callrail.load(0).catch(() => []), loadLeads(), callrail.lastStatus()]);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.status(200).send(page('Calls', 'calls', viewCalls(calls, lds, test, st), { test, demo, stamp: `Loaded ${fmtDT(Date.now())}.` }));
    }
    let leads, P, spend; const X = { demo };
    if (demo) { ({ leads, P, spend } = mockData()); X.adRows = mockAdRows(leads); X.sessions = mockSessions(); X.calls = mockCalls(leads); X.callStatus = { ok: true, rows: X.calls.length, since: 'demo', until: 'demo' }; X.status = { at: new Date().toISOString(), since: 'demo', until: 'demo', google: { ok: true, rows: 0, spend: 0 }, meta: { ok: true, rows: 0, spend: 0 } }; }
    else {
      let tokens;
      [leads, spend, tokens] = await Promise.all([loadLeads(), loadSpend(), pd.loadTokens().catch(() => null)]);
      const knownIds = new Set(leads.map((l) => Number(l.pd?.deal_id)).filter(Boolean));
      if (knownIds.size) pd.redis(['SADD', 'intc:deals', ...[...knownIds].map(String)]).catch(() => {});
      P = await loadPipedrive(knownIds);
      if (view === 'leads') X.adRows = await adspend.load(SPEND_SINCE).catch(() => []);
      if (view === 'analytics') [X.adRows, X.status, X.sessions, X.calls, X.callStatus] = await Promise.all([adspend.load(SPEND_SINCE).catch(() => []), adspend.lastStatus(), loadSessions(90).catch(() => []), callrail.load(0).catch(() => []), callrail.lastStatus()]);
      if (view === 'analytics') { X.calStatus = await calendly.lastStatus(); try { X.slackTest = JSON.parse((await pd.redis(['GET', 'slack:test'])) || 'null'); } catch (e) {} try { X.hooks = JSON.parse((await pd.redis(['GET', 'pd:hooks:status'])) || 'null'); } catch (e) {} }
      P.domain = tokens?.api_domain || '';
    }
    const rows = joinRows(leads, P);
    if (!demo && P.connected && view === 'leads') await explainMissing(rows, P).catch(() => {});
    if (view === 'export') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="sbs-intc-leads-${fmtDay(Date.now())}.csv"`);
      return res.status(200).send(csv(rows.filter((r) => test || !r.test)));
    }
    const stamp = `Loaded ${fmtDT(Date.now())}.`;
    const html = view === 'pipeline' ? page('Pipeline', 'pipeline', viewPipeline(rows, P, test), { test, demo, stamp })
      : view === 'analytics' ? page('Analytics', 'analytics', viewAnalytics(rows, P, spend, test, X), { test, demo, stamp })
      : page('Leads', 'leads', viewLeads(rows, P, test, X.adRows || []), { test, demo, stamp });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(200).send(html);
  } catch (e) {
    console.error('[admin]', e);
    return res.status(500).send('Admin error: ' + esc(e.message));
  }
};
