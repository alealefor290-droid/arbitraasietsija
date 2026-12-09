#!/usr/bin/env python3
"""
Arbitraasietsijä v2

Hakee kertoimet The Odds API:sta (https://the-odds-api.com) ja etsii arbitraaseja.
Asetukset luetaan config.json-tiedostosta (katso config.example.json).

Käyttö:
  python3 arb_finder.py --demo            # testaa esimerkkidatalla, ei kuluta krediittejä
  python3 arb_finder.py                   # yksi haku config.jsonin asetuksilla
  python3 arb_finder.py --loop            # toista config.jsonin loop_seconds-välein
  python3 arb_finder.py --stats           # tilastot tietokannasta
  python3 arb_finder.py --tg-test         # testaa Telegram-yhteys
  python3 arb_finder.py --bookmakers      # listaa vedonvälittäjät ja niiden avaimet (ilmainen)

Parannukset v1:een:
  * Pörssien (Betfair, Matchbook, Smarkets) komissio vähennetään kertoimista.
  * Vain sallitut vedonvälittäjät (ne joilla sinulla on tili). Haku tehdään
    bookmakers-parametrilla, jolloin et maksa krediittejä turhista sivustoista.
  * Markkinat: 1X2/voittaja (h2h), yli/alle (totals) ja tasoitukset (spreads).
  * Vanhentuneet kertoimet (last_update liian vanha) ja jo alkaneet ottelut ohitetaan.
  * Panokset pyöristetään (esim. täysiin euroihin), ja voitto lasketaan
    pyöristettyjen panosten pahimman lopputuloksen mukaan.
  * Epäilyttävän suuret arbitraasit merkitään – ne ovat yleensä datavirheitä.
  * "Auto"-tila hakee käynnissä olevat sarjat ilmaisella /sports-kutsulla.

Vain Pythonin standardikirjasto.
"""

import argparse
import re
import json
import os
import sqlite3
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import defaultdict

import tips
from datetime import datetime, timezone

API_BASE = "https://api.the-odds-api.com/v4"

DEFAULTS = {
    "api_key": "",
    "sports": ["soccer_epl"],          # tai "auto"
    "auto_sport_groups": ["Soccer", "Ice Hockey", "Basketball", "Tennis"],
    "auto_max_sports": 8,
    "markets": ["h2h"],                # h2h, totals, spreads
    "regions": ["eu"],                 # käytetään vain jos allowed_bookmakers on tyhjä
    "allowed_bookmakers": [],          # esim. ["pinnacle", "unibet_eu", "betfair_ex_eu"]
    "blocked_bookmakers": [],
    "commissions": {                   # osuus voitosta, jonka pörssi ottaa
        "betfair_ex_eu": 0.05,
        "betfair_ex_uk": 0.05,
        "betfair_ex_au": 0.05,
        "matchbook": 0.02,
        "smarkets": 0.02
    },
    "bankroll": 100.0,
    "round_to": 1.0,                   # panosten pyöristys euroina (0 = ei pyöristystä)
    "min_profit_pct": 0.3,
    "suspicious_profit_pct": 8.0,      # tätä suuremmat merkitään epäilyttäviksi
    "max_odds_age_seconds": 600,
    "odds_api_min_interval": 0,        # The Odds API korkeintaan näin usein (s); 7200 = 2 h
    "skip_started": True,
    "loop_seconds": 300,
    "db_path": "arbs.db",
    "value_min_ev": 4.0,               # arvovetoilmoitus, kun odotettu tuotto vähintään tämä %
    "value_max_odds": 10,
    "value_min_books": 4,
    "move_min_pp": 4.0,                # liikehälytys, kun oikea todennäköisyys noussut vähintään näin monta %-yksikköä
    "move_min_ev": 2.0,
    "move_notify_max": 4,
    "boost_min_ev": 0.0,               # voittajavedon buusti ilmoitetaan, kun odotettu tuotto ≥ tämä %
    "boost_min_pct": 20,               # yhdistelmäbuusti ilmoitetaan, kun buusti ≥ tämä %
    "boost_notify_max": 3,
    "props_leagues": [],               # erikoisvedot näistä sarjoista, esim. ["liiga", "nhl", "epl"]
    "props_min_ev_sharp": 3.0,         # arvoveto pörssiä vastaan
    "props_min_ev": 7.0,               # arvoveto pelkkää toista vedonvälittäjää vastaan
    "props_min_arb": 0.8,
    "props_notify_max": 3,
    "value_notify_max": 5,             # enintään näin monta arvovetoilmoitusta per ajo
    "veikkaus": False,                 # Veikkauksen kertoimet (Liiga, NHL, SHL, NBA, suuret jalkapallosarjat)
    "prediction_markets": False,       # Polymarket + Kalshi arvovetojen vertailukohdaksi
    "kambi_operators": [],             # esim. ["ub", "paf"] – ilmainen lisälähde ilman avainta
    "kambi_sports": ["football", "ice_hockey", "basketball", "tennis"],
    "kambi_market": "FI",
    "telegram_token": "",
    "telegram_chat_id": ""
}


# ================================================================ asetukset

def load_config(path):
    cfg = dict(DEFAULTS)
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            user = json.load(f)
        cfg.update(user)
        cfg["commissions"] = {**DEFAULTS["commissions"], **user.get("commissions", {})}
    # ympäristömuuttujat voittavat tiedoston (ettei avaimia tarvitse kirjoittaa tiedostoon)
    cfg["api_key"] = os.environ.get("ODDS_API_KEY", cfg["api_key"])
    cfg["telegram_token"] = os.environ.get("TELEGRAM_TOKEN", cfg["telegram_token"])
    cfg["telegram_chat_id"] = os.environ.get("TELEGRAM_CHAT_ID", cfg["telegram_chat_id"])
    return cfg


# ================================================================ API

LAST_COST = {"last": None}   # viimeisimmän The Odds API -kutsun hinta (x-requests-last)


def api_get(path, params):
    url = f"{API_BASE}{path}?{urllib.parse.urlencode(params)}"
    with urllib.request.urlopen(url, timeout=20) as resp:
        LAST_COST["last"] = resp.headers.get("x-requests-last")
        return json.loads(resp.read().decode()), resp.headers.get("x-requests-remaining")


def resolve_sports(cfg):
    if cfg["sports"] != "auto":
        return cfg["sports"]
    # /sports ei kuluta krediittejä
    sports, _ = api_get("/sports", {"apiKey": cfg["api_key"]})
    chosen = [s["key"] for s in sports
              if s.get("active") and not s.get("has_outrights")
              and s.get("group") in cfg["auto_sport_groups"]]
    return chosen[: cfg["auto_max_sports"]]


