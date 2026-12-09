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
const soft = (h, d, a) => ({ unibet: book('Unibet', h, d, a), paf: book('Paf', h - 0.02, d, a), bet365: book('bet365', h - 0.03, d + 0.05, a), veikkaus: book('Veikkaus', h - 0.05, d - 0.05, a - 0.05) });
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
console.log(`\n${n} testiä ok`);
