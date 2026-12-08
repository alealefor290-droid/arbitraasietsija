// Vercel-palvelinfunktio: GET /api/model?league=nhl|liiga|football
// Omat tilastomallit ilmaisista lähteistä (ei avaimia):
//  - NHL: virallinen api-web.nhle.com (joukkueiden maalit, pelaajien maalit/syötöt/laukaukset/peliaika)
//  - Liiga: liiga.fi:n julkinen tilastopalvelu (ottelut ja pelaajatilastot, loukkaantuneet/pelikiellossa)
//  - Jalkapallo: football-data.co.uk (tulokset, xG ja Betfairin loppukertoimet) -> maalimalli + takautuva testi
//  - Poissaolot: ESPN:n loukkaantumislistat (NHL, NBA)
const cache = {};
async function get(url, ms = 20000, text = false) {
  const r = await fetch(url, { redirect: 'follow', headers: { 'user-agent': 'Mozilla/5.0 (arbitraasietsija)', accept: text ? 'text/csv,*/*' : 'application/json' }, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`${r.status}`);
  return text ? r.text() : r.json();
}
async function memo(key, ttl, fn) { const c = cache[key]; if (c && Date.now() - c.t < ttl) return c.v; const v = await fn(); cache[key] = { t: Date.now(), v }; return v; }
async function pool(items, n, fn) { const out = []; let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; try { out[k] = await fn(items[k]); } catch (e) { out[k] = null; } } })); return out; }
const strip = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9, -]/g, '').trim();
function pkey(n) { let s = strip(n); if (!s) return ''; if (s.includes(',')) { const [l, f] = s.split(',').map(x => x.trim()); s = `${f} ${l}`; } const w = s.split(/[\s-]+/).filter(Boolean); return w.length < 2 ? (w[0] || '') : `${w[w.length - 1]} ${w[0][0]}`; }

// ---------- poissaolot (ESPN) ----------
async function espnInjuries(sport) {
  return memo('inj-' + sport, 30 * 60e3, async () => {
    const d = await get(`https://site.api.espn.com/apis/site/v2/sports/${sport}/injuries`);
    const out = {};
    for (const t of d.injuries || []) out[t.displayName] = (t.injuries || []).map(x => ({ name: (x.athlete || {}).displayName || '', pos: ((x.athlete || {}).position || {}).abbreviation || '', status: x.status || (x.type || {}).description || '', detail: x.shortComment || (x.details || {}).type || '' })).filter(x => x.name);
    return out;
  });
}

