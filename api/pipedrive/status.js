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
    try { const me = await api('GET', '/api/v1/users/me'); pipedrive.company = me.data?.company_name || null; pipedrive.installed_by = me.data?.name || null; } catch (e) { pipedrive.me_error = e.message.slice(0, 160); }
    try { const w = await api('GET', '/api/v1/webhooks'); pipedrive.webhooks = (w.data || []).map((x) => `${x.event_object}.${x.event_action}`); } catch (e) { pipedrive.webhooks_error = e.message.slice(0, 160); }
  }
  res.status(200).json({ pipedrive, ready_to_share: env.client_id && env.client_secret && env.database && !env.database_error, connected: !!t, connected_at: t?.connected_at || null, env });
};
