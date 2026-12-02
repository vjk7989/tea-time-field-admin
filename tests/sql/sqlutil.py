"""pglast helpers for migration tests."""
from pathlib import Path

import pglast
from pglast import ast

MIGRATIONS = Path(__file__).resolve().parents[2] / "supabase" / "migrations"


def parse_file(name):
    """Parse a migration file and return its statements (RawStmt unwrapped)."""
    sql = (MIGRATIONS / name).read_text(encoding="utf-8")
    return [s.stmt for s in pglast.parse_sql(sql)]


def policies(stmts):
    return [s for s in stmts if isinstance(s, ast.CreatePolicyStmt)]


def functions(stmts):
    return [s for s in stmts if isinstance(s, ast.CreateFunctionStmt)]


def grants(stmts):
    """GRANT and REVOKE statements (is_grant tells them apart)."""
    return [s for s in stmts if isinstance(s, ast.GrantStmt)]
