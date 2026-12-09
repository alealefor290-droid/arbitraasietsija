"""
Paper tracking: jokainen analyysimoottorin A-luokan ehdotus tallennetaan pysyvästi Supabaseen ennen ottelun alkua,
sille seurataan saman vedonvälittäjän viimeisin havaittu kerroin ennen alkua samalta markkinalta (CLV:n vertailuhinta) ja tulos. Ei oikeita panoksia.

Kulku taustahaun jokaisella ajolla (arb_finder.run_once):
  1. Aiemmin epäonnistuneet tallennukset (paikallinen jono arbs.db:ssä) yritetään uudelleen.
  2. Uudet A-ehdotukset: vain jos havaintohetki < ottelun alku. Sama ottelu + markkina + linja + valinta vain kerran
     (tietokannan uniq_key + varmistus sumealla otteluvertailulla eri lähteiden nimille).
  3. Viimeisin havaittu kerroin: avoimille ehdotuksille, joiden ottelu ei ole alkanut, tallennetaan saman vedonvälittäjän tuorein
     kerroin samalta markkinalta. Viimeinen ennen alkua tallennettu havainto (havaintoaika close_*_seen_at) on CLV:n vertailuhinta. Se EI ole varmistettu
     sulkeutumishetken kerroin: hinta on voinut muuttua havainnon ja alun välillä (tietokanta estää muutokset alun jälkeen).
  4. Tulos: ottelun jälkeen ESPN/Liiga (sure.settle). Jos tulosta ei löydy 3 vrk:ssa -> 'missing' (ei voitto eikä mitätöity).

Vedonvälittäjät (2026-12): suositushetkellä tallennetaan kaikkien ottelusta saatujen vedonvälittäjien kertoimet (The Odds API eu-alue,
26 välittäjää, sekä Kambi/Veikkaus/Smarkets/Matchbook), The Odds API:n paras kerroin ja käyttäjälle saatavilla oleva paras kerroin
erikseen. API:ssa näkyminen ei tee kertoimesta käyttäjälle saatavaa: saatavuus = vedonvälittäjä käyttäjän listalla JA kerroin tuore.
A-otteluiden kaikkien välittäjien kerroinhistoria tallennetaan tauluun arbit_paper_odds (vain muutokset; sama hinta päivittää
viimeisen havaintoajan). Viimeisin havaittu kerroin kolmella tavalla: moottorin valitsema välittäjä, paras käyttäjälle saatava välittäjä (kumpikin
saman välittäjän omasta hinnasta) ja markkinan terävä marginaaliton hinta. Tiheä seuranta ennen alkua: paper_watch.py (erillinen työnkulku).

Mikään tässä ei muuta moottoria, luokitusta tai ilmoituksia. Virhe ei koskaan estä taustahaun muita osia.
Tietokanta: supabase/paper.sql (ennustekentät muuttumattomia, poisto estetty).
"""
import json
import os
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

import sources
import value as valmod

TABLE = "arbit_paper"
HIST = "arbit_paper_odds"     # vedonvälittäjäkohtainen kerroinhistoria A-otteluille
USAGE = "arbit_oa_usage"      # The Odds API -kutsujen kulutus
WATCH_WORKFLOW = "paper-watch.yml"
NOT_BOOKS = ("polymarket", "kalshi")   # ennustemarkkinat: vertailukohta, ei vedonvälittäjä
LIVE_FETCH = ("kambi_", "veikkaus", "smarkets", "matchbook")   # lähteet, joiden last_update = hakuhetki (suora haku vedonvälittäjältä)
RESULT_GRACE_H = 1.6          # tulosta haetaan aikaisintaan näin monta tuntia alun jälkeen
MISSING_AFTER_S = 3 * 86400   # sen jälkeen tulos = 'missing'


# ---------------------------------------------------------------- Supabase (service-avain, vain taustahaussa)
def _env():
    return os.environ.get("SUPABASE_URL", "").rstrip("/"), os.environ.get("SUPABASE_SERVICE_KEY", "")


def enabled():
    u, k = _env()
    return bool(u and k)


