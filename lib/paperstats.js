/* Paper tracking -seurannan tilastot (hallintanäkymä index.html:ssä, testit scripts/paperstats.test.js).
   Syöte: arbit_paper-rivit (supabase/paper.sql, funktio arbit_paper_list).

   Säännöt
   - ROI lasketaan vain ratkenneista (won/lost). void = panos palautettu (raportoidaan erikseen).
     'missing' (tulosta ei löytynyt) ja ratkaisemattomat EIVÄT ole onnistuneita havaintoja: ne näytetään puuttuvina.
   - Vertailuhinta EI ole varmistettu sulkeutumishetken kerroin (closing odds), vaan VIIMEISIN HAVAITTU KERROIN ENNEN ALKUA:
     saman vedonvälittäjän viimeisin havainto samalta markkinalta, havaittu enintään LAST_OBS_MAX_MIN min ennen ottelun alkua.
     Havaintoaika tallennetaan (close_*_seen_at). Kerroin on voinut muuttua havainnon ja alun välillä; sitä ei voida tarkistaa.
     Kauempana alusta tehty havainto ei kelpaa vertailuhinnaksi: CLV puuttuu ja rivi raportoidaan puuttuvana (ei nolla).
   - CLV kolmella tavalla (komissio huomioitu):
       clv      moottorin valitseman välittäjän kerroin / saman välittäjän viimeisin havaittu kerroin − 1      (close_odds_eff, close_seen_at)
       clvUser  paras käyttäjälle saatava kerroin / saman välittäjän viimeisin havaittu kerroin − 1         (close_user_odds_eff, close_user_seen_at)
       clvFair  moottorin kerroin / terävien marginaaliton hinta viimeisimmästä havainnosta − 1            (close_fair_odds, close_fair_seen_at)
   - API vs. käyttäjä: The Odds API:n paras kerroin EI ole käyttäjälle saatavilla vain siksi, että se on API:ssa.
   - Brier ja log loss: valitun lopputuloksen todennäköisyys p vs. toteuma (binäärinen), vain won/lost.
   - Mitään ei kutsuta kannattavaksi: näytön taso kerrotaan luottamusväleinä. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PAPERSTATS = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  var LAST_OBS_MAX_MIN = 15;   // vertailuhinnan havainto enintään 15 min ennen alkua (valvonta hakee 5 min välein + ~2 min ennen alkua)
  var num = function (x) { return x == null || x === '' ? null : +x; };
  var mean = function (a) { return a.length ? a.reduce(function (s, x) { return s + x; }, 0) / a.length : null; };
  var sd = function (a) { var m = mean(a); return a.length > 1 ? Math.sqrt(a.reduce(function (s, x) { return s + (x - m) * (x - m); }, 0) / (a.length - 1)) : null; };
  var ci = function (a) { if (a.length < 2) return [null, null]; var m = mean(a), h = 1.96 * sd(a) / Math.sqrt(a.length); return [m - h, m + h]; };
  function quant(a, q) { var s = a.slice().sort(function (x, y) { return x - y; }); if (!s.length) return null; var i = (s.length - 1) * q, lo = Math.floor(i); return s[lo] + (s[Math.min(s.length - 1, lo + 1)] - s[lo]) * (i - lo); }
  function wilson(k, n) { if (!n) return [null, null]; var z = 1.96, p = k / n, d = 1 + z * z / n, c = (p + z * z / (2 * n)) / d, h = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d; return [c - h, c + h]; }

  // Yhden rivin johdetut arvot
  function derive(r, now) {
    var start = Date.parse(r.commence_time), odds = num(r.odds_eff) || num(r.odds);
    var lead = function (t) { return t ? (start - Date.parse(t)) / 60000 : null; };   // havainnon etäisyys alusta (min)
    var ok = function (m) { return m != null && m >= 0 && m <= LAST_OBS_MAX_MIN; };
    var mE = lead(r.close_seen_at), mU = lead(r.close_user_seen_at), mF = lead(r.close_fair_seen_at);
    var close = ok(mE) ? num(r.close_odds_eff) || num(r.close_odds) : null, fairC = ok(mF) ? num(r.close_fair_odds) : null;
    var res = r.result || null, started = now >= start;
    var bu = num(r.best_user_odds_eff) || num(r.best_user_odds), ba = num(r.best_api_odds);
    var cu = ok(mU) ? num(r.close_user_odds_eff) || num(r.close_user_odds) : null;
    return {
      r: r, start: start, odds: odds, p: num(r.p), pMkt: num(r.p_market), started: started, result: res,
      win: res === 'won' ? 1 : res === 'lost' ? 0 : null,
      profit: res === 'won' ? odds - 1 : res === 'lost' ? -1 : res === 'void' ? 0 : null,
      clv: close ? odds / close - 1 : null,
      clvFair: fairC ? odds / fairC - 1 : null,
      clvUser: bu && cu ? bu / cu - 1 : null,
      bestUser: bu, bestApi: ba, apiEdge: ba && bu ? ba / bu - 1 : null,
      closeMinBefore: mE, userMinBefore: mU, fairMinBefore: mF,
      lastObs: num(r.close_odds_eff) || num(r.close_odds),
      available: r.available === true ? 'kyllä' : r.available === false ? 'ei' : 'tuntematon'
    };
  }

  function summary(D) {
    var dec = D.filter(function (d) { return d.win != null; }), pr = dec.map(function (d) { return d.profit; });
    var clv = D.filter(function (d) { return d.clv != null; }).map(function (d) { return d.clv; });
    var clvF = D.filter(function (d) { return d.clvFair != null; }).map(function (d) { return d.clvFair; });
    var cu = D.filter(function (d) { return d.clvUser != null; }).map(function (d) { return d.clvUser; });
    var roi = mean(pr), rc = ci(pr), cc = ci(clv), wins = dec.filter(function (d) { return d.win; }).length;
    var brier = dec.length ? mean(dec.map(function (d) { return Math.pow(d.p - d.win, 2); })) : null;
    var ll = dec.length ? mean(dec.map(function (d) { var p = Math.min(1 - 1e-9, Math.max(1e-9, d.p)); return -(d.win ? Math.log(p) : Math.log(1 - p)); })) : null;
    var mk = dec.filter(function (d) { return d.pMkt != null; });
    return {
      n: D.length, settled: dec.length, wins: wins, losses: dec.length - wins, voids: D.filter(function (d) { return d.result === 'void'; }).length,
      profit: pr.reduce(function (s, x) { return s + x; }, 0), roi: roi, roiLo: rc[0], roiHi: rc[1],
      hit: dec.length ? wins / dec.length : null, expHit: dec.length ? mean(dec.map(function (d) { return d.p; })) : null,
      nClv: clv.length, clv: mean(clv), clvLo: cc[0], clvHi: cc[1], clvMedian: quant(clv, 0.5), beatClose: clv.length ? clv.filter(function (x) { return x > 0; }).length / clv.length : null,
      nClvFair: clvF.length, clvFair: mean(clvF), clvFairLo: ci(clvF)[0], clvFairHi: ci(clvF)[1],
      nClvUser: cu.length, clvUser: mean(cu), clvUserLo: ci(cu)[0], clvUserHi: ci(cu)[1],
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
      noClose: st.filter(function (d) { return d.closeMinBefore == null; }).length,
      staleClose: st.filter(function (d) { return d.closeMinBefore != null && d.clv == null; }).length,
      obsLeadMedian: quant(st.filter(function (d) { return d.closeMinBefore != null; }).map(function (d) { return d.closeMinBefore; }), 0.5),
      obsLeadMax: st.reduce(function (m, d) { return d.closeMinBefore != null && d.closeMinBefore > m ? d.closeMinBefore : m; }, 0) || null,
      noResult: D.filter(function (d) { return d.result === 'missing'; }).length,
      pendingResult: st.filter(function (d) { return d.result == null; }).length,
      notAvailable: D.filter(function (d) { return d.available === 'ei'; }).length,
      availUnknown: D.filter(function (d) { return d.available === 'tuntematon'; }).length,
      lateInsert: D.filter(function (d) { return d.r.inserted_at && Date.parse(d.r.inserted_at) >= d.start; }).length
    };
  }

  // The Odds API -kertoimet vs. käyttäjälle saatavat (suositushetkellä)
  function apiVsUser(D) {
    var both = D.filter(function (d) { return d.apiEdge != null; }).map(function (d) { return d.apiEdge; });
    var nb = D.map(function (d) { return num(d.r.n_api_books); }).filter(function (x) { return x != null; });
    var g = {};
    D.forEach(function (d) { var k = d.r.best_api_book; if (k) g[k] = (g[k] || 0) + 1; });
    return {
      n: D.length, withApi: D.filter(function (d) { return d.bestApi != null; }).length, withUser: D.filter(function (d) { return d.bestUser != null; }).length,
      nBoth: both.length, apiEdgeMedian: quant(both, 0.5), apiEdgeMean: mean(both), apiHigher: both.filter(function (x) { return x > 0; }).length,
      engineBookIsApiOnly: D.filter(function (d) { return d.r.availability && d.r.availability.in_user_books === false; }).length,
      apiBooksMean: mean(nb),
      bestApiBooks: Object.keys(g).map(function (k) { return { key: k, n: g[k] }; }).sort(function (a, b) { return b.n - a.n; })
    };
  }

  /* The Odds API -kulutus (arbit_oa_usage_list): kuluva kuukausi, ennuste kuun loppuun ja vertailu budjettiin.
     Kaksi lähdettä:
       kirjattu  = taustahaun ja valvonnan kirjaamat hinnat (x-requests-last). Ei sisällä sovelluksen omia hakuja.
       API-saldo = 20 000 − The Odds API:n ilmoittama jäljellä oleva saldo. Sisältää kaiken (myös sovelluksen haut).
     Päiväkulutus API-saldosta = edellisen päivän pienin saldo − päivän pienin saldo. Tahti = 7 viimeisen täyden päivän keskiarvo
     (tämä päivä ei mukana). Ennuste = nykyinen käyttö + tahti × jäljellä oleva aika (päivän osina). Tila arvioidaan suuremman
     ennusteen mukaan. Oletus: kiintiö nollautuu kuun 1. päivänä (UTC). */
  function usage(u, opts) {
    opts = opts || {};
    var now = new Date(opts.now || Date.now()), quota = opts.quota || 20000, reserve = opts.reserve == null ? 2000 : opts.reserve;
    var ym = now.toISOString().slice(0, 7), today = now.toISOString().slice(0, 10);
    var dim = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate(), left = dim - now.getUTCDate() + 1;
    var leftFrac = (Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) - now.getTime()) / 864e5;
    var days = (u && u.days) || [], perDay = {}, minRem = {}, month = 0, unknown = 0, by = {};
    days.forEach(function (r) {
      var d = String(r.day).slice(0, 10), c = +r.cost || 0;
      perDay[d] = (perDay[d] || 0) + c;
      if (r.min_remaining != null) minRem[d] = minRem[d] == null ? +r.min_remaining : Math.min(minRem[d], +r.min_remaining);
      if (d.slice(0, 7) === ym) {
        month += c; unknown += +r.unknown_cost || 0;
        var k = r.caller + ' · ' + (r.phase || '–'); by[k] = by[k] || { key: k, calls: 0, cost: 0 }; by[k].calls += +r.calls || 0; by[k].cost += c;
      }
    });
    var dayKey = function (i) { return new Date(now.getTime() - i * 864e5).toISOString().slice(0, 10); };
    var last7 = [], api7 = [], rateDays = 0;
    for (var i = 1; i <= 7; i++) {
      var dd = dayKey(i), prev = dayKey(i + 1);
      last7.push(perDay[dd] || 0); if (dd in perDay) rateDays++;
      // saldon pudotus; kuun vaihteessa (saldo nousee) ei käytetä
      if (minRem[dd] != null && minRem[prev] != null && minRem[prev] >= minRem[dd]) api7.push(minRem[prev] - minRem[dd]);
    }
    var rate = mean(last7), rateApi = api7.length ? mean(api7) : null;
    var proj = month + rate * leftFrac;
    var rem = u && u.last ? +u.last.remaining : null;
    var used = rem != null ? quota - rem : null;
    var projApi = used != null ? used + (rateApi != null ? Math.max(rateApi, rate) : rate) * leftFrac : null;
    var worst = Math.max(proj, projApi || 0);
    return {
      month: month, today: perDay[today] || 0, ratePerDay: rate, ratePerDayApi: rateApi, rateDays: rateDays, daysLeft: left, daysLeftFrac: leftFrac,
      projected: proj, remaining: rem, usedApi: used, projectedApi: projApi, unlogged: used != null ? used - month : null,
      quota: quota, reserve: reserve, unknownCost: unknown, worst: worst,
      // tila kuvaa nykytahtia ILMAN harvennusta; taustahaku harventaa itse, joten toteuma jää yleensä ennustetta pienemmäksi
      status: worst > quota ? 'ylittyisi nykytahdilla' : worst > quota - reserve ? 'varaus käytössä nykytahdilla' : 'budjetissa',
      byCallerPhase: Object.keys(by).sort().map(function (k) { return by[k]; })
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
      summary: s, evidence: evidence(s), clvDist: clvDist(D), calibration: calibration(D), missing: missing(D), apiVsUser: apiVsUser(D),
      byLeague: groups(D, function (d) { return d.r.league; }), byMarket: groups(D, function (d) { return d.r.market + (d.r.line != null ? ' ' + (+d.r.line) : ''); }),
      byBook: groups(D, function (d) { return d.r.book_title || d.r.book_key; }), byAvailability: groups(D, function (d) { return d.available; }),
      versions: groups((rows || []).map(function (r) { return derive(r, now); }), function (d) { return d.r.engine_version; }).map(function (g) { return { key: g.key, n: g.n }; }),
      rows: D
    };
  }

  return { compute: compute, derive: derive, usage: usage, LAST_OBS_MAX_MIN: LAST_OBS_MAX_MIN, MIN_CLV_N: MIN_CLV_N, MIN_ROI_N: MIN_ROI_N };
});
