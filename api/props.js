// Vercel-palvelinfunktio: GET /api/props?league=nhl&hours=48
// Erikoisvedot yhdestä sarjasta: yli/alle-maalit, tasoitukset (aasialaiset/puck line),
// joukkueen maalit, molemmat tekevät maalin ja pelaajan maalit. Vertaa Veikkausta ja
// Kambi-sivustoja (Unibet, Paf, LeoVegas) samoista markkinoista ja palauttaa
//  - arvovedot: kerroin parempi kuin muiden vedonvälittäjien marginaaliton hinta
//  - arbitraasit: kaksi­suuntaisissa markkinoissa (yli + alle eri sivuilta)
//  - poikkeamat: pelaajavedoissa selvästi muita korkeampi kerroin (arvio)
const OM = require('../lib/oddsmerge.js');
const VK = require('./veikkaus.js');
const KB = 'https://eu-offering-api.kambicdn.com/offering/v2018';
const KQ = 'lang=en_GB&market=FI&client_id=2&channel_id=1';
const VB = 'https://vedot-icasino.veikkaus.fi/api/openbet/content';
const VQ = 'channel=I&lang=fi-FI';
const OPS = { ub: 'Unibet', paf: 'Paf', leo: 'LeoVegas' };
const PATHS = {
  liiga: 'ice_hockey/finland/liiga', nhl: 'ice_hockey/nhl', shl: 'ice_hockey/sweden/shl',
  epl: 'football/england/premier_league', laliga: 'football/spain/la_liga', bundesliga: 'football/germany/bundesliga',
  seriea: 'football/italy/serie_a', ligue1: 'football/france/ligue_1', ucl: 'football/champions_league', uel: 'football/europa_league',
  veikkausliiga: 'football/finland/veikkausliiga', nba: 'basketball/nba',
};
const kpath = p => { const a = p.split('/'); while (a.length < 4) a.push('all'); return a.join('/'); };

async function getJson(url, ms = 15000) {
  const r = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0 (arbitraasietsija)' }, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(String(r.status));
  return r.json();
}
async function pool(items, n, fn) { let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; try { await fn(items[k]); } catch (e) { /* yksittäinen virhe ei kaada */ } } })); }

const strip = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9, -]/g, '').trim();
// Pelaajan nimi -> "sukunimi e" (Kambi käyttää usein muotoa "Sukunimi, Etunimi")
function pkey(n) {
  let s = strip(n); if (!s) return '';
  if (s.includes(',')) { const [l, f] = s.split(',').map(x => x.trim()); s = `${f} ${l}`; }
  const w = s.split(/[\s-]+/).filter(Boolean); if (w.length < 2) return w[0] || '';
  return `${w[w.length - 1]} ${w[0][0]}`;
}
const pretty = n => { const s = String(n || ''); if (!s.includes(',')) return s; const [l, f] = s.split(',').map(x => x.trim()); return `${f} ${l}`; };

// --- Kambi: tarjous -> yhteinen markkina-avain ---
function kambiMarkets(d, ev, sport) {
  const out = [];
  const per = lbl => /period|half|0:00|minute|quarter|1st|2nd|3rd|inning/i.test(lbl) ? null
    : sport === 'football' ? 'ft' : /regular time/i.test(lbl) ? 'rt' : /overtime|including/i.test(lbl) ? 'ot' : (sport === 'basketball' ? 'ot' : null);
  const side = name => { const s = strip(name), h = strip(ev.homeName), a = strip(ev.awayName); return s === h ? 'home' : s === a ? 'away' : null; };
  for (const bo of d.betOffers || []) {
    const outs = (bo.outcomes || []).filter(o => o.status === 'OPEN' && o.odds > 1000);
    if (!outs.length) continue;
    const lbl = (bo.criterion || {}).englishLabel || '', type = (bo.betOfferType || {}).englishName || '';
    const p = per(lbl); if (!p) continue;
    const pr = o => o.odds / 1000;
    if (type === 'Player Occurrence Line' && /^to score/i.test(lbl)) {
      const n = (lbl.match(/at least (\d)/i) || [])[1] || 1;
      for (const o of outs) if (o.type === 'OT_YES' && o.participant) out.push({ key: `score|${n}|${p}|${pkey(o.participant)}`, sel: 'yes', price: pr(o), player: pretty(o.participant), n: +n, per: p });
    } else if (type === 'Over/Under' && outs.length === 2 && /^total (goals|points)/i.test(lbl)) {
      const by = lbl.match(/^total (?:goals|points) by (.+?) -/i);
      const who = by ? side(by[1]) : 'match'; if (!who) continue;
      const line = outs[0].line / 1000;
      for (const o of outs) out.push({ key: `${who === 'match' ? 'total' : 'tt-' + who}|${p}|${line}`, sel: o.type === 'OT_OVER' ? 'over' : 'under', price: pr(o), line, per: p });
    } else if ((type === 'Handicap' || type === 'Asian Handicap') && outs.length === 2 && /handicap|puck line|point spread|run line/i.test(lbl) && !/3-way/i.test(lbl)) {
      const o1 = outs.find(o => o.type === 'OT_ONE'), o2 = outs.find(o => o.type === 'OT_TWO'); if (!o1 || !o2) continue;
      const line = o1.line / 1000;
      out.push({ key: `hcap|${p}|${line}`, sel: 'home', price: pr(o1), line, per: p }, { key: `hcap|${p}|${line}`, sel: 'away', price: pr(o2), line, per: p });
    } else if (type === 'Asian Over/Under' && outs.length === 2 && /total/i.test(lbl) && !/ by /i.test(lbl)) {
      const line = outs[0].line / 1000;
      for (const o of outs) out.push({ key: `total|${p}|${line}`, sel: o.type === 'OT_OVER' ? 'over' : 'under', price: pr(o), line, per: p });
    } else if (type === 'Yes/No' && /^both teams to score/i.test(lbl) && !/period|half/i.test(lbl)) {
      for (const o of outs) out.push({ key: `btts|${p}`, sel: o.type === 'OT_YES' ? 'yes' : 'no', price: pr(o), per: p });
    }
  }
  return out;
}

