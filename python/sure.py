"""Päivän varmimmat: lukitaan kerran päivässä klo 10 (Suomen aikaa) ja kirjataan lopputulokset.

Historia tallennetaan repon "data"-haaraan tiedostoon sure.json GitHubin rajapinnalla, josta
sovellus lukee sen (raw.githubusercontent.com). Valinta on sama kuin sovelluksen etusivulla:
kertoimet 1.60–2.50, suurin oikea todennäköisyys, ei selvästi alihinnoiteltuja, yksi veto per ottelu.
Tulokset: ESPN:n julkiset tulostaulut (NHL, NBA, jalkapallosarjat) ja Liigan oma julkinen rajapinta.
"""
import base64
import json
import os
import re
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone

try:
    from zoneinfo import ZoneInfo
    TZ = ZoneInfo("Europe/Helsinki")
except Exception:  # pragma: no cover
    TZ = timezone(timedelta(hours=2))

import value as valmod
import sources

LOCK_HOUR = 10
SURE_MIN, SURE_MAX = 1.6, 2.5
ESPN = ["hockey/nhl", "basketball/nba", "soccer/eng.1", "soccer/eng.2", "soccer/eng.3", "soccer/eng.4", "soccer/eng.5", "soccer/sco.2", "soccer/eng.fa", "soccer/eng.league_cup", "soccer/esp.1", "soccer/esp.2", "soccer/ger.1", "soccer/ger.2",
        "soccer/ita.1", "soccer/ita.2", "soccer/fra.1", "soccer/fra.2", "soccer/ned.1", "soccer/por.1", "soccer/bel.1", "soccer/sco.1",
        "soccer/tur.1", "soccer/aut.1", "soccer/sui.1", "soccer/gre.1", "soccer/den.1", "soccer/swe.1", "soccer/nor.1", "soccer/fin.1",
        "soccer/usa.1", "soccer/mex.1", "soccer/bra.1", "soccer/arg.1", "soccer/uefa.champions", "soccer/uefa.europa",
        "soccer/uefa.europa.conf", "basketball/mens-college-basketball"]
DATA_URL = "https://raw.githubusercontent.com/{repo}/data/sure.json"


def _http(url, data=None, headers=None, method=None, timeout=30):
    h = {"User-Agent": "Mozilla/5.0 (arbitraasietsija)", "Accept": "application/json"}
    h.update(headers or {})
    req = urllib.request.Request(url, data=data, headers=h, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode() or "null")


# ---------- tallennus (data-haara) ----------
def load(repo, token):
    try:
        d = _http(f"https://api.github.com/repos/{repo}/contents/sure.json?ref=data",
                  headers={"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json"})
        return json.loads(base64.b64decode(d["content"]).decode()), d["sha"]
    except urllib.error.HTTPError as e:
        if e.code == 404:
            return {"days": {}}, None
        raise


def save(repo, token, data, sha, msg):
    body = {"message": msg, "branch": "data", "content": base64.b64encode(json.dumps(data, ensure_ascii=False, indent=1).encode()).decode()}
    if sha:
        body["sha"] = sha
    _http(f"https://api.github.com/repos/{repo}/contents/sure.json", data=json.dumps(body).encode(), method="PUT",
          headers={"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json", "Content-Type": "application/json"})


# ---------- valinta ----------
# Lukitaan vain sarjoista, joiden lopputulos saadaan haettua (ESPN / Liiga) – muuten historiaa ei voi laskea
VERIFIABLE = re.compile(r"\b(nhl|nba|ncaab|college basketball|liiga|premier league|championship|league one|league two|national league|"
                        r"la ?liga|segunda|bundesliga|serie [ab]|ligue [12]|eredivisie|primeira|liga portugal|pro league|jupiler|"
                        r"premiership|s[üu]per lig|allsvenskan|eliteserien|superliga|veikkausliiga|mls|liga mx|brasileir|"
                        r"champions league|europa league|conference league|fa cup|efl cup|carabao|icehockey_liiga|basketball_nba|icehockey_nhl|soccer_)", re.I)
EXCLUDE = re.compile(r"national league (north|south)|women|naiset|\(w\)|u\d\d|reserve|youth|\bafc\b|\bcaf\b|concacaf|conmebol", re.I)


