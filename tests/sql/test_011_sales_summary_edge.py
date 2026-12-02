"""Edge-case static tests for 011_sales_summary.sql (T3.7a; build-plan T3.7a, 2.9, 2.11).

Complements test_011_sales_summary.py (not duplicated): exact signature and volatility, statement
order for a safe re-run, the exact ACL set, schema-qualification under search_path '', the
half-open IST window used by every aggregate, the validation order (admin, then dates, then reads),
the per_officer filter, the exact result key set and the absence of float arithmetic or dynamic SQL.
Behaviour on a real PostgreSQL lives in tests/pg/test_sales_summary_edge_live.py.
"""
import re

from pglast import ast

from tests.sql.sqlutil import MIGRATIONS, functions, grants, parse_file

SQL = (MIGRATIONS / "011_sales_summary.sql").read_text(encoding="utf-8")
STMTS = parse_file("011_sales_summary.sql")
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


# ---- signature (AC1, AC3, 2.11) ------------------------------------------------------------------

def test_signature_date_date_uuid_returning_jsonb():
    assert [p.name for p in FN.parameters] == ["p_from", "p_to", "p_officer"]
    assert [p.argType.names[-1].sval for p in FN.parameters] == ["date", "date", "uuid"]
    assert FN.parameters[0].defexpr is None and FN.parameters[1].defexpr is None
    assert isinstance(FN.parameters[2].defexpr, ast.A_Const) and FN.parameters[2].defexpr.isnull
    assert FN.returnType.names[-1].sval == "jsonb"
    assert not FN.returnType.setof
    assert FN.replace is False


def test_plpgsql_stable_invoker_empty_search_path():
    assert OPTS["language"].sval == "plpgsql"
    assert OPTS["volatility"].sval == "stable"
    assert OPTS["security"].boolval is False  # accepted decision: security invoker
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
    assert d.objects[0].objname[-1].sval == "sales_summary"
    assert [a.names[-1].sval for a in d.objects[0].objargs] == ["date", "date", "uuid"]
    assert len(STMTS) == 6  # begin, drop, create, revoke, grant, commit: nothing else


def test_acl_is_exactly_revoke_public_anon_then_grant_authenticated():
    acl = [(bool(g.is_grant), {(r.rolename or "public").lower() for r in g.grantees},
            [p.priv_name for p in (g.privileges or [])]) for g in grants(STMTS)]
    assert acl == [(False, {"public", "anon"}, ["execute"]), (True, {"authenticated"}, ["execute"])]


# ---- search_path '' : everything schema-qualified ------------------------------------------------

def test_every_function_call_is_schema_qualified():
    keywords = {"if", "in", "not", "coalesce", "case", "when", "exception", "filter", "over",
                "using", "and", "or", "from", "select", "into", "on", "where", "return", "as",
                "then", "else", "end", "by", "join", "int", "jsonb", "x", "v", "p", "sh"}
    bare = {m for m in re.findall(r"(?<![.\w])([a-z_]\w*)\s*\(", CODE) if m not in keywords}
    assert bare == set(), f"unqualified calls under search_path '': {bare}"
    assert "public.is_admin()" in CODE and "public.ist_today()" in CODE


def test_every_table_reference_is_schema_qualified():
    rels = re.findall(r"\b(?:from|join)\s+([a-z_][\w.]*)", CODE)
    for rel in rels:
        if rel in ("public", "pg_catalog"):
            continue
        assert rel.startswith("public.") or rel == "(", rel
    assert {"public.profiles", "public.visits", "public.shops"} <= set(rels)


# ---- validation (AC1, AC2) -----------------------------------------------------------------------

def test_admin_check_runs_before_any_validation_or_read():
    adm = CODE.index("public.is_admin()")
    for later in ("p_from is null", "public.ist_today()", "public.profiles", "public.visits", "public.shops"):
        assert adm < CODE.index(later), later


def test_dates_validated_before_any_read():
    bad = BODY.index("message = 'bad_input'")
    for later in ("from public.visits", "from public.shops", "from public.profiles"):
        assert bad < BODY.index(later), later


def test_span_and_floor_limits_are_exact():
    # accepted decision: inclusive span 731 ok, 732 rejected; 2020-01-01 itself allowed
    assert "p_to - p_from + 1 > 731" in BODY
    assert ">= 731" not in BODY and "> 730" not in BODY
    assert "p_from < date '2020-01-01'" in BODY and "p_from <= date" not in BODY
    assert "p_to > public.ist_today()" in BODY and "p_to >= public.ist_today()" not in BODY


def test_no_session_clock_or_session_time_zone():
    for bad in ("current_date", "now()", "localtimestamp", "current_timestamp", "timezone("):
        assert bad not in CODE


# ---- IST window (2.9) ----------------------------------------------------------------------------

def test_window_is_half_open_ist_days():
    assert "v_start := p_from::timestamp at time zone 'asia/kolkata';" in BODY
    assert "v_end := (p_to + 1)::timestamp at time zone 'asia/kolkata';" in BODY


def test_every_aggregate_uses_the_half_open_window():
    # totals, new_shops, per_officer: >= start and < end, never <= end or between
    assert len(re.findall(r"created_at >= v_start and \w+\.created_at < v_end", CODE)) == 3
    assert "<= v_end" not in CODE and " between " not in CODE


# ---- counting rules (AC3, AC4, accepted decisions) -----------------------------------------------

def test_totals_count_only_officer_owned_visits():
    assert "join public.profiles p on p.id = v.officer_id and p.role = 'officer'" in BODY


def test_officer_filter_applies_to_visits_and_new_shops():
    assert "(p_officer is null or v.officer_id = p_officer)" in BODY
    assert "(p_officer is null or sh.created_by = p_officer)" in BODY


def test_orders_and_value_count_only_order_outcome():
    assert BODY.count("filter (where v.outcome = 'order')") == 4
    assert BODY.count("coalesce(pg_catalog.sum(v.order_value) filter (where v.outcome = 'order'), 0)") == 2


def test_conversion_zero_without_visits_and_rounded_to_4():
    assert "case when v_visits = 0 then 0 else pg_catalog.round(v_orders::numeric / v_visits, 4) end" in BODY
    assert "case when x.visits = 0 then 0 else pg_catalog.round(x.orders::numeric / x.visits, 4) end" in BODY


def test_per_officer_window_in_on_clause_and_empty_is_array():
    on = BODY.split("left join public.visits v on ", 1)[1].split(" where ", 1)[0]
    assert "v.officer_id = p.id and v.created_at >= v_start and v.created_at < v_end" in on
    assert "order by x.full_name, x.id), '[]'::jsonb)" in BODY


def test_no_float_arithmetic():
    for bad in ("::float", "double precision", "::real", "float8", "float4"):
        assert bad not in CODE


# ---- result shape (AC3) --------------------------------------------------------------------------

def test_result_has_exactly_the_agreed_keys():
    base = BODY.split("v_out := pg_catalog.jsonb_build_object(", 1)[1].split(");", 1)[0]
    assert sorted(re.findall(r"'(\w+)',", base)) == sorted(
        ["from", "to", "visits", "orders", "order_value", "conversion", "new_shops"])
    assert "v_out := v_out || pg_catalog.jsonb_build_object('per_officer', v_per);" in BODY


def test_no_dynamic_sql_anywhere():
    assert not re.search(r"\bexecute\b", CODE)
    assert "format(" not in CODE and "quote_" not in CODE
