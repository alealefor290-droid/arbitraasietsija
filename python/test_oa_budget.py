"""
The Odds API -krediittibudjetin testi: ajaa oa_sched.py:n oikeat ajastusfunktiot synteettisen vilkkaan kuukauden läpi
(kaikki 9 sarjaa kaudella, ~770 ottelua) ja tarkistaa, että kulutus mahtuu 20 000 krediittiin varaus mukaan lukien.

Aja: python3 python/test_oa_budget.py      (ei verkkoa, ei avaimia)

Oletukset (arvio, ei mittaus): eu-alue (1 alue). Taustahaku ajetaan 5 min välein. Yli/alle-markkina löytyy jokaisesta sarjasta.
A-otteluiden osuus vaihtelee 5–30 %; A-riveillä oletetaan pahimmillaan molemmat markkinat (h2h + totals).
"""
import os
import random
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import oa_sched as S

H, D, MIN = 3600, 86400, 60
T0 = 1796083200  # 2026-12-01 00:00 UTC (maanantai)


def schedule(seed=1):
    random.seed(seed)
    ev = {}
    add = lambda sp, t: ev.setdefault(sp, []).append(T0 + t)
    slots = {'epl': [(4, 20), (5, 12.5), (5, 15), (5, 15), (5, 15), (5, 17.5), (6, 14), (6, 14), (6, 16.5), (0, 20)],
             'laliga': [(4, 20), (5, 13), (5, 15.25), (5, 17.5), (5, 20), (6, 13), (6, 15.25), (6, 17.5), (6, 20), (0, 20)],
             'bundesliga': [(4, 19.5), (5, 14.5), (5, 14.5), (5, 14.5), (5, 14.5), (5, 17.5), (6, 14.5), (6, 16.5), (6, 18.5)],
             'seriea': [(4, 19.75), (5, 14), (5, 17), (5, 19.75), (6, 11.5), (6, 14), (6, 14), (6, 17), (6, 19.75), (0, 19.75)],
             'ligue1': [(4, 19.75), (5, 16), (5, 18), (5, 20), (6, 14), (6, 16.25), (6, 16.25), (6, 18.25), (6, 19.75)]}
    for sp, sl in slots.items():
        for wk in range(5):
            for wd, h in sl:
                day = wk * 7 + (wd if wd > 0 else 7)
                if day < 31:
                    add(sp, day * D + h * H)
        for wd, h in sl:      # keskiviikkokierros
            add(sp, (15 + (wd % 2)) * D + [18.5, 19, 20][int(h) % 3] * H)
    for wk in (1, 2):
        for d, sp in ((1, 'ucl'), (2, 'ucl'), (3, 'uel')):
            for i in range(9):
                add(sp, (wk * 7 + d) * D + (17.75 if i < 2 else 20) * H)
    for sp, lo, hi in (('nhl', 4, 12), ('nba', 3, 11)):
        for day in range(31):
            for _ in range(random.randint(lo, hi)):
                add(sp, day * D + 24 * H + random.choice([0, 0, 0, 0.5, 0.5, 1, 1, 1.5, 2, 2, 3, 3.5]) * H)
    return {k: sorted(v) for k, v in ev.items()}


