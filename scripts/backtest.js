#!/usr/bin/env node
/* Historiallinen testi (walk-forward) Arbitin analyysimoottorille.

   node scripts/backtest.js --dir <kansio> [--download] [--out stats/backtest.json]

   Data: football-data.co.uk (tulokset, laukaukset, avaus- ja loppukertoimet), 8 sarjaa, kaudet 2020/21 → nykyinen.

   Vuodon esto:
   - Jokainen ennuste lasketaan vain ottelupäivää EDELTÄVISTÄ otteluista (ratings(…, at) ohittaa päivät >= at).
   - Ennusteen markkinasyöte on AVAUSKERROIN (tiedossa ennen ottelua). Loppukerrointa käytetään vain CLV:n mittaamiseen.
   - Mallin parametrit, yhdistelmän paino, kalibrointi ja gradient boosting sovitetaan VAIN testikautta edeltäviin kausiin.
   - Valinta tehdään log lossilla (ennusteen tarkkuus), ei tuotolla: tuottoa ei käytetä minkään parametrin valintaan.
*/
const fs = require('fs'), path = require('path');
const F = require('../lib/fmodel.js'), ENGINE = require('../lib/engine.js');

const args = process.argv.slice(2), arg = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const DIR = arg('--dir', path.join(__dirname, '..', '.bt-data')), OUT = arg('--out', path.join(__dirname, '..', 'stats', 'backtest.json'));
const LEAGUES = { E0: 'Premier League', E1: 'Championship', SP1: 'La Liga', I1: 'Serie A', D1: 'Bundesliga', F1: 'Ligue 1', N1: 'Eredivisie', P1: 'Primeira Liga' };

function seasons() {
  const now = new Date(), y = now.getUTCMonth() >= 6 ? now.getUTCFullYear() : now.getUTCFullYear() - 1, out = [];
  for (let s = 2020; s <= y; s++) out.push(`${String(s).slice(2)}${String(s + 1).slice(2)}`);
  return out;
}
const SEASONS = seasons();

async function download() {
  fs.mkdirSync(DIR, { recursive: true });
  for (const s of SEASONS) for (const d of Object.keys(LEAGUES)) {
    const f = path.join(DIR, `${d}_${s}.csv`);
    if (fs.existsSync(f) && fs.statSync(f).size > 1000 && s !== SEASONS[SEASONS.length - 1]) continue;
    const r = await fetch(`https://www.football-data.co.uk/mmz4281/${s}/${d}.csv`, { signal: AbortSignal.timeout(30000) }).catch(() => null);
    if (r && r.ok) fs.writeFileSync(f, Buffer.from(await r.arrayBuffer()));
  }
}

// ---------- mittarit ----------
const LL = (p) => -Math.log(Math.max(1e-9, p));
const brier = (P, k) => P.reduce((a, p, i) => a + (p - (i === k ? 1 : 0)) ** 2, 0);
function agg(rows, f) { let n = 0, ll = 0, br = 0; for (const r of rows) { const P = f(r); if (!P) continue; n++; ll += LL(P[r.y]); br += brier(P, r.y); } return n ? { n, logloss: ll / n, brier: br / n } : null; }