def _sb(path, method="GET", body=None, prefer=None):
    url, key = _env()
    h = {"apikey": key, "Content-Type": "application/json", "Accept": "application/json"}
    if not key.startswith("sb_"):
        h["Authorization"] = f"Bearer {key}"
    if prefer:
        h["Prefer"] = prefer
    req = urllib.request.Request(f"{url}/rest/v1/{path}", method=method, headers=h,
                                 data=json.dumps(body).encode() if body is not None else None)
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            t = r.read().decode()
            return json.loads(t) if t else None
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"HTTP {e.code}: {e.read().decode()[:300]}")


# ---------------------------------------------------------------- apurit
def _iso(ms_or_s):
    t = ms_or_s / 1000 if ms_or_s > 1e11 else ms_or_s
    return datetime.fromtimestamp(t, timezone.utc).isoformat().replace("+00:00", "Z")


def _line(x):
    return None if x is None or x == "None" else float(x)


def uniq_key(home, away, start, market, line, role):
    day = datetime.fromtimestamp(valmod._ts(start), timezone.utc).strftime("%Y-%m-%d")
    return "|".join([day, sources.norm(home), sources.norm(away), market, "" if line is None else "%g" % float(line), role])


def user_books(cfg):
    """Käyttäjän itse valitsemat vedonvälittäjät (joilla hänellä on tili): VAIN asetus paper_books.
    Ei johdeta haun asetuksista (allowed_bookmakers, kambi_operators, veikkaus kertovat mitä haetaan, eivät mihin käyttäjällä on pääsy),
    eikä The Odds API:n eu-alueesta. Tyhjä/puuttuva lista -> saatavuus tuntematon, best_user_* = null (ei arvata)."""
    return {str(k) for k in (cfg.get("paper_books") or []) if k}


def availability(x, cfg):
    """Oliko kerroin oikeasti saatavilla käyttäjälle havaintohetkellä? Palauttaa (available, tiedot). None = ei voitu todeta."""
    books, key = user_books(cfg), x["bookKey"]
    live = key.startswith(LIVE_FETCH)
    max_age = cfg.get("max_odds_age_seconds", 900)
    age = (x["now"] - x["upd"]) / 1000 if x.get("upd") else None
    fresh = True if live else (age is not None and age <= max_age) if age is not None else None
    in_user = (key in books) if books else None
    exchange = key in ("smarkets", "matchbook") or key.startswith("betfair_ex")
    info = {"in_user_books": in_user, "fresh": fresh, "age_s": round(age) if age is not None else None, "age_known": not live,
            "source": "suora haku" if live else "The Odds API", "max_age_s": max_age, "exchange": exchange,
            "stake_limit": None, "note": "panosrajaa ja tilin rajoituksia ei tiedetä"}
    if in_user is None or fresh is None:
        avail = None
    else:
        avail = bool(in_user and fresh)
    return avail, info


def book_source(bm):
    """Mistä kerroin tuli: 'oa' = The Odds API (merkitty haussa), muuten suora haku vedonvälittäjältä/pörssistä."""
    k = bm.get("key") or ""
    if bm.get("_src") == "oa":
        return "oa"
    if k.startswith("kambi_"):
        return "kambi"
    if k in ("veikkaus", "smarkets", "matchbook"):
        return k
    if k in NOT_BOOKS:
        return "ennustemarkkina"
    return "muu"


def _seen(ev, bm, now):
    """Havaintohetki: The Odds API -kertoimille todellinen hakuhetki (välimuistista tullut voi olla vanhempi), muille tämä ajo."""
    if book_source(bm) == "oa" and ev.get("_oa_fetched"):
        return min(float(ev["_oa_fetched"]), now)
    return now


def _role_of(ev, name, market):
    if market in ("totals",):
        return name if name in ("Over", "Under") else None
    if name == ev.get("home_team"):
        return "H"
    if name == ev.get("away_team"):
        return "A"
    if name in ("Draw", "Tasapeli", "X"):
        return "D"
    return None


