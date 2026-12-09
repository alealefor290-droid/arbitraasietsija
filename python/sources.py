"""
Lisälähteet arbitraasihakuun: Kambi-alustan vedonvälittäjät (Unibet, Paf, ...) ja otteluiden
yhdistäminen The Odds API:n tapahtumiin. Sama logiikka kuin api/odds.js ja lib/oddsmerge.js.
"""

import json
import re
import time
import unicodedata
import urllib.request
from datetime import datetime, timezone

BASE = "https://eu-offering-api.kambicdn.com/offering/v2018"
TITLES = {"ub": "Unibet", "paf": "Paf", "ubse": "Unibet SE", "ubnl": "Unibet NL", "ubuk": "Unibet UK",
          "svenskaspel": "Svenska Spel", "atg": "ATG", "leo": "LeoVegas", "rsnj": "BetRivers"}
OK = re.compile(r"^[a-z0-9_]{2,20}$")
PATH = re.compile(r"^[a-z0-9_]{2,30}(/[a-z0-9_]{2,40}){0,3}$")
# The Odds API -sarja -> Kambi-polku, jotta samat ottelut löytyvät molemmista
LEAGUES = {"soccer_epl": "football/england/premier_league", "soccer_spain_la_liga": "football/spain/la_liga",
           "soccer_germany_bundesliga": "football/germany/bundesliga", "soccer_italy_serie_a": "football/italy/serie_a",
           "soccer_france_ligue_one": "football/france/ligue_1", "soccer_uefa_champs_league": "football/champions_league",
           "soccer_uefa_europa_league": "football/europa_league", "icehockey_nhl": "ice_hockey/nhl",
           "icehockey_liiga": "ice_hockey/finland/liiga", "basketball_nba": "basketball/nba", "basketball_euroleague": "basketball/euroleague"}


def kpath(p):
    a = p.split("/")
    return "/".join(a + ["all"] * (4 - len(a)))


# ================================================================ Kambi

