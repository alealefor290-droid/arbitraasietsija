// Jalkapallon tilastollinen ennustemalli – yhteinen palvelimelle (api/model.js) ja historialliselle testille (scripts/backtest.js).
// Kaikki laskenta käyttää vain ottelua EDELTÄVIÄ tietoja: ratings(ms, at) ohittaa ottelut, joiden päivä on >= at.
// Data: football-data.co.uk (tulokset, laukaukset, vedot maalia kohti, avaus- ja loppukertoimet).
// xG-saraketta ei näissä tiedostoissa ole: maalipaikkoja kuvataan vedoilla maalia kohti (SOT), muunnettuna maaleiksi sarjan omalla konversiolla.

const DEFAULTS = { halfLife: 120, shrink: 4, wSot: 0.3, drawK: 1.06, eloHfa: 60, eloK: 20, wElo: 0.5, prevW: 0.6 };

function parseCsv(t) {
  const L = String(t || '').replace(/^﻿/, '').split(/\r?\n/).filter(Boolean); if (!L.length) return [];
  const H = L[0].split(',');
  return L.slice(1).map(l => { const v = l.split(','), o = {}; H.forEach((h, i) => { o[h] = v[i]; }); return o; });
}
const pd = s => { const [d, m, y] = String(s || '').split('/'); if (!y) return NaN; return Date.UTC(+(y.length === 2 ? '20' + y : y), +m - 1, +d); };
const num = x => { const v = +x; return isFinite(v) && v > 1 ? v : null; };
const tri = (r, a, b, c) => { const o = [num(r[a]), num(r[b]), num(r[c])]; return o.every(Boolean) ? o : null; };
const duo = (r, a, b) => { const o = [num(r[a]), num(r[b])]; return o.every(Boolean) ? o : null; };

// CSV-rivi -> ottelu. Avauskertoimet (o*) ovat tiedossa ennen ottelua, loppukertoimia (c*) käytetään VAIN CLV-mittaukseen.
function toMatch(r, prev) {
  const t = pd(r.Date); if (!isFinite(t) || !r.HomeTeam || r.FTHG === undefined || r.FTHG === '') return null;
  return {
    t, h: r.HomeTeam, a: r.AwayTeam, hg: +r.FTHG, ag: +r.FTAG, prev: !!prev,
    hs: r.HS !== '' && r.HS != null ? +r.HS : null, as: r.AS !== '' && r.AS != null ? +r.AS : null,
    hst: r.HST !== '' && r.HST != null ? +r.HST : null, ast: r.AST !== '' && r.AST != null ? +r.AST : null,
    hx: r.HxG ? +r.HxG : null, ax: r.AxG ? +r.AxG : null,
    // avaus: Pinnacle > Betfair-pörssi > keskiarvo; paras saatavilla oleva = Max
    oSharp: tri(r, 'PSH', 'PSD', 'PSA') || tri(r, 'BFEH', 'BFED', 'BFEA'), oAvg: tri(r, 'AvgH', 'AvgD', 'AvgA'), oMax: tri(r, 'MaxH', 'MaxD', 'MaxA'),
    cSharp: tri(r, 'PSCH', 'PSCD', 'PSCA') || tri(r, 'BFECH', 'BFECD', 'BFECA'), cAvg: tri(r, 'AvgCH', 'AvgCD', 'AvgCA'),
    tSharp: duo(r, 'P>2.5', 'P<2.5') || duo(r, 'BFE>2.5', 'BFE<2.5'), tAvg: duo(r, 'Avg>2.5', 'Avg<2.5'), tMax: duo(r, 'Max>2.5', 'Max<2.5'),
    tcSharp: duo(r, 'PC>2.5', 'PC<2.5') || duo(r, 'BFEC>2.5', 'BFEC<2.5'), tcAvg: duo(r, 'AvgC>2.5', 'AvgC<2.5'),
  };
}
function toMatches(curCsv, prevCsv) {
  const ms = [...parseCsv(prevCsv).map(r => toMatch(r, true)), ...parseCsv(curCsv).map(r => toMatch(r, false))].filter(Boolean);
  return ms.sort((a, b) => a.t - b.t);
}

// Marginaalin poisto: power-menetelmä (p_i = (1/o_i)^k, sum = 1) korjaa suosikki–altavastaaja-vinoumaa paremmin kuin suhteellinen jako.
function devig(odds, method) {
  const inv = odds.map(o => 1 / o), s = inv.reduce((a, b) => a + b, 0);
  if (method === 'mult' || !(s > 1)) return inv.map(x => x / s);
  let lo = 1, hi = 3;
  for (let i = 0; i < 40; i++) { const k = (lo + hi) / 2, t = inv.reduce((a, x) => a + x ** k, 0); if (t > 1) lo = k; else hi = k; }
  const k = (lo + hi) / 2, p = inv.map(x => x ** k), t = p.reduce((a, b) => a + b, 0);
  return p.map(x => x / t);
}

