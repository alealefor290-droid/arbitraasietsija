"""
Paper trackingin tiheä kerroinseuranta A-otteluille ennen alkua (erillinen työnkulku .github/workflows/paper-watch.yml).

Hakee VAIN avoimien A-ehdotusten The Odds API -ottelut (eventIds) ja niiden markkinat, eu-alue (26 vedonvälittäjää):
  1–6 h ennen alkua 15 min välein, viimeinen tunti 5 min välein, ja yksi loppuhaku noin 2 min ennen alkua (oa_sched.py).
Saman sarjan A-ottelut haetaan samalla kutsulla (hinta = markkinat × alue, ei ottelukohtainen).
Jos taustahaku on juuri hakenut saman ottelun (kerroinhistoriassa tuore The Odds API -havainto), hakua ei toisteta.
Tallentaa kaikkien vedonvälittäjien kerroinhistorian (arbit_paper_odds) ja viimeisimmät havaitut kertoimet ennen alkua (arbit_paper), sekä kulutuksen (arbit_oa_usage).
Ei aja taustahakua, analyysimoottoria eikä lähetä ilmoituksia. Päättyy, kun A-otteluita ei ole 6 h sisällä (tai 5 h 40 min jälkeen).

Aja: python3 paper_watch.py --config config.ci.json   (ODDS_API_KEY, SUPABASE_URL, SUPABASE_SERVICE_KEY)
"""
import argparse
import json
import os
import sys
import time
import urllib.parse
import urllib.request

import oa_sched
import paper
import value as valmod

API = "https://api.the-odds-api.com/v4"
TICK = 60
RELOAD = 5 * 60
MAX_RUNTIME = 5 * 3600 + 40 * 60
IDLE_EXIT = 10 * 60


def load_cfg(path):
    cfg = {}
    if path and os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            cfg = json.load(f)
    cfg.setdefault("max_odds_age_seconds", 900)
    cfg["api_key"] = os.environ.get("ODDS_API_KEY", cfg.get("api_key", ""))
    return cfg


def open_rows(now):
    """Avoimet A-ehdotukset, joilla on The Odds API -tunniste ja jotka alkavat 6 h sisällä."""
    lo, hi = paper._iso(now), paper._iso(now + 6 * 3600)
    return paper._sb(f"{paper.TABLE}?select={paper.OPEN_COLS}&result=is.null&oa_event_id=not.is.null"
                     f"&commence_time=gt.{urllib.parse.quote(lo)}&commence_time=lte.{urllib.parse.quote(hi)}&order=commence_time") or []


def last_observations(ids):
    """Viimeisin The Odds API -havainto kustakin ottelusta kerroinhistoriassa (myös taustahaun tekemät) -> ei turhia hakuja."""
    if not ids:
        return {}
    q = ",".join(ids)
    rows = paper._sb(f"{paper.HIST}?select=oa_event_id,last_seen_at&source=eq.oa&oa_event_id=in.({urllib.parse.quote(q)})"
                     f"&order=last_seen_at.desc&limit=2000") or []
    out = {}
    for r in rows:
        t = valmod._ts(r["last_seen_at"])
        if t and t > out.get(r["oa_event_id"], 0):
            out[r["oa_event_id"]] = t
    return out


def fetch(cfg, sport, ids, markets):
    params = {"apiKey": cfg["api_key"], "regions": "eu", "markets": ",".join(markets), "oddsFormat": "decimal",
              "eventIds": ",".join(ids)}
    url = f"{API}/sports/{sport}/odds?{urllib.parse.urlencode(params)}"
    with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "arbitraasietsija-ci"}), timeout=20) as r:
        evs = json.loads(r.read().decode())
        rem, last = r.headers.get("x-requests-remaining"), r.headers.get("x-requests-last")
    t = time.time()
    for e in evs:
        e["_oa_fetched"] = t
        for b in e.get("bookmakers") or []:
            b["_src"] = "oa"
    return evs, (int(float(rem)) if rem not in (None, "") else None), (int(float(last)) if last not in (None, "") else None)


