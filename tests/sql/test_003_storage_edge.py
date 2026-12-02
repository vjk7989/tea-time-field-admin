"""Edge-case and privilege-escalation tests for 003_storage.sql (T1.2b, build-plan 2.10).

Static checks over the pglast AST. Each checker runs once on the real file (must pass)
and on hostile mutations of it (must fail), so a checker can never pass vacuously.\n"""
import pglast
import pytest
from pglast import ast, enums

from tests.sql.sqlutil import MIGRATIONS, grants, parse_file, policies
from tests.sql.test_002_rls import role_names, walk

SQL_TEXT = (MIGRATIONS / "003_storage.sql").read_text(encoding="utf-8")
STMTS = parse_file("003_storage.sql")
BUCKET_IDS = {"checkin-selfies", "visit-photos", "visit-audio"}
MIMES = {
    "checkin-selfies": {"image/jpeg"},
    "visit-photos": {"image/jpeg"},
    "visit-audio": {"audio/webm", "audio/mp4"},
}
LIMIT = 5 * 1024 * 1024
OFFICER = ("fa_officer_insert", "fa_officer_select")
ADMIN = "fa_admin_select"
AND = enums.BoolExprType.AND_EXPR
OR = enums.BoolExprType.OR_EXPR
NOT = enums.BoolExprType.NOT_EXPR
K_OP = enums.A_Expr_Kind.AEXPR_OP
K_IN = enums.A_Expr_Kind.AEXPR_IN
NOTHING = enums.OnConflictAction.ONCONFLICT_NOTHING
DO_UPDATE = enums.OnConflictAction.ONCONFLICT_UPDATE


# ---------------------------------------------------------------- helpers

def _parse(sql):
    return [s.stmt for s in pglast.parse_sql(sql)]


def _sub(text, old, new, count=-1):
    """Mutation helper: fail loudly if the anchor text is gone, so a mutation never no-ops."""
    assert old in text, old
    return text.replace(old, new, count)


def _fn(node):
    return ".".join(s.sval for s in node.funcname)


def _conjuncts(expr):
    if isinstance(expr, ast.BoolExpr) and expr.boolop == AND:
        out = []
        for a in expr.args:
            out.extend(_conjuncts(a))
        return out
    return [expr]


def _expr(p):
    """The single predicate of a policy (with_check for insert, qual for select)."""
    return p.with_check if p.cmd_name == "insert" else p.qual


def _pols(stmts):
    return {p.policy_name: p for p in policies(stmts)}


def _is_uid_text(n):
    return (isinstance(n, ast.TypeCast) and isinstance(n.arg, ast.FuncCall)
            and _fn(n.arg) == "auth.uid"
            and [s.sval for s in n.typeName.names][-1] == "text")


def _is_first_folder(n):
    """(storage.foldername(name))[1], exactly: subscript 1, not a slice, column `name`."""
    if not (isinstance(n, ast.A_Indirection) and isinstance(n.arg, ast.FuncCall)
            and _fn(n.arg) == "storage.foldername"):
        return False
    args = n.arg.args or ()
    if len(args) != 1 or not isinstance(args[0], ast.ColumnRef):
        return False
    if args[0].fields[-1].sval != "name":
        return False
    if len(n.indirection) != 1:
        return False
    idx = n.indirection[0]
    return (isinstance(idx, ast.A_Indices) and not idx.is_slice and idx.lidx is None
            and isinstance(idx.uidx, ast.A_Const) and idx.uidx.val.ival == 1)


def _is_folder_eq(c):
    if not (isinstance(c, ast.A_Expr) and c.kind == K_OP and [s.sval for s in c.name] == ["="]):
        return False
    return ((_is_first_folder(c.lexpr) and _is_uid_text(c.rexpr))
            or (_is_first_folder(c.rexpr) and _is_uid_text(c.lexpr)))


def _bucket_set(c):
    """Bucket ids when c is `bucket_id in (...)` / `bucket_id = '<id>'`, else None."""
    if not (isinstance(c, ast.A_Expr) and isinstance(c.lexpr, ast.ColumnRef)
            and c.lexpr.fields[-1].sval == "bucket_id" and [s.sval for s in c.name] == ["="]):
        return None
    if c.kind == K_IN:
        vals = c.rexpr
    elif c.kind == K_OP:
        vals = [c.rexpr]
    else:
        return None
    if not all(isinstance(v, ast.A_Const) and isinstance(v.val, ast.String) for v in vals):
        return None
    return {v.val.sval for v in vals}


