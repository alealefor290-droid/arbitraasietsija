// Paper tracking -tilastojen testit: node scripts/paperstats.test.js
const assert = require('assert');
const PS = require('../lib/paperstats.js');
const now = Date.parse('2026-12-20T12:00:00Z'), H = 3600e3;
const row = (o) => ({ league: 'EPL', market: 'h2h', line: null, book_key: 'kambi_ub', book_title: 'Unibet', engine_version: 'v1', available: true,
  commence_time: new Date(now - 48 * H).toISOString(), inserted_at: new Date(now - 60 * H).toISOString(), close_seen_at: new Date(now - 49 * H).toISOString(),
  odds: 2.0, odds_eff: 2.0, p: 0.55, p_market: 0.52, close_odds: 1.9, close_odds_eff: 1.9, close_fair_odds: 1.95, result: 'won', ...o });
let n = 0; const t = (name, f) => { f(); n++; console.log('✓ ' + name); };
const close = (a, b, e = 1e-9) => assert(Math.abs(a - b) < e, `${a} != ${b}`);

t('ROI vain ratkenneista; missing ja ratkaisematon eivät ole voittoja', () => {
  const S = PS.compute([row({}), row({ result: 'lost' }), row({ result: 'missing' }), row({ result: null }), row({ result: 'void' })], { now });
  assert.strictEqual(S.summary.settled, 2); close(S.summary.roi, (1 - 1) / 2); assert.strictEqual(S.summary.voids, 1);
  assert.strictEqual(S.missing.noResult, 1); assert.strictEqual(S.missing.pendingResult, 1);
});
t('CLV samalta vedonvälittäjältä; puuttuva loppukerroin ei ole nolla', () => {
  const S = PS.compute([row({}), row({ close_odds: null, close_odds_eff: null, close_seen_at: null })], { now });
  assert.strictEqual(S.summary.nClv, 1); close(S.summary.clv, 2.0 / 1.9 - 1); assert.strictEqual(S.missing.noClose, 1);
  close(S.summary.clvFair, 2.0 / 1.95 - 1);
});
t('Komissio: CLV tehollisista kertoimista', () => {
  const S = PS.compute([row({ odds: 2.1, odds_eff: 2.045, close_odds: 2.0, close_odds_eff: 1.95 })], { now });
  close(S.summary.clv, 2.045 / 1.95 - 1);
});
t('Brier ja log loss binäärisinä', () => {
  const S = PS.compute([row({ p: 0.6 }), row({ p: 0.6, result: 'lost' })], { now });
  close(S.summary.brier, (0.16 + 0.36) / 2); close(S.summary.logloss, -(Math.log(0.6) + Math.log(0.4)) / 2);
});
t('Kalibrointi ja jakauma', () => {
  const rows = []; for (let i = 0; i < 10; i++) rows.push(row({ p: 0.65, result: i < 6 ? 'won' : 'lost', close_odds_eff: 1.8 + i * 0.05 }));
  const S = PS.compute(rows, { now }), b = S.calibration.find(x => x.bin === '60–70 %');
  assert.strictEqual(b.n, 10); close(b.obs, 0.6); assert(b.obsLo < 0.6 && b.obsHi > 0.6);
  assert.strictEqual(S.clvDist.bins.reduce((a, x) => a + x.n, 0), 10);
});
t('Vanha loppukerroin, saatavuus ja myöhäinen tallennus raportoidaan', () => {
  const S = PS.compute([row({ close_seen_at: new Date(now - 51 * H).toISOString() }), row({ available: false }), row({ available: null, inserted_at: new Date(now - 47 * H).toISOString() })], { now });
  assert.strictEqual(S.missing.staleClose, 1); assert.strictEqual(S.missing.notAvailable, 1); assert.strictEqual(S.missing.availUnknown, 1); assert.strictEqual(S.missing.lateInsert, 1);
  assert.strictEqual(PS.compute([row({}), row({ available: false })], { now, availableOnly: true }).summary.n, 1);
});
t('Pieni otos: ei koskaan väitettä kannattavuudesta', () => {
  const S = PS.compute([row({ odds: 5, odds_eff: 5 }), row({ odds: 5, odds_eff: 5 })], { now });
  assert(S.summary.roi > 1); const txt = S.evidence.join(' ');
  assert(/liian vähän/.test(txt) && /sattumaa/.test(txt)); assert(!/\bkannattava\b/i.test(txt));
});
t('Sarjoittain ja markkinoittain', () => {
  const S = PS.compute([row({}), row({ league: 'Serie A', market: 'totals', line: 2.5, result: 'lost' })], { now });
  assert.deepStrictEqual(S.byLeague.map(g => g.key), ['EPL', 'Serie A']); assert.deepStrictEqual(S.byMarket.map(g => g.key), ['h2h', 'totals 2.5']);
});
t('Tyhjä aineisto ei kaadu', () => { const S = PS.compute([], { now }); assert.strictEqual(S.summary.n, 0); assert.strictEqual(S.summary.roi, null); });
console.log(`\n${n} testiä ok`);