def cycle(cfg, rows, last_obs, rem, now):
    """Yksi kierros: erääntyneet sarjat haetaan, historia ja loppukertoimet tallennetaan. Palauttaa päivitetyn rem."""
    evmap = {}
    for r in rows:
        st = valmod._ts(r["commence_time"])
        e = evmap.setdefault(r["oa_event_id"], [r["oa_sport_key"], st, set()])
        e[2].add(r["market"])
    events = {k: (v[0], v[1], v[2]) for k, v in evmap.items() if v[0]}
    for sport, ids, mk in oa_sched.watch_due(events, last_obs, now, rem):
        mk = [m for m in mk if m in ("h2h", "totals", "spreads", "h2h_3_way")]
        if not mk:
            continue
        if not oa_sched.affordable(rem, len(mk)):
            print(f"  {sport}: ohitettu, haku veisi saldon ({rem}) varauksen ({oa_sched.RESERVE}) alle")
            continue
        try:
            evs, r_, cost = fetch(cfg, sport, ids, mk)
        except Exception as e:
            print(f"  {sport}: virhe – {e}")
            continue
        rem = r_ if r_ is not None else rem
        t = time.time()
        dts = [events[i][1] - now for i in ids]
        phase = "A<1h" if min(dts) <= 3600 else "A1-6h"
        paper.log_usage([{"at": t, "caller": "valvonta", "sport_key": sport, "markets": ",".join(mk), "phase": phase, "n_events": len(evs),
                          "cost": cost, "remaining": rem, "fresh": True, "via": "suora", "level": None}])
        for i in ids:
            last_obs[i] = t
        mine = [r for r in rows if r["oa_event_id"] in ids]
        try:
            h = paper.write_history(paper.history_rows(mine, evs, cfg, t))
        except Exception as e:
            h = f"virhe {e}"
        closes = 0
        for r in mine:
            c = paper.observe_close(r, evs, cfg, t)
            if not c:
                continue
            try:
                paper._sb(f"{paper.TABLE}?id=eq.{r['id']}", "PATCH", c, prefer="return=minimal")
                r.update(c)
                closes += 1
            except Exception as e:
                print(f"  viimeisin havaittu kerroin {r['id']}: {e}")
        print(f"  {time.strftime('%H:%M:%S', time.gmtime(t))} {sport} [{phase}] {len(ids)} A-ottelua, {'+'.join(mk)}: "
              f"{len(evs)} vastauksessa, {cost} kr, jäljellä {rem}, historiaan {h}, viimeisin havaittu kerroin päivitetty {closes}")
    return rem


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", default="config.ci.json")
    ap.add_argument("--once", action="store_true", help="yksi kierros (testaus)")
    a = ap.parse_args()
    cfg = load_cfg(a.config)
    if not cfg["api_key"] or not paper.enabled():
        print("ODDS_API_KEY tai Supabase-salaisuudet puuttuvat")
        return 1
    t0, rows, loaded, idle_since, rem, last_obs = time.time(), [], 0, None, None, {}
    while True:
        now = time.time()
        if now - loaded >= RELOAD:
            try:
                rows = open_rows(now)
                last_obs.update({k: v for k, v in last_observations([r["oa_event_id"] for r in rows]).items() if v > last_obs.get(k, 0)})
                loaded = now
                if rem is None:   # viimeisin tunnettu saldo (taustahaun kirjaama), jotta krediittirajat toimivat heti
                    u = paper._sb(f"{paper.USAGE}?select=remaining&remaining=not.is.null&order=at.desc&limit=1") or []
                    rem = u[0]["remaining"] if u else None
                print(f"{time.strftime('%H:%M', time.gmtime(now))} avoimia A-otteluita 6 h sisällä: {len({r['oa_event_id'] for r in rows})}")
            except Exception as e:
                print(f"Supabase: {e}")
        rows = [r for r in rows if valmod._ts(r["commence_time"]) > now]
        if rows:
            idle_since = None
            rem = cycle(cfg, rows, last_obs, rem, now)
        else:
            idle_since = idle_since or now
        if a.once or (idle_since and now - idle_since >= IDLE_EXIT) or now - t0 >= MAX_RUNTIME:
            break
        if rem is not None and rem <= oa_sched.RESERVE:
            print(f"Krediittejä {rem}: varausraja ({oa_sched.RESERVE}) saavutettu, lopetetaan (varaus koskematon)")
            break
        time.sleep(TICK)
    print("Valvonta päättyi")
    return 0


if __name__ == "__main__":
    sys.exit(main())