def fetch_odds_shared(cfg, sport, markets=None, maxage=None):
    """Ensin sovelluksen jaettu välimuisti (sama haku palvelee sovellusta ja taustahakua), muuten suoraan The Odds API:sta.
    Palauttaa (ottelut, jäljellä, tiedot): tiedot = {fresh: haettiinko nyt, fetched: hakuhetki (s), cost: krediittejä, via}."""
    import sources
    markets = markets or cfg["markets"]
    q = f"&maxage={int(maxage)}&markets={','.join(markets)}" if maxage else ""
    try:
        req = urllib.request.Request(f"{sources.APP_URL}/api/odds?src=oa&sport={sport}{q}", headers={"x-arbit-token": cfg["api_key"], "User-Agent": "arbitraasietsija-ci"})
        with urllib.request.urlopen(req, timeout=25) as r:
            d = json.loads(r.read().decode())
        if not d.get("error"):
            fresh = d.get("fresh")
            fetched = (d.get("fetched") or d.get("updated") or time.time() * 1000) / 1000
            cost = int(d.get("last") or 0) if fresh else 0 if fresh is False else None
            return d.get("events") or [], d.get("remaining"), {"fresh": fresh, "fetched": fetched, "cost": cost, "via": "app"}
    except Exception:
        pass
    ev, rem = fetch_odds({**cfg, "markets": markets}, sport)
    last = LAST_COST.get("last")
    return ev, rem, {"fresh": True, "fetched": time.time(), "cost": int(float(last)) if last not in (None, "") else None, "via": "suora"}


def fetch_odds(cfg, sport):
    params = {
        "apiKey": cfg["api_key"],
        "markets": ",".join(cfg["markets"]),
        "oddsFormat": "decimal",
    }
    if cfg["allowed_bookmakers"]:
        # 10 vedonvälittäjää = 1 "alue" krediittilaskennassa
        # terävät vedonvälittäjät aina mukaan arvovetojen viitteeksi
        sharp = ["pinnacle", "betfair_ex_eu", "matchbook", "smarkets"]
        params["bookmakers"] = ",".join(dict.fromkeys([k for k in cfg["allowed_bookmakers"] if not k.startswith("kambi_")] + sharp))
    else:
        params["regions"] = ",".join(cfg["regions"])
    return api_get(f"/sports/{sport}/odds", params)


def list_bookmakers(cfg):
    """Listaa yhden sarjan vedonvälittäjät kaikilta alueilta. Maksaa 4 krediittiä."""
    sport = cfg["sports"][0] if cfg["sports"] != "auto" else "soccer_epl"
    events, rem = api_get(f"/sports/{sport}/odds", {
        "apiKey": cfg["api_key"], "regions": "eu,uk,us,au", "markets": "h2h"})
    books = {}
    for ev in events:
        for bm in ev.get("bookmakers", []):
            books[bm["key"]] = bm.get("title", bm["key"])
    print(f"Vedonvälittäjät sarjassa {sport} (krediittejä jäljellä {rem}):")
    for k, t in sorted(books.items()):
        print(f"  {k:<24} {t}")


# ================================================================ analyysi

def parse_time(s):
    if not s:
        return None
    return datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()


def effective_odds(price, book_key, commissions):
    c = commissions.get(book_key, 0.0)
    return 1 + (price - 1) * (1 - c)


def collect_prices(ev, cfg, now):
    """
    {(markkina, linja): {lopputulos: (tehollinen, raaka, bm_key, bm_title)}}
    Pitää parhaan *tehollisen* kertoimen jokaiselle lopputulokselle.
    """
    home = ev.get("home_team")
    allowed = set(cfg["allowed_bookmakers"])
    blocked = set(cfg["blocked_bookmakers"])
    best = defaultdict(dict)
    h2h_outcomes = defaultdict(set)   # markkina-avain -> lopputulokset (h2h, h2h_3_way)

    for bm in ev.get("bookmakers", []):
        key = bm["key"]
        if (allowed and key not in allowed) or key in blocked or key in ("polymarket", "kalshi"):
            continue   # ennustemarkkinat ovat vain arvovetojen viitteitä, eivät pelattavia kertoimia
        for m in bm.get("markets", []):
            mkey = m["key"]
            if mkey not in cfg["markets"] and not (mkey == "h2h_3_way" and "h2h" in cfg["markets"]):
                continue
            upd = parse_time(m.get("last_update") or bm.get("last_update"))
            if upd and now - upd > cfg["max_odds_age_seconds"]:
                continue
            for o in m.get("outcomes", []):
                name, price, point = o["name"], float(o["price"]), o.get("point")
                if mkey.startswith("h2h"):
                    h2h_outcomes[mkey].add(name)
                    line = None
                elif mkey == "spreads":
                    # koti -1.5 on vastaveto vieraalle +1.5 -> sama ryhmä
                    line = point if name == home else -point
                else:
                    line = point
                eff = effective_odds(price, key, cfg["commissions"])
                cur = best[(mkey, line)].get(name)
                if cur is None or eff > cur[0]:
                    best[(mkey, line)][name] = (eff, price, key, bm.get("title", key))
    return best, h2h_outcomes


def round_stakes(outcomes, bankroll, round_to):
    inv = {n: 1 / v[0] for n, v in outcomes.items()}
    s = sum(inv.values())
    ideal = {n: bankroll * inv[n] / s for n in outcomes}
    if round_to and round_to > 0:
        st = {n: max(round_to, round(x / round_to) * round_to) for n, x in ideal.items()}
    else:
        st = ideal
    total = sum(st.values())
    worst = min(st[n] * outcomes[n][0] for n in outcomes) - total
    return st, total, worst