def _market_prices(bm, market, line):
    """{rooli-nimi: (kerroin, last_update)} yhdeltä vedonvälittäjältä. line=None: ei linjaa."""
    for m in bm.get("markets") or []:
        if m.get("key") != market:
            continue
        outs = [o for o in m.get("outcomes") or [] if line is None or (o.get("point") is not None and abs(float(o["point"]) - line) < 1e-9)]
        if not outs:
            continue
        upd = m.get("last_update") or bm.get("last_update")
        return {o["name"]: float(o["price"]) for o in outs if float(o.get("price") or 0) > 1}, upd
    return None, None


def find_event(row, events):
    sid = row.get("oa_event_id") or row.get("source_event_id")
    if sid:
        ev = next((e for e in events if e.get("id") == sid), None)
        if ev:
            return ev
    return next((e for e in events if sources.same_event(e, {"home_team": row["home"], "away_team": row["away"], "commence_time": row["commence_time"]}) == 1), None)


def snapshot(row, ev, cfg, now):
    """Kaikkien vedonvälittäjien kerroin valitulle valinnalle suositushetkellä + paras API-kerroin + paras käyttäjälle saatava kerroin."""
    books, comm, max_age = user_books(cfg), cfg.get("commissions") or {}, cfg.get("max_odds_age_seconds", 900)
    name, line = _outcome_name(ev, row["selection_role"]), _line(row.get("line"))
    out = []
    for bm in ev.get("bookmakers") or []:
        if bm.get("key") in NOT_BOOKS:
            continue
        prices, upd = _market_prices(bm, row["market"], line)
        if not prices or name not in prices:
            continue
        src, seen = book_source(bm), _seen(ev, bm, now)
        u = valmod._ts(upd) if upd else None
        age = (seen - u) if (u and src == "oa") else 0 if src != "oa" else None
        fresh = age is not None and age <= max_age
        o = prices[name]
        out.append({"k": bm["key"], "t": bm.get("title") or bm["key"], "o": o, "oe": round(1 + (o - 1) * (1 - comm.get(bm["key"], 0.0)), 4),
                    "src": src, "upd": _iso(u) if u else None, "age_s": round(age) if age is not None else None, "fresh": fresh,
                    "user": (bm["key"] in books) if books else None})
    out.sort(key=lambda b: -b["o"])
    api = [b for b in out if b["src"] == "oa" and b["fresh"]]
    usr = sorted([b for b in out if b["user"] and b["fresh"]], key=lambda b: -b["oe"])
    is_oa = bool(ev.get("_oa_fetched")) and bool(ev.get("id"))
    return {
        "oa_event_id": ev.get("id") if is_oa else None, "oa_sport_key": ev.get("sport_key") if is_oa else None,
        "n_api_books": sum(1 for b in out if b["src"] == "oa"),
        "best_api_odds": api[0]["o"] if api else None, "best_api_book": api[0]["k"] if api else None,
        "best_user_odds": usr[0]["o"] if usr else None, "best_user_odds_eff": usr[0]["oe"] if usr else None,
        "best_user_book": usr[0]["k"] if usr else None,
        "books": out,
    }


def enrich(rows, events, cfg, now):
    """Lisää riveille vedonvälittäjien tilannekuvan samasta datasta, josta ehdotus syntyi (ei tulevaa tietoa)."""
    for r in rows:
        ev = find_event(r, events)
        empty = {"oa_event_id": None, "oa_sport_key": None, "n_api_books": 0, "best_api_odds": None, "best_api_book": None,
                 "best_user_odds": None, "best_user_odds_eff": None, "best_user_book": None, "books": []}
        r.update(snapshot(r, ev, cfg, now) if ev else empty)
    return rows


def row_from(x, c, cfg):
    start = x["start"]
    avail, info = availability(x, cfg)
    return {
        "uniq_key": uniq_key(x["home"], x["away"], start, x["market"], x.get("line"), x["role"]),
        "event_key": uniq_key(x["home"], x["away"], start, "", None, "").rsplit("|", 3)[0],
        "source_event_id": x.get("eventId"), "sport_key": x.get("sportKey"), "league": x.get("league"),
        "home": x["home"], "away": x["away"], "commence_time": _iso(valmod._ts(start)),
        "market": x["market"], "line": x.get("line"), "selection": x["name"], "selection_role": x["role"],
        "book_key": x["bookKey"], "book_title": x.get("bookTitle"), "odds": x["raw"], "odds_eff": x["eff"],
        "odds_updated_at": _iso(x["upd"]) if x.get("upd") else None, "logged_at": _iso(x["now"]),
        "cls": c["cls"], "p": c["p"], "p_low": x.get("pLow"), "p_high": x.get("pHigh"), "p_market": x.get("pMkt"), "p_model": x.get("pMod"),
        "fair_odds": c["fair"], "ev": c["ev"], "ev_low": c.get("evLow"), "coverage": c.get("coverage"), "n_books": x.get("nBooks"),
        "sharp_ref": x.get("sharp"), "probs": x.get("probs"), "engine_version": x["engine"], "app_commit": os.environ.get("GITHUB_SHA"),
        "available": avail, "availability": info,
    }


