// One-time job (private schedule target, no public URL): delete the Pipedrive deals and contact made by one confirmed
// spam burst. Removed from the repo after it runs. Refuses to act unless the records look exactly as expected.
const { handleSchedule } = require('@vercel/schedules');
const pd = require('../lib/pipedrive');
const FROM = Date.parse('2026-12-31T23:56:30Z'), TO = Date.parse('2026-12-31T23:59:00Z');
const COUNTS = ['activities_count', 'notes_count', 'files_count', 'email_messages_count'];
const stop = (why) => { throw new Error('stopped: ' + why); };

async function run(log = (m) => console.log('[spam-cleanup]', m)) {
  const ids = await pd.redis(['ZRANGEBYSCORE', 'cases:leads', String(FROM), String(TO + 60000)]);
  const leads = (ids.length ? await pd.redis(['MGET', ...ids.map((i) => 'cases:lead:' + i)]) : []).map((v) => JSON.parse(v))
    .filter((l) => { const t = Date.parse(l.received_at); return t >= FROM && t < TO; });
  if (leads.length !== 5 || new Set(leads.map((l) => l.email.toLowerCase())).size !== 1) stop(`expected 5 leads from one email, found ${leads.length}`);
  const made = leads.flatMap((l) => l.pd || []).filter((x) => x.ok);
  const people = [...new Set(made.map((x) => x.person_id))];
  if (made.length !== 4 || people.length !== 1) stop(`expected 4 deals on 1 contact, found ${made.length} on ${people.length}`);
  const pid = people[0], name = `${leads[0].first_name} ${leads[0].last_name}`.trim();

  const get = (path) => pd.api('GET', path).catch((e) => { if (/ (404|410):/.test(e.message)) return null; throw e; });
  const todo = [];
  for (const m of made) {
    const d = (await get('/api/v2/deals/' + m.deal_id))?.data;
    if (!d || d.is_deleted) { log(`deal ${m.deal_id} ${m.ticker} already gone`); continue; }
    if (d.person_id !== pid || !d.title.startsWith(`${m.ticker} | Qualified | ${name} |`)) stop(`deal ${m.deal_id} does not match`);
    todo.push(m);
  }
  for (const m of todo) {
    await pd.api('DELETE', '/api/v2/deals/' + m.deal_id);
    const d = (await get('/api/v2/deals/' + m.deal_id))?.data;
    log(`deal ${m.deal_id} ${m.ticker} deleted, verified=${!d || d.is_deleted === true}`);
  }

  const p = (await get(`/api/v2/persons/${pid}?include_fields=${COUNTS.join(',')}`))?.data;
  if (!p || p.is_deleted) return log(`contact ${pid} already gone`);
  const left = ((await pd.api('GET', `/api/v2/deals?person_id=${pid}&limit=100`)).data || []).filter((d) => !d.is_deleted && !made.some((m) => m.deal_id === d.id));
  const added = Date.parse(p.add_time), fresh = added >= FROM && added < TO;
  // Notes are fine only if every one is the untouched intake note our form wrote for these leads.
  const notes = p.notes_count ? (await pd.api('GET', `/api/v1/notes?person_id=${pid}&limit=100`)).data || [] : [];
  const ours = notes.filter((n) => leads.some((l) => String(n.content).includes('Lead ID: ' + l.lead_id)) && Math.abs(Date.parse(n.update_time) - Date.parse(n.add_time)) < 5000);
  log(`notes: ${p.notes_count} on contact, ${notes.length} read, ${ours.length} are our own intake notes`);
  const notesOk = notes.length === p.notes_count && ours.length === notes.length;
  const bad = COUNTS.filter((k) => (k === 'notes_count' ? !notesOk : p[k] !== 0));
  if (p.name !== name || !fresh || left.length || bad.length) return log(`contact ${pid} KEPT: name=${p.name === name} new=${fresh} other_deals=${left.length} ${bad.map((k) => k + '=' + p[k]).join(' ')}`);
  await pd.api('DELETE', '/api/v2/persons/' + pid);
  const q = (await get('/api/v2/persons/' + pid))?.data;
  log(`contact ${pid} deleted, verified=${!q || q.is_deleted === true}`);
}
exports.POST = handleSchedule(async () => { try { await run(); } catch (e) { console.error('[spam-cleanup]', e.message); } });
exports.run = run;
