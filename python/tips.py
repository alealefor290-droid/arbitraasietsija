"""
Ehdotusten seuranta: jokainen ilmoitettava veto-ehdotus kirjataan, sille haetaan loppukerroin (CLV) ja tulos.
Tulosten perusteella sovellus oppii, mitkä vetotyypit ja vertailukohdat tuottavat:
  - segmentti = vetotyyppi + vertailukohta (esim. "arvo · pörssi", "pelaaja · malli")
  - segmentti vaimennetaan (ei ilmoituksia), jos sen keskimääräinen CLV on selvästi negatiivinen riittävällä otoksella
Lisäksi päiväkohtainen ilmoituskiintiö: vain parhaat ehdotukset lähtevät puhelimeen.
Tiedot säilyvät arbs.db-tietokannassa (GitHub Actionsin välimuisti); tiivistelmä tallennetaan sure.json-tiedostoon sovellusta varten.
"""
import json
import re
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

import value as valmod

TZ = ZoneInfo("Europe/Helsinki")
KIND_FI = {"value": "Arvoveto", "prop": "Erikoisveto", "player": "Pelaajaveto", "boost": "Buusti", "move": "Kerroin jäljessä", "arb": "Varma voitto"}
MUTE_MIN_N, MUTE_CLV = 25, -0.01


def init(db):
    db.execute("CREATE TABLE IF NOT EXISTS tips (id TEXT PRIMARY KEY, t REAL, seg TEXT, sent INTEGER, done INTEGER, data TEXT)")
    db.commit()


def refclass(ref):
    r = str(ref or "")
    if re.search(r"Pelaajamalli", r):
        return "malli"
    if re.search(r"Pinnacle|Betfair|Matchbook|Smarkets|pörssi", r, re.I):
        return "pörssi"
    if re.search(r"Polymarket|Kalshi", r):
        return "ennustemarkkina"
    if re.search(r"Konsensus", r):
        return "konsensus"
    return "muut kertoimet"


def seg_of(kind, ref):
    return f"{kind}:{refclass(ref)}" if kind not in ("boost", "arb") else kind


def _split(event):
    a = str(event).split(" – ")
    return (a[0], a[1]) if len(a) == 2 else (event, "")


# ---------- ehdotukset seurattavaan muotoon (sure.settle ymmärtää saman muodon) ----------
def from_value(v):
    home, away = _split(v["event"])
    _, mk, line, n, _ = (v["key"].split("|") + [""] * 5)[:5]
    t = {"kind": "value", "home": home, "away": away, "start": v["start"], "league": v.get("sport") or "", "odds": round(v["raw"], 3),
         "book": v.get("title", ""), "fair": round(v["fair"], 4), "ev": round(v["ev"], 4), "ref": v.get("ref", ""), "label": v.get("outcome", n)}
    if mk in ("h2h", "h2h_3_way"):
        t.update(market=mk, pick=n)
    elif mk == "totals" and line not in ("", "None"):
        t.update(key=f"total|ft|{line}", sel="over" if n.lower() == "over" else "under")
    else:
        return None
    return t


def from_move(m):
    home, away = _split(m["event"])
    return {"kind": "move", "home": home, "away": away, "start": m["start"], "league": m.get("sport") or "", "market": m.get("mk", "h2h"), "pick": m.get("n"),
            "odds": round(m["raw"], 3), "book": m.get("title", ""), "fair": round(1 / m["p"], 4), "ev": round(m["ev"], 4), "ref": m.get("ref", ""), "label": m.get("outcome")}


def from_prop(p):
    if p.get("kind") != "value" or not p.get("fair"):
        return None
    return {"kind": "player" if p.get("player") else "prop", "home": p["home"], "away": p["away"], "start": p["start"], "league": p.get("league", ""),
            "key": p["key"], "sel": p.get("sel"), "odds": round(p["odds"], 3), "book": (p.get("title") or "").split(", ")[0], "fair": round(p["fair"], 4),
            "ev": round(p.get("ev") or 0, 4), "ref": " + ".join(p.get("refs") or []), "label": f"{p.get('outcome', '')} ({p.get('market', '')})"}


def from_boost(bo, evv, mk, name):
    if evv is None or not mk:
        return None
    return {"kind": "boost", "home": bo.get("home"), "away": bo.get("away"), "start": bo["start"], "league": bo.get("league", ""), "market": mk, "pick": name,
            "odds": round(bo["boosted"], 3), "book": "Veikkaus (buusti)", "fair": None, "ev": round(evv, 4), "ref": "", "label": bo.get("outcome")}


def tip_id(t):
    return "|".join([t.get("kind", ""), t.get("home") or "", t.get("away") or "", str(t.get("start"))[:10]] + [str(t.get(k) or "") for k in ("market", "pick", "key", "sel", "book")])


