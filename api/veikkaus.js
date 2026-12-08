// Vercel-palvelinfunktio: GET /api/veikkaus
// Veikkauksen pitkävetokertoimet sen julkisesta sisältörajapinnasta (sama, jolla veikkaus.fi
// näyttää kertoimet kirjautumattomalle kävijälle). Ei kirjautumista eikä avaimia.
// Palauttaa tapahtumat The Odds API -muodossa (bookmaker key "veikkaus").
//
//   leagues=liiga,nhl,epl,...   sarjat (oletus kaikki alla olevat)
//   hours=240                   kuinka pitkälle eteenpäin
//   probe=1                     vianmääritys: löydetyt sarjatunnukset

const BASE = 'https://vedot-icasino.veikkaus.fi/api/openbet/content';
const Q = 'channel=I&lang=fi-FI';

// Sarjan tunnistus Veikkauksen sarjapuusta: laji (taso 2) + sarjan nimi (taso 4)
const LEAGUES = {
  liiga: { sport: /jääkiekko/i, name: /^liiga$/i, label: 'Liiga' },
  nhl: { sport: /jääkiekko/i, name: /^nhl$/i, label: 'NHL' },
  shl: { sport: /jääkiekko/i, name: /(^|, )shl$/i, label: 'SHL' },
  epl: { sport: /jalkapallo/i, name: /valioliiga$|premier league$/i, label: 'Premier League' },
  laliga: { sport: /jalkapallo/i, name: /(laliga|la liga)$/i, label: 'La Liga' },
  bundesliga: { sport: /jalkapallo/i, name: /(bundesliiga|bundesliga)$/i, label: 'Bundesliga' },
  seriea: { sport: /jalkapallo/i, name: /serie a$/i, label: 'Serie A' },
  ligue1: { sport: /jalkapallo/i, name: /ligue 1$/i, label: 'Ligue 1' },
  ucl: { sport: /jalkapallo/i, name: /^(uefa )?(mestarien liiga|champions league)$/i, label: 'Champions League' },
  uel: { sport: /jalkapallo/i, name: /^(uefa )?(eurooppa-liiga|europa league)$/i, label: 'Europa League' },
  veikkausliiga: { sport: /jalkapallo/i, name: /^veikkausliiga$/i, label: 'Veikkausliiga' },
  nba: { sport: /koripallo/i, name: /^nba$/i, label: 'NBA' },
};

async function getJson(url, ms = 20000) {
  const r = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0 (arbitraasietsija)' }, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(String(r.status));
  return r.json();
}

// Sarjapuu on iso (~1,3 Mt): pidetään lämpimän funktion muistissa 6 h
let treeCache = null;
async function leagueIds() {
  if (treeCache && Date.now() - treeCache.t < 6 * 3600e3) return treeCache.ids;
  const tree = await getJson(`${BASE}/drilldown-tree?parent=2&${Q}`, 25000);
  const ids = {}, sports = [];
  const walk = (nodes, sport) => {
    for (const n of nodes || []) {
      const nm = String(n.name || '').trim();
      const sp = n.levelNumber === 2 ? nm : sport;
      if (n.levelNumber === 2) sports.push({ tag: n.id, name: nm });
      if (n.levelNumber >= 3 && sp && !/naiset|women|u\d{2}|nuoriso|youth/i.test(nm)) {
        for (const [id, L] of Object.entries(LEAGUES)) if (!ids[id] && L.sport.test(sp) && L.name.test(nm)) ids[id] = { tag: n.id, name: nm };
      }
      walk(n.drilldownNodes, sp);
    }
  };
  walk((tree.data && tree.data.drilldownNodes) || [], null);
  treeCache = { t: Date.now(), ids, sports };
  return ids;
}

const dec = o => { const p = (o.prices || [])[0]; return p && +p.decimal > 1 ? +p.decimal : null; };
const ok = x => x && x.active !== false && x.displayed !== false && (!x.status || x.status === 'ACTIVE');

