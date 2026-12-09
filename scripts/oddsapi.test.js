// lib/oddsapi.js: taustahaun polku (?maxage=&markets=) – tuoreus, markkinat, hinta (x-requests-last), ei CDN-välimuistia,
// vain taustahaun avaimella; sovelluksen polku käyttää samaa välimuistia. The Odds API korvataan (ei verkkoa, ei krediittejä).
// Aja: node scripts/oddsapi.test.js
process.env.ODDS_API_KEY = 'K';
let calls = [];
global.fetch = async (url) => { calls.push(url); return { ok: true, headers: { get: h => ({ 'x-requests-remaining': '9000', 'x-requests-last': url.includes('totals') ? '2' : '1' })[h] }, json: async () => [{ id: 'e1' }] }; };
const api = require('../lib/oddsapi.js');
const call = (q, tok) => new Promise(r => { const res = { h: {}, setHeader(k, v) { this.h[k] = v; }, status() { return this; }, json(d) { r({ d, h: this.h }); } }; api({ query: q, headers: { 'x-arbit-token': tok } }, res); });
(async () => {
  const ok = (c, m) => { console.log((c ? '✓ ' : '✗ ') + m); if (!c) process.exitCode = 1; };
  let r = await call({ sport: 'soccer_epl', maxage: '300', markets: 'h2h,totals' }, 'K');
  ok(r.d.fresh === true && r.d.last === 2 && calls.length === 1 && calls[0].includes('markets=h2h,totals') && r.h['Cache-Control'] === 'no-store', 'taustahaku: uusi haku, hinta 2, ei CDN-välimuistia');
  r = await call({ sport: 'soccer_epl', maxage: '300', markets: 'h2h' }, 'K');
  ok(r.d.fresh === false && r.d.last === 0 && calls.length === 1, 'tuore välimuisti kattaa h2h: ei uutta krediittiä');
  r = await call({ sport: 'soccer_epl', maxage: '300', markets: 'h2h' }, 'muu');
  ok(r.d.error && calls.length === 1, 'maxage vain taustahaun avaimella');
  r = await call({ sport: 'soccer_epl' }, undefined);
  ok(r.d.count === 1 && calls.length === 1, 'sovelluksen polku käyttää samaa välimuistia');
  r = await call({ sport: 'soccer_epl', maxage: '60', markets: 'h2h' }, 'K');
  ok(r.d.fresh === false, 'alle minuutin pyyntö pyöristyy 60 s:iin (välimuisti tuore)');
  r = await call({ sport: 'icehockey_nhl', maxage: '300', markets: 'h2h,spreads,player_points' }, 'K');
  ok(r.d.fresh === true && calls[1].includes('markets=h2h&') && r.d.last === 1, 'vain h2h/totals sallittu: muut markkinat pudotetaan (ei yllätyskuluja)');
  r = await call({ sport: 'tuntematon', maxage: '300' }, 'K');
  ok(r.d.error && calls.length === 2, 'tuntematon sarja hylätään ilman hakua');
  console.log(process.exitCode ? 'EPÄONNISTUI' : 'ok');
})();