def _outbox(db):
    db.execute("CREATE TABLE IF NOT EXISTS paper_outbox (uniq_key TEXT PRIMARY KEY, row TEXT, t REAL)")
    return db


# ---------------------------------------------------------------- 1–2: tallennus
def new_rows(cls, cfg, now):
    """A-luokan ehdotukset riveiksi. Vain ennen ottelun alkua havaitut. (Puhdas funktio: testattavissa ilman verkkoa.)"""
    out = {}
    for c in (cls or {}).values():
        x = c.get("x")
        if c.get("cls") != "A" or not x:
            continue
        st = valmod._ts(x.get("start"))
        if not st or x["now"] / 1000 >= st or now >= st:
            continue                                  # alkanut: ei tallenneta (ei tulevaa tietoa)
        r = row_from(x, c, cfg)
        out.setdefault(r["uniq_key"], r)              # sama valinta kahdesti samassa ajossa -> ensimmäinen
    return list(out.values())


def is_duplicate(r, open_rows):
    """Sama ottelu (sumea vertailu eri lähteiden nimille ja ±20 min), markkina, linja ja valinta jo tallennettu?"""
    for o in open_rows:
        if o["uniq_key"] == r["uniq_key"]:
            return True
        if o["market"] == r["market"] and o["selection_role"] == r["selection_role"] and _line(o.get("line")) == _line(r.get("line")) \
                and sources.same_event({"home_team": o["home"], "away_team": o["away"], "commence_time": o["commence_time"]},
                                       {"home_team": r["home"], "away_team": r["away"], "commence_time": r["commence_time"]}) == 1:
            return True
    return False


def _insert(rows):
    if rows:
        _sb(f"{TABLE}?on_conflict=uniq_key", "POST", rows, prefer="resolution=ignore-duplicates,return=minimal")


def record(db, cls, cfg, now, open_rows, events=()):
    rows = enrich([r for r in new_rows(cls, cfg, now) if not is_duplicate(r, open_rows)], events or [], cfg, now)
    _outbox(db)
    for r in rows:
        db.execute("INSERT OR IGNORE INTO paper_outbox VALUES (?,?,?)", (r["uniq_key"], json.dumps(r), now))
    db.commit()
    return len(rows)


def flush_outbox(db):
    """Lähettää jonon ja palauttaa tallennettujen määrän. Rivi poistuu jonosta, kun tietokanta on tallentanut tai hylännyt sen
    (hylätty kirjataan lokiin). Verkkovirheessä rivi jää jonoon ja säilyttää alkuperäisen havaintoajan."""
    _outbox(db)
    q = db.execute("SELECT uniq_key, row FROM paper_outbox").fetchall()
    if not q:
        return 0
    try:
        _insert([json.loads(r) for _, r in q])
        done = [k for k, _ in q]
        stored = len(done)
    except RuntimeError:
        # erä hylättiin: yksi kerrallaan, jotta yksi virheellinen rivi ei pysäytä muita.
        # Tietokannan hylkäämä rivi (esim. havainto ottelun alun jälkeen) poistetaan jonosta ja kirjataan lokiin, ei korjata.
        done, stored = [], 0
        for k, r in q:
            try:
                _insert([json.loads(r)])
                done.append(k)
                stored += 1
            except RuntimeError as e:
                if str(e).startswith(("HTTP 400", "HTTP 409", "HTTP 422")):
                    print(f"  Paper tracking: tietokanta hylkäsi rivin {k}: {e}")
                    done.append(k)
    db.executemany("DELETE FROM paper_outbox WHERE uniq_key=?", [(k,) for k in done])
    db.commit()
    return stored


