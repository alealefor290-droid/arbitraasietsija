"""
Paper tracking päästä päähän: oikea scripts/classify.js + python/paper.py + python/paper_watch.py + oikea PostgreSQL (supabase/paper.sql).
Supabase REST korvataan ohuella PostgREST-välikerroksella (python/pgtest.py), The Odds API- ja GitHub-kutsut korvataan testissä.

Kattaa: tallennus ennen alkua, duplikaatit, jono yhteyskatkoissa, vedonvälittäjien tilannekuva (API:n paras vs. käyttäjän paras),
kerroinhistoria (vain muutokset, todellinen hakuhetki), kolme viimeisintä havaittua kerrointa, valvontatyönkulun haut (vain A-ottelun
event ID ja markkina), kulutusloki, valvonnan käynnistys ja tulokset.

Aja: python3 python/test_paper_e2e.py      (vaatii node ja PostgreSQL: PAPER_TEST_PG tai paikallinen initdb)
"""
import io
import json
import os
import sqlite3
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
import pgtest


def main():
    global pg, REST
    pg = pgtest.fresh_db()
    REST = pgtest.FakeREST(pg)
    paper._sb = REST
    os.environ["SUPABASE_URL"], os.environ["SUPABASE_SERVICE_KEY"] = "http://x", "sb_secret_test"
    run_all()


import paper  # noqa: E402
import paper_watch  # noqa: E402
import sure  # noqa: E402


