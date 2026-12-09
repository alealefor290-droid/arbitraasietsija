#!/usr/bin/env node
/* Taustahaun luokittelija: sama analyysimoottori (lib/engine.js) kuin sovelluksessa.
   Python-taustahaku (python/value.py) kutsuu tätä ja lähettää ilmoituksen vain A-luokan kohteista.

   stdin:  { events: [...The Odds API -muotoiset ottelut...], comm: {book: komissio}, maxAge: sekuntia, now: ms, appUrl }
   stdout: { "<ottelu>|<markkina>|<linja>|<lopputulos>": { cls, ev, evLow, p, fair, cutoff, coverage, best, why, x? } }
   x (vain A-luokalle): paper tracking -seurannan tiedot (python/paper.py). Lisätieto ei vaikuta luokitukseen.
   Testejä varten mallidatan voi antaa suoraan: { modelData } (muuten haetaan appUrl/api/model). */
const ENGINE = require('../lib/engine.js'), FM = require('../lib/fmodel.js'), OM = require('../lib/oddsmerge.js');
let BT = null; try { BT = require('../stats/backtest.json'); } catch (e) {}

// Moottorin versio: tiiviste moottorin, mallin, luokittelijan ja historiallisen kalibroinnin sisällöstä (muuttuu, jos jokin niistä muuttuu)
const ENGINE_VERSION = (() => {
  try {
    const fs = require('fs'), path = require('path'), h = require('crypto').createHash('sha256');
    for (const f of ['lib/engine.js', 'lib/fmodel.js', 'scripts/classify.js', 'stats/backtest.json']) h.update(fs.readFileSync(path.join(__dirname, '..', f)));
    return h.digest('hex').slice(0, 12);
  } catch (e) { return 'unknown'; }
})();

const lineKey = l => l == null ? 'None' : String(+l);
const isFootball = ev => /soccer|^football|jalkapallo/i.test(`${ev.sport_key || ''} ${ev.sport_title || ''}`) && !/american/i.test(ev.sport_key || '');

function findTeams(F, ev) {
  if (!F || !F.leagues) return null;
  const find = (T, n) => { let best = null, bs = 0; for (const k of Object.keys(T)) { const s = OM.sim(k, n); if (s > bs) { bs = s; best = k; } } return bs >= 0.75 ? best : null; };
  for (const L of Object.values(F.leagues)) { const h = find(L.teams, ev.home_team), a = find(L.teams, ev.away_team); if (h && a) return { L, H: L.teams[h], A: L.teams[a] }; }
  return null;
}
function footModel(F, ft) {
  if (!ft) return null;
  const P = { ...FM.DEFAULTS, ...(F.params || {}) }, L = ft.L;
  const lh = L.hAvg * ft.H.att * ft.A.def, la = L.aAvg * ft.A.att * ft.H.def, g = FM.probs(lh, la, P.drawK);
  let H = g.H, A = g.A;
  if (P.wElo && ft.H.elo && ft.A.elo) { const E = 1 / (1 + 10 ** (-(ft.H.elo + P.eloHfa - ft.A.elo) / 400)); H = (1 - P.wElo) * g.H + P.wElo * (1 - g.D) * E; A = (1 - P.wElo) * g.A + P.wElo * (1 - g.D) * (1 - E); }
  return { H, D: g.D, A, o25: g.o25 };
}

