/* Arbitin analyysimoottori: läpinäkyvä, testattava ja tiukka.
   Toimii sekä selaimessa (window.ENGINE) että Nodessa (require) – samaa koodia käyttää historiallinen testi (scripts/backtest.js).

   Periaatteet
   - Todennäköisyydet tulevat vain markkinasta (marginaali poistettu) ja tilastomallista. Kielimalli ei koskaan arvioi niitä.
   - Mallin ja markkinan yhdistelmän paino (w) ja kalibrointi (T) sovitetaan historiallisesti log lossin perusteella (ei tuoton).
   - Jokaiselle kohteelle lasketaan epävarmuus. Suositus edellyttää, että odotusarvo on positiivinen myös epävarmuuden alarajalla.
   - Puuttuva data ei koskaan korvaudu arvauksella: se laskee datan kattavuutta ja estää A-luokan.
   - Luokat: A = vahva ehdokas, B = seurattava, C = ei suositella. Mikään veto ei ole varma. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ENGINE = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var CFG = {
    minEdge: 0.03,          // A: odotusarvo vähintään +3 %
    minEdgeB: 0.01,         // B: vähintään +1 %
    evLowB: -0.03,          // B: alarajan odotusarvo ei saa olla tätä huonompi
    oddsA: [1.3, 6.0],      // A: pitkät kertoimet ovat liian vaihtelevia vahvaksi ehdokkaaksi
    booksA: 5,              // A: vähintään 5 vedonvälittäjää
    covA: 0.75, covB: 0.45, // datan kattavuus
    calibMaxErr: 0.035,     // kalibroinnin suurin sallittu ero (ennuste vs. toteuma) samassa todennäköisyysluokassa
    calibMinN: 150,         // kalibroinnin vähimmäisotos
    staleMin: 45,           // kerroin vanhempi kuin tämä (min) = vanhentumisriski
    kellyFrac: 0.25, kellyMax: 0.02
  };

  var SHARP = { pinnacle: 1, betfair_ex_eu: 1, betfair_ex_uk: 1, betfair_ex_au: 1, matchbook: 1, smarkets: 1, polymarket: 1, kalshi: 1 };

  /* Hinnoittelija ("perhe"): saman kertoimen tuottavat vedonvälittäjät lasketaan yhdeksi riippumattomaksi lähteeksi (hyväksytty 2026-12).
     Kambi: Unibet, Paf ja LeoVegas (suoraan Kambista kambi_ub/_paf/_leo sekä The Odds API:n unibet_- ja leovegas_-alkuiset avaimet).
     Paras pelattava kerroin valitaan edelleen jokaisesta erikseen; perhe vaikuttaa vain markkinan arvioon ja vedonvälittäjien määrään. */
  function family(k) { return /^kambi_|^(unibet|paf|leovegas|leo)(_|$)/.test(String(k)) ? 'kambi' : k; }
  // {avain: {lopputulos: p}} -> {perhe: {lopputulos: p}} (perheen sisällä keskiarvo)
  function byFamily(per, names) {
    var F = {}, out = {};
    Object.keys(per).forEach(function (k) { var f = family(k); (F[f] = F[f] || []).push(per[k]); });
    Object.keys(F).forEach(function (f) { out[f] = {}; names.forEach(function (n) { out[f][n] = mean(F[f].map(function (x) { return x[n]; })); }); });
    return out;
  }

  /* Lajikohtaiset säännöt (hyväksytty 2026-12). Jalkapallon rajat ovat samat kuin aiemmin (CFG), eikä niitä siirretä muihin lajeihin:
     lajilla, jolla ei ole omia historiallisesti validoituja rajoja (aRules), mikään kohde ei voi olla A-luokkaa.
     coverage: lajin omat datan kattavuuden kohteet painoineen (yhteiset kohteet books, sharp, model, calib, history, fresh ovat kaikilla). */
  var SPORT = {
    football: { name: 'Jalkapallo', aRules: true, coverage: [
      ['shots', 1, 'Laukaukset ja vedot maalia kohti mallissa', 'Laukaus- ja maalipaikkadata puuttuu'],
      ['xg', 1, 'xG/xGA mukana', null],
      ['homeaway', 1, 'Koti- ja vierasottelut eroteltu', 'Koti/vieras-jakoa ei saatavilla'],
      ['form', 1, 'Kausi ja viimeisimmät ottelut', 'Kausi- ja muototiedot puuttuvat'],
      ['injuries', 1, 'Loukkaantumiset ja pelikiellot tarkistettu', 'Loukkaantumis- ja pelikieltotietoja ei saatavilla'],
      ['lineups', 1, 'Kokoonpanot vahvistettu', 'Kokoonpanoja ei vielä vahvistettu'],
      ['rest', 1, 'Lepoaika ja otteluruuhka', 'Lepoaikatieto puuttuu']] },
    icehockey: { name: 'Jääkiekko', aRules: false, coverage: [
      ['shots', 1, 'Laukaukset mallissa', 'Laukausdata puuttuu (malli vain maaleista)'],
      ['goalie', 1, 'Aloittava maalivahti tiedossa', 'Aloittavaa maalivahtia ei vahvistettu'],
      ['homeaway', 1, 'Koti- ja vierasottelut eroteltu', 'Koti/vieras-jakoa ei saatavilla'],
      ['form', 1, 'Kausi ja viimeisimmät ottelut', 'Kausi- ja muototiedot puuttuvat'],
      ['injuries', 1, 'Loukkaantumiset tarkistettu', 'Loukkaantumistietoja ei saatavilla'],
      ['rest', 1, 'Lepo ja peräkkäiset pelit', 'Lepoaikatieto puuttuu']] },
    basketball: { name: 'Koripallo', aRules: false, coverage: [
      ['efficiency', 1, 'Hyökkäys- ja puolustustehokkuus sekä pelitahti', 'Tehokkuus- ja pelitahtidata puuttuu'],
      ['injuries', 1, 'Loukkaantumiset tarkistettu', 'Loukkaantumistietoja ei saatavilla'],
      ['lineups', 1, 'Kokoonpanot vahvistettu', 'Kokoonpanoja ei vielä vahvistettu'],
      ['homeaway', 1, 'Koti- ja vierasottelut eroteltu', 'Koti/vieras-jakoa ei saatavilla'],
      ['rest', 1, 'Lepo ja peräkkäiset pelit', 'Lepoaikatieto puuttuu']] },
    tennis: { name: 'Tennis', aRules: false, coverage: [
      ['surface', 1, 'Alustakohtainen taso', 'Alustakohtaista dataa ei ole'],
      ['serve', 1, 'Syöttö- ja palautustilastot', 'Syöttö- ja palautustilastot puuttuvat'],
      ['form', 1, 'Viimeisimmät ottelut', 'Viimeaikaiset ottelut puuttuvat']] },
    americanfootball: { name: 'Amerikkalainen jalkapallo', aRules: false, coverage: [
      ['efficiency', 1, 'Hyökkäys- ja puolustustehokkuus', 'Tehokkuusdata puuttuu'],
      ['qb', 1, 'Pelinrakentaja vahvistettu', 'Pelinrakentajan tilaa ei vahvistettu'],
      ['injuries', 1, 'Loukkaantumiset tarkistettu', 'Loukkaantumistietoja ei saatavilla']] },
    baseball: { name: 'Baseball', aRules: false, coverage: [
      ['pitcher', 1, 'Aloittavat syöttäjät tiedossa', 'Aloittavia syöttäjiä ei vahvistettu'],
      ['form', 1, 'Kausi ja viimeisimmät ottelut', 'Kausi- ja muototiedot puuttuvat']] },
    other: { name: 'Muu laji', aRules: false, coverage: [] }
  };
  function sportOf(s) {
    s = String(s || '').toLowerCase();
    if (!s || /^(football|soccer|jalkapallo)$/.test(s)) return 'football';
    if (/american|nfl|ncaaf/.test(s)) return 'americanfootball';
    if (/soccer|football|jalkapallo/.test(s)) return 'football';     // ennen jääkiekkoa: "Veikkausliiga" on jalkapalloa
    if (/hockey|jääkiekko|jaakiekko|nhl|liiga|shl/.test(s)) return 'icehockey';
    if (/basket|koripallo|nba|euroleague/.test(s)) return 'basketball';
    if (/tennis|atp|wta/.test(s)) return 'tennis';
    if (/baseball|mlb/.test(s)) return 'baseball';
    return 'other';
  }

  function sum(a) { var s = 0; for (var i = 0; i < a.length; i++) s += a[i]; return s; }
  function mean(a) { return a.length ? sum(a) / a.length : null; }
  function sd(a) { if (a.length < 2) return 0; var m = mean(a), s = 0; a.forEach(function (x) { s += (x - m) * (x - m); }); return Math.sqrt(s / (a.length - 1)); }
  function median(a) { a = a.slice().sort(function (x, y) { return x - y; }); var n = a.length; return !n ? null : n % 2 ? a[(n - 1) / 2] : (a[n / 2 - 1] + a[n / 2]) / 2; }
  function clamp(x, lo, hi) { return Math.max(lo, Math.min(hi, x)); }

  // Marginaalin poisto, power-menetelmä: p_i = (1/o_i)^k, sum p = 1
  function devig(odds) {
    var inv = odds.map(function (o) { return 1 / o; }), s = sum(inv);
    if (!(s > 1)) return inv.map(function (x) { return x / s; });
    var lo = 1, hi = 3;
    for (var i = 0; i < 40; i++) { var k = (lo + hi) / 2, t = 0; inv.forEach(function (x) { t += Math.pow(x, k); }); if (t > 1) lo = k; else hi = k; }
    var kk = (lo + hi) / 2, p = inv.map(function (x) { return Math.pow(x, kk); }), tt = sum(p);
    return p.map(function (x) { return x / tt; });
  }
  // Logaritminen pooling: p ∝ pModel^w · pMarket^(1-w), kalibrointi p ∝ p^T
  function pool(pm, pk, w, T) {
    T = T || 1;
    var z = pk.map(function (x, i) { return (pm && pm[i] > 0 ? w * Math.log(pm[i]) : 0) + (pm ? 1 - w : 1) * Math.log(Math.max(1e-9, x)); });
    var e = z.map(function (v) { return Math.exp(T * v); }), s = sum(e);
    return e.map(function (v) { return v / s; });
  }

  /* Markkina yhdestä vetoryhmästä: books = { key: { title, outs: { name: { raw, eff } }, upd } }
     Palauttaa marginaalista puhdistetut todennäköisyydet: terävien (Pinnacle, pörssit) keskiarvo, muuten kaikkien mediaani. */
  function market(books, names) {
    var per = {}, sharpK = [], allK = [];
    Object.keys(books).forEach(function (k) {
      var b = books[k]; if (!names.every(function (n) { return b.outs[n] && b.outs[n].raw > 1; })) return;
      var odds = names.map(function (n) { return b.outs[n].raw; }), s = sum(odds.map(function (o) { return 1 / o; }));
      if (s < 0.97 || s > 1.25) return;                          // epäuskottava kate = virheellinen data
      var p = devig(odds); per[k] = {}; names.forEach(function (n, i) { per[k][n] = p[i]; });
      allK.push(k); if (SHARP[k] || b.sharp) sharpK.push(k);
    });
    if (!allK.length) return null;
    // konsensus ja hajonta riippumattomista hinnoittelijoista (Kambin operaattorit = yksi)
    var fam = byFamily(per, names), allF = Object.keys(fam);
    var p = {}, t = 0;
    names.forEach(function (n) {
      p[n] = sharpK.length ? mean(sharpK.map(function (k) { return per[k][n]; })) : median(allF.map(function (f) { return fam[f][n]; })); t += p[n];
    });
    names.forEach(function (n) { p[n] /= t; });
    var disp = {};
    names.forEach(function (n) { disp[n] = sd(allF.map(function (f) { return fam[f][n]; })); });
    return { p: p, per: per, sharpK: sharpK, allK: allK, allF: allF, disp: disp };
  }

  // Historiallinen suorituskyky samassa todennäköisyysluokassa (backtestin taulukko)
  function binOf(bins, p) {
    if (!bins || !bins.length) return null;
    for (var i = 0; i < bins.length; i++) if (p >= bins[i].lo && p < bins[i].hi) return bins[i];
    return null;
  }

  /* Yhden vetoryhmän (esim. 1X2) arvio. Syöte:
     {
       names: [..lopputulokset..], labels: {name: 'teksti'},
       books, now, start,
       model: { probs: {name: p} | null, src, validated, games, notes },
       params: { w, T, bins, classes, validated }      // backtestin sovittamat, tämän lajin ja markkinan
       sportName, coverage: { key: true/false/null, ... }   // kutsuja kertoo, mikä data on saatavilla
       hist: [{ t, f: {name: p} }],                     // kerroinhistoria (marginaaliton markkina) tältä laitteelta
       sideOf: name -> 'H' | 'A' | 'D' | null,
       ctx: { lineupsPublished, missing: {H: [..], A: [..]}, injuries: {H: n, A: n}, rest: {H: {days, n14}, A: {...}} },
       exclude: [bookKeys]   // ei pelattavissa (esim. viitteet)
     } */
  function evaluate(I) {
    var names = I.names, now = I.now || Date.now(), P = I.params || {};
    var M = market(I.books, names); if (!M) return null;
    var pk = names.map(function (n) { return M.p[n]; });
    var mp = I.model && I.model.probs && names.every(function (n) { return I.model.probs[n] > 0; }) ? names.map(function (n) { return I.model.probs[n]; }) : null;
    if (mp) { var ts = sum(mp); mp = mp.map(function (x) { return x / ts; }); }
    var w = mp ? (P.w != null ? P.w : 0.1) : 0;
    var pf = pool(mp, pk, w, P.T || 1);
    var nBooks = I.nBooks || M.allF.length, sharp = M.sharpK.length > 0;
    var sp = sportOf(I.sport), SR = SPORT[sp];

    // kerroinhistoria: volatiliteetti ja liike
    var H = (I.hist || []).filter(function (x) { return x && x.f; });

    return names.map(function (n, i) {
      var p = pf[i], pMkt = pk[i], pMod = mp ? mp[i] : null, side = I.sideOf ? I.sideOf(n) : null;
      // paras pelattava kerroin (komissio huomioitu eff:ssä)
      var cands = [];
      Object.keys(I.books).forEach(function (k) {
        if ((I.exclude || []).indexOf(k) >= 0) return;
        var o = I.books[k].outs[n]; if (o && o.raw > 1) cands.push({ key: k, title: I.books[k].title || k, raw: o.raw, eff: o.eff || o.raw, upd: I.books[k].upd || null });
      });
      cands.sort(function (a, b) { return b.eff - a.eff; });
      var best = cands[0] || null, second = cands[1] || null;
      if (!best) return null;

      // ---- epävarmuus ----
      var bin = binOf(P.bins, p);
      var calibErr = bin && bin.n ? Math.abs(bin.obs - bin.pred) : null;
      var sdMkt = sharp ? Math.max(0.008, (M.disp[n] || 0) * 0.35) : Math.max(0.02, (M.disp[n] || 0) * 0.6);
      var sdMod = pMod != null ? Math.abs(pMod - pMkt) * Math.max(w, 0.1) : 0;
      var sdCal = bin && bin.n ? Math.sqrt(Math.pow(calibErr, 2) * 0.5 + p * (1 - p) / bin.n) : 0.02;
      var hv = H.map(function (x) { return x.f[n]; }).filter(function (x) { return x > 0; });
      var vol = hv.length >= 3 ? sd(hv) : null;
      var sdVol = vol ? vol * 0.5 : 0;
      var ageMin = best.upd ? (now - best.upd) / 60000 : null;
      var stale = ageMin != null && ageMin > CFG.staleMin;
      var s = Math.sqrt(sdMkt * sdMkt + sdMod * sdMod + sdCal * sdCal + sdVol * sdVol + (stale ? 0.0001 : 0));
      var pLow = clamp(p - s, 0.001, 0.999), pHigh = clamp(p + s, 0.001, 0.999);
      var ev = p * best.eff - 1, evLow = pLow * best.eff - 1, evMkt = pMkt * best.eff - 1;
      var fair = 1 / p, cutoff = (1 + CFG.minEdge) / p;      // tätä pienemmällä kertoimella ei enää kiinnostava

      // ---- datan kattavuus ----
      var C = I.coverage || {};
      var items = [
        { k: 'books', w: 2, ok: nBooks >= CFG.booksA, label: 'Kertoimet ' + nBooks + ' vedonvälittäjältä' + (nBooks < CFG.booksA ? ' (alle ' + CFG.booksA + ')' : '') },
        { k: 'sharp', w: 2, ok: sharp, label: sharp ? 'Terävä viite (' + M.sharpK.map(function (k) { return I.books[k].title || k; }).join(', ') + ')' : 'Ei terävää viitettä (Pinnacle/pörssi)' },
        { k: 'model', w: 2, ok: pMod != null, label: pMod != null ? 'Tilastomalli: ' + (I.model.src || '') : 'Ei tilastomallia tälle ottelulle' },
        { k: 'calib', w: 2, ok: !!(P.validated && bin && bin.n >= CFG.calibMinN && calibErr <= CFG.calibMaxErr), label: P.validated ? (bin && bin.n ? 'Kalibrointi: ' + bin.n + ' vastaavaa ennustetta, ennuste ' + Math.round(bin.pred * 100) + ' % / toteuma ' + Math.round(bin.obs * 100) + ' %' : 'Kalibrointia ei tälle todennäköisyysluokalle') : 'Kalibrointia ei ole testattu tällä lajilla/markkinalla' },
      ].concat(SR.coverage.map(function (c) {
        var ok = C[c[0]] === true, no = c[3];
        if (c[0] === 'xg' && !ok) no = 'xG/xGA ei saatavilla (korvattu ' + (C.shots ? 'vedoilla maalia kohti' : 'maaleilla') + ')';
        return { k: c[0], w: c[1], ok: ok, label: ok ? c[2] + (c[0] === 'rest' && C.restNote ? ' (' + C.restNote + ')' : '') : no };
      })).concat([
        { k: 'history', w: 1, ok: hv.length >= 3, label: hv.length >= 3 ? 'Kerroinhistoria ' + hv.length + ' havaintoa' : 'Kerroinhistoriaa ei vielä kertynyt' },
        { k: 'fresh', w: 1, ok: !stale, label: ageMin == null ? 'Kertoimen ikä tuntematon' : stale ? 'Kerroin ' + Math.round(ageMin) + ' min vanha' : 'Kertoimet tuoreita' }
      ]);
      if (ageMin == null) items[items.length - 1].ok = true;
      var tw = 0, ow = 0; items.forEach(function (x) { tw += x.w; if (x.ok) ow += x.w; });
      var coverage = ow / tw;

      // ---- riskit ----
      var flags = [];
      function flag(sev, k, text) { flags.push({ sev: sev, k: k, text: text }); }
      if (!sharp) flag('major', 'no_sharp', 'Ei terävää viitekerrointa – markkinan arvio on epävarmempi');
      if (best.raw > CFG.oddsA[1]) flag('major', 'longshot', 'Pitkä kerroin (' + best.raw.toFixed(2) + '): suuri vaihtelu');
      if (best.raw < CFG.oddsA[0]) flag('minor', 'short', 'Lyhyt kerroin: pieni virhe todennäköisyydessä kumoaa edun');
      // historiallinen testi (flagStudy): mallin erimielisyys ei heikennä CLV:tä, joten se on tieto eikä A-luokan este
      if (pMod != null && pMod < pMkt - 0.05) flag('minor', 'model_against', 'Tilastomalli arvioi lopputuloksen ' + Math.round((pMkt - pMod) * 100) + ' %-yks. markkinaa epätodennäköisemmäksi');
      if (hv.length >= 2) {
        var d = hv[hv.length - 1] - hv[0];
        if (d <= -0.04) flag('major', 'move_against', 'Markkina liikkunut vastaan: ' + Math.round(hv[0] * 100) + ' % → ' + Math.round(hv[hv.length - 1] * 100) + ' %');
        else if (d <= -0.02) flag('minor', 'move_against', 'Markkina liikkunut hieman vastaan (' + (d * 100).toFixed(1) + ' %-yks.)');
      }
      if (vol != null && vol >= 0.02) flag('minor', 'volatile', 'Markkina heiluu (keskihajonta ' + (vol * 100).toFixed(1) + ' %-yks.)');
      if (stale) flag('major', 'stale', 'Kerroin voi olla vanhentunut (' + Math.round(ageMin) + ' min)');
      if (second && best.raw > second.raw * 1.1) flag('minor', 'outlier', best.title + ' poikkeaa muista selvästi – tarkista kerroin ja panosraja');
      var ctx = I.ctx || {}, opp = side === 'H' ? 'A' : side === 'A' ? 'H' : null;
      var startIn = I.start ? (I.start - now) / 60000 : null;
      if (startIn != null && startIn < 75 && !C.lineups) flag('minor', 'lineup', 'Ottelu alkaa pian, kokoonpanoja ei ole vahvistettu');
      if (side && ctx.missing && ctx.missing[side] && ctx.missing[side].length) flag('major', 'key_absence', 'Avauksesta puuttuu: ' + ctx.missing[side].join(', '));
      if (side === 'D' && ctx.missing && ((ctx.missing.H || []).length || (ctx.missing.A || []).length)) flag('minor', 'key_absence', 'Kokoonpanomuutoksia, vaikutus tasapeliin epäselvä');
      if (side && ctx.injuries && ctx.injuries[side] >= 3) flag('minor', 'injuries', ctx.injuries[side] + ' pelaajaa poissa');
      if (side && ctx.rest && ctx.rest[side] && ctx.rest[side].days != null && ctx.rest[side].days <= 3) flag('minor', 'rest', 'Lyhyt lepo: ' + ctx.rest[side].days + ' pv edellisestä ottelusta');
      var major = flags.filter(function (f) { return f.sev === 'major'; });

      // ---- luokitus ----
      var whyNotA = [];
      if (ev < CFG.minEdge) whyNotA.push('odotusarvo alle +' + Math.round(CFG.minEdge * 100) + ' %');
      if (evLow <= 0) whyNotA.push('etu ei säily epävarmuuden alarajalla');
      if (coverage < CFG.covA) whyNotA.push('datan kattavuus ' + Math.round(coverage * 100) + ' %');
      if (!items[3].ok) whyNotA.push('kalibrointia ei ole vahvistettu');
      if (!SR.aRules) whyNotA.push('lajia (' + SR.name.toLowerCase() + ') ei ole validoitu: A-luokan rajoja ei ole asetettu');
      if (nBooks < CFG.booksA) whyNotA.push('liian vähän vedonvälittäjiä');
      if (best.raw < CFG.oddsA[0] || best.raw > CFG.oddsA[1]) whyNotA.push('kerroin rajojen ' + CFG.oddsA[0] + '–' + CFG.oddsA[1] + ' ulkopuolella');
      major.forEach(function (f) { whyNotA.push(f.text.charAt(0).toLowerCase() + f.text.slice(1)); });
      var cls = 'C', whyC = [];
      if (!whyNotA.length) cls = 'A';
      else {
        if (ev < CFG.minEdgeB) whyC.push(ev <= 0 ? 'negatiivinen odotusarvo' : 'odotusarvo liian pieni');
        if (evLow < CFG.evLowB) whyC.push('epävarmuus liian suuri suhteessa etuun');
        if (coverage < CFG.covB) whyC.push('liian vähän dataa');
        if (stale) whyC.push('kerroin vanhentunut');
        if (!whyC.length) cls = 'B';
      }

      // ---- historiallinen suorituskyky ----
      var histPerf = bin && bin.n ? { n: bin.n, pred: bin.pred, obs: bin.obs, bets: bin.bets || 0, roi: bin.roi, clv: bin.clv } : null;
      var classPerf = P.classes && P.classes[cls] ? P.classes[cls] : null;

      // ---- perustelut (deterministiset; AI saa nämä valmiina eikä keksi lukuja) ----
      var pros = [], cons = [];
      if (ev > 0) pros.push('Paras kerroin ' + best.raw.toFixed(2) + ' (' + best.title + ') on yli reilun hinnan ' + fair.toFixed(2));
      if (sharp) pros.push('Markkinan arvio perustuu teräviin kertoimiin (' + M.sharpK.length + ')');
      if (pMod != null && pMod >= pMkt + 0.02) pros.push('Tilastomalli tukee: ' + Math.round(pMod * 100) + ' % vs. markkina ' + Math.round(pMkt * 100) + ' %');
      if (hv.length >= 2 && hv[hv.length - 1] - hv[0] >= 0.02) pros.push('Markkina liikkunut kohteen suuntaan (' + Math.round(hv[0] * 100) + ' % → ' + Math.round(hv[hv.length - 1] * 100) + ' %)');
      if (opp && ctx.rest && ctx.rest[opp] && ctx.rest[opp].days != null && ctx.rest[opp].days <= 3 && !(ctx.rest[side] && ctx.rest[side].days <= 3)) pros.push('Vastustajalla lyhyt lepo (' + ctx.rest[opp].days + ' pv)');
      if (histPerf && histPerf.bets >= 30 && histPerf.clv > 0) pros.push('Vastaavat ennusteet ovat historiassa voittaneet loppukertoimen (CLV +' + (histPerf.clv * 100).toFixed(1) + ' %)');
      flags.forEach(function (f) { cons.push(f.text); });
      if (pMod != null && pMod < pMkt - 0.02 && pMod >= pMkt - 0.05) cons.push('Tilastomalli hieman markkinaa varovaisempi (' + Math.round(pMod * 100) + ' %)');
      if (evLow <= 0 && ev > 0) cons.push('Epävarmuuden alarajalla (' + Math.round(pLow * 100) + ' %) etu häviää');
      var missing = items.filter(function (x) { return !x.ok; }).map(function (x) { return x.label; });

      var kelly = cls === 'A' ? clamp((pLow * best.eff - 1) / (best.eff - 1) * CFG.kellyFrac, 0, CFG.kellyMax) : 0;

      return {
        name: n, label: (I.labels && I.labels[n]) || n, side: side, cls: cls,
        p: p, pMkt: pMkt, pMod: pMod, w: w, sd: s, pLow: pLow, pHigh: pHigh,
        fair: fair, cutoff: cutoff, best: best, second: second, ev: ev, evLow: evLow, evMkt: evMkt,
        nBooks: nBooks, nListed: M.allK.length, sport: sp, validated: !!(SR.aRules && P.validated), sharp: sharp, coverage: coverage, items: items, flags: flags,
        whyNotA: whyNotA, whyC: whyC, histPerf: histPerf, classPerf: classPerf,
        pros: pros, cons: cons, missing: missing, kelly: kelly, vol: vol, ageMin: ageMin
      };
    }).filter(Boolean);
  }

  var LABEL = { A: 'Vahva ehdokas', B: 'Seurattava', C: 'Ei suositella' };

  // Tiivis tekstimuoto AI:lle ja jakamiseen (kaikki luvut moottorista)
  function brief(r) {
    var pct = function (x) { return x == null ? '–' : (x * 100).toFixed(1) + ' %'; };
    return [
      'Kohde: ' + r.label + ' · luokka ' + r.cls + ' (' + LABEL[r.cls] + ')',
      'Todennäköisyys (lopullinen): ' + pct(r.p) + ' · väli ' + pct(r.pLow) + '–' + pct(r.pHigh),
      'Markkina (marginaaliton): ' + pct(r.pMkt) + ' · tilastomalli: ' + pct(r.pMod) + ' · mallin paino ' + Math.round(r.w * 100) + ' %',
      'Reilu kerroin: ' + r.fair.toFixed(2) + ' · paras: ' + r.best.raw.toFixed(2) + ' (' + r.best.title + ') · ei kiinnostava alle ' + r.cutoff.toFixed(2),
      'EV: ' + (r.ev * 100).toFixed(1) + ' % · EV alarajalla: ' + (r.evLow * 100).toFixed(1) + ' % · datan kattavuus ' + Math.round(r.coverage * 100) + ' %',
      r.histPerf ? 'Historia samassa todennäköisyysluokassa: ' + r.histPerf.n + ' ennustetta, ennuste ' + pct(r.histPerf.pred) + ', toteuma ' + pct(r.histPerf.obs) + (r.histPerf.bets ? ', ' + r.histPerf.bets + ' vetoa, ROI ' + pct(r.histPerf.roi) + ', CLV ' + pct(r.histPerf.clv) : '') : 'Historia: ei testattu vastaavissa ennusteissa',
      'Puolesta: ' + (r.pros.join('; ') || '–'),
      'Vastaan: ' + (r.cons.join('; ') || '–'),
      'Puuttuu: ' + (r.missing.join('; ') || '–'),
      r.cls !== 'A' ? 'Miksi ei A: ' + r.whyNotA.join('; ') : ''
    ].filter(Boolean).join('\n');
  }

  return { CFG: CFG, SHARP: SHARP, SPORT: SPORT, LABEL: LABEL, family: family, byFamily: byFamily, sportOf: sportOf, devig: devig, pool: pool, market: market, evaluate: evaluate, binOf: binOf, brief: brief };
});
