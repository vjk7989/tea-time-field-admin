from pathlib import Path

import pglast
from pglast import ast, enums

SQL = (Path(__file__).parent.parent / "supabase" / "migrations" / "001_schema.sql").read_text(
    encoding="utf-8"
)
STMTS = [s.stmt for s in pglast.parse_sql(SQL)]

TABLES = {"profiles", "shops", "attendance", "visits", "photos", "location_pings", "daily_reports"}
ENUMS = {"user_role", "visit_outcome", "joint_role", "report_via", "photo_kind"}


def _created_tables():
    return {s.relation.relname for s in STMTS if isinstance(s, ast.CreateStmt)}


def test_parses():
    assert STMTS


def test_tables_created():
    assert _created_tables() == TABLES


def test_enums_created():
    names = {s.typeName[-1].sval for s in STMTS if isinstance(s, ast.CreateEnumStmt)}
    assert names == ENUMS


def test_every_table_has_rls():
    rls = {
        s.relation.relname
        for s in STMTS
        if isinstance(s, ast.AlterTableStmt)
        and any(c.subtype == enums.AlterTableType.AT_EnableRowSecurity for c in s.cmds)
    }
    assert _created_tables() <= rls


def test_no_policies():
    assert not any(isinstance(s, ast.CreatePolicyStmt) for s in STMTS)
    assert "create policy" not in SQL.lower()


def test_trigger_role_from_app_metadata_only():
    fn = next(
        s for s in STMTS
        if isinstance(s, ast.CreateFunctionStmt) and s.funcname[-1].sval == "handle_new_user"
    )
    body = next(o.arg[0].sval for o in fn.options if o.defname == "as")
    assert "raw_app_meta_data->>'role'" in body
    assert "raw_user_meta_data->>'role'" not in body
