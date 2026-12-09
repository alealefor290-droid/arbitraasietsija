"""
The Odds API -hakujen ajastus ja krediittibudjetti (puhtaat funktiot: sama logiikka taustahaussa, paper-valvonnassa ja budjettitestissä).

Hinnoittelu (The Odds API v4): yksi /odds-kutsu maksaa [markkinoiden määrä vastauksessa] × [alueiden määrä], riippumatta otteluiden
määrästä. Tyhjä vastaus ei maksa. Siksi koko sarja haetaan yhdellä kutsulla, ja A-otteluiden tiheä seuranta rajataan eventIds-parametrilla
vain A-otteluiden markkinoihin (sama hinta, ei turhia markkinoita).

Tahti (hyväksytty 2026-12):
  Kaikki sarjat (taustahaku, 1X2/h2h):   lähin ottelu yli 24 h päässä -> 2 h välein;  24 h sisällä -> 30 min välein
  Yli/alle (totals):                     mukana joka toisessa haussa (60 min), kun lähin ottelu alkaa 24 h sisällä
  A-ottelut (paper_watch.py, eventIds):  1–6 h ennen alkua 15 min välein;  viimeinen tunti 5 min välein
                                         + yksi loppuhaku noin 2 min ennen alkua (viimeisin havainto ennen alkua; ei varmistettu sulkeutumishetken kerroin)
Budjetti: 20 000 krediittiä/kk, josta 2 000 varataan muuhun käyttöön (sovelluksen ylläpitäjähaut, käsiajot). Jäljellä oleva osuus jaetaan tasan
jäljellä oleville päiville (sallitaan 1,5× päiväosuus vilkkaille päiville). Jos päivän osuus uhkaa loppua, harvennetaan ensin
kaukaisia hakuja (yli 24 h), sitten 6–24 h -hakuja. Automaattiset haut eivät käytä 2 000 krediitin varausta lainkaan (päätös 2026-12): kun saldo on varauksen rajalla,
kaikki haut loppuvat, myös A-otteluiden viimeisen tunnin seuranta ja loppuhaku.
"""
import calendar
import time

MIN, H = 60, 3600
QUOTA = 20000
RESERVE = 2000           # kuukausivaraus (sovelluksen ylläpitäjähaut, käsiajot, virhemarginaali)
HARD_FLOOR = RESERVE     # automaattiset haut loppuvat varauksen rajalla (varaus koskematon)
HORIZON = 8 * 86400      # kauempana alkavia otteluita ei seurata
DAY_SLACK = 1.5          # vilkas päivä saa käyttää 1,5× tasaosuuden

BASE_FAR, BASE_NEAR, TOTALS_EVERY = 120 * MIN, 30 * MIN, 60 * MIN
A_MID, A_LAST, A_FINAL_WINDOW = 15 * MIN, 5 * MIN, 150   # A-ottelut: 1–6 h, < 1 h, loppuhaku viimeisen 150 s aikana


def days_left(now, reset_day=1):
    """Päiviä jäljellä kiintiön nollaukseen (oletus: kalenterikuukauden 1. päivä). Tämä päivä mukaan lukien."""
    lt = time.gmtime(now)
    dim = calendar.monthrange(lt.tm_year, lt.tm_mon)[1]
    rd = min(max(1, int(reset_day or 1)), 28)
    if lt.tm_mday < rd:
        return rd - lt.tm_mday
    return dim - lt.tm_mday + rd


def day_budget(rem, daystart_rem, dleft, reserve=RESERVE):
    """(päivän osuus, jäljellä tänään). Varaus pidetään aina erillään."""
    usable = max(0, (daystart_rem or 0) - reserve)
    share = usable / max(1, dleft)
    allowance = min(usable, share * DAY_SLACK)
    spent = max(0, (daystart_rem or 0) - (rem or 0))
    return allowance, allowance - spent


def level(rem, day_left, allowance, reserve=RESERVE):
    """Harvennustaso 0–4. 0 = normaali. Kauempana olevat haut harvenevat ensin."""
    if rem is None:
        return 0
    if rem <= reserve:
        return 4                       # vain A-otteluiden seuranta (paper_watch)
    if allowance <= 0:
        return 3
    r = day_left / allowance
    return 0 if r >= 0.5 else 1 if r >= 0.25 else 2 if r > 0 else 3


