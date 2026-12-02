"""Edge-case static tests for 010_analytics.sql (T3.6a; build-plan T3.6a, 2.9, 2.11).

Complements test_010_analytics.py (not duplicated): signature and volatility, statement order for a
safe re-run, the exact ACL set, schema-qualification under search_path '', the half-open IST window
used by every aggregate, the per_officer filter, conversion rounding, the exact result key set and
the absence of float arithmetic. Behaviour on a real PostgreSQL lives in
tests/pg/test_analytics_edge_live.py.
"""
import re

from pglast import ast

from tests.sql.sqlutil import MIGRATIONS, functions, grants, parse_file

SQL = (MIGRATIONS / "010_analytics.sql").read_text(encoding="utf-8")
STMTS = parse_file("010_analytics.sql")
FN = functions(STMTS)[0]
OPTS = {o.defname: o.arg for o in FN.options}
BODY = re.sub(r"\s+", " ", OPTS["as"][0].sval).lower()
# body without the declare section and string literals, for identifier checks
CODE = re.sub(r"'[^']*'", "''", BODY.split(" begin ", 1)[1])


def index_of(pred):
    for i, s in enumerate(STMTS):
        if pred(s):
            return i
    raise AssertionError("statement not found")


# ---- signature (AC1, accepted decision: jsonb) ---------------------------------------------------

def test_single_int_argument_returning_jsonb():
    assert [p.name for p in FN.parameters] == ["p_days"]
    assert FN.parameters[0].argType.names[-1].sval == "int4"
    assert FN.returnType.names[-1].sval == "jsonb"
    assert not FN.returnType.setof
    assert FN.replace is False  # dropped and re-created, never "create or replace" with a new shape


def test_plpgsql_stable_definer_empty_search_path():
    assert OPTS["language"].sval == "plpgsql"
    assert OPTS["volatility"].sval == "stable"
    assert OPTS["security"].boolval is True
    sp = [o for o in FN.options if o.defname == "set"]
    assert len(sp) == 1 and sp[0].arg.name == "search_path"
    assert [a.val.sval for a in sp[0].arg.args] == [""]


# ---- re-run safety -------------------------------------------------------------------------------

def test_drop_precedes_create_and_acl_follows_create():
    drop = index_of(lambda s: isinstance(s, ast.DropStmt))
    create = index_of(lambda s: isinstance(s, ast.CreateFunctionStmt))
    g = [i for i, s in enumerate(STMTS) if isinstance(s, ast.GrantStmt)]
    assert drop < create < min(g)
    d = STMTS[drop]
    assert d.missing_ok is True
    assert d.objects[0].objname[-1].sval == "analytics"
    assert [a.names[-1].sval for a in d.objects[0].objargs] == ["int4"]


def test_acl_is_exactly_revoke_public_anon_then_grant_authenticated():
    acl = [(bool(g.is_grant), {(r.rolename or "public").lower() for r in g.grantees},
            [p.priv_name for p in (g.privileges or [])]) for g in grants(STMTS)]
    assert acl == [(False, {"public", "anon"}, ["execute"]), (True, {"authenticated"}, ["execute"])]


# ---- search_path '' : everything schema-qualified ------------------------------------------------

def test_every_function_call_is_schema_qualified():
    keywords = {"if", "in", "not", "coalesce", "case", "when", "exception", "filter", "over",
                "using", "and", "or", "from", "select", "into", "on", "where", "return", "as",
                "then", "else", "end", "by", "join", "g", "int", "jsonb", "x", "d", "s"}
    bare = {m for m in re.findall(r"(?<![.\w])([a-z_]\w*)\s*\(", CODE) if m not in keywords}
    assert bare == set(), f"unqualified calls under search_path '': {bare}"
    assert "public.is_admin()" in CODE and "public.ist_today()" in CODE


def test_every_table_reference_is_schema_qualified():
    for rel in re.findall(r"\b(?:from|join)\s+([a-z_][\w.]*)", CODE):
        if rel in ("pg_catalog.generate_series",):
            continue
        assert rel.startswith("public."), rel
    assert {"public.profiles", "public.visits", "public.shops"} <= set(
        re.findall(r"public\.(?:profiles|visits|shops)\b", CODE))