def _is_call(c, name):
    return isinstance(c, ast.FuncCall) and _fn(c) == name and not c.args


# ---------------------------------------------------------------- checkers

def check_policy_shape(stmts):
    pols = _pols(stmts)
    assert set(pols) == set(OFFICER) | {ADMIN}
    assert len(policies(stmts)) == 3, "duplicate policy names"
    for n, p in pols.items():
        assert (p.table.schemaname, p.table.relname) == ("storage", "objects"), n
        assert p.permissive, n
        assert role_names(p.roles) == {"authenticated"}, n
        assert p.cmd_name in ("insert", "select"), n
    assert pols["fa_officer_insert"].cmd_name == "insert"
    assert pols["fa_officer_select"].cmd_name == "select"
    assert pols[ADMIN].cmd_name == "select", "admin policy must not allow insert"
    for n, p in pols.items():
        if p.cmd_name == "insert":
            assert p.qual is None and p.with_check is not None, n
        else:
            assert p.with_check is None and p.qual is not None, n


def check_bucket_scoped(stmts):
    """Every policy has a top-level conjunct limiting bucket_id to exactly the three ids."""
    for n, p in _pols(stmts).items():
        sets = [s for s in map(_bucket_set, _conjuncts(_expr(p))) if s is not None]
        assert sets, f"{n}: no top-level bucket_id restriction (applies to every bucket)"
        assert all(s <= BUCKET_IDS for s in sets), n
        assert set.intersection(*sets) == BUCKET_IDS, n


def check_no_or_not(stmts):
    """No OR / NOT anywhere: a disjunction could bypass the folder or active-officer check."""
    for n, p in _pols(stmts).items():
        for node in walk(_expr(p)):
            assert not (isinstance(node, ast.BoolExpr) and node.boolop in (OR, NOT)), n


def check_officer_folder(stmts):
    pols = _pols(stmts)
    for n in OFFICER:
        cs = _conjuncts(_expr(pols[n]))
        assert any(_is_folder_eq(c) for c in cs), f"{n}: missing exact first-segment uid check"


def check_no_prefix_or_owner(stmts):
    """No LIKE/ILIKE/regex/starts_with/left/position on the path and no `owner` column."""
    bad_kinds = {enums.A_Expr_Kind.AEXPR_LIKE, enums.A_Expr_Kind.AEXPR_ILIKE,
                 enums.A_Expr_Kind.AEXPR_SIMILAR}
    bad_ops = {"~", "~*", "~~", "~~*", "^@", "!~", "!~*"}
    bad_fns = {"starts_with", "left", "substr", "substring", "position", "strpos",
               "split_part", "regexp_like", "regexp_match", "storage.filename",
               "storage.extension"}
    for n, p in _pols(stmts).items():
        for node in walk(_expr(p)):
            if isinstance(node, ast.A_Expr):
                assert node.kind not in bad_kinds, n
                assert not ({s.sval for s in node.name} & bad_ops), n
            if isinstance(node, ast.FuncCall):
                assert _fn(node).split(".")[-1] not in bad_fns and _fn(node) not in bad_fns, n
            if isinstance(node, ast.ColumnRef):
                col = node.fields[-1]
                assert not (isinstance(col, ast.String) and col.sval in ("owner", "owner_id")), n


def check_officer_active(stmts):
    pols = _pols(stmts)
    for n in OFFICER:
        cs = _conjuncts(_expr(pols[n]))
        assert any(_is_call(c, "public.is_active_officer") for c in cs), \
            f"{n}: deactivated officer not blocked"


def check_admin(stmts):
    p = _pols(stmts)[ADMIN]
    cs = _conjuncts(p.qual)
    assert any(_is_call(c, "public.is_admin") for c in cs)
    calls = {_fn(x) for x in walk(p.qual) if isinstance(x, ast.FuncCall)}
    assert calls == {"public.is_admin"}, calls