// ---------- gradient boosting (monen luokan softmax, Newtonin askel, syvyys 3) ----------
function gbmFit(X, Y, K, opt) {
  const { rounds, lr = 0.05, depth = 3, minLeaf = 60, lambda = 5 } = opt, n = X.length, d = X[0].length;
  // jakopisteet: kvantiilit
  const cuts = []; for (let j = 0; j < d; j++) { const v = X.map(x => x[j]).sort((a, b) => a - b), c = []; for (let q = 1; q < 16; q++) c.push(v[Math.floor(q * n / 16)]); cuts.push([...new Set(c)]); }
  const prior = Array.from({ length: K }, (_, k) => Math.log((Y.filter(y => y === k).length + 1) / (n + K)));
  const Fm = X.map(() => prior.slice()), trees = [];
  for (let r = 0; r < rounds; r++) {
    const P = Fm.map(f => { const m = Math.max(...f), e = f.map(v => Math.exp(v - m)), s = e.reduce((a, b) => a + b, 0); return e.map(v => v / s); });
    const round = [];
    for (let k = 0; k < K; k++) {
      const g = P.map((p, i) => (Y[i] === k ? 1 : 0) - p[k]), h = P.map(p => Math.max(1e-6, p[k] * (1 - p[k])));
      const build = (idx, dep) => {
        let G = 0, H = 0; for (const i of idx) { G += g[i]; H += h[i]; }
        const leaf = { v: G / (H + lambda) };
        if (dep >= depth || idx.length < 2 * minLeaf) return leaf;
        let best = null;
        for (let j = 0; j < d; j++) {
          const cs = cuts[j], gl = new Float64Array(cs.length + 1), hl = new Float64Array(cs.length + 1), cn = new Int32Array(cs.length + 1);
          for (const i of idx) { let b = 0; while (b < cs.length && X[i][j] > cs[b]) b++; gl[b] += g[i]; hl[b] += h[i]; cn[b]++; }
          let GL = 0, HL = 0, NL = 0;
          for (let b = 0; b < cs.length; b++) {
            GL += gl[b]; HL += hl[b]; NL += cn[b];
            if (NL < minLeaf || idx.length - NL < minLeaf) continue;
            const GR = G - GL, HR = H - HL, gain = GL * GL / (HL + lambda) + GR * GR / (HR + lambda) - G * G / (H + lambda);
            if (!best || gain > best.gain) best = { gain, j, c: cs[b] };
          }
        }
        if (!best || best.gain <= 0) return leaf;
        const L = [], R = []; for (const i of idx) (X[i][best.j] <= best.c ? L : R).push(i);
        return { j: best.j, c: best.c, l: build(L, dep + 1), r: build(R, dep + 1) };
      };
      const t = build([...Array(n).keys()], 0); round.push(t);
    }
    trees.push(round);
    for (let i = 0; i < n; i++) for (let k = 0; k < K; k++) Fm[i][k] += lr * gbmLeaf(round[k], X[i]);
  }
  return { prior, trees, lr, K };
}
function gbmLeaf(t, x) { while (t.j !== undefined) t = x[t.j] <= t.c ? t.l : t.r; return t.v; }
function gbmPredict(M, x, rounds) {
  const f = M.prior.slice(); const R = rounds == null ? M.trees.length : rounds;
  for (let r = 0; r < R; r++) for (let k = 0; k < M.K; k++) f[k] += M.lr * gbmLeaf(M.trees[r][k], x);
  const m = Math.max(...f), e = f.map(v => Math.exp(v - m)), s = e.reduce((a, b) => a + b, 0); return e.map(v => v / s);
}