// Hyökkäys- ja puolustusvoima: aikapainotettu (puoliintumisaika), kutistettu kohti sarjan keskiarvoa, maalit + maalipaikat (SOT).
function ratings(ms, at, P = DEFAULTS, lookback = 500 * 864e5) {
  let sotG = 0, sotN = 0;
  for (const m of ms) { if (m.t >= at || m.t < at - lookback) continue; if (m.hst != null && m.ast != null) { sotG += m.hg + m.ag; sotN += m.hst + m.ast; } }
  const conv = sotN > 50 ? sotG / sotN : null;   // sarjan maalia per veto maalia kohti
  const T = {}; let hs = 0, as = 0, w = 0;
  const lam = Math.LN2 / (P.halfLife * 864e5);
  for (const m of ms) {
    if (m.t >= at || m.t < at - lookback) continue;
    const k = Math.exp(-lam * (at - m.t)) * (m.prev ? P.prevW : 1);
    let hg = m.hg, ag = m.ag;
    if (m.hx != null && m.ax != null) { hg = (hg + m.hx) / 2; ag = (ag + m.ax) / 2; }
    else if (P.wSot && conv && m.hst != null && m.ast != null) { hg = (1 - P.wSot) * hg + P.wSot * m.hst * conv; ag = (1 - P.wSot) * ag + P.wSot * m.ast * conv; }
    const H = T[m.h] || (T[m.h] = { f: 0, a: 0, w: 0, n: 0 }), A = T[m.a] || (T[m.a] = { f: 0, a: 0, w: 0, n: 0 });
    H.f += k * hg; H.a += k * ag; H.w += k; H.n++; A.f += k * ag; A.a += k * hg; A.w += k; A.n++;
    hs += k * hg; as += k * ag; w += k;
  }
  if (!w) return null;
  const avg = (hs + as) / (2 * w), out = {}, s = P.shrink;
  for (const [n, t] of Object.entries(T)) out[n] = { att: (t.f + avg * s) / (t.w + s) / avg, def: (t.a + avg * s) / (t.w + s) / avg, w: t.w, n: t.n };
  return { teams: out, hAvg: hs / w, aAvg: as / w, conv };
}

const pois = (l, k) => { let p = Math.exp(-l); for (let i = 1; i <= k; i++) p *= l / i; return p; };
// 1X2 + yli/alle 2,5 Poisson-jakaumasta, tasapelikorjaus drawK (Dixon–Coles-tyyppinen)
function probs(lh, la, drawK = DEFAULTS.drawK) {
  let H = 0, D = 0, A = 0, o25 = 0, btts = 0;
  for (let i = 0; i <= 10; i++) for (let j = 0; j <= 10; j++) { const p = pois(lh, i) * pois(la, j); if (i > j) H += p; else if (i === j) D += p; else A += p; if (i + j > 2.5) o25 += p; if (i && j) btts += p; }
  const d2 = D * drawK, k = (1 - d2) / (H + A); return { H: H * k, D: d2, A: A * k, o25, btts };
}

// Elo aikajärjestyksessä; m.eh/m.ea = ottelua EDELTÄVÄT luvut
function eloRun(ms, P = DEFAULTS) {
  const elo = {};
  for (const m of ms) {
    const rh = elo[m.h] ?? 1500, ra = elo[m.a] ?? 1500; m.eh = rh; m.ea = ra;
    const E = 1 / (1 + 10 ** (-(rh + P.eloHfa - ra) / 400)), S = m.hg > m.ag ? 1 : m.hg === m.ag ? 0.5 : 0;
    const k = P.eloK * Math.max(1, Math.log2(Math.abs(m.hg - m.ag) + 1));
    elo[m.h] = rh + k * (S - E); elo[m.a] = ra - k * (S - E);
  }
  return elo;
}

// Mallin ennuste (Poisson + Elo). Palauttaa null, jos joukkueista on liian vähän otteluita.
function modelProbs(R, h, a, eh, ea, P = DEFAULTS, minGames = 6) {
  const H = R && R.teams[h], A = R && R.teams[a]; if (!H || !A || H.n < minGames || A.n < minGames) return null;
  const lh = R.hAvg * H.att * A.def, la = R.aAvg * A.att * H.def, g = probs(lh, la, P.drawK);
  let pH = g.H, pD = g.D, pA = g.A;
  if (P.wElo && eh != null && ea != null) {
    const E = 1 / (1 + 10 ** (-(eh + P.eloHfa - ea) / 400));
    pH = (1 - P.wElo) * g.H + P.wElo * (1 - g.D) * E; pA = (1 - P.wElo) * g.A + P.wElo * (1 - g.D) * (1 - E);
  }
  return { H: pH, D: pD, A: pA, o25: g.o25, btts: g.btts, lh, la, games: Math.min(H.n, A.n) };
}

// Yhdistelmä: logaritminen pooling  p ∝ pModel^w · pMarket^(1-w), sitten kalibrointi p ∝ p^T.
// w ja T sovitetaan aiempien kausien ennusteisiin log lossin perusteella (ei tuoton).
function pool(pm, pk, w, T = 1) {
  const z = pk.map((x, i) => (pm && pm[i] > 0 ? w * Math.log(pm[i]) : 0) + (pm ? 1 - w : 1) * Math.log(Math.max(1e-9, x)));
  const e = z.map(v => Math.exp(T * v)), s = e.reduce((a, b) => a + b, 0);
  return e.map(v => v / s);
}

// Lepo ja otteluruuhka sarjaotteluista (cup- ja maaotteluita ei ole datassa)
function restInfo(ms, team, at) {
  let last = null, n14 = 0;
  for (const m of ms) { if (m.t >= at) break; if (m.h === team || m.a === team) { last = m.t; if (at - m.t <= 14 * 864e5) n14++; } }
  return { days: last != null ? Math.round((at - last) / 864e5) : null, n14 };
}

module.exports = { DEFAULTS, parseCsv, pd, toMatch, toMatches, devig, ratings, probs, eloRun, modelProbs, pool, restInfo };