# maat, joiden sarjat löytyvät ESPN:stä (Kambin otsikossa maa suluissa, esim. "Premier League (Egypt)")
COUNTRIES = re.compile(r"\((england|scotland|spain|germany|italy|france|netherlands|portugal|belgium|turkey|t[üu]rkiye|austria|switzerland|greece|denmark|sweden|norway|finland|usa|mexico|brazil|argentina)\)", re.I)


def verifiable(ev):
    t = f"{ev.get('sport_title') or ''} {ev.get('sport_key') or ''}"
    if re.search(r"\(([^)]+)\)", ev.get("sport_title") or "") and not COUNTRIES.search(ev.get("sport_title") or ""):
        return False
    return bool(VERIFIABLE.search(t)) and not EXCLUDE.search(t + " " + ev.get("home_team", "") + " " + ev.get("away_team", ""))


def pick_top5(events, cfg, now, min_ev=-0.015):
    cands = []
    for hours in (24, 48):
        cands = []
        for ev in events:
            t = valmod._ts(ev.get("commence_time"))
            if not t or t < now + 600 or t - now > hours * 3600:
                continue
            if not verifiable(ev):
                continue
            r = valmod.main_fair(ev, cfg, now)
            if not r:
                continue
            mk, fair, ref, soft = r
            consensus = ref.startswith("Konsensus")
            if consensus and len(soft) < 4:
                continue
            for n in fair:
                offers = [(o, title) for bk, (title, outs) in soft.items() if bk not in ("polymarket", "kalshi")
                          for nn, o in outs.items() if nn == n and SURE_MIN <= o <= SURE_MAX]
                if not offers:
                    continue
                o, title = max(offers)
                p = fair[n]
                # analyysimoottori (scripts/classify.js): vain A- ja B-luokka; korkea todennäköisyys ei yksin riitä
                cls_map = cfg.get("_cls")
                c = (cls_map or {}).get(f"{ev.get('id', ev['home_team'])}|{mk}|None|{n}")
                if cls_map is not None and (not c or c["cls"] == "C"):
                    continue
                if c:
                    p = c["p"]
                evv = p * o - 1
                if p <= 0.4 or evv < max(0.0, min_ev):
                    continue
                sc = p + max(-0.02, evv) * 0.8 + (-0.02 if consensus else 0.01)
                cands.append({"event": f"{ev['home_team']} – {ev['away_team']}", "home": ev["home_team"], "away": ev["away_team"],
                              "start": ev["commence_time"], "league": ev.get("sport_title") or "", "sport": ev.get("sport_key") or "",
                              "market": mk, "pick": n, "odds": round(o, 2), "book": title, "p": round(p, 4), "ev": round(evv, 4),
                              "ref": ref, "score": round(sc, 4), "weak": False, "cls": c["cls"] if c else None, "result": None})
        if len(cands) >= 5:
            break
    cands.sort(key=lambda c: -c["score"])
    seen, out = set(), []
    for c in cands:
        k = (c["home"], c["away"])
        if k in seen:
            continue
        seen.add(k)
        out.append(c)
        if len(out) == 5:
            break
    return out


# ---------- Todennäköisimmät (osumatodennäköisyys >= 70 %) ----------
# Sama valinta kuin sovelluksen etusivun taulukossa: moottorin todennäköisyys (scripts/classify.js) vähintään 70 %,
# paras kerroin vähintään 1.40 (käyttäjän raja: pienemmillä kertoimilla ei ole pelaamisen arvoa). Lukitaan kerran päivässä seuraavan 24 tunnin ottelut, jotta osumaprosenttia voi seurata.
LIKELY_P, LIKELY_MIN_ODDS, LIKELY_MAX = 0.70, 1.40, 40


def _line_key(x):
    return "None" if x is None else "%g" % float(x)


