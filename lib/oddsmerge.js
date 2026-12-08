/* Otteluiden yhdistäminen eri lähteistä (The Odds API, Kambi, ...).
   Käytössä sekä selaimessa (window.OddsMerge) että Vercel-funktiossa (require).
   Python-taustahaussa sama logiikka: python/sources.py.

   Sama ottelu tunnistetaan alkamisajasta (±20 min) ja joukkueiden nimistä, jotka
   normalisoidaan (aksentit, FC/AFC/IF/..., välimerkit pois). Yhdistetyn ottelun
   lopputulokset nimetään perustapahtuman (yleensä The Odds API) nimillä, jotta
   arbitraasilaskenta näkee ne samoina lopputuloksina. */
(function (root) {
  var STOP = { fc: 1, afc: 1, cf: 1, sc: 1, ac: 1, fk: 1, bk: 1, "if": 1, ik: 1, hc: 1, the: 1, club: 1, cd: 1, sv: 1, ssc: 1, calcio: 1, hk: 1, jk: 1, "de": 1, "1": 1, cfc: 1, bc: 1, kk: 1 };
  var ALIAS = { "man utd": "manchester united", "man united": "manchester united", "man city": "manchester city", "tottenham": "tottenham hotspur",
    "wolves": "wolverhampton wanderers", "wolverhampton": "wolverhampton wanderers", "nottm forest": "nottingham forest", "brighton": "brighton and hove albion",
    "brighton hove albion": "brighton and hove albion", "newcastle": "newcastle united", "west ham": "west ham united", "leeds": "leeds united",
    "inter": "inter milan", "internazionale": "inter milan", "psg": "paris saint germain", "paris sg": "paris saint germain", "atletico": "atletico madrid",
    "bayern": "bayern munich", "bayern munchen": "bayern munich", "gladbach": "borussia monchengladbach", "dortmund": "borussia dortmund" };

  var MARK = /\b(u1[5-9]|u2[0-3]|women|w|ii|b|reserves?|youth|academy|naiset)\b/g;
  function norm(s) {
    s = String(s || "").toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/&/g, " and ").replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
    s = s.replace(MARK, " ").replace(/\s+/g, " ").trim();   // merkinnät verrataan erikseen (marks)
    if (ALIAS[s]) s = ALIAS[s];
    var t = s.split(" ").filter(function (w) { return w && !STOP[w]; });
    s = t.join(" ") || s;
    return ALIAS[s] || s;
  }
  function marks(s) { return (String(s || "").toLowerCase().match(MARK) || []).sort().join(","); }
  function sim(a, b) {
    if (marks(a) !== marks(b)) return 0;   // esim. "Man Utd U19" ≠ "Man Utd", "Arsenal W" ≠ "Arsenal"
    var x = norm(a), y = norm(b);
    if (!x || !y) return 0;
    if (x === y) return 1;
    if (x.indexOf(y) === 0 || y.indexOf(x) === 0) return 0.9;
    if (x.indexOf(y) >= 0 || y.indexOf(x) >= 0) return 0.8;
    var A = x.split(" "), B = y.split(" "), inter = 0;
    A.forEach(function (w) { if (B.indexOf(w) >= 0 || B.some(function (v) { return v.length > 3 && w.length > 3 && (v.indexOf(w) === 0 || w.indexOf(v) === 0); })) inter++; });
    return inter / Math.max(A.length, B.length);
  }
  /* Palauttaa 0 (ei sama), 1 (sama, sama järjestys) tai -1 (sama, koti/vieras vaihtunut).
     Ennustemarkkinoiden tapahtumat (loose) sallivat ±18 h ja vaihtuneen järjestyksen,
     koska niiden aloitusaika on epätarkka ja järjestys voi poiketa. */
  function sameEvent(a, b) {
    var ta = Date.parse(a.commence_time), tb = Date.parse(b.commence_time);
    var loose = a.loose || b.loose;
    if (!ta || !tb || Math.abs(ta - tb) > (loose ? 18 * 3600e3 : 20 * 60000)) return 0;
    var th = loose ? 0.7 : 0.6;
    if (sim(a.home_team, b.home_team) >= th && sim(a.away_team, b.away_team) >= th) return 1;
    if (loose && sim(a.home_team, b.away_team) >= th && sim(a.away_team, b.home_team) >= th) return -1;
    return 0;
  }
  function renameOutcomes(ev, home, away, dir) {
    var h = dir === -1 ? away : home, w = dir === -1 ? home : away;
    (ev.bookmakers || []).forEach(function (bm) {
      (bm.markets || []).forEach(function (m) {
        (m.outcomes || []).forEach(function (o) {
          if (o.name === ev.home_team) o.name = h;
          else if (o.name === ev.away_team) o.name = w;
        });
        // tasoitus ilmoitetaan kotijoukkueen näkökulmasta: järjestyksen vaihtuessa merkki säilyy joukkueella
      });
    });
  }
  /* base: tapahtumat, joiden nimet ovat "oikeat"; extra: lisälähde. Palauttaa uuden listan.
     Yhdistetyt lisäävät vedonvälittäjänsä perustapahtumaan; yhdistämättömät jäävät omiksi. */
  function merge(base, extra) {
    var out = base.map(function (e) { return Object.assign({}, e, { bookmakers: (e.bookmakers || []).slice() }); });
    var matched = 0;
    (extra || []).forEach(function (x) {
      var hit = null, dir = 0;
      for (var i = 0; i < out.length; i++) { dir = sameEvent(out[i], x); if (dir) { hit = out[i]; break; } }
      if (hit) {
        var copy = JSON.parse(JSON.stringify(x));
        renameOutcomes(copy, hit.home_team, hit.away_team, dir);
        copy.bookmakers.forEach(function (bm) {
          if (!hit.bookmakers.some(function (b) { return b.key === bm.key; })) hit.bookmakers.push(bm);
        });
        hit.sources = (hit.sources || 1) + 1;
        matched++;
      } else if (!x.loose) out.push(x);   // pelkkä ennustemarkkina ilman vedonvälittäjiä ei kiinnosta
    });
    out.matched = matched;
    return out;
  }
  var api = { norm: norm, sim: sim, sameEvent: sameEvent, merge: merge };
  if (typeof module !== "undefined" && module.exports) module.exports = api; else root.OddsMerge = api;
})(typeof self !== "undefined" ? self : this);