def find_arbs(events, cfg, now):
    arbs = []
    for ev in events:
        start = parse_time(ev.get("commence_time"))
        if cfg["skip_started"] and start and start <= now:
            continue
        home, away = ev.get("home_team"), ev.get("away_team")
        best, h2h_outcomes = collect_prices(ev, cfg, now)

        for (mkey, line), outs in best.items():
            if mkey.startswith("h2h"):
                required = h2h_outcomes[mkey]
            elif mkey == "totals":
                required = {"Over", "Under"}
            else:
                required = {home, away}
            if set(outs) != required or len(outs) < 2:
                continue
            # kaikki lopputulokset samalta sivustolta = ei arbitraasi vaan oma virhe/bonus
            if len({v[2] for v in outs.values()}) < 2:
                continue
            inv_sum = sum(1 / v[0] for v in outs.values())
            if inv_sum >= 1:
                continue
            profit_pct = (1 / inv_sum - 1) * 100
            stakes, total, worst = round_stakes(outs, cfg["bankroll"], cfg["round_to"])
            worst_pct = worst / total * 100
            if worst_pct < cfg["min_profit_pct"]:
                continue
            market_label = {"h2h": "Voittaja", "h2h_3_way": "1X2 varsinainen peliaika", "totals": "Yli/alle", "spreads": "Tasoitus"}.get(mkey, mkey)
            if line is not None:
                market_label += f" {line:+g}" if mkey == "spreads" else f" {line:g}"
            books = ",".join(f"{n}@{v[2]}" for n, v in sorted(outs.items()))
            arbs.append({
                "key": f"{ev.get('id', home + away)}|{mkey}|{line}|{books}",
                "event": f"{home} – {away}",
                "sport": ev.get("sport_title", ev.get("sport_key")),
                "start": ev.get("commence_time"),
                "market": market_label,
                "outcomes": outs,
                "profit_pct": profit_pct,
                "stakes": stakes,
                "total": total,
                "worst_profit": worst,
                "worst_pct": worst_pct,
                "suspicious": profit_pct >= cfg["suspicious_profit_pct"],
            })
    return sorted(arbs, key=lambda a: -a["worst_pct"])


# ================================================================ tietokanta

def open_db(path):
    db = sqlite3.connect(path)
    db.execute("""
        CREATE TABLE IF NOT EXISTS arbs (
            key TEXT PRIMARY KEY, event TEXT, sport TEXT, market TEXT, start TEXT,
            first_seen REAL, last_seen REAL, closed_at REAL,
            first_profit REAL, max_profit REAL, last_profit REAL, outcomes TEXT
        )""")
    db.commit()
    return db


def sync_db(db, arbs, now):
    new, seen = [], set()
    for a in arbs:
        seen.add(a["key"])
        outs = json.dumps({n: [v[1], v[3]] for n, v in a["outcomes"].items()}, ensure_ascii=False)
        p = a["worst_pct"]
        row = db.execute("SELECT closed_at FROM arbs WHERE key=?", (a["key"],)).fetchone()
        if row is None or row[0] is not None:
            db.execute("""INSERT OR REPLACE INTO arbs VALUES (?,?,?,?,?,?,?,NULL,?,?,?,?)""",
                       (a["key"], a["event"], a["sport"], a["market"], a["start"],
                        now, now, p, p, p, outs))
            new.append(a)
        else:
            db.execute("""UPDATE arbs SET last_seen=?, last_profit=?, max_profit=MAX(max_profit,?),
                          outcomes=? WHERE key=?""", (now, p, p, outs, a["key"]))
    open_keys = [r[0] for r in db.execute("SELECT key FROM arbs WHERE closed_at IS NULL")]
    closed = [k for k in open_keys if k not in seen]
    db.executemany("UPDATE arbs SET closed_at=? WHERE key=?", [(now, k) for k in closed])
    db.commit()
    return new, len(closed)


def oa_allowed(db, cfg, now):
    """The Odds API -haku korkeintaan odds_api_min_interval sekunnin välein (muut lähteet ovat ilmaisia)."""
    gap = cfg.get("odds_api_min_interval", 0)
    db.execute("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v REAL)")
    row = db.execute("SELECT v FROM meta WHERE k='oa_last'").fetchone()
    if row and now - row[0] < gap - 120:
        return False
    db.execute("INSERT OR REPLACE INTO meta VALUES ('oa_last', ?)", (now,))
    db.commit()
    return True


# ---- The Odds API: ilmaisen kiintiön (500 krediittiä/kk) kohdistus ----
# Haetaan sarja vain, kun sen ottelu alkaa pian (silloin arvoa on eniten ja Pinnaclen hinta on tarkimmillaan).
OA_SPORTS = {"epl": "soccer_epl", "laliga": "soccer_spain_la_liga", "bundesliga": "soccer_germany_bundesliga", "seriea": "soccer_italy_serie_a",
             "ligue1": "soccer_france_ligue_one", "ucl": "soccer_uefa_champs_league", "uel": "soccer_uefa_europa_league",
             "nhl": "icehockey_nhl", "nba": "basketball_nba"}


def _meta(db, k, default=None):
    db.execute("CREATE TABLE IF NOT EXISTS meta2 (k TEXT PRIMARY KEY, v TEXT)")
    r = db.execute("SELECT v FROM meta2 WHERE k=?", (k,)).fetchone()
    return json.loads(r[0]) if r else default


def _meta_set(db, k, v):
    db.execute("CREATE TABLE IF NOT EXISTS meta2 (k TEXT PRIMARY KEY, v TEXT)")
    db.execute("INSERT OR REPLACE INTO meta2 VALUES (?,?)", (k, json.dumps(v)))
    db.commit()


def oa_plan(db, cfg, now):
    """Valitsee tämän ajon The Odds API -haut (python/oa_sched.py): [(sarja, markkinat, vaihe)], harvennustaso, jäljellä.
    Kuukauden krediitit (varaus erikseen) jaetaan jäljellä oleville päiville; ylitysuhassa harvennetaan ensin kaukaisia hakuja."""
    import oa_sched
    day = time.strftime("%Y-%m-%d", time.gmtime(now))
    rem = _meta(db, "oa_rem", None)
    ds = _meta(db, "oa_daystart", {})
    if ds.get("day") != day:
        ds = {"day": day, "rem": rem}
        _meta_set(db, "oa_daystart", ds)
    if rem is None:
        allowance, left, lvl = None, None, 0
    else:
        allowance, left = oa_sched.day_budget(rem, ds.get("rem") or rem, oa_sched.days_left(now, cfg.get("oa_quota_reset_day", 1)))
        lvl = oa_sched.level(rem, left, allowance)
    if rem is not None and rem <= oa_sched.RESERVE:   # varaus koskematon
        return [], lvl, rem, left
    starts = _meta(db, "oa_starts", {})
    plan = oa_sched.plan_base(starts, _meta(db, "oa_last", {}), _meta(db, "oa_last_tot", {}), now, lvl)
    return plan, lvl, rem, left