function convert(e, label, now) {
  const home = (e.teams || []).find(t => t.side === 'HOME'), away = (e.teams || []).find(t => t.side === 'AWAY');
  if (!home || !away || e.started || e.liveNow) return null;
  const sport = String((e.category && e.category.name) || '').toLowerCase();
  const hockey = /jääkiekko/.test(sport), soccer = /jalkapallo/.test(sport);
  const markets = [];
  for (const m of e.markets || []) {
    if (!ok(m)) continue;
    const outs = (m.outcomes || []).filter(ok);
    const by = st => outs.find(o => o.subType === st);
    const gc = m.groupCode;
    if (gc === 'MATCH_RESULT' || gc === 'MATCH_RESULT_NO_OVERTIME' || gc === 'MONEY_LINE') {
      const h = by('H'), d = by('D'), a = by('A');
      if (!h || !a || !dec(h) || !dec(a)) continue;
      const three = !!(d && dec(d));
      // Jääkiekon 1X2 on varsinainen peliaika (h2h_3_way); MONEY_LINE sisältää jatkoajan (h2h)
      const key = three ? (soccer ? 'h2h' : 'h2h_3_way') : (soccer ? null : 'h2h');
      if (!key || markets.some(x => x.key === key)) continue;
      const oc = [{ name: home.name, price: dec(h) }, { name: away.name, price: dec(a) }];
      if (three) oc.splice(1, 0, { name: 'Draw', price: dec(d) });
      markets.push({ key, outcomes: oc });
    } else if (false && soccer && gc === 'TOTAL_GOALS_OVER/UNDER' && m.handicapValue != null && outs.length === 2) {   // pois käytöstä: maalirajan tulkinta epävarma
      const ov = outs.find(o => /^(yli|over|\+)/i.test(o.name || '')), un = outs.find(o => /^(alle|under|-)/i.test(o.name || ''));
      if (!ov || !un || !dec(ov) || !dec(un)) continue;
      const line = Math.abs(+m.handicapValue);
      if (markets.some(x => x.key === 'totals' && x.outcomes[0].point === line)) continue;
      markets.push({ key: 'totals', outcomes: [{ name: 'Over', price: dec(ov), point: line }, { name: 'Under', price: dec(un), point: line }] });
    }
  }
  if (!markets.length) return null;
  return { id: `veikkaus-${e.id}`, source: 'veikkaus', sport_key: 'veikkaus', sport_title: label, commence_time: e.startTime,
    home_team: home.name, away_team: away.name,
    bookmakers: [{ key: 'veikkaus', title: 'Veikkaus', last_update: new Date(now).toISOString(), markets }] };
}

