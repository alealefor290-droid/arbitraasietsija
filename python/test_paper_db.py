"""
Paper trackingin tietokantasäännöt (supabase/paper.sql) oikeaa PostgreSQL:ää vasten: muuttumattomuus, havainnot vain ennen alkua,
kolme viimeisintä havaittua kerrointa omilla ajoillaan, kerroinhistoria (vain muutokset), kulutusloki ja ylläpitäjän funktiot.

Aja: python3 python/test_paper_db.py      (PostgreSQL: PAPER_TEST_PG tai paikallinen initdb, ks. python/pgtest.py)
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import pgtest

N = {"ok": 0}


def check(cond, msg):
    if not cond:
        print(f"✗ VIRHE: {msg}")
        sys.exit(1)
    N["ok"] += 1
    print(f"✓ {msg}")


def main():
    import psycopg
    db = pgtest.fresh_db()

    def ok(sql, args=None):
        db.execute(sql, args)

    def fails(sql, needle, msg):
        try:
            db.execute(sql)
        except psycopg.Error as e:
            check(needle in str(e), f"{msg} (estetty: {str(e).splitlines()[0][:80]})")
            return
        check(False, f"{msg}: EI estetty")

    def one(sql):
        return db.execute(sql).fetchone()

    cols = "uniq_key,event_key,home,away,commence_time,market,selection,selection_role,book_key,odds,odds_eff,logged_at,cls,p,fair_odds,ev,engine_version"
    base = "'H','A',now()+interval '1 hour','h2h','H','H','kambi_ub',2.1,2.1,now()-interval '1 minute','A',0.5,2,0.05,'v1'"

    # ---- arbit_paper: lisäys
    ok(f"insert into arbit_paper({cols},best_api_odds,best_api_book,best_user_odds,best_user_book,books,oa_event_id) "
       f"values ('a','e',{base},2.2,'onexbet',2.05,'kambi_ub','[{{\"k\":\"pinnacle\",\"o\":2.1}}]','oa1')")
    ok(f"insert into arbit_paper({cols}) values ('a','e','H','A',now()+interval '1 hour','h2h','H','H','kambi_ub',2.3,2.3,now()-interval '1 minute','A',0.5,2,0.05,'v1') on conflict (uniq_key) do nothing")
    check(one("select count(*), max(odds)::float from arbit_paper") == (1, 2.1), "sama valinta kahdesti -> yksi rivi, alkuperäinen kerroin säilyy")
    fails(f"insert into arbit_paper({cols}) values ('c','e','H','A',now()-interval '1 hour','h2h','H','H','kambi_ub',2.1,2.1,now(),'A',0.5,2,0.05,'v1')",
          "arbit_paper_before_start", "havainto ottelun alun jälkeen")
    fails(f"insert into arbit_paper({cols}) values ('d','e','H','A',now()+interval '1 hour','h2h','H','H','kambi_ub',2.1,2.1,now(),'B',0.5,2,0.05,'v1')",
          "arbit_paper_cls_check", "vain A-luokka")
    fails(f"insert into arbit_paper({cols}) values ('f','e','H','A',now()+interval '3 hour','h2h','H','H','kambi_ub',2.1,2.1,now()+interval '1 hour','A',0.5,2,0.05,'v1')",
          "tulevaisuudessa", "havaintoaika tulevaisuudessa")
    fails(f"insert into arbit_paper({cols},close_user_odds) values ('b','e',{base},2.0)", "lisätään vasta myöhemmin", "havaittuja kertoimia ei lisäyksessä")
    # ---- muuttumattomuus
    fails("update arbit_paper set odds=2.5 where uniq_key='a'", "ei voi muuttaa", "kerroin muuttumaton")
    fails("update arbit_paper set p=0.6 where uniq_key='a'", "ei voi muuttaa", "todennäköisyys muuttumaton")
    fails("update arbit_paper set best_api_odds=3 where uniq_key='a'", "ei voi muuttaa", "API:n paras kerroin muuttumaton")
    fails("update arbit_paper set best_user_book='veikkaus' where uniq_key='a'", "ei voi muuttaa", "käyttäjän paras välittäjä muuttumaton")
    fails("update arbit_paper set books='[]' where uniq_key='a'", "ei voi muuttaa", "vedonvälittäjien tilannekuva muuttumaton")
    # ---- kolme viimeisintä havaittua kerrointa, kukin omalla havaintoajallaan
    ok("update arbit_paper set close_odds=2.0, close_odds_eff=2.0, close_seen_at=now()-interval '30 second' where uniq_key='a'")
    ok("update arbit_paper set close_odds=1.95, close_odds_eff=1.95, close_seen_at=now()-interval '10 second' where uniq_key='a'")
    ok("update arbit_paper set close_user_odds=2.0, close_user_odds_eff=2.0, close_user_seen_at=now()-interval '20 second' where uniq_key='a'")
    ok("update arbit_paper set close_fair_odds=2.02, close_fair_seen_at=now()-interval '40 second' where uniq_key='a'")
    check(one("select close_odds::float, close_user_odds::float, close_fair_odds::float from arbit_paper where uniq_key='a'") == (1.95, 2.0, 2.02),
          "kolme havaittua kerrointa päivittyvät toisistaan riippumatta")
    fails("update arbit_paper set close_odds=2.2, close_seen_at=now()-interval '10 minute' where uniq_key='a'", "uudemmalla havainnolla", "vanhempi havainto ei korvaa (moottorin välittäjä)")
    fails("update arbit_paper set close_user_odds=2.3, close_user_seen_at=now()-interval '5 minute' where uniq_key='a'", "uudemmalla havainnolla", "vanhempi havainto ei korvaa (käyttäjän välittäjä)")
    fails("update arbit_paper set close_fair_odds=2.3, close_fair_seen_at=now()-interval '5 minute' where uniq_key='a'", "uudemmalla havainnolla", "vanhempi havainto ei korvaa (markkina)")
    fails("update arbit_paper set result='won' where uniq_key='a'", "vasta ottelun alun jälkeen", "tulos ei ennen alkua")
    fails("delete from arbit_paper where uniq_key='a'", "ei poisteta", "poisto estetty")
    fails("truncate arbit_paper", "tyhjennys estetty", "tyhjennys estetty")
    # ---- ottelun alku (siirretään alkuaika menneeseen ohittamalla triggerit, vain testissä)
    db.execute("alter table arbit_paper disable trigger user")
    for c in ("arbit_paper_before_start", "arbit_paper_close_before_start", "arbit_paper_close_user_before_start", "arbit_paper_close_fair_before_start"):
        db.execute(f"alter table arbit_paper drop constraint {c}")
    db.execute("update arbit_paper set commence_time=now()-interval '2 hour', logged_at=now()-interval '3 hour', close_seen_at=now()-interval '150 minute',"
               " close_user_seen_at=now()-interval '150 minute', close_fair_seen_at=now()-interval '150 minute' where uniq_key='a'")
    db.execute("alter table arbit_paper enable trigger user")
    fails("update arbit_paper set close_odds=1.5, close_seen_at=now()-interval '125 minute' where uniq_key='a'", "uudemmalla havainnolla", "ei havaittua kerrointa alun jälkeen")
    fails("update arbit_paper set close_user_odds=1.5, close_user_seen_at=now()-interval '125 minute' where uniq_key='a'", "uudemmalla havainnolla", "ei käyttäjän välittäjän kerrointa alun jälkeen")
    ok("update arbit_paper set result='lost', result_score='0–1', settled_at=now() where uniq_key='a'")
    fails("update arbit_paper set result='won' where uniq_key='a'", "vain kerran", "tulos asetetaan vain kerran")
    db.execute("alter table arbit_paper disable trigger arbit_paper_guard")   # tarkistusrajoite erikseen triggerin ohi
    fails("update arbit_paper set result='x' where uniq_key='a'", "result_check", "vain sallitut tulosarvot")
    db.execute("alter table arbit_paper enable trigger arbit_paper_guard")

    # ---- kerroinhistoria
    h = "insert into arbit_paper_odds(event_key,commence_time,book_key,source,market,selection_role,odds,first_seen_at,last_seen_at) values "
    ok(h + "('e',now()+interval '1 hour','pinnacle','oa','h2h','H',2.1,now()-interval '30 minute',now()-interval '30 minute')")
    ok(h + "('e',now()+interval '1 hour','pinnacle','oa','h2h','H',2.1,now()-interval '20 minute',now()-interval '20 minute')")
    ok(h + "('e',now()+interval '1 hour','pinnacle','oa','h2h','H',2.0,now()-interval '10 minute',now()-interval '10 minute')")
    ok(h + "('e',now()+interval '1 hour','pinnacle','oa','h2h','H',2.5,now()-interval '15 minute',now()-interval '15 minute')")
    ok(h + "('e',now()+interval '1 hour','onexbet','oa','h2h','H',2.2,now()-interval '10 minute',now()-interval '10 minute')")
    rows = db.execute("select book_key, odds, round(extract(epoch from now()-first_seen_at)/60)::int, round(extract(epoch from now()-last_seen_at)/60)::int "
                      "from arbit_paper_odds order by book_key, first_seen_at").fetchall()
    check([(r[0], float(r[1]), r[2], r[3]) for r in rows] == [("onexbet", 2.2, 10, 10), ("pinnacle", 2.1, 30, 20), ("pinnacle", 2.0, 10, 10)],
          "historia: sama hinta jatkaa jaksoa, muutos uusi rivi, vanhempi havainto ohitetaan")
    fails("update arbit_paper_odds set odds=3 where book_key='onexbet'", "vain viimeisen havaintoajan", "historian kerroin muuttumaton")
    fails("update arbit_paper_odds set last_seen_at=now()-interval '50 minute' where book_key='onexbet'", "vain viimeisen havaintoajan", "havaintoaika ei siirry taaksepäin")
    fails("delete from arbit_paper_odds", "ei poisteta", "historian poisto estetty")
    fails("truncate arbit_paper_odds", "arbit_paper_odds: tyhjennys estetty", "historian tyhjennys estetty")
    fails(h + "('e2',now()-interval '1 hour','pinnacle','oa','h2h','H',2.1,now(),now())", "arbit_paper_odds_before_start", "historiaan ei havaintoja alun jälkeen")

    # ---- kulutusloki ja ylläpitäjän funktiot
    ok("insert into arbit_oa_usage(at,caller,sport_key,markets,phase,n_events,cost,remaining) values (now(),'haku','soccer_epl','h2h','6-24h',10,1,15000)")
    fails("update arbit_oa_usage set cost=0", "ei muuteta", "kulutusloki muuttumaton")
    fails("delete from arbit_oa_usage", "ei muuteta", "kulutuslokia ei poisteta")
    ok("insert into arbit_users(token,name,is_admin) values ('adm','A',true),('mem','M',false)")
    fails("select arbit_oa_usage_list('mem')", "Vain ylläpitäjä", "kulutus vain ylläpitäjälle")
    fails("select arbit_paper_list('mem')", "Vain ylläpitäjä", "paper-lista vain ylläpitäjälle")
    u = one("select arbit_oa_usage_list('adm')")[0]
    check(u["last"]["remaining"] == 15000 and len(u["days"]) == 1 and u["days"][0]["min_remaining"] == 15000, "kulutusyhteenveto: saldo ja päivän pienin saldo")
    pl = one("select arbit_paper_list('adm')")[0]
    check(len(pl) == 1 and pl[0]["best_user_book"] == "kambi_ub" and "close_user_seen_at" in pl[0] and "close_fair_seen_at" in pl[0],
          "paper-lista palauttaa vedonvälittäjä- ja havaintoaikakentät")
    db.execute("set role anon")
    fails("select * from arbit_paper", "permission denied", "anon ei lue taulua suoraan")
    fails("select * from arbit_paper_odds", "permission denied", "anon ei lue historiaa suoraan")
    db.execute("reset role")
    # ---- skeeman voi ajaa uudelleen (päivitys aiemmasta versiosta)
    with open(pgtest.SCHEMA, encoding="utf-8") as f:
        db.execute(f.read())
    check(one("select count(*) from arbit_paper")[0] == 1, "supabase/paper.sql voidaan ajaa uudelleen, tiedot säilyvät")
    print(f"\n{N['ok']} tarkistusta ok")


if __name__ == "__main__":
    pgtest.run_main(main)
