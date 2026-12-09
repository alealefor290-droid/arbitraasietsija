#!/usr/bin/env node
/* Luotettavuuden validointi analyysimoottorille (ei muuta moottoria, luokkarajoja eikä alkuperäistä testiä).

   node scripts/validate.js --dir .bt-data [--out stats/validation.json] [--skip-leak]

   Ajaa saman walk-forward-putken kuin scripts/backtest.js (koodi kopioitu sellaisenaan, ks. "PUTKI") ja tarkistaa ensin,
   että se tuottaa täsmälleen samat A-luokan vedot kuin alkuperäinen testi. Sen jälkeen:
   1. Realistiset kertoimet: sama luokitus, mutta pelattava kerroin on YHDEN vedonvälittäjän avauskerroin (ei Max).
   2. Ajallinen validointi: rakenteelliset tarkistukset + vuototesti (tulevaisuuden data sekoitetaan -> menneisyyden
      ennusteiden ja vetojen on pysyttävä bitilleen samoina) + kiinteät parametrit (ei uudelleensovitusta).
   3. A-luokan 1X2-vetojen erittely (sarja, kausi, todennäköisyysluokka, lopputulos, herkkyys).
   4. Kalibrointi, Brier, log loss, epävarmuusvälien kattavuus.
   5. CLV:n jakauma ja yhteys toteutuneeseen tuottoon.
   Mitään parametria tai rajaa EI valita testijakson perusteella. */
const fs = require('fs'), path = require('path');
const F = require('../lib/fmodel.js'), ENGINE = require('../lib/engine.js');

const args = process.argv.slice(2), arg = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const DIR = arg('--dir', path.join(__dirname, '..', '.bt-data')), OUT = arg('--out', path.join(__dirname, '..', 'stats', 'validation.json'));
const LEAGUES = { E0: 'Premier League', E1: 'Championship', SP1: 'La Liga', I1: 'Serie A', D1: 'Bundesliga', F1: 'Ligue 1', N1: 'Eredivisie', P1: 'Primeira Liga' };
const SEASONS = ['2021', '2122', '2223', '2324', '2425', '2526', '2627'];
const ORIGINAL = require('../stats/backtest.json');

// Yksittäiset vedonvälittäjät (football-data.co.uk:n sarakkeet). Pörssille 2 %:n komissio voitosta.
const BOOKS = {
  B365: { h2h: ['B365H', 'B365D', 'B365A'], tot: ['B365>2.5', 'B365<2.5'], title: 'bet365' },
  BW: { h2h: ['BWH', 'BWD', 'BWA'], title: 'bwin' },
  WH: { h2h: ['WHH', 'WHD', 'WHA'], title: 'William Hill' },
  PS: { h2h: ['PSH', 'PSD', 'PSA'], tot: ['P>2.5', 'P<2.5'], title: 'Pinnacle' },
  BFE: { h2h: ['BFEH', 'BFED', 'BFEA'], tot: ['BFE>2.5', 'BFE<2.5'], title: 'Betfair-pörssi (2 % komissio)', comm: 0.02 }
};
const num = x => { const v = +x; return isFinite(v) && v > 1 ? v : null; };
const pick = (r, cols) => { if (!cols) return null; const o = cols.map(c => num(r[c])); return o.every(Boolean) ? o : null; };

// ---------- tilastoapu ----------
function rng(seed) { return () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const meanOf = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
const sdOf = a => { const m = meanOf(a); return a.length > 1 ? Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)) : 0; };
const quant = (a, q) => { const s = a.slice().sort((x, y) => x - y); if (!s.length) return null; const i = (s.length - 1) * q, lo = Math.floor(i); return s[lo] + (s[Math.min(s.length - 1, lo + 1)] - s[lo]) * (i - lo); };
const normCdf = z => { const t = 1 / (1 + 0.2316419 * Math.abs(z)), d = 0.3989423 * Math.exp(-z * z / 2), p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274)))); return z > 0 ? 1 - p : p; };
function wilson(k, n, z = 1.96) { if (!n) return [null, null]; const p = k / n, d = 1 + z * z / n, c = (p + z * z / (2 * n)) / d, h = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d; return [c - h, c + h]; }
function bootRoi(pr, B = 10000, seed = 7) { const r = rng(seed), n = pr.length, out = []; for (let b = 0; b < B; b++) { let s = 0; for (let i = 0; i < n; i++) s += pr[Math.floor(r() * n)]; out.push(s / n); } return { lo: quant(out, 0.025), hi: quant(out, 0.975), pLE0: out.filter(x => x <= 0).length / B }; }
// Vetojen yhteenveto: voitot, tappiot, ROI (normaali- ja bootstrap-väli), yksisuuntainen p (ROI > 0), CLV
function S(bs, boot = true) {
  if (!bs.length) return { bets: 0 };
  const n = bs.length, pr = bs.map(b => b.profit), roi = meanOf(pr), se = sdOf(pr) / Math.sqrt(n), cl = bs.filter(b => b.clv != null).map(b => b.clv);
  const wins = bs.filter(b => b.win).length, o = { bets: n, wins, losses: n - wins, hit: wins / n, avgOdds: meanOf(bs.map(b => b.odds)), profit: pr.reduce((a, b) => a + b, 0), roi, roiLo: roi - 1.96 * se, roiHi: roi + 1.96 * se, pOneSided: 1 - normCdf(roi / (se || 1e-9)),
    expHit: meanOf(bs.map(b => b.p)), clv: cl.length ? meanOf(cl) : null, clvLo: cl.length > 1 ? meanOf(cl) - 1.96 * sdOf(cl) / Math.sqrt(cl.length) : null, clvHi: cl.length > 1 ? meanOf(cl) + 1.96 * sdOf(cl) / Math.sqrt(cl.length) : null, beatClose: cl.length ? cl.filter(x => x > 0).length / cl.length : null };
  if (boot && n >= 20) { const b = bootRoi(pr); o.bootLo = b.lo; o.bootHi = b.hi; o.bootP = b.pLE0; }
  return o;
}
const groupBy = (xs, f) => { const g = {}; for (const x of xs) (g[f(x)] = g[f(x)] || []).push(x); return g; };
const statsBy = (xs, f, boot = true) => Object.fromEntries(Object.entries(groupBy(xs, f)).sort().map(([k, v]) => [k, S(v, boot)]));