def oa_note(db, now, fetched, rem, totals=()):
    last, lt = _meta(db, "oa_last", {}), _meta(db, "oa_last_tot", {})
    for sp in fetched:
        last[sp] = now
    for sp in totals:
        lt[sp] = now
    _meta_set(db, "oa_last", last)
    _meta_set(db, "oa_last_tot", lt)
    if rem is not None:
        try:
            rem = int(float(rem))
            _meta_set(db, "oa_rem", rem)
            ds = _meta(db, "oa_daystart", {})
            if ds and rem > ds.get("rem", 0):   # uusi kuukausi tai isompi tilaus -> päivän laskenta alusta
                _meta_set(db, "oa_daystart", {"day": ds["day"], "rem": rem})
        except (TypeError, ValueError):
            pass


def valmod_ts(x):
    import value
    return value._ts(x)


def oa_event_starts(db, cfg, now):
    """Sarjojen tulevat alkuajat The Odds API:n /events-rajapinnasta (ei kuluta krediittejä). Päivitetään tunnin välein."""
    c = _meta(db, "oa_ev_starts", {})
    if not cfg.get("api_key") or now - c.get("t", 0) < 3600:
        return c.get("s", {})
    out = {}
    for sp in OA_SPORTS.values():
        try:
            evs, _ = api_get(f"/sports/{sp}/events", {"apiKey": cfg["api_key"]})
            out[sp] = sorted(t for t in (valmod_ts(e.get("commence_time")) for e in evs) if t and now - 600 < t < now + 8 * 86400)[:60]
        except Exception:
            pass
    if out:
        _meta_set(db, "oa_ev_starts", {"t": now, "s": out})
        return out
    return c.get("s", {})


def oa_remember_starts(db, events, now, extra=None):
    """Tallentaa seuraavaa ajoa varten, milloin kunkin The Odds API -sarjan ottelut alkavat (Kambin/Veikkauksen ja /events-tiedoista, 8 vrk)."""
    import members
    out = {k: list(v) for k, v in (extra or {}).items()}
    for ev in events:
        t = valmod_ts(ev.get("commence_time"))
        if not t or t < now - 600 or t > now + 8 * 86400:
            continue
        title = str(ev.get("sport_title") or "").lower()
        for lg, sp in OA_SPORTS.items():
            if re.search(members.LG_RX.get(lg, "^$"), title, re.I) or ev.get("sport_key") == sp:
                out.setdefault(sp, []).append(t)
                break
    _meta_set(db, "oa_starts", {k: sorted(set(v))[:60] for k, v in out.items()})


def sync_values(db, vals, now):
    """Palauttaa arvovedot, joista ei ole ilmoitettu 3 vuorokauden sisällä."""
    db.execute("CREATE TABLE IF NOT EXISTS vals (key TEXT PRIMARY KEY, first_seen REAL, last_seen REAL, max_ev REAL)")
    new = []
    for v in vals:
        row = db.execute("SELECT first_seen FROM vals WHERE key=?", (v["key"],)).fetchone()
        if row is None or now - row[0] > 3 * 86400:
            db.execute("INSERT OR REPLACE INTO vals VALUES (?,?,?,?)", (v["key"], now, now, v["ev"]))
            new.append(v)
        else:
            db.execute("UPDATE vals SET last_seen=?, max_ev=MAX(max_ev, ?) WHERE key=?", (now, v["ev"], v["key"]))
    db.commit()
    return new


def fmt_dur(sec):
    sec = int(sec)
    if sec < 60:
        return f"{sec} s"
    if sec < 3600:
        return f"{sec // 60} min"
    return f"{sec // 3600} h {(sec % 3600) // 60} min"


def print_stats(db):
    rows = db.execute("SELECT sport, market, event, first_seen, last_seen, closed_at, max_profit "
                      "FROM arbs ORDER BY first_seen").fetchall()
    if not rows:
        print("Tietokanta on tyhjä.")
        return
    closed = [r for r in rows if r[5] is not None]
    open_ = [r for r in rows if r[5] is None]
    print(f"Arbitraaseja {len(rows)} (suljettu {len(closed)}, auki {len(open_)})")
    if closed:
        d = sorted(r[5] - r[3] for r in closed)
        print(f"Kesto: mediaani {fmt_dur(d[len(d)//2])}, lyhin {fmt_dur(d[0])}, pisin {fmt_dur(d[-1])}")
    print("\nLajeittain / markkinoittain:")
    groups = defaultdict(list)
    for r in rows:
        groups[(r[0], r[1].split()[0])].append(r)
    for (sport, mk), rs in sorted(groups.items(), key=lambda x: -len(x[1])):
        avg_p = sum(r[6] for r in rs) / len(rs)
        c = [r[5] - r[3] for r in rs if r[5] is not None]
        avg_d = fmt_dur(sum(c) / len(c)) if c else "–"
        print(f"  {sport:<16} {mk:<10} {len(rs):>4} kpl  voitto ka {avg_p:5.2f} %  kesto ka {avg_d}")
    print("\nVedonvälittäjät, jotka esiintyvät arbitraaseissa useimmin:")
    cnt = defaultdict(int)
    for (outs,) in db.execute("SELECT outcomes FROM arbs"):
        for _, (_, title) in json.loads(outs).items():
            cnt[title] += 1
    for t, n in sorted(cnt.items(), key=lambda x: -x[1])[:10]:
        print(f"  {t:<24} {n}")


# ================================================================ Telegram

def send_telegram(cfg, text):
    if not (cfg["telegram_token"] and cfg["telegram_chat_id"]):
        return False
    url = f"https://api.telegram.org/bot{cfg['telegram_token']}/sendMessage"
    body = urllib.parse.urlencode({"chat_id": cfg["telegram_chat_id"], "text": text}).encode()
    try:
        with urllib.request.urlopen(url, data=body, timeout=15) as r:
            return r.status == 200
    except Exception as e:
        print(f"  Telegram-virhe: {e}")
        return False


def arb_text(a):
    warn = "⚠️ EPÄILYTTÄVÄ – tarkista ennen pelaamista\n" if a["suspicious"] else ""
    lines = [f"{warn}🎯 {a['worst_pct']:.2f} % | {a['sport']}",
             f"{a['event']} | {a['market']}", f"Alkaa {a['start']}", ""]
    for n, (eff, raw, _, title) in a["outcomes"].items():
        effs = f" (netto {eff:.3f})" if abs(eff - raw) > 1e-9 else ""
        lines.append(f"{n}: {raw:.2f}{effs} @ {title} → {a['stakes'][n]:.2f} €")
    lines.append(f"\nPanokset {a['total']:.2f} €, voitto vähintään {a['worst_profit']:.2f} €")
    return "\n".join(lines)


