"""
Paper tracking: jokainen analyysimoottorin A-luokan ehdotus tallennetaan pysyvästi Supabaseen ennen ottelun alkua,
sille seurataan saman vedonvälittäjän loppukerroin samalta markkinalta (CLV) ja tulos. Ei oikeita panoksia.

Kulku taustahaun jokaisella ajolla (arb_finder.run_once):
  1. Aiemmin epäonnistuneet tallennukset (paikallinen jono arbs.db:ssä) yritetään uudelleen.
  2. Uudet A-ehdotukset: vain jos havaintohetki < ottelun alku. Sama ottelu + markkina + linja + valinta vain kerran
     (tietokannan uniq_key + varmistus sumealla otteluvertailulla eri lähteiden nimille).
  3. Loppukerroin: avoimille ehdotuksille, joiden ottelu ei ole alkanut, tallennetaan saman vedonvälittäjän tuorein
     kerroin samalta markkinalta. Viimeinen ennen alkua tallennettu havainto on loppukerroin (tietokanta estää muutokset alun jälkeen).
  4. Tulos: ottelun jälkeen ESPN/Liiga (sure.settle). Jos tulosta ei löydy 3 vrk:ssa -> 'missing' (ei voitto eikä mitätöity).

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
    """Vedonvälittäjät, joilla käyttäjällä on tili. paper_books asetuksissa; muuten johdetaan haun asetuksista."""
    if cfg.get("paper_books") is not None:
        return set(cfg["paper_books"])
    s = set(cfg.get("allowed_bookmakers") or [])
    s |= {f"kambi_{op}" for op in cfg.get("kambi_operators") or []}
    if cfg.get("veikkaus"):
        s.add("veikkaus")
    return s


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


def record(db, cls, cfg, now, open_rows):
    rows = [r for r in new_rows(cls, cfg, now) if not is_duplicate(r, open_rows)]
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


# ---------------------------------------------------------------- 3: loppukerroin samalta vedonvälittäjältä
def _outcome_name(ev, role):
    return {"H": ev.get("home_team"), "A": ev.get("away_team"), "D": "Draw"}.get(role, role)


def observe_close(row, events, cfg, now):
    """Saman vedonvälittäjän tämänhetkinen kerroin samalta markkinalta (ja terävä marginaaliton hinta). None, jos ei havaintoa."""
    st = valmod._ts(row["commence_time"])
    if not st or now >= st:
        return None
    ev = next((e for e in events if sources.same_event(e, {"home_team": row["home"], "away_team": row["away"], "commence_time": row["commence_time"]}) == 1), None)
    if not ev:
        return None
    name, line, max_age = _outcome_name(ev, row["selection_role"]), _line(row.get("line")), cfg.get("max_odds_age_seconds", 900)

    def market_of(bm):
        for m in bm.get("markets") or []:
            if m["key"] != row["market"]:
                continue
            if line is not None and not any(o.get("point") is not None and abs(float(o["point"]) - line) < 1e-9 for o in m.get("outcomes") or []):
                continue
            upd = valmod._ts(m.get("last_update") or bm.get("last_update"))
            if upd and now - upd > max_age:
                return None                          # vanhentunut: ei kelpaa havainnoksi
            outs = [o for o in m.get("outcomes") or [] if line is None or (o.get("point") is not None and abs(float(o["point"]) - line) < 1e-9)]
            return {o["name"]: float(o["price"]) for o in outs if float(o.get("price") or 0) > 1}
        return None

    bm = next((b for b in ev.get("bookmakers") or [] if b.get("key") == row["book_key"]), None)
    prices = market_of(bm) if bm else None
    if not prices or name not in prices:
        return None
    raw = prices[name]
    c = (cfg.get("commissions") or {}).get(row["book_key"], 0.0)
    fair = []
    for b in ev.get("bookmakers") or []:
        if b.get("key") in valmod.SHARP and b.get("key") not in ("polymarket", "kalshi"):
            pr = market_of(b)
            if pr and name in pr and len(pr) >= 2:
                s = sum(1 / v for v in pr.values())
                if 0.97 <= s <= 1.25:
                    fair.append((1 / pr[name]) / s)
    return {"close_odds": raw, "close_odds_eff": round(1 + (raw - 1) * (1 - c), 4), "close_seen_at": _iso(now),
            "close_fair_odds": round(len(fair) / sum(fair), 4) if fair else None}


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
def run(db, events, cls, cfg, now):
    if not cfg.get("paper_tracking", True):
        return
    if not enabled():
        n = record(db, cls, cfg, now, [])
        print(f"  Paper tracking: Supabase-salaisuudet puuttuvat – {n} A-ehdotusta jonossa (arbs.db)")
        return
    try:
        sent = flush_outbox(db)
    except Exception as e:
        sent = 0
        print(f"  Paper tracking: jonon tallennus epäonnistui ({e})")
    since = _iso(now - 10 * 86400)
    try:
        open_rows = _sb(f"{TABLE}?select=id,uniq_key,home,away,league,commence_time,market,line,selection_role,book_key,close_seen_at,result"
                        f"&result=is.null&commence_time=gte.{urllib.parse.quote(since)}&order=commence_time") or []
    except Exception as e:
        n = record(db, cls, cfg, now, [])   # tietokannan uniq_key estää silti kaksoiskappaleet
        print(f"  Paper tracking: Supabase ei vastaa ({e}) – {n} A-ehdotusta jonossa")
        return
    n = record(db, cls, cfg, now, open_rows)
    try:
        sent += flush_outbox(db)
    except Exception as e:
        print(f"  Paper tracking: tallennus epäonnistui, {n} ehdotusta jäi jonoon ({e})")
    closes = 0
    for r in open_rows:
        c = observe_close(r, events, cfg, now)
        if c:
            try:
                _sb(f"{TABLE}?id=eq.{r['id']}", "PATCH", c, prefer="return=minimal")
                closes += 1
            except Exception as e:
                print(f"  Paper tracking: loppukerroin {r['id']} ({e})")
    settled = 0
    for rid, upd in settle_rows(open_rows, now):
        try:
            _sb(f"{TABLE}?id=eq.{rid}&result=is.null", "PATCH", upd, prefer="return=minimal")
            settled += 1
        except Exception as e:
            print(f"  Paper tracking: tulos {rid} ({e})")
    print(f"  Paper tracking: uusia A-ehdotuksia {n} (tallennettu {sent}), avoimia {len(open_rows)}, loppukerroin päivitetty {closes}, tuloksia {settled}")