// ---------- data ----------
function load() {
  const LG = {};
  for (const d of Object.keys(LEAGUES)) {
    const ms = [];
    for (const s of SEASONS) {
      const f = path.join(DIR, `${d}_${s}.csv`); if (!fs.existsSync(f)) continue;
      for (const r of F.parseCsv(fs.readFileSync(f, 'latin1'))) {
        const m = F.toMatch(r, false); if (!m) continue;
        m.season = s; m.lg = d; m.bk = {}; m.bkT = {};
        for (const [k, B] of Object.entries(BOOKS)) { m.bk[k] = pick(r, B.h2h); m.bkT[k] = pick(r, B.tot); }
        ms.push(m);
      }
    }
    ms.sort((a, b) => a.t - b.t);
    LG[d] = ms;
  }
  return LG;
}

// Vuototesti: kaikki tiedot päivästä `cut` eteenpäin korvataan satunnaisilla (tulokset, laukaukset, kaikki kertoimet).
function scrambleFuture(LG, cut) {
  const r = rng(12345), o3 = () => { const a = 1.3 + r() * 4, b = 2.8 + r() * 2, c = 1.3 + r() * 6; return [a, b, c]; }, o2 = () => [1.5 + r(), 1.5 + r()];
  for (const ms of Object.values(LG)) for (const m of ms) if (m.t >= cut) {
    m.hg = Math.floor(r() * 5); m.ag = Math.floor(r() * 5); m.hst = Math.floor(r() * 10); m.ast = Math.floor(r() * 10);
    for (const k of ['oSharp', 'oAvg', 'oMax', 'cSharp', 'cAvg']) if (m[k]) m[k] = o3();
    for (const k of ['tSharp', 'tAvg', 'tMax', 'tcSharp', 'tcAvg']) if (m[k]) m[k] = o2();
    for (const k of Object.keys(m.bk)) { if (m.bk[k]) m.bk[k] = o3(); if (m.bkT[k]) m.bkT[k] = o2(); }
  }
}

const LL = (p) => -Math.log(Math.max(1e-9, p));
const brier = (P, k) => P.reduce((a, p, i) => a + (p - (i === k ? 1 : 0)) ** 2, 0);
function agg(rows, f) { let n = 0, ll = 0, br = 0; for (const r of rows) { const P = f(r); if (!P) continue; n++; ll += LL(P[r.y]); br += brier(P, r.y); } return n ? { n, logloss: ll / n, brier: br / n } : null; }