def pick_likely(events, cfg, now, hours=24):
    cls_map = cfg.get("_cls") or {}
    mine_keys = set(cfg.get("paper_books") or [])
    out = []
    for ev in events:
        t = valmod._ts(ev.get("commence_time"))
        if not t or t < now + 600 or t - now > hours * 3600 or not verifiable(ev):
            continue
        home, away = ev.get("home_team"), ev.get("away_team")
        G = {}
        for bm in ev.get("bookmakers") or []:
            if bm["key"] in valmod.SHARP or bm["key"] in ("polymarket", "kalshi"):
                continue
            for m in bm.get("markets") or []:
                mk = m["key"]
                if mk not in ("h2h", "h2h_3_way", "totals", "spreads"):
                    continue
                upd = valmod._ts(m.get("last_update") or bm.get("last_update"))
                if upd and now - upd > cfg["max_odds_age_seconds"]:
                    continue
                for oc in m.get("outcomes") or []:
                    price = float(oc["price"])
                    if price <= 1:
                        continue
                    line = None if mk.startswith("h2h") else (oc.get("point") if mk == "totals" else (oc.get("point") if oc["name"] == home else -oc.get("point")))
                    o = G.setdefault((mk, _line_key(line), oc["name"]), {"best": None, "mine": None})
                    if not o["best"] or price > o["best"][0]:
                        o["best"] = (price, bm.get("title", bm["key"]))
                    if bm["key"] in mine_keys and (not o["mine"] or price > o["mine"][0]):
                        o["mine"] = (price, bm.get("title", bm["key"]))
        best_per = {}
        for (mk, lk, n), o in G.items():
            c = cls_map.get(f"{ev.get('id', home)}|{mk}|{lk}|{n}")
            if not c or c.get("p") is None or c["p"] < LIKELY_P or not o["best"] or o["best"][0] < LIKELY_MIN_ODDS:
                continue
            pick = {"event": f"{home} – {away}", "home": home, "away": away, "start": ev["commence_time"],
                    "league": ev.get("sport_title") or "", "sport": ev.get("sport_key") or "", "market": mk, "pick": n,
                    "p": round(c["p"], 4), "fair": round(c.get("fair") or 1 / c["p"], 3),
                    "odds": round(o["best"][0], 2), "book": o["best"][1].split(", ")[0],
                    "mine": round(o["mine"][0], 2) if o["mine"] else None, "mine_book": o["mine"][1].split(", ")[0] if o["mine"] else None,
                    "cls": c.get("cls"), "result": None}
            if mk == "totals":
                pick.update(key=f"total|ft|{lk}", sel="over" if n.lower() == "over" else "under", pick=f"{'Yli' if n.lower() == 'over' else 'Alle'} {lk}")
            elif mk == "spreads":
                hl = float(lk)   # kotijoukkueen linja
                pick.update(key=f"hcap|ft|{lk}", sel="home" if n == home else "away",
                            pick=f"{n} {(hl if n == home else -hl):+g}")
            # yksi kohde per ottelu ja markkina: todennäköisin (esim. ei sekä yli 1.5 että yli 2.5)
            k = (home, away, mk)
            if k not in best_per or pick["p"] > best_per[k]["p"]:
                best_per[k] = pick
        out += best_per.values()
    out.sort(key=lambda x: -x["p"])
    return out[:LIKELY_MAX]


def likely_summary(data):
    """Ennuste vs. toteuma ja tulos yksiköissä (1 u / veto) parhaalla ja omalla kertoimella."""
    rows = [p for d in data.get("likely", {}).values() for p in d.get("picks") or []]
    dec = [p for p in rows if p.get("result") in ("won", "lost")]
    w = sum(p["result"] == "won" for p in dec)
    own = [p for p in dec if p.get("mine")]
    return {"n": len(rows), "open": sum(p.get("result") is None for p in rows), "dec": len(dec), "won": w,
            "pred": round(sum(p["p"] for p in dec) / len(dec), 4) if dec else None,
            "u_best": round(sum((p["odds"] - 1) if p["result"] == "won" else -1 for p in dec), 2),
            "n_own": len(own), "u_own": round(sum((p["mine"] - 1) if p["result"] == "won" else -1 for p in own), 2)}


# ---------- tulokset ----------
def _espn_day(day):
    res = []
    for lg in ESPN:
        try:
            extra = "&groups=50&limit=500" if "college" in lg else ""   # kaikki NCAA D-I -ottelut, ei vain kärkipelejä
            d = _http(f"https://site.api.espn.com/apis/site/v2/sports/{lg}/scoreboard?dates={day.replace('-', '')}{extra}", timeout=20)
        except Exception:
            continue
        for e in d.get("events") or []:
            comp = (e.get("competitions") or [{}])[0]
            cs = comp.get("competitors") or []
            h = next((c for c in cs if c.get("homeAway") == "home"), None)
            a = next((c for c in cs if c.get("homeAway") == "away"), None)
            st = (e.get("status") or {}).get("type") or {}
            if not h or not a or not st.get("completed"):
                continue
            det = st.get("shortDetail") or ""
            nreg = 3 if lg.startswith("hockey") else 4 if lg.startswith("basketball") else 2
            def reg(c):
                ls = [float(x.get("value") or 0) for x in (c.get("linescores") or [])]
                return int(sum(ls[:nreg])) if len(ls) >= nreg else None
            res.append({"home_team": h["team"]["displayName"], "away_team": a["team"]["displayName"], "commence_time": e.get("date"),
                        "hs": int(h.get("score") or 0), "as": int(a.get("score") or 0), "extra": bool(re.search(r"OT|SO|AET|Pen", det)),
                        "rh": reg(h), "ra": reg(a), "id": e.get("id"), "lg": lg, "detail": det, "src": "ESPN"})
    return res


