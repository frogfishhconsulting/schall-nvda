// Lead intake for the multi-case page (/cases). Separate from api/lead.js so the INTC flow and its admin stay as they are.
// One submission can cover several cases. Each case is scored on its own against the firm's minimum loss for that case
// (from Adam Rosen, Dec 24 2026). A case "qualifies" when the investor bought in the class period (or isn't sure)
// and the loss bucket's floor is at or above that case's minimum.
// Fans out to: Pipedrive (one deal per qualifying case), Slack, Meta CAPI (Lead when anything qualifies), Redis (cases:leads).

const crypto = require('crypto');
const slackUrl = require('../lib/slackurl');
const pd = require('../lib/pipedrive');

// Keep in sync with CASES in cases.html.
const CASES = {
  len:  { ticker: 'LEN',  name: 'Lennar',           min: 100000, deadline: '2027-01-11', period: 'Feb 7, 2025 to Oct 2, 2026' },
  frvo: { ticker: 'FRVO', name: 'Fervo Energy',     min: 100000, deadline: '2027-01-18', period: 'May 13, 2026 IPO' },
  fmc:  { ticker: 'FMC',  name: 'FMC Corporation',  min: 150000, deadline: '2027-01-19', period: 'Feb 4, 2026 to Oct 14, 2026' },
  ba:   { ticker: 'BA',   name: 'Boeing',           min: 100000, deadline: '2027-02-02', period: 'Jul 28, 2026 to Oct 26, 2026' },
  cbrs: { ticker: 'CBRS', name: 'Cerebras Systems', min: 250000, deadline: '2027-02-22', period: 'May 14, 2026 IPO' },
};
// Loss buckets: [label, floor]. The form offers three per case: under the minimum, minimum to $500K, $500K or more. "unsure" has no floor and never auto-qualifies.
const LOSS = {
  lt_100k: ['Lost under $100K', 0], lt_150k: ['Lost under $150K', 0], lt_250k: ['Lost under $250K', 0],
  '100k_250k': ['Lost $100K to $250K', 100000], '150k_250k': ['Lost $150K to $250K', 150000],
  '250k_500k': ['Lost $250K to $500K', 250000], '100k_500k': ['Lost $100K to $500K', 100000], '150k_500k': ['Lost $150K to $500K', 150000],
  '500k_plus': ['Lost $500K or more', 500000], '500k_1m': ['Lost $500K to $1M', 500000], '1m_plus': ['Lost $1M or more', 1000000],
  unsure: ['Not sure of loss', 0],
};
const BOUGHT = {
  yes: 'Bought in the class period', no: 'Bought only outside the class period', unsure: 'Not sure when',
  ipo: 'Bought in the IPO', after_ipo: 'Bought on the market after the IPO',
};
const INVESTOR_TYPES = { individual: 'Individual', family_office: 'Family office', fund: 'Fund or institution', advisor: 'Advisor, on behalf of clients' };
// Relative value sent to ad platforms, so bidding favors bigger losses. Not dollars owed.
const valueFor = (floor) => (floor >= 1000000 ? 1000 : floor >= 500000 ? 400 : floor >= 250000 ? 100 : 40);

const sha = (v) => crypto.createHash('sha256').update(String(v).trim().toLowerCase()).digest('hex');
const money = (n) => '$' + Number(n).toLocaleString('en-US');

function scoreCase(key, a) {
  const c = CASES[key];
  const bought = BOUGHT[a?.bought] ? a.bought : 'unsure';
  const loss = LOSS[a?.loss] ? a.loss : 'unsure';
  const floor = LOSS[loss][1];
  // Meets criteria only when they confirm buying in the class period (or the IPO) AND the loss clears the case minimum.
  // Only these go to Pipedrive and count as conversions.
  const confirmed = bought !== 'no' && bought !== 'unsure';
  const qualified = confirmed && loss !== 'unsure' && floor >= c.min;
  // Worth a human look in Slack only: big enough loss but unsure of purchase timing, or confirmed purchase with unknown loss.
  const review = !qualified && bought !== 'no' && ((bought === 'unsure' && loss !== 'unsure' && floor >= c.min) || (confirmed && loss === 'unsure'));
  return { key, ticker: c.ticker, name: c.name, min: c.min, bought, bought_label: BOUGHT[bought], loss, loss_label: LOSS[loss][0], floor, qualified, review };
}

