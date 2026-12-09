// The Odds API jaettuna ja välimuistitettuna: GET /api/odds?src=oa&sport=icehockey_nhl
// Sama vastaus palvelee sekä sovellusta että taustahakua (Vercelin CDN-välimuisti ~9 min), joten krediittejä ei kulu kahteen kertaan.
// Avain on Vercelin ympäristömuuttujassa ODDS_API_KEY (sama kuin GitHubissa).
// Uuden haun (välimuistin ohi) voi käynnistää vain ylläpitäjä (sovelluksen omistaja) tai taustahaku (x-arbit-token).
// Muut jäsenet saavat vain välimuistissa olevan datan – heidän käyttönsä ei kuluta krediittejä.
const SB_URL = 'https://accutsjtymtgmwmlaqii.supabase.co';
const SB_KEY = 'sb_publishable_lj_L9CcqwB5My5bKuEcVVw_y2DW2g1R';
const SPORTS = new Set(['soccer_epl', 'soccer_spain_la_liga', 'soccer_germany_bundesliga', 'soccer_italy_serie_a', 'soccer_france_ligue_one',
  'soccer_uefa_champs_league', 'soccer_uefa_europa_league', 'icehockey_nhl', 'basketball_nba']);
const mem = {}, okTok = new Map(), sched = {};
let remaining = null, day = null;

// Krediittien tahdistus: kuukauden jäljellä olevat krediitit jaetaan tasan jäljellä oleville päiville.
// Lisäksi ilmainen /events-kutsu (ei kuluta krediittejä) kertoo, onko sarjassa pian otteluita – muuten ei haeta kertoimia lainkaan.
function dailyLeft() {
  if (remaining == null) return Infinity;
  const now = new Date(), d = now.toISOString().slice(0, 10);
  const dim = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate(), left = dim - now.getUTCDate() + 1;
  if (!day || day.d !== d) day = { d, start: remaining };
  return Math.floor(day.start / left) - (day.start - remaining);
}
async function nextKickoff(sport, key) {
  const c = sched[sport]; if (c && Date.now() - c.t < 30 * 60e3) return c.next;
  try {
    const r = await fetch(`https://api.the-odds-api.com/v4/sports/${sport}/events?apiKey=${encodeURIComponent(key)}`, { signal: AbortSignal.timeout(10000) });
    if (!r.ok) return null;
    const ts = (await r.json()).map(e => Date.parse(e.commence_time)).filter(t => t > Date.now() - 2 * 3600e3);
    const next = ts.length ? Math.min(...ts) : Infinity;
    sched[sport] = { t: Date.now(), next }; return next;
  } catch (e) { return null; }
}

async function allowed(token) {
  if (!token) return false;
  if (process.env.ODDS_API_KEY && token === process.env.ODDS_API_KEY) return true;   // taustahaku
  const c = okTok.get(token); if (c && Date.now() - c < 15 * 60e3) return true;
  if (c === 0) return false;
  const r = await fetch(`${SB_URL}/rest/v1/rpc/arbit_me`, { method: 'POST', headers: { apikey: SB_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ p_token: token }), signal: AbortSignal.timeout(8000) }).catch(() => null);
  const d = r && r.ok ? await r.json().catch(() => null) : null;
  if (d && d.name && d.is_admin === true) { okTok.set(token, Date.now()); return true; }
  if (d && d.name) okTok.set(token, 0);   // jäsen, mutta ei ylläpitäjä
  return false;
}

// Taustahaku (x-arbit-token = avain) voi pyytää tietyn tuoreuden ja markkinat: ?maxage=<s>&markets=h2h,totals
// Ajastus ja krediittibudjetti päätetään taustahaussa (python/oa_sched.py). Vastaus kertoo, haettiinko nyt (fresh), milloin (fetched)
// ja mitä haku maksoi (last = x-requests-last), jotta kulutus voidaan seurata. Ei CDN-välimuistia tälle polulle.
async function background(req, res, key, sport) {
  const q = req.query || {}, m = mem[sport];
  res.setHeader('Cache-Control', 'no-store');
  const want = [...new Set(String(q.markets || 'h2h').split(',').filter(k => k === 'h2h' || k === 'totals'))];
  if (!want.length) want.push('h2h');
  const maxAge = Math.max(60, +q.maxage || 0) * 1000;
  if (m && Date.now() - m.t < maxAge && want.every(k => (m.markets || ['h2h']).includes(k)))
    return res.status(200).json({ ...m.d, remaining, fresh: false, fetched: m.t, last: 0 });
  if (remaining != null && remaining < 150) return res.status(200).json({ error: 'budjetti', remaining, events: [] });
  try {
    const r = await fetch(`https://api.the-odds-api.com/v4/sports/${sport}/odds?apiKey=${encodeURIComponent(key)}&regions=eu&markets=${want.join(',')}&oddsFormat=decimal`, { signal: AbortSignal.timeout(15000) });
    const rem = r.headers.get('x-requests-remaining'); if (rem != null) remaining = +rem;
    const last = +(r.headers.get('x-requests-last') || 0);
    if (!r.ok) return res.status(200).json({ error: `HTTP ${r.status}`, remaining, last, events: [] });
    const events = await r.json(), t = Date.now();
    const d = { updated: t, sport, remaining, count: events.length, events };
    // sovelluksen välimuisti: ei korvata laajempaa (h2h+totals) tuoretta dataa suppeammalla
    if (!m || want.length >= (m.markets || ['h2h']).length || Date.now() - m.t > 120 * 60e3) mem[sport] = { t, d, markets: want };
    return res.status(200).json({ ...d, fresh: true, fetched: t, last });
  } catch (e) { return res.status(200).json({ error: e.message, events: [] }); }
}

