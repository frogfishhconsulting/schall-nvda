// Lead intake endpoint for the INTC landing page.
// Scores the lead from class-period cost basis, then fans out to whatever is configured:
//   LEAD_WEBHOOK_URL   -> CRM / Zapier / Make (full JSON lead)
//   SLACK_WEBHOOK_URL  -> Slack lead notification
//   META_PIXEL_ID + META_CAPI_TOKEN -> Meta Conversions API (Lead for tier A/B/C, plus QualifiedLead for tier A/B)
// Set these in Vercel: Project > Settings > Environment Variables.

const crypto = require('crypto');
const slackUrl = require('../lib/slackurl');
const pd = require('../lib/pipedrive');

// Keep our own copy of every lead (for /admin), with the Pipedrive sync result.
async function saveLead(record, pdRes) {
  try {
    if (!pd.redisCfg()) return;
    const id = record.lead_id || ('lead_' + Date.now());
    const doc = { ...record, pd: { ok: !!pdRes?.ok, deal_id: pdRes?.deal_id || null, person_id: pdRes?.person_id || null, error: pdRes?.error || null, skipped: pdRes?.skipped || null, at: new Date().toISOString() } };
    delete doc.consent_text_full;
    await pd.redis(['SET', 'lead:' + id, JSON.stringify(doc)]);
    await pd.redis(['ZADD', 'leads', String(Date.now()), id]);
    // Deal -> lead lookup so Pipedrive status alerts can name the lead even after a rename.
    if (pdRes?.deal_id) {
      await pd.redis(['SET', 'intc:dealinfo:' + pdRes.deal_id, JSON.stringify({ lead_id: id, name: `${record.first_name || ''} ${record.last_name || ''}`.trim(), tier: record.lead_tier, amount: record.amount_label, priority: !!record.priority })]);
      await pd.redis(['SADD', 'intc:deals', String(pdRes.deal_id)]);
    }
  } catch (e) {
    console.error('[lead] store', e.message);
  }
}

const CASE = { ticker: 'INTC', start: '2026-07-23', end: '2026-10-29' };

// Tier thresholds (USD). Since Dec 23 the form asks for estimated losses (loss_* buckets); earlier leads were
// scored on amount invested in the class period. Keep in sync with index.html.
const TIERS = [['A', 1000000], ['B', 500000], ['C', 250000], ['D', 0]];
// Value sent to ad platforms per tier, so bidding favors bigger investors. Relative weights, not dollars owed.
const TIER_VALUE = { A: 1000, B: 400, C: 100, D: 10 };
// Leads at or above this get the priority booking link and the Slack ping ($1M+ in losses since Dec 23).
const PRIORITY_MIN = 1000000;

const sha = (v) => crypto.createHash('sha256').update(String(v).trim().toLowerCase()).digest('hex');
const tierFor = (basis) => (TIERS.find(([, min]) => basis >= min) || ['D'])[0];

// Buckets mirror index.html. "min" is the conservative cost basis used for scoring.
const WINDOWS = { '2026-07': 'Jul 23 to 31', '2026-08': 'August', '2026-09': 'September', '2026-10': 'Oct 1 to 29', outside: 'Other dates' };
// Current form (since Dec 23, losses): loss_under_250k (D), loss_250k_500k (C), loss_500k_1m (B), loss_1m_plus (A). Older invested buckets kept so earlier leads still score.
const AMOUNTS = {
  under_250k: ['Under $250K', 0], under_500k: ['Under $500K', 0], '500k_1m': ['$500K to $1M', 500000], '1m_plus': ['$1M or more', 1000000],
  under_100k: ['Under $100K', 0], '100k_250k': ['$100K to $250K', 100000], '250k_500k': ['$250K to $500K', 250000],
  '1m_5m': ['$1M to $5M', 1000000], over_5m: ['Over $5M', 5000000],
  // Losses (current form, since Dec 23).
  loss_under_250k: ['Lost under $250K', 0], loss_250k_500k: ['Lost $250K to $500K', 250000],
  loss_500k_1m: ['Lost $500K to $1M', 500000], loss_1m_plus: ['Lost $1M or more', 1000000],
};