def base_interval(dt, lvl):
    """Taustahaun h2h-väli sarjalle, jonka lähin ottelu alkaa dt sekunnin päästä. None = ei haeta."""
    if dt > HORIZON or lvl >= 4:
        return None
    if dt > 24 * H:
        return BASE_FAR if lvl == 0 else 6 * H if lvl == 1 else None
    if lvl <= 1:
        return BASE_NEAR
    if lvl == 2:
        return 60 * MIN
    return 60 * MIN if dt <= 6 * H else None          # taso 3: vain alle 6 h päässä alkavat, tunnin välein


def totals_due(dt, age_tot, lvl):
    if dt > 24 * H or lvl >= 3:
        return False
    if lvl == 2 and dt > 6 * H:
        return False
    return age_tot >= (TOTALS_EVERY if lvl == 0 else 2 * H) - 2 * MIN


def plan_base(starts, last, last_tot, now, lvl):
    """Taustahaun suunnitelma: [(sarja, [markkinat], vaihe)]. starts: {sarja: [alkuajat]}, last/last_tot: {sarja: viimeisin haku}.
    Yksi kutsu sarjaa kohden kattaa kaikki sarjan ottelut; lähin tuleva ottelu määrää tahdin."""
    plan = []
    for sp, ts in starts.items():
        up = [t for t in ts if t > now]
        if not up:
            continue
        dt = min(up) - now
        iv = base_interval(dt, lvl)
        if iv is None or now - last.get(sp, 0) < iv - 2 * MIN:   # 2 min pelivara: ajot eivät osu tasan
            continue
        mk = ["h2h"] + (["totals"] if totals_due(dt, now - last_tot.get(sp, 0), lvl) else [])
        plan.append((dt, sp, mk, ">24h" if dt > 24 * H else "6-24h" if dt > 6 * H else "<6h"))
    plan.sort()
    return [(sp, mk, ph) for _, sp, mk, ph in plan]


def a_interval(dt, rem, reserve=RESERVE):
    """A-ottelun tiheän seurannan väli. Viimeistä tuntia ei harvenneta päiväbudjetin takia."""
    if dt <= 0 or dt > 6 * H or rem is not None and rem <= reserve:
        return None                    # varaus koskematon: ei hakuja, ei myöskään viimeisellä tunnilla
    if dt <= H:
        return A_LAST                  # viimeistä tuntia ei harvenneta päiväbudjetin takia
    return A_MID


def watch_due(events, last_obs, now, rem):
    """Paluuarvo [] aina, kun saldo on varauksen rajalla (rem <= RESERVE)."""
    if rem is not None and rem <= RESERVE:
        return []
    return _watch_due(events, last_obs, now, rem)


def _watch_due(events, last_obs, now, rem):
    """events: {oa_event_id: (sarja, alku, {markkinat})}; last_obs: {oa_event_id: viimeisin The Odds API -havainto}.
    Palauttaa [(sarja, [eventIds], [markkinat])]: sarjan kaikki A-ottelut samaan kutsuun (sama hinta), jos yksikin on erääntynyt."""
    due_sports = set()
    for eid, (sp, st, _) in events.items():
        dt = st - now
        iv = a_interval(dt, rem)
        age = now - last_obs.get(eid, 0)
        if iv is not None and age >= iv - 20:
            due_sports.add(sp)
        elif 0 < dt <= A_FINAL_WINDOW and age >= 100 and (rem is None or rem > RESERVE):
            due_sports.add(sp)         # loppuhaku juuri ennen alkua
    out = []
    for sp in sorted(due_sports):
        ids = sorted(e for e, (s, st, _) in events.items() if s == sp and 0 < st - now <= 6 * H)
        mk = sorted({m for e in ids for m in events[e][2]})
        if ids and mk:
            out.append((sp, ids, mk))
    return out


def affordable(rem, cost, reserve=RESERVE):
    """Saako haun tehdä: saldo haun jälkeen pysyy varauksen yläpuolella (tai saldoa ei vielä tiedetä)."""
    return rem is None or rem - cost >= reserve