async function saveLead(record) {
  try {
    if (!pd.redisCfg()) return;
    const doc = { ...record };
    delete doc.consent_text_full;
    await pd.redis(['SET', 'cases:lead:' + record.lead_id, JSON.stringify(doc)]);
    await pd.redis(['ZADD', 'cases:leads', String(Date.now()), record.lead_id]);
  } catch (e) {
    console.error('[cases-lead] store', e.message);
  }
}

async function pushPipedrive(r, results) {
  const t = await pd.loadTokens().catch(() => null);
  if (!t) return [{ ok: false, error: 'pipedrive_not_connected' }];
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
    const src = [r.utm_source, r.utm_medium, r.utm_campaign].filter(Boolean).join(' / ') || (r.gclid ? 'google (gclid)' : r.fbclid ? 'meta (fbclid)' : 'direct');
    const who = [INVESTOR_TYPES[r.investor_type], r.organization].filter(Boolean).join(', ');
    const allLines = results.map((x) => `${x.ticker}: ${x.bought_label}, ${x.loss_label}${x.qualified ? ' (meets ' + money(x.min) + ' minimum)' : ''}`).join('<br>');
    const out = [];
    for (const x of results.filter((y) => y.qualified)) {
      const deal = await pd.api('POST', '/api/v2/deals', {
        title: `${r.qa ? 'QA TEST (FrogFish, ignore) | ' : ''}${x.ticker} | Qualified | ${r.first_name} ${r.last_name} | ${x.loss_label}`,
        person_id: personId,
        pipeline_id: Number(process.env.PIPEDRIVE_PIPELINE_ID || 1),
        stage_id: Number(process.env.PIPEDRIVE_STAGE_ID || 7),
        value: x.floor,
        currency: 'USD',
      });
      await pd.api('POST', '/api/v1/notes', {
        deal_id: deal.data.id,
        content: `<b>${x.name} (${x.ticker}) intake from the multi-case page</b><br>` +
          `${x.bought_label}. <b>${x.loss_label}</b> (firm minimum for ${x.ticker}: ${money(x.min)}).<br>` +
          `Lead plaintiff deadline: ${CASES[x.key].deadline}<br>` +
          (who ? `Investing as: ${who}<br>` : '') +
          `All answers:<br>${allLines}<br>` +
          `Source: ${src}<br>` +
          `Consent: calls/texts/email ${r.consent?.sms_calls ? 'YES' : 'NO'} (captured ${r.consent?.captured_at || r.received_at}, IP ${r.consent?.ip || 'n/a'}, ${r.consent?.version || ''})<br>Lead ID: ${r.lead_id}`,
      });
      out.push({ ok: true, ticker: x.ticker, deal_id: deal.data.id, person_id: personId });
    }
    return out;
  } catch (e) {
    console.error('[cases-lead] pipedrive', e.message);
    return [{ ok: false, error: String(e.message || e).slice(0, 300) }];
  }
}

