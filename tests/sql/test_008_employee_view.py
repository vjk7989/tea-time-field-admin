import re

from pglast import ast

from tests.sql.sqlutil import MIGRATIONS, grants, parse_file

SQL = (MIGRATIONS / "008_employee_view.sql").read_text(encoding="utf-8")
STMTS = parse_file("008_employee_view.sql")
VIEW = next(s for s in STMTS if isinstance(s, ast.ViewStmt))
FLAT = re.sub(r"\s+", " ", SQL)

COLUMNS = ["id", "username", "full_name", "hq", "active", "attendance_id", "beat",
           "distributor_name", "joint_working", "joint_role", "joint_name",
           "checked_in_at", "work_started_at", "work_ended_at", "selfie_path",
           "visits_today", "orders_today", "last_lat", "last_lng", "last_seen",
           "status", "location_off_since"]


def test_parses_in_transaction():
    assert isinstance(STMTS[0], ast.TransactionStmt)
    assert isinstance(STMTS[-1], ast.TransactionStmt)


def test_view_shape():
    assert VIEW.replace is False
    assert "drop view if exists public.employee_today_v;" in SQL
    assert VIEW.view.schemaname == "public" and VIEW.view.relname == "employee_today_v"
    assert [o.defname for o in VIEW.options] == ["security_invoker"]
    assert "with (security_invoker = true)" in SQL
    cols = [t.name or t.val.fields[-1].sval for t in VIEW.query.targetList]
    assert cols == COLUMNS


def test_officers_only_including_inactive():
    assert "where p.role = 'officer'" in FLAT
    assert "p.active =" not in FLAT and "and p.active" not in FLAT


def test_uses_ist_today_and_no_naive_date():
    assert FLAT.count("public.ist_today()") == 2
    assert "current_date" not in SQL.lower()


def test_status_values_in_order():
    m = re.search(r"case when a\.id is null then '(\w+)' when a\.work_ended_at is not null then "
                  r"'(\w+)' when a\.work_started_at is not null then '(\w+)' else '(\w+)' end as status", FLAT)
    assert m.groups() == ("not_checked_in", "finished", "working", "checked_in")


def test_location_off_boundary_and_finished_null():
    assert "pg_catalog.now() - lp.recorded_at > interval '300 seconds'" in FLAT  # 5:00 not off, 5:01 off
    assert ">= interval" not in FLAT
    assert "a.work_started_at is not null and a.work_ended_at is null" in FLAT
    assert "then coalesce(lp.recorded_at, a.work_started_at) end as location_off_since" in FLAT
    assert "else" not in FLAT.split("as location_off_since")[0].split("end as status")[1]


def test_no_sensitive_columns():
    for bad in ("phone", "token", "hash", "device", "audio", "checkin_lat", "checkin_lng"):
        assert bad not in " ".join(COLUMNS)
    assert "kind = 'checkin_selfie'" in FLAT
    assert not re.search(r"public\.(shops|devices|device_tokens)", SQL)


def test_grants():
    g = grants(STMTS)
    assert len(g) == 2
    assert "revoke all on public.employee_today_v from public, anon, authenticated;" in FLAT
    assert "grant select on public.employee_today_v to authenticated;" in FLAT
    assert not re.search(r"^grant .* to (anon|public)\b", SQL, re.M)


def test_schema_qualified():
    assert not re.search(r"\b(from|join) (profiles|attendance|photos|visits|location_pings)\b", FLAT)