# ---------------------------------------------------------------- 3: viimeisin havaittu kerroin samalta vedonvälittäjältä
def _outcome_name(ev, role):
    return {"H": ev.get("home_team"), "A": ev.get("away_team"), "D": "Draw"}.get(role, role)


def _newer(seen, old):
    return old is None or seen > valmod._ts(old)


def observe_close(row, events, cfg, now):
    """Viimeisimmät havaitut kertoimet ennen alkua kolmella tavalla (kukin vain, jos havainto on uudempi kuin tallennettu ja ennen alkua):
      close_*       moottorin valitseman vedonvälittäjän oma kerroin samalta markkinalta
      close_user_*  suositushetken parhaan käyttäjälle saatavan vedonvälittäjän oma kerroin
      close_fair_*  terävien (Pinnacle, Betfair, Matchbook, Smarkets) marginaaliton hinta
    Vanhentunut kerroin (lähteen päivitysaika yli max_odds_age_seconds havaintohetkestä) ei kelpaa. None, jos ei mitään uutta."""
    st = valmod._ts(row["commence_time"])
    if not st or now >= st:
        return None
    ev = find_event(row, events)
    if not ev:
        return None
    name, line, max_age = _outcome_name(ev, row["selection_role"]), _line(row.get("line")), cfg.get("max_odds_age_seconds", 900)
    comm = cfg.get("commissions") or {}

    def price(bm):
        prices, upd = _market_prices(bm, row["market"], line)
        if not prices:
            return None, None, None
        seen = _seen(ev, bm, now)
        u = valmod._ts(upd) if upd else None
        if u and seen - u > max_age:
            return None, None, None
        return prices, seen, u

    out = {}
    by_key = {b.get("key"): b for b in ev.get("bookmakers") or []}
    for key, pre in ((row.get("book_key"), "close"), (row.get("best_user_book"), "close_user")):
        bm = by_key.get(key) if key else None
        if not bm:
            continue
        prices, seen, _ = price(bm)
        if prices and name in prices and seen < st and _newer(seen, row.get(f"{pre}_seen_at")):
            raw = prices[name]
            out.update({f"{pre}_odds": raw, f"{pre}_odds_eff": round(1 + (raw - 1) * (1 - comm.get(key, 0.0)), 4), f"{pre}_seen_at": _iso(seen)})
    fair, seens = [], []
    for b in ev.get("bookmakers") or []:
        if b.get("key") in valmod.SHARP and b.get("key") not in NOT_BOOKS:
            pr, seen, _ = price(b)
            if pr and name in pr and len(pr) >= 2:
                sm = sum(1 / v for v in pr.values())
                if 0.97 <= sm <= 1.25:
                    fair.append((1 / pr[name]) / sm)
                    seens.append(seen)
    if fair:
        seen = min(seens)   # varovainen: vanhin käytetyistä havainnoista
        if seen < st and _newer(seen, row.get("close_fair_seen_at")):
            out.update({"close_fair_odds": round(len(fair) / sum(fair), 4), "close_fair_seen_at": _iso(seen)})
    return out or None


# ---------------------------------------------------------------- 3b: kerroinhistoria (kaikki vedonvälittäjät, A-ottelut)
def history_rows(rows, events, cfg, now):
    """Kerroinhistorian havainnot avoimille A-otteluille: kaikki vedonvälittäjät, A-rivin markkina ja linja, kaikki valinnat.
    Tietokanta tallentaa vain muutokset (sama hinta -> viimeisen havainnon aika päivittyy)."""
    books = user_books(cfg)
    out, done = [], set()
    for r in rows:
        st = valmod._ts(r["commence_time"])
        if not st or now >= st:
            continue
        line = _line(r.get("line"))
        k = (r["event_key"], r["market"], line)
        if k in done:
            continue
        ev = find_event(r, events)
        if not ev:
            continue
        done.add(k)
        for bm in ev.get("bookmakers") or []:
            if bm.get("key") in NOT_BOOKS:
                continue
            prices, upd = _market_prices(bm, r["market"], line)
            if not prices:
                continue
            seen = _seen(ev, bm, now)
            if seen >= st:
                continue
            for nm, o in prices.items():
                role = _role_of(ev, nm, r["market"])
                if not role:
                    continue
                out.append({"event_key": r["event_key"], "commence_time": r["commence_time"], "oa_event_id": r.get("oa_event_id"),
                            "sport_key": r.get("oa_sport_key") or r.get("sport_key"), "book_key": bm["key"], "book_title": bm.get("title"),
                            "source": book_source(bm), "market": r["market"], "line": line, "selection_role": role, "odds": o,
                            "api_last_update": _iso(valmod._ts(upd)) if upd and valmod._ts(upd) else None,
                            "first_seen_at": _iso(seen), "last_seen_at": _iso(seen), "in_user_books": (bm["key"] in books) if books else None})
    return out