module.exports = async (req, res) => {
  const q = req.query || {};
  const want = String(q.leagues || Object.keys(LEAGUES).join(',')).split(',').filter(x => LEAGUES[x]);
  const hours = Math.min(336, Math.max(1, +q.hours || 240));
  const now = Date.now(), errors = [];
  let ids;
  try { ids = await leagueIds(); } catch (e) { return res.status(200).json({ events: [], count: 0, errors: ['sarjapuu: ' + e.message] }); }
  if (q.probe) return res.status(200).json({ ids });
  if (q.probe4) {
    const id = String(q.probe4).replace(/\D/g, '');
    const vars0 = 1; const vars = String(q.w || q.vars || '').split('~').filter(Boolean).map(x => x.replace(':', '=')); if (!vars.length) vars.push('', 'marketGroupCodes=BLDR_FAST_TRACK', 'marketGroupCode=BLDR_FAST_TRACK', 'groupCodes=BLDR_FAST_TRACK', 'marketGroupCodesIncluded=BLDR_FAST_TRACK', 'includeMarketGroupCodes=BLDR_FAST_TRACK', 'boostedOnly=true', 'onlyBoosted=true', 'hasBoostedOutcome=true', 'marketTypes=BLDR_FAST_TRACK', 'marketSortsIncluded=BLDR_FAST_TRACK', 'priceTypes=LP_BOOST', 'tags=BOOSTED');
    const out = await Promise.all(vars.map(async v => { try {
      const d = await getJson(`${BASE}/event-list?eventIds=${id}&eventSortsIncluded=MTCH&includeChildMarkets=true&${v}&${Q}`, 15000);
      const ms = ((d.data && d.data.events) || []).flatMap(e => e.markets || []);
      const bm = ms.filter(m => m.hasBoostedOutcome).map(m => { const c = { ...m }; delete c.outcomes; return c; });
      const sorts = {}; ms.forEach(m => { sorts[m.sortCode] = (sorts[m.sortCode] || 0) + 1; });
      return { v, n: ms.length, boosted: bm.length, bytes: JSON.stringify(d).length, bm: v ? undefined : bm, sorts: v ? undefined : sorts };
    } catch (e) { return { v, error: e.message }; } }));
    if (q.txt) return res.status(200).send(out.map(o => `${o.v || 'ALL'} => markets ${o.n} boosted ${o.boosted} bytes ${o.bytes}${o.error ? ' ERR ' + o.error : ''}`).join('\n'));
    return res.status(200).json(out);
  }
  if (q.probe3) {
    const id = String(q.probe3).replace(/\D/g, '');
    const out = [];
    const ids = Array.from({ length: 120 }, (_, i) => i + 1);
    let k = 0;
    await Promise.all(Array.from({ length: 12 }, async () => { while (k < ids.length) { const c = ids[k++];
      try { const d = await getJson(`${BASE}/event-list?eventIds=${id}&eventSortsIncluded=MTCH&useMarketGroupCodeCombis=true&marketGroupCodeCombiId=${c}&includeChildMarkets=true&${Q}`, 15000);
        const ms = ((d.data && d.data.events) || []).flatMap(e => e.markets || []);
        if (ms.length) out.push({ c, n: ms.length, boosted: ms.filter(m => m.hasBoostedOutcome).length, groups: [...new Set(ms.map(m => m.groupCode))].slice(0, 8), bytes: JSON.stringify(d).length });
      } catch (e) { } } }));
    out.sort((a, b) => a.c - b.c);
    return res.status(200).json(out);
  }
  if (q.probe2) {
    const sp = treeCache.sports;
    const from = new Date(now).toISOString(), to = new Date(now + 48 * 3600e3).toISOString();
    const u = `${BASE}/event-list?drilldownTagIds=${sp.map(x => x.tag).join(',')}&eventSortsIncluded=MTCH&maxEventsPerDrilldownTagId=300&orderEventsBy=startTime&excludeExpiredMarkets=true&excludeEventsWithNoMarkets=true&excludeResultedEvents=true&startTimeFrom=${from}&startTimeTo=${to}${q.combi ? '&useMarketGroupCodeCombis=true&marketGroupCodeCombiId=' + q.combi : ''}${q.extra || ''}&${Q}`;
    try {
      const d = await getJson(u, 25000); const evs = (d.data && d.data.events) || [];
      const txt = JSON.stringify(evs); const hits = []; const re = /oost/gi; let m;
      while ((m = re.exec(txt)) && hits.length < 5) hits.push(txt.slice(Math.max(0, m.index - 150), m.index + 150));
      const nb = (txt.match(/"hasBoostedOutcome":true/g) || []).length;
      const mcK = {}; evs.forEach(e => JSON.stringify(e.marketCounts || {}).match(/"[A-Za-z_]+"/g)?.forEach(k => { mcK[k] = (mcK[k] || 0) + 1; }));
      const withBldr = [10, 20, 30, 50, 80].map(n => [n, evs.filter(e => e.marketCount >= n && !/virtual|esports/i.test((e.category && e.category.name) || '')).length]);
      return res.status(200).json({ mcSample: evs.slice(0, 2).map(e => ({ n: e.name, marketCount: e.marketCount, marketCounts: e.marketCounts })), mcKeys: mcK, withBldr, sports: sp.length, events: evs.length, keys: evs[0] && Object.keys(evs[0]), boostedTrue: nb, hits, bytes: txt.length });
    } catch (e) { return res.status(200).json({ error: e.message, sports: sp }); }
  }
  if (q.boosts) {   // Buustit: kertoimet, joilla on sekä buustattu (LP) että alkuperäinen (LP_BASE) hinta
    const tags = Object.keys(LEAGUES).filter(x => ids[x]);
    const t2l = {}; tags.forEach(x => { t2l[ids[x].tag] = LEAGUES[x].label; });
    const from = new Date(now).toISOString(), to = new Date(now + 72 * 3600e3).toISOString();
    let evs = [];
    try {
      const d = await getJson(`${BASE}/event-list?drilldownTagIds=${tags.map(x => ids[x].tag).join(',')}&eventSortsIncluded=MTCH&maxEventsPerDrilldownTagId=20&orderEventsBy=startTime&excludeExpiredMarkets=true&excludeEventsWithNoMarkets=true&excludeResultedEvents=true&startTimeFrom=${from}&startTimeTo=${to}&${Q}`);
      evs = ((d.data && d.data.events) || []).filter(e => !e.started).slice(0, 90);
    } catch (e) { errors.push('ottelut: ' + e.message); }
    const boosts = [], chunks = [];
    for (let i = 0; i < evs.length; i += 8) chunks.push(evs.slice(i, i + 8).map(e => e.id));
    let ci = 0;
    const worker = async () => {
      while (ci < chunks.length) {
        const c = chunks[ci++];
        try {
          const m = await getJson(`${BASE}/event-list?eventIds=${c.join(',')}&eventSortsIncluded=MTCH&useMarketGroupCodeCombis=true&marketGroupCodeCombiId=1&includeChildMarkets=true&${Q}`, 25000);
          for (const e of (m.data && m.data.events) || []) {
            const home = (e.teams || []).find(t => t.side === 'HOME'), away = (e.teams || []).find(t => t.side === 'AWAY');
            for (const mk of e.markets || []) {
              if (!mk.hasBoostedOutcome || !ok(mk)) continue;
              for (const o of mk.outcomes || []) {
                if (!ok(o)) continue;
                const lp = (o.prices || []).find(p => p.priceType === 'LP'), base = (o.prices || []).find(p => p.priceType === 'LP_BASE');
                if (!lp || !base || !(+lp.decimal > +base.decimal)) continue;
                const main = ['MATCH_RESULT', 'MATCH_RESULT_NO_OVERTIME', 'MONEY_LINE'].includes(mk.groupCode);
                boosts.push({
                  id: `${e.id}-${o.id}`, event: e.name, home: home && home.name, away: away && away.name, start: e.startTime,
                  league: t2l[e.competitionDrilldownTagId] || (e.type && e.type.name) || '', market: mk.name, groupCode: mk.groupCode,
                  outcome: o.name, side: o.subType || null, boosted: +lp.decimal, base: +base.decimal, boostPct: +((lp.decimal / base.decimal - 1) * 100).toFixed(1),
                  main, sport: (e.category && e.category.name) || '',
                });
              }
            }
          }
        } catch (e) { errors.push('buustit: ' + e.message); }
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    boosts.sort((a, b) => b.boostPct - a.boostPct);
    res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate=600');
    return res.status(200).json({ updated: now, checked: evs.length, count: boosts.length, errors, boosts });
  }
  const tags = want.filter(x => ids[x]);
  const tagToLabel = {}; tags.forEach(x => { tagToLabel[ids[x].tag] = LEAGUES[x].label; });
  const from = new Date(now).toISOString(), to = new Date(now + hours * 3600e3).toISOString();
  let list = [];
  try {
    const d = await getJson(`${BASE}/event-list?drilldownTagIds=${tags.map(x => ids[x].tag).join(',')}&eventSortsIncluded=MTCH&maxEventsPerDrilldownTagId=60&orderEventsBy=startTime&excludeExpiredMarkets=true&excludeEventsWithNoMarkets=true&excludeResultedEvents=true&excludeSettledEvents=true&startTimeFrom=${from}&startTimeTo=${to}&${Q}`);
    list = ((d.data && d.data.events) || []).filter(e => !e.started);
  } catch (e) { errors.push('ottelut: ' + e.message); }
  const label = {}; list.forEach(e => { label[e.id] = tagToLabel[e.competitionDrilldownTagId] || (e.type && e.type.name) || ''; });
  const chunks = []; for (let i = 0; i < list.length; i += 25) chunks.push(list.slice(i, i + 25).map(e => e.id));
  const events = [];
  let ci = 0;
  const worker = async () => {
    while (ci < chunks.length) {
      const c = chunks[ci++];
      try {
        const d = await getJson(`${BASE}/event-list?eventIds=${c.join(',')}&eventSortsIncluded=MTCH&useMarketGroupCodeCombis=true&marketGroupCodeCombiId=55&orderMarketsBy=displayOrder&includeChildMarkets=true&${Q}`);
        for (const e of (d.data && d.data.events) || []) { const x = convert(e, label[e.id] || '', now); if (x) events.push(x); }
      } catch (e) { errors.push('kertoimet: ' + e.message); }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate=120');
  res.status(200).json({ updated: now, leagues: Object.fromEntries(tags.map(x => [x, ids[x].name])), missing: want.filter(x => !ids[x]), count: events.length, errors, events });
};
module.exports.convert = convert;