def check_only_expected_statements(stmts):
    """Whitelist: bucket insert, bucket hardening update, policies, drop policy, txn control."""
    for s in stmts:
        if isinstance(s, (ast.CreatePolicyStmt, ast.TransactionStmt)):
            continue
        if isinstance(s, (ast.InsertStmt, ast.UpdateStmt)):
            assert (s.relation.schemaname, s.relation.relname) == ("storage", "buckets"), s
            continue
        if isinstance(s, ast.DropStmt):
            assert s.removeType == enums.ObjectType.OBJECT_POLICY, s
            continue
        raise AssertionError(f"unexpected statement {type(s).__name__}")


def check_no_storage_grants(stmts):
    assert not grants(stmts), "003 must not grant/revoke anything on storage"
    for s in stmts:
        assert not isinstance(s, (ast.AlterDefaultPrivilegesStmt, ast.AlterPolicyStmt,
                                  ast.AlterTableStmt, ast.AlterOwnerStmt)), type(s).__name__


def _bucket_insert(stmts):
    ins = [s for s in stmts if isinstance(s, ast.InsertStmt)]
    assert len(ins) == 1
    return ins[0]


def _rows(stmts):
    ins = _bucket_insert(stmts)
    cols = [c.name for c in ins.cols]
    assert len(cols) == len(set(cols))
    return [dict(zip(cols, r)) for r in ins.selectStmt.valuesLists]


def check_buckets(stmts):
    rows = _rows(stmts)
    ids = [r["id"].val.sval for r in rows]
    assert len(ids) == 3 and set(ids) == BUCKET_IDS, ids
    for r in rows:
        bid = r["id"].val.sval
        assert isinstance(r["name"], ast.A_Const) and r["name"].val.sval == bid, bid
        pub = r["public"]
        assert isinstance(pub, ast.A_Const) and isinstance(pub.val, ast.Boolean), bid
        assert pub.val.boolval is False, bid
        lim = r["file_size_limit"]
        assert isinstance(lim, ast.A_Const) and isinstance(lim.val, ast.Integer), bid
        assert lim.val.ival == LIMIT, bid
        arr = r["allowed_mime_types"]
        assert isinstance(arr, ast.A_ArrayExpr), bid
        mimes = [e.val.sval for e in arr.elements]
        for m in mimes:
            assert "*" not in m and m != "application/octet-stream", m
            assert m == m.lower() and m.strip() == m, m
        assert len(mimes) == len(set(mimes)) and set(mimes) == MIMES[bid], bid


def check_conflict_cannot_leave_public(stmts):
    """A pre-existing bucket with public=true / bigger limit / wider mimes must end up safe.

    Accepted: `on conflict do update` setting the safe values, or `on conflict do nothing`
    followed by an `update storage.buckets set public = false, file_size_limit = ...,
    allowed_mime_types = ...` scoped to the three ids.
    """
    ins = _bucket_insert(stmts)
    oc = ins.onConflictClause
    assert oc is not None, "plain insert errors when a bucket already exists"
    if oc.action == DO_UPDATE:
        set_cols = {t.name for t in oc.targetList}
        assert {"public", "file_size_limit", "allowed_mime_types"} <= set_cols, set_cols
        pub = next(t.val for t in oc.targetList if t.name == "public")
        assert not (isinstance(pub, ast.A_Const) and pub.val.boolval), "do update sets public=true"
        return
    assert oc.action == NOTHING
    idx = stmts.index(ins)
    ups = [s for s in stmts[idx + 1:] if isinstance(s, ast.UpdateStmt)
           and (s.relation.schemaname, s.relation.relname) == ("storage", "buckets")]
    assert ups, ("on conflict do nothing keeps an existing public/oversized bucket as is; "
                 "no follow-up update enforces public=false and the limits")
    cols = set()
    for u in ups:
        assert u.whereClause is not None, "unscoped update touches every bucket"
        ids = set()
        for n in walk(u.whereClause):
            if isinstance(n, ast.A_Const) and isinstance(n.val, ast.String):
                ids.add(n.val.sval)
        assert ids <= BUCKET_IDS and ids, ids
        for t in u.targetList:
            cols.add(t.name)
            if t.name == "public":
                assert isinstance(t.val, ast.A_Const) and t.val.val.boolval is False
    assert {"public", "file_size_limit", "allowed_mime_types"} <= cols, cols