# ================================================================ GitHub-issue-hälytys

def send_github_issue(a):
    """
    GitHub Actionsissa: tekee uudesta arbitraasista issuen, josta GitHub-sovellus
    lähettää ilmoituksen puhelimeen. Käytössä kun GITHUB_TOKEN, GITHUB_REPOSITORY ja
    ARB_GITHUB_ISSUES=1 on asetettu.
    """
    token, repo = os.environ.get("GITHUB_TOKEN"), os.environ.get("GITHUB_REPOSITORY")
    if not (token and repo and os.environ.get("ARB_GITHUB_ISSUES") == "1"):
        return False
    title = f"{'⚠️ ' if a['suspicious'] else ''}+{a['worst_pct']:.2f} % · {a['event']} · {a['market']}"
    body = arb_text(a) + "\n\n_Tarkista kertoimet vedonvälittäjien sivuilta ennen pelaamista._"
    req = urllib.request.Request(
        f"https://api.github.com/repos/{repo}/issues",
        data=json.dumps({"title": title, "body": body, "labels": ["arbitraasi"]}).encode(),
        headers={"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json",
                 "Content-Type": "application/json"},
        method="POST")
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            return r.status == 201
    except Exception as e:
        print(f"  GitHub-issue-virhe: {e}")
        return False



# ================================================================ Selkeät ilmoitustekstit

def _when(ts):
    """'tänään 21.00' / 'huomenna 19.30' / 'to 18.00' Helsingin ajassa."""
    try:
        from zoneinfo import ZoneInfo
        if isinstance(ts, (int, float)):
            d = datetime.fromtimestamp(ts if ts < 1e12 else ts / 1000, ZoneInfo("Europe/Helsinki"))
        else:
            d = datetime.fromisoformat(str(ts).replace("Z", "+00:00")).astimezone(ZoneInfo("Europe/Helsinki"))
        today = datetime.now(ZoneInfo("Europe/Helsinki")).date()
        dd = (d.date() - today).days
        day = "tänään" if dd == 0 else "huomenna" if dd == 1 else ["ma", "ti", "ke", "to", "pe", "la", "su"][d.weekday()]
        return f"{day} {d.hour}.{d.minute:02d}"
    except Exception:
        return ""


def _book(t):
    return (t or "").split(",")[0].strip()


def _lines(*parts):
    return "\n".join(x for x in parts if x)


# ================================================================ Web Push sovellukseen

PUSHQ = []   # tämän ajon ilmoitusehdokkaat: lähetetään lopuksi parhaasta alkaen päiväkiintiön verran


def send_push(a, direct=False):
    """
    Ilmoitus puhelimeen asennettuun sovellukseen: kaikille Supabasen käyttäjille omien asetustensa mukaan
    (SUPABASE_URL + SUPABASE_SERVICE_KEY) sekä vanhaan PUSH_SUBSCRIPTION-salaisuuteen. Vaatii VAPID_PRIVATE_KEY:n.
    """
    if not direct and not a.get("test"):
        PUSHQ.append(a)
        return True
    if not os.environ.get("VAPID_PRIVATE_KEY"):
        return False
    try:
        import members
    except ImportError as e:
        print(f"  Push ei käytössä: {e} (asenna cryptography)")
        return False
    payload = a.get("payload")
    if not payload:
        legs = " + ".join(f"{n} {v[1]:.2f} ({_book(v[3])})" for n, v in a["outcomes"].items())
        payload = {"title": f"{'⚠️ Tarkista: ' if a['suspicious'] else ''}⚖️ Varma voitto +{a['worst_pct']:.1f} %",
                   "body": _lines(f"{a['event']} · {_when(a.get('start'))}", f"Pelaa kaikki: {legs}"),
                   "tag": a["key"][:120], "url": "/#koti", "open": {"e": a["event"]}}
    title = payload.get("title", "")
    kind = a.get("kind") or ("value" if title.startswith("💎") else "move" if title.startswith("📈") else "boost" if title.startswith("🚀")
                             else "props" if title[:1] in ("🎯", "⚖") else "test" if a.get("test") else "arb")
    ev = a.get("ev")
    if ev is None:
        import re as _re
        m = _re.search(r"\+(\d+(?:\.\d+)?) %", title)
        ev = float(m.group(1)) / 100 if m and kind in ("value", "props", "move") else None
    return members.send(payload, kind, a.get("lg") or a.get("sport") or "", ev) > 0

