// Vercel-palvelinfunktio: GET /api/markets
// Ennustemarkkinat arvovetojen vertailukohdaksi: Polymarket ja Kalshi. Molemmilla on julkiset,
// dokumentoidut rajapinnat ilman avaimia. Markkinan hinta = todennäköisyys (kate pieni), joten
// se muunnetaan kertoimeksi 1/p ja palautetaan The Odds API -muodossa. Tapahtumat merkitään
// loose: true, koska aloitusaika on epätarkka ja koti/vieras-järjestys voi poiketa
// (lib/oddsmerge.js sallii silloin väljemmän yhdistämisen).
//
//   src=polymarket,kalshi    lähteet (oletus molemmat)
//   probe=1                  tiivis näyte raakadatasta

const PM = 'https://gamma-api.polymarket.com';
const KS = 'https://api.elections.kalshi.com/trade-api/v2';
// Polymarketin sarjakoodit (/sports), joita seurataan
const PM_CODES = ['epl', 'lal', 'bun', 'fl1', 'sea', 'ucl', 'uel', 'col', 'mls', 'ere', 'por', 'nba', 'nhl', 'nfl', 'mlb', 'wnba', 'cbb', 'cfb', 'euroleague', 'atp', 'wta'];
const KS_SERIES = ['KXNBAGAME', 'KXNHLGAME', 'KXNFLGAME', 'KXMLBGAME', 'KXWNBAGAME', 'KXNCAAFGAME', 'KXNCAAMBGAME', 'KXEPLGAME', 'KXUCLGAME', 'KXUELGAME', 'KXLALIGAGAME', 'KXSERIEAGAME', 'KXBUNDESLIGAGAME', 'KXLIGUE1GAME', 'KXMLSGAME'];

async function getJson(url, ms = 12000) {
  const r = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`${r.status}`);
  return r.json();
}
const arr = v => { if (Array.isArray(v)) return v; try { return JSON.parse(v || '[]'); } catch { return []; } };
const iso = s => { if (!s) return null; const t = Date.parse(String(s).replace(' ', 'T').replace(/\+00$/, 'Z')); return isNaN(t) ? null : new Date(t).toISOString(); };
const price = p => (p > 0.01 && p < 0.99 ? +(1 / p).toFixed(4) : null);
const mid = (m, fallback) => {
  const b = +m.bestBid, a = +m.bestAsk;
  if (b > 0 && a > 0 && a >= b && a - b <= 0.08) return (a + b) / 2;
  return fallback;
};

/* ---------------- Polymarket ---------------- */
function pmEvent(e, now) {
  if (/more-markets|props|halftime|exact|corners|player|1h-|2h-/i.test(e.slug || '')) return null;
  const mks = (e.markets || []).filter(m => m.active && !m.closed && m.acceptingOrders !== false);
  const ml = mks.filter(m => m.sportsMarketType === 'moneyline');
  if (!ml.length) return null;
  const title = String(e.title || '').split(/ vs\.? /i);
  if (title.length !== 2) return null;
  const [home, away] = title.map(s => s.trim());
  const start = iso(e.startTime) || iso(ml[0].gameStartTime);
  if (!start || Date.parse(start) <= now) return null;
  const markets = [];
  if (ml.length === 3) {                       // jalkapallo: kolme kyllä/ei-markkinaa
    const oc = [];
    for (const m of ml) {
      const p = mid(m, +arr(m.outcomePrices)[0]);
      const name = /^draw/i.test(m.groupItemTitle || '') ? 'Draw' : m.groupItemTitle;
      const pr = price(p);
      if (!name || !pr) return null;
      oc.push({ name: name === 'Draw' ? 'Draw' : (simple(name) === simple(home) ? home : simple(name) === simple(away) ? away : name), price: pr });
    }
    if (oc.some(o => o.name !== 'Draw' && o.name !== home && o.name !== away)) return null;
    markets.push({ key: 'h2h', outcomes: oc });
  } else if (ml.length === 1) {               // kaksiosainen (NBA, NHL, tennis ...)
    const names = arr(ml[0].outcomes), ps = arr(ml[0].outcomePrices).map(Number);
    if (names.length !== 2) return null;
    const oc = names.map((n, i) => ({ name: n, price: price(ps[i]) }));
    if (oc.some(o => !o.price)) return null;
    markets.push({ key: 'h2h', outcomes: oc });
  }
  for (const m of mks.filter(x => x.sportsMarketType === 'totals' && x.line != null)) {
    const ps = arr(m.outcomePrices).map(Number), n = arr(m.outcomes);
    if (n.length === 2 && price(ps[0]) && price(ps[1]))
      markets.push({ key: 'totals', outcomes: n.map((x, i) => ({ name: /^o/i.test(x) ? 'Over' : 'Under', price: price(ps[i]), point: +m.line })) });
  }
  if (!markets.length) return null;
  return { id: `pm-${e.id}`, source: 'polymarket', loose: true, sport_key: 'polymarket', sport_title: e.title, commence_time: start,
    home_team: home, away_team: away, bookmakers: [{ key: 'polymarket', title: 'Polymarket', last_update: new Date(now).toISOString(), markets }] };
}
const simple = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