def check_idempotent_policies(stmts):
    """Re-running the file: every create policy needs a prior drop policy if exists."""
    dropped = set()
    for s in stmts:
        if isinstance(s, ast.DropStmt) and s.removeType == enums.ObjectType.OBJECT_POLICY:
            assert s.missing_ok, "drop policy without if exists"
            for o in s.objects:
                names = [x.sval for x in o]
                assert names[:2] == ["storage", "objects"], names
                dropped.add(names[-1])
        if isinstance(s, ast.CreatePolicyStmt):
            assert s.policy_name in dropped, f"create policy {s.policy_name} fails on re-run"


ALL_CHECKS = [
    check_policy_shape, check_bucket_scoped, check_no_or_not, check_officer_folder,
    check_no_prefix_or_owner, check_officer_active, check_admin,
    check_only_expected_statements, check_no_storage_grants, check_buckets,
]


# ---------------------------------------------------------------- AC4: parse

def test_003_parses_after_001_and_002_as_one_script():
    pre = "".join((MIGRATIONS / f).read_text(encoding="utf-8") + "\n"
                  for f in ("001_schema.sql", "002_rls.sql"))
    assert len(_parse(pre + SQL_TEXT)) == len(_parse(pre)) + len(STMTS)


def test_003_has_no_bom_and_parses_with_crlf():
    raw = (MIGRATIONS / "003_storage.sql").read_bytes()
    assert not raw.startswith(b"\xef\xbb\xbf")
    crlf = SQL_TEXT.replace("\r\n", "\n").replace("\n", "\r\n")
    assert len(_parse(crlf)) == len(STMTS)


@pytest.mark.parametrize("check", ALL_CHECKS, ids=lambda c: c.__name__)
def test_real_file_passes(check):
    check(STMTS)


# ---------------------------------------------------------------- AC1: buckets

BUCKET_MUTATIONS = {
    "public_true": ("'checkin-selfies', false", "'checkin-selfies', true"),
    "public_null": ("'visit-audio',     false", "'visit-audio',     null"),
    "limit_plus_one": ("5242880, array['image/jpeg']),\n  ('visit-photos'",
                       "5242881, array['image/jpeg']),\n  ('visit-photos'"),
    "limit_minus_one": ("5242880, array['audio/webm'", "5242879, array['audio/webm'"),
    "limit_null": ("5242880, array['audio/webm'", "null, array['audio/webm'"),
    "limit_10mb": ("5242880, array['audio/webm'", "10485760, array['audio/webm'"),
    "mime_image_wildcard": ("'visit-photos',    false, 5242880, array['image/jpeg']",
                            "'visit-photos',    false, 5242880, array['image/*']"),
    "mime_octet_stream": ("array['audio/webm', 'audio/mp4']",
                          "array['audio/webm', 'audio/mp4', 'application/octet-stream']"),
    "mime_star": ("array['audio/webm', 'audio/mp4']", "array['*/*']"),
    "mime_extra_png": ("'checkin-selfies', false, 5242880, array['image/jpeg']",
                       "'checkin-selfies', false, 5242880, array['image/jpeg', 'image/png']"),
    "mime_missing_mp4": ("array['audio/webm', 'audio/mp4']", "array['audio/webm']"),
    "mime_duplicate": ("array['audio/webm', 'audio/mp4']",
                       "array['audio/webm', 'audio/mp4', 'audio/mp4']"),
    "mime_null": ("array['audio/webm', 'audio/mp4']", "null"),
    "mime_uppercase": ("array['audio/webm', 'audio/mp4']", "array['audio/webm', 'AUDIO/MP4']"),
    "name_differs": ("('visit-photos',    'visit-photos'", "('visit-photos',    'photos'"),
    "fourth_bucket": ("array['audio/webm', 'audio/mp4'])\n",
                      "array['audio/webm', 'audio/mp4']),\n"
                      "  ('public-dump', 'public-dump', false, 5242880, array['image/jpeg'])\n"),
}


@pytest.mark.parametrize("old,new", list(BUCKET_MUTATIONS.values()), ids=list(BUCKET_MUTATIONS))
def test_bucket_mutation_rejected(old, new):
    with pytest.raises(AssertionError):
        check_buckets(_parse(_sub(SQL_TEXT, old, new)))


def test_on_conflict_cannot_leave_existing_bucket_public():
    """A pre-existing public/oversized bucket must be forced back to the safe values."""
    check_conflict_cannot_leave_public(STMTS)