// --- Veikkaus: markkina -> sama avain ---
function veikkausMarkets(e, sport) {
  const out = [];
  const dec = o => { const lp = (o.prices || []).find(x => x.priceType === 'LP_BASE') || (o.prices || []).find(x => x.priceType === 'LP') || (o.prices || [])[0]; return lp ? +lp.decimal : 0; };
  for (const m of e.markets || []) {
    if (m.active === false || m.displayed === false || (m.status && m.status !== 'ACTIVE')) continue;
    const gc = m.groupCode || '', outs = (m.outcomes || []).filter(o => o.active !== false && o.displayed !== false && (!o.status || o.status === 'ACTIVE') && dec(o) > 1);
    if (!outs.length || /PERIOD|HALF|QUARTER|INNING|BLDR/.test(gc)) continue;
    const noOT = /NO_OT|NO OT|EXC_OT/i.test(gc + ' ' + m.name);
    const p = sport === 'football' ? 'ft' : noOT ? 'rt' : 'ot';
    const hv = m.handicapValue != null ? +m.handicapValue : null;
    let mt;
    if (/^TOTAL_(GOALS|POINTS)_OVER\/UNDER(_NO_OT|_INC_OT.*)?$/.test(gc) && hv != null) {
      for (const o of outs) if (/^(over|yli)/i.test(o.name) || /^(under|alle)/i.test(o.name)) out.push({ key: `total|${p}|${hv}`, sel: /^(over|yli)/i.test(o.name) ? 'over' : 'under', price: dec(o), line: hv, per: p });
    } else if ((mt = gc.match(/^TOTAL_(HOME|AWAY)_(GOALS|POINTS)_OVER_UNDER/)) && hv != null) {
      for (const o of outs) out.push({ key: `tt-${mt[1].toLowerCase()}|${p}|${hv}`, sel: /^(over|yli)/i.test(o.name) ? 'over' : 'under', price: dec(o), line: hv, per: p });
    } else if (/^(HANDICAP_2_WAY(_INC_OT_PENS)?|ASIAN_HANDICAP.*)$/.test(gc) && hv != null && outs.length === 2) {
      for (const o of outs) if (o.subType === 'H' || o.subType === 'A') out.push({ key: `hcap|${p}|${hv}`, sel: o.subType === 'H' ? 'home' : 'away', price: dec(o), line: hv, per: p });
    } else if (gc === 'BOTH_TEAMS_TO_SCORE' && sport === 'football') {
      for (const o of outs) out.push({ key: 'btts|ft', sel: /^(yes|kyllä)/i.test(o.name) ? 'yes' : 'no', price: dec(o), per: 'ft' });
    } else if (gc === 'PLAYER_TOTAL_GOALS' || /GOALSCORER_ANYTIME|ANYTIME_GOALSCORER/.test(gc)) {
      const n = +((m.name.match(/(\d)\+/) || [])[1] || 1);
      for (const o of outs) if (!/no goal|ei maal/i.test(o.name)) out.push({ key: `score|${n}|${p}|${pkey(o.name)}`, sel: 'yes', price: dec(o), player: o.name, n, per: p });
    }
  }
  return out;
}