_liiga_cache = None


def _liiga():
    global _liiga_cache
    if _liiga_cache is not None:
        return _liiga_cache
    out = []
    now = datetime.now(TZ)
    season = now.year + 1 if now.month >= 7 else now.year
    for tour in ("runkosarja", "playoffs"):
        try:
            for g in _http(f"https://liiga.fi/api/v2/games?tournament={tour}&season={season}", timeout=40) or []:
                if not g.get("ended"):
                    continue
                h, a = g.get("homeTeam") or {}, g.get("awayTeam") or {}
                per = [x for x in (g.get("periods") or []) if x.get("category") == "NORMAL"]
                pl = {}
                for tm in (h, a):
                    for ge in tm.get("goalEvents") or []:
                        if (ge.get("period") or 0) > 4:
                            continue   # voittolaukauskilpailu ei ole maali tilastoissa
                        sp = ge.get("scorerPlayer") or {}
                        k = pkey(f"{sp.get('firstName', '')} {sp.get('lastName', '')}")
                        pl.setdefault(k, {"g": 0, "a": 0})["g"] += 1
                        for ap in ge.get("assistantPlayers") or []:
                            pl.setdefault(pkey(f"{ap.get('firstName', '')} {ap.get('lastName', '')}"), {"g": 0, "a": 0})["a"] += 1
                out.append({"home_team": h.get("teamName"), "away_team": a.get("teamName"), "commence_time": g.get("start"),
                            "hs": int(h.get("goals") or 0), "as": int(a.get("goals") or 0), "players": pl, "shots": False,
                            "rh": sum(int(x.get("homeTeamGoals") or 0) for x in per) if per else None,
                            "ra": sum(int(x.get("awayTeamGoals") or 0) for x in per) if per else None,
                            "extra": (g.get("finishedType") or "") != "ENDED_DURING_REGULAR_GAME_TIME", "detail": g.get("finishedType") or "", "src": "Liiga"})
        except Exception:
            pass
    _liiga_cache = out
    return out


def pkey(n):
    import unicodedata
    s = unicodedata.normalize("NFD", str(n or "")).encode("ascii", "ignore").decode().lower()
    s = re.sub(r"[^a-z0-9, -]", "", s).strip()
    if "," in s:
        l, f = [x.strip() for x in s.split(",", 1)]
        s = f"{f} {l}"
    w = [x for x in re.split(r"[\s-]+", s) if x]
    return f"{w[-1]} {w[0][0]}" if len(w) >= 2 else (w[0] if w else "")


_espn_players = {}


def _espn_box(g):
    """Pelaajatilastot ESPN:n otteluraportista: {pkey: {g, a, s}}."""
    k = (g.get("lg"), g.get("id"))
    if k in _espn_players:
        return _espn_players[k]
    out = {}
    try:
        d = _http(f"https://site.api.espn.com/apis/site/v2/sports/{g['lg']}/summary?event={g['id']}", timeout=20)
        for team in (d.get("boxscore") or {}).get("players") or []:
            for st in team.get("statistics") or []:
                labels = [str(x).upper() for x in (st.get("labels") or [])]
                keys = [str(x).lower() for x in (st.get("keys") or [])]
                def ix(*names):
                    for n in names:
                        if n.upper() in labels:
                            return labels.index(n.upper())
                        if n.lower() in keys:
                            return keys.index(n.lower())
                    return None
                ig, ia, isg = ix("G", "goals"), ix("A", "assists"), ix("S", "SOG", "shotsTotal", "shots")
                for at in st.get("athletes") or []:
                    vals = at.get("stats") or []
                    nm = pkey((at.get("athlete") or {}).get("displayName"))
                    num = lambda i: int(float(vals[i])) if i is not None and i < len(vals) and str(vals[i]).replace(".", "", 1).isdigit() else None
                    o = out.setdefault(nm, {"g": 0, "a": 0, "s": None})
                    if num(ig) is not None: o["g"] = num(ig)
                    if num(ia) is not None: o["a"] = num(ia)
                    if num(isg) is not None: o["s"] = num(isg)
        # jalkapallo: maalit tapahtumista
        for ev in d.get("keyEvents") or []:
            if "goal" in str((ev.get("type") or {}).get("text", "")).lower() and not ev.get("ownGoal"):
                for pa in (ev.get("participants") or [])[:1]:
                    nm = pkey((pa.get("athlete") or {}).get("displayName"))
                    out.setdefault(nm, {"g": 0, "a": 0, "s": None})["g"] += 1
    except Exception:
        pass
    _espn_players[k] = out
    return out


