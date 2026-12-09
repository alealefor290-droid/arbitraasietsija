#!/usr/bin/env node
// Analyysimoottorin yksikkötestit: node scripts/engine.test.js
const assert = require('assert');
const E = require('../lib/engine.js');
const BT = require('../stats/backtest.json');
const P = { ...BT.football.h2h, validated: true };
const now = Date.parse('2026-12-09T12:00:00Z'), start = now + 6 * 3600e3;
const book = (title, h, d, a, opt = {}) => ({ title, sharp: !!opt.sharp, upd: opt.upd || now - 120e3, outs: { H: { raw: h }, D: { raw: d }, A: { raw: a } } });
const COV = { shots: true, xg: true, homeaway: true, form: true, rest: true };
const run = (books, extra = {}) => E.evaluate({ names: ['H', 'D', 'A'], books, now, start, params: P, coverage: COV, model: { probs: { H: 0.5, D: 0.26, A: 0.24 }, src: 'testi' }, sideOf: n => n, ctx: {}, exclude: ['pinnacle'], ...extra });
// neljä toisistaan riippumatonta hinnoittelijaa (Unibet ja Paf ovat molemmat Kambia, joten niitä ei käytetä tässä yhdessä)
const soft = (h, d, a) => ({ unibet: book('Unibet', h, d, a), betsson: book('Betsson', h - 0.02, d, a), bet365: book('bet365', h - 0.03, d + 0.05, a), veikkaus: book('Veikkaus', h - 0.05, d - 0.05, a - 0.05) });
let n = 0; const t = (name, f) => { f(); n++; console.log('✓ ' + name); };

