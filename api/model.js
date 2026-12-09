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
// Malli on yhteinen historiallisen testin kanssa (lib/fmodel.js); parametrit tulevat testin tuloksesta (stats/backtest.json).
const FM = require('../lib/fmodel.js');
let REPORT = null; try { REPORT = require('../stats/backtest.json'); } catch (e) {}
const PARAMS = { ...FM.DEFAULTS, ...((REPORT && REPORT.football && REPORT.football.params) || {}) };
const ELO_HFA = PARAMS.eloHfa;
const probs = (lh, la) => FM.probs(lh, la, PARAMS.drawK);
async function football() {
  return memo('football', 6 * 3600e3, async () => {
    const now = new Date(), y = now.getUTCMonth() >= 6 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
    const cur = `${String(y).slice(2)}${String(y + 1).slice(2)}`, prev = `${String(y - 1).slice(2)}${String(y).slice(2)}`;
    const leagues = {};
    await pool(Object.keys(DIVS), 5, async div => {
      const [c, p] = await Promise.all([get(`https://www.football-data.co.uk/mmz4281/${cur}/${div}.csv`, 20000, true).catch(() => ''), get(`https://www.football-data.co.uk/mmz4281/${prev}/${div}.csv`, 20000, true).catch(() => '')]);
      const ms = FM.toMatches(c, p);
      const at = Date.now() + 864e5, R = FM.ratings(ms, at, PARAMS); if (!R) return;
      const elo = FM.eloRun(ms, PARAMS);
      Object.keys(R.teams).forEach(n => { R.teams[n].elo = Math.round(elo[n] ?? 1500); });
      const cs = ms.filter(m => !m.prev);
      for (const m of cs) {   // tämän kauden muoto, koti/vieras, laukaukset ja lepo (vain sarjaottelut)
        const H = R.teams[m.h], A = R.teams[m.a]; if (!H || !A) continue;
        const r = m.hg > m.ag ? ['W', 'L'] : m.hg < m.ag ? ['L', 'W'] : ['D', 'D'];
        H.form = ((H.form || '') + r[0]).slice(-5); A.form = ((A.form || '') + r[1]).slice(-5);
        H.hgp = (H.hgp || 0) + 1; H.hgf = (H.hgf || 0) + m.hg; H.hga = (H.hga || 0) + m.ag; if (m.hx != null) { H.hxg = (H.hxg || 0) + m.hx; H.hxn = (H.hxn || 0) + 1; }
        A.agp = (A.agp || 0) + 1; A.agf = (A.agf || 0) + m.ag; A.aga = (A.aga || 0) + m.hg; if (m.ax != null) { A.axg = (A.axg || 0) + m.ax; A.axn = (A.axn || 0) + 1; }
        if (m.hst != null) { H.sotf = (H.sotf || 0) + m.hst; H.sota = (H.sota || 0) + m.ast; H.sotn = (H.sotn || 0) + 1; A.sotf = (A.sotf || 0) + m.ast; A.sota = (A.sota || 0) + m.hst; A.sotn = (A.sotn || 0) + 1; }
        H.last = m.t; A.last = m.t;
      }
      Object.keys(R.teams).forEach(n => { R.teams[n].n14 = cs.filter(m => (m.h === n || m.a === n) && Date.now() - m.t <= 14 * 864e5).length; });
      leagues[div] = { name: DIVS[div], hAvg: R.hAvg, aAvg: R.aAvg, conv: R.conv, teams: R.teams, games: cs.length, lastMatch: cs.length ? cs[cs.length - 1].t : null };
    });
    const F = REPORT && REPORT.football, M = F && F.h2h && F.h2h.metrics;
    return { league: 'football', params: PARAMS, leagues,
      // vanha kenttä yhteensopivuuden vuoksi: historiallisen testin yhteenveto (stats/backtest.json)
      backtest: M ? { matches: M.market.n, logLossModel: M.model.logloss, logLossMarket: M.market.logloss, logLossBlend: M.blend.logloss, generated: REPORT.generated } : null };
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