/* ================= PUTKI (sama kuin scripts/backtest.js, vaiheet 1–4; GBM jätetty pois, koska se ei vaikuta vetoihin) ================= */
function pipeline(LG, opts = {}) {
  for (const ms of Object.values(LG)) if (ms.length) F.eloRun(ms);
  const allMs = Object.values(LG).flat();
  for (const ms of Object.values(LG)) {
    const hist = {}; let i = 0;
    while (i < ms.length) {
      let j = i; while (j < ms.length && ms[j].t === ms[i].t) j++;
      for (let k = i; k < j; k++) {
        const m = ms[k];
        for (const [tm, key] of [[m.h, 'H'], [m.a, 'A']]) {
          const H = hist[tm] || [], last = H[H.length - 1], l5 = H.slice(-5), l6 = H.slice(-6);
          m['rest' + key] = last ? Math.min(21, Math.round((m.t - last.t) / 864e5)) : 21;
          m['n14' + key] = H.filter(x => m.t - x.t <= 14 * 864e5).length;
          m['form' + key] = l5.length ? l5.reduce((a, x) => a + x.pts, 0) / l5.length : 1.35;
          const sf = l6.reduce((a, x) => a + (x.sf ?? 0), 0), sa = l6.reduce((a, x) => a + (x.sa ?? 0), 0);
          m['sot' + key] = sf + sa > 0 ? sf / (sf + sa) : 0.5;
        }
      }
      for (let k = i; k < j; k++) {
        const m = ms[k], ph = m.hg > m.ag ? 3 : m.hg === m.ag ? 1 : 0, pa = m.hg < m.ag ? 3 : m.hg === m.ag ? 1 : 0;
        (hist[m.h] = hist[m.h] || []).push({ t: m.t, pts: ph, sf: m.hst, sa: m.ast });
        (hist[m.a] = hist[m.a] || []).push({ t: m.t, pts: pa, sf: m.ast, sa: m.hst });
      }
      i = j;
    }
  }
  const GRID = []; for (const halfLife of [60, 120, 240]) for (const wSot of [0, 0.3, 0.5]) GRID.push({ ...F.DEFAULTS, halfLife, wSot, wElo: 0 });
  const WELO = [0, 0.25, 0.5];
  for (const [gi, P] of GRID.entries()) {
    for (const ms of Object.values(LG)) {
      let lo = 0;
      for (let k = 0; k < ms.length; k++) {
        const m = ms[k];
        while (ms[lo].t < m.t - 500 * 864e5) lo++;
        let hi = k; while (hi > lo && ms[hi - 1].t >= m.t) hi--;
        const R = F.ratings(ms.slice(lo, hi), m.t, P);
        const g = R && F.modelProbs(R, m.h, m.a, null, null, P);
        (m.pred = m.pred || [])[gi] = g ? { H: g.H, D: g.D, A: g.A, o25: g.o25 } : null;
      }
    }
    process.stderr.write(`ruudukko ${gi + 1}/${GRID.length}\r`);
  }
  const eloE = m => 1 / (1 + 10 ** (-(m.eh + F.DEFAULTS.eloHfa - m.ea) / 400));
  const modelVec = (m, gi, we) => { const g = m.pred[gi]; if (!g) return null; const E = eloE(m); return [(1 - we) * g.H + we * (1 - g.D) * E, g.D, (1 - we) * g.A + we * (1 - g.D) * (1 - E)]; };
  const mkt = m => { const o = m.oSharp || m.oAvg; return o ? F.devig(o) : null; };
  const mktT = m => { const o = m.tSharp || m.tAvg; return o ? F.devig(o) : null; };
  const closeP = m => { const o = m.cSharp || m.cAvg; return o ? F.devig(o) : null; };
  const closeT = m => { const o = m.tcSharp || m.tcAvg; return o ? F.devig(o) : null; };
  const yOf = m => m.hg > m.ag ? 0 : m.hg === m.ag ? 1 : 2;
  const usable = allMs.filter(m => m.season !== SEASONS[0] && mkt(m));

  function fit(train) {
    let best = null;
    for (const [gi] of GRID.entries()) for (const we of WELO) {
      let ll = 0, n = 0; for (const m of train) { const v = modelVec(m, gi, we); if (!v) continue; ll += LL(v[yOf(m)]); n++; }
      if (n && (!best || ll / n < best.ll)) best = { gi, we, ll: ll / n, n };
    }
    const rows = train.map(m => ({ m, pm: modelVec(m, best.gi, best.we), pk: mkt(m), y: yOf(m) }));
    let bw = null;
    for (let w = 0; w <= 0.6001; w += 0.025) for (let T = 0.85; T <= 1.1501; T += 0.01) {
      let ll = 0; for (const r of rows) ll += LL(F.pool(r.pm, r.pk, w, T)[r.y]);
      if (!bw || ll < bw.ll) bw = { w: +w.toFixed(3), T: +T.toFixed(2), ll };
    }
    const trows = train.filter(m => mktT(m) && m.pred[best.gi]).map(m => ({ pm: [m.pred[best.gi].o25, 1 - m.pred[best.gi].o25], pk: mktT(m), y: m.hg + m.ag > 2.5 ? 0 : 1 }));
    let tw = null;
    for (let w = 0; w <= 0.6001; w += 0.025) for (let T = 0.85; T <= 1.1501; T += 0.01) {
      let ll = 0; for (const r of trows) ll += LL(F.pool(r.pm, r.pk, w, T)[r.y]);
      if (!tw || ll < tw.ll) tw = { w: +w.toFixed(3), T: +T.toFixed(2), ll };
    }
    return { gi: best.gi, wElo: best.we, halfLife: GRID[best.gi].halfLife, wSot: GRID[best.gi].wSot, h2h: { w: bw.w, T: bw.T }, totals: { w: tw.w, T: tw.T } };
  }
  const pFinal = (m, fp) => F.pool(modelVec(m, fp.gi, fp.wElo), mkt(m), fp.h2h.w, fp.h2h.T);
  const pFinalT = (m, fp) => { const g = m.pred[fp.gi]; return F.pool(g ? [g.o25, 1 - g.o25] : null, mktT(m), fp.totals.w, fp.totals.T); };
  const BINS = [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 1.0001];
  function binsOf(pairs) {
    return BINS.slice(0, -1).map((lo, i) => {
      const hi = BINS[i + 1], xs = pairs.filter(x => x.p >= lo && x.p < hi);
      return { lo, hi: Math.min(1, hi), n: xs.length, pred: xs.length ? xs.reduce((a, x) => a + x.p, 0) / xs.length : null, obs: xs.length ? xs.filter(x => x.hit).length / xs.length : null };
    });
  }

  // Vetosimulaatio. variant: 'max' = alkuperäinen (paras avauskerroin), muuten yhden vedonvälittäjän avauskerroin.
  // Moottorin syöte on muuten identtinen (terävä viite, keskiarvo, malli, kattavuus, lepo).
  function simulate(test, fp, binsH, binsT, variant, ivRows) {
    const bets = [];
    for (const m of test) {
      const rest = { H: { days: m.restH, n14: m.n14H }, A: { days: m.restA, n14: m.n14A } };
      const cov = { shots: m.hst != null, xg: false, homeaway: true, form: true, injuries: false, lineups: false, rest: true };
      const run = (kind, names, oS, oA, oM, pm, params, close, y, bkOdds) => {
        const B = variant === 'max' ? null : BOOKS[variant], comm = B && B.comm || 0;
        const play = variant === 'max' ? oM : bkOdds;
        if (!play || !(oS || oA)) return;
        const books = {};
        if (oS) books.sharp = { title: 'Pinnacle/pörssi (avaus)', sharp: true, outs: Object.fromEntries(names.map((n, i) => [n, { raw: oS[i] }])) };
        if (oA) books.avg = { title: 'Keskiarvo', outs: Object.fromEntries(names.map((n, i) => [n, { raw: oA[i] }])) };
        books.max = { title: variant === 'max' ? 'Paras saatavilla' : B.title, outs: Object.fromEntries(names.map((n, i) => [n, { raw: play[i], eff: comm ? 1 + (play[i] - 1) * (1 - comm) : play[i] }])) };
        const res = ENGINE.evaluate({ names, books, exclude: ['sharp', 'avg'], nBooks: 10, model: pm ? { probs: Object.fromEntries(names.map((n, i) => [n, pm[i]])), src: 'Poisson + Elo' } : null,
          params: { ...params, validated: true }, coverage: cov, sideOf: n => n === 'H' ? 'H' : n === 'A' ? 'A' : n === 'D' ? 'D' : null, ctx: { rest }, now: m.t, start: m.t + 15 * 3600e3 });
        if (!res) return;
        if (ivRows && close) res.forEach((r, k) => ivRows.push({ kind, season: m.season, p: r.p, pLow: r.pLow, pHigh: r.pHigh, sd: r.sd, pClose: close[names.indexOf(r.name)], hit: names.indexOf(r.name) === y }));
        const c = res.filter(r => r.ev > 0).sort((a, b) => b.ev - a.ev)[0]; if (!c) return;
        const k = names.indexOf(c.name), win = k === y, odds = c.best.eff;
        bets.push({ kind, cls: c.cls, flags: c.flags.map(f => f.k), sel: c.name, evLow: c.evLow, p: c.p, pLow: c.pLow, pHigh: c.pHigh, sd: c.sd, pMkt: c.pMkt, ev: c.ev, odds, win, profit: win ? odds - 1 : -1,
          clv: close ? odds * close[k] - 1 : null, pClose: close ? close[k] : null, season: m.season, lg: m.lg, t: m.t, id: `${m.lg}|${m.t}|${m.h}|${m.a}`,
          maxOdds: oM ? oM[k] : null, bkOdds: Object.fromEntries(Object.keys(BOOKS).map(b => [b, (kind === 'h2h' ? m.bk[b] : m.bkT[b]) ? (kind === 'h2h' ? m.bk[b] : m.bkT[b])[k] : null])) });
      };
      run('h2h', ['H', 'D', 'A'], m.oSharp, m.oAvg, m.oMax, modelVec(m, fp.gi, fp.wElo), { ...fp.h2h, bins: binsH }, closeP(m), yOf(m), variant === 'max' ? null : m.bk[variant]);
      const g = m.pred[fp.gi];
      run('totals', ['O', 'U'], m.tSharp, m.tAvg, m.tMax, g ? [g.o25, 1 - g.o25] : null, { ...fp.totals, bins: binsT }, closeT(m), m.hg + m.ag > 2.5 ? 0 : 1, variant === 'max' ? null : m.bkT[variant]);
    }
    return bets;
  }

  const testSeasons = SEASONS.slice(3), out = { seasons: [], bets: {}, preds: [], ivRows: [], checks: [] };
  const variants = opts.variants || ['max'];
  variants.forEach(v => { out.bets[v] = []; });
  let fixedFp = null, fixedBins = null;
  for (const S of testSeasons) {
    const train = usable.filter(m => m.season < S), test = usable.filter(m => m.season === S);
    if (!test.length) continue;
    // rakenteellinen tarkistus: opetusjakson viimeinen ottelu ennen testijakson ensimmäistä
    const trMax = Math.max(...train.map(m => m.t)), teMin = Math.min(...test.map(m => m.t));
    out.checks.push({ season: S, trainLast: new Date(trMax).toISOString().slice(0, 10), testFirst: new Date(teMin).toISOString().slice(0, 10), separated: trMax < teMin, trainSeasons: [...new Set(train.map(m => m.season))] });
    const fp = fit(train);
    const trH = [], trT = [];
    for (const m of train) { const p = pFinal(m, fp), y = yOf(m); p.forEach((x, k) => trH.push({ p: x, hit: k === y })); if (mktT(m)) { const q = pFinalT(m, fp), yy = m.hg + m.ag > 2.5 ? 0 : 1; q.forEach((x, k) => trT.push({ p: x, hit: k === yy })); } }
    const binsH = binsOf(trH), binsT = binsOf(trT);
    if (!fixedFp) { fixedFp = fp; fixedBins = [binsH, binsT]; }
    const rows = test.filter(m => m.pred[fp.gi]).map(m => ({ m, y: yOf(m) }));
    const clRows = test.filter(m => closeP(m)).map(m => ({ m, y: yOf(m) }));
    const t2 = test.filter(m => mktT(m) && m.pred[fp.gi]).map(m => ({ m, y: m.hg + m.ag > 2.5 ? 0 : 1 }));
    out.seasons.push({ season: S, train: train.length, test: test.length, fp,
      sharpSrc: { pinnacle: test.filter(m => m.oSharp && num(m.oSharp[0]) && m.bk.PS && m.oSharp[0] === m.bk.PS[0]).length, exchange: test.filter(m => m.oSharp && m.bk.BFE && !(m.bk.PS && m.oSharp[0] === m.bk.PS[0]) && m.oSharp[0] === m.bk.BFE[0]).length, avgOnly: test.filter(m => !m.oSharp).length },
      h2h: { uniform: agg(rows, () => [1 / 3, 1 / 3, 1 / 3]), market: agg(rows, r => mkt(r.m)), model: agg(rows, r => modelVec(r.m, fp.gi, fp.wElo)), blend: agg(rows, r => pFinal(r.m, fp)), closing: agg(clRows, r => closeP(r.m)) },
      totals: { market: agg(t2, r => mktT(r.m)), model: agg(t2, r => { const g = r.m.pred[fp.gi]; return [g.o25, 1 - g.o25]; }), blend: agg(t2, r => pFinalT(r.m, fp)) } });
    for (const m of test) { const p = pFinal(m, fp), y = yOf(m); out.preds.push({ id: `${m.lg}|${m.t}|${m.h}|${m.a}`, season: S, lg: m.lg, kind: 'h2h', p, y }); if (mktT(m)) out.preds.push({ id: `${m.lg}|${m.t}|${m.h}|${m.a}`, season: S, lg: m.lg, kind: 'totals', p: pFinalT(m, fp), y: m.hg + m.ag > 2.5 ? 0 : 1 }); }
    for (const v of variants) out.bets[v].push(...simulate(test, fp, binsH, binsT, v, v === 'max' ? out.ivRows : null));
    if (opts.fixed) (out.bets.fixed = out.bets.fixed || []).push(...simulate(test, fixedFp, fixedBins[0], fixedBins[1], 'max', null));
  }
  return out;
}

