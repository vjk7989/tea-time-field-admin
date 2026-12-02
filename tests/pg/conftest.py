"""Real-PostgreSQL fixtures. Needs the throwaway cluster from scripts/pgtest/start.ps1."""
from pathlib import Path

import pytest

psycopg = pytest.importorskip("psycopg")

ROOT = Path(__file__).resolve().parents[2]
MIGRATIONS = sorted((ROOT / "supabase" / "migrations").glob("*.sql"))
STUB = Path(__file__).with_name("supabase_stub.sql")
HOST, PORT = "127.0.0.1", 55432


def connect(user="postgres", dbname="postgres"):
    return psycopg.connect(host=HOST, port=PORT, user=user, dbname=dbname,
                           autocommit=True, connect_timeout=3)


def pytest_collection_modifyitems(config, items):
    try:
        connect().close()
        return
    except Exception as e:  # cluster not reachable
        skip = pytest.mark.skip(reason=f"pgtest cluster not reachable on {HOST}:{PORT}: {e}")
    for item in items:
        if "pglive" in item.keywords:
            item.add_marker(skip)


def apply_sql(conn, path):
    conn.execute(Path(path).read_text(encoding="utf-8"))


def make_db(name, with_migrations=True):
    with connect() as c:
        c.execute(f"drop database if exists {name} with (force)")
        c.execute(f"create database {name}")
    conn = connect(dbname=name)
    apply_sql(conn, STUB)
    if with_migrations:
        for m in MIGRATIONS:
            apply_sql(conn, m)
    return conn


@pytest.fixture(scope="session")
def admin_conn():
    """Superuser connection to fa_test with stub + all migrations applied once."""
    conn = make_db("fa_test")
    yield conn
    conn.close()


@pytest.fixture(scope="session")
def dbname(admin_conn):
    return "fa_test"


class Session:
    """A login-role connection that acts as an API role + JWT subject."""

    def __init__(self, dbname, role, uid=None):
        self.conn = connect(user="fa_session", dbname=dbname)
        self.conn.execute(f"set role {role}")
        if uid:
            self.conn.execute("select set_config('request.jwt.claim.sub', %s, false)", (str(uid),))

    def q(self, sql, params=None):
        return self.conn.execute(sql, params).fetchall()

    def one(self, sql, params=None):
        return self.conn.execute(sql, params).fetchone()[0]

    def err(self, sql, params=None):
        """Run a statement that must fail; return the psycopg error."""
        try:
            self.conn.execute(sql, params)
        except psycopg.Error as e:
            return e
        raise AssertionError("statement unexpectedly succeeded: " + sql)

    def close(self):
        self.conn.close()


@pytest.fixture(scope="module")
def session(dbname):
    opened = []

    def make(role, uid=None):
        s = Session(dbname, role, uid)
        opened.append(s)
        return s

    yield make
    for s in opened:
        s.close()


def pytest_configure(config):
    config.addinivalue_line("markers", "pglive: needs the local real-Postgres cluster (scripts/pgtest)")