def settle_special(p, g):
    """Yli/alle, tasoitus, joukkueen maalit, molemmat tekevät maalin, pelaajavedot -> 'won' / 'lost' / None (ei tiedetä)."""
    parts = p["key"].split("|")
    k = parts[0]
    if k in ("total", "hcap", "btts") or k.startswith("tt-"):
        per = parts[1]
        hs, as_ = (g["hs"], g["as"]) if per in ("ot", "ft") else (g.get("rh"), g.get("ra"))
        if hs is None or as_ is None:
            return None, ""
        line = float(parts[2]) if len(parts) > 2 and parts[2] not in ("",) else None
        if k == "btts":
            ok = (hs > 0 and as_ > 0) == (p["sel"] == "yes")
        elif k == "total" or k.startswith("tt-"):
            v = hs + as_ if k == "total" else hs if k == "tt-home" else as_
            if v == line:
                return "void", f"{v}"
            ok = (v > line) == (p["sel"] == "over")
        else:  # tasoitus kotijoukkueen linjalla
            diff = hs - as_ + line
            if diff == 0:
                return "void", f"{hs}–{as_}"
            ok = (diff > 0) == (p["sel"] == "home")
        return ("won" if ok else "lost"), f"{hs}–{as_}" + (" (vp)" if per == "rt" else "")
    if k in ("score", "pts", "ast", "sog"):
        players = g.get("players")
        if players is None and g.get("src") == "ESPN":
            players = _espn_box(g)
        if not players:
            return None, ""
        pk = parts[3] if k != "sog" else parts[3]
        st = players.get(pk)
        if st is None:
            return None, ""   # ei pelannut tai nimi ei täsmää -> odotetaan, lopulta "ei tulosta"
        if k == "sog":
            if st.get("s") is None:
                return None, ""
            v, line = st["s"], float(parts[2])
            return ("won" if (v > line) == (p["sel"] == "over") else "lost"), f"{v} laukausta"
        n = int(parts[1])
        v = st["g"] if k == "score" else st["a"] if k == "ast" else st["g"] + st["a"]
        hit = v >= n
        unit = "maalia" if k == "score" else "syöttöä" if k == "ast" else "pistettä"
        return ("won" if hit == (p["sel"] == "yes") else "lost"), f"{v} {unit}"
    return None, ""


def settle(day_picks, now):
    """Täydentää ratkenneiden kohteiden tuloksen. Palauttaa muuttuneiden määrän."""
    todo = [p for p in day_picks if p.get("result") is None and valmod._ts(p["start"]) and now > valmod._ts(p["start"]) + 1.6 * 3600]
    if not todo:
        return 0
    days = sorted({datetime.fromtimestamp(valmod._ts(p["start"]), timezone.utc).strftime("%Y-%m-%d") for p in todo})
    finals = []
    for d in days:
        finals += _espn_day(d)
        # ESPN:n päivä on Yhdysvaltain aikaa: myös edellinen päivä
        finals += _espn_day((datetime.strptime(d, "%Y-%m-%d") - timedelta(days=1)).strftime("%Y-%m-%d"))
    if any("liiga" in (p.get("league") or "").lower() or "liiga" in (p.get("sport") or "") for p in todo):
        finals += _liiga()
    n = 0
    for p in todo:
        ref = {"home_team": p["home"], "away_team": p["away"], "commence_time": p["start"]}
        g = next((f for f in finals if sources.same_event(f, ref) == 1), None)
        if not g:
            if now > valmod._ts(p["start"]) + 3 * 86400:
                p["result"], p["note"] = "void", "tulosta ei löytynyt"
                n += 1
            continue
        if p.get("key"):
            r, txt = settle_special(p, g)
            if r:
                p["result"], p["final"], p["src"] = r, txt, g["src"]
                n += 1
            elif now > valmod._ts(p["start"]) + 3 * 86400:
                p["result"], p["note"] = "void", "tulosta ei löytynyt"
                n += 1
            continue
        hs, as_ = g["hs"], g["as"]
        if p["market"] == "h2h_3_way" and g["extra"]:
            win = "Draw"                         # varsinainen peliaika päättyi tasan
        elif hs > as_:
            win = p["home"]
        elif as_ > hs:
            win = p["away"]
        else:
            win = "Draw"
        p["result"] = "won" if p["pick"] == win else "lost"
        p["final"] = f"{hs}–{as_}" + (" (ja/vl)" if g["extra"] else "")
        p["src"] = g["src"]
        n += 1
    return n


