// Vercel-palvelinfunktio: GET /api/odds
// Hakee kertoimet Kambi-alustan vedonvälittäjiltä (Unibet, Paf, ...) niiden julkisesta
// syötteestä, josta vedonvälittäjien omat sivut lataavat kertoimet. Ei avaimia.
// Palauttaa tapahtumat The Odds API -muodossa, jotta sovellus voi yhdistää ne.
//
// Kyselyparametrit:
//   ops=ub,paf,leo        Kambi-operaattorit (oletus ub,paf,leo)
//   sports=football,...   Kambi-lajit (oletus football,ice_hockey,basketball,tennis)
//   market=FI             maa
//   hours=240             kuinka pitkälle eteenpäin (tuntia)

const BASE = 'https://eu-offering-api.kambicdn.com/offering/v2018';
const TITLES = { ub: 'Unibet', paf: 'Paf', ubse: 'Unibet SE', ubnl: 'Unibet NL', ubuk: 'Unibet UK', svenskaspel: 'Svenska Spel', atg: 'ATG', leo: 'LeoVegas', rsnj: 'BetRivers' };
const SPORTS = ['football', 'ice_hockey', 'basketball', 'tennis'];
const OK = /^[a-z0-9_]{2,20}$/;
const PATH = /^[a-z0-9_]{2,30}(\/[a-z0-9_]{2,40}){0,3}$/;
// The Odds API -sarja -> Kambi-polku, jotta samat ottelut löytyvät molemmista
const LEAGUES = { soccer_epl: 'football/england/premier_league', soccer_spain_la_liga: 'football/spain/la_liga', soccer_germany_bundesliga: 'football/germany/bundesliga', soccer_italy_serie_a: 'football/italy/serie_a', soccer_france_ligue_one: 'football/france/ligue_1', soccer_uefa_champs_league: 'football/champions_league', soccer_uefa_europa_league: 'football/europa_league', icehockey_nhl: 'ice_hockey/nhl', icehockey_liiga: 'ice_hockey/finland/liiga', basketball_nba: 'basketball/nba', basketball_euroleague: 'basketball/euroleague' };
const kpath = p => { const a = p.split('/'); while (a.length < 4) a.push('all'); return a.join('/'); };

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
  // E-urheilu ja virtuaaliottelut pois (esim. "Esports Battle", "Man City (Kavviro)")
  const pathNames = (ev.path || []).map(x => x.englishName || x.name || '').join(' ');
  if (/e-?sports?|esoccer|ebasketball|virtual|\bcyber/i.test(`${ev.group || ''} ${pathNames}`) || /\(.+\)$/.test(ev.homeName) || /\(.+\)$/.test(ev.awayName)) return null;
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

module.exports = async (req, res) => {
  const q = req.query || {};
  const ops = String(q.ops || 'ub,paf,leo').split(',').filter(x => OK.test(x)).slice(0, 6);
  const extra = String(q.leagues || '').split(',').map(k => LEAGUES[k]).filter(Boolean);
  const sports = [...new Set(String(q.sports || SPORTS.join(',')).split(',').filter(x => PATH.test(x)).concat(extra))].slice(0, 24);
  const market = /^[A-Z]{2}$/.test(q.market || '') ? q.market : 'FI';
  const hours = Math.min(336, Math.max(1, +q.hours || 240));
  const now = Date.now(), nowIso = new Date(now).toISOString(), until = now + hours * 3600e3;
  if (q.probe) {
    const op = OK.test(q.probe) ? q.probe : 'ub';
    const P = `lang=en_GB&market=${market}&client_id=2&channel_id=1`;
    const urls = (q.urls || '').split('|').filter(Boolean).map(u => `${BASE}/${op}/${u}${u.includes('?') ? '&' : '?'}${P}`);
    const out = await Promise.all(urls.map(async u => {
      try {
        const raw = await getJson(u); const txt = JSON.stringify(raw);
        const T = new Set(), OK2 = new Set(), BT = new Set(), ET = new Set(), TOP = Object.keys(raw || {});
        const walk = (x) => { if (Array.isArray(x)) return x.forEach(walk); if (x && typeof x === 'object') {
          if (x.betOfferType) { BT.add(x.betOfferType.englishName || x.betOfferType.name); (x.tags || []).forEach(t => T.add(t)); (x.outcomes || []).forEach(o => Object.keys(o).forEach(k => OK2.add(k))); }
          if (x.start && x.tags) x.tags.forEach(t => ET.add(t));
          Object.values(x).forEach(walk); } };
        walk(raw);
        if (q.short) return { u: u.split('v2018/')[1].split('?')[0], len: txt.length, top: TOP, offerTags: [...T], eventTags: [...ET], betOfferTypes: [...BT], outcomeKeys: [...OK2] };
        const hits = []; const re = /boost|enhanc|super|promo/gi; let m;
        while ((m = re.exec(txt)) && hits.length < 6) hits.push(txt.slice(Math.max(0, m.index - 220), m.index + 220));
        return { u: u.split('v2018/')[1].split('?')[0], len: txt.length, hits, head: hits.length ? undefined : txt.slice(0, 300) };
      } catch (e) { return { u: u.split('v2018/')[1].split('?')[0], error: e.message }; }
    }));
    return res.status(200).json(out);
  }
  const jobs = [];
  for (const op of ops) for (const sport of sports) jobs.push({ op, sport });
  const errors = [], events = [];
  const res2 = await Promise.allSettled(jobs.map(j =>
    getJson(`${BASE}/${j.op}/listView/${kpath(j.sport)}.json?lang=en_GB&market=${market}&client_id=2&channel_id=1&useCombined=true`)));
  res2.forEach((r, i) => {
    const { op, sport } = jobs[i];
    if (r.status === 'rejected') { errors.push(`${op}/${sport}: ${r.reason && r.reason.message}`); return; }
    for (const row of (r.value && r.value.events) || []) {
      const t = Date.parse((row.event || {}).start);
      if (!t || t <= now || t > until) continue;
      const e = convert(row, op, sport.split('/')[0], nowIso);
      if (e) events.push(e);
    }
  });
  res.setHeader('Cache-Control', 's-maxage=20, stale-while-revalidate=40');
  res.status(200).json({ updated: now, ops, sports, market, count: events.length, errors, events });
};

module.exports.convert = convert;