function score(lead) {
  const windows = (Array.isArray(lead.purchase_windows) ? lead.purchase_windows : []).filter((w) => WINDOWS[w]);
  const inPeriod = windows.filter((w) => w !== 'outside');
  const amt = AMOUNTS[lead.amount_bucket] || AMOUNTS.under_250k;
  const basis = inPeriod.length ? amt[1] : 0;
  const tier = tierFor(basis);
  return {
    purchase_windows: windows,
    purchase_window_labels: inPeriod.map((w) => WINDOWS[w]),
    also_bought_outside_period: windows.includes('outside'),
    amount_bucket: lead.amount_bucket || null,
    amount_label: amt[0],
    est_cost_basis_min: basis,
    lead_tier: tier,
    priority: basis >= PRIORITY_MIN,
    value: TIER_VALUE[tier],
  };
}

// Push the lead into Pipedrive (person + lead + note), if the firm has connected Pipedrive.
async function pushPipedrive(r, s) {
  const t = await pd.loadTokens().catch(() => null);
  if (!t) return { ok: false, error: 'pipedrive_not_connected' };
  const fmt = (n) => '$' + Number(n).toLocaleString('en-US');
  try {
    let personId;
    const found = await pd.api('GET', `/api/v2/persons/search?term=${encodeURIComponent(r.email)}&fields=email&exact_match=true&limit=1`);
    personId = found?.data?.items?.[0]?.item?.id;
    if (!personId) {
      const created = await pd.api('POST', '/api/v2/persons', {
        name: `${r.first_name} ${r.last_name}`.trim(),
        emails: [{ value: r.email, primary: true, label: 'work' }],
        phones: [{ value: r.phone, primary: true, label: 'mobile' }],
      });
      personId = created.data.id;
    }
    // Goes into the firm's Deals board: "Ongoing Cases" pipeline, "New Form" column (override via env).
    const deal = await pd.api('POST', '/api/v2/deals', {
      title: `INTC | Tier ${s.lead_tier}${s.priority ? ' PRIORITY' : ''} | ${r.first_name} ${r.last_name} | ${s.amount_label}`,
      person_id: personId,
      pipeline_id: Number(process.env.PIPEDRIVE_PIPELINE_ID || 1),
      stage_id: Number(process.env.PIPEDRIVE_STAGE_ID || 7),
      value: s.est_cost_basis_min,
      currency: 'USD',
    });
    const src = [r.utm_source, r.utm_medium, r.utm_campaign].filter(Boolean).join(' / ') || (r.gclid ? 'google (gclid)' : r.fbclid ? 'meta (fbclid)' : 'direct');
    await pd.api('POST', '/api/v1/notes', {
      deal_id: deal.data.id,
      content: `<b>INTC intake: Tier ${s.lead_tier}${s.priority ? ' (priority, booking link shown)' : ''}</b><br>` +
        `Class-period amount: <b>${s.amount_label}</b>${/^Lost/.test(s.amount_label) ? '' : ' invested'}<br>` +
        `Bought: ${s.purchase_window_labels.join(', ') || 'n/a'}${s.also_bought_outside_period ? ' (also bought outside the class period)' : ''}<br>` +
        (r.investor_type || r.organization ? `Holds INTC as: ${[r.investor_type, r.organization].filter(Boolean).join(', ')}${r.variant === 'i' ? ' (large-investor page)' : ''}<br>` : '') +
        `Source: ${src}<br>` +
        `Consent: SMS/calls ${r.consent?.sms_calls ? 'YES' : 'NO'}, email updates ${r.consent?.email_updates ? 'YES' : 'NO'} (captured ${r.consent?.captured_at || r.received_at}, IP ${r.consent?.ip || 'n/a'}, ${r.consent?.version || ''})<br>Lead ID: ${r.lead_id}`,
    });
    return { ok: true, deal_id: deal.data.id, person_id: personId };
  } catch (e) {
    console.error('[lead] pipedrive', e.message);
    return { ok: false, error: String(e.message || e).slice(0, 300) };
  }
}