module.exports = async (req, res) => {
  const key = process.env.ODDS_API_KEY;
  const sport = String((req.query || {}).sport || '');
  const nocache = () => res.setHeader('Cache-Control', 'no-store');
  if (!key) { nocache(); return res.status(200).json({ error: 'nokey', events: [] }); }
  if (!SPORTS.has(sport)) { nocache(); return res.status(400).json({ error: 'sarja', events: [] }); }
  if ((req.query || {}).maxage != null) {
    if (req.headers['x-arbit-token'] !== key) { nocache(); return res.status(200).json({ error: 'Vain taustahaku', events: [] }); }
    return background(req, res, key, sport);
  }
  // sama instanssi: alle 8 min vanha haku palautetaan muistista
  const m = mem[sport];
  // tuoreusvaatimus riippuu ottelun alkuun jäljellä olevasta ajasta: lähellä alkua 8 min, kaukana 2 h
  const nk = sched[sport] ? sched[sport].next : null, soon = nk != null && nk - Date.now() < 3 * 3600e3;
  const maxAge = nk == null || soon ? 8 * 60e3 : 120 * 60e3;
  if (m && Date.now() - m.t < maxAge) { res.setHeader('Cache-Control', `s-maxage=${soon ? 300 : 1800}, stale-while-revalidate=600`); return res.status(200).json(m.d); }
  if (!(await allowed(req.headers['x-arbit-token']))) { nocache(); return res.status(200).json({ error: 'Vain ylläpitäjä voi käynnistää uuden haun', events: [] }); }
  if (remaining != null && remaining < 150) { nocache(); return res.status(200).json({ error: 'budjetti', remaining, events: [] }); }
  const next = await nextKickoff(sport, key);
  if (next === Infinity || (next != null && next - Date.now() > 48 * 3600e3)) {   // ei otteluita 48 h sisällä: ei kuluteta krediittejä
    const d = { updated: Date.now(), sport, remaining, count: 0, events: [], skipped: 'ei otteluita 48 h sisällä' };
    res.setHeader('Cache-Control', 's-maxage=1800, stale-while-revalidate=3600'); return res.status(200).json(d);
  }
  const near = next != null && next - Date.now() < 6 * 3600e3;
  // yli/alle vain, kun ottelu on lähellä ja kiintiötä on reilusti (maksaa toisen krediitin)
  const markets = (remaining == null || remaining > 3000) && near ? 'h2h,totals' : 'h2h';
  const cost = markets.split(',').length;
  if (dailyLeft() < cost && !near) { res.setHeader('Cache-Control', 'no-store'); return res.status(200).json(m ? { ...m.d, stale: true } : { error: 'päiväbudjetti', remaining, events: [] }); }
  try {
    const r = await fetch(`https://api.the-odds-api.com/v4/sports/${sport}/odds?apiKey=${encodeURIComponent(key)}&regions=eu&markets=${markets}&oddsFormat=decimal`, { signal: AbortSignal.timeout(15000) });
    const rem = r.headers.get('x-requests-remaining'); if (rem != null) remaining = +rem;
    if (!r.ok) { nocache(); return res.status(200).json({ error: `HTTP ${r.status}`, remaining, events: [] }); }
    const events = await r.json();
    const d = { updated: Date.now(), sport, remaining, count: events.length, events };
    mem[sport] = { t: Date.now(), d, markets: markets.split(',') };
    res.setHeader('Cache-Control', `s-maxage=${near ? 540 : 1800}, stale-while-revalidate=600`);
    res.status(200).json(d);
  } catch (e) { nocache(); res.status(200).json({ error: e.message, events: [] }); }
};