// ================= pääohjelma =================
const t0 = Date.now();
const VARIANTS = ['max', ...Object.keys(BOOKS)];
const R = pipeline(load(), { variants: VARIANTS, fixed: true });
const max = R.bets.max, A = max.filter(b => b.kind === 'h2h' && b.cls === 'A');

// 0) vastaavuus alkuperäiseen testiin
const origA = ORIGINAL.football.h2h.classes.A, sA = S(A, false);
const reproduced = sA.bets === origA.bets && Math.abs(sA.roi - origA.roi) < 1e-4 && Math.abs(sA.clv - origA.clv) < 1e-4;
console.error(`\nalkuperäinen A 1X2: ${origA.bets} vetoa ROI ${(origA.roi * 100).toFixed(2)} % · uusinta: ${sA.bets} vetoa ROI ${(sA.roi * 100).toFixed(2)} % → ${reproduced ? 'SAMA' : 'EROAA'}`);
if (!reproduced) { console.error('Putki ei toista alkuperäistä testiä – keskeytetään.'); process.exit(1); }

// 1) realistiset kertoimet
const realistic = { note: 'Sama malli, kalibrointi ja moottori. Vain pelattava kerroin vaihtuu: paras avauskerroin (Max) → yhden vedonvälittäjän avauskerroin.', reclassified: {}, repriced: {} };
for (const v of VARIANTS) {
  const bs = R.bets[v];
  realistic.reclassified[v] = { title: v === 'max' ? 'Paras avauskerroin (alkuperäinen)' : BOOKS[v].title,
    h2h: { A: S(bs.filter(b => b.kind === 'h2h' && b.cls === 'A')), B: S(bs.filter(b => b.kind === 'h2h' && b.cls === 'B')), AB: S(bs.filter(b => b.kind === 'h2h' && b.cls !== 'C')) },
    totals: { A: S(bs.filter(b => b.kind === 'totals' && b.cls === 'A')) },
    perSeasonA: statsBy(bs.filter(b => b.kind === 'h2h' && b.cls === 'A'), b => b.season, false) };
}
// samat 439 kohdetta hinnoiteltuna yhden vedonvälittäjän kertoimella
for (const v of Object.keys(BOOKS)) {
  const comm = BOOKS[v].comm || 0, xs = A.filter(b => b.bkOdds[v]).map(b => { const o = comm ? 1 + (b.bkOdds[v] - 1) * (1 - comm) : b.bkOdds[v]; return { ...b, odds: o, profit: b.win ? o - 1 : -1, clv: b.pClose != null ? o * b.pClose - 1 : null, stillPos: b.p * o - 1 > 0 }; });
  realistic.repriced[v] = { title: BOOKS[v].title, available: xs.length, of: A.length, all: S(xs), sameBetsAtMax: S(A.filter(b => b.bkOdds[v]), false), stillPositiveEv: xs.filter(x => x.stillPos).length,
    avgOddsRatio: meanOf(xs.map(x => x.odds / x.maxOdds)), onlyStillPositive: S(xs.filter(x => x.stillPos)) };
}
// kuinka usein Max on pörssin (komissiottoman) kerroin
const withBfe = A.filter(b => b.bkOdds.BFE);
realistic.maxSource = { betsWithExchange: withBfe.length, maxEqualsExchange: withBfe.filter(b => Math.abs(b.maxOdds - b.bkOdds.BFE) < 1e-9).length,
  maxOverB365: quantiles(A.filter(b => b.bkOdds.B365).map(b => b.maxOdds / b.bkOdds.B365 - 1)) };