// ---------- pääohjelma ----------
(async () => {
  if (args.includes('--download')) await download();
  const t0 = Date.now();
  // 1) ottelut sarjoittain, kausi merkittynä
  const LG = {};
  for (const d of Object.keys(LEAGUES)) {
    const ms = [];
    for (const s of SEASONS) {
      const f = path.join(DIR, `${d}_${s}.csv`); if (!fs.existsSync(f)) continue;
      for (const r of F.parseCsv(fs.readFileSync(f, 'latin1'))) { const m = F.toMatch(r, false); if (m) { m.season = s; m.lg = d; ms.push(m); } }
    }
    ms.sort((a, b) => a.t - b.t);
    if (ms.length) { F.eloRun(ms); LG[d] = ms; }
  }
  const allMs = Object.values(LG).flat();
  console.error(`ottelut: ${allMs.length}, sarjat: ${Object.keys(LG).join(' ')}`);

  // 2) ottelua edeltävät piirteet (muoto, lepo, laukaukset) – päivä kerrallaan, päivitys vasta päivän jälkeen
  for (const ms of Object.values(LG)) {
    const hist = {};
    let i = 0;
    while (i < ms.length) {
      let j = i; while (j < ms.length && ms[j].t === ms[i].t) j++;
      for (let k = i; k < j; k++) {
        const m = ms[k];
        for (const [tm, key] of [[m.h, 'H'], [m.a, 'A']]) {
          const H = hist[tm] || [];
          const last = H[H.length - 1], l5 = H.slice(-5), l6 = H.slice(-6);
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

  // 3) mallin ennusteet joka parametriyhdistelmälle (walk-forward)
  const GRID = []; for (const halfLife of [60, 120, 240]) for (const wSot of [0, 0.3, 0.5]) GRID.push({ ...F.DEFAULTS, halfLife, wSot, wElo: 0 });
  const WELO = [0, 0.25, 0.5];
  for (const [gi, P] of GRID.entries()) {
    for (const ms of Object.values(LG)) {
      let lo = 0;
      for (let k = 0; k < ms.length; k++) {
        const m = ms[k];
        while (ms[lo].t < m.t - 500 * 864e5) lo++;
        let hi = k; while (hi > lo && ms[hi - 1].t >= m.t) hi--;           // vain aiemmat päivät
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
  const usable = allMs.filter(m => m.season !== SEASONS[0] && mkt(m));   // ensimmäinen kausi on vain lähtötietoa

  // ---------- sovitus annetulla opetusjoukolla (vain log loss) ----------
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
    // yli/alle 2,5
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
  function binsOf(pairs) {      // pairs: [{p, hit}]
    return BINS.slice(0, -1).map((lo, i) => {
      const hi = BINS[i + 1], xs = pairs.filter(x => x.p >= lo && x.p < hi);
      return { lo, hi: Math.min(1, hi), n: xs.length, pred: xs.length ? xs.reduce((a, x) => a + x.p, 0) / xs.length : null, obs: xs.length ? xs.filter(x => x.hit).length / xs.length : null };
    });
  }
  const feats = (m, fp) => { const pk = mkt(m), pm = modelVec(m, fp.gi, fp.wElo) || pk; return [...pk.map(p => Math.log(p / (1 - p))), ...pm.map(p => Math.log(p / (1 - p))), (m.eh - m.ea) / 100, m.restH, m.restA, m.n14H, m.n14A, m.formH - m.formA, m.sotH - m.sotA]; };

  // vetosimulaatio moottorin luokituksella (sama koodi kuin sovelluksessa)
  function simulate(test, fp, binsH, binsT) {
    const bets = [];
    for (const m of test) {
      const rest = { H: { days: m.restH, n14: m.n14H }, A: { days: m.restA, n14: m.n14A } };
      const cov = { shots: m.hst != null, xg: false, homeaway: true, form: true, injuries: false, lineups: false, rest: true };
      const run = (kind, names, oS, oA, oM, pm, params, close, y) => {
        if (!oM || !(oS || oA)) return;
        const books = {};
        if (oS) books.sharp = { title: 'Pinnacle/pörssi (avaus)', sharp: true, outs: Object.fromEntries(names.map((n, i) => [n, { raw: oS[i] }])) };
        if (oA) books.avg = { title: 'Keskiarvo', outs: Object.fromEntries(names.map((n, i) => [n, { raw: oA[i] }])) };
        books.max = { title: 'Paras saatavilla', outs: Object.fromEntries(names.map((n, i) => [n, { raw: oM[i] }])) };
        const res = ENGINE.evaluate({ names, books, exclude: ['sharp', 'avg'], nBooks: 10, model: pm ? { probs: Object.fromEntries(names.map((n, i) => [n, pm[i]])), src: 'Poisson + Elo' } : null,
          params: { ...params, validated: true }, coverage: cov, sideOf: n => n === 'H' ? 'H' : n === 'A' ? 'A' : n === 'D' ? 'D' : null, ctx: { rest }, now: m.t, start: m.t + 15 * 3600e3 });
        if (!res) return;
        const c = res.filter(r => r.ev > 0).sort((a, b) => b.ev - a.ev)[0]; if (!c) return;   // korkeintaan yksi veto per markkina
        const k = names.indexOf(c.name), win = k === y, odds = c.best.raw;
        bets.push({ kind, cls: c.cls, flags: c.flags.map(f => f.k), evLow: c.evLow, w: res.length, p: c.p, ev: c.ev, odds, win, profit: win ? odds - 1 : -1, clv: close ? odds * close[k] - 1 : null, season: m.season, lg: m.lg });
      };
      run('h2h', ['H', 'D', 'A'], m.oSharp, m.oAvg, m.oMax, modelVec(m, fp.gi, fp.wElo), { ...fp.h2h, bins: binsH }, closeP(m), yOf(m));
      const g = m.pred[fp.gi];
      run('totals', ['O', 'U'], m.tSharp, m.tAvg, m.tMax, g ? [g.o25, 1 - g.o25] : null, { ...fp.totals, bins: binsT }, closeT(m), m.hg + m.ag > 2.5 ? 0 : 1);
    }
    return bets;
  }
  function betStats(bs) {
    if (!bs.length) return { bets: 0 };
    const n = bs.length, pr = bs.map(b => b.profit), roi = pr.reduce((a, b) => a + b, 0) / n;
    const sdv = Math.sqrt(pr.reduce((a, x) => a + (x - roi) ** 2, 0) / Math.max(1, n - 1)), se = sdv / Math.sqrt(n);
    const cl = bs.filter(b => b.clv != null);
    return { bets: n, hit: bs.filter(b => b.win).length / n, avgOdds: bs.reduce((a, b) => a + b.odds, 0) / n, roi, roiLo: roi - 1.96 * se, roiHi: roi + 1.96 * se,
      clv: cl.length ? cl.reduce((a, b) => a + b.clv, 0) / cl.length : null, beatClose: cl.length ? cl.filter(b => b.clv > 0).length / cl.length : null };
  }

  // 4) rullaava testi: jokainen testikausi ennustetaan vain aiemmilla kausilla sovitetuilla parametreilla
  const testSeasons = SEASONS.slice(3);
  const perSeason = [], oos = { h2h: [], totals: [], bets: [], rows: [] };
  let prevBinsH = null, prevBinsT = null;
  for (const S of testSeasons) {
    const train = usable.filter(m => m.season < S), test = usable.filter(m => m.season === S);
    if (!test.length) continue;
    const fp = fit(train);
    // kalibrointitaulukko opetusjaksolta (tällä testikaudella moottorin käyttöön)
    const trH = [], trT = [];
    for (const m of train) { const p = pFinal(m, fp), y = yOf(m); p.forEach((x, k) => trH.push({ p: x, hit: k === y })); if (mktT(m)) { const q = pFinalT(m, fp), yy = m.hg + m.ag > 2.5 ? 0 : 1; q.forEach((x, k) => trT.push({ p: x, hit: k === yy })); } }
    const binsH = binsOf(trH), binsT = binsOf(trT);
    // gradient boosting: kierrosmäärä validoidaan opetusjakson viimeisellä kaudella, sitten opetus koko jaksolla
    const tr = train.filter(m => m.pred[fp.gi]), lastS = tr.reduce((a, m) => m.season > a ? m.season : a, '');
    const trA = tr.filter(m => m.season < lastS), va = tr.filter(m => m.season === lastS);
    const G1 = gbmFit(trA.map(m => feats(m, fp)), trA.map(yOf), 3, { rounds: 200 });
    let bestR = 0, bestLL = Infinity;
    for (let r = 0; r <= 200; r += 10) { const ll = va.reduce((a, m) => a + LL(gbmPredict(G1, feats(m, fp), r)[yOf(m)]), 0) / va.length; if (ll < bestLL) { bestLL = ll; bestR = r; } }
    const G = gbmFit(tr.map(m => feats(m, fp)), tr.map(yOf), 3, { rounds: Math.max(10, bestR) });
    const rows = test.map(m => ({ m, y: yOf(m) }));
    const withModel = rows.filter(r => r.m.pred[fp.gi]);
    const res = {
      season: S, train: train.length, test: test.length, params: { halfLife: fp.halfLife, wSot: fp.wSot, wElo: fp.wElo, h2h: fp.h2h, totals: fp.totals, gbmRounds: bestR },
      h2h: {
        market: agg(withModel, r => mkt(r.m)), model: agg(withModel, r => modelVec(r.m, fp.gi, fp.wElo)), blend: agg(withModel, r => pFinal(r.m, fp)), gbm: agg(withModel, r => gbmPredict(G, feats(r.m, fp))),
        closing: agg(withModel.filter(r => closeP(r.m)), r => closeP(r.m))
      },
      totals: (() => { const tr2 = test.filter(m => mktT(m) && m.pred[fp.gi]).map(m => ({ m, y: m.hg + m.ag > 2.5 ? 0 : 1 })); return { market: agg(tr2, r => mktT(r.m)), model: agg(tr2, r => { const g = r.m.pred[fp.gi]; return [g.o25, 1 - g.o25]; }), blend: agg(tr2, r => pFinalT(r.m, fp)) }; })()
    };
    for (const r of rows) { const p = pFinal(r.m, fp); p.forEach((x, k) => oos.h2h.push({ p: x, hit: k === r.y })); }
    for (const m of test) if (mktT(m)) { const q = pFinalT(m, fp), yy = m.hg + m.ag > 2.5 ? 0 : 1; q.forEach((x, k) => oos.totals.push({ p: x, hit: k === yy })); }
    const bets = simulate(test, fp, binsH, binsT);
    res.bets = { A: betStats(bets.filter(b => b.cls === 'A')), B: betStats(bets.filter(b => b.cls === 'B')), C_pos: betStats(bets.filter(b => b.cls === 'C')) };
    oos.bets.push(...bets);
    perSeason.push(res); prevBinsH = binsH; prevBinsT = binsT;
    console.error(`${S}: ${test.length} ottelua, w=${fp.h2h.w} T=${fp.h2h.T} · LL markkina ${res.h2h.market.logloss.toFixed(4)} malli ${res.h2h.model.logloss.toFixed(4)} yhd. ${res.h2h.blend.logloss.toFixed(4)} GBM ${res.h2h.gbm.logloss.toFixed(4)} · A ${res.bets.A.bets} vetoa ROI ${res.bets.A.roi != null ? (res.bets.A.roi * 100).toFixed(1) : '-'} %`);
  }

  // 5) tuotantoparametrit: sovitus kaikilla kausilla; kalibrointi ja historia = testikausien ennusteet (aina otoksen ulkopuolelta)
  const fpAll = fit(usable);
  const binsH = binsOf(oos.h2h), binsT = binsOf(oos.totals);
  const addBetBins = (bins, kind) => bins.forEach(b => {
    const xs = oos.bets.filter(x => x.kind === kind && x.p >= b.lo && x.p < b.hi && x.cls !== 'C'), s = betStats(xs);
    b.bets = s.bets; b.roi = s.roi ?? null; b.clv = s.clv ?? null; b.hit = s.hit ?? null;
  });
  addBetBins(binsH, 'h2h'); addBetBins(binsT, 'totals');
  const sumMetric = (kind, key) => { const xs = perSeason.map(s => s[kind][key]).filter(Boolean), n = xs.reduce((a, x) => a + x.n, 0); return n ? { n, logloss: xs.reduce((a, x) => a + x.logloss * x.n, 0) / n, brier: xs.reduce((a, x) => a + x.brier * x.n, 0) / n } : null; };
  const classes = kind => ({ A: betStats(oos.bets.filter(b => b.kind === kind && b.cls === 'A')), B: betStats(oos.bets.filter(b => b.kind === kind && b.cls === 'B')), C: betStats(oos.bets.filter(b => b.kind === kind && b.cls === 'C')) });
  const gbm = sumMetric('h2h', 'gbm'), blend = sumMetric('h2h', 'blend');
  const report = {
    generated: new Date().toISOString(), version: 2,
    data: { source: 'football-data.co.uk', leagues: Object.values(LEAGUES), seasons: SEASONS, testSeasons: perSeason.map(s => s.season), matches: allMs.length },
    method: [
      'Walk-forward: jokainen ennuste vain ottelupäivää edeltävistä otteluista; markkinasyöte = avauskerroin, loppukerroin vain CLV:hen.',
      'Malli: Poisson (aikapainotettu hyökkäys/puolustus, kutistus, maalit + vedot maalia kohti) yhdistettynä Elo-lukuun.',
      'Yhdistelmä: logaritminen pooling mallin ja markkinan välillä, paino ja kalibrointi (T) sovitettu aiemmilla kausilla log lossilla.',
      'Vedot: moottorin A/B/C-luokitus (sama koodi kuin sovelluksessa), korkeintaan yksi veto per markkina, hinta = paras avauskerroin (Max), panos 1 yks.',
      'Gradient boosting (softmax, syvyys 3) testataan rinnalla; se otetaan käyttöön vain, jos se parantaa log lossia otoksen ulkopuolella.'
    ],
    football: {
      params: { halfLife: fpAll.halfLife, wSot: fpAll.wSot, wElo: fpAll.wElo, drawK: F.DEFAULTS.drawK, shrink: F.DEFAULTS.shrink },
      h2h: { w: fpAll.h2h.w, T: fpAll.h2h.T, bins: binsH, classes: classes('h2h'), metrics: { market: sumMetric('h2h', 'market'), model: sumMetric('h2h', 'model'), blend, gbm, closing: sumMetric('h2h', 'closing') } },
      totals: { w: fpAll.totals.w, T: fpAll.totals.T, line: 2.5, bins: binsT, classes: classes('totals'), metrics: { market: sumMetric('totals', 'market'), model: sumMetric('totals', 'model'), blend: sumMetric('totals', 'blend') } },
      // riskiliput: muuttavatko ne tulosta? (vain vedot, joilla EV >= 3 % ja etu säilyy alarajalla)
      flagStudy: ['model_against', 'longshot', 'rest', 'outlier'].map(k => { const base = oos.bets.filter(b => b.ev >= 0.03 && b.evLow > 0); return { flag: k, with: betStats(base.filter(b => b.flags.includes(k))), without: betStats(base.filter(b => !b.flags.includes(k))) }; }),
      gbmAdopted: !!(gbm && blend && gbm.logloss < blend.logloss - 0.002),
      perSeason
    }
  };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(report, (k, v) => typeof v === 'number' ? +v.toFixed(5) : v));
  console.error(`\nvalmis ${((Date.now() - t0) / 1000).toFixed(0)} s → ${OUT}`);
  console.error(JSON.stringify({ params: report.football.params, h2h: { w: fpAll.h2h.w, T: fpAll.h2h.T, metrics: report.football.h2h.metrics, classes: report.football.h2h.classes }, totals: { w: fpAll.totals.w, T: fpAll.totals.T, metrics: report.football.totals.metrics, classes: report.football.totals.classes }, gbmAdopted: report.football.gbmAdopted }, null, 1));
})();