# ---- IST window (AC1, 2.9) -----------------------------------------------------------------------

def test_window_is_inclusive_today_and_p_days_long():
    assert "v_from := v_to - (p_days - 1);" in BODY
    assert "v_start := v_from::timestamp at time zone 'asia/kolkata';" in BODY
    assert "v_end := (v_to + 1)::timestamp at time zone 'asia/kolkata';" in BODY


def test_every_aggregate_uses_the_half_open_window():
    # per_officer, daily, new_shops: >= start and < end, never <= end or between
    assert CODE.count(">= v_start and") == 3
    assert len(re.findall(r"created_at < v_end", CODE)) == 3
    assert "<= v_end" not in CODE and " between " not in CODE


def test_no_session_clock_or_session_time_zone():
    for bad in ("current_date", "now()", "localtimestamp", "current_timestamp", "::date as day from public.visits"):
        assert bad not in CODE
    # the daily bucket is the IST date, not the session-zone date
    assert "(v.created_at at time zone 'asia/kolkata')::date" in BODY


# ---- p_days validation and error order (AC1) -----------------------------------------------------

def test_bad_input_rejects_null_and_anything_outside_the_set():
    assert "p_days is null or p_days not in (7, 30, 90)" in CODE
    assert "between" not in CODE and "p_days <" not in CODE and "p_days >" not in CODE


def test_admin_check_runs_before_any_read():
    adm = CODE.index("public.is_admin()")
    for later in ("p_days is null", "public.ist_today()", "public.profiles", "public.visits", "public.shops"):
        assert adm < CODE.index(later), later


# ---- per_officer ---------------------------------------------------------------------------------

def test_per_officer_active_or_with_visits_in_window_with_left_join():
    w = "where p.role = 'officer' and (p.active or v.id is not null)"
    assert w in BODY
    assert "where p.role = 'officer' and p.active group by" not in BODY  # old rule gone
    on = BODY.split("left join public.visits v on ", 1)[1].split(" where ", 1)[0]
    # the window lives in the ON clause, so "v.id is not null" means "has a visit in the window"
    assert "v.officer_id = p.id and v.created_at >= v_start and v.created_at < v_end" in on
    where = BODY.split(w, 1)[1].split("group by", 1)[0]
    assert where.strip() == ""  # no other visit filter in WHERE (would drop zero-visit officers)


def test_per_officer_empty_is_array_not_null():
    assert "order by x.full_name, x.id), '[]'::jsonb)" in BODY


def test_orders_and_value_count_only_order_outcome():
    assert BODY.count("filter (where v.outcome = 'order')") == 4
    assert BODY.count("coalesce(pg_catalog.sum(v.order_value) filter (where v.outcome = 'order'), 0)") == 2


def test_conversion_zero_without_visits_and_rounded_to_4():
    assert ("case when x.visits = 0 then 0 else pg_catalog.round(x.orders::numeric / x.visits, 4) end"
            in BODY)


def test_no_float_arithmetic():
    for bad in ("::float", "double precision", "::real", "float8", "float4"):
        assert bad not in CODE


# ---- daily and result shape (AC2, accepted decision) ---------------------------------------------

def test_daily_ascending_and_zero_filled():
    assert "order by d.day)" in BODY and "order by d.day desc" not in BODY
    assert "from (select g.ts::date as day from pg_catalog.generate_series(v_from, v_to, interval '1 day') g(ts)) d left join" in BODY
    for k in ("visits", "orders", "order_value"):
        assert f"'{k}', coalesce(s.{k}, 0)" in BODY


def test_result_has_exactly_the_agreed_keys():
    ret = BODY.split("return pg_catalog.jsonb_build_object(", 1)[1].split(");", 1)[0]
    keys = re.findall(r"'(\w+)',", ret)
    assert sorted(keys) == sorted(["from", "to", "days", "per_officer", "daily", "new_shops"])


def test_no_dynamic_sql_anywhere():
    assert not re.search(r"\bexecute\b", CODE)
    assert "format(" not in CODE
