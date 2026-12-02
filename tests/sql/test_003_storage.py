import re

import pglast
from pglast import ast, enums

from tests.sql.sqlutil import MIGRATIONS, parse_file, policies

SQL_TEXT = (MIGRATIONS / "003_storage.sql").read_text(encoding="utf-8")
STMTS = parse_file("003_storage.sql")
POLS = {p.policy_name: p for p in policies(STMTS)}
BUCKETS = {
    "checkin-selfies": {"image/jpeg"},
    "visit-photos": {"image/jpeg"},
    "visit-audio": {"audio/webm", "audio/mp4"},
}
FOLDER = "((storage.foldername(name)))[1] = CAST(auth.uid() AS text)"



def _deparse(node):
    from pglast.stream import RawStream
    return RawStream()(node)


def bucket_rows():
    ins = next(s for s in STMTS if isinstance(s, ast.InsertStmt) and s.relation.relname == "buckets")
    oc = ins.onConflictClause
    assert oc is not None and oc.action == enums.OnConflictAction.ONCONFLICT_UPDATE
    assert [i.name for i in oc.infer.indexElems] == ["id"]
    assert {t.name for t in oc.targetList} == {"public", "file_size_limit", "allowed_mime_types", "name"}
    rows = {}
    cols = [c.name for c in ins.cols]
    for row in ins.selectStmt.valuesLists:
        rows_vals = dict(zip(cols, row))
        rows[rows_vals["id"].val.sval] = rows_vals
    return rows


def test_parses_and_three_buckets():
    assert set(bucket_rows()) == set(BUCKETS)


def test_buckets_private_and_limits():
    for bid, r in bucket_rows().items():
        assert r["public"].val.boolval is False, bid
        assert r["file_size_limit"].val.ival == 5 * 1024 * 1024, bid


def test_mime_lists_exact():
    for bid, r in bucket_rows().items():
        mimes = [e.val.sval for e in r["allowed_mime_types"].elements]
        assert len(mimes) == len(set(mimes))
        assert set(mimes) == BUCKETS[bid], bid


def test_no_public_true_anywhere():
    assert not re.search(r"\btrue\b", SQL_TEXT, re.I)


def test_policy_set_exact():
    assert set(POLS) == {"fa_officer_insert", "fa_officer_select", "fa_admin_select"}
    assert all(p.table.relname == "objects" and p.table.schemaname == "storage" for p in POLS.values())


def test_no_update_delete_all_policies():
    for p in POLS.values():
        assert p.cmd_name in ("insert", "select")
    assert not re.search(r"for\s+(update|delete|all)\b", SQL_TEXT, re.I)
    drops = [s for s in STMTS if isinstance(s, ast.DropStmt)]
    assert all(d.missing_ok and d.removeType == enums.ObjectType.OBJECT_POLICY for d in drops)
    assert sorted(d.objects[0][-1].sval for d in drops) == sorted(POLS)


def test_policies_to_authenticated():
    for n, p in POLS.items():
        names = [r.rolename for r in p.roles]
        assert names == ["authenticated"], n


def test_officer_policies_folder_and_active():
    ins, sel = POLS["fa_officer_insert"], POLS["fa_officer_select"]
    assert ins.cmd_name == "insert" and ins.with_check is not None and ins.qual is None
    assert sel.cmd_name == "select" and sel.qual is not None
    for p, e in ((ins, ins.with_check), (sel, sel.qual)):
        text = _deparse(e)
        assert FOLDER in text, "missing folder check"
        assert "public.is_active_officer()" in text
        assert "bucket_id" in text


def test_admin_select_is_admin():
    p = POLS["fa_admin_select"]
    assert p.cmd_name == "select"
    text = _deparse(p.qual)
    assert "public.is_admin()" in text
    assert "foldername" not in text
