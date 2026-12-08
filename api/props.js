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
const OPS = { ub: 'Unibet' }; // Paf ja LeoVegas hinnoittelevat erikoisvedot käytännössä kuten Unibet – vähemmän kutsuja Kambille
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
    if (type === 'Player Occurrence Line' && (/^player to score at least (\d) points?/i.test(lbl) || /^player to record at least (\d) assists?/i.test(lbl))) {
      const pts = /points?/i.test(lbl), n = (lbl.match(/at least (\d)/i) || [])[1] || 1;
      for (const o of outs) if (o.participant && (o.type === 'OT_YES' || o.type === 'OT_NO')) out.push({ key: `${pts ? 'pts' : 'ast'}|${n}|${p}|${pkey(o.participant)}`, sel: o.type === 'OT_YES' ? 'yes' : 'no', price: pr(o), player: pretty(o.participant), n: +n, per: p });
    } else if (type === 'Player Occurrence Line' && /^player's shots on goal/i.test(lbl)) {
      for (const o of outs) if (o.participant && (o.type === 'OT_OVER' || o.type === 'OT_UNDER')) out.push({ key: `sog|${p}|${o.line / 1000}|${pkey(o.participant)}`, sel: o.type === 'OT_OVER' ? 'over' : 'under', price: pr(o), player: pretty(o.participant), line: o.line / 1000, per: p });
    } else if (type === 'Player Occurrence Line' && /^to score/i.test(lbl)) {
      const n = (lbl.match(/at least (\d)/i) || [])[1] || 1;
      for (const o of outs) if ((o.type === 'OT_YES' || o.type === 'OT_NO') && o.participant) out.push({ key: `score|${n}|${p}|${pkey(o.participant)}`, sel: o.type === 'OT_YES' ? 'yes' : 'no', price: pr(o), player: pretty(o.participant), n: +n, per: p });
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
    } else if (gc === 'PLAYER_TOTAL_ASSISTS_UNDEFINED' || gc === 'PLAYER_TOTAL_POINTS_UNDEFINED') {
      const pl = m.name.replace(/\s+(Syöttöpisteet|Tehopisteet).*$/i, '').trim(), k = gc.includes('ASSISTS') ? 'ast' : 'pts';
      for (const o of outs) { const n = (o.name.match(/^(\d)\+/) || [])[1]; if (n) out.push({ key: `${k}|${n}|${p}|${pkey(pl)}`, sel: 'yes', price: dec(o), player: pl, n: +n, per: p }); }
    } else if (gc === 'TOTAL_SHOTS_ON_TARGET_OVER/UNDER_PLAYER_INC_OT') {
      const pl = m.name.replace(/\s+Total Shots On Target.*$/i, '').trim(), line = hv != null ? hv : +((m.name.match(/(\d+[,.]\d)/) || [])[1] || '').replace(',', '.');
      if (line) for (const o of outs) out.push({ key: `sog|ot|${line}|${pkey(pl)}`, sel: /^(over|yli)/i.test(o.name) ? 'over' : 'under', price: dec(o), player: pl, line, per: 'ot' });
    } else if (gc === 'PLAYER_TOTAL_GOALS' || /GOALSCORER_ANYTIME|ANYTIME_GOALSCORER/.test(gc)) {
      const n = +((m.name.match(/(\d)\+/) || [])[1] || 1);
      for (const o of outs) if (!/no goal|ei maal/i.test(o.name)) out.push({ key: `score|${n}|${p}|${pkey(o.name)}`, sel: 'yes', price: dec(o), player: o.name, n, per: p });
    }
  }
  return out;
}