def _get(url, timeout=15):
    req = urllib.request.Request(url, headers={"Accept": "application/json", "User-Agent": "Mozilla/5.0 (arbitraasietsija)"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode())


def convert(row, op, sport, now_iso):
    ev = row.get("event") or {}
    if not ev.get("homeName") or not ev.get("awayName") or ev.get("state") in ("STARTED", "FINISHED"):
        return None
    # E-urheilu ja virtuaaliottelut pois (esim. "Esports Battle", "Man City (Kavviro)")
    path_names = " ".join((x.get("englishName") or x.get("name") or "") for x in ev.get("path") or [])
    if re.search(r"e-?sports?|esoccer|ebasketball|virtual|\bcyber", f"{ev.get('group') or ''} {path_names}", re.I) \
            or re.search(r"\(.+\)$", ev["homeName"]) or re.search(r"\(.+\)$", ev["awayName"]):
        return None
    markets = []
    for bo in row.get("betOffers") or []:
        outs = bo.get("outcomes") or []
        if not outs or any(o.get("status") not in (None, "OPEN") for o in outs) or any(not o.get("odds") for o in outs):
            continue
        typ = ((bo.get("betOfferType") or {}).get("englishName") or "").lower()
        crit = ((bo.get("criterion") or {}).get("englishLabel") or "").lower()
        types = [o.get("type") for o in outs]
        if "OT_ONE" in types and "OT_TWO" in types:
            if not (typ == "match" or crit in ("full time", "match odds") or crit.startswith("moneyline")):
                continue
            three = "OT_CROSS" in types
            key = "h2h_3_way" if three and sport != "football" else ("h2h" if (three or sport != "football") else None)
            if not key or any(m["key"] == key for m in markets):
                continue
            markets.append({"key": key, "outcomes": [
                {"name": ev["homeName"] if o["type"] == "OT_ONE" else ev["awayName"] if o["type"] == "OT_TWO" else "Draw",
                 "price": o["odds"] / 1000} for o in outs]})
        elif sport == "football" and crit == "total goals" and "OT_OVER" in types and "OT_UNDER" in types and len(outs) == 2:
            line = (outs[0].get("line") or 0) / 1000
            if any(m["key"] == "totals" and m["outcomes"][0]["point"] == line for m in markets):
                continue
            markets.append({"key": "totals", "outcomes": [
                {"name": "Over" if o["type"] == "OT_OVER" else "Under", "price": o["odds"] / 1000, "point": line} for o in outs]})
    if not markets:
        return None
    return {"id": f"kambi-{ev.get('id')}", "source": "kambi", "sport_key": f"kambi_{sport}",
            "sport_title": ev.get("group") or sport, "commence_time": ev.get("start"),
            "home_team": ev["homeName"], "away_team": ev["awayName"],
            "bookmakers": [{"key": f"kambi_{op}", "title": TITLES.get(op, op), "last_update": now_iso, "markets": markets}]}


def fetch_kambi(ops, sports, market="FI", hours=240, leagues=()):
    now = time.time()
    now_iso = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    events, errors = [], []
    for op in [o for o in ops if OK.match(o)]:
        paths = list(dict.fromkeys([s for s in sports if PATH.match(s)] + [LEAGUES[k] for k in leagues if k in LEAGUES]))
        for sport in paths:
            url = (f"{BASE}/{op}/listView/{kpath(sport)}.json?lang=en_GB&market={market}"
                   f"&client_id=2&channel_id=1&useCombined=true")
            try:
                data = _get(url)
            except Exception as e:
                errors.append(f"{op}/{sport}: {e}")
                continue
            for row in data.get("events") or []:
                start = (row.get("event") or {}).get("start")
                try:
                    t = datetime.fromisoformat(start.replace("Z", "+00:00")).timestamp()
                except Exception:
                    continue
                if t <= now or t > now + hours * 3600:
                    continue
                e = convert(row, op, sport.split("/")[0], now_iso)
                if e:
                    events.append(e)
    return events, errors


# ================================================================ yhdistäminen

STOP = {"fc", "afc", "cf", "sc", "ac", "fk", "bk", "if", "ik", "hc", "the", "club", "cd", "sv", "ssc", "calcio", "hk", "jk", "de", "1", "cfc", "bc", "kk"}
ALIAS = {"man utd": "manchester united", "man united": "manchester united", "man city": "manchester city", 
         "tottenham": "tottenham hotspur", "wolves": "wolverhampton wanderers", "wolverhampton": "wolverhampton wanderers",
         "nottm forest": "nottingham forest", "brighton": "brighton and hove albion", "brighton hove albion": "brighton and hove albion",
         "newcastle": "newcastle united", "west ham": "west ham united", "leeds": "leeds united", "inter": "inter milan",
         "internazionale": "inter milan", "psg": "paris saint germain", "paris sg": "paris saint germain", "atletico": "atletico madrid",
         "bayern": "bayern munich", "bayern munchen": "bayern munich", "gladbach": "borussia monchengladbach", "dortmund": "borussia dortmund"}


MARK = re.compile(r"\b(u1[5-9]|u2[0-3]|women|w|ii|b|reserves?|youth|academy|naiset)\b")


def norm(s):
    s = unicodedata.normalize("NFKD", str(s or "").lower())
    s = "".join(c for c in s if not unicodedata.combining(c)).replace("&", " and ")
    s = re.sub(r"\s+", " ", re.sub(r"[^a-z0-9 ]+", " ", s)).strip()
    s = re.sub(r"\s+", " ", MARK.sub(" ", s)).strip()   # merkinnät verrataan erikseen (marks)
    s = ALIAS.get(s, s)
    t = [w for w in s.split(" ") if w and w not in STOP]
    s = " ".join(t) or s
    return ALIAS.get(s, s)


def marks(s):
    return ",".join(sorted(MARK.findall(str(s or "").lower())))


def sim(a, b):
    if marks(a) != marks(b):
        return 0   # esim. "Man Utd U19" ≠ "Man Utd", "Arsenal W" ≠ "Arsenal"
    x, y = norm(a), norm(b)
    if not x or not y:
        return 0
    if x == y:
        return 1
    if x.startswith(y) or y.startswith(x):
        return 0.9
    if x in y or y in x:
        return 0.8
    A, B = x.split(" "), y.split(" ")
    inter = sum(1 for w in A if w in B or any(len(v) > 3 and len(w) > 3 and (v.startswith(w) or w.startswith(v)) for v in B))
    return inter / max(len(A), len(B))


def _ts(s):
    try:
        return datetime.fromisoformat(str(s).replace("Z", "+00:00")).timestamp()
    except Exception:
        return None


def same_event(a, b):
    """0 = eri ottelu, 1 = sama, -1 = sama mutta koti/vieras vaihtunut (vain loose-tapahtumille)."""
    ta, tb = _ts(a.get("commence_time")), _ts(b.get("commence_time"))
    loose = a.get("loose") or b.get("loose")
    if not ta or not tb or abs(ta - tb) > (18 * 3600 if loose else 20 * 60):
        return 0
    th = 0.7 if loose else 0.6
    if sim(a.get("home_team"), b.get("home_team")) >= th and sim(a.get("away_team"), b.get("away_team")) >= th:
        return 1
    if loose and sim(a.get("home_team"), b.get("away_team")) >= th and sim(a.get("away_team"), b.get("home_team")) >= th:
        return -1
    return 0


def merge(base, extra):
    out = [dict(e, bookmakers=list(e.get("bookmakers") or [])) for e in base]
    matched = 0
    for x in extra or []:
        hit, d = None, 0
        for e in out:
            d = same_event(e, x)
            if d:
                hit = e
                break
        if not hit:
            if not x.get("loose"):
                out.append(x)
            continue
        copy = json.loads(json.dumps(x))
        h, w = (hit["away_team"], hit["home_team"]) if d == -1 else (hit["home_team"], hit["away_team"])
        for bm in copy["bookmakers"]:
            for m in bm.get("markets") or []:
                for o in m.get("outcomes") or []:
                    if o["name"] == copy["home_team"]:
                        o["name"] = h
                    elif o["name"] == copy["away_team"]:
                        o["name"] = w
            if not any(b["key"] == bm["key"] for b in hit["bookmakers"]):
                hit["bookmakers"].append(bm)
        matched += 1
    return out, matched


APP_URL = "https://arbitraasietsija.vercel.app"


def _bucket(sec=240):
    """Välimuistin ohitus: CDN voi tarjota jopa 30 min vanhaa dataa (stale-while-revalidate),
    jolloin pörssien hinnat hylätään liian vanhoina. Neljän minuutin lohko pitää datan tuoreena."""
    import time as _t
    return int(_t.time() // sec)


def fetch_markets(app_url=APP_URL):
    """Polymarket + Kalshi sovelluksen palvelinfunktion kautta (sama muunnos kuin sovelluksessa)."""
    try:
        d = _get(f"{app_url}/api/markets?fresh={_bucket()}", timeout=40)
        return d.get("events") or [], d.get("errors") or []
    except Exception as e:
        return [], [f"markets: {e}"]


def fetch_veikkaus(app_url=APP_URL):
    """Veikkauksen kertoimet sovelluksen palvelinfunktion kautta."""
    try:
        d = _get(f"{app_url}/api/veikkaus?fresh={_bucket()}", timeout=60)
        return d.get("events") or [], d.get("errors") or []
    except Exception as e:
        return [], [f"veikkaus: {e}"]


def fetch_boosts(app_url=APP_URL):
    """Veikkauksen buustatut kertoimet (alkuperäinen ja buustattu hinta)."""
    try:
        d = _get(f"{app_url}/api/veikkaus?boosts=1", timeout=90)
        return d.get("boosts") or [], d.get("errors") or []
    except Exception as e:
        return [], [f"buustit: {e}"]


def fetch_smarkets(app_url=APP_URL):
    """Smarkets-pörssin kertoimet sovelluksen palvelinfunktion kautta."""
    try:
        d = _get(f"{app_url}/api/smarkets?fresh={_bucket()}", timeout=60)
        return d.get("events") or [], d.get("errors") or []
    except Exception as e:
        return [], [f"smarkets: {e}"]


def fetch_matchbook(app_url=APP_URL):
    """Matchbook-pörssin kertoimet sovelluksen palvelinfunktion kautta."""
    try:
        d = _get(f"{app_url}/api/matchbook?fresh={_bucket()}", timeout=60)
        return d.get("events") or [], d.get("errors") or []
    except Exception as e:
        return [], [f"matchbook: {e}"]


def fetch_props(leagues, app_url=APP_URL):
    """Erikoisvedot (yli/alle, tasoitukset, pelaajan maalit) sarjoittain."""
    picks, errs = [], []
    for lg in leagues:
        try:
            d = _get(f"{app_url}/api/props?league={lg}&hours=48", timeout=90)
            picks += d.get("picks") or []
            errs += [f"{lg}: {e}" for e in d.get("errors") or []]
        except Exception as e:
            errs.append(f"props {lg}: {e}")
    return picks, errs
