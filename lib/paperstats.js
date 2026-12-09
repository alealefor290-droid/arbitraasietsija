/* Paper tracking -seurannan tilastot (hallintanäkymä index.html:ssä, testit scripts/paperstats.test.js).
   Syöte: arbit_paper-rivit (supabase/paper.sql, funktio arbit_paper_list).

   Säännöt
   - ROI lasketaan vain ratkenneista (won/lost). void = panos palautettu (raportoidaan erikseen).
     'missing' (tulosta ei löytynyt) ja ratkaisemattomat EIVÄT ole onnistuneita havaintoja: ne näytetään puuttuvina.
   - CLV = otettu kerroin / saman vedonvälittäjän loppukerroin samalta markkinalta − 1 (komissio huomioitu molemmissa).
     Ilman loppukerrointa CLV puuttuu (ei nolla).
   - Brier ja log loss: valitun lopputuloksen todennäköisyys p vs. toteuma (binäärinen), vain won/lost.
   - Mitään ei kutsuta kannattavaksi: näytön taso kerrotaan luottamusväleinä. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PAPERSTATS = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  var STALE_CLOSE_MIN = 120;   // loppukerroin otettu yli 2 h ennen alkua = vanha (raportoidaan erikseen)
  var num = function (x) { return x == null || x === '' ? null : +x; };
  var mean = function (a) { return a.length ? a.reduce(function (s, x) { return s + x; }, 0) / a.length : null; };
  var sd = function (a) { var m = mean(a); return a.length > 1 ? Math.sqrt(a.reduce(function (s, x) { return s + (x - m) * (x - m); }, 0) / (a.length - 1)) : null; };
  var ci = function (a) { if (a.length < 2) return [null, null]; var m = mean(a), h = 1.96 * sd(a) / Math.sqrt(a.length); return [m - h, m + h]; };
  function quant(a, q) { var s = a.slice().sort(function (x, y) { return x - y; }); if (!s.length) return null; var i = (s.length - 1) * q, lo = Math.floor(i); return s[lo] + (s[Math.min(s.length - 1, lo + 1)] - s[lo]) * (i - lo); }
  function wilson(k, n) { if (!n) return [null, null]; var z = 1.96, p = k / n, d = 1 + z * z / n, c = (p + z * z / (2 * n)) / d, h = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d; return [c - h, c + h]; }

  // Yhden rivin johdetut arvot
  function derive(r, now) {
    var start = Date.parse(r.commence_time), odds = num(r.odds_eff) || num(r.odds), close = num(r.close_odds_eff) || num(r.close_odds), fairC = num(r.close_fair_odds);
    var seen = r.close_seen_at ? Date.parse(r.close_seen_at) : null;
    var res = r.result || null, started = now >= start;
    return {
      r: r, start: start, odds: odds, p: num(r.p), pMkt: num(r.p_market), started: started, result: res,
      win: res === 'won' ? 1 : res === 'lost' ? 0 : null,
      profit: res === 'won' ? odds - 1 : res === 'lost' ? -1 : res === 'void' ? 0 : null,
      clv: close ? odds / close - 1 : null,
      clvFair: fairC ? odds / fairC - 1 : null,
      closeMinBefore: seen ? (start - seen) / 60000 : null,
      available: r.available === true ? 'kyllä' : r.available === false ? 'ei' : 'tuntematon'
    };
  }

  function summary(D) {
    var dec = D.filter(function (d) { return d.win != null; }), pr = dec.map(function (d) { return d.profit; });
    var clv = D.filter(function (d) { return d.clv != null; }).map(function (d) { return d.clv; });
    var clvF = D.filter(function (d) { return d.clvFair != null; }).map(function (d) { return d.clvFair; });
    var roi = mean(pr), rc = ci(pr), cc = ci(clv), wins = dec.filter(function (d) { return d.win; }).length;
    var brier = dec.length ? mean(dec.map(function (d) { return Math.pow(d.p - d.win, 2); })) : null;
    var ll = dec.length ? mean(dec.map(function (d) { var p = Math.min(1 - 1e-9, Math.max(1e-9, d.p)); return -(d.win ? Math.log(p) : Math.log(1 - p)); })) : null;
    var mk = dec.filter(function (d) { return d.pMkt != null; });
    return {
      n: D.length, settled: dec.length, wins: wins, losses: dec.length - wins, voids: D.filter(function (d) { return d.result === 'void'; }).length,
      profit: pr.reduce(function (s, x) { return s + x; }, 0), roi: roi, roiLo: rc[0], roiHi: rc[1],
      hit: dec.length ? wins / dec.length : null, expHit: dec.length ? mean(dec.map(function (d) { return d.p; })) : null,
      nClv: clv.length, clv: mean(clv), clvLo: cc[0], clvHi: cc[1], clvMedian: quant(clv, 0.5), beatClose: clv.length ? clv.filter(function (x) { return x > 0; }).length / clv.length : null,
      nClvFair: clvF.length, clvFair: mean(clvF),
      brier: brier, logloss: ll,
      brierMarket: mk.length ? mean(mk.map(function (d) { return Math.pow(d.pMkt - d.win, 2); })) : null, nMarket: mk.length
    };
  }

  var CLV_BINS = [[-Infinity, -0.1, '< −10 %'], [-0.1, -0.05, '−10…−5 %'], [-0.05, -0.02, '−5…−2 %'], [-0.02, 0, '−2…0 %'], [0, 0.02, '0…+2 %'], [0.02, 0.05, '+2…+5 %'], [0.05, 0.1, '+5…+10 %'], [0.1, Infinity, '> +10 %']];
  function clvDist(D) {
    var v = D.filter(function (d) { return d.clv != null; }).map(function (d) { return d.clv; });
    return { bins: CLV_BINS.map(function (b) { return { label: b[2], n: v.filter(function (x) { return x >= b[0] && x < b[1]; }).length }; }),
      p10: quant(v, 0.1), p25: quant(v, 0.25), median: quant(v, 0.5), p75: quant(v, 0.75), p90: quant(v, 0.9) };
  }

  function calibration(D) {
    var dec = D.filter(function (d) { return d.win != null; }), out = [];
    for (var i = 0; i < 10; i++) {
      var lo = i / 10, hi = (i + 1) / 10, xs = dec.filter(function (d) { return d.p >= lo && (d.p < hi || (i === 9 && d.p <= 1)); });
      if (!xs.length) continue;
      var k = xs.filter(function (d) { return d.win; }).length, w = wilson(k, xs.length);
      out.push({ bin: Math.round(lo * 100) + '–' + Math.round(hi * 100) + ' %', n: xs.length, pred: mean(xs.map(function (d) { return d.p; })), obs: k / xs.length, obsLo: w[0], obsHi: w[1] });
    }
    return out;
  }

  function groups(D, key) {
    var g = {};
    D.forEach(function (d) { var k = key(d) || '–'; (g[k] = g[k] || []).push(d); });
    return Object.keys(g).sort().map(function (k) { return Object.assign({ key: k }, summary(g[k])); });
  }

  // Puuttuvat havainnot: ei koskaan lasketa onnistuneiksi
  function missing(D) {
    var st = D.filter(function (d) { return d.started; });
    return {
      started: st.length, notStarted: D.length - st.length,
      noClose: st.filter(function (d) { return d.clv == null; }).length,
      staleClose: st.filter(function (d) { return d.clv != null && d.closeMinBefore > STALE_CLOSE_MIN; }).length,
      noResult: D.filter(function (d) { return d.result === 'missing'; }).length,
      pendingResult: st.filter(function (d) { return d.result == null; }).length,
      notAvailable: D.filter(function (d) { return d.available === 'ei'; }).length,
      availUnknown: D.filter(function (d) { return d.available === 'tuntematon'; }).length,
      lateInsert: D.filter(function (d) { return d.r.inserted_at && Date.parse(d.r.inserted_at) >= d.start; }).length
    };
  }

  /* Näytön taso – kuvailee luottamusvälit, ei koskaan väitä strategiaa kannattavaksi.
     Raja-arvot ovat ennalta kiinnitettyjä (eivät riipu tuloksista). */
  var MIN_CLV_N = 200, MIN_ROI_N = 1000;
  function evidence(s) {
    var out = [];
    if (s.nClv < MIN_CLV_N) out.push('CLV: ' + s.nClv + '/' + MIN_CLV_N + ' havaintoa – liian vähän johtopäätöksiin.');
    else if (s.clvLo > 0) out.push('CLV: 95 %:n väli kokonaan nollan yläpuolella (' + s.nClv + ' havaintoa). Tämä kertoo hinnoittelusta, ei vielä tuotosta.');
    else if (s.clvHi < 0) out.push('CLV: 95 %:n väli kokonaan nollan alapuolella – ehdotukset häviävät loppukertoimelle.');
    else out.push('CLV: 95 %:n väli sisältää nollan – ei näyttöä suuntaan tai toiseen.');
    if (s.settled < MIN_ROI_N) out.push('ROI: ' + s.settled + '/' + MIN_ROI_N + ' ratkennutta vetoa – ROI on vielä pääosin sattumaa.');
    else if (s.roiLo > 0) out.push('ROI: 95 %:n väli nollan yläpuolella (' + s.settled + ' vetoa). Varmista tulos uudella jaksolla ennen johtopäätöksiä.');
    else out.push('ROI: 95 %:n väli sisältää nollan tai on sen alapuolella – ei näyttöä kannattavuudesta.');
    return out;
  }

  function compute(rows, opts) {
    opts = opts || {};
    var now = opts.now || Date.now();
    var D = (rows || []).map(function (r) { return derive(r, now); });
    if (opts.version) D = D.filter(function (d) { return d.r.engine_version === opts.version; });
    if (opts.availableOnly) D = D.filter(function (d) { return d.available === 'kyllä'; });
    var s = summary(D);
    return {
      summary: s, evidence: evidence(s), clvDist: clvDist(D), calibration: calibration(D), missing: missing(D),
      byLeague: groups(D, function (d) { return d.r.league; }), byMarket: groups(D, function (d) { return d.r.market + (d.r.line != null ? ' ' + (+d.r.line) : ''); }),
      byBook: groups(D, function (d) { return d.r.book_title || d.r.book_key; }), byAvailability: groups(D, function (d) { return d.available; }),
      versions: groups((rows || []).map(function (r) { return derive(r, now); }), function (d) { return d.r.engine_version; }).map(function (g) { return { key: g.key, n: g.n }; }),
      rows: D
    };
  }

  return { compute: compute, derive: derive, STALE_CLOSE_MIN: STALE_CLOSE_MIN, MIN_CLV_N: MIN_CLV_N, MIN_ROI_N: MIN_ROI_N };
});