def add(db, t, sent):
    """Kirjaa ehdotuksen (ensimmäinen havainto ratkaisee kertoimen). Palauttaa id:n."""
    if not t or not t.get("home"):
        return None
    tid = tip_id(t)
    row = db.execute("SELECT sent FROM tips WHERE id=?", (tid,)).fetchone()
    if row is None:
        t = {**t, "t": int(datetime.now().timestamp()), "close": None, "result": None}
        db.execute("INSERT INTO tips VALUES (?,?,?,?,?,?)", (tid, t["t"], seg_of(t["kind"], t.get("ref")), 1 if sent else 0, 0, json.dumps(t, ensure_ascii=False)))
    elif sent and not row[0]:
        db.execute("UPDATE tips SET sent=1 WHERE id=?", (tid,))
    return tid


def sent_today(db, now):
    day0 = datetime.fromtimestamp(now, TZ).replace(hour=0, minute=0, second=0, microsecond=0).timestamp()
    return db.execute("SELECT COUNT(*) FROM tips WHERE sent=1 AND t>=?", (day0,)).fetchone()[0]


# ---------- loppukerroin ja tulos ----------
def update(db, events, props, cfg, now):
    """Päivittää avoimien ehdotusten loppukertoimen (viimeisin reilu hinta ennen alkua) ja tuloksen. Palauttaa (päivitetyt, ratkenneet)."""
    import sources
    import sure
    rows = db.execute("SELECT id, data FROM tips WHERE done=0").fetchall()
    upd, settled, todo = 0, 0, []
    for tid, raw in rows:
        t = json.loads(raw)
        start = valmod._ts(t["start"]) or 0
        if now < start:
            fair = None
            if t.get("market"):
                ev = next((e for e in events if sources.same_event(e, {"home_team": t["home"], "away_team": t["away"], "commence_time": t["start"]}) == 1), None)
                r = valmod.main_fair(ev, cfg, now) if ev else None
                if r and r[0] == t["market"] and t.get("pick") in r[1]:
                    fair = 1 / r[1][t["pick"]]
            elif t.get("key"):
                p = next((p for p in props if p.get("home") == t["home"] and p.get("key") == t["key"] and p.get("sel") == t.get("sel") and p.get("fair")), None)
                if p:
                    fair = p["fair"]
            if fair:
                t["close"] = round(fair, 4)
                t["clv"] = round(t["odds"] / fair - 1, 4)
                db.execute("UPDATE tips SET data=? WHERE id=?", (json.dumps(t, ensure_ascii=False), tid))
                upd += 1
        elif now > start + 1.6 * 3600:
            todo.append((tid, t))
    print(f"  Ehdotusten seuranta: avoimia {len(rows)}, ratkaistavia {len(todo)}")
    if todo:
        picks = [t for _, t in todo]
        try:
            sure.settle(picks, now)
        except Exception as e:
            print(f"  Ehdotusten tulokset: virhe {e}")
        for t in picks[:6]:
            if not t.get("result"):
                print(f"    ratkaisematta: {t['kind']} {t['home']} – {t['away']} {t['start']} {t.get('league')} {t.get('market') or t.get('key')}")
        for (tid, _), t in zip(todo, picks):
            if t.get("result"):
                db.execute("UPDATE tips SET data=?, done=1 WHERE id=?", (json.dumps(t, ensure_ascii=False), tid))
                settled += 1
    db.execute("DELETE FROM tips WHERE t < ?", (now - 90 * 86400,))
    db.commit()
    return upd, settled


def stats(db, now):
    """Segmenttikohtainen tilasto viimeiseltä 60 vrk:lta + vaimennetut segmentit."""
    seg = {}
    for s, sent, raw in db.execute("SELECT seg, sent, data FROM tips WHERE t >= ?", (now - 60 * 86400,)):
        t = json.loads(raw)
        if valmod._ts(t["start"]) and valmod._ts(t["start"]) > now:
            o = seg.setdefault(s, {"n": 0, "sent": 0, "clv": [], "w": 0, "l": 0, "u": 0.0})
            o["n"] += 1
            o["sent"] += sent
            continue
        o = seg.setdefault(s, {"n": 0, "sent": 0, "clv": [], "w": 0, "l": 0, "u": 0.0})
        o["n"] += 1
        o["sent"] += sent
        if t.get("clv") is not None:
            o["clv"].append(t["clv"])
        if t.get("result") == "won":
            o["w"] += 1
            o["u"] += t["odds"] - 1
        elif t.get("result") == "lost":
            o["l"] += 1
            o["u"] -= 1
    out = {}
    for s, o in seg.items():
        k, _, r = s.partition(":")
        c = o["clv"]
        clv = sum(c) / len(c) if c else None
        dec = o["w"] + o["l"]
        out[s] = {"label": KIND_FI.get(k, k) + (f" · {r}" if r else ""), "n": o["n"], "sent": o["sent"], "nclv": len(c),
                  "clv": round(clv, 4) if clv is not None else None, "settled": dec, "hit": round(o["w"] / dec, 3) if dec else None,
                  "roi": round(o["u"] / dec, 4) if dec else None, "muted": len(c) >= MUTE_MIN_N and clv is not None and clv < MUTE_CLV}
    return out