(async () => {
  let raw = ''; for await (const c of process.stdin) raw += c;
  const I = JSON.parse(raw || '{}'), now = I.now || Date.now(), comm = I.comm || {}, maxAge = (I.maxAge || 3600) * 1000;
  let F = null;
  if (I.modelData) F = I.modelData;
  else if (I.appUrl) { try { const r = await fetch(`${I.appUrl}/api/model?league=football`, { signal: AbortSignal.timeout(25000) }); if (r.ok) { const d = await r.json(); if (!d.error) F = d; } } catch (e) {} }
  const out = {};
  for (const ev of I.events || []) {
    const start = Date.parse(ev.commence_time || ''); if (!start || start <= now) continue;
    const G = {};
    for (const bm of ev.bookmakers || []) for (const m of bm.markets || []) {
      if (!/^(h2h|h2h_3_way|totals|spreads)$/.test(m.key)) continue;
      const upd = Date.parse(m.last_update || bm.last_update || ''); if (upd && now - upd > maxAge) continue;
      for (const oc of m.outcomes || []) {
        const p = +oc.price; if (!(p > 1)) continue;
        const line = m.key.startsWith('h2h') ? null : m.key === 'spreads' ? (oc.name === ev.home_team ? oc.point : -oc.point) : oc.point;
        const g = G[m.key + '|' + lineKey(line)] || (G[m.key + '|' + lineKey(line)] = { mk: m.key, line, books: {} });
        const b = g.books[bm.key] || (g.books[bm.key] = { title: bm.title || bm.key, outs: {}, upd: upd || null, sharp: !!ENGINE.SHARP[bm.key] });
        const c = comm[bm.key] || 0; b.outs[oc.name] = { raw: p, eff: 1 + (p - 1) * (1 - c) };
      }
    }
    const foot = isFootball(ev), ft = foot ? findTeams(F, ev) : null, mp = foot ? footModel(F, ft) : null;
    const C = {}, ctx = {};
    if (ft) {
      C.shots = !!(ft.H.sotn && ft.A.sotn); C.xg = !!(ft.H.hxn && ft.A.axn); C.homeaway = !!(ft.H.hgp && ft.A.agp); C.form = !!(ft.H.form && ft.A.form);
      if (ft.H.last && ft.A.last) { const d = x => Math.max(0, Math.round((start - x) / 864e5)); C.rest = true; C.restNote = 'vain sarjaottelut'; ctx.rest = { H: { days: d(ft.H.last) }, A: { days: d(ft.A.last) } }; }
    }
    for (const g of Object.values(G)) {
      const names = [...new Set(Object.values(g.books).flatMap(b => Object.keys(b.outs)))]; if (names.length < 2 || names.length > 3) continue;
      let params = { w: 0.1, T: 1, bins: null, validated: false }, model = null;
      const FB = BT && BT.football;
      if (foot && FB && g.mk.startsWith('h2h') && names.length === 3) params = { w: FB.h2h.w, T: FB.h2h.T, bins: FB.h2h.bins, classes: FB.h2h.classes, validated: true };
      if (foot && FB && g.mk === 'totals' && +g.line === FB.totals.line) params = { w: FB.totals.w, T: FB.totals.T, bins: FB.totals.bins, classes: FB.totals.classes, validated: true };
      if (mp && names.length === 3 && g.mk.startsWith('h2h')) model = { probs: { [ev.home_team]: mp.H, Draw: mp.D, [ev.away_team]: mp.A }, src: 'Poisson + Elo' };
      if (mp && g.mk === 'totals' && +g.line === 2.5) model = { probs: { Over: mp.o25, Under: 1 - mp.o25 }, src: 'Poisson' };
      const sharpKeys = Object.keys(g.books).filter(k => ENGINE.SHARP[k]);
      const side = n => n === ev.home_team ? 'H' : n === ev.away_team ? 'A' : n === 'Draw' ? 'D' : null;
      const sport = foot ? 'football' : `${ev.sport_key || ''} ${ev.sport_title || ''}`;   // lajikohtaiset kattavuuskohteet ja A-säännöt
      const R = ENGINE.evaluate({ names, books: g.books, exclude: [...sharpKeys, 'polymarket', 'kalshi'], model, params, coverage: C, ctx, now, start, sport, sideOf: g.mk === 'totals' ? () => null : side }) || [];
      for (const r of R) {
        const o = out[`${ev.id || ev.home_team}|${g.mk}|${lineKey(g.line)}|${r.name}`] = { cls: r.cls, ev: r.ev, evLow: r.evLow, p: r.p, fair: r.fair, cutoff: r.cutoff, coverage: r.coverage, best: r.best.title, why: r.cls === 'A' ? [] : (r.cls === 'C' && r.whyC.length ? r.whyC : r.whyNotA) };
        // Paper tracking: kaikki havaintohetken tiedot A-luokan kohteesta (vain jo laskettuja arvoja, ei tulevaa tietoa)
        if (r.cls === 'A') o.x = { engine: ENGINE_VERSION, now, eventId: ev.id || null, sportKey: ev.sport_key || null, league: ev.sport_title || null, home: ev.home_team, away: ev.away_team, start: ev.commence_time,
          market: g.mk, line: g.line, name: r.name, role: g.mk === 'totals' ? r.name : (side(r.name) || r.name), bookKey: r.best.key, bookTitle: r.best.title, raw: r.best.raw, eff: r.best.eff, upd: r.best.upd,
          pLow: r.pLow, pHigh: r.pHigh, pMkt: r.pMkt, pMod: r.pMod, nBooks: r.nBooks, sharp: sharpKeys.filter(k => g.books[k]).join(',') || null,
          probs: Object.fromEntries(R.map(q => [q.name, q.p])) };
      }
    }
  }
  process.stdout.write(JSON.stringify(out));
})().catch(e => { process.stderr.write(String(e && e.stack || e)); process.exit(1); });