def run_once(cfg, db, demo_file=None):
    now = time.time()
    events = []
    if demo_file:
        with open(demo_file, encoding="utf-8") as f:
            events = json.load(f)
    else:
        plan, lvl, rem0, left = oa_plan(db, cfg, now) if cfg["api_key"] else ([], 0, None, None)
        if cfg["api_key"] and not plan:
            print(f"  The Odds API: ei hakua tällä ajolla (päivän osuutta jäljellä {left if left is None else round(left)}, krediittejä {rem0}, harvennustaso {lvl})")
        fetched, with_tot, rem, usage = [], [], None, []
        import oa_sched
        bal = rem0   # arvioitu saldo: päivittyy vastauksesta, muuten vähennetään haun hinta
        for sport, mk, phase in plan:
            if not oa_sched.affordable(bal, len(mk)):   # varaus (2 000) koskematon
                print(f"  The Odds API {sport}: ohitettu, haku veisi saldon ({bal}) varauksen ({oa_sched.RESERVE}) alle")
                break
            try:
                ev, r_, info = fetch_odds_shared(cfg, sport, mk, maxage=5 * 60)
                rem = r_ if r_ is not None else rem
                bal = int(float(r_)) if r_ is not None else (bal - len(mk) if bal is not None else None)
                for e in ev:   # hakuhetki ja lähde talteen: paper trackingin kerroinhistoria käyttää todellista hakuaikaa
                    e["_oa_fetched"] = info["fetched"]
                    for b in e.get("bookmakers") or []:
                        b["_src"] = "oa"
                events.extend(ev)
                fetched.append(sport)
                if "totals" in mk:
                    with_tot.append(sport)
                usage.append({"at": now, "caller": "haku", "sport_key": sport, "markets": ",".join(mk), "phase": phase, "n_events": len(ev),
                              "cost": info["cost"], "remaining": int(float(r_)) if r_ is not None else None, "fresh": info["fresh"], "via": info["via"], "level": lvl})
                pin = sum(1 for e in ev if any(b.get("key") == "pinnacle" for b in e.get("bookmakers") or []))
                print(f"  The Odds API {sport} [{phase}, {'+'.join(mk)}]: {len(ev)} ottelua, Pinnacle {pin} ottelussa, "
                      f"{'uusi haku' if info['fresh'] else 'välimuistista'} {info['cost'] if info['cost'] is not None else '?'} kr (jäljellä {rem})")
            except Exception as e:
                print(f"  {sport}: virhe – {e}")
        if fetched:
            oa_note(db, now, fetched, rem, with_tot)
        cfg["_oa_usage"] = usage

    if cfg.get("veikkaus") and not demo_file:
        import sources
        vev, verr = sources.fetch_veikkaus()
        events, vm = sources.merge(events, vev)
        print(f"  Veikkaus: {len(vev)} ottelua, {vm} yhdistetty" + (f" – virheet: {'; '.join(verr[:3])}" if verr else ""))

    if cfg.get("kambi_operators") and not demo_file:
        import sources
        oa_sports = resolve_sports(cfg) if cfg["api_key"] and cfg["sports"] != "auto" else []
        kev, kerr = sources.fetch_kambi(cfg["kambi_operators"], cfg["kambi_sports"], cfg.get("kambi_market", "FI"), leagues=oa_sports)
        n_base = len(events)
        events, matched = sources.merge(events, kev)
        with_k = sum(1 for e in events[:n_base] if any(b["key"].startswith("kambi_") for b in e["bookmakers"]))
        print(f"  Kambi ({', '.join(cfg['kambi_operators'])}): {len(kev)} ottelua, {matched} yhdistetty"
              + (f", The Odds API -otteluista {with_k}/{n_base} sai Kambi-kertoimet" if n_base else "")
              + (f" – virheet: {'; '.join(kerr)}" if kerr else ""))

    if cfg.get("smarkets", True) and not demo_file:
        import sources
        sev, serr = sources.fetch_smarkets()
        events, sm = sources.merge(events, sev)
        print(f"  Smarkets: {len(sev)} ottelua, {sm} yhdistetty" + (f" – virheet: {'; '.join(serr[:3])}" if serr else ""))
        mev, merr = sources.fetch_matchbook()
        events, mm = sources.merge(events, mev)
        print(f"  Matchbook: {len(mev)} ottelua, {mm} yhdistetty" + (f" – virheet: {'; '.join(merr[:3])}" if merr else ""))

    if cfg.get("prediction_markets") and not demo_file:
        import sources
        pev, perr = sources.fetch_markets()
        events, pm = sources.merge(events, pev)
        print(f"  Polymarket + Kalshi: {len(pev)} ottelua, {pm} yhdistetty vertailukohdaksi" + (f" – virheet: {'; '.join(perr[:3])}" if perr else ""))

    if not demo_file:
        try:
            oa_remember_starts(db, events, now, oa_event_starts(db, cfg, now))
        except Exception as e:
            print(f"  The Odds API -suunnitelma: virhe {e}")
    arbs = find_arbs(events, cfg, now)
    new, n_closed = sync_db(db, arbs, now)

    # Arvovedot samasta datasta
    import value as valmod
    vals = [v for v in valmod.find_values(events, cfg, now) if not v["suspicious"]]
    # Analyysimoottori (sama kuin sovelluksessa): ilmoitus vain A-luokasta. Jos luokittelu ei onnistu, ei ilmoiteta.
    cls = valmod.classify(events, cfg, now) if events else {}
    cfg["_cls"] = cls   # myös päivän varmimmat (sure.py) käyttävät samaa luokitusta
    for v in vals:
        c = (cls or {}).get(valmod.class_key(v))
        v["cls"] = c["cls"] if c else None
        v["eng"] = c
    print(f"  Moottori: A {sum(1 for v in vals if v['cls'] == 'A')} · B {sum(1 for v in vals if v['cls'] == 'B')} · C {sum(1 for v in vals if v['cls'] == 'C')} · luokittelematon {sum(1 for v in vals if not v['cls'])}")
    new_vals = [v for v in sync_values(db, [v for v in vals if v["cls"] == "A"], now)]
    sharp_n = sum(1 for e in events if any(b["key"] in valmod.SHARP for b in e.get("bookmakers") or []))
    print(f"  Arvovedot: {len(vals)} (≥ {cfg.get('value_min_ev', 4):g} % EV), uusia {len(new_vals)} · Pinnacle/pörssi {sharp_n} ottelussa")
    for v in vals[:10]:
        print("   ", valmod.value_text(v).replace("\n", " | "))
    # Kertoimien liike: oikea hinta liikkunut, mutta vedonvälittäjä ei vielä seurannut
    moves = valmod.find_moves(db, events, cfg, now)
    print(f"  Liikehälytykset: {len(moves)}")
    for mv in moves[: cfg.get("move_notify_max", 4)]:
        print(f"    📈 {mv['event']} | {mv['outcome']} {mv['p0'] * 100:.0f} % → {mv['p'] * 100:.0f} % | {mv['title']} yhä {mv['raw']:.2f} (+{mv['ev'] * 100:.1f} % EV)")
        send_push({"outcomes": {}, "kind": "move", "ev": mv["ev"], "score": mv["ev"] + 0.05, "tip": tips.from_move(mv),
                   "urgent": mv["ev"] >= 0.03 and tips.refclass(mv.get("ref")) == "pörssi", "payload": {
            "title": f"📈 Kerroin jäljessä: {mv['outcome']} {mv['raw']:.2f}",
            "body": _lines(f"{mv['event']} · {_when(mv.get('start'))}",
                           f"Voiton todennäköisyys noussut {mv['p0'] * 100:.0f} → {mv['p'] * 100:.0f} %, {_book(mv['title'])} ei ole vielä muuttanut kerrointa (arvo +{mv['ev'] * 100:.0f} %)"),
            "tag": mv["key"][:120], "url": "/#koti", "open": {"e": mv["event"], "o": mv["outcome"]}}, "lg": mv.get("sport", "")})
    valmod.mark_moves_sent(db, moves[: cfg.get("move_notify_max", 4)], now)

    # Veikkauksen buustit: ilmoitus uusista (voittajavedoille odotettu tuotto oikeaa hintaa vasten)
    if cfg.get("veikkaus") and not demo_file:
        import sources
        boosts, berr = sources.fetch_boosts()
        db.execute("CREATE TABLE IF NOT EXISTS boosts_sent (key TEXT PRIMARY KEY, t REAL)")
        fresh = []
        for bo in boosts:
            if db.execute("SELECT 1 FROM boosts_sent WHERE key=?", (bo["id"],)).fetchone():
                continue
            evv = None
            if bo.get("main") and bo.get("side"):
                ref_ev = {"commence_time": bo["start"], "home_team": bo.get("home"), "away_team": bo.get("away")}
                hit = next((e for e in events if sources.same_event(e, ref_ev) == 1), None)
                r = valmod.main_fair(hit, cfg, now) if hit else None
                if r:
                    name = hit["home_team"] if bo["side"] == "H" else hit["away_team"] if bo["side"] == "A" else "Draw"
                    if name in r[1]:
                        evv = r[1][name] * bo["boosted"] - 1
                        bo["_mk"], bo["_name"] = r[0], name
            if evv is not None and evv < cfg.get("boost_min_ev", 0) / 100:
                continue
            if evv is None and bo["boostPct"] < cfg.get("boost_min_pct", 20):
                continue
            fresh.append((bo, evv))
        fresh.sort(key=lambda x: -(x[1] if x[1] is not None else x[0]["boostPct"] / 1000))
        print(f"  Buustit: {len(boosts)}, uusia ilmoitettavia {len(fresh)}" + (f" – virheet: {'; '.join(berr[:2])}" if berr else ""))
        for bo, evv in fresh[: cfg.get("boost_notify_max", 3)]:
            tail = f"+{evv * 100:.1f} % EV" if evv is not None else f"buusti +{bo['boostPct']:.0f} %"
            print(f"    🚀 {bo['event']} | {bo['outcome']} {bo['base']:.2f} → {bo['boosted']:.2f} ({tail})")
            send_push({"outcomes": {}, "kind": "boost", "ev": evv, "score": evv if evv is not None else bo["boostPct"] / 1000, "tip": tips.from_boost(bo, evv, bo.get("_mk"), bo.get("_name")), "payload": {
                "title": f"🚀 Veikkauksen buusti: {bo['outcome']} {bo['boosted']:.2f}",
                "body": _lines(f"{bo['event']} · {_when(bo.get('start'))}",
                               f"Normaalisti {bo['base']:.2f}" + (f" · arvo +{evv * 100:.0f} %" if evv is not None else "")),
                "tag": "boost-" + bo["id"], "url": "/#koti", "open": {"e": bo["event"], "o": bo["outcome"]}}, "lg": bo.get("league", "")})
            db.execute("INSERT OR REPLACE INTO boosts_sent VALUES (?,?)", (bo["id"], now))
        db.execute("DELETE FROM boosts_sent WHERE t < ?", (now - 7 * 86400,))
        db.commit()

    # Erikoisvedot: arbitraasit ja arvovedot yli/alle-, tasoitus- ja joukkuemarkkinoista
    if cfg.get("props_leagues") and not demo_file:
        import sources
        picks, perr = sources.fetch_props(cfg["props_leagues"])
        cfg["_props"] = picks   # myös Päivän varmimpien lukitukseen
        db.execute("CREATE TABLE IF NOT EXISTS props_sent (key TEXT PRIMARY KEY, t REAL)")
        good = [p for p in picks if (p["kind"] == "arb" and p["pct"] >= cfg.get("props_min_arb", 0.8))
                or (p["kind"] == "value" and p["ev"] * 100 >= (cfg.get("props_min_ev_sharp", 3) if p.get("sharpRef") else cfg.get("props_min_ev", 7))
                    and not any("Pelaajamalli" in r for r in (p.get("refs") or [])))]   # mallipohjaiset pelaajavedot vain sovelluksessa
        fresh = []
        for p in good:
            k = f"{p['event']}|{p['key']}|{p.get('sel', '')}|{round(p.get('odds') or p.get('pct'), 2)}"
            if not db.execute("SELECT 1 FROM props_sent WHERE key=?", (k,)).fetchone():
                fresh.append((k, p))
        print(f"  Erikoisvedot: {len(picks)} kohdetta, ilmoitettavia {len(good)}, uusia {len(fresh)}" + (f" – virheet: {'; '.join(perr[:3])}" if perr else ""))
        for k, p in fresh[: cfg.get("props_notify_max", 3)]:
            if p["kind"] == "arb":
                title = f"⚖️ Varma voitto +{p['pct']:.1f} %"
                body = _lines(f"{p['event']} · {_when(p.get('start'))}",
                              "Pelaa kaikki: " + " + ".join(f"{l['outcome']} {l['odds']:.2f} ({_book(l['title'])})" for l in p["legs"]))
            else:
                title = f"🎯 Arvoveto: {p['outcome']} {p['odds']:.2f}"
                body = _lines(f"{p['event']} · {_when(p.get('start'))}",
                              f"{_book(p['title'])} · reilu kerroin {p['fair']:.2f} → arvo +{p['ev'] * 100:.0f} %")
            print(f"    {title} | {body}")
            send_push({"outcomes": {}, "kind": "props", "lg": p.get("league", ""), "ev": p.get("ev"), "tip": tips.from_prop(p),
                       "score": (1 + p["pct"]) if p["kind"] == "arb" else p["ev"] * (1 if p.get("sharpRef") else 0.3 if any("Pelaajamalli" in r for r in (p.get("refs") or [])) else 0.5), "payload": {"title": title, "body": body, "tag": "prop-" + str(abs(hash(k)) % 10**9), "url": "/#koti", "open": {"e": p["event"], "o": p.get("outcome", "")}}})
            db.execute("INSERT OR REPLACE INTO props_sent VALUES (?,?)", (k, now))
        db.execute("DELETE FROM props_sent WHERE t < ?", (now - 4 * 86400,))
        db.commit()

    # Ehdotusten seuranta: kaikki ehdokkaat kirjataan (myös ne, joista ei ilmoiteta), loppukerroin ja tulos päivitetään
    if not demo_file:
        try:
            tips.init(db)
            for v in vals:
                tips.add(db, tips.from_value(v), False)
            for p in cfg.get("_props") or []:
                tips.add(db, tips.from_prop(p), False)
            u, st = tips.update(db, events, cfg.get("_props") or [], cfg, now)
            cfg["_tipstats"] = tips.stats(db, now)
            cfg["_tipcal"] = tips.calib_items(db, now)
            cfg["_tiprep"] = tips.report(db, now)
            tot = sum(o["n"] for o in cfg["_tipstats"].values())
            print(f"  Ehdotusten seuranta: {tot} ehdotusta 60 vrk, loppukerroin päivitetty {u}, uusia tuloksia {st}"
                  + (f", vaimennettu: {', '.join(o['label'] for o in cfg['_tipstats'].values() if o['muted'])}" if any(o["muted"] for o in cfg["_tipstats"].values()) else ""))
        except Exception as e:
            print(f"  Ehdotusten seuranta: virhe {e}")

    # Paper tracking: A-luokan ehdotukset pysyvästi Supabaseen ennen alkua, saman vedonvälittäjän loppukerroin ja tulos (ei panoksia)
    if not demo_file:
        try:
            import paper
            paper.run(db, events, cls, cfg, now)
        except Exception as e:
            print(f"  Paper tracking: virhe {e}")

    # Päivän varmimmat: lukitus klo 10 ja tulokset (vain GitHub Actionsissa)
    if cfg.get("sure_lock", True) and not demo_file:
        try:
            import sure
            sure.run(events, cfg, now)
        except Exception as e:
            print(f"  Varmimmat: virhe {e}")

    for v in new_vals[: cfg.get("value_notify_max", 5)]:
        send_telegram(cfg, valmod.value_text(v))
        e = v.get("eng") or {}
        send_push({"outcomes": {}, "payload": {
            "title": f"💎 Vahva ehdokas: {v['outcome']} {v['raw']:.2f}",
            "body": _lines(f"{v['event']} · {_when(v.get('start'))}",
                           f"{_book(v['title'])} · reilu kerroin {e.get('fair', v['fair']):.2f}, ei kiinnostava alle {e.get('cutoff', v['fair']):.2f} · arvo +{e.get('ev', v['ev']) * 100:.0f} %"),
            "tag": v["key"][:120], "url": "/#koti", "open": {"e": v["event"], "o": v["outcome"]}}, "tip": tips.from_value(v), "score": v["ev"] * (1 if tips.refclass(v.get("ref")) == "pörssi" else 0.6), "kind": "value", "ev": v["ev"], "lg": v.get("sport", "")})
    new_keys = {a["key"] for a in new}
    stamp = datetime.now().strftime("%H:%M:%S")
    print(f"\n[{stamp}] {len(events)} ottelua, {len(arbs)} arbitraasia "
          f"({len(new)} uutta, {n_closed} sulkeutui)")
    for a in arbs:
        tag = "UUSI " if a["key"] in new_keys else ""
        print("\n" + tag + arb_text(a))
    for a in new:
        send_telegram(cfg, arb_text(a))
        send_github_issue(a)
        a["score"] = 1 + a["worst_pct"] / 100
        send_push(a)
    flush_push(db, cfg, now)


