"""
Testiapu: tyhjä PostgreSQL-tietokanta, johon on ajettu supabase/paper.sql (paper trackingin taulut, triggerit ja funktiot),
sekä ohut PostgREST-välikerros (fake_sb), jolla paper.py:n Supabase-kutsut ajetaan oikeaa tietokantaa vasten.

Tietokanta:
  * PAPER_TEST_PG = libpq-yhteysmerkkijono (esim. CI:n postgres-palvelu): käytetään sitä
  * muuten käynnistetään väliaikainen klusteri initdb:llä (Debian/Ubuntu: /usr/lib/postgresql/*/bin), poistetaan lopuksi
  * jos kumpaakaan ei ole: testi ohitetaan (paluuarvo 0, viesti OHITETTU); PAPER_TEST_REQUIRE_PG=1 tekee ohituksesta virheen (CI)
Jokainen ajo luo oman tietokannan (paper_test_<pid>) ja poistaa sen lopuksi.
"""
import atexit
import glob
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import urllib.parse

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCHEMA = os.path.join(ROOT, "supabase", "paper.sql")
# supabase/setup.sql:n arbit_users (vain testin tarvitsemat sarakkeet) ja Supabasen anon-rooli
STUB = """
create table if not exists arbit_users (id bigserial primary key, token text unique, name text, is_admin boolean not null default false,
  prefs jsonb not null default '{}'::jsonb);
do $$ begin create role anon; exception when duplicate_object then null; end $$;
"""


class Skip(Exception):
    pass


def _free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


def _temp_cluster():
    bins = sorted(glob.glob("/usr/lib/postgresql/*/bin/initdb")) or ([shutil.which("initdb")] if shutil.which("initdb") else [])
    if not bins:
        return None
    bindir = os.path.dirname(bins[-1])
    d = tempfile.mkdtemp(prefix="paper-pg-")
    data, port = os.path.join(d, "data"), _free_port()
    as_root = hasattr(os, "geteuid") and os.geteuid() == 0
    run = (lambda cmd: subprocess.run(["runuser", "-u", "postgres", "--"] + cmd, check=True, capture_output=True)) if as_root \
        else (lambda cmd: subprocess.run(cmd, check=True, capture_output=True))
    if as_root:
        shutil.chown(d, "postgres")
    run([f"{bindir}/initdb", "-D", data, "-U", "postgres", "-A", "trust"])
    run([f"{bindir}/pg_ctl", "-D", data, "-o", f"-k {d} -p {port} -c listen_addresses=", "-l", os.path.join(d, "log"), "-w", "start"])

    def stop():
        try:
            run([f"{bindir}/pg_ctl", "-D", data, "-m", "immediate", "stop"])
        finally:
            shutil.rmtree(d, ignore_errors=True)
    atexit.register(stop)
    return f"host={d} port={port} user=postgres dbname=postgres"


def fresh_db():
    """Yhteys uuteen tietokantaan, johon on ajettu supabase/paper.sql. Heittää Skip, jos PostgreSQL:ää ei ole."""
    try:
        import psycopg
        from psycopg.conninfo import make_conninfo
    except ImportError:
        raise Skip("psycopg puuttuu (pip install 'psycopg[binary]')")
    dsn = os.environ.get("PAPER_TEST_PG") or _temp_cluster()
    if not dsn:
        raise Skip("PostgreSQL ei saatavilla (aseta PAPER_TEST_PG tai asenna postgresql)")
    name = f"paper_test_{os.getpid()}"
    admin = psycopg.connect(dsn, autocommit=True)
    admin.execute(f"drop database if exists {name}")
    admin.execute(f"create database {name}")

    def drop():
        try:
            conn.close()
            admin.execute(f"drop database if exists {name}")
            admin.close()
        except Exception:
            pass
    conn = psycopg.connect(make_conninfo(dsn, dbname=name), autocommit=True)
    atexit.register(drop)
    conn.execute(STUB)
    with open(SCHEMA, encoding="utf-8") as f:
        conn.execute(f.read())
    return conn


def run_main(fn):
    """Ajaa testin; Skip -> paluuarvo 0 ja selvä viesti."""
    try:
        fn()
    except Skip as e:
        if os.environ.get("PAPER_TEST_REQUIRE_PG"):   # CI: ohitus on virhe
            print(f"VIRHE: {e}")
            sys.exit(1)
        print(f"OHITETTU: {e}")
        sys.exit(0)


class FakeREST:
    """PostgREST-välikerros: vain paper.py:n ja paper_watch.py:n käyttämät kutsut (GET-suodattimet, POST, PATCH)."""

    def __init__(self, conn):
        self.conn, self.down, self.calls = conn, False, []

    def __call__(self, path, method="GET", body=None, prefer=None):
        import psycopg
        self.calls.append((method, path))
        if self.down:
            raise RuntimeError("HTTP 503: ei yhteyttä")
        tbl, _, qs = path.partition("?")
        q = urllib.parse.parse_qs(qs)
        where, args, order, limit = [], [], None, None
        for k, vs in q.items():
            for v in vs:
                if k in ("select", "on_conflict"):
                    continue
                if k == "order":
                    order = ", ".join(p.replace(".desc", " desc").replace(".asc", "") for p in v.split(","))
                    continue
                if k == "limit":
                    limit = int(v)
                    continue
                if v == "is.null":
                    where.append(f"{k} is null")
                    continue
                if v == "not.is.null":
                    where.append(f"{k} is not null")
                    continue
                op, val = v.split(".", 1)
                if op == "in":
                    where.append(f"{k} = any(%s)")
                    args.append(val.strip("()").split(","))
                    continue
                where.append(f"{k} {dict(gte='>=', gt='>', lte='<=', lt='<', eq='=')[op]} %s")
                args.append(val)
        w = (" where " + " and ".join(where)) if where else ""
        try:
            if method == "GET":
                sql = f"select {q['select'][0]} from {tbl}{w}" + (f" order by {order}" if order else "") + (f" limit {limit}" if limit else "")
                return self.conn.execute(f"select coalesce(json_agg(row_to_json(x)), '[]') from ({sql}) x", args).fetchone()[0]
            if method == "POST":
                cols = ", ".join(sorted({k for r in body for k in r}))
                conflict = " on conflict (uniq_key) do nothing" if tbl == "arbit_paper" else ""
                self.conn.execute(f"insert into {tbl} ({cols}) select {cols} from json_populate_recordset(null::{tbl}, %s){conflict}", [json.dumps(body)])
                return None
            if method == "PATCH":
                sets = ", ".join(f"{k} = %s" for k in body)
                self.conn.execute(f"update {tbl} set {sets}{w}", [json.dumps(v) if isinstance(v, (dict, list)) else v for v in body.values()] + args)
                return None
        except psycopg.Error as e:
            raise RuntimeError(f"HTTP 400: {str(e).splitlines()[0]}")