def muted(db, now):
    return {s for s, o in stats(db, now).items() if o["muted"]}


# ---------- kalibrointi: toteutuuko "55 %" noin 55 % kerroista ----------
BINS = [(0.0, 0.3), (0.3, 0.45), (0.45, 0.55), (0.55, 0.7), (0.7, 1.01)]


def calib_items(db, now):
    out = []
    for (raw,) in db.execute("SELECT data FROM tips WHERE done=1 AND t >= ?", (now - 120 * 86400,)):
        t = json.loads(raw)
        if t.get("result") in ("won", "lost") and t.get("fair"):
            out.append((1 / t["fair"], t["result"] == "won"))
    return out


def calib(items):
    """Lokerot: ennustettu keskim. todennäköisyys vs toteutunut osuma + korjauskerroin (vain riittävällä otoksella)."""
    res = []
    for lo, hi in BINS:
        xs = [(p, w) for p, w in items if lo <= p < hi]
        if not xs:
            continue
        n, ap, hit = len(xs), sum(p for p, _ in xs) / len(xs), sum(1 for _, w in xs if w) / len(xs)
        # kutistettu korjaus: mitä pienempi otos, sitä lähempänä 1:tä; rajattu ±15 %
        k = 1.0
        if n >= 40 and ap > 0:
            raw = hit / ap
            k = max(0.85, min(1.15, 1 + (raw - 1) * n / (n + 100)))
        res.append({"lo": lo, "hi": min(hi, 1.0), "n": n, "p": round(ap, 4), "hit": round(hit, 4), "k": round(k, 4)})
    return res


# ---------- historiasivun data: päivittäin, lajeittain ja viimeisimmät ----------
def _sport(lg):
    s = str(lg or "").lower()
    if re.search(r"nhl|liiga|shl|hockey|khl|del\b", s):
        return "Jääkiekko"
    if re.search(r"nba|ncaab|basket|euroleague|college", s):
        return "Koripallo"
    if re.search(r"tennis|atp|wta|itf|challenger", s):
        return "Tennis"
    return "Jalkapallo" if s else "Muut"


def report(db, now):
    daily, sports, recent = {}, {}, []
    for raw, sent in db.execute("SELECT data, sent FROM tips WHERE t >= ? ORDER BY t", (now - 45 * 86400,)):
        t = json.loads(raw)
        st = valmod._ts(t["start"]) or 0
        if not st or st > now:
            continue
        day = datetime.fromtimestamp(st, TZ).strftime("%Y-%m-%d")
        d = daily.setdefault(day, {"n": 0, "w": 0, "l": 0, "u": 0.0, "clv": [], "sent": 0})
        sp = sports.setdefault(_sport(t.get("league")), {"n": 0, "w": 0, "l": 0, "u": 0.0, "clv": []})
        for o in (d, sp):
            o["n"] += 1
            if t.get("clv") is not None:
                o["clv"].append(t["clv"])
            if t.get("result") == "won":
                o["w"] += 1; o["u"] += t["odds"] - 1
            elif t.get("result") == "lost":
                o["l"] += 1; o["u"] -= 1
        d["sent"] += sent
        if t.get("result") in ("won", "lost", "void"):
            recent.append({"e": f"{t['home']} – {t['away']}", "pick": t.get("label") or t.get("pick") or "", "odds": t["odds"], "book": t.get("book", ""),
                           "r": t["result"], "clv": t.get("clv"), "k": t["kind"], "s": t["start"], "f": t.get("final", ""), "sent": sent})

    def fin(o):
        dec = o["w"] + o["l"]
        return {"n": o["n"], "w": o["w"], "l": o["l"], "hit": round(o["w"] / dec, 3) if dec else None, "u": round(o["u"], 2),
                "clv": round(sum(o["clv"]) / len(o["clv"]), 4) if o["clv"] else None, **({"sent": o["sent"]} if "sent" in o else {})}
    return {"daily": {k: fin(v) for k, v in sorted(daily.items())[-30:]}, "sports": {k: fin(v) for k, v in sports.items()},
            "recent": sorted(recent, key=lambda x: x["s"], reverse=True)[:40]}