function quantiles(a) { return a.length ? { n: a.length, mean: meanOf(a), p10: quant(a, 0.1), p25: quant(a, 0.25), median: quant(a, 0.5), p75: quant(a, 0.75), p90: quant(a, 0.9) } : null; }

// 2) ajallinen validointi
const temporal = { checks: R.checks, perSeason: R.seasons.map(s => ({ season: s.season, train: s.train, test: s.test, params: s.fp, sharpSource: s.sharpSrc, h2h: s.h2h, totals: s.totals,
  A_h2h: S(max.filter(b => b.season === s.season && b.kind === 'h2h' && b.cls === 'A')), B_h2h: S(max.filter(b => b.season === s.season && b.kind === 'h2h' && b.cls === 'B')),
  A_totals: S(max.filter(b => b.season === s.season && b.kind === 'totals' && b.cls === 'A')),
  A_h2h_B365: S(R.bets.B365.filter(b => b.season === s.season && b.kind === 'h2h' && b.cls === 'A')) })),
  fixedParams: { note: 'Parametrit ja kalibrointi sovitettu kerran (2021/22–2022/23), ei uudelleensovitusta testikausien välillä.', h2hA: S(R.bets.fixed.filter(b => b.kind === 'h2h' && b.cls === 'A')), perSeason: statsBy(R.bets.fixed.filter(b => b.kind === 'h2h' && b.cls === 'A'), b => b.season, false) } };