async function polymarket(now, errors) {
  const sports = await getJson(`${PM}/sports`);
  const series = sports.filter(s => PM_CODES.includes(s.sport)).map(s => ({ code: s.sport, id: String(s.series).split(',')[0] }));
  const nowIso = new Date(now).toISOString(), out = [];
  await Promise.all(series.map(async s => {
    try {
      const ev = await getJson(`${PM}/events?series_id=${s.id}&closed=false&end_date_min=${nowIso}&limit=100&order=endDate&ascending=true`);
      for (const e of ev) { const x = pmEvent(e, now); if (x) { x.sport_title = s.code.toUpperCase(); out.push(x); } }
    } catch (e) { errors.push(`polymarket/${s.code}: ${e.message}`); }
  }));
  return out;
}

/* ---------------- Kalshi ---------------- */
async function kalshi(now, errors) {
  const tickers = KS_SERIES, out = [];
  // Kalshi rajoittaa pyyntötahtia (429): enintään 3 rinnakkain
  let qi = 0;
  const worker = async () => { while (qi < tickers.length) { const t = tickers[qi++]; await one(t); } };
  async function one(t) {
    try {
      const mk = (await getJson(`${KS}/markets?series_ticker=${t}&status=open&limit=500`)).markets || [];
      const byEv = {};
      for (const m of mk) (byEv[m.event_ticker] = byEv[m.event_ticker] || []).push(m);
      for (const [evt, ms] of Object.entries(byEv)) {
        // esim. KXNBAGAME-26DEC13LACSAS: vieras+koti päivämäärän jälkeen, markkinan pääte = joukkue
        const code = evt.split('-')[1] || '';
        const teams = ms.map(m => ({ m, suf: m.ticker.split('-').pop(), name: m.yes_sub_title }));
        const draw = teams.find(x => /^(tie|draw)$/i.test(x.name || '') || x.suf === 'TIE');
        const sides = teams.filter(x => x !== draw);
        if (sides.length !== 2) continue;
        const homeT = sides.find(x => code.endsWith(x.suf)) || sides[1];
        const awayT = sides.find(x => x !== homeT);
        const oc = [];
        for (const x of [homeT, awayT, draw].filter(Boolean)) {
          const b = +x.m.yes_bid_dollars, a = +x.m.yes_ask_dollars;
          if (!(b > 0 && a > 0 && a - b <= 0.08)) { oc.length = 0; break; }
          oc.push({ name: x === draw ? 'Draw' : x.name, price: price((a + b) / 2) });
        }
        if (!oc.length || oc.some(o => !o.price)) continue;
        // aloitusaika: tikkerin päivä (ET) – epätarkka, siksi loose
        const dm = code.match(/^(\d{2})([A-Z]{3})(\d{2})/);
        const mon = dm && 'JANFEBMARAPRMAYJUNJULAUGSEPOCTNOVDEC'.indexOf(dm[2]) / 3;
        const start = dm && mon >= 0 ? new Date(Date.UTC(2000 + +dm[1], mon, +dm[3], 23, 0)).toISOString() : iso(ms[0].expected_expiration_time);
        if (!start || Date.parse(ms[0].close_time) <= now) continue;
        out.push({ id: `ks-${evt}`, source: 'kalshi', loose: true, sport_key: 'kalshi', sport_title: t.replace(/^KX|GAME$/g, ''),
          commence_time: start, home_team: homeT.name, away_team: awayT.name,
          bookmakers: [{ key: 'kalshi', title: 'Kalshi', last_update: new Date(now).toISOString(), markets: [{ key: 'h2h', outcomes: oc }] }] });
      }
    } catch (e) { if (!/404/.test(e.message)) errors.push(`kalshi/${t}: ${e.message}`); }
  }
  await Promise.all([worker(), worker(), worker()]);
  return out;
}

module.exports = async (req, res) => {
  const q = req.query || {};
  const src = String(q.src || 'polymarket,kalshi').split(',');
  const now = Date.now(), errors = [];
  const parts = await Promise.all([
    src.includes('polymarket') ? polymarket(now, errors).catch(e => (errors.push('polymarket: ' + e.message), [])) : [],
    src.includes('kalshi') ? kalshi(now, errors).catch(e => (errors.push('kalshi: ' + e.message), [])) : [],
  ]);
  const events = parts.flat();
  res.setHeader('Cache-Control', 's-maxage=120, stale-while-revalidate=3600');
  res.status(200).json({ updated: now, count: events.length, polymarket: parts[0].length, kalshi: parts[1].length, errors: errors.slice(0, 10), events });
};
module.exports.pmEvent = pmEvent;