def test_on_conflict_targets_id_and_resets_every_safety_column():
    oc = _bucket_insert(STMTS).onConflictClause
    assert oc.action == DO_UPDATE
    assert [e.name for e in oc.infer.indexElems] == ["id"]
    assert oc.whereClause is None, "a where clause could skip resetting some rows"
    tl = {t.name: t.val for t in oc.targetList}
    assert isinstance(tl["public"], ast.A_Const) and tl["public"].val.boolval is False
    for col in ("file_size_limit", "allowed_mime_types", "name"):
        v = tl[col]
        assert isinstance(v, ast.ColumnRef), col
        assert [f.sval for f in v.fields] == ["excluded", col], col


# Fixed literal baseline for the conflict-checker cases: independent of the file's history.
BUCKET_INSERT_BASE = (
    "insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)\n"
    "values\n"
    "  ('checkin-selfies', 'checkin-selfies', false, 5242880, array['image/jpeg']),\n"
    "  ('visit-photos',    'visit-photos',    false, 5242880, array['image/jpeg']),\n"
    "  ('visit-audio',     'visit-audio',     false, 5242880, array['audio/webm', 'audio/mp4'])\n"
)
SAFE_UPDATE = ("update storage.buckets set public = false, "
               "file_size_limit = 5242880, allowed_mime_types = case id when 'visit-audio' "
               "then array['audio/webm','audio/mp4'] else array['image/jpeg'] end "
               "where id in ('checkin-selfies', 'visit-photos', 'visit-audio');")


def _base(tail):
    return _parse(BUCKET_INSERT_BASE + tail)


@pytest.mark.parametrize("tail", [
    "on conflict (id) do update set public = false, "
    "file_size_limit = excluded.file_size_limit, "
    "allowed_mime_types = excluded.allowed_mime_types;",
    "on conflict do nothing;\n" + SAFE_UPDATE,
], ids=["do_update_safe", "do_nothing_plus_update"])
def test_conflict_checker_accepts_safe_shapes(tail):
    check_buckets(_base(tail))
    check_conflict_cannot_leave_public(_base(tail))


@pytest.mark.parametrize("tail", [
    "on conflict (id) do update set public = true, file_size_limit = excluded.file_size_limit,"
    " allowed_mime_types = excluded.allowed_mime_types;",
    "on conflict (id) do update set file_size_limit = excluded.file_size_limit,"
    " allowed_mime_types = excluded.allowed_mime_types;",
    "on conflict (id) do update set public = false;",
    "on conflict do nothing;",
    "on conflict do nothing;\n"
    "update storage.buckets set public = false, file_size_limit = 5242880,"
    " allowed_mime_types = array['image/jpeg'];",
    "on conflict do nothing;\n"
    "update storage.buckets set public = false where id = 'visit-audio';",
    ";",
], ids=["do_update_public_true", "do_update_missing_public", "do_update_public_only",
        "do_nothing_alone", "update_unscoped", "update_partial", "no_on_conflict"])
def test_conflict_checker_rejects_unsafe_shapes(tail):
    with pytest.raises(AssertionError):
        check_conflict_cannot_leave_public(_base(tail))


# ---------------------------------------------------------------- AC2/AC3: policies

INS_ANCHOR = "create policy fa_officer_insert on storage.objects\n  for insert to authenticated"
SEL_ANCHOR = "create policy fa_officer_select on storage.objects\n  for select to authenticated"
ADM_ANCHOR = "create policy fa_admin_select on storage.objects\n  for select to authenticated"
FOLDER_SQL = "(storage.foldername(name))[1] = auth.uid()::text"
BUCKETS_SQL = "bucket_id in ('checkin-selfies', 'visit-photos', 'visit-audio')"

