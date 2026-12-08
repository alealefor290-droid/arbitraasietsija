// Vercel-palvelinfunktio: GET /api/live
// Otteluiden reaaliaikainen tilanne ilmaisista julkisista lähteistä (ei avaimia):
//  - Kambi (Unibetin live-syöte): kaikki käynnissä olevat ottelut, tilanne, peliaika, tilastot ja live-kertoimet
//  - ESPN:n julkiset tulostaulut: NHL, NBA ja suurimmat jalkapallosarjat (myös alkamattomat ja päättyneet)
const KB = 'https://eu-offering-api.kambicdn.com/offering/v2018';
const KQ = 'lang=en_GB&market=FI&client_id=2&channel_id=1';
const ESPN = ['hockey/nhl', 'basketball/nba', 'soccer/eng.1', 'soccer/esp.1', 'soccer/ger.1', 'soccer/ita.1', 'soccer/fra.1', 'soccer/uefa.champions', 'soccer/uefa.europa', 'soccer/fin.1', 'basketball/mens-college-basketball'];
async function getJson(url, ms = 9000) {
  const r = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0 (arbitraasietsija)' }, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(String(r.status));
  return r.json();
}
const PERIOD = { '1st half': '1. puoliaika', '2nd half': '2. puoliaika', 'Half time': 'Tauko', '1st period': '1. erä', '2nd period': '2. erä', '3rd period': '3. erä', 'Overtime': 'Jatkoaika', 'Penalties': 'Rangaistuslaukaukset', 'Q1': '1. neljännes', 'Q2': '2. neljännes', 'Q3': '3. neljännes', 'Q4': '4. neljännes' };

module.exports = async (req, res) => {
  const errors = [], games = [];
  await Promise.all([
    (async () => {
      try {
        const d = await getJson(`${KB}/ub/event/live/open.json?${KQ}`);
        for (const x of d.liveEvents || []) {
          const e = x.event || {}, l = x.liveData || {}, s = l.score || {}, c = l.matchClock || {};
          if (!e.homeName || !e.awayName || /esports|virtual/i.test(e.sport || '') || /\(.+\)$/.test(e.homeName)) continue;
          const st = {}; for (const o of l.liveStatistics || []) st[o.occurrenceTypeId] = o.count;
          const mb = x.mainBetOffer;
          games.push({
            src: 'kambi', id: e.id, home: e.homeName, away: e.awayName, start: e.start, sport: String(e.sport || '').toLowerCase(), league: e.group || '',
            state: 'in', score: [s.home ?? '–', s.away ?? '–'],
            clock: c.minute != null ? { min: c.minute, sec: c.second, running: !!c.running } : null, period: PERIOD[c.period] || c.period || '',
            stats: Object.keys(st).length ? { corners: [st.CORNERS_HOME, st.CORNERS_AWAY], yellow: [st.CARDS_YELLOW_HOME, st.CARDS_YELLOW_AWAY], red: [st.CARDS_RED_HOME, st.CARDS_RED_AWAY] } : null,
            odds: mb && (mb.outcomes || []).filter(o => o.status === 'OPEN' && o.odds).map(o => ({ k: o.type === 'OT_ONE' ? '1' : o.type === 'OT_TWO' ? '2' : o.type === 'OT_CROSS' ? 'X' : o.label, odds: o.odds / 1000 })),
          });
        }
      } catch (e) { errors.push('Kambi: ' + e.message); }
    })(),
    ...ESPN.map(async lg => {
      try {
        const d = await getJson(`https://site.api.espn.com/apis/site/v2/sports/${lg}/scoreboard${lg.includes('college') ? '?groups=50&limit=500' : ''}`);
        for (const e of d.events || []) {
          const comp = (e.competitions || [])[0] || {}, cs = comp.competitors || [];
          const h = cs.find(c => c.homeAway === 'home'), a = cs.find(c => c.homeAway === 'away'); if (!h || !a) continue;
          const t = (e.status || {}).type || {};
          games.push({ src: 'espn', home: h.team.displayName, away: a.team.displayName, start: e.date, sport: lg.split('/')[0], league: (d.leagues && d.leagues[0] && d.leagues[0].abbreviation) || lg,
            state: t.state || 'pre', score: [h.score ?? '–', a.score ?? '–'], detail: t.shortDetail || '', completed: !!t.completed });
        }
      } catch (e) { errors.push(`ESPN ${lg}: ${e.message}`); }
    }),
  ]);
  res.setHeader('Cache-Control', 's-maxage=10, stale-while-revalidate=20');
  res.status(200).json({ updated: Date.now(), count: games.length, errors, games });
};
