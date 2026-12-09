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
t('Kolme CLV-mittaria: moottorin välittäjä, käyttäjän paras välittäjä ja markkina erikseen', () => {
  const S = PS.compute([row({ odds_eff: 2.2, close_odds_eff: 2.0, best_user_odds_eff: 2.1, close_user_odds_eff: 2.1, close_fair_odds: 2.05 }),
    row({ odds_eff: 2.2, close_odds_eff: 2.0, close_fair_odds: null })], { now });
  close(S.summary.clv, 0.1); assert.strictEqual(S.summary.nClv, 2);
  close(S.summary.clvUser, 0); assert.strictEqual(S.summary.nClvUser, 1);      // puuttuva käyttäjän loppukerroin ei ole nolla-CLV
  close(S.summary.clvFair, 2.2 / 2.05 - 1); assert.strictEqual(S.summary.nClvFair, 1);
});
t('API:n paras kerroin erotetaan käyttäjälle saatavasta', () => {
  const S = PS.compute([row({ best_api_odds: 2.3, best_api_book: 'onexbet', best_user_odds: 2.1, n_api_books: 20 }),
    row({ best_api_odds: 2.0, best_api_book: 'pinnacle', best_user_odds: null, n_api_books: 18, availability: { in_user_books: false } })], { now });
  const a = S.apiVsUser;
  assert.strictEqual(a.withApi, 2); assert.strictEqual(a.withUser, 1); assert.strictEqual(a.nBoth, 1); close(a.apiEdgeMedian, 2.3 / 2.1 - 1);
  assert.strictEqual(a.engineBookIsApiOnly, 1); close(a.apiBooksMean, 19); assert.deepStrictEqual(a.bestApiBooks.map(b => b.key), ['onexbet', 'pinnacle']);
});
t('Kulutusennuste ja budjetti', () => {
  const day = i => new Date(Date.UTC(2026, 11, 20) - i * 864e5).toISOString().slice(0, 10);
  const days = []; for (let i = 1; i <= 7; i++) days.push({ day: day(i), caller: 'haku', phase: '6-24h', calls: 400, cost: 500, unknown_cost: 0 });
  days.push({ day: day(0), caller: 'valvonta', phase: 'A<1h', calls: 30, cost: 30, unknown_cost: 2 });
  const u = PS.usage({ days, last: { remaining: 12000 } }, { now: Date.UTC(2026, 11, 20, 12) });
  assert.strictEqual(u.month, 3530); assert.strictEqual(u.daysLeft, 12); close(u.ratePerDay, 500); assert.strictEqual(u.rateDays, 7);
  close(u.projected, 3530 + 6000); close(u.projectedApi, 8000 + 6000); assert.strictEqual(u.status, 'budjetissa'); assert.strictEqual(u.unknownCost, 2);
  assert.strictEqual(PS.usage({ days, last: { remaining: 5000 } }, { now: Date.UTC(2026, 11, 20, 12) }).status, 'ylittyy');
  assert.strictEqual(PS.usage({ days, last: { remaining: 7800 } }, { now: Date.UTC(2026, 11, 20, 12) }).status, 'varaus käytössä');
});
t('Tyhjä aineisto ei kaadu', () => { const S = PS.compute([], { now }); assert.strictEqual(S.summary.n, 0); assert.strictEqual(S.summary.roi, null); });
console.log(`\n${n} testiä ok`);