LG_LABEL = {"liiga": "Liiga", "nhl": "NHL", "shl": "SHL", "epl": "Premier League", "laliga": "La Liga", "bundesliga": "Bundesliga",
            "seriea": "Serie A", "ligue1": "Ligue 1", "ucl": "Champions League", "uel": "Europa League", "veikkausliiga": "Veikkausliiga", "nba": "NBA"}


def pick_props(props, now):
    """Yli/alle-vedot (ottelun ja joukkueen maalit) ja pelaajavedot lukitukseen – kumpaakin 3."""
    def mk(p, kind):
        return {"event": p["event"], "home": p["home"], "away": p["away"], "start": p["start"], "league": LG_LABEL.get(p.get("league"), p.get("league", "")),
                "key": p["key"], "sel": p.get("sel"), "market": p.get("market", ""), "pick": p.get("outcome", ""), "odds": round(p["odds"], 2),
                "book": (p.get("title") or "").split(", ")[0], "p": round(1 / p["fair"], 4) if p.get("fair") else None, "ev": round(p.get("ev") or 0, 4),
                "ref": " + ".join(p.get("refs") or []) or ("arvio muiden kertoimista" if p.get("kind") == "diff" else ""), "kind": kind,
                "est": p.get("kind") == "diff", "result": None}
    out = {"specials": [], "players": []}
    for hours in (24, 48):
        fut = [p for p in props if p.get("kind") in ("value", "diff") and valmod._ts(p["start"]) and now + 600 < valmod._ts(p["start"]) < now + hours * 3600]
        sp = sorted([p for p in fut if p["kind"] == "value" and not p.get("player") and re.match(r"^(total|tt-)", p["key"]) and 1.5 <= p["odds"] <= 2.8],
                    key=lambda p: -(p["ev"] * (1.5 if p.get("sharpRef") else 1)))
        pl = sorted([p for p in fut if p.get("player") and p["odds"] <= 6 and re.match(r"^(score|pts|ast|sog)\|", p["key"])],
                    key=lambda p: -((p["ev"] if p["kind"] == "value" else (p.get("ratio", 1) - 1) * 0.2)))
        seen, a = set(), []
        for p in sp:
            if p["event"] in seen: continue
            seen.add(p["event"]); a.append(mk(p, "special"))
            if len(a) == 3: break
        seen, b = set(), []
        for p in pl:
            k = p["key"].split("|")[-1]
            if k in seen: continue
            seen.add(k); b.append(mk(p, "player"))
            if len(b) == 3: break
        out = {"specials": a, "players": b}
        if len(a) >= 3 and len(b) >= 3:
            break
    return out