async function post(url, body, label) {
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!r.ok) console.error(`[cases-lead] ${label} failed: ${r.status} ${await r.text()}`);
    return r.ok;
  } catch (e) {
    console.error(`[cases-lead] ${label} error: ${e.message}`);
    return false;
  }
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ ok: false });
  let lead;
  try { lead = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {}; } catch { return res.status(400).json({ ok: false }); }
  if (lead.company_website) return res.status(200).json({ ok: true }); // honeypot
  if (!lead.email || !lead.phone || !lead.first_name) return res.status(400).json({ ok: false, error: 'missing_fields' });

  const keys = (Array.isArray(lead.cases) ? lead.cases : []).filter((k) => CASES[k]);
  if (!keys.length) return res.status(400).json({ ok: false, error: 'no_case' });
  const answers = lead.answers && typeof lead.answers === 'object' ? lead.answers : {};
  const results = keys.map((k) => scoreCase(k, answers[k]));
  const qualified = results.filter((x) => x.qualified);
  const top = Math.max(0, ...qualified.map((x) => x.floor));

  const record = {
    first_name: String(lead.first_name).slice(0, 80), last_name: String(lead.last_name || '').slice(0, 80),
    email: String(lead.email).slice(0, 160), phone: String(lead.phone).slice(0, 40),
    investor_type: INVESTOR_TYPES[lead.investor_type] ? lead.investor_type : '',
    organization: String(lead.organization || '').slice(0, 120),
    results, qualified_cases: qualified.map((x) => x.ticker), top_loss_floor: top,
    utm_source: lead.utm_source || '', utm_medium: lead.utm_medium || '', utm_campaign: lead.utm_campaign || '', utm_content: lead.utm_content || '', utm_term: lead.utm_term || '',
    gclid: lead.gclid || '', fbclid: lead.fbclid || '', fbp: lead.fbp || '', fbc: lead.fbc || '',
    page_url: String(lead.page_url || '').slice(0, 500), landing_case: CASES[lead.landing_case] ? lead.landing_case : '', lp_variant: /^(list|case)$/.test(lead.lp_variant || '') ? lead.lp_variant : '',
    page: 'cases', received_at: new Date().toISOString(),
    consent: { ...(lead.consent || {}), ip: (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || null, user_agent: req.headers['user-agent'] || null },
    lead_id: String(lead.event_id || 'cl_' + Date.now()).slice(0, 80),
    test: !!lead.test,
    qa: !lead.test && lead.qa === 'frogfish',  // QA lead: Slack and Pipedrive run, labeled as a test; no Meta conversion, no ping
  };

  const jobs = [];
  if (process.env.LEAD_WEBHOOK_URL) jobs.push(post(process.env.LEAD_WEBHOOK_URL, record, 'crm'));

  if (slackUrl() && !record.test) {
    const priority = top >= 500000 && !record.qa;
    const ping = priority ? (process.env.SLACK_PRIORITY_MENTION || '<!here>') + ' ' : '';
    const title = qualified.length ? `${priority ? ':rotating_light:' : ':new:'} Multi-case lead: qualifies for ${qualified.map((x) => x.ticker).join(', ')}` : ':information_source: Multi-case lead (below minimums)';
    const src = [record.utm_source, record.utm_campaign].filter(Boolean).join(' / ') || (record.gclid ? 'google' : record.fbclid ? 'meta' : 'direct');
    const lines = results.map((x) => `${x.qualified ? ':white_check_mark:' : x.review ? ':grey_question:' : ':x:'} *${x.ticker}*  ${x.bought_label}, ${x.loss_label}  (min ${money(x.min)})`).join('\n');
    const who = [INVESTOR_TYPES[record.investor_type], record.organization].filter(Boolean).join(', ');
    const text = [`${record.qa ? ':test_tube: QA TEST (FrogFish), please ignore. ' : ''}${ping}${title}`, `*${record.first_name} ${record.last_name}*  |  ${record.phone}  |  ${record.email}`, lines, who ? `Investing as: ${who}` : '', `Source: ${src}${record.lp_variant ? `  ·  Landing test: ${record.lp_variant === 'list' ? 'case list' : 'case page'} (${record.landing_case.toUpperCase()} ad)` : ''}  ·  OK to call/text: ${record.consent?.sms_calls ? 'Yes' : 'No'}`].filter(Boolean).join('\n');
    jobs.push(post(slackUrl(), { text }, 'slack'));
  }

  if (process.env.META_PIXEL_ID && process.env.META_CAPI_TOKEN && qualified.length && !record.test && !record.qa) {
    const ph = record.phone.replace(/\D/g, '');
    const ev = {
      event_name: 'Lead', event_time: Math.floor(Date.now() / 1000), event_id: record.lead_id, action_source: 'website', event_source_url: record.page_url,
      user_data: {
        em: [sha(record.email)], ph: ph ? [sha(ph.length === 10 ? '1' + ph : ph)] : undefined,
        fn: [sha(record.first_name)], ln: record.last_name ? [sha(record.last_name)] : undefined,
        fbp: record.fbp || undefined, fbc: record.fbc || undefined,
        client_ip_address: record.consent.ip || undefined, client_user_agent: record.consent.user_agent || undefined,
      },
      custom_data: { case: qualified.map((x) => x.ticker).join(','), page: 'cases', value: valueFor(top), currency: 'USD' },
    };
    const body = { data: [ev] };
    if (process.env.META_TEST_EVENT_CODE) body.test_event_code = process.env.META_TEST_EVENT_CODE;
    jobs.push(post(`https://graph.facebook.com/${process.env.META_API_VERSION || 'v21.0'}/${process.env.META_PIXEL_ID}/events?access_token=${process.env.META_CAPI_TOKEN}`, body, 'meta_capi'));
  }

  const pdJob = qualified.length && !record.test ? pushPipedrive(record, results) : Promise.resolve([]);
  jobs.push(pdJob);
  await Promise.all(jobs);
  record.pd = await pdJob;
  await saveLead(record);
  console.log(`[cases-lead] ${record.lead_id} cases=${keys.join(',')} qualified=${record.qualified_cases.join(',') || 'none'}`);

  return res.status(200).json({ ok: true, qualified: record.qualified_cases, value: qualified.length ? valueFor(top) : 0, priority: top >= 500000 });
};

module.exports.scoreCase = scoreCase;
module.exports.CASES = CASES;