// --- Smarkets-pörssi: terävä vertailuhinta yli/alle- ja tasoitusmarkkinoille ---
const SM = 'https://api.smarkets.com/v3';
const SMTYPE = { ice_hockey: 'ice_hockey_match', football: 'football_match', basketball: 'basketball_match' };
async function smarkets(games, sport, until, errors) {
  const type = SMTYPE[sport]; if (!type) return;
  try {
    const evs = [];
    let url = `${SM}/events/?type=${type}&state=upcoming&sort=start_datetime,id&limit=200`;
    for (let i = 0; i < 3 && url; i++) {
      const d = await getJson(url); evs.push(...(d.events || []));
      const last = (d.events || []).slice(-1)[0];
      url = d.pagination && d.pagination.next_page && last && Date.parse(last.start_datetime) < until ? `${SM}/events/${d.pagination.next_page}` : null;
    }
    const hit = [];
    for (const e of evs) {
      if (!/ vs /.test(e.name)) continue;
      const [h, a] = e.name.split(' vs ');
      const g = games.find(x => OM.sameEvent({ commence_time: x.start, home_team: x.home, away_team: x.away }, { commence_time: e.start_datetime, home_team: h, away_team: a }) === 1);
      if (g) hit.push({ g, e, h, a });
    }
    if (!hit.length) return;
    const mk = [];
    for (let i = 0; i < hit.length; i += 40) {
      const d = await getJson(`${SM}/events/${hit.slice(i, i + 40).map(x => x.e.id).join(',')}/markets/?limit_by_event=80`);
      for (const m of d.markets || []) { const x = hit.find(y => String(y.e.id) === String(m.event_id)); if (x) mk.push({ ...x, m }); }
    }
    const want = mk.filter(x => /over\/under|handicap| [-+][\d.]+ \/ /i.test(x.m.name) && !/period|half|quarter|corners|cards|booking/i.test(x.m.name));
    const C = {}, Qt = {};
    for (let i = 0; i < want.length; i += 50) {
      const ids = want.slice(i, i + 50).map(x => x.m.id).join(',');
      const [c, q] = await Promise.all([getJson(`${SM}/markets/${ids}/contracts/`), getJson(`${SM}/markets/${ids}/quotes/`)]);
      for (const k of c.contracts || []) (C[k.market_id] = C[k.market_id] || []).push(k);
      Object.assign(Qt, q);
    }
    const back = id => { const o = ((Qt[id] || {}).offers || []).filter(x => x.price > 0 && x.quantity * x.price / 1e8 >= 5); return o.length ? 10000 / Math.min(...o.map(x => x.price)) : 0; };
    for (const { g, m, h, a } of want) {
      const cs = C[m.id] || []; if (cs.length !== 2) continue;
      const rt = /regular time/i.test(m.name), p = sport === 'football' ? 'ft' : rt ? 'rt' : 'ot';
      const nm = m.name.replace(/^regular time /i, '');
      const list = (g.books.smarkets = g.books.smarkets || { title: 'Smarkets', family: 'exchange', sharp: true, list: [] }).list;
      let t;
      if ((t = nm.match(/^(?:(.+?) )?over\/under ([\d.]+)(?: goals| points)?$/i))) {
        const line = +t[2]; let who = 'match';
        if (t[1]) { const sh = OM.sim(t[1], g.home), sa = OM.sim(t[1], g.away); who = sh > sa && sh >= 0.5 ? 'home' : sa > sh && sa >= 0.5 ? 'away' : null; }
        if (!who) continue;
        for (const c of cs) { const pr = back(c.id); if (pr > 1) list.push({ key: `${who === 'match' ? 'total' : 'tt-' + who}|${p}|${line}`, sel: /^over/i.test(c.name) ? 'over' : 'under', price: pr, line, per: p }); }
      } else if ((t = nm.match(/^(.+?) ([-+]?[\d.]+) \/ (.+?) ([-+]?[\d.]+)$/))) {
        const homeFirst = OM.sim(t[1], g.home) >= OM.sim(t[1], g.away);
        const line = +(homeFirst ? t[2] : t[4]);
        for (const c of cs) {
          const pr = back(c.id); if (!(pr > 1)) continue;
          const isHome = OM.sim(c.name, g.home) > OM.sim(c.name, g.away) || /^home$/i.test(c.slug || '');
          list.push({ key: `hcap|${p}|${line}`, sel: isHome ? 'home' : 'away', price: pr, line, per: p });
        }
      }
    }
  } catch (e) { errors.push('Smarkets: ' + e.message); }
}