// ---------- peliohjelma (ESPN): pelatut päivät (väsymys) ja NHL:n aloittavat maalivahdit ----------
const etDate = t => new Date(t - 5 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
async function espnSchedule(sport) {
  return memo('sch-' + sport, 20 * 60e3, async () => {
    const now = Date.now(), days = [-3, -2, -1, 0, 1, 2].map(d => etDate(now + d * 864e5));
    const played = {}, goalies = {};
    await pool(days, 3, async day => {
      const d = await get(`https://site.api.espn.com/apis/site/v2/sports/${sport}/scoreboard?dates=${day}&limit=100`);
      for (const e of d.events || []) {
        const c = (e.competitions || [])[0] || {};
        for (const t of c.competitors || []) {
          const nm = (t.team || {}).displayName; if (!nm) continue;
          (played[nm] = played[nm] || []).push(day);
          const g = (t.probables || []).find(x => /goalie/i.test(x.name || ''));
          if (g && g.athlete) (goalies[nm] = goalies[nm] || {})[day] = { name: g.athlete.displayName, confirmed: /confirm/i.test((g.status || {}).type || '') };
        }
      }
    });
    return { played, goalies };
  });
}

// ---------- NHL ----------
async function nhl() {
  return memo('nhl', 3 * 3600e3, async () => {
    const st = await get('https://api-web.nhle.com/v1/standings/now');
    const teams = {}; let gf = 0, gp = 0;
    for (const t of st.standings || []) {
      const name = (t.teamName || {}).default, ab = (t.teamAbbrev || {}).default;
      teams[name] = { ab, gp: t.gamesPlayed, gf: t.goalFor, ga: t.goalAgainst, hgp: t.homeGamesPlayed, hgf: t.homeGoalsFor, hga: t.homeGoalsAgainst, rgp: t.roadGamesPlayed, rgf: t.roadGoalsFor, rga: t.roadGoalsAgainst, l10gf: t.l10GoalsFor, l10ga: t.l10GoalsAgainst, l10: `${t.l10Wins ?? ''}-${t.l10Losses ?? ''}-${t.l10OtLosses ?? ''}`, streak: t.streakCode ? `${t.streakCode}${t.streakCount}` : '' };
      gf += t.goalFor; gp += t.gamesPlayed;
    }
    const players = {}, gk = {};
    await pool(Object.entries(teams), 6, async ([name, t]) => {
      const c = await get(`https://api-web.nhle.com/v1/club-stats/${t.ab}/now`);
      for (const p of c.skaters || []) {
        const nm = `${(p.firstName || {}).default} ${(p.lastName || {}).default}`;
        players[pkey(nm)] = { name: nm, team: name, pos: p.positionCode, gp: p.gamesPlayed, g: p.goals, a: p.assists, pts: p.points, s: p.shots, toi: Math.round(p.avgTimeOnIcePerGame || 0) };
      }
      for (const p of c.goalies || []) {
        const nm = `${(p.firstName || {}).default} ${(p.lastName || {}).default}`;
        gk[pkey(nm)] = { name: nm, team: name, gs: p.gamesStarted || 0, sa: p.shotsAgainst || 0, ga: p.goalsAgainst || 0 };
      }
    });
    return { league: 'nhl', avg: gp ? gf / gp : 3, home: 1.04, teams, players, gk };
  });
}

// ---------- Liiga ----------
async function liiga() {
  return memo('liiga', 3 * 3600e3, async () => {
    const now = new Date(), season = now.getUTCMonth() >= 6 ? now.getUTCFullYear() + 1 : now.getUTCFullYear();
    const [games, pls] = await Promise.all([
      get(`https://liiga.fi/api/v2/games?tournament=runkosarja&season=${season}`, 30000),
      get(`https://liiga.fi/api/v2/players/stats/summed/${season}/${season}/runkosarja/true?dataType=basicStats`, 30000).catch(() => []),
    ]);
    const teams = {}; let gf = 0, gp = 0;
    const T = n => teams[n] || (teams[n] = { gp: 0, gf: 0, ga: 0, hgp: 0, hgf: 0, hga: 0, rgp: 0, rgf: 0, rga: 0 });
    const fin = (games || []).filter(g => g.ended).sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
    for (const g of fin) {
      const h = g.homeTeam || {}, a = g.awayTeam || {};
      // varsinaisen peliajan maalit (jatkoaika ja voittolaukaukset pois) mallia varten
      const per = (g.periods || []).filter(x => x.category === 'NORMAL');
      const hg = per.length ? per.reduce((s, x) => s + (x.homeTeamGoals || 0), 0) : h.goals, ag = per.length ? per.reduce((s, x) => s + (x.awayTeamGoals || 0), 0) : a.goals;
      const H = T(h.teamName), A = T(a.teamName);
      H.gp++; H.gf += hg; H.ga += ag; H.hgp++; H.hgf += hg; H.hga += ag;
      A.gp++; A.gf += ag; A.ga += hg; A.rgp++; A.rgf += ag; A.rga += hg;
      gf += hg + ag; gp += 2;
      const fh = (h.goals ?? hg) > (a.goals ?? ag) ? 'W' : 'L';
      H.form = ((H.form || '') + fh).slice(-5); A.form = ((A.form || '') + (fh === 'W' ? 'L' : 'W')).slice(-5);
    }
    const players = {};
    for (const p of pls || []) {
      if (p.goalkeeper || !p.current) continue;
      const nm = `${p.firstName} ${p.lastName}`;
      players[pkey(nm)] = { name: nm, team: p.teamName, pos: p.role, gp: p.playedGames || p.games || 0, g: p.goals || 0, a: p.assists || 0, pts: p.points || 0, s: p.shotsIntoGoal || 0, toi: p.playedGames ? Math.round((p.timeOnIce || 0) / p.playedGames) : 0, injured: !!p.injured, suspended: !!p.suspended };
    }
    const injuries = {};
    Object.values(players).forEach(p => { if (p.injured || p.suspended) (injuries[p.team] = injuries[p.team] || []).push({ name: p.name, pos: p.pos, status: p.injured ? 'Loukkaantunut' : 'Pelikielto', pts: p.pts }); });
    const played = {}, now2 = Date.now();
    for (const g of games || []) {
      const t = Date.parse(g.start); if (!(t > now2 - 4 * 864e5 && t < now2 + 3 * 864e5)) continue;
      const day = new Date(t + 2 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
      for (const tm of [g.homeTeam, g.awayTeam]) if (tm && tm.teamName) (played[tm.teamName] = played[tm.teamName] || []).push(day);
    }
    return { league: 'liiga', avg: gp ? gf / gp : 2.8, home: 1.06, teams, players, injuries, played };
  });
}

// ---------- jalkapallo (football-data.co.uk) ----------
const DIVS = { E0: 'Premier League', E1: 'Championship', E2: 'League One', E3: 'League Two', EC: 'National League', SP1: 'La Liga', SP2: 'Segunda', D1: 'Bundesliga', D2: '2. Bundesliga', I1: 'Serie A', I2: 'Serie B', F1: 'Ligue 1', F2: 'Ligue 2', N1: 'Eredivisie', P1: 'Primeira Liga', B1: 'Pro League', SC0: 'Premiership', T1: 'Süper Lig', G1: 'Super League' };
function parseCsv(t) {
  const L = t.split(/\r?\n/).filter(Boolean); if (!L.length) return [];
  const H = L[0].split(',');
  return L.slice(1).map(l => { const v = l.split(','), o = {}; H.forEach((h, i) => { o[h] = v[i]; }); return o; });
}
const pd = s => { const [d, m, y] = String(s || '').split('/'); return Date.UTC(+(y.length === 2 ? '20' + y : y), +m - 1, +d); };
// joukkueiden hyökkäys- ja puolustusvoima painotettuna (tuoreet ottelut painavat enemmän, xG tasoittaa sattumaa)
function ratings(ms, at) {
  const T = {}; let hs = 0, as = 0, w = 0;
  for (const m of ms) {
    if (m.t >= at) continue;
    const k = Math.exp(-(at - m.t) / (120 * 864e5)) * (m.prev ? 0.6 : 1);
    const hg = m.hx != null ? (m.hg + m.hx) / 2 : m.hg, ag = m.ax != null ? (m.ag + m.ax) / 2 : m.ag;
    const H = T[m.h] || (T[m.h] = { f: 0, a: 0, w: 0 }), A = T[m.a] || (T[m.a] = { f: 0, a: 0, w: 0 });
    H.f += k * hg; H.a += k * ag; H.w += k; A.f += k * ag; A.a += k * hg; A.w += k; hs += k * hg; as += k * ag; w += k;
  }
  if (!w) return null;
  const avg = (hs + as) / (2 * w), out = {};
  for (const [n, t] of Object.entries(T)) {
    // kutistus kohti keskiarvoa pienillä otosmäärillä
    const s = 4; out[n] = { att: ((t.f / t.w) * t.w + avg * s) / (t.w + s) / avg, def: ((t.a / t.w) * t.w + avg * s) / (t.w + s) / avg, n: t.w };
  }
  return { teams: out, hAvg: hs / w, aAvg: as / w };
}
const ELO_HFA = 60;
const pois = (l, k) => { let p = Math.exp(-l); for (let i = 1; i <= k; i++) p *= l / i; return p; };
function probs(lh, la) {
  let H = 0, D = 0, A = 0, o25 = 0, btts = 0;
  for (let i = 0; i <= 10; i++) for (let j = 0; j <= 10; j++) { const p = pois(lh, i) * pois(la, j); if (i > j) H += p; else if (i === j) D += p; else A += p; if (i + j > 2.5) o25 += p; if (i && j) btts += p; }
  // Dixon–Coles -tyyppinen korjaus: tasapelejä hieman enemmän kuin puhdas Poisson antaa
  const d2 = D * 1.06, k = (1 - d2) / (H + A); return { H: H * k, D: d2, A: A * k, o25, btts };
}
async function football() {
  return memo('football', 6 * 3600e3, async () => {
    const now = new Date(), y = now.getUTCMonth() >= 6 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
    const cur = `${String(y).slice(2)}${String(y + 1).slice(2)}`, prev = `${String(y - 1).slice(2)}${String(y).slice(2)}`;
    const leagues = {}; const bt = { n: 0, llModel: 0, llMarket: 0, llBlend: 0, llPois: 0, llElo: 0, bets: 0, profit: 0 };
    await pool(Object.keys(DIVS), 5, async div => {
      const [c, p] = await Promise.all([get(`https://www.football-data.co.uk/mmz4281/${cur}/${div}.csv`, 20000, true).catch(() => ''), get(`https://www.football-data.co.uk/mmz4281/${prev}/${div}.csv`, 20000, true).catch(() => '')]);
      const rows = [...parseCsv(p).map(r => ({ ...r, prev: true })), ...parseCsv(c)].filter(r => r.HomeTeam && r.FTHG !== undefined && r.FTHG !== '');
      const ms = rows.map(r => ({ t: pd(r.Date), h: r.HomeTeam, a: r.AwayTeam, hg: +r.FTHG, ag: +r.FTAG, hx: r.HxG ? +r.HxG : null, ax: r.AxG ? +r.AxG : null, prev: !!r.prev,
        oc: [+r.BFECH || +r.PSCH || +r.AvgCH, +r.BFECD || +r.PSCD || +r.AvgCD, +r.BFECA || +r.PSCA || +r.AvgCA] })).filter(m => isFinite(m.t));
      ms.sort((a, b) => a.t - b.t);
      const R = ratings(ms, Date.now() + 864e5); if (!R) return;
      // oma Elo-luku: kaikki ottelut aikajärjestyksessä, ottelua edeltävä luku talteen testiä varten
      const elo = {};
      for (const m of ms) {
        const rh = elo[m.h] ?? 1500, ra = elo[m.a] ?? 1500; m.eh = rh; m.ea = ra;
        const E = 1 / (1 + 10 ** (-(rh + ELO_HFA - ra) / 400)), S = m.hg > m.ag ? 1 : m.hg === m.ag ? 0.5 : 0;
        const k = 20 * Math.max(1, Math.log2(Math.abs(m.hg - m.ag) + 1));
        elo[m.h] = rh + k * (S - E); elo[m.a] = ra - k * (S - E);
      }
      // takautuva testi: tämän kauden ottelut, ennuste vain aiemmista otteluista
      const cs = ms.filter(m => !m.prev);
      cs.forEach((m, i) => {
        if (i < 30 || !(m.oc[0] > 1 && m.oc[1] > 1 && m.oc[2] > 1)) return;
        const r = ratings(ms, m.t); if (!r || !r.teams[m.h] || !r.teams[m.a]) return;
        const lh = r.hAvg * r.teams[m.h].att * r.teams[m.a].def, la = r.aAvg * r.teams[m.a].att * r.teams[m.h].def, P = probs(lh, la);
        const inv = m.oc.map(o => 1 / o), s = inv[0] + inv[1] + inv[2], mk = inv.map(x => x / s);
        const res = m.hg > m.ag ? 0 : m.hg === m.ag ? 1 : 2, pp = [P.H, P.D, P.A];
        const E = 1 / (1 + 10 ** (-(m.eh + ELO_HFA - m.ea) / 400)), pe = [(1 - P.D) * E, P.D, (1 - P.D) * (1 - E)];
        const pm = pp.map((x, k) => (x + pe[k]) / 2);
        bt.llPois -= Math.log(Math.max(1e-6, pp[res])); bt.llElo -= Math.log(Math.max(1e-6, pe[res]));
        const blend = pm.map((x, k) => 0.35 * x + 0.65 * mk[k]);
        bt.n++; bt.llModel -= Math.log(Math.max(1e-6, pm[res])); bt.llMarket -= Math.log(mk[res]); bt.llBlend -= Math.log(blend[res]);
        // simuloitu veto loppukertoimella, kun yhdistelmä näkee yli 4 % edun
        [0, 1, 2].forEach(k => { const e = blend[k] * m.oc[k] - 1; if (e > 0.04) { bt.bets++; bt.profit += res === k ? m.oc[k] - 1 : -1; } });
      });
      Object.keys(R.teams).forEach(n => { R.teams[n].elo = Math.round(elo[n] ?? 1500); });
      for (const m of cs) {   // tämän kauden muoto ja koti/vieras
        const H = R.teams[m.h], A = R.teams[m.a]; if (!H || !A) continue;
        const r = m.hg > m.ag ? ['W', 'L'] : m.hg < m.ag ? ['L', 'W'] : ['D', 'D'];
        H.form = ((H.form || '') + r[0]).slice(-5); A.form = ((A.form || '') + r[1]).slice(-5);
        H.hgp = (H.hgp || 0) + 1; H.hgf = (H.hgf || 0) + m.hg; H.hga = (H.hga || 0) + m.ag; if (m.hx != null) { H.hxg = (H.hxg || 0) + m.hx; H.hxn = (H.hxn || 0) + 1; }
        A.agp = (A.agp || 0) + 1; A.agf = (A.agf || 0) + m.ag; A.aga = (A.aga || 0) + m.hg; if (m.ax != null) { A.axg = (A.axg || 0) + m.ax; A.axn = (A.axn || 0) + 1; }
      }
      leagues[div] = { name: DIVS[div], hAvg: R.hAvg, aAvg: R.aAvg, teams: R.teams, games: cs.length };
    });
    return { league: 'football', leagues, backtest: { matches: bt.n, logLossModel: bt.n ? bt.llModel / bt.n : null, logLossMarket: bt.n ? bt.llMarket / bt.n : null, logLossBlend: bt.n ? bt.llBlend / bt.n : null, logLossPoisson: bt.n ? bt.llPois / bt.n : null, logLossElo: bt.n ? bt.llElo / bt.n : null, bets: bt.bets, roi: bt.bets ? bt.profit / bt.bets : null } };
  });
}

// ---------- tennis: ATP/WTA-rankingpisteet (ESPN) ----------
async function tennis() {
  return memo('tennis', 12 * 3600e3, async () => {
    const players = {};
    for (const tour of ['atp', 'wta']) {
      const d = await get(`https://site.api.espn.com/apis/site/v2/sports/tennis/${tour}/rankings`).catch(() => ({}));
      for (const r of ((d.rankings || [])[0] || {}).ranks || []) {
        const a = r.athlete || {}; if (!a.displayName) continue;
        players[pkey(a.displayName)] = { name: a.displayName, rank: r.current, pts: r.points, tour };
      }
    }
    return { league: 'tennis', players };
  });
}

const contextHandler = require('../lib/context.js');
module.exports = async (req, res) => {
  if ((req.query || {}).ctx) return contextHandler(req, res);
  const lg = String((req.query || {}).league || 'nhl');
  try {
    let d;
    if (lg === 'nhl') { d = { ...(await nhl()) }; d.injuries = await espnInjuries('hockey/nhl').catch(() => ({})); Object.assign(d, await espnSchedule('hockey/nhl').catch(() => ({}))); }
    else if (lg === 'liiga') d = await liiga();
    else if (lg === 'tennis') d = await tennis();
    else if (lg === 'football') d = await football();
    else if (lg === 'nba') d = { league: 'nba', injuries: await espnInjuries('basketball/nba').catch(() => ({})), ...(await espnSchedule('basketball/nba').catch(() => ({}))) };
    else return res.status(400).json({ error: 'tuntematon' });
    res.setHeader('Cache-Control', `s-maxage=${lg === 'nhl' || lg === 'nba' ? 900 : 3600}, stale-while-revalidate=21600`);
    res.status(200).json({ updated: Date.now(), ...d });
  } catch (e) { res.status(200).json({ error: e.message }); }
};
module.exports.probs = probs;
module.exports.pkey = pkey;
