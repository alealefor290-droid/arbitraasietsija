// Vercel-palvelinfunktio: GET /api/smarkets
// Smarkets-vedonvälityspörssin julkinen API (ei avainta, ei kirjautumista).
// Pörssin kertoimet ovat terävä vertailukohta arvovedoille (2 % komissio).
// Palauttaa ottelut The Odds API -muodossa (bookmaker key "smarkets").
//
// Kyselyparametrit:
//   types=football_match,ice_hockey_match,basketball_match,tennis_match
//   hours=72      kuinka pitkälle eteenpäin
//   probe=1       palauttaa yhden ottelun raakadatan rakenteen tarkistukseen

const BASE = 'https://api.smarkets.com/v3';
const TYPES = ['football_match', 'ice_hockey_match', 'basketball_match', 'tennis_match', 'american_football_match', 'baseball_match'];
const TITLE = { football_match: 'Jalkapallo', ice_hockey_match: 'Jääkiekko', basketball_match: 'Koripallo', tennis_match: 'Tennis', american_football_match: 'Amerikkalainen jalkapallo', baseball_match: 'Baseball' };
const MIN_GBP = 5; // vähintään näin paljon tarjolla, jotta hinta kelpaa

async function getJson(url, ms = 12000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0 (arbitraasietsija)' }, signal: ctl.signal });
    if (!r.ok) throw new Error(`${r.status} ${url.split('/v3/')[1].slice(0, 40)}`);
    return await r.json();
  } finally { clearTimeout(t); }
}

const chunks = (a, n) => { const o = []; for (let i = 0; i < a.length; i += n) o.push(a.slice(i, i + n)); return o; };
async function pool(items, n, fn) {
  const out = []; let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; try { out[k] = await fn(items[k]); } catch (e) { out[k] = { error: e.message }; } } }));
  return out;
}
const low = s => String(s || '').toLowerCase().trim();

// Paras takaa-hinta (back) = pienin myyntitarjouksen (offer) todennäköisyys -> desimaalikerroin
function backPrice(q) {
  const offers = (q && q.offers || []).filter(o => o.price > 0 && (o.quantity * o.price) / 1e8 >= MIN_GBP);
  if (!offers.length) return null;
  const p = Math.min(...offers.map(o => o.price));
  return Math.round((10000 / p) * 1000) / 1000;
}

module.exports = async (req, res) => {
  const q = req.query || {};
  const types = String(q.types || TYPES.join(',')).split(',').filter(t => TYPES.includes(t));
  const hours = Math.min(240, Math.max(1, +q.hours || 72));
  const now = Date.now(), until = now + hours * 3600e3;
  const errors = [];

  // 1) tulevat ottelut lajeittain (sivutetaan, kunnes aikaraja ylittyy)
  const evs = [];
  await Promise.all(types.map(async type => {
    let url = `${BASE}/events/?type=${type}&state=upcoming&sort=start_datetime,id&limit=200`;
    for (let page = 0; page < 4 && url; page++) {
      try {
        const d = await getJson(url);
        for (const e of d.events || []) {
          const t = Date.parse(e.start_datetime);
          if (t > now - 600e3 && t < until && e.bettable !== false && / vs /.test(e.name)) evs.push({ ...e, _type: type });
        }
        const last = (d.events || []).slice(-1)[0];
        url = d.pagination && d.pagination.next_page && last && Date.parse(last.start_datetime) < until ? `${BASE}/events/${d.pagination.next_page}` : null;
      } catch (e) { errors.push(`${type}: ${e.message}`); url = null; }
    }
  }));
  evs.sort((a, b) => Date.parse(a.start_datetime) - Date.parse(b.start_datetime));
  const list = evs.slice(0, +q.max || 400);

  // 2) markkinat -> voittajamarkkina (sopimukset = kotijoukkue, vierasjoukkue, (tasapeli))
  const byEvent = {};
  await pool(chunks(list.map(e => e.id), 50), 4, async ids => {
    const d = await getJson(`${BASE}/events/${ids.join(',')}/markets/?limit_by_event=40`);
    for (const m of d.markets || []) (byEvent[m.event_id] = byEvent[m.event_id] || []).push(m);
  });
  const cands = [];
  for (const e of list) {
    const [home, away] = e.name.split(' vs ').map(s => s.trim());
    const ms = (byEvent[e.id] || []).filter(m => /^(full-time result|match odds|match result|moneyline|winner( \(.*\))?)$/i.test(m.name));
    for (const m of ms) cands.push({ e, m, home, away });
  }
  const contracts = {};
  await pool(chunks(cands.map(c => c.m.id), 50), 4, async ids => {
    const d = await getJson(`${BASE}/markets/${ids.join(',')}/contracts/`);
    for (const c of d.contracts || []) (contracts[c.market_id] = contracts[c.market_id] || []).push(c);
  });
  const quotes = {};
  await pool(chunks(cands.map(c => c.m.id), 50), 4, async ids => {
    Object.assign(quotes, await getJson(`${BASE}/markets/${ids.join(',')}/quotes/`));
  });

  if (q.probe) {
    const c = cands[0];
    return res.status(200).json({ events: evs.length, cands: cands.length, sample: c && { event: c.e.name, market: c.m, contracts: contracts[c.m.id], quotes: (contracts[c.m.id] || []).map(x => quotes[x.id]) }, marketNames: [...new Set(Object.values(byEvent).flat().map(m => m.name))].slice(0, 60), errors });
  }

  // 3) muunto The Odds API -muotoon
  const nowIso = new Date().toISOString();
  const out = {};
  for (const { e, m, home, away } of cands) {
    const cs = contracts[m.id] || [];
    const outcomes = [];
    let draw = false;
    for (const c of cs) {
      const price = backPrice(quotes[c.id]);
      if (!price) continue;
      const n = low(c.name);
      let name = null;
      if (n === 'draw' || n === 'tie') { name = 'Draw'; draw = true; }
      else if (n === low(home) || low(c.slug) === 'home') name = home;
      else if (n === low(away) || low(c.slug) === 'away') name = away;
      if (name) outcomes.push({ name, price });
    }
    const need = draw ? 3 : 2;
    if (outcomes.length !== need || cs.length !== need) continue;
    // ohut markkina (iso hintaero) ei kelpaa vertailukohdaksi
    if (outcomes.reduce((t, o) => t + 1 / o.price, 0) > 1.08) continue;
    const regular = /regular time|60 min/i.test(m.name);
    const key = e._type === 'football_match' ? 'h2h' : regular ? 'h2h_3_way' : 'h2h';
    if (key === 'h2h_3_way' && !draw) continue;
    if (key === 'h2h' && e._type !== 'football_match' && draw) continue;
    const ev = out[e.id] || (out[e.id] = {
      id: `smk_${e.id}`, sport_key: e._type, sport_title: TITLE[e._type] || e._type,
      commence_time: e.start_datetime, home_team: home, away_team: away,
      bookmakers: [{ key: 'smarkets', title: 'Smarkets', last_update: nowIso, markets: [] }],
    });
    const mk = ev.bookmakers[0].markets;
    if (!mk.some(x => x.key === key)) mk.push({ key, outcomes });
  }
  const events = Object.values(out).filter(e => e.bookmakers[0].markets.length);
  res.setHeader('Cache-Control', 's-maxage=120, stale-while-revalidate=300');
  res.status(200).json({ updated: now, count: events.length, scanned: evs.length, errors: errors.slice(0, 10), events });
};
