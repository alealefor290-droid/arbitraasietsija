"""
Arvovedot taustahakuun. Sama logiikka kuin sovelluksen VALUE (index.html).

Oikea todennäköisyys = terävien vedonvälittäjien (Pinnacle, pörssit) katteeton kerroin, tai jos
niitä ei ole, vähintään min_books vedonvälittäjän mediaani (konsensus). Arvoveto, kun
p × netto-kerroin − 1 ≥ value_min_ev.
"""

import json
import re
from datetime import datetime

SHARP = {"pinnacle": "Pinnacle", "betfair_ex_eu": "Betfair", "betfair_ex_uk": "Betfair", "betfair_ex_au": "Betfair",
         "matchbook": "Matchbook", "smarkets": "Smarkets", "polymarket": "Polymarket", "kalshi": "Kalshi"}
LABEL = {"h2h": "Voittaja", "h2h_3_way": "1X2 varsinainen peliaika", "totals": "Yli/alle", "spreads": "Tasoitus"}


def _ts(s):
    try:
        return datetime.fromisoformat(str(s).replace("Z", "+00:00")).timestamp()
    except Exception:
        return None


def _median(a):
    a = sorted(a)
    n = len(a)
    return a[n // 2] if n % 2 else (a[n // 2 - 1] + a[n // 2]) / 2


def _outcome_label(market, name, line, ev):
    if market == "totals":
        return ("Yli " if name == "Over" else "Alle ") + f"{line:g}"
    if market == "spreads":
        pt = line if name == ev.get("home_team") else -line
        return f"{name} {pt:+g}"
    return "Tasapeli" if name == "Draw" else name


KAMBI_RX = re.compile(r"^kambi_|^(unibet|paf|leovegas|leo)(_|$)")


def family(k):
    """Hinnoittelija: Kambin operaattorit (Unibet, Paf, LeoVegas) ovat yksi lähde (sama sääntö kuin lib/engine.js)."""
    return "kambi" if KAMBI_RX.match(str(k)) else k


def by_family(novig, names):
    """{avain: {lopputulos: p}} -> {perhe: {lopputulos: p}}, perheen sisällä keskiarvo."""
    F = {}
    for k, v in novig.items():
        F.setdefault(family(k), []).append(v)
    return {f: {n: sum(x[n] for x in xs) / len(xs) for n in names} for f, xs in F.items()}


def find_values(events, cfg, now):
    markets = set(cfg["markets"]) | ({"h2h_3_way"} if "h2h" in cfg["markets"] else set()) | set(cfg.get("value_extra_markets", []))
    comm = cfg.get("commissions", {})
    allow = set(cfg.get("value_books") or cfg.get("allowed_bookmakers") or [])
    min_ev = cfg.get("value_min_ev", 3.0) / 100
    my_books = set(cfg.get("paper_books") or [])
    res = []
    for ev in events:
        start = _ts(ev.get("commence_time"))
        if not start or start <= now:
            continue
        home = ev.get("home_team")
        G = {}
        for bm in ev.get("bookmakers") or []:
            for m in bm.get("markets") or []:
                mk = m["key"]
                if mk not in markets:
                    continue
                upd = _ts(m.get("last_update") or bm.get("last_update"))
                if upd and now - upd > cfg["max_odds_age_seconds"]:
                    continue
                for oc in m.get("outcomes") or []:
                    price = float(oc["price"])
                    if price <= 1:
                        continue
                    if mk.startswith("h2h"):
                        line = None
                    elif mk == "spreads":
                        line = oc.get("point") if oc["name"] == home else -oc.get("point")
                    else:
                        line = oc.get("point")
                    g = G.setdefault((mk, line), {})
                    b = g.setdefault(bm["key"], {"title": bm.get("title", bm["key"]), "outs": {}})
                    c = comm.get(bm["key"], 0.0)
                    b["outs"][oc["name"]] = (price, 1 + (price - 1) * (1 - c))

        for (mk, line), books in G.items():
            names = sorted({n for b in books.values() for n in b["outs"]})
            if not 2 <= len(names) <= 3:
                continue
            novig = {}
            for k, b in books.items():
                if not all(n in b["outs"] for n in names):
                    continue
                s = sum(1 / b["outs"][n][0] for n in names)
                if 0.97 <= s <= 1.25:
                    novig[k] = {n: (1 / b["outs"][n][0]) / s for n in names}
            sharp = [k for k in novig if k in SHARP]
            if sharp:
                fair = {n: sum(novig[k][n] for k in sharp) / len(sharp) for n in names}
                ref = " + ".join(dict.fromkeys(SHARP[k] for k in sharp))
                ref_keys = set(sharp)
            elif len(by_family(novig, names)) >= cfg.get("value_min_books", 4):
                fn = by_family(novig, names)
                fair = {n: _median([fn[f][n] for f in fn]) for n in names}
                t = sum(fair.values())
                fair = {n: v / t for n, v in fair.items()}
                ref, ref_keys = f"Konsensus {len(fn)} vv.", set()
            else:
                continue
            # Suoja: viite poikkeaa vedonvälittäjien yhteisestä arviosta yli 12 %-yksikköä -> todennäköisesti eri ottelu
            bkf = by_family({k: v for k, v in novig.items() if k not in ref_keys}, names)
            if ref_keys and bkf and any(abs(fair[n] - _median([bkf[f][n] for f in bkf])) > 0.12 for n in names):
                continue
            for n in names:
                p = fair[n]
                cands = sorted(((p * b["outs"][n][1] - 1, k, b["title"], b["outs"][n][0], b["outs"][n][1])
                                for k, b in books.items() if n in b["outs"] and k not in ref_keys), reverse=True)
                pick = next((c for c in cands if not allow or c[1] in allow), None)
                if not pick:
                    continue
                evv, k, title, raw, eff = pick
                if evv < min_ev or raw > cfg.get("value_max_odds", 10) or raw < cfg.get("value_min_odds", 1.2):
                    continue
                # Suoja: muut vedonvälittäjät samaa mieltä kertoimesta mutta viite kaukana -> vika viitteessä
                rest = [c[3] for c in cands if c[1] != k]
                if evv > 0.25 and rest and abs(raw / _median(rest) - 1) < 0.05:
                    continue
                kelly = max(0.0, (p * eff - 1) / (eff - 1)) * cfg.get("value_kelly_fraction", 0.25)
                stake = min(kelly, cfg.get("value_max_stake_pct", 0.05)) * cfg["bankroll"]
                if cfg.get("round_to"):
                    stake = max(cfg["round_to"], round(stake / cfg["round_to"]) * cfg["round_to"])
                mine = [(b["outs"][n][0], b["title"]) for kk, b in books.items() if kk in my_books and n in b["outs"]]
                res.append({
                    "key": f"{ev.get('id', home)}|{mk}|{line}|{n}|{k}",
                    "event": f"{home} – {ev.get('away_team')}", "sport": ev.get("sport_title", ev.get("sport_key")),
                    "start": ev.get("commence_time"), "market": LABEL.get(mk, mk), "outcome": _outcome_label(mk, n, line, ev),
                    "book": k, "title": title, "raw": raw, "p": p, "fair": 1 / p, "ev": evv, "stake": stake, "ref": ref,
                    "suspicious": evv * 100 >= cfg.get("value_suspicious_ev", 25),
                    # käyttäjän paras kerroin omilla vedonvälittäjillä (paper_books): vain näyttöön, ei vaikuta valintaan
                    "mine": ({"raw": max(mine)[0], "title": max(mine)[1]} if mine else None),
                })
    return sorted(res, key=lambda v: -v["ev"])


def classify(events, cfg, now):
    """Luokittelee arvovedot samalla analyysimoottorilla kuin sovellus (scripts/classify.js, Node).
    Palauttaa {avain: {cls, ev, ...}} tai None, jos luokittelu ei onnistu (silloin ilmoituksia ei lähetetä)."""
    import subprocess, os
    here = os.path.dirname(os.path.abspath(__file__))
    try:
        import sources
        app = sources.APP_URL
    except Exception:
        app = None
    body = json.dumps({"events": events, "comm": cfg.get("commissions", {}), "maxAge": cfg.get("max_odds_age_seconds", 3600),
                       "now": int(now * 1000), "appUrl": app})
    try:
        r = subprocess.run(["node", os.path.join(here, "..", "scripts", "classify.js")], input=body, capture_output=True, text=True, timeout=90)
        if r.returncode != 0:
            print(f"  Luokittelu epäonnistui: {r.stderr[-300:]}")
            return None
        return json.loads(r.stdout or "{}")
    except Exception as e:
        print(f"  Luokittelu epäonnistui: {e}")
        return None


def class_key(v):
    """Arvoveton avain luokittelijan muodossa (linja normalisoitu: 2.0 -> 2)."""
    parts = v["key"].split("|")
    eid, mk, line, n = "|".join(parts[:-4]), parts[-4], parts[-3], parts[-2]
    if line != "None":
        try:
            line = "%g" % float(line)
        except ValueError:
            pass
    return f"{eid}|{mk}|{line}|{n}"


def mine_text(v):
    """Rivi: käyttäjän oma kerroin, sen odotusarvo moottorin todennäköisyydellä ja kerroin, jolla veto vielä kannattaa."""
    e = v.get("eng") or {}
    fair = e.get("fair", v["fair"])
    cut = e.get("cutoff", fair)
    m = v.get("mine")
    if not m:
        return f"Omilla vv:llä ei kerrointa · kannattaa vain ≥ {cut:.2f}"
    ev = m["raw"] / fair - 1
    verdict = "kannattaa" if m["raw"] >= cut else ("niukka" if ev > 0 else "EI kannata")
    return f"Sinun: {m['title'].split(', ')[0]} {m['raw']:.2f} ({ev * 100:+.1f} %, {verdict}) · kannattaa vain ≥ {cut:.2f}"


def value_text(v):
    warn = "⚠️ EPÄILYTTÄVÄ – tarkista\n" if v["suspicious"] else ""
    return (f"{warn}💎 +{v['ev'] * 100:.1f} % EV · {v['sport']}\n{v['event']} | {v['market']}\n"
            f"{v['outcome']} @ {v['title']} {v['raw']:.2f} (oikea {v['fair']:.2f}, {v['p'] * 100:.0f} %)\n"
            f"Viite: {v['ref']} · panos {v['stake']:.0f} € · alkaa {v['start']}"
            + f"\n{mine_text(v)}"
            + (f"\nLuokka {v['cls']} · reilu {v['eng']['fair']:.2f}, ei kiinnostava alle {v['eng']['cutoff']:.2f} · EV alarajalla {v['eng']['evLow'] * 100:+.1f} %" if v.get("eng") else ""))


# ================================================================ kertoimien liike

def main_fair(ev, cfg, now, min_books=2):
    """Ottelun päämarkkinan (h2h tai h2h_3_way) oikea todennäköisyys ja pehmeiden vedonvälittäjien kertoimet.
    Palauttaa (market, fair{lopputulos: p}, ref, {bookkey: (title, {lopputulos: kerroin})}) tai None."""
    comm = cfg.get("commissions", {})
    for mk in ("h2h", "h2h_3_way"):
        books = {}
        for bm in ev.get("bookmakers") or []:
            for m in bm.get("markets") or []:
                if m["key"] != mk:
                    continue
                upd = _ts(m.get("last_update") or bm.get("last_update"))
                if upd and now - upd > cfg["max_odds_age_seconds"]:
                    continue
                books[bm["key"]] = (bm.get("title", bm["key"]), {o["name"]: float(o["price"]) for o in m.get("outcomes") or [] if float(o["price"]) > 1})
        names = sorted({n for _, o in books.values() for n in o})
        if not 2 <= len(names) <= 3:
            continue
        novig = {}
        for k, (_, o) in books.items():
            if all(n in o for n in names):
                s = sum(1 / o[n] for n in names)
                if 0.97 <= s <= 1.25:
                    novig[k] = {n: (1 / o[n]) / s for n in names}
        sharp = [k for k in novig if k in SHARP]
        if sharp:
            fair = {n: sum(novig[k][n] for k in sharp) / len(sharp) for n in names}
            ref = " + ".join(dict.fromkeys(SHARP[k] for k in sharp))
            bkf = by_family({k: v for k, v in novig.items() if k not in SHARP}, names)
            if bkf and any(abs(fair[n] - _median([bkf[f][n] for f in bkf])) > 0.12 for n in names):
                continue
        elif len(by_family(novig, names)) >= min_books:
            fn = by_family(novig, names)
            fair = {n: _median([fn[f][n] for f in fn]) for n in names}
            t = sum(fair.values())
            fair = {n: v / t for n, v in fair.items()}
            ref = f"Konsensus {len(fn)} vv."
        else:
            continue
        soft = {k: v for k, v in books.items() if k not in SHARP}
        return mk, fair, ref, soft
    return None


def find_moves(db, events, cfg, now):
    """Tallentaa kertoimet ja palauttaa uudet liikehälytykset: oikea todennäköisyys noussut ≥ move_min_pp
    mutta jonkin vedonvälittäjän kerroin ei ole lyhentynyt ja odotettu tuotto on nyt ≥ move_min_ev."""
    import json as _j
    db.execute("CREATE TABLE IF NOT EXISTS hist (key TEXT PRIMARY KEY, start TEXT, name TEXT, first_t REAL, first TEXT, last_t REAL, last TEXT)")
    db.execute("CREATE TABLE IF NOT EXISTS moves_sent (key TEXT PRIMARY KEY, t REAL)")
    min_pp = cfg.get("move_min_pp", 4.0) / 100
    min_ev = cfg.get("move_min_ev", 2.0) / 100
    out = []
    for ev in events:
        start = _ts(ev.get("commence_time"))
        if not start or start <= now or start - now > 10 * 86400:
            continue
        r = main_fair(ev, cfg, now)
        if not r:
            continue
        mk, fair, ref, soft = r
        key = f"{ev.get('home_team')}|{ev.get('away_team')}|{str(ev.get('commence_time'))[:10]}"
        snap = _j.dumps({"f": fair, "b": {k: o for k, (_, o) in soft.items()}, "r": ref})
        row = db.execute("SELECT first FROM hist WHERE key=?", (key,)).fetchone()
        if row is None:
            db.execute("INSERT INTO hist VALUES (?,?,?,?,?,?,?)", (key, ev.get("commence_time"), f"{ev.get('home_team')} – {ev.get('away_team')}", now, snap, now, snap))
            continue
        db.execute("UPDATE hist SET last_t=?, last=? WHERE key=?", (now, snap, key))
        first = _j.loads(row[0])
        for n, p in fair.items():
            p0 = first["f"].get(n)
            if p0 is None or p - p0 < min_pp:
                continue
            for bk, (title, o) in soft.items():
                was = first["b"].get(bk, {}).get(n)
                if not o.get(n) or not was or o[n] < was * 0.99:
                    continue
                c = cfg.get("commissions", {}).get(bk, 0)
                evv = p * (1 + (o[n] - 1) * (1 - c)) - 1
                mkey = f"{key}|{n}|{bk}"
                if evv < min_ev or db.execute("SELECT 1 FROM moves_sent WHERE key=?", (mkey,)).fetchone():
                    continue
                out.append({"key": mkey, "event": f"{ev.get('home_team')} – {ev.get('away_team')}", "sport": ev.get("sport_title"),
                            "start": ev.get("commence_time"), "outcome": _outcome_label(mk, n, None, ev), "title": title,
                            "raw": o[n], "was": was, "p0": p0, "p": p, "ev": evv, "ref": ref, "mk": mk, "n": n})
    db.execute("DELETE FROM hist WHERE start < ?", (datetime.utcfromtimestamp(now).isoformat(),))
    db.commit()
    return sorted(out, key=lambda m: -m["ev"])


def mark_moves_sent(db, moves, now):
    db.executemany("INSERT OR REPLACE INTO moves_sent VALUES (?,?)", [(m["key"], now) for m in moves])
    db.execute("DELETE FROM moves_sent WHERE t < ?", (now - 7 * 86400,))
    db.commit()
