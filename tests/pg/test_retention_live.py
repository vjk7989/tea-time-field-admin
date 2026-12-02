"""Behavioural tests of 012_retention.sql on a real PostgreSQL (own database)."""
import uuid

import pytest

from conftest import MIGRATIONS, Session, apply_sql, make_db
from test_migrations_live import add_user

pytestmark = pytest.mark.pglive

DB = "fa_retention"
O = str(uuid.uuid4())


@pytest.fixture(scope="module")
def conn():
    c = make_db(DB)
    add_user(c, O, "ret_one")
    yield c
    c.close()


def ping(conn, age):
    conn.execute("insert into public.location_pings (officer_id, lat, lng, recorded_at)"
                 " values (%s, 12.9, 77.5, now() - %s::interval)", (O, age))


def test_purges_only_older_than_30_days(conn):
    for age in ("31 days", "45 days", "29 days 23 hours", "1 hour"):
        ping(conn, age)
    visits_before = conn.execute("select count(*) from public.visits").fetchone()[0]
    assert conn.execute("select public.purge_old_pings()").fetchone()[0] == 2
    assert conn.execute("select count(*) from public.location_pings").fetchone()[0] == 2
    assert conn.execute("select public.purge_old_pings()").fetchone()[0] == 0
    assert conn.execute("select count(*) from public.visits").fetchone()[0] == visits_before
    assert conn.execute("select count(*) from public.profiles").fetchone()[0] == 1


def test_not_executable_by_api_roles(conn):
    for role in ("anon", "authenticated", "service_role"):
        s = Session(DB, role)
        assert s.err("select public.purge_old_pings()").sqlstate == "42501", role
        s.close()


def test_reapplies(conn):
    apply_sql(conn, next(m for m in MIGRATIONS if m.name == "012_retention.sql"))
