// Receives Pipedrive webhooks (v2 payloads, v1 tolerated) and posts Slack alerts for:
//  - deal stage changes
//  - call activities logged
// Env: SLACK_WEBHOOK_URL (falls back to logging only)

const { api, webhookPassword, redis } = require('../../lib/pipedrive');
const slackUrl = require('../../lib/slackurl');

const cache = {};
async function lookup(kind, id) {
  if (!id) return null;
  const k = `${kind}:${id}`;
  if (cache[k]) return cache[k];
  try {
    const path = kind === 'stage' ? `/api/v2/stages/${id}` : kind === 'user' ? `/api/v1/users/${id}` : `/api/v2/deals/${id}`;
    const j = await api('GET', path);
    cache[k] = j.data;
    return j.data;
  } catch (e) {
    console.error('[webhook] lookup', k, e.message);
    return null;
  }
}

async function info(id) {
  try { return JSON.parse((await redis(['GET', 'intc:dealinfo:' + id])) || 'null'); } catch (e) { return null; }
}
// Format: emoji + title, then *Lead*, *Tier*, *Update* old -> *new*, optional *By* / *Note*, admin link.
async function card(emoji, title, deal, update, extra = []) {
  const i = (deal?.id && (await info(deal.id))) || {};
  const m = /^INTC \| Tier ([ABCD])[^|]*\|\s*([^|]+?)\s*\|\s*(.+)$/.exec(deal?.title || '');
  const name = i.name || (m ? m[2] : deal?.title) || 'Deal';
  const tier = i.tier || (m ? m[1] : '');
  const amount = i.amount || (m ? m[3] : '');
  const lines = [`${emoji} ${title}`, `*Lead*\n${name}`];
  if (tier || amount) lines.push(`*Tier*\n${[tier, amount].filter(Boolean).join('  ·  ')}`);
  if (update) lines.push(`*Update*\n${update}`);
  extra.forEach(([k, v]) => { if (v) lines.push(`*${k}*\n${v}`); });
  lines.push('<https://intc.schallfirm.com/admin|Open INTC admin>');
  // Two-column fields like the other lead-notification channels; text stays as the plain fallback.
  const fields = [['Lead', name], ['Tier', [tier, amount].filter(Boolean).join('  ·  ')], ['Update', update]].concat(extra).filter(([, v]) => v)
    .map(([k, v]) => ({ type: 'mrkdwn', text: `*${k}*\n${v}` }));
  return { text: lines.join('\n'), blocks: [
    { type: 'section', text: { type: 'mrkdwn', text: `${emoji} *${title}*` } },
    { type: 'section', fields: fields.slice(0, 10) },
    { type: 'context', elements: [{ type: 'mrkdwn', text: '<https://intc.schallfirm.com/admin|Open INTC admin>' }] },
  ] };
}
const STAGE_EMOJI = { 62: ':handshake:', 49: ':handshake:', 50: ':handshake:', 44: ':white_check_mark:', 2: ':page_facing_up:' };

async function slack(msg) {
  const payload = typeof msg === 'string' ? { text: msg } : msg;
  if (!slackUrl()) { console.log('[webhook] slack (not configured):', payload.text); return; }
  await fetch(slackUrl(), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
    .catch((e) => console.error('[webhook] slack', e.message));
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).end();

  const expected = 'Basic ' + Buffer.from(`pipedrive:${webhookPassword()}`).toString('base64');
  if (req.headers.authorization !== expected) return res.status(401).end();

  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
  const meta = body.meta || {};
  const entity = meta.entity || meta.object;               // v2: entity, v1: object
  const action = meta.action;                                // v2: create/change, v1: added/updated
  const cur = body.data || body.current || {};
  const prev = body.previous || {};

  // Only Intel campaign deals (created by the landing page) trigger alerts.
  const isIntc = (title) => /^INTC \|/.test(title || '');
  console.log('[webhook] received', entity || '?', action || '?', (cur && cur.id) || (prev && prev.id) || meta.entity_id || '');
  // Deals our landing page created stay INTC deals even after someone renames them in Pipedrive.
  const known = async (id) => { try { return id ? Number(await redis(['SISMEMBER', 'intc:deals', String(id)])) === 1 : false; } catch (e) { return false; } };
  const intcDeal = async (d) => isIntc(d?.title) || known(d?.id);

  try {
    // INTC deal deleted or merged away: always log it, keep a record for the admin, and alert.
    if (entity === 'deal' && /delete/.test(action || '') && isIntc(prev.title || cur.title)) {
      const id = prev.id || cur.id || meta.entity_id || meta.id;
      const who = await lookup('user', meta.user_id);
      console.log('[webhook] INTC deal deleted', id, prev.title || cur.title, who?.name || meta.user_id || '');
      try { await require('../../lib/pipedrive').redis(['SET', 'pd:deleted:' + id, JSON.stringify({ id, title: prev.title || cur.title, by: who?.name || '', at: new Date().toISOString() })]); } catch (e) {}
      await slack(`:warning: INTC deal deleted in Pipedrive: *${prev.title || cur.title}* (#${id})${who?.name ? ` by ${who.name}` : ''}`);
      return res.status(200).json({ ok: true });
    }
    // INTC deal renamed so it no longer starts with "INTC |" (the admin then can't see it).
    if (entity === 'deal' && isIntc(prev.title) && cur.title && !isIntc(cur.title)) {
      console.log('[webhook] INTC deal renamed', cur.id, prev.title, '->', cur.title);
      await slack(`:pencil2: INTC deal renamed in Pipedrive: *${prev.title}* is now *${cur.title}* (#${cur.id}). The admin still tracks it by deal id.`);
      return res.status(200).json({ ok: true });
    }
    if (entity === 'deal' && !(await intcDeal(cur))) return res.status(200).json({ ok: true, skipped: 'not_intc' });
    if (entity === 'deal' && /change|updated/.test(action) && prev.stage_id != null && prev.stage_id !== cur.stage_id) {
      const [to, from, who] = await Promise.all([lookup('stage', cur.stage_id), lookup('stage', prev.stage_id), lookup('user', meta.user_id || cur.user_id)]);
      await slack(await card(STAGE_EMOJI[cur.stage_id] || ':arrows_counterclockwise:', to?.name || `Stage ${cur.stage_id}`, cur, `${from?.name || prev.stage_id} → *${to?.name || cur.stage_id}*`, [['By', who?.name]]));
    } else if (entity === 'deal' && /change|updated/.test(action) && prev.status && cur.status && prev.status !== cur.status) {
      const who = await lookup('user', meta.user_id || cur.user_id);
      const t = { lost: [':x:', 'Deal lost'], won: [':trophy:', 'Deal won'], open: [':leftwards_arrow_with_hook:', 'Deal reopened'] }[cur.status] || [':arrows_counterclockwise:', 'Status changed'];
      await slack(await card(t[0], t[1], cur, `${prev.status} → *${cur.status}*`, [['Reason', cur.lost_reason], ['By', who?.name]]));
    } else if (entity === 'activity' && /create|added/.test(action) && cur.type === 'call') {
      const [deal, who] = await Promise.all([lookup('deal', cur.deal_id), lookup('user', cur.owner_id || cur.user_id)]);
      if (!(await intcDeal(deal))) return res.status(200).json({ ok: true, skipped: 'not_intc' });
      await slack(await card(':telephone_receiver:', 'Call logged', deal || { id: cur.deal_id }, null, [['By', who?.name], ['Note', cur.subject]]));
    }
  } catch (e) {
    console.error('[webhook] handler', e.message);
  }
  return res.status(200).json({ ok: true });
};