const PER = { rt: 'varsinainen peliaika', ot: 'sis. jatkoajan', ft: '' };
function label(key, sel, ev, player) {
  const [k, a, b] = key.split('|');
  const per = (k === 'score' || k === 'pts' || k === 'ast') ? PER[b] : PER[a];
  const pp = per ? ` (${per})` : '';
  if (k === 'total') return { market: `Maalit yli/alle ${b}${pp}`, outcome: `${sel === 'over' ? 'Yli' : 'Alle'} ${b}` };
  if (k.startsWith('tt-')) { const t = k === 'tt-home' ? ev.home : ev.away; return { market: `${t}: maalit yli/alle ${b}${pp}`, outcome: `${t} ${sel === 'over' ? 'yli' : 'alle'} ${b}` }; }
  if (k === 'hcap') { const l = +b, t = sel === 'home' ? ev.home : ev.away, ln = sel === 'home' ? l : -l; return { market: `Tasoitus${pp}`, outcome: `${t} ${ln > 0 ? '+' : ''}${ln}` }; }
  if (k === 'btts') return { market: 'Molemmat tekevät maalin', outcome: sel === 'yes' ? 'Kyllä' : 'Ei' };
  if (k === 'score') return { market: `Pelaaja tekee ${a === '1' ? 'maalin' : a + '+ maalia'}${pp}`, outcome: sel === 'no' ? `${player} ei maalia` : player };
  if (k === 'pts' || k === 'ast') { const w = k === 'pts' ? 'tehopisteet' : 'syöttöpisteet'; return { market: `Pelaajan ${w} ${a}+${pp}`, outcome: `${player} ${sel === 'no' ? 'alle ' + a : a + '+'} ${w.replace('pisteet', 'pistettä')}` }; }
  if (k === 'sog') return { market: `Laukaukset maalia kohti yli/alle ${b}${pp}`, outcome: `${player} ${sel === 'over' ? 'yli' : 'alle'} ${b}` };
  return { market: key, outcome: sel };
}
// --- pelaajamalli: kauden tahti otteluittain (Poisson), vastustajan puolustus huomioiden ---
const CAL = 1.15;   // kalibrointikerroin: markkinaan verrattuna Poisson-malli aliarvioi pisteet/syötöt/laukaukset ~15 %
const poisCdf = (l, k) => { let p = Math.exp(-l), s = p; for (let i = 1; i <= k; i++) { p *= l / i; s += p; } return s; };
function playerModel(M, key, sel, game) {
  if (!M || !M.players) return null;
  const [k, a, b, c] = key.split('|');
  const pk = k === 'sog' ? c : c === undefined ? b : c;
  const pl = M.players[k === 'sog' ? c : key.split('|')[3]];
  if (!pl || pl.gp < 5) return null;
  if (pl.injured || pl.suspended) return { p: 0, why: pl.injured ? 'loukkaantunut' : 'pelikielto', pl };
  // ESPN:n poissaolot (NHL): pois = ei pelaa, päivä kerrallaan = epävarma
  let dtd = false;
  for (const L of Object.values(M.injuries || {})) for (const x of L) if (pkey(x.name) === pkey(pl.name)) { if (/out|ir|injured reserve|suspen/i.test(x.status)) return { p: 0, why: `poissa (${x.status})`, pl }; if (/day/i.test(x.status)) dtd = true; }
  const own = OM.sim(pl.team, game.home) >= OM.sim(pl.team, game.away) ? 'home' : 'away';
  const opp = M.teams && M.teams[Object.keys(M.teams).find(t => OM.sim(t, own === 'home' ? game.away : game.home) >= 0.8)];
  const oppF = opp && opp.gp ? Math.sqrt((opp.ga / opp.gp) / M.avg) : 1;   // vahvempi vastustajan puolustus -> vähemmän
  // Bayes-kutistus: pelaajan oma tahti yhdistetään peliaikaan perustuvaan liigatason oletukseen (20 ottelun painolla).
  // Maaliprosentit vaihtelevat paljon sattumalta – ilman tätä muutaman hyvän illan pelaaja näyttäisi tähdeltä.
  const D = /^(D|P)$/i.test(pl.pos || ''), toiH = pl.toi ? pl.toi / 3600 : (D ? 0.33 : 0.27);
  const per60 = { score: D ? 0.22 : 0.75, ast: D ? 0.75 : 1.05, pts: D ? 0.97 : 1.8, sog: D ? 4.6 : 7.4 }[k];
  const prior = per60 * toiH, K = 20;
  const stat = k === 'sog' ? pl.s : k === 'score' ? pl.g : k === 'ast' ? pl.a : pl.pts;
  if (k === 'sog' && !stat) return null;
  let rate = (stat + prior * K) / (pl.gp + K), n;
  if (k === 'sog') n = Math.floor(+b) + 1; else { rate *= oppF; n = +a; }
  if (!(rate > 0)) return null;
  // kalibrointi: malli on vertailussa ollut ~12 % markkinaa optimistisempi (vaihtelu > Poisson), epävarma pelaaja -30 %
  const pOver = Math.min(0.95, (1 - poisCdf(rate, n - 1)) * CAL * (dtd ? 0.7 : 1));
  return { p: sel === 'yes' || sel === 'over' ? pOver : 1 - pOver, rate, pl, dtd };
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
    const isPlayer = /^(score|pts|ast|sog)\|/.test(m.key);
    const sels = m.key.startsWith('hcap') ? ['home', 'away'] : /^(btts|score|pts|ast)/.test(m.key) ? ['yes', 'no'] : ['over', 'under'];
    const twoWay = bks.filter(b => sels.every(s => m.by[b][s] > 1));
    if (isPlayer && twoWay.length) {
      // pelaajaveto, jossa ainakin yhdellä on molemmat puolet (kyllä/ei, yli/alle): marginaaliton hinta siitä
      const nv = {}; twoWay.forEach(b => { const inv = sels.map(s => 1 / m.by[b][s]), t = inv[0] + inv[1]; if (t > 0.98 && t < 1.3) nv[b] = { [sels[0]]: inv[0] / t, [sels[1]]: inv[1] / t }; });
      for (const b of bks) for (const s of sels) {
        const odds = m.by[b][s]; if (!(odds > 1)) continue;
        const refs = Object.keys(nv).filter(x => books[x].family !== books[b].family); if (!refs.length) continue;
        const p = med(refs.map(x => nv[x][s])), evv = p * odds - 1;
        if (evv >= 0.04 && evv <= 0.25 && odds <= 6 && p > 0.15 && p < 0.9) picks.push({ kind: 'value', player: true, key: m.key, sel: s, book: b, odds, fair: 1 / p, ev: evv, sharpRef: false, refs: refs.map(x => books[x].title), others: bks.filter(x => x !== b && m.by[x][s]).map(x => ({ book: books[x].title, odds: m.by[x][s] })), ...label(m.key, s, ev, m.player) });
      }
      continue;
    }
    if (!isPlayer) {
      // vain uskottavat hinnat: kummankin puolen marginaali järkevä (ohut pörssi tai virheellinen linja pois)
      const full = bks.filter(b => sels.every(s => m.by[b][s] > 1) && (t => t > 0.98 && t < 1.2)(1 / m.by[b][sels[0]] + 1 / m.by[b][sels[1]]));
      if (full.length < 2) continue;
      const nv = {}; full.forEach(b => { const inv = sels.map(s => 1 / m.by[b][s]), t = inv[0] + inv[1]; nv[b] = { [sels[0]]: inv[0] / t, [sels[1]]: inv[1] / t }; });
      // Arbitraasi: paras kerroin kummallekin puolelle
      const best = sels.map(s => full.filter(b => !books[b].sharp).reduce((acc, b) => m.by[b][s] > acc.p ? { p: m.by[b][s], b } : acc, { p: 0, b: null }));
      const inv = 1 / best[0].p + 1 / best[1].p;
      if (best[0].b && best[1].b && inv < 0.995 && books[best[0].b].family !== books[best[1].b].family) picks.push({ kind: 'arb', key: m.key, pct: (1 / inv - 1) * 100, legs: sels.map((s, i) => ({ sel: s, odds: best[i].p, book: best[i].b, ...label(m.key, s, ev) })) });
      for (const b of full) for (const s of sels) {
        if (books[b].sharp) continue;   // pörssi on vertailukohta, ei pelattava kohde
        const sharp = full.filter(x => books[x].sharp);
        const refs = sharp.length ? sharp : full.filter(x => x !== b && books[x].family !== books[b].family);
        if (!refs.length) continue;
        const p = med(refs.map(x => nv[x][s])), odds = m.by[b][s], evv = p * odds - 1;
        // Ilman pörssiä vertailu on kahden vedonvälittäjän välinen: iso ero johtuu usein eri säännöistä (esim. jatkoaika), ei arvosta
        if (evv >= (sharp.length ? 0.02 : 0.04) && evv <= (sharp.length ? 0.2 : 0.12) && odds <= (sharp.length ? 6 : 4) && p > 0.15 && p < 0.85) picks.push({ kind: 'value', key: m.key, sel: s, book: b, odds, fair: 1 / p, ev: evv, sharpRef: !!sharp.length, refs: refs.map(x => books[x].title), others: full.filter(x => x !== b).map(x => ({ book: books[x].title, odds: m.by[x][s] })), ...label(m.key, s, ev) });
      }
    } else {
      // Pelaajavedot ovat yksipuolisia: arvio muiden mediaanista ~8 % marginaalilla
      const pr = bks.map(b => ({ b, p: m.by[b].yes || m.by[b].over })).filter(x => x.p > 1);
      if (pr.length < 2) continue;
      for (const x of pr) {
        const oth = pr.filter(y => y.b !== x.b && books[y.b].family !== books[x.b].family); if (!oth.length) continue;
        const mo = med(oth.map(y => y.p)), ratio = x.p / mo;
        if (ratio < 1.15 || x.p > 10) continue;
        const pEst = (1 / mo) * Math.max(0.75, 0.95 - 0.015 * mo); // pitkissä kertoimissa marginaali on suurempi
        picks.push({ kind: 'diff', player: true, key: m.key, sel: 'yes', book: x.b, odds: x.p, fair: 1 / pEst, ev: pEst * x.p - 1, ratio, est: true, others: pr.filter(y => y.b !== x.b).map(y => ({ book: books[y.b].title, odds: y.p })), ...label(m.key, 'yes', ev, m.player) });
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
    // Ottelulista sovelluksen omasta Kambi-hausta (välimuistissa), ei erillistä listakutsua
    const host = req.headers && req.headers.host ? `https://${req.headers.host}` : 'https://arbitraasietsija.vercel.app';
    const lv = await getJson(`${host}/api/odds?ops=ub&sports=${encodeURIComponent(path)}&hours=${hours}`, 20000);
    kev = (lv.events || []).filter(e => e.kambi_id && Date.parse(e.commence_time) > now && Date.parse(e.commence_time) < until)
      .map(e => ({ id: e.kambi_id, homeName: e.home_team, awayName: e.away_team, start: e.commence_time }))
      .sort((a, b) => Date.parse(a.start) - Date.parse(b.start)).slice(0, maxEv);
    if (lv.errors && lv.errors.length) errors.push('Kambi: ' + lv.errors[0]);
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
  let kErr = 0;
  let blocked = false;
  await pool(jobs, 2, async ({ g, op }) => {
    // Kambi rajoittaa tiheitä kutsuja (410/429): kunnioitetaan rajoitusta – ei lisäkutsuja tämän haun aikana
    if (blocked) throw new Error('rajoitettu');
    let d = null, last = null;
    for (const o of ['ub', 'ub']) {
      try { d = await getJson(`${KB}/${o}/betoffer/event/${g.kid}.json?${KQ}&includeParticipants=true`); break; }
      catch (e) { last = e; if (/410|429/.test(e.message)) { blocked = true; break; } if (!/5\d\d/.test(e.message)) break; await new Promise(r => setTimeout(r, 1500)); }
    }
    if (!d){ if (!kErr++) errors.push(blocked ? 'Kambi rajoittaa hakuja hetkellisesti – erikoisvedot palaavat, kun rajoitus poistuu' : `Kambi ${op}: ${last && last.message}`); throw last; }
    const ev = (d.events || [])[0] || { homeName: g.home, awayName: g.away };
    g.books['kambi_' + op] = { title: OPS[op], family: 'kambi', list: kambiMarkets(d, ev, sport) };
  });
  const vids = games.filter(g => g.vid).map(g => g.vid), chunks = [];
  for (let i = 0; i < vids.length; i += 3) chunks.push(vids.slice(i, i + 3));
  await pool(chunks, 4, async c => {
    const d = await getJson(`${VB}/event-list?eventIds=${c.join(',')}&eventSortsIncluded=MTCH&useMarketGroupCodeCombis=true&marketGroupCodeCombiId=1&includeChildMarkets=true&${VQ}`, 25000);
    for (const e of (d.data && d.data.events) || []) { const g = games.find(x => String(x.vid) === String(e.id)); if (g) g.books.veikkaus = { title: 'Veikkaus', family: 'veikkaus', list: veikkausMarkets(e, sport) }; }
  });
  await smarkets(games, sport, until, errors);
  if (q.labels) {   // rakenteen tarkistus: pelaajamarkkinoiden nimet
    const g = games.find(x => x.kid && x.vid) || games[0]; const out = { game: g && `${g.home} – ${g.away}` };
    try { const d = await getJson(`${KB}/ub/betoffer/event/${g.kid}.json?${KQ}&includeParticipants=true`);
      out.kambi = [...new Set((d.betOffers || []).filter(b => (b.betOfferType || {}).englishName === 'Player Occurrence Line' || /player|assist|point/i.test((b.criterion || {}).englishLabel || '')).map(b => `${b.criterion.englishLabel} | ${b.betOfferType.englishName} | ${(b.outcomes || [])[0] && [b.outcomes[0].type, b.outcomes[0].line, b.outcomes[0].participant].join('/')}`))]; } catch (e) { out.kErr = e.message; }
    try { const d = await getJson(`${VB}/event-list?eventIds=${g.vid}&eventSortsIncluded=MTCH&useMarketGroupCodeCombis=true&marketGroupCodeCombiId=1&includeChildMarkets=true&${VQ}`, 25000);
      out.veikkaus = ((d.data.events[0] || {}).markets || []).filter(m => /PLAYER|GOALSCORER|ASSIST|POINT/.test(m.groupCode)).map(m => `${m.groupCode} | ${m.name} | ${(m.outcomes || []).slice(0, 2).map(o => o.name + ' ' + ((o.prices || [])[0] || {}).decimal).join(' ; ')}`); } catch (e) { out.vErr = e.message; }
    return res.status(200).json(out);
  }
  // pelaajamalli (NHL ja Liiga): omista tilastoista laskettu todennäköisyys pelaajavedoille
  let MODEL = null;
  if (lg === 'nhl' || lg === 'liiga') {
    try { const host = req.headers && req.headers.host ? `https://${req.headers.host}` : 'https://arbitraasietsija.vercel.app'; MODEL = await getJson(`${host}/api/model?league=${lg}`, 40000); if (MODEL.error) MODEL = null; }
    catch (e) { errors.push('Malli: ' + e.message); }
  }
  // 5) analyysi
  const picks = [];
  for (const g of games) {
    const ev = { home: g.home, away: g.away };
    for (const p of analyze(ev, g.books)) {
      if (p.book) p.title = g.books[p.book].title;
      if (p.player && MODEL) {
        const m = playerModel(MODEL, p.key, p.sel, g);
        if (m) {
          p.model = +m.p.toFixed(4); p.modelEv = +(m.p * p.odds - 1).toFixed(4);
          if (m.why) p.modelNote = m.why; else p.modelNote = `${m.dtd ? 'epävarma (päivä kerrallaan) · ' : ''}${m.pl.name}: ${m.pl.gp} ottelua, ${p.key.startsWith('sog') ? (m.pl.s / m.pl.gp).toFixed(1) + ' laukausta' : p.key.startsWith('ast') ? (m.pl.a / m.pl.gp).toFixed(2) + ' syöttöä' : p.key.startsWith('pts') ? (m.pl.pts / m.pl.gp).toFixed(2) + ' pistettä' : (m.pl.g / m.pl.gp).toFixed(2) + ' maalia'}/ottelu`;
          if (m.why) continue;                                    // pelaaja ei pelaa -> pois
          const mkt = p.fair ? 1 / p.fair : null;                // markkinan (tai arvion) todennäköisyys
          if (p.kind === 'diff' && p.modelEv < -0.05) continue;   // malli ei tue poikkeamaa -> pois
          // poikkeama nostetaan arvovedoksi vain, kun malli tukee sitä eikä ole järjettömän kaukana markkinasta
          if (p.kind === 'diff' && p.modelEv >= 0.06 && (!mkt || m.p <= mkt * 1.5)) { p.kind = 'value'; p.fair = 1 / ((m.p + (mkt || m.p)) / 2); p.ev = p.odds / p.fair - 1; p.est = false; p.refs = ['Pelaajamalli + muut kertoimet']; }
        }
      }
      if (p.legs) p.legs.forEach(l => { l.title = g.books[l.book].title; });
      picks.push({ ...p, event: `${g.home} – ${g.away}`, home: g.home, away: g.away, start: g.start, league: lg });
    }
  }
  const seen = {}, uniq = [];
  for (const p of picks) {
    if (p.kind === 'arb'){ uniq.push(p); continue; }
    const k = `${p.event}|${p.key}|${p.sel}|${p.odds}`;
    if (seen[k]) { if (!seen[k].title.includes(p.title)) seen[k].title += ', ' + p.title; seen[k].others = seen[k].others.filter(o => !p.title.includes(o.book)); continue; }
    seen[k] = p; uniq.push(p);
  }
  picks.length = 0; picks.push(...uniq.map(p => p.kind === 'value' || p.kind === 'diff' ? { ...p, others: p.others.filter(o => !p.title.split(', ').includes(o.book)) } : p));
  const rank = p => p.kind === 'arb' ? 10 + p.pct : p.kind === 'value' ? p.ev * (p.sharpRef ? 1.5 : p.player ? 0.8 : 1) : (p.ratio - 1) * 0.1;
  picks.sort((a, b) => rank(b) - rank(a));
  res.setHeader('Cache-Control', 's-maxage=900, stale-while-revalidate=7200');
  res.status(200).json({ updated: now, league: lg, games: games.map(g => ({ home: g.home, away: g.away, start: g.start, books: Object.keys(g.books), markets: Object.values(g.books).reduce((s, b) => s + b.list.length, 0) })), errors, count: picks.length, picks: picks.slice(0, 200) });
};
module.exports.analyze = analyze;
module.exports.pkey = pkey;