if (!args.includes('--skip-leak')) {
  // vuototesti: sekoitetaan kaikki tiedot 1.7.2025 alkaen (kaudet 2025/26 ja 2026/27). Kausien 2023/24 ja 2024/25 ennusteiden ja vetojen on pysyttävä identtisinä.
  const cut = Date.UTC(2025, 6, 1), LG2 = load(); scrambleFuture(LG2, cut);
  const R2 = pipeline(LG2, { variants: ['max'] });
  const key = b => JSON.stringify([b.id, b.kind, b.sel, b.cls, b.p.toFixed(12), b.odds, b.ev.toFixed(12)]);
  const before = (xs) => xs.filter(b => b.t < cut);
  const a1 = before(max).map(key), a2 = before(R2.bets.max).map(key);
  const p1 = R.preds.filter(p => p.season < '2526').map(p => p.id + p.kind + p.p.map(x => x.toFixed(12)).join()), p2 = R2.preds.filter(p => p.season < '2526').map(p => p.id + p.kind + p.p.map(x => x.toFixed(12)).join());
  const fp1 = JSON.stringify(R.seasons.filter(s => s.season < '2526').map(s => s.fp)), fp2 = JSON.stringify(R2.seasons.filter(s => s.season < '2526').map(s => s.fp));
  temporal.leakTest = { cutoff: '2025-07-01', what: 'tulokset, laukaukset, avaus- ja loppukertoimet korvattu satunnaisilla päivästä alkaen',
    betsBefore: a1.length, betsIdentical: a1.length === a2.length && a1.every((x, i) => x === a2[i]),
    predsBefore: p1.length, predsIdentical: p1.length === p2.length && p1.every((x, i) => x === p2[i]), paramsIdentical: fp1 === fp2,
    betsAfterChanged: JSON.stringify(max.filter(b => b.t >= cut).map(key)) !== JSON.stringify(R2.bets.max.filter(b => b.t >= cut).map(key)) };
  console.error('vuototesti:', JSON.stringify(temporal.leakTest));
}

