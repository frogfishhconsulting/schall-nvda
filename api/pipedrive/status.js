// Quick check: is Pipedrive connected? Returns no secrets.
const { loadTokens, redisCfg, api } = require('../../lib/pipedrive');
module.exports = async (req, res) => {
  const env = { client_id: !!process.env.PIPEDRIVE_CLIENT_ID, client_secret: !!process.env.PIPEDRIVE_CLIENT_SECRET, database: !!redisCfg(), slack: !!process.env.SLACK_WEBHOOK_URL };
  env.storage_var_names = Object.keys(process.env).filter((k) => /REDIS|KV_|UPSTASH/.test(k));
  let t = null;
  try { t = await loadTokens(); } catch (e) { env.database_error = e.message; }
  let pipedrive = null;
  if (t) {
    pipedrive = {};
    try { const me = await api('GET', '/api/v1/users/me'); pipedrive.company = me.data?.company_name || null; pipedrive.installed_by = me.data?.name || null; pipedrive.installed_by_id = me.data?.id || null; } catch (e) { pipedrive.me_error = e.message.slice(0, 160); }
    // Counts only, no names: this endpoint is public.
    try { const d = await api('GET', `/api/v2/deals?pipeline_id=${process.env.PIPEDRIVE_PIPELINE_ID || 1}&sort_by=add_time&sort_direction=desc&limit=100`); const intc = (d.data || []).filter((x) => /^INTC \|/.test(x.title || '')); pipedrive.intc_deals_recent = intc.length; pipedrive.latest_intc_deal_at = intc[0]?.add_time || null; pipedrive.latest_intc_deal_link = intc[0] ? `${t.api_domain}/deal/${intc[0].id}` : null; pipedrive.latest_intc_deal_stage_id = intc[0]?.stage_id || null; } catch (e) { pipedrive.deals_error = e.message.slice(0, 200); }
    try { const st = await api('GET', '/api/v2/stages?pipeline_id=1'); pipedrive.pipeline_1_stages = (st.data || []).map((x) => ({ id: x.id, name: x.name, order: x.order_nr })); } catch (e) { pipedrive.stages_error = e.message.slice(0, 200); }
    try { const pl = await api('GET', '/api/v2/pipelines'); pipedrive.pipelines = (pl.data || []).map((x) => ({ id: x.id, name: x.name })); } catch (e) { pipedrive.pipelines_error = e.message.slice(0, 200); }
    try { const w = await api('GET', '/api/v1/webhooks'); pipedrive.webhooks = (w.data || []).map((x) => `${x.event_object}.${x.event_action}`); } catch (e) { pipedrive.webhooks_error = e.message.slice(0, 160); }
  }
  res.status(200).json({ pipedrive, ready_to_share: env.client_id && env.client_secret && env.database && !env.database_error, connected: !!t, connected_at: t?.connected_at || null, env });
};
