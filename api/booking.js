// Records a Calendly booking on the lead it came from (the landing page's thank-you screen).
// Body (text/plain JSON): { lead_id, event_uri, invitee_uri } for a booking, or { lead_id, type: 'click' }
// when the visitor clicks "Book a call". Only stamps a lead that exists.
// Reported by the visitor's browser; with CALENDLY_TOKEN set, lib/calendly.js confirms it
// against Calendly and keeps the scheduled time and cancellations current.
const pd = require('../lib/pipedrive');

const LEAD = /^lead_\d{10,16}_[a-z0-9]{1,12}$/;
const URI = (kind) => new RegExp(`^https://api\\.calendly\\.com/scheduled_events/[A-Za-z0-9-]+${kind === 'invitee' ? '/invitees/[A-Za-z0-9-]+' : ''}$`);

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).end();
  try {
    let b = req.body;
    if (typeof b === 'string') { if (b.length > 2000) return res.status(413).end(); b = JSON.parse(b); }
    const id = String(b?.lead_id || '');
    if (!LEAD.test(id) || !pd.redisCfg()) return res.status(204).end();
    const raw = await pd.redis(['GET', 'lead:' + id]);
    if (!raw) return res.status(204).end();
    const lead = JSON.parse(raw);
    if (b.type === 'click') {
      if (!lead.book_click_at) { lead.book_click_at = new Date().toISOString(); await pd.redis(['SET', 'lead:' + id, JSON.stringify(lead)]); }
      return res.status(204).end();
    }
    if (!lead.booking) {
      const ev = String(b.event_uri || ''), inv = String(b.invitee_uri || '');
      lead.booking = { at: new Date().toISOString(), event_uri: URI('event').test(ev) ? ev : '', invitee_uri: URI('invitee').test(inv) ? inv : '', status: 'booked', verified: false };
      await pd.redis(['SET', 'lead:' + id, JSON.stringify(lead)]);
    }
    return res.status(204).end();
  } catch (e) {
    console.error('[booking]', e.message);
    return res.status(204).end();
  }
};