// 3) A-luokan 1X2-analyysi
const pBin = b => { const lo = Math.floor(b.p * 10) / 10; return `${(lo * 100).toFixed(0)}–${(lo * 100 + 10).toFixed(0)} %`; };
const oddsBin = b => b.odds < 2 ? '1.30–1.99' : b.odds < 3 ? '2.00–2.99' : b.odds < 4 ? '3.00–3.99' : '4.00–6.00';
const loo = (key) => Object.fromEntries([...new Set(A.map(key))].sort().map(k => [k, S(A.filter(b => key(b) !== k), false)]));
const sortedWins = A.filter(b => b.win).sort((x, y) => y.profit - x.profit);
const dropTop = k => { const drop = new Set(sortedWins.slice(0, k)); return S(A.filter(b => !drop.has(b)), false); };
const aAnalysis = {
  total: S(A), bySeason: statsBy(A, b => b.season), byLeague: Object.fromEntries(Object.entries(statsBy(A, b => b.lg)).map(([k, v]) => [LEAGUES[k] || k, v])),
  byProbability: statsBy(A, pBin), byOdds: statsBy(A, oddsBin), bySelection: statsBy(A, b => ({ H: 'koti', D: 'tasapeli', A: 'vieras' })[b.sel]),
  leaveOneLeagueOut: Object.fromEntries(Object.entries(loo(b => b.lg)).map(([k, v]) => [LEAGUES[k], v])), leaveOneSeasonOut: loo(b => b.season),
  dropBiggestWins: { top5: dropTop(5), top10: dropTop(10), top20: dropTop(20) },
  modelAgainstFlag: { with: S(A.filter(b => b.flags.includes('model_against')), false), without: S(A.filter(b => !b.flags.includes('model_against')), false) },
  avgEvClaimed: meanOf(A.map(b => b.ev)), avgEvLowClaimed: meanOf(A.map(b => b.evLow)),
  bets: A.map(b => ({ id: b.id, season: b.season, sel: b.sel, p: +b.p.toFixed(4), odds: b.odds, B365: b.bkOdds.B365, win: b.win, clv: b.clv != null ? +b.clv.toFixed(4) : null }))
};

// 4) kalibrointi
const CAL_BINS = [[0, 0.1], [0.1, 0.2], [0.2, 0.3], [0.3, 0.4], [0.4, 0.5], [0.5, 0.6], [0.6, 0.7], [0.7, 0.8], [0.8, 0.9], [0.9, 1.0001]];
function calib(pairs) {
  return CAL_BINS.map(([lo, hi]) => { const xs = pairs.filter(x => x.p >= lo && x.p < hi), k = xs.filter(x => x.hit).length, n = xs.length, pred = meanOf(xs.map(x => x.p)), w = wilson(k, n);
    const se = n ? Math.sqrt(xs.reduce((a, x) => a + x.p * (1 - x.p), 0)) : null;
    return { bin: `${Math.round(lo * 100)}–${Math.round(Math.min(1, hi) * 100)} %`, n, pred, obs: n ? k / n : null, obsLo: w[0], obsHi: w[1], z: n ? (k - n * pred) / se : null }; }).filter(b => b.n);
}
const pairsOf = (ps) => ps.flatMap(r => r.p.map((x, k) => ({ p: x, hit: k === r.y })));
const scoreOf = ps => ({ n: ps.length, brier: meanOf(ps.map(r => brier(r.p, r.y))), logloss: meanOf(ps.map(r => LL(r.p[r.y]))) });
const iv = R.ivRows.filter(r => r.kind === 'h2h'), ivA = A;
const calibration = {
  h2h: { bins: calib(pairsOf(R.preds.filter(p => p.kind === 'h2h'))), score: scoreOf(R.preds.filter(p => p.kind === 'h2h')), bySeason: Object.fromEntries(Object.entries(groupBy(R.preds.filter(p => p.kind === 'h2h'), p => p.season)).map(([k, v]) => [k, scoreOf(v)])), byLeague: Object.fromEntries(Object.entries(groupBy(R.preds.filter(p => p.kind === 'h2h'), p => p.lg)).map(([k, v]) => [LEAGUES[k], scoreOf(v)])) },
  totals: { bins: calib(pairsOf(R.preds.filter(p => p.kind === 'totals'))), score: scoreOf(R.preds.filter(p => p.kind === 'totals')) },
  aBets: { bins: calib(A.map(b => ({ p: b.p, hit: b.win }))), expectedWins: A.reduce((a, b) => a + b.p, 0), expectedWinsAtLow: A.reduce((a, b) => a + b.pLow, 0), expectedWinsAtClose: A.reduce((a, b) => a + (b.pClose || 0), 0), actualWins: A.filter(b => b.win).length },
  intervals: {
    note: 'Moottorin väli on p ± s (yksi keskihajonta). Todellista todennäköisyyttä ei havaita, joten kattavuutta mitataan kahdella tavalla.',
    closingInside: { all: iv.length ? iv.filter(r => r.pClose >= r.pLow && r.pClose <= r.pHigh).length / iv.length : null, n: iv.length, aBets: ivA.filter(b => b.pClose != null && b.pClose >= b.pLow && b.pClose <= b.pHigh).length / ivA.filter(b => b.pClose != null).length },
    closingResidualSdRatio: { all: sdOf(iv.map(r => (r.pClose - r.p) / r.sd)), aBets: sdOf(ivA.filter(b => b.pClose != null).map(b => (b.pClose - b.p) / b.sd)), aMeanShift: meanOf(ivA.filter(b => b.pClose != null).map(b => b.pClose - b.p)) },
    nominal1sd: 0.683,
    groupCoverage: (() => { // ryhmät (200 lähintä p-arvoa): onko toteutunut osuus ryhmän keskimääräisen välin sisällä? Heikko testi: ryhmän otantavaihtelu (~3 %-yks.) on samaa suuruusluokkaa kuin väli.
      const s = iv.slice().sort((a, b) => a.p - b.p), out = []; for (let i = 0; i + 200 <= s.length; i += 200) { const g = s.slice(i, i + 200), obs = g.filter(x => x.hit).length / g.length, lo = meanOf(g.map(x => x.pLow)), hi = meanOf(g.map(x => x.pHigh)); out.push(obs >= lo && obs <= hi); }
      return { groups: out.length, inside: out.filter(Boolean).length }; })()
  }
};

