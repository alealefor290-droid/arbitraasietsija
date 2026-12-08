"""
Arvovedot taustahakuun. Sama logiikka kuin sovelluksen VALUE (index.html).

Oikea todennäköisyys = terävien vedonvälittäjien (Pinnacle, pörssit) katteeton kerroin, tai jos
niitä ei ole, vähintään min_books vedonvälittäjän mediaani (konsensus). Arvoveto, kun
p × netto-kerroin − 1 ≥ value_min_ev.
"""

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


def find_values(events, cfg, now):
    markets = set(cfg["markets"]) | ({"h2h_3_way"} if "h2h" in cfg["markets"] else set()) | set(cfg.get("value_extra_markets", []))
    comm = cfg.get("commissions", {})
    allow = set(cfg.get("value_books") or cfg.get("allowed_bookmakers") or [])
    min_ev = cfg.get("value_min_ev", 3.0) / 100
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
            elif len(novig) >= cfg.get("value_min_books", 4):
                fair = {n: _median([novig[k][n] for k in novig]) for n in names}
                t = sum(fair.values())
                fair = {n: v / t for n, v in fair.items()}
                ref, ref_keys = f"Konsensus {len(novig)} vv.", set()
            else:
                continue
            # Suoja: viite poikkeaa vedonvälittäjien yhteisestä arviosta yli 12 %-yksikköä -> todennäköisesti eri ottelu
            bk = [k for k in novig if k not in ref_keys]
            if ref_keys and bk and any(abs(fair[n] - _median([novig[k][n] for k in bk])) > 0.12 for n in names):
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
                res.append({
                    "key": f"{ev.get('id', home)}|{mk}|{line}|{n}|{k}",
                    "event": f"{home} – {ev.get('away_team')}", "sport": ev.get("sport_title", ev.get("sport_key")),
                    "start": ev.get("commence_time"), "market": LABEL.get(mk, mk), "outcome": _outcome_label(mk, n, line, ev),
                    "book": k, "title": title, "raw": raw, "p": p, "fair": 1 / p, "ev": evv, "stake": stake, "ref": ref,
                    "suspicious": evv * 100 >= cfg.get("value_suspicious_ev", 25),
                })
    return sorted(res, key=lambda v: -v["ev"])


def value_text(v):
    warn = "⚠️ EPÄILYTTÄVÄ – tarkista\n" if v["suspicious"] else ""
    return (f"{warn}💎 +{v['ev'] * 100:.1f} % EV · {v['sport']}\n{v['event']} | {v['market']}\n"
            f"{v['outcome']} @ {v['title']} {v['raw']:.2f} (oikea {v['fair']:.2f}, {v['p'] * 100:.0f} %)\n"
            f"Viite: {v['ref']} · panos {v['stake']:.0f} € · alkaa {v['start']}")
