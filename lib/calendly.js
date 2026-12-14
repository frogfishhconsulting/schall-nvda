// Optional: confirm Calendly bookings and keep their scheduled time / cancellation current.
// Env: CALENDLY_TOKEN (a Calendly personal access token from the account that owns the booking link).
// Without it, bookings still show (as reported by the visitor's browser), just unverified.
const pd = require('./pipedrive');

async function refresh() {
  const token = process.env.CALENDLY_TOKEN;
  if (!token) return { ok: false, note: 'not configured' };
  const ids = (await pd.redis(['ZREVRANGE', 'leads', '0', '999'])) || [];
  let checked = 0;
  try {
    for (let i = 0; i < ids.length; i += 200) {
      const keys = ids.slice(i, i + 200).map((x) => 'lead:' + x);
      const vals = (await pd.redis(['MGET', ...keys])) || [];
      for (let j = 0; j < vals.length; j++) {
        if (!vals[j]) continue;
        const lead = JSON.parse(vals[j]);
        const bk = lead.booking;
        if (!bk || !bk.event_uri) continue;
        if (bk.verified && (bk.status === 'canceled' || Date.parse(bk.start_time) < Date.now() - 864e5)) continue; // settled
        const get = (u) => fetch(u, { headers: { Authorization: 'Bearer ' + token } }).then((r) => (r.ok ? r.json() : Promise.reject(new Error('calendly ' + r.status))));
        const ev = (await get(bk.event_uri)).resource || {};
        const inv = bk.invitee_uri ? (await get(bk.invitee_uri)).resource || {} : {};
        bk.start_time = ev.start_time || bk.start_time;
        bk.status = ev.status === 'canceled' || inv.status === 'canceled' ? 'canceled' : 'booked';
        bk.verified = true;
        await pd.redis(['SET', keys[j], JSON.stringify(lead)]);
        checked++;
      }
    }
    const st = { ok: true, checked, at: new Date().toISOString() };
    await pd.redis(['SET', 'calendly:status', JSON.stringify(st)]);
    return st;
  } catch (e) {
    const st = { ok: false, error: e.message, at: new Date().toISOString() };
    await pd.redis(['SET', 'calendly:status', JSON.stringify(st)]).catch(() => {});
    return st;
  }
}
async function lastStatus() { try { return JSON.parse((await pd.redis(['GET', 'calendly:status'])) || 'null'); } catch (e) { return null; } }
module.exports = { refresh, lastStatus };