POLICY_MUTATIONS = {
    # uid prefix collisions: 'abc' LIKE 'ab%' etc.
    "folder_like_prefix": (check_no_prefix_or_owner, FOLDER_SQL,
                           "name like auth.uid()::text || '/%'"),
    "folder_starts_with": (check_officer_folder, FOLDER_SQL,
                           "starts_with(name, auth.uid()::text)"),
    "folder_regex": (check_no_prefix_or_owner, FOLDER_SQL, "name ~ ('^' || auth.uid()::text)"),
    "folder_left": (check_no_prefix_or_owner, FOLDER_SQL,
                    "left(name, 36) = auth.uid()::text"),
    "folder_on_owner": (check_no_prefix_or_owner, FOLDER_SQL, "owner = auth.uid()"),
    "folder_on_owner_id": (check_officer_folder, FOLDER_SQL, "owner_id = auth.uid()::text"),
    "folder_index_0": (check_officer_folder, FOLDER_SQL,
                       "(storage.foldername(name))[0] = auth.uid()::text"),
    "folder_index_2": (check_officer_folder, FOLDER_SQL,
                       "(storage.foldername(name))[2] = auth.uid()::text"),
    "folder_slice": (check_officer_folder, FOLDER_SQL,
                     "(storage.foldername(name))[1:1] = array[auth.uid()::text]"),
    "folder_dropped": (check_officer_folder, "and " + FOLDER_SQL + "\n", ""),
    "folder_or_bypass": (check_no_or_not, FOLDER_SQL,
                         "(" + FOLDER_SQL + " or true)"),
    "active_officer_missing": (check_officer_active, "\n    and public.is_active_officer()", ""),
    "active_officer_or": (check_no_or_not, "and public.is_active_officer()",
                          "and (public.is_active_officer() or public.is_admin())"),
    "active_officer_not": (check_officer_active, "and public.is_active_officer()",
                           "and not public.is_active_officer()"),
    "buckets_missing": (check_bucket_scoped, BUCKETS_SQL + "\n    and ", ""),
    "buckets_extra_id": (check_bucket_scoped, BUCKETS_SQL,
                         "bucket_id in ('checkin-selfies', 'visit-photos', 'visit-audio', 'avatars')"),
    "buckets_negated": (check_bucket_scoped, BUCKETS_SQL,
                        "bucket_id not in ('checkin-selfies', 'visit-photos', 'visit-audio')"),
    "buckets_like": (check_bucket_scoped, BUCKETS_SQL, "bucket_id like 'visit-%'"),
    "buckets_or": (check_no_or_not, BUCKETS_SQL,
                   "(bucket_id = 'visit-audio' or bucket_id is not null)"),
    "admin_insert": (check_policy_shape, ADM_ANCHOR,
                     "create policy fa_admin_select on storage.objects\n  for insert to authenticated"),
    "admin_extra_insert_policy": (check_policy_shape, ADM_ANCHOR,
                                  "create policy fa_admin_insert on storage.objects for insert "
                                  "to authenticated with check (public.is_admin());\n" + ADM_ANCHOR),
    "admin_all": (check_policy_shape, ADM_ANCHOR,
                  "create policy fa_admin_select on storage.objects\n  for all to authenticated"),
    "admin_or_true": (check_admin, "and public.is_admin()", "and (public.is_admin() or true)"),
    "admin_missing_is_admin": (check_admin, "\n    and public.is_admin()", ""),
    "officer_update": (check_policy_shape, INS_ANCHOR,
                       "create policy fa_officer_insert on storage.objects\n  for update to authenticated"),
    "officer_delete": (check_policy_shape, SEL_ANCHOR,
                       "create policy fa_officer_select on storage.objects\n  for delete to authenticated"),
    "to_public": (check_policy_shape, SEL_ANCHOR,
                  "create policy fa_officer_select on storage.objects\n  for select to public"),
    "to_anon": (check_policy_shape, INS_ANCHOR,
                "create policy fa_officer_insert on storage.objects\n  for insert to anon"),
    "to_auth_and_anon": (check_policy_shape, ADM_ANCHOR,
                         "create policy fa_admin_select on storage.objects\n"
                         "  for select to authenticated, anon"),
    "no_to_clause": (check_policy_shape, ADM_ANCHOR,
                     "create policy fa_admin_select on storage.objects\n  for select"),
    "restrictive": (check_policy_shape, ADM_ANCHOR,
                    "create policy fa_admin_select on storage.objects as restrictive\n"
                    "  for select to authenticated"),
    "wrong_table": (check_policy_shape, "fa_admin_select on storage.objects",
                    "fa_admin_select on storage.buckets"),
}


@pytest.mark.parametrize("check,old,new", list(POLICY_MUTATIONS.values()),
                         ids=list(POLICY_MUTATIONS))
