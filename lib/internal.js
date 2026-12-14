// Internal traffic (FrogFish / firm staff) for landing page metrics.
// A visit counts as internal (shown only with "Show test leads") when any of:
//   - the browser is signed in to /admin, or has signed in before (sbs_internal cookie, 1 year)
//   - the IP is in EXCLUDE_IPS (comma list; IPv6 entries match the whole /64, e.g. "2603:8000:b600:ace1::")
// Visits store a salted hash of the IP's network (never the IP), so adding an IP later also
// reclassifies that network's past visits.
const crypto = require('crypto');

function clientIp(req) {
  return String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || String(req.headers['x-real-ip'] || '');
}
// IPv4 as is; IPv6 cut to its first 4 groups (the /64 a home or office line keeps).
function norm(ip) {
  const s = String(ip || '').trim().toLowerCase().replace(/^::ffff:/, '');
  if (!s) return '';
  if (!s.includes(':')) return s;
  const [head, tail] = s.split('::');
  let groups = head ? head.split(':') : [];
  if (tail !== undefined && groups.length < 4) groups = groups.concat(Array(8 - groups.length - (tail ? tail.split(':').length : 0)).fill('0'));
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':');
}
const salt = () => process.env.ADMIN_SESSION_SECRET || 'sbs';
const netHash = (ip) => { const n = norm(ip); return n ? crypto.createHash('sha256').update(salt() + '|' + n).digest('hex').slice(0, 16) : ''; };
function excludedHashes() {
  return new Set(String(process.env.EXCLUDE_IPS || '').split(',').map((x) => x.trim()).filter(Boolean).map(netHash).filter(Boolean));
}
function hasCookie(req, name, val) {
  const m = (req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return !!m && (val == null || decodeURIComponent(m[1]) === val);
}
const internalCookie = () => 'sbs_internal=1; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Lax';

module.exports = { clientIp, norm, netHash, excludedHashes, hasCookie, internalCookie };
