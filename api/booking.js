// Records a Calendly booking on the lead it came from (the landing page's thank-you screen).
// Body (text/plain JSON): { lead_id, event_uri, invitee_uri } for a booking, or { lead_id, type: 'click' }
// when the visitor clicks "Book a call". Only stamps a lead that exists.
// Reported by the visitor's browser; with CALENDLY_TOKEN set, lib/calendly.js confirms it
// against Calendly and keeps the scheduled time and cancellations current.
const pd = require('../lib/pipedrive');
const slackUrl = require('../lib/slackurl');

const LEAD = /^lead_\d{10,16}_[a-z0-9]{1,12}$/;
const CASES_LEAD = /^cl_[a-z0-9]{6,20}$/; // cases.schallfirm.com leads (stored under cases:lead:)
const URI = (kind) => new RegExp(`^https://api\\.calendly\\.com/scheduled_events/[A-Za-z0-9-]+${kind === 'invitee' ? '/invitees/[A-Za-z0-9-]+' : ''}$`);

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).end();
  try {
    let b = req.body;
    if (typeof b === 'string') { if (b.length > 2000) return res.status(413).end(); b = JSON.parse(b); }
    const id = String(b?.lead_id || '');
    const isCases = CASES_LEAD.test(id);
    if ((!LEAD.test(id) && !isCases) || !pd.redisCfg()) return res.status(204).end();
    const key = (isCases ? 'cases:lead:' : 'lead:') + id;
    const raw = await pd.redis(['GET', key]);
    if (!raw) return res.status(204).end();
    const lead = JSON.parse(raw);
    if (b.type === 'click') {
      if (!lead.book_click_at) { lead.book_click_at = new Date().toISOString(); await pd.redis(['SET', key, JSON.stringify(lead)]); }
      return res.status(204).end();
    }
    if (!lead.booking) {
      const ev = String(b.event_uri || ''), inv = String(b.invitee_uri || '');
      lead.booking = { at: new Date().toISOString(), event_uri: URI('event').test(ev) ? ev : '', invitee_uri: URI('invitee').test(inv) ? inv : '', status: 'booked', verified: false };
      await pd.redis(['SET', key, JSON.stringify(lead)]);
      // Cases leads have no admin page yet, so tell the lead channel.
      if (isCases && slackUrl() && !lead.test) {
        const text = `${lead.qa ? ':test_tube: QA TEST (FrogFish), please ignore. ' : ''}:calendar: *${lead.first_name} ${lead.last_name}* booked a Calendly call  |  ${lead.phone}  |  ${lead.email}  ·  qualifies for ${(lead.qualified_cases || []).join(', ') || 'n/a'}`;
        await fetch(slackUrl(), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) }).catch((e) => console.error('[booking] slack', e.message));
      }
    }
    return res.status(204).end();
  } catch (e) {
    console.error('[booking]', e.message);
    return res.status(204).end();
  }
};