def run(events, cfg, now):
    """Lukitsee päivän top 5:n klo 10 jälkeen (kerran päivässä) ja kirjaa tulokset."""
    repo, token = os.environ.get("GITHUB_REPOSITORY"), os.environ.get("GITHUB_TOKEN")
    if not repo or not token:
        print("  Varmimmat: ei GitHub-tunnusta (vain Actionsissa)")
        return
    data, sha = load(repo, token)
    local = datetime.fromtimestamp(now, TZ)
    today = local.strftime("%Y-%m-%d")
    changed, msg = False, []
    cur = data["days"].get(today)
    # Kertaluonteinen uudelleenlukitus: vanhalla säännöllä (ilman tulosrajausta) lukittu lista vaihdetaan,
    # jos yksikään sen peli ei ole vielä alkanut
    relock = cur is not None and ((cur.get("v", 1) < 3 and len(cur["picks"]) < 5 and all(valmod._ts(p["start"]) > now for p in cur["picks"]))
                                  or (not cur["picks"] and local.hour < 20))   # tyhjä lukitus (esim. vanhentunut data klo 10) korvataan
    if local.hour >= LOCK_HOUR and (cur is None or relock):
        picks = pick_top5(events, cfg, now)
        # Ei täytetä alihinnoitelluilla kohteilla: vähemmän (tai ei yhtään) on parempi kuin negatiivinen odotusarvo.
        keep = {k: cur[k] for k in ("specials", "players") if cur and cur.get(k) and any(valmod._ts(p["start"]) <= now for p in cur[k])}
        data["days"][today] = {"locked": int(now), "picks": picks, "v": 3, **pick_props(cfg.get("_props") or [], now), **keep}
        if relock:
            data["days"][today]["note"] = "lukittu uudelleen: vain sarjat, joiden tulos saadaan haettua"
        changed = True
        msg.append(f"lukittu {len(picks)}")
        print(f"  Varmimmat lukittu {today} klo {local.strftime('%H.%M')}: " + "; ".join(f"{p['pick']} {p['odds']:.2f} ({p['event']})" for p in picks))
    # erikois- ja pelaajavedot lisätään myös jo lukittuun päivään, jos niitä ei vielä ole (eikä mikään ole alkanut)
    cur = data["days"].get(today)
    if cur is not None and "specials" not in cur and cfg.get("_props"):
        extra = pick_props(cfg["_props"], now)
        if extra["specials"] or extra["players"]:
            cur.update(extra)
            changed = True
            msg.append(f"erikois {len(extra['specials'])}, pelaaja {len(extra['players'])}")
            print("  Varmimmat: erikois- ja pelaajavedot lisätty: " + "; ".join(f"{p['pick']} {p['odds']:.2f}" for p in extra["specials"] + extra["players"]))
    # Todennäköisimmät: oma lukitus (ei vaikuta varmimpiin eikä kalibrointiin)
    L = data.setdefault("likely", {})
    lc = L.get(today)
    if local.hour >= LOCK_HOUR and cfg.get("_cls") is not None and (lc is None or (not lc["picks"] and local.hour < 20)):
        lp = pick_likely(events, cfg, now)
        if lp or lc is None:
            L[today] = {"locked": int(now), "picks": lp}
            changed = True
            msg.append(f"todennäköisimmät {len(lp)}")
            print(f"  Todennäköisimmät lukittu {today}: {len(lp)} kohdetta")
    n = 0
    for d in sorted(L)[-5:]:
        n += settle(L[d].get("picks") or [], now)
    for d in sorted(data["days"])[-5:]:
        for sec in ("picks", "specials", "players"):
            n += settle(data["days"][d].get(sec) or [], now)
    if n:
        changed = True
        msg.append(f"{n} tulosta")
    # ehdotusten seurannan tiivistelmä sovellukselle (enintään kerran tunnissa)
    if cfg.get("_tipstats") is not None and (now - data.get("tipstats_t", 0) > 3600 or changed):
        data["tipstats"], data["tipstats_t"] = cfg["_tipstats"], int(now)
        # kalibrointi: ehdotukset + lukitut kohteet
        import tips as _tips
        items = list(cfg.get("_tipcal") or [])
        for d in data["days"].values():
            for sec in ("picks", "specials", "players"):
                for p in d.get(sec) or []:
                    if p.get("result") in ("won", "lost") and p.get("p"):
                        items.append((p["p"], p["result"] == "won"))
        data["calib"] = _tips.calib(items)
        if cfg.get("_tiprep"):
            data["tiprep"] = cfg["_tiprep"]
        changed = True
        msg.append("seuranta")
    if changed or "likely_sum" not in data:
        data["likely_sum"] = likely_summary(data)
        changed = True
    # vanhat pois (säilytetään 180 pv)
    for d in sorted(L)[:-180]:
        del L[d]
    for d in sorted(data["days"])[:-180]:
        del data["days"][d]
        changed = True
    if changed:
        data["updated"] = int(now)
        save(repo, token, data, sha, "Varmimmat: " + ", ".join(msg or ["päivitys"]))
        print(f"  Varmimmat tallennettu ({', '.join(msg)})")
    else:
        print("  Varmimmat: ei muutoksia")