def flush_push(db, cfg, now):
    """Lähettää ajon ilmoitukset parhaasta alkaen: päiväkiintiö ja huonoiksi todettujen segmenttien vaimennus."""
    if not PUSHQ:
        return
    try:
        tips.init(db)
        mute = tips.muted(db, now)
        left = cfg.get("daily_notify_max", 5) - tips.sent_today(db, now)
    except Exception as e:
        print(f"  Ilmoitukset: seuranta ei käytössä ({e})")
        mute, left = set(), 99
    q = sorted(PUSHQ, key=lambda a: -(a.get("score") if a.get("score") is not None else (a.get("ev") or 0)))
    sent = skipped = 0
    for a in q:
        t = a.get("tip")
        seg = tips.seg_of(t["kind"], t.get("ref")) if t else None
        if seg in mute:
            tips.add(db, t, False); skipped += 1
            continue
        urgent = a.get("urgent") and _meta(db, "urgent_" + time.strftime("%Y-%m-%d", time.localtime(now)), 0) < 3
        if left <= 0 and not urgent:
            if t:
                tips.add(db, t, False)
            skipped += 1
            continue
        ok = send_push(a, direct=True)
        if t:
            tips.add(db, t, ok)
        elif ok:   # arbitraasi ilman seurantaa: kirjataan kiintiöön
            tips.add(db, {"kind": "arb", "home": a.get("event", "?"), "away": "", "start": a.get("start", ""), "odds": 1, "ref": ""}, True)
        if ok:
            sent += 1
            if left > 0:
                left -= 1
            else:   # kiireellinen liike kiintiön ohi
                k = "urgent_" + time.strftime("%Y-%m-%d", time.localtime(now)); _meta_set(db, k, _meta(db, k, 0) + 1)
    db.commit()
    PUSHQ.clear()
    try:
        import members
        why = ", ".join(f"{k} {v}" for k, v in members.SKIPPED.items())
    except Exception:
        why = ""
    print(f"  Ilmoitukset: lähetetty {sent}, jätetty pois {skipped} (päiväkiintiö {cfg.get('daily_notify_max', 5)})" + (f" · käyttäjän asetukset suodattivat: {why}" if why else ""))


