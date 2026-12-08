// Vercel-palvelinfunktio: GET /api/odds
// Hakee kertoimet Kambi-alustan vedonvälittäjiltä (Unibet, Paf, ...) niiden julkisesta
// syötteestä, josta vedonvälittäjien omat sivut lataavat kertoimet. Ei avaimia.
// Palauttaa tapahtumat The Odds API -muodossa, jotta sovellus voi yhdistää ne.
//
// Kyselyparametrit:
//   ops=ub,paf            Kambi-operaattorit (oletus ub,paf)
//   sports=football,...   Kambi-lajit (oletus football,ice_hockey,basketball,tennis)
//   market=FI             maa
//   hours=72              kuinka pitkälle eteenpäin (tuntia)

const BASE = 'https://eu-offering-api.kambicdn.com/offering/v2018';
const TITLES = { ub: 'Unibet', paf: 'Paf', ubse: 'Unibet SE', ubnl: 'Unibet NL', ubuk: 'Unibet UK', svenskaspel: 'Svenska Spel', atg: 'ATG', leo: 'LeoVegas', rsnj: 'BetRivers' };
const SPORTS = ['football', 'ice_hockey', 'basketball', 'tennis'];
const OK = /^[a-z0-9_]{2,20}$/;

async function getJson(url, ms = 12000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0 (arbitraasietsija)' }, signal: ctl.signal });
    if (!r.ok) throw new Error(String(r.status));
    return await r.json();
  } finally { clearTimeout(t); }
}

// Muuntaa yhden Kambi-listView-rivin The Odds API -tapahtumaksi
function convert(row, op, sport, nowIso) {
  const ev = row.event || {};
  if (!ev.homeName || !ev.awayName || ev.state === 'STARTED' || ev.state === 'FINISHED') return null;
  const markets = [];
  for (const bo of row.betOffers || []) {
    const outs = bo.outcomes || [];
    if (!outs.length || outs.some(o => o.status && o.status !== 'OPEN') || outs.some(o => !o.odds)) continue;
    const type = ((bo.betOfferType || {}).englishName || '').toLowerCase();
    const crit = ((bo.criterion || {}).englishLabel || '').toLowerCase();
    const types = outs.map(o => o.type);
    if (types.includes('OT_ONE') && types.includes('OT_TWO')) {
      if (!(type === 'match' || crit === 'full time' || crit === 'match odds' || crit.startsWith('moneyline'))) continue;
      const three = types.includes('OT_CROSS');
      // Jääkiekon 1X2 on varsinainen peliaika, eri veto kuin jatkoajan sisältävä voittajaveto
      const key = three && sport !== 'football' ? 'h2h_3_way' : (three || sport !== 'football' ? 'h2h' : null);
      if (!key || markets.some(m => m.key === key)) continue;
      markets.push({ key, outcomes: outs.map(o => ({ name: o.type === 'OT_ONE' ? ev.homeName : o.type === 'OT_TWO' ? ev.awayName : 'Draw', price: o.odds / 1000 })) });
    } else if (sport === 'football' && crit === 'total goals' && types.includes('OT_OVER') && types.includes('OT_UNDER') && outs.length === 2) {
      const line = outs[0].line / 1000;
      if (!isFinite(line) || markets.some(m => m.key === 'totals' && m.outcomes[0].point === line)) continue;
      markets.push({ key: 'totals', outcomes: outs.map(o => ({ name: o.type === 'OT_OVER' ? 'Over' : 'Under', price: o.odds / 1000, point: line })) });
    }
  }
  if (!markets.length) return null;
  return {
    id: `kambi-${ev.id}`, source: 'kambi', kambi_id: ev.id,
    sport_key: `kambi_${sport}`, sport_title: ev.group || sport,
    commence_time: ev.start, home_team: ev.homeName, away_team: ev.awayName,
    bookmakers: [{ key: `kambi_${op}`, title: TITLES[op] || op, last_update: nowIso, markets }],
  };
}

// Vianmääritys: /api/odds?probe=1 kokeilee osoitevaihtoehtoja ja palauttaa tilakoodit
async function probe(res) {
  const hosts = ['https://eu-offering-api.kambicdn.com', 'https://eu1.offering-api.kambicdn.com', 'https://eu-offering.kambicdn.org', 'https://eu.offering-api.kambicdn.com'];
  const paths = [
    'offering/v2018/ub/listView/football/all/all/all.json?lang=en_GB&market=FI&client_id=2&channel_id=1&useCombined=true',
    'offering/v2018/ub/listView/football/all/all/all/matches.json?lang=en_GB&market=FI&client_id=2&channel_id=1&useCombined=true',
    'offering/v2018/ub/listView/football.json?lang=en_GB&market=GB&client_id=2&channel_id=1&useCombined=true',
    'offering/v2018/ubse/listView/football/all/all/all.json?lang=sv_SE&market=SE&client_id=2&channel_id=1&useCombined=true',
    'offering/v2018/paf/listView/football/all/all/all.json?lang=fi_FI&market=FI&client_id=2&channel_id=1&useCombined=true',
    'offering/v2018/ub/group.json?lang=en_GB&market=FI',
  ];
  const tries = [];
  for (const h of hosts) for (const p of paths) tries.push(`${h}/${p}`);
  const out = await Promise.all(tries.map(async u => {
    try {
      const r = await fetch(u, { headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0 (arbitraasietsija)' }, signal: AbortSignal.timeout(8000) });
      let n = null, body = '';
      if (r.ok) { const j = await r.json().catch(() => null); n = j && j.events ? j.events.length : j ? Object.keys(j).slice(0, 5).join(',') : null; }
      else body = (await r.text().catch(() => '')).slice(0, 120);
      return { u, s: r.status, n, body };
    } catch (e) { return { u, s: 'ERR ' + e.message }; }
  }));
  res.status(200).json(out);
}

module.exports = async (req, res) => {
  const q = req.query || {};
  if (q.probe) return probe(res);
  const ops = String(q.ops || 'ub,paf').split(',').filter(x => OK.test(x)).slice(0, 6);
  const sports = String(q.sports || SPORTS.join(',')).split(',').filter(x => OK.test(x)).slice(0, 8);
  const market = /^[A-Z]{2}$/.test(q.market || '') ? q.market : 'FI';
  const hours = Math.min(168, Math.max(1, +q.hours || 72));
  const now = Date.now(), nowIso = new Date(now).toISOString(), until = now + hours * 3600e3;
  const jobs = [];
  for (const op of ops) for (const sport of sports) jobs.push({ op, sport });
  const errors = [], events = [];
  const res2 = await Promise.allSettled(jobs.map(j =>
    getJson(`${BASE}/${j.op}/listView/${j.sport}/all/all/all.json?lang=en_GB&market=${market}&client_id=2&channel_id=1&useCombined=true`)));
  res2.forEach((r, i) => {
    const { op, sport } = jobs[i];
    if (r.status === 'rejected') { errors.push(`${op}/${sport}: ${r.reason && r.reason.message}`); return; }
    for (const row of (r.value && r.value.events) || []) {
      const t = Date.parse((row.event || {}).start);
      if (!t || t <= now || t > until) continue;
      const e = convert(row, op, sport, nowIso);
      if (e) events.push(e);
    }
  });
  res.setHeader('Cache-Control', 's-maxage=20, stale-while-revalidate=40');
  res.status(200).json({ updated: now, ops, sports, market, count: events.length, errors, events });
};

module.exports.convert = convert;