def run_all():
    iso = lambda t: time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(t))
    # Käyttäjän itse valitsemat vedonvälittäjät (paper_books). Haun asetukset (kambi_operators, veikkaus) EIVÄT tee välittäjästä käyttäjän omaa.
    USER_BOOKS = ["kambi_ub", "kambi_paf", "kambi_leo", "veikkaus"]
    CFG = {"max_odds_age_seconds": 900, "kambi_operators": ["ub", "paf", "leo"], "veikkaus": True, "allowed_bookmakers": [], "commissions": {},
           "paper_books": USER_BOOKS}


    def events(now, start, ub=2.14, home="Arsenal", away="Chelsea", upd_age=120, onex=2.10, fetched_ago=30):
        u = iso(now - upd_age)
        bk = lambda key, title, h, d, a, o=None, un=None: {"key": key, "title": title, "last_update": u, "markets": [
            {"key": "h2h", "last_update": u, "outcomes": [{"name": home, "price": h}, {"name": "Draw", "price": d}, {"name": away, "price": a}]}] +
            ([{"key": "totals", "last_update": u, "outcomes": [{"name": "Over", "price": o, "point": 2.5}, {"name": "Under", "price": un, "point": 2.5}]}] if o else [])}
        books = [bk("pinnacle", "Pinnacle", 2.0, 3.6, 3.9, 1.9, 1.98), bk("kambi_ub", "Unibet", ub, 3.5, 3.6, 1.85, 1.95), bk("kambi_paf", "Paf", 2.12, 3.5, 3.6),
                 bk("veikkaus", "Veikkaus", 2.09, 3.45, 3.55), bk("bet365", "bet365", 1.98, 3.5, 3.8), bk("williamhill", "William Hill", 1.95, 3.5, 3.75),
                 bk("onexbet", "1xBet", onex, 3.55, 3.7)]
        for b in books:   # The Odds API -välittäjät merkitty kuten arb_finder.run_once tekee
            if b["key"] in ("pinnacle", "bet365", "williamhill", "onexbet"):
                b["_src"] = "oa"
        return [{"id": "oa-1", "sport_key": "soccer_epl", "sport_title": "EPL", "commence_time": iso(start), "home_team": home, "away_team": away,
                 "_oa_fetched": now - fetched_ago, "bookmakers": books}]


    with open(os.path.join(HERE, "testdata", "paper_model.json"), encoding="utf-8") as f:
        MODEL = json.load(f)   # synteettinen mallidata (ei oikeita joukkueparametreja)


    def classify(evs, now):
        r = subprocess.run(["node", os.path.join(ROOT, "scripts", "classify.js")], input=json.dumps({"events": evs, "comm": {}, "maxAge": 900, "now": int(now * 1000), "modelData": MODEL}),
                           capture_output=True, text=True, check=True)
        return json.loads(r.stdout)


    def rows():
        return pg.execute("select coalesce(json_agg(row_to_json(x) order by id), '[]') from arbit_paper x").fetchone()[0]


    ok = lambda c, m: print(("✓ " if c else "✗ VIRHE: ") + m) or (c or sys.exit(1))
    db = sqlite3.connect(":memory:")
    now = time.time() - 6000; start = now + 6 * 3600

    # 1) ensimmäinen havainto
    evs = events(now, start); cls = classify(evs, now)
    paper.run(db, evs, cls, CFG, now)
    R = rows()
    ok(len(R) == 1 and R[0]["selection_role"] == "H" and R[0]["book_key"] == "kambi_ub" and float(R[0]["odds"]) == 2.14, "A-ehdotus tallentui (Arsenal, Unibet 2.14)")
    r0 = R[0]
    ok(r0["available"] is True and r0["availability"]["in_user_books"] and r0["availability"]["source"] == "suora haku", "saatavuus: oma tili + suora haku")
    ok(r0["engine_version"] and len(r0["engine_version"]) == 12 and r0["probs"] and abs(sum(r0["probs"].values()) - 1) < 1e-6, "moottorin versio ja todennäköisyydet tallessa")
    ok(r0["logged_at"] < r0["commence_time"] and abs(1 / float(r0["p"]) - float(r0["fair_odds"])) < 1e-6, "havainto ennen alkua, reilu kerroin = 1/p")

    # 2) seuraava ajo: kerroin noussut -> ei uutta riviä, viimeisin havaittu kerroin päivittyy samalta vedonvälittäjältä
    now2 = now + 1800; evs = events(now2, start, ub=2.20); paper.run(db, evs, classify(evs, now2), CFG, now2)
    R = rows()
    ok(len(R) == 1 and float(R[0]["odds"]) == 2.14, "ei kaksoiskappaletta, alkuperäinen kerroin säilyi")
    ok(float(R[0]["close_odds"]) == 2.20 and R[0]["close_fair_odds"] is not None, "viimeisin havaittu kerroin 2.20 samalta vedonvälittäjältä + terävä viite")

    # 3) eri lähteen nimet (Arsenal FC / Chelsea FC, 5 min eri alkuaika) -> sama ottelu, ei uutta riviä
    now3 = now + 3600; evs = events(now3, start + 300, home="Arsenal FC", away="Chelsea FC"); paper.run(db, evs, classify(evs, now3), CFG, now3)
    ok(len(rows()) == 1, "sama ottelu eri nimillä ei tallennu uudelleen")

    # 3b) vedonvälittäjät suositushetkellä: kaikki välittäjät, API:n paras ja käyttäjän paras erikseen
    r0 = rows()[0]
    ok(r0["n_api_books"] == 4 and r0["best_api_book"] == "onexbet" and float(r0["best_api_odds"]) == 2.10, "API:n paras kerroin: 1xBet 2.10 (4 The Odds API -välittäjää)")
    ok(r0["best_user_book"] == "kambi_ub" and float(r0["best_user_odds"]) == 2.14, "käyttäjälle saatava paras: Unibet 2.14 (eri asia kuin API:n paras)")
    bk = {b["k"]: b for b in r0["books"]}
    ok(len(bk) == 7 and bk["onexbet"]["src"] == "oa" and bk["onexbet"]["user"] is False and bk["kambi_ub"]["src"] == "kambi" and bk["kambi_ub"]["user"] is True,
       "kaikki 7 välittäjää tallessa; 1xBet API:ssa mutta ei käyttäjälle saatava")
    # 3c) kerroinhistoria: vain muutokset, todellinen hakuhetki
    H = pg.execute("select book_key, selection_role, odds, source, extract(epoch from first_seen_at) f, extract(epoch from last_seen_at) l from arbit_paper_odds order by book_key, selection_role, first_seen_at").fetchall()
    ub = [h for h in H if h[0] == "kambi_ub" and h[1] == "H"]
    ok([float(h[2]) for h in ub] == [2.14, 2.20, 2.14], "historia: Unibet 2.14 -> 2.20 -> 2.14 (3 jaksoa, ei toistoa)")
    pin = [h for h in H if h[0] == "pinnacle" and h[1] == "H"]
    ok(len(pin) == 1 and abs(float(pin[0][4]) - (now - 30)) < 1 and abs(float(pin[0][5]) - (now3 - 30)) < 1, "historia: Pinnacle sama hinta = yksi jakso, ajat = The Odds API -hakuhetket")
    ok(len({h[0] for h in H}) == 7 and all(h[3] == ("oa" if h[0] in ("pinnacle", "bet365", "williamhill", "onexbet") else h[0].split("_")[0]) for h in H), "historia: kaikki 7 välittäjää, lähde merkitty")
    r0 = rows()[0]
    ok(r0["close_fair_odds"] is not None and abs(time.mktime(time.strptime(r0["close_fair_seen_at"][:19], "%Y-%m-%dT%H:%M:%S")) - time.timezone - (now3 - 30)) < 2,
       "markkinan viimeisin havaittu hinta: havaintoaika = The Odds API -hakuhetki (ei ajon aika)")
    ok(float(r0["close_user_odds"]) == 2.14 and r0["close_user_seen_at"] is not None, "käyttäjän välittäjän viimeisin havaittu kerroin tallessa")
    # 3d) eri välittäjät: moottorin välittäjä 1xBet (API), käyttäjän paras Veikkaus (suora) -> kumpikin omasta hinnastaan, omilla ajoillaan
    t = now3 + 60
    c = paper.observe_close({**r0, "book_key": "onexbet", "best_user_book": "veikkaus", "close_seen_at": None, "close_user_seen_at": None, "close_fair_seen_at": None},
                            events(t, start, onex=2.25, fetched_ago=200), CFG, t)
    ok(c["close_odds"] == 2.25 and c["close_user_odds"] == 2.09 and c["close_seen_at"] != c["close_user_seen_at"], "1xBetin havaittu kerroin 1xBetiltä (hakuhetki), Veikkaus Veikkaukselta (ajo)")
    c = paper.observe_close(r0, events(t, start, fetched_ago=3 * 3600), CFG, t)
    ok(c is None or ("close_fair_odds" not in c), "välimuistista tullut vanhempi The Odds API -data ei korvaa uudempaa havaintoa")

    # 3d2) käyttäjälle saatava = vain käyttäjän itse valitsemat vedonvälittäjät (paper_books)
    evx = events(now3, start)
    evx[0]["bookmakers"].append({**json.loads(json.dumps(evx[0]["bookmakers"][1])), "key": "unibet_se", "title": "Unibet (SE)", "_src": "oa"})  # eu-alueen Unibet, sama hinta
    evx[0]["bookmakers"][-1]["markets"][0]["outcomes"][0]["price"] = 2.40
    base_row = {**r0, "line": None}
    snap = paper.snapshot(base_row, evx[0], CFG, now3)
    ok(snap["best_user_book"] == "kambi_ub" and float(snap["best_user_odds"]) == 2.14 and snap["best_api_book"] == "unibet_se",
       "eu-alueen Unibet (SE) 2.40 on API:n paras, mutta ei käyttäjän: käyttäjän paras Unibet (Kambi FI) 2.14")
    ok({b["k"] for b in snap["books"] if b["user"]} == {"kambi_ub", "kambi_paf", "veikkaus"}, "käyttäjän välittäjiksi merkitty vain paper_books-listan välittäjät")
    snap = paper.snapshot(base_row, evx[0], {**CFG, "paper_books": None, "allowed_bookmakers": ["onexbet", "pinnacle"]}, now3)
    ok(snap["best_user_book"] is None and snap["best_user_odds"] is None and all(b["user"] is None for b in snap["books"]),
       "ilman paper_books-listaa best_user_* = null; haun asetuksista (allowed_bookmakers, Kambi, Veikkaus) ei päätellä")
    snap = paper.snapshot(base_row, evx[0], {**CFG, "paper_books": ["veikkaus"]}, now3)
    ok(snap["best_user_book"] == "veikkaus" and float(snap["best_user_odds"]) == 2.09, "paper_books = [veikkaus] -> käyttäjän paras Veikkaus 2.09, vaikka muilla parempi")
    stale = events(now3, start, upd_age=3600)
    for b in stale[0]["bookmakers"]:
        if b["key"] == "kambi_ub":
            b["_src"] = "oa"; stale[0]["_oa_fetched"] = now3   # vanhentunut kerroin käyttäjän välittäjällä
    snap = paper.snapshot(base_row, stale[0], {**CFG, "paper_books": ["kambi_ub"]}, now3)
    ok(snap["best_user_book"] is None, "käyttäjän välittäjän vanhentunut kerroin ei ole saatavilla")
    x2 = dict(next(v["x"] for v in cls.values() if "x" in v)); x2.update(bookKey="unibet_se")
    ok(paper.availability(x2, CFG)[0] is False, "moottorin valitsema eu-välittäjä (ei listalla) -> ei saatavilla käyttäjälle")

    # 3e) valvontatyönkulku: vain A-ottelut, sama sarja yhdellä kutsulla, ei turhaa toistoa
    FETCH = []
    def fake_fetch(cfg, sport, ids, markets):
        FETCH.append((sport, tuple(ids), tuple(markets)))
        e = events(time.time(), start, ub=2.30, onex=2.05, fetched_ago=0)
        e[0]["id"] = ids[0]
        return e, 4800, len(markets)
    paper_watch.fetch = fake_fetch
    wrows = paper_watch.open_rows(time.time())
    ok(len(wrows) == 1 and wrows[0]["oa_event_id"] == "oa-1", "valvonta: avoin A-ottelu 6 h sisällä löytyy (oa_event_id)")
    lo = paper_watch.last_observations(["oa-1"])
    ok("oa-1" in lo, "valvonta: taustahaun The Odds API -havainto luetaan historiasta")
    rem = paper_watch.cycle(CFG, wrows, {}, 5000, time.time())
    ok(FETCH == [("soccer_epl", ("oa-1",), ("h2h",))] and rem == 4800, "valvonta: haettiin vain A-ottelun event ID ja A-rivin markkina (h2h)")
    r0 = rows()[0]
    ok(float(r0["close_odds"]) == 2.30, "valvonta päivitti moottorin välittäjän viimeisimmän havaitun kertoimen")
    lastobs = {"oa-1": time.time()}
    paper_watch.cycle(CFG, wrows, lastobs, 4800, time.time() + 60)
    ok(len(FETCH) == 1, "valvonta: ei uutta hakua ennen 15 min väliä")
    # 2 000 krediitin varaus koskematon myös A-otteluiden viimeisellä tunnilla ja loppuhaussa
    near = [{**r, "commence_time": iso(time.time() + 20 * 60)} for r in wrows]          # viimeinen tunti
    final = [{**r, "commence_time": iso(time.time() + 90)} for r in wrows]               # loppuhaku ~2 min ennen alkua
    for label, rr in (("viimeinen tunti", near), ("loppuhaku", final)):
        n0 = len(FETCH)
        paper_watch.cycle(CFG, rr, {}, 2000, time.time())
        paper_watch.cycle(CFG, rr, {}, 1500, time.time())
        ok(len(FETCH) == n0, f"valvonta ({label}): ei hakua, kun saldo on varausrajalla (2 000) tai alle")
    two = [{**r, "commence_time": iso(time.time() + 20 * 60)} for r in wrows] + [{**wrows[0], "market": "totals", "commence_time": iso(time.time() + 20 * 60)}]
    n0 = len(FETCH)
    paper_watch.cycle(CFG, two, {}, 2001, time.time())
    ok(len(FETCH) == n0, "valvonta: 2 krediitin haku ohitetaan, kun saldo 2 001 (veisi varauksen alle)")
    import sqlite3 as _sq, arb_finder
    mdb = _sq.connect(":memory:")
    arb_finder._meta_set(mdb, "oa_rem", 2000)
    arb_finder._meta_set(mdb, "oa_starts", {"soccer_epl": [time.time() + 600]})
    ok(arb_finder.oa_plan(mdb, {}, time.time())[0] == [], "taustahaku: ei hakuja varausrajalla")
    U = pg.execute("select caller, sport_key, markets, phase, cost, remaining from arbit_oa_usage").fetchall()
    ok(U == [("valvonta", "soccer_epl", "h2h", "A1-6h", 1, 4800)], "kulutus kirjattu: valvonta, 1 krediitti, saldo 4800")
    paper.log_usage([{"at": time.time(), "caller": "haku", "sport_key": "soccer_epl", "markets": "h2h,totals", "phase": "6-24h", "n_events": 10, "cost": 2, "remaining": 4798, "fresh": True, "via": "app", "level": 0}])
    ok(pg.execute("select count(*) from arbit_oa_usage").fetchone()[0] == 2, "taustahaun kulutus kirjattu")

    # 3f) valvonnan käynnistys taustahausta
    import io
    REQ = []
    class Resp(io.BytesIO):
        def __enter__(self): return self
        def __exit__(self, *a): pass
    RUNNING = {"n": 0}
    def fake_urlopen(req, timeout=0):
        REQ.append((req.get_method(), req.full_url))
        return Resp(json.dumps({"total_count": RUNNING["n"]}).encode() if req.get_method() == "GET" else b"")
    real_urlopen = paper.urllib.request.urlopen
    paper.urllib.request.urlopen = fake_urlopen
    os.environ.update(GITHUB_REPOSITORY="o/r", GITHUB_TOKEN="t", GITHUB_REF_NAME="claude/x")
    ok(paper.dispatch_watch(wrows, time.time()) == "valvonta käynnistetty" and REQ[-1][0] == "POST" and "paper-watch.yml/dispatches" in REQ[-1][1], "valvonta käynnistetään, kun A-ottelu alkaa 6 h sisällä")
    RUNNING["n"] = 1; n = len(REQ)
    ok(paper.dispatch_watch(wrows, time.time()) == "valvonta jo käynnissä" and all(m == "GET" for m, _ in REQ[n:]), "ei toista valvontaa, jos jo käynnissä")
    ok(paper.dispatch_watch(wrows, time.time() + 7 * 3600) == "ei A-otteluita 6 h sisällä", "ei käynnistystä ilman lähestyviä A-otteluita")
    paper.urllib.request.urlopen = real_urlopen
    for k in ("GITHUB_REPOSITORY", "GITHUB_TOKEN", "GITHUB_REF_NAME"):
        os.environ.pop(k)

    # 4) Supabase alhaalla: uusi A-ehdotus (eri ottelu) jonoon, ei katoa; seuraavalla ajolla tallentuu alkuperäisellä havaintoajalla
    REST.down = True
    now4 = now + 4000; start2 = now + 20 * 3600
    evs = events(now4, start2, home="Spurs", away="Everton"); cls4 = classify(evs, now4)
    paper.run(db, evs, cls4, CFG, now4)
    ok(db.execute("select count(*) from paper_outbox").fetchone()[0] == 1, "Supabase alhaalla: ehdotus jonossa")
    REST.down = False
    now5 = now + 4600; paper.run(db, [], {}, CFG, now5)
    R = rows()
    sp = next(r for r in R if r["home"] == "Spurs")
    ok(len(R) == 2 and db.execute("select count(*) from paper_outbox").fetchone()[0] == 0, "jono tallentui")
    ok(abs(time.mktime(time.strptime(sp["logged_at"][:19], "%Y-%m-%dT%H:%M:%S")) - time.timezone - now4) < 2, "jonon rivi säilytti alkuperäisen havaintoajan")

    # 5) ottelu jo alkanut -> ei tallennu (ei tulevaa tietoa)
    now6 = now + 5000; evs = events(now6, now6 - 60, home="Leeds", away="Burnley")
    ok(paper.new_rows(classify(evs, now6 - 3600), CFG, now6) == [], "alkanut ottelu: ei tallennusta, vaikka luokitus tehty ennen alkua")

    # 6) vanhentunut The Odds API -kerroin ei kelpaa loppukertoimeksi; saatavuus: ei omaa tiliä
    x = dict(next(v["x"] for v in cls.values() if "x" in v)); x.update(bookKey="bet365", upd=x["now"] - 2000 * 1000)
    a, info = paper.availability(x, CFG)
    ok(a is False and info["fresh"] is False and info["in_user_books"] is False, "bet365 (ei tiliä, 33 min vanha kerroin) -> ei saatavilla")
    a, info = paper.availability(x, {**CFG, "paper_books": None})
    ok(a is None, "vedonvälittäjälistaa ei tiedetä -> saatavuus tuntematon (ei oleteta saatavaksi)")
    old = events(now2, start, upd_age=3600)
    ok(paper.observe_close({**r0, "book_key": "bet365"}, old, CFG, now2) is None, "vanhentunut kerroin ei kelpaa havainnoksi")

    # 7) tulokset: siirretään ottelut menneeseen (vain testissä triggerin ohi), ESPN korvataan
    pg.execute("alter table arbit_paper disable trigger arbit_paper_guard")
    for cn in ("arbit_paper_before_start", "arbit_paper_close_before_start", "arbit_paper_close_user_before_start", "arbit_paper_close_fair_before_start"):
        pg.execute(f"alter table arbit_paper drop constraint if exists {cn}")
    pg.execute("update arbit_paper set commence_time = now() - interval '4 hours', close_seen_at = now() - interval '5 hours', close_user_seen_at = now() - interval '5 hours', close_fair_seen_at = now() - interval '5 hours' where home='Arsenal'")
    pg.execute("update arbit_paper set commence_time = now() - interval '4 days' where home='Spurs'")
    pg.execute("alter table arbit_paper enable trigger arbit_paper_guard")
    sure._espn_day = lambda day: [{"home_team": "Arsenal", "away_team": "Chelsea", "commence_time": iso(time.time() - 4 * 3600), "hs": 2, "as": 1, "extra": False, "rh": 2, "ra": 1, "src": "ESPN"}]
    sure._liiga = lambda: []
    tnow = time.time()
    paper.run(db, [], {}, CFG, tnow)
    R = {r["home"]: r for r in rows()}
    ok(R["Arsenal"]["result"] == "won" and R["Arsenal"]["result_score"] == "2–1", "Arsenal voitti 2–1 -> won")
    ok(R["Spurs"]["result"] == "missing", "tulosta ei löytynyt 3 vrk:ssa -> missing (ei voitto, ei mitätöity)")
    ok(float(R["Arsenal"]["close_odds"]) == 2.30, "viimeisin havaittu kerroin ennen alkua (valvonnan 2.30), ei muuttunut ottelun jälkeen")
    paper.run(db, [], {}, CFG, tnow + 60)
    ok(rows()[0]["result"] in ("won", "missing"), "tulos ei muutu uudella ajolla")
    print(f"\nkaikki ok · REST-kutsuja {len(REST.calls)}")


if __name__ == "__main__":
    pgtest.run_main(main)