def main():
    p = argparse.ArgumentParser(description="Arbitraasietsijä v2")
    p.add_argument("--config", default="config.json")
    p.add_argument("--demo", nargs="?", const="demo_odds.json", help="käytä esimerkkidataa")
    p.add_argument("--loop", action="store_true")
    p.add_argument("--stats", action="store_true")
    p.add_argument("--tg-test", action="store_true")
    p.add_argument("--bookmakers", action="store_true")
    p.add_argument("--push-test", action="store_true", help="lähetä testi-ilmoitus sovellukseen")
    args = p.parse_args()

    if args.push_test:
        test = {"outcomes": {}, "kind": "test", "test": True, "payload": {"title": "✅ Arbitraasietsijä",
                                            "body": "Ilmoitukset toimivat.", "tag": "testi", "url": "/"}}
        return print("Testi-ilmoitus lähetetty." if send_push(test) else "Lähetys epäonnistui.")

    cfg = load_config(args.config)
    db = open_db(cfg["db_path"])

    if args.stats:
        return print_stats(db)
    if args.tg_test:
        ok = send_telegram(cfg, "✅ Arbitraasietsijä on yhteydessä.")
        return print("Testiviesti lähetetty." if ok else "Lähetys epäonnistui – tarkista token ja chat id.")
    if not args.demo and not cfg["api_key"] and not cfg.get("kambi_operators"):
        sys.exit("API-avain puuttuu: lisää se config.jsoniin tai ympäristömuuttujaan ODDS_API_KEY (tai käytä kambi_operators).")
    if args.bookmakers:
        return list_bookmakers(cfg)

    while True:
        run_once(cfg, db, args.demo)
        if not args.loop:
            break
        time.sleep(cfg["loop_seconds"])


if __name__ == "__main__":
    main()