// 5) CLV
const clvSet = bs => { const c = bs.filter(b => b.clv != null), v = c.map(b => b.clv);
  const q = Object.fromEntries([['<-10 %', x => x < -0.1], ['-10…-5 %', x => x >= -0.1 && x < -0.05], ['-5…0 %', x => x >= -0.05 && x < 0], ['0…+5 %', x => x >= 0 && x < 0.05], ['+5…+10 %', x => x >= 0.05 && x < 0.1], ['+10…+20 %', x => x >= 0.1 && x < 0.2], ['>+20 %', x => x >= 0.2]].map(([k, f]) => [k, v.filter(f).length]));
  return { n: c.length, dist: quantiles(v), histogram: q, beatClose: v.filter(x => x > 0).length / (v.length || 1), meanClv: meanOf(v), roi: meanOf(c.map(b => b.profit)) }; };
const clvQuintiles = bs => { const c = bs.filter(b => b.clv != null).sort((a, b) => a.clv - b.clv), k = Math.ceil(c.length / 5), out = []; for (let i = 0; i < c.length; i += k) { const g = c.slice(i, i + k); out.push({ clvFrom: g[0].clv, clvTo: g[g.length - 1].clv, ...S(g, false) }); } return out; };
const corr = (xs, ys) => { const mx = meanOf(xs), my = meanOf(ys); let a = 0, b = 0, c = 0; xs.forEach((x, i) => { a += (x - mx) * (ys[i] - my); b += (x - mx) ** 2; c += (ys[i] - my) ** 2; }); return a / Math.sqrt(b * c); };
// odotettu tuotto loppukertoimen mukaan: jos loppukerroin on "oikea", veton EV = clv. Testataan, poikkeaako toteuma siitä.
const clvVsReturn = bs => { const c = bs.filter(b => b.clv != null), diff = c.map(b => b.profit - b.clv), m = meanOf(diff), se = sdOf(diff) / Math.sqrt(c.length);
  return { n: c.length, meanClv: meanOf(c.map(b => b.clv)), roi: meanOf(c.map(b => b.profit)), diff: m, diffLo: m - 1.96 * se, diffHi: m + 1.96 * se, corr: corr(c.map(b => b.clv), c.map(b => b.profit)),
    expWinsClose: c.reduce((a, b) => a + b.pClose, 0), actualWins: c.filter(b => b.win).length }; };
const clv = {
  h2h_A: clvSet(A), h2h_B: clvSet(max.filter(b => b.kind === 'h2h' && b.cls === 'B')), totals_A: clvSet(max.filter(b => b.kind === 'totals' && b.cls === 'A')), totals_B: clvSet(max.filter(b => b.kind === 'totals' && b.cls === 'B')),
  h2h_A_B365: clvSet(R.bets.B365.filter(b => b.kind === 'h2h' && b.cls === 'A')),
  quintiles: { h2h_AB: clvQuintiles(max.filter(b => b.kind === 'h2h' && b.cls !== 'C')), totals_AB: clvQuintiles(max.filter(b => b.kind === 'totals' && b.cls !== 'C')) },
  vsReturn: { h2h_A: clvVsReturn(A), h2h_B: clvVsReturn(max.filter(b => b.kind === 'h2h' && b.cls === 'B')), totals_A: clvVsReturn(max.filter(b => b.kind === 'totals' && b.cls === 'A')), totals_B: clvVsReturn(max.filter(b => b.kind === 'totals' && b.cls === 'B')), all_AB: clvVsReturn(max.filter(b => b.cls !== 'C')) },
  byLeague_h2h_A: Object.fromEntries(Object.entries(groupBy(A, b => b.lg)).map(([k, v]) => [LEAGUES[k], clvSet(v)])),
  byLeague_totals_A: Object.fromEntries(Object.entries(groupBy(max.filter(b => b.kind === 'totals' && b.cls === 'A'), b => b.lg)).map(([k, v]) => [LEAGUES[k], clvSet(v)])),
  bySeason_h2h_A: Object.fromEntries(Object.entries(groupBy(A, b => b.season)).map(([k, v]) => [k, clvSet(v)]))
};

const report = { generated: new Date().toISOString(), original: { file: 'stats/backtest.json', generated: ORIGINAL.generated, h2hA: origA }, reproduced, realistic, temporal, aAnalysis, calibration, clv };
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(report, (k, v) => typeof v === 'number' ? +v.toFixed(5) : v, 1));
console.error(`valmis ${((Date.now() - t0) / 1000).toFixed(0)} s → ${OUT}`);
