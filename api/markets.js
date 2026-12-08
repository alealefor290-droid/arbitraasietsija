// Vercel-palvelinfunktio: GET /api/markets
// Ennustemarkkinat (Polymarket, Kalshi) arvovetojen vertailukohdaksi. Molemmilla on julkiset,
// dokumentoidut rajapinnat ilman avaimia. ?probe=1 palauttaa tiiviin näytteen rakenteesta.

const PM = 'https://gamma-api.polymarket.com';
const KS = 'https://api.elections.kalshi.com/trade-api/v2';

async function getJson(url, ms = 12000) {
  const r = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`${r.status} ${url.split('?')[0].split('/').slice(-2).join('/')}`);
  return r.json();
}
const pick = (o, keys) => Object.fromEntries(keys.filter(k => o && o[k] !== undefined).map(k => [k, o[k]]));

async function probe(q) {
  const out = {};
  try {
    const sports = await getJson(`${PM}/sports`);
    out.pmSports = sports.map(s => `${s.sport}:${s.series}`).join(' ');
    const want = String(q.pm || 'epl,nba').split(',');
    out.pmGames = {};
    for (const code of want) {
      const s = sports.find(x => x.sport === code);
      if (!s) continue;
      const now = new Date().toISOString();
      const ev = await getJson(`${PM}/events?series_id=${s.series}&closed=false&end_date_min=${now}&limit=40&order=endDate&ascending=true`);
      const games = ev.filter(e => !/props|more-markets|halftime|exact|corners|player/i.test(e.slug || ''));
      out.pmGames[code] = { total: ev.length, games: games.length, slugs: ev.slice(0, 12).map(e => e.slug),
        sample: games.slice(0, 1).map(e => ({ ...pick(e, ['title', 'slug', 'startDate', 'endDate', 'eventDate', 'startTime', 'teams', 'gameId']),
          markets: (e.markets || []).slice(0, 8).map(m => pick(m, ['question', 'groupItemTitle', 'sportsMarketType', 'outcomes', 'outcomePrices', 'bestBid', 'bestAsk', 'line', 'gameStartTime', 'active', 'closed', 'liquidity', 'acceptingOrders'])) })) };
    }
  } catch (e) { out.pmError = e.message; }
  try {
    const series = await getJson(`${KS}/series?category=Sports`);
    const list = (series.series || []).map(s => s.ticker).filter(t => /GAME$/.test(t));
    out.ksGameSeries = list.join(' ');
    const t = q.ks || 'KXNBAGAME';
    const mk = await getJson(`${KS}/markets?series_ticker=${t}&status=open&limit=6`);
    out.ksSample = (mk.markets || []).slice(0, 4).map(m => pick(m, ['ticker', 'event_ticker', 'title', 'subtitle', 'yes_sub_title', 'no_sub_title', 'yes_bid', 'yes_ask', 'yes_bid_dollars', 'yes_ask_dollars', 'last_price', 'close_time', 'expected_expiration_time', 'liquidity', 'volume', 'status']));
  } catch (e) { out.ksError = e.message; }
  return out;
}

module.exports = async (req, res) => {
  const q = req.query || {};
  if (q.probe) return res.status(200).json(await probe(q));
  res.status(200).json({ events: [], count: 0, errors: ['ei vielä käytössä'] });
};
