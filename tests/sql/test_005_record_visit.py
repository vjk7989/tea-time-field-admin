import re

from pglast import ast

from tests.sql.sqlutil import MIGRATIONS, functions, grants, parse_file

SQL = (MIGRATIONS / "005_record_visit.sql").read_text(encoding="utf-8")
STMTS = parse_file("005_record_visit.sql")
FUNCS = {f.funcname[-1].sval: f for f in functions(STMTS)}


def body(name):
    for opt in FUNCS[name].options:
        if opt.defname == "as":
            return opt.arg[0].sval
    raise AssertionError(name)


def flat(s):
    return re.sub(r"\s+", " ", s)


RV = flat(body("record_visit"))


def test_parses_and_objects():
    assert set(FUNCS) == {"record_visit", "shop_seen"}
    assert isinstance(STMTS[0], ast.TransactionStmt)
    assert isinstance(STMTS[-1], ast.TransactionStmt)
    assert any(isinstance(s, ast.ViewStmt) for s in STMTS)


def test_security_definer_search_path_no_dynamic_sql():
    for n in FUNCS:
        d = {o.defname: o for o in FUNCS[n].options}
        assert d["security"].arg.boolval is True
    assert SQL.count("set search_path = ''") == 2
    assert not re.search(r"\bexecute\s+(format|'|\w+\s*\|\|)", body("record_visit"), re.I)
    assert "format(" not in SQL


def test_grants_and_rerunnable():
    for sig in ("record_visit", "shop_seen"):
        assert re.search(rf"revoke execute on function public\.{sig}\([^)]*\) from public, anon;", SQL)
        assert re.search(rf"grant\s+execute on function public\.{sig}\([^)]*\) to authenticated;", SQL)
    assert len(grants(STMTS)) == 6  # 2 fn revoke + 2 fn grant + view revoke + view grant
    assert not re.search(r"^grant .* to (anon|public)\b", SQL, re.M)
    assert SQL.count("drop function if exists") == 2
    assert "drop view if exists public.visits_v" in SQL


def test_record_visit_signature():
    names = [p.name for p in FUNCS["record_visit"].parameters ]
    assert names == ["p_client_key", "p_shop_name", "p_shopkeeper_name", "p_area", "p_phone_enc",
                     "p_phone_hash", "p_lat", "p_lng", "p_outcome", "p_order_notes",
                     "p_order_value", "p_reason", "p_audio_path", "p_photos"]
    assert [p.name for p in FUNCS["shop_seen"].parameters][0] == "p_phone_hash"


def test_error_keys():
    for k in ("not_officer", "not_started", "day_finished", "bad_input", "bad_photos",
              "client_key_conflict"):
        assert f"message = '{k}'" in RV
    assert SQL.count("errcode = 'P0001'") == SQL.count("raise exception using")
    ss = flat(body("shop_seen"))
    assert "message = 'not_officer'" in ss and "message = 'bad_input'" in ss


def test_attendance_gate_before_idempotency_before_photos():
    assert "a.work_date = public.ist_today()" in RV
    assert RV.index("'not_started'") < RV.index("'day_finished'") < RV.index("client_key_conflict")
    assert RV.index("client_key_conflict") < RV.index("char_length(v_shop)") < RV.index("'bad_photos'")


def test_duplicate_and_race():
    assert "'duplicate', true" in RV and "'duplicate', false" in RV
    assert "exception when unique_violation" in RV
    assert "v_ex.officer_id <> v_uid" in RV


def test_input_limits():
    assert "char_length(v_shop) not between 1 and 80" in RV
    assert "char_length(v_keeper) not between 1 and 60" in RV
    assert "char_length(v_area) > 120" in RV
    assert "p_phone_hash !~ '^[0-9a-f]{64}$'" in RV
    assert "char_length(p_phone_enc) not between 1 and 500" in RV
    assert "char_length(v_notes) not between 1 and 1000" in RV
    assert "p_order_value not between 0 and 10000000" in RV
    assert "('Price', 'Stock full', 'Owner absent', 'Other')" in RV
    assert "or v_reason is not null" in RV
    assert "abs(p_lat) < 0.01 and abs(p_lng) < 0.01" in RV


def test_photo_rules():
    assert "jsonb_array_length(p_photos) <> 3" in RV
    assert "('shop_front', 'shop_banner', 'shop_selfie')" in RV
    assert "v_kind = any (v_kinds)" in RV and "v_path = any (v_paths)" in RV
    assert "'^visit-photos/' || v_uid::text || '/' || v_folder" in RV
    assert r"\.jpg$')" in RV
    assert "pg_catalog.to_char(public.ist_today(), 'YYYY-MM-DD')" in RV
    assert "o.bucket_id = 'visit-photos'" in RV and "o.bucket_id = 'visit-audio'" in RV
    assert "o.created_at >= now() - interval '30 minutes'" in RV
    assert "v_pacc <= 0 or v_pacc > 100" in RV
    assert "v_ptaken < now() - interval '30 minutes'" in RV
    assert "v_ptaken > now() + interval '60 seconds'" in RV
    assert r"'\.(webm|m4a)$')" in RV
    assert "abs(v_plat) < 0.01 and abs(v_plng) < 0.01" in RV


def test_shop_upsert_and_seen_before():
    assert "on conflict (phone_hash) do update set phone_hash = excluded.phone_hash" in RV
    assert "returning id, lat, lng into v_shop_id, v_slat, v_slng" in RV
    assert RV.index("order by v.created_at desc limit 1") < RV.index("insert into public.visits")
    assert "pr.full_name" in RV


def test_distances_use_own_pings_only():
    assert "lp.officer_id = v_uid" in RV
    assert "interval '10 minutes'" in RV
    assert "abs(extract(epoch from (lp.recorded_at - v_ptaken)))" in RV
    assert "v_slat is not null and v_slng is not null" in RV
    assert "distance_from_shop_m, ping_distance_m" in RV
    # photos are never rejected for distance
    assert "distance_from_shop_m" not in RV[: RV.index("insert into public.shops")]


def test_shop_seen_shape():
    ss = flat(body("shop_seen"))
    assert "limit 1" in ss and "v.officer_id = auth.uid()" in ss
    ret = FUNCS["shop_seen"].returnType
    assert ret.setof
    cols = [p.name for p in FUNCS["shop_seen"].parameters if p.name != "p_phone_hash"]
    assert cols == ["last_visit_at", "by_name", "by_me"]


def test_view_security_invoker_and_columns():
    v = next(s for s in STMTS if isinstance(s, ast.ViewStmt))
    assert v.view.relname == "visits_v"
    opts = {o.defname: o.arg.sval for o in v.options}
    assert opts == {"security_invoker": "true"}
    assert "v.client_key" in SQL
    assert "revoke all on public.visits_v from public, anon, authenticated;" in SQL
    assert "grant  select on public.visits_v to authenticated;" in SQL