t('devig: power-menetelmä summautuu yhteen ja poistaa marginaalin', () => {
  const p = E.devig([1.9, 3.6, 4.2]); assert(Math.abs(p.reduce((a, b) => a + b) - 1) < 1e-9); assert(p[0] < 1 / 1.9);
});
t('reilu hinta ilman etua -> C (osaa sanoa ei)', () => {
  const r = run({ pinnacle: book('Pinnacle', 2.0, 3.6, 3.9, { sharp: true }), ...soft(1.96, 3.5, 3.8) });
  r.forEach(x => assert.strictEqual(x.cls, 'C', x.label + ' ' + x.ev));
});
t('selvä etu, terävä viite, hyvä data -> A ja raja-kerroin < paras kerroin', () => {
  const r = run({ pinnacle: book('Pinnacle', 2.0, 3.6, 3.9, { sharp: true }), ...soft(2.14, 3.5, 3.6) });
  const h = r.find(x => x.name === 'H'); assert.strictEqual(h.cls, 'A', h.whyNotA.join('; '));
  assert(h.cutoff < h.best.raw && h.evLow > 0 && h.kelly > 0 && h.kelly <= E.CFG.kellyMax);
});
t('sama etu ilman terävää viitettä -> ei A', () => {
  const r = run({ ...soft(2.14, 3.5, 3.6), b5: book('B5', 1.98, 3.6, 3.9), b6: book('B6', 2.0, 3.6, 3.85) });
  assert.notStrictEqual(r.find(x => x.name === 'H').cls, 'A');
});
t('pitkä kerroin -> ei A', () => {
  const r = run({ pinnacle: book('Pinnacle', 1.25, 6.5, 12, { sharp: true }), ...soft(1.22, 6.2, 16) });
  const a = r.find(x => x.name === 'A'); assert(a.ev > 0); assert.notStrictEqual(a.cls, 'A');
});
t('vanhentunut kerroin -> ei A', () => {
  const B = { pinnacle: book('Pinnacle', 2.0, 3.6, 3.9, { sharp: true }), ...soft(2.14, 3.5, 3.6) };
  B.unibet.upd = now - 3 * 3600e3;
  const h = run(B).find(x => x.name === 'H'); assert.notStrictEqual(h.cls, 'A'); assert(h.flags.some(f => f.k === 'stale'));
});
t('kalibroimaton laji -> enintään B', () => {
  const r = run({ pinnacle: book('Pinnacle', 2.0, 3.6, 3.9, { sharp: true }), ...soft(2.14, 3.5, 3.6) }, { params: { w: 0.1, T: 1, validated: false } });
  assert.notStrictEqual(r.find(x => x.name === 'H').cls, 'A');
});
t('kokoonpanosta puuttuu avainpelaaja -> ei A, syy näkyy', () => {
  const h = run({ pinnacle: book('Pinnacle', 2.0, 3.6, 3.9, { sharp: true }), ...soft(2.14, 3.5, 3.6) }, { ctx: { missing: { H: ['Hyökkääjä X'] } } }).find(x => x.name === 'H');
  assert.notStrictEqual(h.cls, 'A'); assert(h.cons.some(c => /Hyökkääjä X/.test(c)));
});
t('markkina liikkunut selvästi vastaan -> ei A', () => {
  const hist = [{ t: now - 6e6, f: { H: 0.53 } }, { t: now - 3e6, f: { H: 0.51 } }, { t: now - 6e5, f: { H: 0.485 } }];
  const h = run({ pinnacle: book('Pinnacle', 2.0, 3.6, 3.9, { sharp: true }), ...soft(2.14, 3.5, 3.6) }, { hist }).find(x => x.name === 'H');
  assert.notStrictEqual(h.cls, 'A'); assert(h.flags.some(f => f.k === 'move_against'));
});
t('puuttuva data näkyy eikä sitä arvata', () => {
  const h = run({ pinnacle: book('Pinnacle', 2.0, 3.6, 3.9, { sharp: true }), ...soft(2.14, 3.5, 3.6) }, { coverage: {} }).find(x => x.name === 'H');
  assert(h.missing.some(m => /xG/.test(m)) && h.missing.some(m => /Loukkaantumis/.test(m)) && h.coverage < 0.75);
});
t('tekstissä ei koskaan sanaa varma/riskitön positiivisessa merkityksessä', () => {
  const h = run({ pinnacle: book('Pinnacle', 2.0, 3.6, 3.9, { sharp: true }), ...soft(2.14, 3.5, 3.6) }).find(x => x.name === 'H');
  const txt = E.brief(h) + h.pros.join(' '); assert(!/\b(varma|riskitön|lukko)\b/i.test(txt));
});
t('Kambin operaattorit (Unibet, Paf, LeoVegas) lasketaan yhdeksi vedonvälittäjäksi', () => {
  const B = { pinnacle: book('Pinnacle', 2.0, 3.6, 3.9, { sharp: true }), kambi_ub: book('Unibet', 2.14, 3.5, 3.6), kambi_paf: book('Paf', 2.14, 3.5, 3.6), kambi_leo: book('LeoVegas', 2.14, 3.5, 3.6),
    unibet_se: book('Unibet (SE)', 2.12, 3.5, 3.6), veikkaus: book('Veikkaus', 2.05, 3.4, 3.6) };
  const h = run(B).find(x => x.name === 'H');
  assert.strictEqual(h.nBooks, 3); assert.strictEqual(h.nListed, 6);
  assert.notStrictEqual(h.cls, 'A'); assert(h.whyNotA.some(w => /vedonvälittäji/.test(w)));
  assert.strictEqual(h.best.raw, 2.14);   // paras kerroin valitaan silti jokaisesta operaattorista
});
t('konsensus: Kambin kolme kopiota eivät vedä mediaania', () => {
  const B = { kambi_ub: book('Unibet', 1.8, 3.6, 4.6), kambi_paf: book('Paf', 1.8, 3.6, 4.6), kambi_leo: book('LeoVegas', 1.8, 3.6, 4.6), b1: book('B1', 2.0, 3.5, 3.9), b2: book('B2', 2.02, 3.5, 3.85) };
  const M = E.market(B, ['H', 'D', 'A']); assert.strictEqual(M.allF.length, 3);
  const pH = E.devig([2.0, 3.5, 3.9])[0]; assert(Math.abs(M.p.H - pH) < 0.02, 'mediaani riippumattomista: ' + M.p.H);
});
t('jalkapallo on oletuslaji: aiempi tulos ennallaan', () => {
  const B = { pinnacle: book('Pinnacle', 2.0, 3.6, 3.9, { sharp: true }), ...soft(2.14, 3.5, 3.6) };
  const a = run(B).find(x => x.name === 'H'), b = run(B, { sport: 'football' }).find(x => x.name === 'H');
  assert.strictEqual(a.cls, 'A'); assert.deepStrictEqual([b.cls, b.coverage, b.ev], [a.cls, a.coverage, a.ev]);
});
for (const sp of ['icehockey', 'basketball', 'tennis', 'americanfootball', 'baseball', 'kambi_volleyball']) {
  t(`${sp}: ei A-luokkaa ilman lajin omia validoituja rajoja, vaikka jalkapallon ehdot täyttyisivät`, () => {
    const h = run({ pinnacle: book('Pinnacle', 2.0, 3.6, 3.9, { sharp: true }), ...soft(2.14, 3.5, 3.6) }, { sport: sp }).find(x => x.name === 'H');
    assert.notStrictEqual(h.cls, 'A'); assert(h.whyNotA.some(w => /ei ole validoitu/.test(w))); assert.strictEqual(h.validated, false);
  });
}
t('jääkiekko: lajin omat kattavuuskohteet (maalivahti), ei xG-vaatimusta', () => {
  const h = run({ pinnacle: book('Pinnacle', 2.0, 3.6, 3.9, { sharp: true }), ...soft(2.14, 3.5, 3.6) }, { sport: 'icehockey', coverage: {} }).find(x => x.name === 'H');
  assert(h.items.some(i => i.k === 'goalie') && !h.items.some(i => i.k === 'xg'));
});
console.log(`\n${n} testiä ok`);