const PER = { rt: 'varsinainen peliaika', ot: 'sis. jatkoajan', ft: '' };
function label(key, sel, ev, player) {
  const [k, a, b] = key.split('|');
  const per = k === 'score' ? PER[b] : PER[a];
  const pp = per ? ` (${per})` : '';
  if (k === 'total') return { market: `Maalit yli/alle ${b}${pp}`, outcome: `${sel === 'over' ? 'Yli' : 'Alle'} ${b}` };
  if (k.startsWith('tt-')) { const t = k === 'tt-home' ? ev.home : ev.away; return { market: `${t}: maalit yli/alle ${b}${pp}`, outcome: `${t} ${sel === 'over' ? 'yli' : 'alle'} ${b}` }; }
  if (k === 'hcap') { const l = +b, t = sel === 'home' ? ev.home : ev.away, ln = sel === 'home' ? l : -l; return { market: `Tasoitus${pp}`, outcome: `${t} ${ln > 0 ? '+' : ''}${ln}` }; }
  if (k === 'btts') return { market: 'Molemmat tekevät maalin', outcome: sel === 'yes' ? 'Kyllä' : 'Ei' };
  if (k === 'score') return { market: `Pelaaja tekee ${a === '1' ? 'maalin' : a + '+ maalia'}${pp}`, outcome: player };
  return { market: key, outcome: sel };
}
const med = a => { const s = a.slice().sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

function analyze(ev, books) {
  // books: { bookKey: { title, list: [{key, sel, price, ...}] } }
  const M = {};
  for (const [bk, b] of Object.entries(books)) for (const x of b.list) {
    const m = M[x.key] || (M[x.key] = { key: x.key, player: x.player, by: {} });
    if (x.player && !m.player) m.player = x.player;
    (m.by[bk] = m.by[bk] || {})[x.sel] = x.price;
  }
  const picks = [];
  for (const m of Object.values(M)) {
    const bks = Object.keys(m.by); if (bks.length < 2) continue;
    const isProp = m.key.startsWith('score|');
    if (!isProp) {
      const sels = m.key.startsWith('hcap') ? ['home', 'away'] : m.key.startsWith('btts') ? ['yes', 'no'] : ['over', 'under'];
      const full = bks.filter(b => sels.every(s => m.by[b][s] > 1));
      if (full.length < 2) continue;
      const nv = {}; full.forEach(b => { const inv = sels.map(s => 1 / m.by[b][s]), t = inv[0] + inv[1]; nv[b] = { [sels[0]]: inv[0] / t, [sels[1]]: inv[1] / t }; });
      // Arbitraasi: paras kerroin kummallekin puolelle
      const best = sels.map(s => full.reduce((acc, b) => m.by[b][s] > acc.p ? { p: m.by[b][s], b } : acc, { p: 0, b: null }));
      const inv = 1 / best[0].p + 1 / best[1].p;
      if (inv < 0.995 && best[0].b !== best[1].b) picks.push({ kind: 'arb', key: m.key, pct: (1 / inv - 1) * 100, legs: sels.map((s, i) => ({ sel: s, odds: best[i].p, book: best[i].b, ...label(m.key, s, ev) })) });
      for (const b of full) for (const s of sels) {
        const others = full.filter(x => x !== b && books[x].family !== books[b].family);
        const refs = others.length ? others : full.filter(x => x !== b);
        if (!refs.length) continue;
        const p = med(refs.map(x => nv[x][s])), odds = m.by[b][s], evv = p * odds - 1;
        if (evv >= 0.03 && odds <= 6 && p > 0.12) picks.push({ kind: 'value', key: m.key, sel: s, book: b, odds, fair: 1 / p, ev: evv, refs: refs.map(x => books[x].title), others: full.filter(x => x !== b).map(x => ({ book: books[x].title, odds: m.by[x][s] })), ...label(m.key, s, ev) });
      }
    } else {
      // Pelaajavedot ovat yksipuolisia: arvio muiden mediaanista ~8 % marginaalilla
      const pr = bks.map(b => ({ b, p: m.by[b].yes })).filter(x => x.p > 1);
      if (pr.length < 2) continue;
      for (const x of pr) {
        const oth = pr.filter(y => y.b !== x.b && books[y.b].family !== books[x.b].family); if (!oth.length) continue;
        const mo = med(oth.map(y => y.p)), ratio = x.p / mo;
        if (ratio < 1.12 || x.p > 15) continue;
        const pEst = (1 / mo) * 0.92;
        picks.push({ kind: 'diff', key: m.key, sel: 'yes', book: x.b, odds: x.p, fair: 1 / pEst, ev: pEst * x.p - 1, ratio, est: true, others: pr.filter(y => y.b !== x.b).map(y => ({ book: books[y.b].title, odds: y.p })), ...label(m.key, 'yes', ev, m.player) });
      }
    }
  }
  return picks;
}

module.exports = async (req, res) => {
  const q = req.query || {};
  const lg = String(q.league || 'nhl');
  const path = PATHS[lg]; if (!path) return res.status(400).json({ error: 'tuntematon sarja' });
  const sport = path.split('/')[0];
  const hours = Math.min(96, Math.max(6, +q.hours || 48));
  const maxEv = Math.min(16, +q.max || 10);
  const now = Date.now(), until = now + hours * 3600e3;
  const errors = [];
  // 1) Kambin ottelut
  let kev = [];
  try {
    const lv = await getJson(`${KB}/ub/listView/${kpath(path)}.json?${KQ}&useCombined=true`);
    kev = (lv.events || []).map(r => r.event).filter(e => e && e.state === 'NOT_STARTED' && Date.parse(e.start) < until && Date.parse(e.start) > now)
      .sort((a, b) => Date.parse(a.start) - Date.parse(b.start)).slice(0, maxEv);
  } catch (e) { errors.push('Kambi: ' + e.message); }
  // 2) Veikkauksen ottelut samasta sarjasta
  let vev = [];
  try {
    const ids = await VK.leagueIds(); const tag = ids[lg] && ids[lg].tag;
    if (tag) {
      const from = new Date(now).toISOString(), to = new Date(until).toISOString();
      const d = await getJson(`${VB}/event-list?drilldownTagIds=${tag}&eventSortsIncluded=MTCH&maxEventsPerDrilldownTagId=40&orderEventsBy=startTime&excludeExpiredMarkets=true&excludeEventsWithNoMarkets=true&excludeResultedEvents=true&startTimeFrom=${from}&startTimeTo=${to}&${VQ}`, 20000);
      vev = ((d.data && d.data.events) || []).filter(e => !e.started).slice(0, maxEv);
    }
  } catch (e) { errors.push('Veikkaus: ' + e.message); }
  // 3) yhdistetään ottelut
  const games = kev.map(e => ({ home: e.homeName, away: e.awayName, start: e.start, kid: e.id, books: {} }));
  for (const v of vev) {
    const h = (v.teams || []).find(t => t.side === 'HOME'), a = (v.teams || []).find(t => t.side === 'AWAY'); if (!h || !a) continue;
    const g = games.find(x => OM.sameEvent({ commence_time: x.start, home_team: x.home, away_team: x.away }, { commence_time: v.startTime, home_team: h.name, away_team: a.name }) === 1);
    if (g) g.vid = v.id; else games.push({ home: h.name, away: a.name, start: v.startTime, vid: v.id, books: {} });
  }
  // 4) kaikki markkinat
  const jobs = [];
  for (const g of games) if (g.kid) for (const op of Object.keys(OPS)) jobs.push({ g, op });
  await pool(jobs, 10, async ({ g, op }) => {
    const d = await getJson(`${KB}/${op}/betoffer/event/${g.kid}.json?${KQ}&includeParticipants=true`);
    const ev = (d.events || [])[0] || { homeName: g.home, awayName: g.away };
    g.books['kambi_' + op] = { title: OPS[op], family: op === 'leo' ? 'leo' : 'kambi', list: kambiMarkets(d, ev, sport) };
  });
  const vids = games.filter(g => g.vid).map(g => g.vid), chunks = [];
  for (let i = 0; i < vids.length; i += 3) chunks.push(vids.slice(i, i + 3));
  await pool(chunks, 4, async c => {
    const d = await getJson(`${VB}/event-list?eventIds=${c.join(',')}&eventSortsIncluded=MTCH&useMarketGroupCodeCombis=true&marketGroupCodeCombiId=1&includeChildMarkets=true&${VQ}`, 25000);
    for (const e of (d.data && d.data.events) || []) { const g = games.find(x => String(x.vid) === String(e.id)); if (g) g.books.veikkaus = { title: 'Veikkaus', family: 'veikkaus', list: veikkausMarkets(e, sport) }; }
  });
  // 5) analyysi
  const picks = [];
  for (const g of games) {
    const ev = { home: g.home, away: g.away };
    for (const p of analyze(ev, g.books)) {
      if (p.book) p.title = g.books[p.book].title;
      if (p.legs) p.legs.forEach(l => { l.title = g.books[l.book].title; });
      picks.push({ ...p, event: `${g.home} – ${g.away}`, home: g.home, away: g.away, start: g.start, league: lg });
    }
  }
  picks.sort((a, b) => (b.kind === 'arb') - (a.kind === 'arb') || (b.ev || b.pct / 100) - (a.ev || a.pct / 100));
  res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate=600');
  res.status(200).json({ updated: now, league: lg, games: games.map(g => ({ home: g.home, away: g.away, start: g.start, books: Object.keys(g.books), markets: Object.values(g.books).reduce((s, b) => s + b.list.length, 0) })), errors, count: picks.length, picks: picks.slice(0, 150) });
};
module.exports.analyze = analyze;
module.exports.pkey = pkey;