def test_policy_mutation_rejected(check, old, new):
    with pytest.raises(AssertionError):
        check(_parse(_sub(SQL_TEXT, old, new)))


@pytest.mark.parametrize("extra", [
    "create policy fa_x on storage.objects for update to authenticated using (true);",
    "create policy fa_x on storage.objects for delete to authenticated using (true);",
    "create policy fa_x on storage.objects for all to authenticated using (true);",
    "create policy fa_x on storage.objects for update to authenticated "
    "using (bucket_id in ('checkin-selfies', 'visit-photos', 'visit-audio') "
    "and (storage.foldername(name))[1] = auth.uid()::text and public.is_active_officer());",
], ids=["update", "delete", "all", "scoped_update"])
def test_extra_write_policy_rejected(extra):
    with pytest.raises(AssertionError):
        check_policy_shape(_parse(SQL_TEXT + "\n" + extra))


def test_duplicate_policy_name_rejected():
    dup = SQL_TEXT + "\n" + SQL_TEXT[SQL_TEXT.index("create policy fa_admin_select"):]
    with pytest.raises(AssertionError):
        check_policy_shape(_parse(dup))


def test_officer_policies_identical_predicates():
    """Insert and select officer predicates must be the same: no laxer read than write."""
    from pglast.stream import RawStream
    pols = _pols(STMTS)
    a = RawStream()(pols["fa_officer_insert"].with_check)
    b = RawStream()(pols["fa_officer_select"].qual)
    assert a == b


# ---------------------------------------------------------------- grants / extra statements

@pytest.mark.parametrize("extra", [
    "grant all on storage.objects to anon;",
    "grant select on storage.buckets to public;",
    "grant usage on schema storage to anon;",
    "revoke select on storage.objects from authenticated;",
    "alter default privileges in schema storage grant all on tables to anon;",
    "alter table storage.objects disable row level security;",
    "alter policy fa_admin_select on storage.objects using (true);",
    "update storage.objects set owner = null;",
    "delete from storage.objects;",
    "create function public.f() returns int language sql as 'select 1';",
], ids=["grant_objects_anon", "grant_buckets_public", "grant_schema_usage", "revoke",
        "default_privs", "disable_rls", "alter_policy", "update_objects", "delete_objects",
        "create_function"])
def test_extra_statement_rejected(extra):
    stmts = _parse(SQL_TEXT + "\n" + extra)
    with pytest.raises(AssertionError):
        check_no_storage_grants(stmts)
        check_only_expected_statements(stmts)


# ---------------------------------------------------------------- idempotency

def test_rerun_safe_create_policy_has_prior_drop_if_exists():
    """Plain `create policy` errors (42710) when the file is re-run."""
    check_idempotent_policies(STMTS)


POLICY_BASE = (
    "drop policy if exists fa_a on storage.objects;\n"
    "create policy fa_a on storage.objects for select to authenticated using (true);\n"
)


def test_idempotency_checker_accepts_drop_if_exists():
    check_idempotent_policies(_parse(POLICY_BASE))


@pytest.mark.parametrize("sql", [
    "create policy fa_a on storage.objects for select to authenticated using (true);",
    POLICY_BASE.replace("drop policy if exists", "drop policy"),
    POLICY_BASE.replace("fa_a on storage.objects;", "fa_b on storage.objects;"),
    POLICY_BASE.replace("fa_a on storage.objects;", "fa_a on public.objects;"),
    "create policy fa_a on storage.objects for select to authenticated using (true);\n"
    "drop policy if exists fa_a on storage.objects;",
], ids=["no_drop", "drop_without_if_exists", "drop_other_name", "drop_other_table",
        "drop_after_create"])
def test_idempotency_checker_rejects(sql):
    with pytest.raises(AssertionError):
        check_idempotent_policies(_parse(sql))


def test_003_is_wrapped_in_one_transaction():
    kinds = [s.kind for s in STMTS if isinstance(s, ast.TransactionStmt)]
    assert kinds == [enums.TransactionStmtKind.TRANS_STMT_BEGIN,
                     enums.TransactionStmtKind.TRANS_STMT_COMMIT]
    assert isinstance(STMTS[0], ast.TransactionStmt) and isinstance(STMTS[-1], ast.TransactionStmt)