def write_history(hrows):
    n = 0
    for i in range(0, len(hrows), 500):
        part = hrows[i:i + 500]
        _sb(HIST, "POST", part, prefer="return=minimal")
        n += len(part)
    return n


def log_usage(rows):
    """The Odds API -kutsujen kulutus Supabaseen (kuukausiseuranta hallintanäkymässä). Virhe ei estä muuta."""
    rows = [{k: (_iso(v) if k == "at" else v) for k, v in r.items()} for r in rows or []]
    if rows and enabled():
        try:
            _sb(USAGE, "POST", rows, prefer="return=minimal")
        except Exception as e:
            print(f"  Kulutusseuranta: tallennus epäonnistui ({e})")


def dispatch_watch(open_rows, now):
    """Käynnistää erillisen valvontatyönkulun (paper_watch.py), kun A-ottelu (The Odds API -tunnisteella) alkaa 6 h sisällä
    eikä valvonta ole jo käynnissä. Valvonta hakee vain A-otteluiden event ID:t ja markkinat, ei koko taustahakua."""
    if not any(r.get("oa_event_id") and 0 < valmod._ts(r["commence_time"]) - now <= 6 * 3600 for r in open_rows):
        return "ei A-otteluita 6 h sisällä"
    repo, tok = os.environ.get("GITHUB_REPOSITORY"), os.environ.get("GITHUB_TOKEN")
    if not repo or not tok:
        return "ei GitHub-ympäristöä"
    h = {"Authorization": f"Bearer {tok}", "Accept": "application/vnd.github+json", "User-Agent": "arbitraasietsija-ci"}
    base = f"https://api.github.com/repos/{repo}/actions/workflows/{WATCH_WORKFLOW}"
    for st in ("in_progress", "queued"):
        with urllib.request.urlopen(urllib.request.Request(f"{base}/runs?status={st}&per_page=1", headers=h), timeout=15) as r:
            if (json.loads(r.read().decode()).get("total_count") or 0) > 0:
                return "valvonta jo käynnissä"
    ref = os.environ.get("GITHUB_REF_NAME") or "main"
    req = urllib.request.Request(f"{base}/dispatches", method="POST", headers={**h, "Content-Type": "application/json"},
                                 data=json.dumps({"ref": ref}).encode())
    urllib.request.urlopen(req, timeout=15).read()
    return "valvonta käynnistetty"


