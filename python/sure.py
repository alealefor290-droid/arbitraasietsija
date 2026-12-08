"""Päivän varmimmat: lukitaan kerran päivässä klo 10 (Suomen aikaa) ja kirjataan lopputulokset.

Historia tallennetaan repon "data"-haaraan tiedostoon sure.json GitHubin rajapinnalla, josta
sovellus lukee sen (raw.githubusercontent.com). Valinta on sama kuin sovelluksen etusivulla:
kertoimet 1.80–2.20, suurin oikea todennäköisyys, ei selvästi alihinnoiteltuja, yksi veto per ottelu.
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
SURE_MIN, SURE_MAX = 1.8, 2.2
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
EXCLUDE = re.compile(r"national league (north|south)|women|naiset|\(w\)|u\d\d|reserve|youth", re.I)


def verifiable(ev):
    t = f"{ev.get('sport_title') or ''} {ev.get('sport_key') or ''}"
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
                evv = p * o - 1
                if p <= 0.4 or evv < min_ev:
                    continue
                sc = p + max(-0.02, evv) * 0.8 + (-0.02 if consensus else 0.01)
                cands.append({"event": f"{ev['home_team']} – {ev['away_team']}", "home": ev["home_team"], "away": ev["away_team"],
                              "start": ev["commence_time"], "league": ev.get("sport_title") or "", "sport": ev.get("sport_key") or "",
                              "market": mk, "pick": n, "odds": round(o, 2), "book": title, "p": round(p, 4), "ev": round(evv, 4),
                              "ref": ref, "score": round(sc - (0.05 if evv < -0.015 else 0), 4), "weak": evv < -0.015, "result": None})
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
            res.append({"home_team": h["team"]["displayName"], "away_team": a["team"]["displayName"], "commence_time": e.get("date"),
                        "hs": int(h.get("score") or 0), "as": int(a.get("score") or 0), "extra": bool(re.search(r"OT|SO|AET|Pen", det)),
                        "detail": det, "src": "ESPN"})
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
                out.append({"home_team": h.get("teamName"), "away_team": a.get("teamName"), "commence_time": g.get("start"),
                            "hs": int(h.get("goals") or 0), "as": int(a.get("goals") or 0),
                            "extra": (g.get("finishedType") or "") != "ENDED_DURING_REGULAR_GAME_TIME", "detail": g.get("finishedType") or "", "src": "Liiga"})
        except Exception:
            pass
    _liiga_cache = out
    return out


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
    relock = cur is not None and cur.get("v", 1) < 3 and len(cur["picks"]) < 5 and all(valmod._ts(p["start"]) > now for p in cur["picks"])
    if local.hour >= LOCK_HOUR and (cur is None or relock):
        picks = pick_top5(events, cfg, now)
        if len(picks) < 5:   # täytetään parhailla hieman alakanttiin hinnoitelluilla (merkitään)
            have = {(p["home"], p["away"]) for p in picks}
            picks += [p for p in pick_top5(events, cfg, now, -0.06) if (p["home"], p["away"]) not in have][: 5 - len(picks)]
        data["days"][today] = {"locked": int(now), "picks": picks, "v": 3}
        if relock:
            data["days"][today]["note"] = "lukittu uudelleen: vain sarjat, joiden tulos saadaan haettua"
        changed = True
        msg.append(f"lukittu {len(picks)}")
        print(f"  Varmimmat lukittu {today} klo {local.strftime('%H.%M')}: " + "; ".join(f"{p['pick']} {p['odds']:.2f} ({p['event']})" for p in picks))
    n = 0
    for d in sorted(data["days"])[-5:]:
        n += settle(data["days"][d]["picks"], now)
    if n:
        changed = True
        msg.append(f"{n} tulosta")
    # vanhat pois (säilytetään 180 pv)
    for d in sorted(data["days"])[:-180]:
        del data["days"][d]
        changed = True
    if changed:
        data["updated"] = int(now)
        save(repo, token, data, sha, "Varmimmat: " + ", ".join(msg or ["päivitys"]))
        print(f"  Varmimmat tallennettu ({', '.join(msg)})")
    else:
        print("  Varmimmat: ei muutoksia")