def simulate(a_share, a_markets=2, start_rem=S.QUOTA, app_use=1000, seed=7):
    ev = schedule()
    allev = [(sp, t) for sp, ts in ev.items() for t in ts]
    random.seed(seed)
    a = random.sample(allev, int(len(allev) * a_share))
    a_ev = {f"{sp}{t}": (sp, t, {"h2h", "totals"} if a_markets == 2 else {"h2h"}) for sp, t in a}
    rem = start_rem
    daystart, day = rem, None
    last, last_tot, last_obs = {}, {}, {}
    spent = {"base": 0, "watch": 0, "app": 0}
    phases = {}
    a_final_gap = []
    end = T0 + 31 * D
    for now in range(T0, end, MIN):
        d = (now - T0) // D
        if d != day:
            day, daystart = d, rem
        if now % (5 * MIN) == 0:            # taustahaku 5 min välein
            if now % (2 * H) == 0 and app_use:  # sovelluksen ylläpitäjähaut tasaisesti (varauksesta)
                c = app_use / (31 * 12)
                rem -= c; spent["app"] += c
            starts = {sp: [t for t in ts if now < t <= now + S.HORIZON] for sp, ts in ev.items()}
            allowance, left = S.day_budget(rem, daystart, S.days_left(now))
            lvl = S.level(rem, left, allowance)
            for sp, mk, ph in S.plan_base(starts, last, last_tot, now, lvl):
                if rem < S.HARD_FLOOR:
                    break
                rem -= len(mk); spent["base"] += len(mk); phases[ph] = phases.get(ph, 0) + len(mk)
                last[sp] = now
                if "totals" in mk:
                    last_tot[sp] = now
                for eid, (s, st, _) in a_ev.items():   # taustahaun havainto kelpaa myös A-ottelulle
                    if s == sp and now < st <= now + 6 * H:
                        last_obs[eid] = now
        win = {e: v for e, v in a_ev.items() if 0 < v[1] - now <= 6 * H}
        for sp, ids, mk in S.watch_due(win, last_obs, now, rem):
            rem -= len(mk); spent["watch"] += len(mk)
            for e in ids:
                last_obs[e] = now
    for e, (sp, st, _) in a_ev.items():
        if st < end:                      # simulaation lopun jälkeen alkavat eivät ehdi loppuhakuun
            a_final_gap.append(st - last_obs.get(e, 0))
    used = start_rem - rem
    return {"a_events": len(a_ev), "used": round(used), "base": spent["base"], "watch": spent["watch"], "app": round(spent["app"]),
            "phases": phases, "final_gap_max_s": max(a_final_gap) if a_final_gap else None,
            "final_gap_median_s": sorted(a_final_gap)[len(a_final_gap) // 2] if a_final_gap else None, "left": round(rem)}


def main():
    ok = True
    print(f"{'A-osuus':>8} {'A-ott.':>6} {'kulutus':>8} {'tausta':>7} {'valvonta':>8} {'sovellus':>8} {'jäljellä':>8}  viim. havainto ennen alkua (mediaani/max)")
    for share in (0.05, 0.10, 0.20, 0.30):
        r = simulate(share)
        print(f"{share:>8.0%} {r['a_events']:>6} {r['used']:>8} {r['base']:>7} {r['watch']:>8} {r['app']:>8} {r['left']:>8}  "
              f"{r['final_gap_median_s']} s / {r['final_gap_max_s']} s   vaiheet {r['phases']}")
        if r["used"] > S.QUOTA:
            ok = False
            print("  VIRHE: kulutus ylittää 20 000")
        if r["final_gap_max_s"] is not None and r["final_gap_max_s"] > S.A_FINAL_WINDOW + 60:
            ok = False
            print("  VIRHE: A-ottelun viimeinen havainto liian kaukana alusta")
        if share <= 0.10 and r["used"] > S.QUOTA - S.RESERVE + 1000:
            ok = False
            print("  VIRHE: tavallisella A-osuudella varaus ei säily")
    # puhtaiden funktioiden perustarkistukset
    assert S.base_interval(30 * H, 0) == 120 * MIN and S.base_interval(10 * H, 0) == 30 * MIN
    assert S.a_interval(30 * MIN, 5000) == 5 * MIN and S.a_interval(3 * H, 5000) == 15 * MIN
    assert S.a_interval(30 * MIN, 900) == 5 * MIN, "viimeistä tuntia ei harvenneta budjetin takia"
    assert S.a_interval(3 * H, 900) is None and S.a_interval(30 * MIN, 200) is None
    assert S.level(1500, 100, 500) == 4 and S.level(10000, 50, 500) == 2 and S.level(10000, 400, 500) == 0
    assert S.base_interval(30 * H, 2) is None and S.base_interval(10 * H, 3) is None and S.base_interval(3 * H, 3) == 60 * MIN
    print("OK" if ok else "EPÄONNISTUI")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