# ---------------------------------------------------------------- 4: tulos
def settle_rows(rows, now):
    """[(id, {result...})] ottelun jälkeen. Tulosta ei arvata: löytymätön = 'missing'."""
    import sure
    todo = [r for r in rows if not r.get("result") and valmod._ts(r["commence_time"]) and now > valmod._ts(r["commence_time"]) + RESULT_GRACE_H * 3600]
    picks, out = [], []
    for r in todo:
        base = {"home": r["home"], "away": r["away"], "start": r["commence_time"], "league": r.get("league") or "", "result": None, "_id": r["id"]}
        role = r["selection_role"]
        if r["market"] in ("h2h", "h2h_3_way"):
            picks.append({**base, "market": r["market"], "pick": {"H": r["home"], "A": r["away"], "D": "Draw"}.get(role)})
        elif r["market"] == "totals" and r.get("line") is not None:
            picks.append({**base, "key": f"total|ft|{float(r['line']):g}", "sel": "over" if role == "Over" else "under"})
        elif now > valmod._ts(r["commence_time"]) + MISSING_AFTER_S:
            out.append((r["id"], {"result": "missing", "result_note": "markkinan tulosta ei tueta", "settled_at": _iso(now)}))
    if picks:
        try:
            sure.settle(picks, now)
        except Exception as e:
            print(f"  Paper tracking: tulosten haku epäonnistui ({e})")
        for p in picks:
            res = p.get("result")
            if not res:
                continue
            if res == "void" and "ei löytynyt" in (p.get("note") or ""):
                out.append((p["_id"], {"result": "missing", "result_note": p.get("note"), "settled_at": _iso(now)}))
            else:
                out.append((p["_id"], {"result": res, "result_score": p.get("final"), "result_source": p.get("src"), "result_note": p.get("note"), "settled_at": _iso(now)}))
    return out


# ---------------------------------------------------------------- pääfunktio
OPEN_COLS = ("id,uniq_key,event_key,source_event_id,oa_event_id,oa_sport_key,sport_key,home,away,league,commence_time,market,line,"
             "selection_role,book_key,best_user_book,close_seen_at,close_user_seen_at,close_fair_seen_at,result")


def run(db, events, cls, cfg, now):
    if not cfg.get("paper_tracking", True):
        return
    log_usage(cfg.get("_oa_usage"))
    if not enabled():
        n = record(db, cls, cfg, now, [], events)
        print(f"  Paper tracking: Supabase-salaisuudet puuttuvat – {n} A-ehdotusta jonossa (arbs.db)")
        return
    try:
        sent = flush_outbox(db)
    except Exception as e:
        sent = 0
        print(f"  Paper tracking: jonon tallennus epäonnistui ({e})")
    since = _iso(now - 10 * 86400)
    try:
        open_rows = _sb(f"{TABLE}?select={OPEN_COLS}"
                        f"&result=is.null&commence_time=gte.{urllib.parse.quote(since)}&order=commence_time") or []
    except Exception as e:
        n = record(db, cls, cfg, now, [], events)   # tietokannan uniq_key estää silti kaksoiskappaleet
        print(f"  Paper tracking: Supabase ei vastaa ({e}) – {n} A-ehdotusta jonossa")
        return
    n = record(db, cls, cfg, now, open_rows, events)
    try:
        sent += flush_outbox(db)
    except Exception as e:
        print(f"  Paper tracking: tallennus epäonnistui, {n} ehdotusta jäi jonoon ({e})")
    if sent:
        try:   # juuri tallennetut mukaan kerroinhistoriaan ja valvontaan
            open_rows = _sb(f"{TABLE}?select={OPEN_COLS}&result=is.null&commence_time=gte.{urllib.parse.quote(since)}&order=commence_time") or open_rows
        except Exception:
            pass
    hist = 0
    try:
        hist = write_history(history_rows(open_rows, events, cfg, now))
    except Exception as e:
        print(f"  Paper tracking: kerroinhistoria epäonnistui ({e})")
    closes = 0
    for r in open_rows:
        c = observe_close(r, events, cfg, now)
        if c:
            try:
                _sb(f"{TABLE}?id=eq.{r['id']}", "PATCH", c, prefer="return=minimal")
                closes += 1
            except Exception as e:
                print(f"  Paper tracking: viimeisin havaittu kerroin {r['id']} ({e})")
    settled = 0
    for rid, upd in settle_rows(open_rows, now):
        try:
            _sb(f"{TABLE}?id=eq.{rid}&result=is.null", "PATCH", upd, prefer="return=minimal")
            settled += 1
        except Exception as e:
            print(f"  Paper tracking: tulos {rid} ({e})")
    try:
        w = dispatch_watch(open_rows, now)
    except Exception as e:
        w = f"käynnistys epäonnistui ({e})"
    print(f"  Paper tracking: uusia A-ehdotuksia {n} (tallennettu {sent}), avoimia {len(open_rows)}, kerroinhavaintoja {hist}, "
          f"viimeisin havaittu kerroin päivitetty {closes}, tuloksia {settled}, valvonta: {w}")