async function post(url, body, label) {
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!r.ok) console.error(`[lead] ${label} failed: ${r.status} ${await r.text()}`);
    return r.ok;
  } catch (e) {
    console.error(`[lead] ${label} error: ${e.message}`);
    return false;
  }
}

function metaEvent(name, lead, s, req) {
  const ph = String(lead.phone || '').replace(/\D/g, '');
  return {
    event_name: name,
    event_time: Math.floor(Date.now() / 1000),
    event_id: name === 'Lead' ? lead.event_id : `${lead.event_id}_${name}`,
    action_source: 'website',
    event_source_url: lead.page_url,
    user_data: {
      em: lead.email ? [sha(lead.email)] : undefined,
      ph: ph ? [sha(ph.length === 10 ? '1' + ph : ph)] : undefined,
      fn: lead.first_name ? [sha(lead.first_name)] : undefined,
      ln: lead.last_name ? [sha(lead.last_name)] : undefined,
      fbp: lead.fbp || undefined,
      fbc: lead.fbc || undefined,
      client_ip_address: (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || undefined,
      client_user_agent: req.headers['user-agent'] || undefined,
    },
    custom_data: { case: CASE.ticker, lead_tier: s.lead_tier, value: s.value, currency: 'USD' },
  };
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ ok: false });

  const lead = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
  if (lead.company_website) return res.status(200).json({ ok: true }); // honeypot
  if (!lead.email || !lead.phone || !lead.first_name) return res.status(400).json({ ok: false, error: 'missing_fields' });

  lead.variant = ['a', 'b', 'i'].includes(lead.variant) ? lead.variant : '';
  // Large-investor page (/large-investors) extras.
  const INVESTOR_TYPES = { individual: 'Individual', family_office: 'Family office', fund: 'Fund or institution', advisor: 'Advisor, on behalf of clients' };
  lead.investor_type = INVESTOR_TYPES[lead.investor_type] ? lead.investor_type : '';
  lead.organization = String(lead.organization || '').slice(0, 120);
  // Large-investor page: funds, family offices and advisors must use a work email (individuals may use personal email).
  const FREE_MAIL = /@(gmail|googlemail|yahoo|ymail|rocketmail|hotmail|outlook|live|msn|aol|icloud|me|mac|proton|protonmail|pm|gmx|mail|zoho|yandex|comcast|verizon|att|sbcglobal|bellsouth|cox|charter|optonline|earthlink)\./i;
  if (lead.variant === 'i' && lead.investor_type !== 'individual' && FREE_MAIL.test(String(lead.email))) return res.status(400).json({ ok: false, error: 'work_email_required' });
  const whoLine = [INVESTOR_TYPES[lead.investor_type], lead.organization].filter(Boolean).join(', ');
  const s = score(lead);
  const record = {
    ...lead,
    ...s,
    case: CASE.ticker,
    received_at: new Date().toISOString(),
    consent: { ...(lead.consent || {}), ip: (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || null, user_agent: req.headers['user-agent'] || null },
    lead_id: lead.event_id,
  };

  const jobs = [];

  if (process.env.LEAD_WEBHOOK_URL) jobs.push(post(process.env.LEAD_WEBHOOK_URL, record, 'crm'));

  if (slackUrl()) {
    const fmt = (n) => '$' + Number(n).toLocaleString('en-US');
    const src = [record.utm_source, record.utm_campaign].filter(Boolean).join(' / ') || (record.gclid ? 'google' : record.fbclid ? 'meta' : 'direct');
    // Same layout as the other lead-notification channels. Tier A/B: ping the channel
    // (or SLACK_PRIORITY_MENTION, e.g. "<@U0123ABC>" for one person) so it gets called fast.
    const ping = s.priority ? (process.env.SLACK_PRIORITY_MENTION || '<!here>') + ' ' : '';
    const title = s.priority ? `:rotating_light: PRIORITY lead: call now` : ':new: New INTC lead';
    const body = [
      `${ping}${title}`,
      `*Lead*\n${record.first_name} ${record.last_name}`,
      `*Phone / email*\n${record.phone}  |  ${record.email}`,
      `*Tier*\n${s.lead_tier}  ·  ${s.amount_label}${/^Lost/.test(s.amount_label) ? '' : ' invested'} in the class period`,
      `*Bought*\n${s.purchase_window_labels.join(', ') || '-'}${s.also_bought_outside_period ? ' (+ outside period)' : ''}`,
      ...(whoLine ? [`*Holds INTC as*\n${whoLine}`] : []),
      `*Source*\n${src}`,
      `*OK to call/text*\n${record.consent?.sms_calls ? 'Yes' : 'No'}`,
      '<https://intc.schallfirm.com/admin|Open INTC admin>',
    ].join('\n');
    const f = (k, v) => ({ type: 'mrkdwn', text: `*${k}*\n${v}` });
    jobs.push(post(slackUrl(), { text: `${ping}${title}: ${record.first_name} ${record.last_name} (Tier ${s.lead_tier}, ${s.amount_label})\n${body}`, blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: `${ping}${title.replace(/^(:[a-z_]+:) /, '$1 *')}*` } },
      { type: 'section', fields: [
        f('Lead', `${record.first_name} ${record.last_name}`), f('Tier', `${s.lead_tier}  ·  ${s.amount_label}`),
        f('Phone', record.phone), f('Email', record.email),
        f('Bought', `${s.purchase_window_labels.join(', ') || '-'}${s.also_bought_outside_period ? ' (+ outside period)' : ''}`), f('Source', src),
        f('OK to call/text', record.consent?.sms_calls ? 'Yes' : 'No'),
        ...(whoLine ? [f('Holds INTC as', whoLine)] : []),
      ] },
      { type: 'context', elements: [{ type: 'mrkdwn', text: '<https://intc.schallfirm.com/admin|Open INTC admin>' }] },
    ] }, 'slack'));
  }

  if (process.env.META_PIXEL_ID && process.env.META_CAPI_TOKEN) {
    // $250K+ (tier A/B/C) counts as a Lead for Meta, so it has enough signal to learn from; the tier
    // value still weights bigger investors. Google stays A/B only (browser side). QualifiedLead stays A/B.
    const events = ['A', 'B', 'C'].includes(s.lead_tier) ? [metaEvent('Lead', record, s, req)] : [];
    if (s.lead_tier === 'A' || s.lead_tier === 'B') events.push(metaEvent('QualifiedLead', record, s, req));
    const v = process.env.META_API_VERSION || 'v21.0';
    const body = { data: events };
    if (process.env.META_TEST_EVENT_CODE) body.test_event_code = process.env.META_TEST_EVENT_CODE;
    if (events.length) jobs.push(post(`https://graph.facebook.com/${v}/${process.env.META_PIXEL_ID}/events?access_token=${process.env.META_CAPI_TOKEN}`, body, 'meta_capi'));
  }

  // $250K+ (tier A/B/C) goes to Pipedrive so the firm sees every lead we pay for at that level.
  // Under-$250K (D) leads are still saved here and shown in /admin. Under-$500K submitters see the lead-plaintiff screen.
  const toPipedrive = ['A', 'B', 'C'].includes(s.lead_tier);
  const pdJob = toPipedrive ? pushPipedrive(record, s) : Promise.resolve({ ok: false, skipped: 'under_250k' });
  jobs.push(pdJob);

  await Promise.all(jobs);
  const pdRes = await pdJob;
  await saveLead(record, pdRes);
  console.log(`[lead] ${record.lead_id} tier=${s.lead_tier} amount=${s.amount_bucket} src=${record.utm_source || record.gclid ? 'paid' : 'direct'}`);

  return res.status(200).json({ ok: true, lead_tier: s.lead_tier, priority: s.priority, value: s.value });
};

// Used by /admin to send a lead to Pipedrive by hand (e.g. one skipped under an older tier rule).
module.exports.pushPipedrive = pushPipedrive;
