"""Edge-case and anti-spoofing tests for 004_checkin.sql (T2.1a, build-plan 2.9 / 2.10 / 2.11).

There is no live database, so these tests are static, but not just text matching:

* The guard conditions of check_in / start_work are pulled out of the PL/pgSQL bodies, parsed
  with pglast, and *evaluated* in Python with SQL three-valued logic. They are evaluated against
  boundary inputs on both sides of every 2.9 threshold, so a flipped comparison, a moved
  bound or a dropped NULL check changes the result.
* The selfie-path regex is rebuilt from the SQL expression for an assumed caller uid and run
  against hostile paths. Postgres ARE semantics are used: `~` is a search, `$` is end of string.
* Every checker runs on the real file (and must pass) and on hostile mutations of it (and must
  fail), so a checker can never pass vacuously.
"""
import datetime
import math
import re

import pglast
import pytest
from pglast import ast, enums
from pglast.stream import RawStream

from tests.sql.sqlutil import MIGRATIONS, functions, grants

SQL_TEXT = (MIGRATIONS / "004_checkin.sql").read_text(encoding="utf-8")

UID = "3f2a7c1e-9b4d-4e8a-a1c2-0d5e6f7a8b9c"     # the assumed caller (auth.uid())
OTHER = "8d1e2f3a-4b5c-4d6e-8f70-a1b2c3d4e5f6"   # another officer
U4 = "0b7e6a52-1c3d-4f8e-9a0b-c1d2e3f4a5b6"      # the server-generated object uuid
DAY = "2026-12-02"
TODAY = datetime.date(2026, 12, 2)                 # the assumed public.ist_today()
GOOD_PATH = f"checkin-selfies/{UID}/{DAY}/{U4}.jpg"
BUCKET = "checkin-selfies"

CHECKIN_KEYS = {"not_officer", "bad_input", "bad_path", "missing_object", "already_checked_in"}
START_KEYS = {"not_officer", "bad_input", "not_checked_in", "day_finished"}

AND = enums.BoolExprType.AND_EXPR
OR = enums.BoolExprType.OR_EXPR
NOT = enums.BoolExprType.NOT_EXPR
K_OP = enums.A_Expr_Kind.AEXPR_OP
K_BETWEEN = enums.A_Expr_Kind.AEXPR_BETWEEN
K_NOT_BETWEEN = enums.A_Expr_Kind.AEXPR_NOT_BETWEEN
K_IN = enums.A_Expr_Kind.AEXPR_IN
IS_NULL = enums.NullTestType.IS_NULL
NOTHING = enums.OnConflictAction.ONCONFLICT_NOTHING
FOR_UPDATE = enums.LockClauseStrength.LCS_FORUPDATE
BEGIN = enums.TransactionStmtKind.TRANS_STMT_BEGIN
COMMIT = enums.TransactionStmtKind.TRANS_STMT_COMMIT

TYPE_ALIASES = {"double precision": "float8", "float8": "float8", "boolean": "bool", "bool": "bool",
                "real": "float4", "float4": "float4", "timestamptz": "timestamptz",
                "text": "text", "uuid": "uuid", "public.joint_role": "public.joint_role"}
SIGS = {
    "haversine_m": ["float8", "float8", "float8", "float8"],
    "check_in": ["text", "text", "bool", "public.joint_role", "text",
                 "float8", "float8", "float4", "timestamptz", "text"],
    "start_work": ["float8", "float8", "float4", "timestamptz"],
}
RETURNS = {"haversine_m": "float8", "check_in": "uuid", "start_work": "timestamptz"}
PARAMS = {
    "check_in": ["p_beat", "p_distributor", "p_joint_working", "p_joint_role", "p_joint_name",
                 "p_lat", "p_lng", "p_accuracy", "p_taken_at", "p_selfie_path"],
    "start_work": ["p_lat", "p_lng", "p_accuracy", "p_fix_at"],
}
# Postgres builtins resolved from pg_catalog even with search_path = ''.
BUILTINS = {"btrim", "char_length", "abs", "now", "substr", "regexp_replace", "to_char", "split_part"}


# ---------------------------------------------------------------- generic helpers

def _parse(sql):
    return [s.stmt for s in pglast.parse_sql(sql)]


def _sub(text, old, new, count=-1):
    """Mutation helper: fail loudly if the anchor text is gone, so a mutation never no-ops."""
    assert old in text, old
    return text.replace(old, new, count)


def _sub_in(sql, fn, old, new):
    """Replace `old` once, only inside the CREATE FUNCTION statement of `fn`."""
    start = sql.index(f"create function public.{fn}(")
    end = sql.index("$$;", start)
    seg = sql[start:end]
    assert old in seg, (fn, old)
    return sql[:start] + seg.replace(old, new, 1) + sql[end:]


def _fn(node):
    return ".".join(s.sval for s in node.funcname)


def _sql(node):
    return RawStream()(node)


def _flat(s):
    return re.sub(r"\s+", " ", s).strip()


def _walk(node):
    if isinstance(node, ast.Node):
        yield node
        for a in node.__slots__:
            yield from _walk(getattr(node, a))
    elif isinstance(node, (list, tuple)):
        for v in node:
            yield from _walk(v)


def _conjuncts(expr):
    if isinstance(expr, ast.BoolExpr) and expr.boolop == AND:
        out = []
        for a in expr.args:
            out.extend(_conjuncts(a))
        return out
    return [expr]


def _funcs(sql):
    return {f.funcname[-1].sval: f for f in functions(_parse(sql))}


def _opt(fn, name):
    return next((o for o in fn.options or [] if o.defname == name), None)


def _body(sql, name):
    return _opt(_funcs(sql)[name], "as").arg[0].sval


def _typ(tn):
    names = [s.sval for s in tn.names]
    if names[0] == "pg_catalog":
        names = names[1:]
    return TYPE_ALIASES.get(".".join(names), ".".join(names))


def _expr(text):
    return pglast.parse_sql("select " + text)[0].stmt.targetList[0].val


_GUARD = re.compile(r"\bif\s+((?:(?!\b(?:if|then)\b).)+?)\s+then\s+raise exception using "
                    r"errcode = 'P0001', message = '(\w+)'", re.S | re.I)


def _guards(body):
    """[(condition text, error key, offset)] for every `if <cond> then raise ... message = 'k'`."""
    return [(m.group(1), m.group(2), m.start()) for m in _GUARD.finditer(body)]


def _resub_in(sql, fn, pattern, repl, flags=re.S):
    """Regex-replace once inside the CREATE FUNCTION statement of `fn` (anchor must exist)."""
    start = sql.index(f"create function public.{fn}(")
    end = sql.index("$$;", start)
    new, n = re.subn(pattern, repl, sql[start:end], count=1, flags=flags)
    assert n == 1, (fn, pattern)
    return sql[:start] + new + sql[end:]


def _mut_guard(sql, fn, key, pattern, repl):
    """Regex-replace once inside the condition of the first guard of `fn` raising `key`."""
    start = sql.index(f"create function public.{fn}(")
    end = sql.index("$$;", start)
    seg = sql[start:end]
    m = next((m for m in _GUARD.finditer(seg) if m.group(2) == key), None)
    assert m, (fn, key)
    cond, n = re.subn(pattern, repl, m.group(1), count=1, flags=re.S)
    assert n == 1, (fn, key, pattern)
    seg = seg[:m.start(1)] + cond + seg[m.end(1):]
    return sql[:start] + seg + sql[end:]


def _body_stmts(body):
    """Parsed SELECT/INSERT/UPDATE statements in a PL/pgSQL body (INTO <var> after RETURNING dropped)."""
    out = []
    for m in re.finditer(r"(?ims)^[ \t]*((?:select|insert|update)\b.*?);", body):
        q = re.sub(r"(?is)\breturning\s+(.*?)\s+into\s+[\w.]+\s*$", r"returning \1", m.group(1))
        out.append(pglast.parse_sql(q)[0].stmt)
    return out


def _insert_map(body, table):
    ins = [s for s in _body_stmts(body) if isinstance(s, ast.InsertStmt)
           and (s.relation.schemaname, s.relation.relname) == ("public", table)]
    assert len(ins) == 1, f"expected exactly one insert into public.{table}"
    s = ins[0]
    vals = s.selectStmt.valuesLists
    assert len(vals) == 1
    cols = [c.name for c in s.cols]
    return s, dict(zip(cols, (_sql(v) for v in vals[0])))


# ---------------------------------------------------------------- SQL expression evaluator

def _interval_s(text):
    m = re.fullmatch(r"\s*(\d+)\s*(second|seconds|minute|minutes)\s*", text)
    assert m, f"unsupported interval {text!r}"
    return int(m.group(1)) * (60 if m.group(2).startswith("minute") else 1)


def _pg_regex(pattern):
    """Postgres ARE -> Python: `$` (unescaped) means end of string, not 'before a final newline'."""
    return re.compile(re.sub(r"(?<!\\)\$", r"\\Z", pattern), re.ASCII)


def _substr(s, start, count=None):
    # Postgres substr is 1-based; a start below 1 eats into the count.
    begin = start - 1
    end = None if count is None else begin + count
    begin = max(begin, 0)
    if end is not None:
        end = max(end, 0)
    return s[begin:end]


def _regexp_replace(s, pat, rep, flags=""):
    assert "\\" not in rep, "back-references not modelled"
    return _pg_regex(pat).sub(rep, s, count=0 if "g" in flags else 1)


_FUNCS = {
    "abs": abs,
    "btrim": lambda s: s.strip(" "),
    "char_length": len,
    "substr": _substr,
    "regexp_replace": _regexp_replace,
    "split_part": lambda s, d, n: (s.split(d) + [""] * n)[n - 1] if n > 0 else None,
    "pg_catalog.power": math.pow, "power": math.pow,
    "pg_catalog.sin": math.sin, "sin": math.sin,
    "pg_catalog.cos": math.cos, "cos": math.cos,
    "pg_catalog.radians": math.radians, "radians": math.radians,
    "pg_catalog.asin": math.asin, "asin": math.asin,
    "pg_catalog.sqrt": math.sqrt, "sqrt": math.sqrt,
}


def ev(n, env):
    """Evaluate a pglast expression; None is SQL NULL. Timestamps are seconds relative to now()."""
    if isinstance(n, ast.A_Const):
        if n.isnull:
            return None
        v = n.val
        if isinstance(v, ast.Integer):
            return v.ival
        if isinstance(v, ast.Float):
            return float(v.fval)
        if isinstance(v, ast.String):
            return v.sval
        if isinstance(v, ast.Boolean):
            return v.boolval
    if isinstance(n, ast.ColumnRef):
        name = ".".join(f.sval for f in n.fields)
        assert name in env, f"unknown identifier {name}"
        return env[name]
    if isinstance(n, ast.TypeCast):
        a = ev(n.arg, env)
        t = n.typeName.names[-1].sval
        if a is None:
            return None
        if t == "interval":
            return _interval_s(a)
        if t == "text":
            return str(a)
        return a
    if isinstance(n, ast.BoolExpr):
        vals = [ev(a, env) for a in n.args]
        if n.boolop == NOT:
            return None if vals[0] is None else not vals[0]
        if n.boolop == OR:
            if any(v is True for v in vals):
                return True
            return None if any(v is None for v in vals) else False
        if any(v is False for v in vals):
            return False
        return None if any(v is None for v in vals) else True
    if isinstance(n, ast.NullTest):
        v = ev(n.arg, env)
        return (v is None) if n.nulltesttype == IS_NULL else (v is not None)
    if isinstance(n, ast.A_Expr) and n.kind in (K_BETWEEN, K_NOT_BETWEEN):
        x, lo, hi = ev(n.lexpr, env), ev(n.rexpr[0], env), ev(n.rexpr[1], env)
        if None in (x, lo, hi):
            return None
        inside = lo <= x <= hi
        return inside if n.kind == K_BETWEEN else not inside
    if isinstance(n, ast.A_Expr) and n.kind == K_OP:
        op = n.name[-1].sval
        r = ev(n.rexpr, env)
        if n.lexpr is None:
            assert op == "-", op
            return None if r is None else -r
        lv = ev(n.lexpr, env)
        if lv is None or r is None:
            return None
        ops = {"<": lambda a, b: a < b, ">": lambda a, b: a > b, "<=": lambda a, b: a <= b,
               ">=": lambda a, b: a >= b, "=": lambda a, b: a == b, "<>": lambda a, b: a != b,
               "+": lambda a, b: a + b, "-": lambda a, b: a - b, "*": lambda a, b: a * b,
               "/": lambda a, b: a / b, "||": lambda a, b: f"{a}{b}",
               "~": lambda a, b: _pg_regex(b).search(a) is not None,
               "!~": lambda a, b: _pg_regex(b).search(a) is None}
        assert op in ops, f"unsupported operator {op}"
        return ops[op](lv, r)
    if isinstance(n, ast.MinMaxExpr):
        vals = [v for v in (ev(a, env) for a in n.args) if v is not None]
        if not vals:
            return None
        return min(vals) if n.op == enums.MinMaxOp.IS_LEAST else max(vals)
    if isinstance(n, ast.FuncCall):
        name = _fn(n)
        if name.startswith("pg_catalog."):
            name = name[len("pg_catalog."):]  # builtins resolve the same either way
        if name == "now":
            return 0.0
        if name == "auth.uid":
            return env["__uid"]
        if name == "public.ist_today":
            return env["__today"]
        if name == "to_char":
            d, fmt = (ev(a, env) for a in n.args)
            assert fmt == "YYYY-MM-DD", fmt
            return None if d is None else d.strftime("%Y-%m-%d")
        if name == "public.is_active_officer":
            return env["__active"]
        assert name in _FUNCS, f"unsupported function {name}"
        args = [ev(a, env) for a in n.args or ()]
        if any(a is None for a in args):
            return None
        return _FUNCS[name](*args)
    raise AssertionError(f"unsupported node {type(n).__name__}")


def _declare_env(body, inputs):
    env = dict(inputs)
    env.setdefault("__uid", UID)
    env.setdefault("__active", True)
    env.setdefault("__today", TODAY)
    decl = re.search(r"(?is)\bdeclare\b(.*?)\bbegin\b", body)
    for m in re.finditer(r"(?m)^\s*(\w+)\s+[\w.%]+\s*(?::=\s*(.+?))?;", decl.group(1) if decl else ""):
        env[m.group(1)] = ev(_expr(m.group(2)), env) if m.group(2) else None
    return env


def decide(sql, fn, evaluate=("not_officer", "bad_input", "bad_path"), **inputs):
    """First error key the evaluable guards raise for `inputs`, else 'ok'.

    A guard nested in `if p_joint_working then ... else` only runs when p_joint_working is true.
    An IF whose condition is NULL does not fire (Postgres semantics).
    """
    body = _body(sql, fn)
    env = _declare_env(body, inputs)
    joint = re.search(r"(?is)\bif\s+p_joint_working\s+then\b(.*?)\belse\b", body)
    for cond, key, pos in _guards(body):
        if key not in evaluate:
            continue
        if joint and joint.start(1) <= pos < joint.end(1) and env.get("p_joint_working") is not True:
            continue
        if ev(_expr(cond), env) is True:
            return key
    return "ok"


# ---------------------------------------------------------------- input builders

def ci(**kw):
    base = dict(p_beat="Sector 9", p_distributor="Acme Traders", p_joint_working=False,
                p_joint_role=None, p_joint_name=None, p_lat=28.61, p_lng=77.21,
                p_accuracy=12.0, p_taken_at=-30.0, p_selfie_path=GOOD_PATH)
    base.update(kw)
    return base


def sw(**kw):
    base = dict(p_lat=28.61, p_lng=77.21, p_accuracy=12.0, p_fix_at=-5.0)
    base.update(kw)
    return base


def fix_cases(tparam, max_age):
    """(overrides, expected) on both sides of every 2.9 fix threshold."""
    inf = float("inf")
    return [
        ({}, "ok"),
        # latitude range, inclusive
        ({"p_lat": 90}, "ok"), ({"p_lat": -90}, "ok"),
        ({"p_lat": 90.000001}, "bad_input"), ({"p_lat": -90.000001}, "bad_input"),
        ({"p_lat": 91}, "bad_input"), ({"p_lat": inf}, "bad_input"), ({"p_lat": -inf}, "bad_input"),
        # longitude range, inclusive
        ({"p_lng": 180}, "ok"), ({"p_lng": -180}, "ok"),
        ({"p_lng": 180.000001}, "bad_input"), ({"p_lng": -180.000001}, "bad_input"),
        ({"p_lng": -181}, "bad_input"), ({"p_lng": inf}, "bad_input"),
        # null island: both near zero -> reject; either one at/over 0.01 -> legit
        ({"p_lat": 0, "p_lng": 0}, "bad_input"),
        ({"p_lat": 0.0099, "p_lng": -0.0099}, "bad_input"),
        ({"p_lat": -0.005, "p_lng": 0.009}, "bad_input"),
        ({"p_lat": 0.01, "p_lng": 0}, "ok"), ({"p_lat": 0, "p_lng": 0.01}, "ok"),
        ({"p_lat": -0.01, "p_lng": -0.0}, "ok"),
        ({"p_lat": 0, "p_lng": 77.21}, "ok"),      # on the equator
        ({"p_lat": 28.61, "p_lng": 0}, "ok"),      # on the prime meridian
        # accuracy (0, 100]
        ({"p_accuracy": 0}, "bad_input"), ({"p_accuracy": -1}, "bad_input"),
        ({"p_accuracy": 1e-6}, "ok"), ({"p_accuracy": 100}, "ok"),
        ({"p_accuracy": 100.001}, "bad_input"), ({"p_accuracy": 101}, "bad_input"),
        ({"p_accuracy": inf}, "bad_input"),
        # age (past) bound, inclusive
        ({tparam: -max_age}, "ok"), ({tparam: -(max_age - 1)}, "ok"),
        ({tparam: -(max_age + 0.5)}, "bad_input"), ({tparam: -(max_age + 1)}, "bad_input"),
        ({tparam: -inf}, "bad_input"),
        # future tolerance +60 s, inclusive
        ({tparam: 0}, "ok"), ({tparam: 60}, "ok"),
        ({tparam: 60.5}, "bad_input"), ({tparam: 61}, "bad_input"), ({tparam: inf}, "bad_input"),
        # NULLs must fail closed (a NULL IF condition would let them through)
        ({"p_lat": None}, "bad_input"), ({"p_lng": None}, "bad_input"),
        ({"p_accuracy": None}, "bad_input"), ({tparam: None}, "bad_input"),
    ]


CHECKIN_FIX = fix_cases("p_taken_at", 600)   # selfie taken_at <= 10 min old
START_FIX = fix_cases("p_fix_at", 120)       # fix age <= 120 s


# ---------------------------------------------------------------- checkers

def check_checkin_fix(sql):
    for over, want in CHECKIN_FIX:
        got = decide(sql, "check_in", **ci(**over))
        assert got == want, (over, got, want)


def check_start_fix(sql):
    for over, want in START_FIX:
        got = decide(sql, "start_work", **sw(**over))
        assert got == want, (over, got, want)


BEAT_CASES = [
    ({}, "ok"),
    ({"p_beat": None}, "bad_input"), ({"p_beat": ""}, "bad_input"), ({"p_beat": "     "}, "bad_input"),
    ({"p_beat": "a"}, "ok"), ({"p_beat": " a "}, "ok"),
    ({"p_beat": "x" * 79}, "ok"), ({"p_beat": "x" * 80}, "ok"), ({"p_beat": "x" * 81}, "bad_input"),
    ({"p_beat": "  " + "x" * 80 + "  "}, "ok"),          # trimmed before measuring
    ({"p_beat": "े" * 80}, "ok"),                  # characters, not bytes
    ({"p_distributor": None}, "bad_input"), ({"p_distributor": ""}, "bad_input"),
    ({"p_distributor": "   "}, "bad_input"), ({"p_distributor": "d"}, "ok"),
    ({"p_distributor": "d" * 80}, "ok"), ({"p_distributor": "d" * 81}, "bad_input"),
    ({"p_distributor": " " + "d" * 80 + " "}, "ok"),
    ({"p_joint_working": None}, "bad_input"),
    # joint on: role + trimmed name 1..60
    ({"p_joint_working": True, "p_joint_role": "TSM", "p_joint_name": "R"}, "ok"),
    ({"p_joint_working": True, "p_joint_role": "SSO", "p_joint_name": "n" * 60}, "ok"),
    ({"p_joint_working": True, "p_joint_role": "SSO", "p_joint_name": " " + "n" * 60 + " "}, "ok"),
    ({"p_joint_working": True, "p_joint_role": "SSO", "p_joint_name": "n" * 61}, "bad_input"),
    ({"p_joint_working": True, "p_joint_role": "TSM", "p_joint_name": ""}, "bad_input"),
    ({"p_joint_working": True, "p_joint_role": "TSM", "p_joint_name": "   "}, "bad_input"),
    ({"p_joint_working": True, "p_joint_role": "TSM", "p_joint_name": None}, "bad_input"),
    ({"p_joint_working": True, "p_joint_role": None, "p_joint_name": "R"}, "bad_input"),
    # joint off: whatever was sent is ignored (and later stored as NULL)
    ({"p_joint_working": False, "p_joint_role": "TSM", "p_joint_name": "n" * 500}, "ok"),
    ({"p_joint_working": False, "p_joint_role": None, "p_joint_name": "   "}, "ok"),
    # whitespace other than spaces is normalised away too (regexp_replace '^\s+|\s+$')
    ({"p_beat": "\t"}, "bad_input"), ({"p_beat": "\n"}, "bad_input"),
    ({"p_beat": "\t\n \r\f\v"}, "bad_input"), ({"p_beat": "\t a\tb \n"}, "ok"),
    ({"p_beat": "\t" + "x" * 80 + "\n"}, "ok"), ({"p_beat": "\n" + "x" * 81 + "\t"}, "bad_input"),
    ({"p_distributor": "\t"}, "bad_input"), ({"p_distributor": "\r\n"}, "bad_input"),
    ({"p_distributor": "\n" + "d" * 80 + "\r\n"}, "ok"),
    ({"p_joint_working": True, "p_joint_role": "TSM", "p_joint_name": "\t"}, "bad_input"),
    ({"p_joint_working": True, "p_joint_role": "TSM", "p_joint_name": "\n\t \n"}, "bad_input"),
    ({"p_joint_working": True, "p_joint_role": "TSM", "p_joint_name": "\t" + "n" * 60 + "\n"}, "ok"),
]


def check_beat_joint(sql):
    for over, want in BEAT_CASES:
        got = decide(sql, "check_in", **ci(**over))
        assert got == want, (over, got, want)


def check_not_officer_first(sql):
    for fn, inputs in (("check_in", ci()), ("start_work", sw())):
        body = _body(sql, fn)
        gs = _guards(body)
        assert gs and gs[0][1] == "not_officer", fn
        assert _flat(gs[0][0]) == "not public.is_active_officer()", fn
        # an inactive caller with otherwise perfect input is rejected
        assert decide(sql, fn, __active=False, **inputs) == "not_officer", fn
        # ... and so is a caller with garbage input: the officer check wins
        bad = dict(inputs, p_lat=None)
        assert decide(sql, fn, __active=False, **bad) == "not_officer", fn


HOSTILE_PATHS = [
    None, "",
    f"checkin-selfies/{OTHER}/{DAY}/{U4}.jpg",                      # another officer's folder
    f"checkin-selfies/{UID.upper()}/{DAY}/{U4}.jpg",                # uid case games
    f"checkin-selfies/{UID}0/{DAY}/{U4}.jpg",                       # uid prefix of a longer id
    f"checkin-selfies/{UID[:-1]}/{DAY}/{U4}.jpg",
    f"visit-photos/{UID}/{DAY}/{U4}.jpg",                           # other buckets
    f"visit-audio/{UID}/{DAY}/{U4}.jpg",
    f"{UID}/{DAY}/{U4}.jpg",                                        # no bucket
    f"/{GOOD_PATH}", f" {GOOD_PATH}", f"{GOOD_PATH} ",
    f"{GOOD_PATH}\n",                                               # $ is end-of-string in PG
    f"x/{GOOD_PATH}", f"{GOOD_PATH}/x.jpg", f"{GOOD_PATH}.jpg",
    f"checkin-selfies/{UID}/../{OTHER}/{DAY}/{U4}.jpg",             # traversal
    f"checkin-selfies/{OTHER}/../{UID}/{DAY}/{U4}.jpg",
    f"checkin-selfies/{UID}/{DAY}/../{U4}.jpg",
    f"checkin-selfies/{UID}/{DAY}/" + "../" * 12 + ".jpg",          # 36 chars of ../
    f"checkin-selfies/{UID}/..../{U4}.jpg",
    f"checkin-selfies/{UID}//{DAY}/{U4}.jpg", f"checkin-selfies//{UID}/{DAY}/{U4}.jpg",
    f"checkin-selfies/{UID}/{DAY}/sub/{U4}.jpg",
    f"checkin-selfies\\{UID}\\{DAY}\\{U4}.jpg",                     # windows separators
    f"checkin-selfies/{UID}/today/{U4}.jpg", f"checkin-selfies/{UID}/26-12-02/{U4}.jpg",
    f"checkin-selfies/{UID}/2026-12-2/{U4}.jpg", f"checkin-selfies/{UID}/2026/12/02/{U4}.jpg",
    f"checkin-selfies/{UID}/{DAY}/{U4[:-1]}.jpg", f"checkin-selfies/{UID}/{DAY}/{U4}0.jpg",
    f"checkin-selfies/{UID}/{DAY}/{U4.upper()}.jpg",
    f"checkin-selfies/{UID}/{DAY}/{U4[:8].upper()}{U4[8:]}.jpg",   # one group uppercase
    f"checkin-selfies/{UID}/{DAY}/{U4[:-12]}{U4[-12:].upper()}.jpg",
    f"checkin-selfies/{UID}/{DAY}/{U4}.jpeg", f"checkin-selfies/{UID}/{DAY}/{U4}.JPG",
    f"checkin-selfies/{UID}/{DAY}/{U4}.png", f"checkin-selfies/{UID}/{DAY}/{U4}xjpg",
    f"checkin-selfies/{UID}/{DAY}/{U4}.jpg.png", f"checkin-selfies/{UID}/{DAY}/{U4}.jpg%00.png",
    f"Checkin-selfies/{UID}/{DAY}/{U4}.jpg",
    # replay of an old upload: the date segment must be today (IST)
    f"checkin-selfies/{UID}/2026-12-01/{U4}.jpg",                   # yesterday
    f"checkin-selfies/{UID}/2026-12-03/{U4}.jpg",                   # tomorrow
    f"checkin-selfies/{UID}/2025-12-02/{U4}.jpg",                   # same day, last year
    f"checkin-selfies/{UID}/2027-01-31/{U4}.jpg",
    f"checkin-selfies/{UID}/2026-12-32/{U4}.jpg",
    # uuid slot must be canonical lowercase 8-4-4-4-12 hex
    f"checkin-selfies/{UID}/{DAY}/{'-' * 36}.jpg",                  # 36 dashes
    f"checkin-selfies/{UID}/{DAY}/{'a' * 36}.jpg",                  # 36 hex, no dashes
    f"checkin-selfies/{UID}/{DAY}/0b7e6a521-c3d-4f8e-9a0b-c1d2e3f4a5b6.jpg",  # dashes shifted
    f"checkin-selfies/{UID}/{DAY}/0b7e6a52-1c3d-4f8e-9a0bc-1d2e3f4a5b6.jpg",
    f"checkin-selfies/{UID}/{DAY}/{U4.replace('-', '')}----.jpg",
    f"checkin-selfies/{UID}/{DAY}/0b7e6a52-1c3d-4f8e-9a0b-c1d2e3f4a5g6.jpg",  # non-hex
]
GOOD_PATHS = [GOOD_PATH, f"checkin-selfies/{UID}/{DAY}/{'f' * 8}-{'0' * 4}-{'9' * 4}-{'a' * 4}-{'b' * 12}.jpg"]


def _path_regex(sql):
    """The selfie regex as evaluated for the assumed caller uid."""
    body = _body(sql, "check_in")
    cond = next(c for c, k, _ in _guards(body) if k == "bad_path")
    hits = [n for n in _walk(_expr(cond)) if isinstance(n, ast.A_Expr) and n.kind == K_OP
            and n.name[-1].sval in ("!~", "~")]
    assert len(hits) == 1, "exactly one regex match on the selfie path"
    n = hits[0]
    assert isinstance(n.lexpr, ast.ColumnRef) and n.lexpr.fields[-1].sval == "p_selfie_path"
    return ev(n.rexpr, _declare_env(body, ci()))


def check_selfie_regex(sql):
    rx = _path_regex(sql)
    assert rx.startswith("^checkin-selfies/" + UID + "/") and rx.endswith(r"\.jpg$"), rx
    body = _flat(_body(sql, "check_in"))
    assert re.search(r"to_char\(\s*public\.ist_today\(\)\s*,\s*'YYYY-MM-DD'\s*\)", body), \
        "date segment must be bound to to_char(public.ist_today(), 'YYYY-MM-DD')"
    for p in GOOD_PATHS:
        assert decide(sql, "check_in", **ci(p_selfie_path=p)) == "ok", p
    for p in HOSTILE_PATHS:
        assert decide(sql, "check_in", **ci(p_selfie_path=p)) == "bad_path", repr(p)
    # the uid in the regex follows the caller, it is not a constant
    assert decide(sql, "check_in", __uid=OTHER, **ci()) == "bad_path"
    other_ok = GOOD_PATH.replace(UID, OTHER)
    assert decide(sql, "check_in", __uid=OTHER, **ci(p_selfie_path=other_ok)) == "ok"
    # ... and the date follows ist_today(), it is not a constant either
    later = datetime.date(2027, 1, 31)
    assert decide(sql, "check_in", __today=later, **ci()) == "bad_path"
    later_ok = GOOD_PATH.replace(DAY, later.isoformat())
    assert decide(sql, "check_in", __today=later, **ci(p_selfie_path=later_ok)) == "ok"


def _storage_lookup(sql):
    body = _body(sql, "check_in")
    cond = next(c for c, k, _ in _guards(body) if k == "missing_object")
    e = _expr(cond)
    assert isinstance(e, ast.BoolExpr) and e.boolop == NOT, "must be `not exists (...)`"
    link = e.args[0]
    assert isinstance(link, ast.SubLink) and link.subLinkType == enums.SubLinkType.EXISTS_SUBLINK
    return link.subselect


def check_storage_lookup(sql):
    sub = _storage_lookup(sql)
    (rv,) = sub.fromClause
    assert (rv.schemaname, rv.relname) == ("storage", "objects")
    assert not any(isinstance(n, ast.BoolExpr) and n.boolop in (OR, NOT) for n in _walk(sub.whereClause))
    alias = rv.alias.aliasname if rv.alias else "objects"
    refs = {n.fields[-1].sval for n in _walk(sub.whereClause) if isinstance(n, ast.ColumnRef)
            and len(n.fields) > 1 and n.fields[0].sval == alias}
    assert refs == {"bucket_id", "name", "created_at"}, refs
    w = _flat(_sql(sub.whereClause))
    assert "created_at" in w and "'10 minutes'" in w, w
    base = _declare_env(_body(sql, "check_in"), ci())

    def match(bucket, name, created, path=GOOD_PATH):
        env = dict(base, p_selfie_path=path)
        for col, v in (("bucket_id", bucket), ("name", name), ("created_at", created)):
            env[f"{alias}.{col}"] = v
        return ev(sub.whereClause, env)

    for p in GOOD_PATHS:
        stripped = p[len(BUCKET) + 1:]
        assert stripped.startswith(UID + "/")
        assert match(BUCKET, stripped, -5, p) is True, p
        assert match(BUCKET, stripped, 0, p) is True, p
        assert match(BUCKET, stripped, -600, p) is True, "an object exactly 10 min old is fresh"
        assert match(BUCKET, stripped, -601, p) is not True, "an object over 10 min old is a replay"
        assert match(BUCKET, stripped, -86400, p) is not True, "yesterday's object is a replay"
        assert match(BUCKET, stripped, None, p) is not True, "NULL created_at must not match"
        assert match("visit-photos", stripped, -5, p) is not True
        assert match("visit-audio", stripped, -5, p) is not True
        assert match(BUCKET, p, -5, p) is not True, "name must be stripped of the bucket"
        assert match(BUCKET, stripped[1:], -5, p) is not True
        assert match(BUCKET, stripped + "x", -5, p) is not True
        assert match(BUCKET, stripped.replace(UID, OTHER), -5, p) is not True


def check_ordering_checkin(sql):
    body = _flat(_body(sql, "check_in"))
    order = ["message = 'not_officer'", "message = 'bad_input'", "message = 'bad_path'",
             "storage.objects", "message = 'missing_object'", "message = 'already_checked_in'",
             "insert into public.attendance", "insert into public.photos", "return v_att;"]
    pos = [body.find(t) for t in order]
    assert -1 not in pos and pos == sorted(pos), list(zip(order, pos))


def check_checkin_rows(sql):
    body = _body(sql, "check_in")
    _, att = _insert_map(body, "attendance")
    assert att == {"officer_id": "v_uid", "work_date": "public.ist_today()", "beat": "v_beat",
                   "distributor_name": "v_dist", "joint_working": "p_joint_working",
                   "joint_role": "v_jrole", "joint_name": "v_jname",
                   "checkin_lat": "p_lat", "checkin_lng": "p_lng"}, att
    _, ph = _insert_map(body, "photos")
    assert ph == {"officer_id": "v_uid", "kind": "'checkin_selfie'", "attendance_id": "v_att",
                  "path": "p_selfie_path", "lat": "p_lat", "lng": "p_lng",
                  "accuracy_m": "p_accuracy", "taken_at": "p_taken_at"}, ph
    f = _flat(body)
    # stored values are the normalised ones (leading/trailing whitespace of any kind removed)
    env = _declare_env(body, ci(p_beat=" \t A\tb \n", p_distributor="\r\n D \f",
                                p_joint_name="\v J  K\t"))
    assert (env["v_beat"], env["v_dist"], env["v_jname"]) == ("A\tb", "D", "J  K"), env
    for var, param in (("v_beat", "p_beat"), ("v_dist", "p_distributor"), ("v_jname", "p_joint_name")):
        assert re.search(rf"\b{var} text := (?:pg_catalog\.)?regexp_replace\({param}, '\^\\s\+\|\\s\+\$', '', 'g'\);", f), var
    assert "if p_joint_working then" in f
    assert re.search(r"v_jrole := p_joint_role; else v_jrole := null; v_jname := null; end if;", f)
    assert len(re.findall(r"\bv_jrole\s*:=", f)) == 2 and len(re.findall(r"\bv_jname\s*(?:text\s*)?:=", f)) == 2
    # the pre-check and the race fallback both map to already_checked_in
    assert re.search(r"exception when unique_violation then raise exception using errcode = 'P0001', "
                     r"message = 'already_checked_in';", f)
    cond = next(c for c, k, _ in _guards(body) if k == "already_checked_in")
    w = _flat(cond)
    assert "from public.attendance a where a.officer_id = v_uid and a.work_date = public.ist_today()" in w


def check_identity_derived(sql):
    funcs = _funcs(sql)
    for fn, names in PARAMS.items():
        got = [p.name for p in funcs[fn].parameters]
        assert got == names, (fn, got)
        assert not any(re.search(r"officer|uid|user|work_date|date|_id$", n) for n in got), got
        body = _flat(_body(sql, fn))
        assert len(re.findall(r"auth\.uid\(\)", body)) == 1, "auth.uid() read exactly once"
        assert re.search(r"\bv_uid uuid := auth\.uid\(\);", body)
        assert len(re.findall(r"\bv_uid\s*(?:uuid\s*)?:=", body)) == 1, "v_uid never reassigned"
        assert not re.search(r"current_date|current_timestamp|localtimestamp|::date|now\(\)\s*at time zone",
                             body, re.I), "work_date must come from public.ist_today()"


def check_start_work(sql):
    body = _body(sql, "start_work")
    stmts = _body_stmts(body)
    sel = [s for s in stmts if isinstance(s, ast.SelectStmt)]
    assert len(sel) == 1
    s = sel[0]
    (rv,) = s.fromClause
    assert (rv.schemaname, rv.relname) == ("public", "attendance")
    assert s.lockingClause and s.lockingClause[0].strength == FOR_UPDATE, "row must be locked FOR UPDATE"
    assert {_sql(c) for c in _conjuncts(s.whereClause)} == {"a.officer_id = v_uid",
                                                            "a.work_date = public.ist_today()"}
    ups = [x for x in stmts if isinstance(x, ast.UpdateStmt)]
    assert len(ups) == 1
    u = ups[0]
    assert (u.relation.schemaname, u.relation.relname) == ("public", "attendance")
    # Idempotency comes from the row lock + the already-started early return, so the update may
    # set now() directly; coalesce() is accepted as belt and braces.
    assert [(t.name, _sql(t.val)) for t in u.targetList] in (
        [("work_started_at", "now()")], [("work_started_at", "COALESCE(work_started_at, now())")])
    assert u.whereClause is not None and _sql(u.whereClause) == "id = v_att.id"
    ins, ping = _insert_map(body, "location_pings")
    assert ping == {"officer_id": "v_uid", "lat": "p_lat", "lng": "p_lng",
                    "accuracy_m": "p_accuracy", "recorded_at": "p_fix_at", "source": "'web'"}, ping
    assert ins.onConflictClause is not None and ins.onConflictClause.action == NOTHING
    f = _flat(body)
    order = [r"message = 'not_officer'", r"\bfor update;", r"message = 'not_checked_in'",
             r"message = 'day_finished'", r"if v_att\.work_started_at is not null then",
             r"message = 'bad_input'", r"\bupdate public\.attendance\b",
             r"\binsert into public\.location_pings\b"]
    pos = []
    for p in order:
        m = re.search(p, f)
        assert m, p
        pos.append(m.start())
    assert pos == sorted(pos), list(zip(order, pos))
    assert re.search(r"if not found then raise exception using errcode = 'P0001', "
                     r"message = 'not_checked_in';", f)
    assert re.search(r"if v_att\.work_ended_at is not null then raise exception using errcode = 'P0001', "
                     r"message = 'day_finished';", f)
    m = re.search(r"returning work_started_at into (v_\w+(?:\.\w+)?);", f)
    assert m, "update must capture the new timestamp"
    tail = f[pos[-1]:]
    assert re.search(rf"return {re.escape(m.group(1))}; end$", tail), "must return the captured timestamp"


_WRITE = re.compile(r"\b(?:insert\s+into|update|delete\s+from|perform|execute|call)\s+(?!;)", re.I)


def _writes(text):
    """Write-like statements in flattened PL/pgSQL text, ignoring `for update` row locks."""
    return [m.group(0) for m in _WRITE.finditer(re.sub(r"\bfor update\b", "", text, flags=re.I))]


def check_sw_no_write_before_fix(sql):
    """On the not-yet-started path nothing is written before the fix passes validation."""
    f = _flat(_body(sql, "start_work"))
    fix = f.find("message = 'bad_input'")
    assert fix != -1
    assert not _writes(f[:fix]), _writes(f[:fix])
    assert _writes(f[fix:]), "the start update / ping insert must come after the fix check"


def check_sw_early_return(sql):
    """Already started: return the stored timestamp, with no write and no ping."""
    f = _flat(_body(sql, "start_work"))
    m = re.search(r"if v_att\.work_started_at is not null then (.*?) end if;", f)
    assert m, "already-started early return missing"
    assert m.group(1).strip() == "return v_att.work_started_at;", m.group(1)
    assert not _writes(m.group(1))
    assert m.start() < f.find("message = 'bad_input'"), "early return must precede the fix check"
    assert m.start() > f.find("message = 'day_finished'") > f.find("for update"), \
        "early return must come after the lock and the day_finished check"


def check_error_keys(sql):
    for fn, want in (("check_in", CHECKIN_KEYS), ("start_work", START_KEYS)):
        body = _body(sql, fn)
        raises = re.findall(r"(?is)\braise\b(.*?);", body)
        assert raises
        keys = set()
        for r in raises:
            m = re.fullmatch(r"\s*exception using errcode = 'P0001', message = '([a-z_]+)'\s*", r)
            assert m, f"{fn}: non-standard raise {r!r}"
            keys.add(m.group(1))
        assert keys == want, (fn, keys ^ want)


def check_security(sql):
    funcs = _funcs(sql)
    assert set(funcs) == {"haversine_m", "check_in", "start_work"}
    for name, f in funcs.items():
        assert [_typ(p.argType) for p in f.parameters] == SIGS[name], name
        assert _typ(f.returnType) == RETURNS[name], name
        s = _opt(f, "set")
        assert s and s.arg.name == "search_path", name
        assert [a.val.sval for a in s.arg.args or []] in ([""], []), name
    for name in ("check_in", "start_work"):
        sec = _opt(funcs[name], "security")
        assert sec is not None and sec.arg.boolval is True, name
        assert _opt(funcs[name], "language").arg.sval == "plpgsql", name
    assert [s.sval for s in funcs["check_in"].parameters[3].argType.names] == ["public", "joint_role"]


def _objsig(owa):
    return [_typ(t) for t in owa.objargs]


def check_signatures_consistent(sql):
    """drop-if-exists, revoke and grant must name the exact created signature, or a stale overload
    (with its old grants) survives a re-run and the revoke silently targets nothing."""
    stmts = _parse(sql)
    drops = {}
    for s in stmts:
        if isinstance(s, ast.DropStmt) and s.removeType == enums.ObjectType.OBJECT_FUNCTION:
            assert s.missing_ok
            for o in s.objects:
                drops[o.objname[-1].sval] = _objsig(o)
    assert drops == SIGS, drops
    seen = {}
    for g in grants(stmts):
        assert g.objtype == enums.ObjectType.OBJECT_FUNCTION
        (o,) = g.objects
        name = o.objname[-1].sval
        assert [x.sval for x in o.objname] == ["public", name]
        assert _objsig(o) == SIGS[name], (name, _objsig(o))
        assert [p.priv_name for p in g.privileges] == ["execute"]
        roles = {"public" if r.roletype == enums.RoleSpecType.ROLESPEC_PUBLIC else r.rolename
                 for r in g.grantees}
        seen.setdefault(name, []).append((g.is_grant, roles))
    for name in SIGS:
        assert seen.get(name) == [(False, {"public", "anon"}), (True, {"authenticated"})], (name, seen.get(name))


def check_schema_qualified(sql):
    for fn in ("check_in", "start_work"):
        body = _body(sql, fn)
        nodes = []
        for st in _body_stmts(body):
            if isinstance(st, ast.SelectStmt) and st.intoClause is not None:
                # PL/pgSQL `select ... into v_att`: the INTO target is a variable, not a table
                assert "." not in st.intoClause.rel.relname
                st.intoClause = None
            nodes.extend(_walk(st))
        for cond, _, _ in _guards(body):
            nodes.extend(_walk(_expr(cond)))
        decl = re.search(r"(?is)\bdeclare\b(.*?)\bbegin\b", body).group(1)
        for m in re.finditer(r":=\s*(.+?);", decl):
            nodes.extend(_walk(_expr(m.group(1))))
        for n in nodes:
            if isinstance(n, ast.RangeVar):
                assert n.schemaname in ("public", "storage"), (fn, n.relname)
            if isinstance(n, ast.FuncCall):
                name = _fn(n)
                assert "." in name or name in BUILTINS, (fn, name)
        f = _flat(body)
        assert not re.search(r"(?<![\w.])(ist_today|is_active_officer|uid)\(", f), fn
        assert not re.search(r"%rowtype", f) or "public.attendance%rowtype" in f, fn


def check_no_dynamic_sql(sql):
    for fn in ("check_in", "start_work", "haversine_m"):
        body = _body(sql, fn)
        assert not re.search(r"\bexecute\b", body, re.I), fn
        assert not re.search(r"\b(format|quote_ident|quote_literal|quote_nullable)\s*\(", body, re.I), fn
    for st in pglast.split(sql):
        if "language plpgsql" in st.lower():
            try:
                tree = pglast.parse_plpgsql(st)
            except pglast.parser.ParseError:
                continue  # parse failure is reported by test_plpgsql_bodies_parse
            assert "PLpgSQL_stmt_dynexecute" not in repr(tree)
            assert "PLpgSQL_stmt_dynfors" not in repr(tree)


def check_haversine(sql):
    f = _funcs(sql)["haversine_m"]
    assert _opt(f, "language").arg.sval == "sql"
    assert _opt(f, "volatility").arg.sval == "immutable"
    assert _opt(f, "security") is None or _opt(f, "security").arg.boolval is False
    expr = _parse(_body(sql, "haversine_m"))[0].targetList[0].val

    def ref(a, b, c, d):
        p1, p2 = math.radians(a), math.radians(c)
        h = (math.sin(math.radians(c - a) / 2) ** 2
             + math.cos(p1) * math.cos(p2) * math.sin(math.radians(d - b) / 2) ** 2)
        return 2 * 6371000.0 * math.asin(min(1.0, math.sqrt(h)))

    cases = [((0, 0, 0, 1), 111194.93), ((28.6139, 77.2090, 19.0760, 72.8777), None),
             ((28.61, 77.21, 28.61, 77.21), 0.0), ((10, 20, 10.001, 20), None),
             ((90, 0, -90, 0), math.pi * 6371000.0), ((0, 0, 0, 180), math.pi * 6371000.0),
             ((0, 179.9995, 0, -179.9995), None), ((12.97, 77.59, 13.08, 80.27), None)]
    for (a, b, c, d), approx in cases:
        env = {"lat1": a, "lng1": b, "lat2": c, "lng2": d}
        got = ev(expr, env)
        want = ref(a, b, c, d)
        assert math.isclose(got, want, rel_tol=1e-9, abs_tol=1e-6), ((a, b, c, d), got, want)
        if approx is not None:
            assert math.isclose(got, approx, rel_tol=1e-4, abs_tol=1e-6)
        # symmetric
        assert math.isclose(ev(expr, {"lat1": c, "lng1": d, "lat2": a, "lng2": b}), got,
                            rel_tol=1e-9, abs_tol=1e-6)


def check_haversine_null_propagates(sql):
    """least() ignores NULLs in Postgres, so a non-STRICT body turns a NULL input into
    least(1.0, NULL) = 1.0 -> asin(1) -> half the earth (~20 015 km) instead of NULL."""
    f = _funcs(sql)["haversine_m"]
    if _opt(f, "strict") is not None and _opt(f, "strict").arg.boolval:
        return
    expr = _parse(_body(sql, "haversine_m"))[0].targetList[0].val
    for i in range(4):
        args = [28.61, 77.21, 28.62, 77.22]
        args[i] = None
        got = ev(expr, dict(zip(("lat1", "lng1", "lat2", "lng2"), args)))
        assert got is None, f"haversine_m with NULL arg {i + 1} returned {got} m"


def check_haversine_pg_catalog(sql):
    expr = _parse(_body(sql, "haversine_m"))[0].targetList[0].val
    calls = [_fn(n) for n in _walk(expr) if isinstance(n, ast.FuncCall)]
    assert calls
    bare = sorted({c for c in calls if not c.startswith("pg_catalog.")})
    assert not bare, f"math functions not pg_catalog-qualified: {bare}"


def check_table_prep(sql):
    stmts = _parse(sql)
    alters = [s for s in stmts if isinstance(s, ast.AlterTableStmt)]
    cmds = [(a.relation.schemaname, a.relation.relname, c) for a in alters for c in a.cmds]
    adds = {(t, c.def_.colname): c for (sch, t, c) in cmds
            if c.subtype == enums.AlterTableType.AT_AddColumn}
    for (sch, t, c) in cmds:
        assert sch == "public", t
    pd = adds[("photos", "ping_distance_m")]
    assert pd.missing_ok and _typ(pd.def_.typeName) == "float4"
    src = adds[("location_pings", "source")]
    assert src.missing_ok and _typ(src.def_.typeName) == "text"
    kinds = {c.contype: c for c in src.def_.constraints or []}
    assert enums.ConstrType.CONSTR_NOTNULL in kinds
    assert ev(kinds[enums.ConstrType.CONSTR_DEFAULT].raw_expr, {}) == "web"
    checks = [c.def_ for (sch, t, c) in cmds if t == "location_pings"
              and c.subtype == enums.AlterTableType.AT_AddConstraint]
    assert len(checks) == 1 and checks[0].contype == enums.ConstrType.CONSTR_CHECK
    e = checks[0].raw_expr
    assert isinstance(e, ast.A_Expr) and e.kind == K_IN and e.name[-1].sval == "="
    assert e.lexpr.fields[-1].sval == "source"
    assert {ev(v, {}) for v in e.rexpr} == {"web", "app"} and len(e.rexpr) == 2
    drops = [c for (sch, t, c) in cmds if c.subtype == enums.AlterTableType.AT_DropConstraint]
    assert [(d.name, d.missing_ok) for d in drops] == [(checks[0].conname, True)]
    idx = [s for s in stmts if isinstance(s, ast.IndexStmt)]
    assert len(idx) == 1
    i = idx[0]
    assert i.unique and i.if_not_exists and i.whereClause is None
    assert (i.relation.schemaname, i.relation.relname) == ("public", "location_pings")
    assert [p.name for p in i.indexParams] == ["officer_id", "source", "recorded_at"]
    assert all(p.expr is None and p.ordering == enums.SortByDir.SORTBY_DEFAULT for p in i.indexParams)


def check_rerunnable(sql):
    stmts = _parse(sql)
    tx = [(i, s.kind) for i, s in enumerate(stmts) if isinstance(s, ast.TransactionStmt)]
    assert tx == [(0, BEGIN), (len(stmts) - 1, COMMIT)], tx
    for i, s in enumerate(stmts):
        if isinstance(s, ast.CreateFunctionStmt):
            prev = stmts[i - 1]
            assert isinstance(prev, ast.DropStmt) and prev.missing_ok, s.funcname[-1].sval
            assert prev.objects[0].objname[-1].sval == s.funcname[-1].sval
        assert not isinstance(s, (ast.CreateStmt, ast.CreateEnumStmt, ast.CompositeTypeStmt)), \
            "bare create table/type is not re-runnable"
        if isinstance(s, ast.IndexStmt):
            assert s.if_not_exists


ALL_CHECKERS = [check_checkin_fix, check_start_fix, check_beat_joint, check_not_officer_first,
                check_selfie_regex, check_storage_lookup, check_ordering_checkin, check_checkin_rows,
                check_identity_derived, check_start_work, check_error_keys, check_security,
                check_signatures_consistent, check_schema_qualified, check_no_dynamic_sql,
                check_haversine, check_table_prep, check_rerunnable, check_sw_no_write_before_fix,
                check_sw_early_return, check_haversine_pg_catalog, check_haversine_null_propagates]


# ================================================================ tests on the real file

@pytest.mark.parametrize("checker", ALL_CHECKERS, ids=lambda c: c.__name__)
def test_real_file_passes(checker):
    checker(SQL_TEXT)


@pytest.mark.parametrize("fn", ["check_in", "start_work"])
def test_plpgsql_bodies_parse(fn):
    """Base AC for every SQL brief: parses with pglast, including the PL/pgSQL bodies."""
    st = next(s for s in pglast.split(SQL_TEXT) if f"create function public.{fn}(" in s)
    assert pglast.parse_plpgsql(st)


def test_haversine_uses_pg_catalog_math_everywhere():
    check_haversine_pg_catalog(SQL_TEXT)


def test_haversine_null_input_returns_null():
    check_haversine_null_propagates(SQL_TEXT)


def test_haversine_null_check_catches_non_strict():
    with pytest.raises(AssertionError):
        check_haversine_null_propagates(_sub_in(SQL_TEXT, "haversine_m", "immutable strict", "immutable"))


@pytest.mark.parametrize("over,want", CHECKIN_FIX, ids=lambda v: repr(v)[:60])
def test_check_in_fix_boundary(over, want):
    assert decide(SQL_TEXT, "check_in", **ci(**over)) == want


@pytest.mark.parametrize("over,want", START_FIX, ids=lambda v: repr(v)[:60])
def test_start_work_fix_boundary(over, want):
    assert decide(SQL_TEXT, "start_work", **sw(**over)) == want


def test_start_work_121_second_old_fix_rejected():
    assert decide(SQL_TEXT, "start_work", **sw(p_fix_at=-121)) == "bad_input"
    assert decide(SQL_TEXT, "start_work", **sw(p_fix_at=-120)) == "ok"


def test_check_in_selfie_601_seconds_old_rejected():
    assert decide(SQL_TEXT, "check_in", **ci(p_taken_at=-601)) == "bad_input"
    assert decide(SQL_TEXT, "check_in", **ci(p_taken_at=-600)) == "ok"


@pytest.mark.parametrize("over,want", BEAT_CASES, ids=lambda v: repr(v)[:60])
def test_check_in_text_and_joint_rules(over, want):
    assert decide(SQL_TEXT, "check_in", **ci(**over)) == want


@pytest.mark.parametrize("path", HOSTILE_PATHS, ids=lambda p: repr(p)[:70])
def test_hostile_selfie_path_rejected(path):
    assert decide(SQL_TEXT, "check_in", **ci(p_selfie_path=path)) == "bad_path"


@pytest.mark.parametrize("path", GOOD_PATHS)
def test_good_selfie_path_accepted(path):
    assert decide(SQL_TEXT, "check_in", **ci(p_selfie_path=path)) == "ok"


def test_selfie_path_checked_only_after_gps():
    """A bad fix and a bad path together report bad_input (fix guard first), never a leak of the path rule."""
    assert decide(SQL_TEXT, "check_in", **ci(p_lat=0, p_lng=0, p_selfie_path="x")) == "bad_input"


def test_start_work_no_write_before_fix_validation():
    """Not-yet-started path: no UPDATE/INSERT (or other write) before the fix is validated."""
    check_sw_no_write_before_fix(SQL_TEXT)


def test_start_work_already_started_early_return_has_no_write():
    """Already started: lock, not_checked_in/day_finished, then return the stored timestamp
    without validating the fix and without a ping, so a retry with a stale fix is idempotent."""
    check_sw_early_return(SQL_TEXT)


# ================================================================ mutation tests

def _m(fn, old, new):
    return lambda sql: _sub_in(sql, fn, old, new)


MUTATIONS = [
    # --- GPS / fix thresholds, both functions
    ("ci_lat_bound_widened", check_checkin_fix, _m("check_in", "p_lat not between -90 and 90", "p_lat not between -91 and 91")),
    ("ci_lat_null_dropped", check_checkin_fix, _m("check_in", "if p_lat is null or ", "if ")),
    ("ci_lng_range_dropped", check_checkin_fix, _m("check_in", " or p_lng not between -180 and 180", "")),
    ("ci_lng_upper_only", check_checkin_fix, _m("check_in", "p_lng not between -180 and 180", "p_lng > 180")),
    ("ci_null_island_and_to_or", check_checkin_fix, _m("check_in", "abs(p_lat) < 0.01 and abs(p_lng)", "abs(p_lat) < 0.01 or abs(p_lng)")),
    ("ci_null_island_lt_to_le", check_checkin_fix, _m("check_in", "abs(p_lat) < 0.01", "abs(p_lat) <= 0.01")),
    ("ci_null_island_dropped", check_checkin_fix, _m("check_in", "or (abs(p_lat) < 0.01 and abs(p_lng) < 0.01)", "")),
    ("ci_accuracy_zero_allowed", check_checkin_fix, _m("check_in", "p_accuracy <= 0", "p_accuracy < 0")),
    ("ci_accuracy_200", check_checkin_fix, _m("check_in", "p_accuracy > 100", "p_accuracy > 200")),
    ("ci_accuracy_ge_100", check_checkin_fix, _m("check_in", "p_accuracy > 100", "p_accuracy >= 100")),
    ("ci_taken_15_min", check_checkin_fix, _m("check_in", "interval '10 minutes'", "interval '15 minutes'")),
    ("ci_taken_9_min", check_checkin_fix, _m("check_in", "interval '10 minutes'", "interval '9 minutes'")),
    ("ci_taken_age_flipped", check_checkin_fix, _m("check_in", "p_taken_at < now() - ", "p_taken_at > now() - ")),
    ("ci_future_61", check_checkin_fix, _m("check_in", "now() + interval '60 seconds'", "now() + interval '61 seconds'")),
    ("ci_future_dropped", check_checkin_fix, _m("check_in", "\n     or p_taken_at > now() + interval '60 seconds'", "")),
    ("ci_taken_null_dropped", check_checkin_fix, _m("check_in", " or p_taken_at is null", "")),
    ("sw_fix_121", check_start_fix, _m("start_work", "interval '120 seconds'", "interval '121 seconds'")),
    ("sw_fix_10_min", check_start_fix, _m("start_work", "interval '120 seconds'", "interval '10 minutes'")),
    ("sw_fix_le_to_lt", check_start_fix, _m("start_work", "p_fix_at < now()", "p_fix_at <= now()")),
    ("sw_future_flipped", check_start_fix, _m("start_work", "p_fix_at > now() +", "p_fix_at < now() +")),
    ("sw_lat_bound_dropped", check_start_fix, _m("start_work", "p_lat not between -90 and 90", "p_lat > 90")),
    ("sw_lng_range_dropped", check_start_fix, _m("start_work", " or p_lng not between -180 and 180", "")),
    ("sw_null_island_and_to_or", check_start_fix, _m("start_work", "abs(p_lat) < 0.01 and", "abs(p_lat) < 0.01 or")),
    ("sw_null_island_dropped", check_start_fix, _m("start_work", "or (abs(p_lat) < 0.01 and abs(p_lng) < 0.01)", "")),
    ("sw_accuracy_zero_allowed", check_start_fix, _m("start_work", "p_accuracy <= 0 or ", "")),
    ("sw_accuracy_200", check_start_fix, _m("start_work", "p_accuracy > 100", "p_accuracy > 200")),
    ("sw_fix_null_dropped", check_start_fix, _m("start_work", " or p_fix_at is null", "")),
    ("sw_accuracy_null_dropped", check_start_fix, _m("start_work", " or p_accuracy is null", "")),
    # --- text / joint rules
    ("beat_min_zero", check_beat_joint, _m("check_in", "char_length(v_beat) not between 1 and 80", "char_length(v_beat) not between 0 and 80")),
    ("beat_untrimmed", check_beat_joint, lambda s: _resub_in(s, "check_in", r"(v_beat\s+text\s*:=\s*)[^;]+;", r"\1p_beat;")),
    ("beat_btrim_only", check_beat_joint, lambda s: _resub_in(s, "check_in", r"(v_beat\s+text\s*:=\s*)[^;]+;", r"\1pg_catalog.btrim(p_beat);")),
    ("dist_btrim_only", check_beat_joint, lambda s: _resub_in(s, "check_in", r"(v_dist\s+text\s*:=\s*)[^;]+;", r"\1pg_catalog.btrim(p_distributor);")),
    ("ws_leading_only", check_beat_joint, _m("check_in", r"regexp_replace(p_beat, '^\s+|\s+$'", r"regexp_replace(p_beat, '^\s+'")),
    ("ws_no_global_flag", check_beat_joint, _m("check_in", r"regexp_replace(p_beat, '^\s+|\s+$', '', 'g')", r"regexp_replace(p_beat, '^\s+|\s+$', '')")),
    ("dist_max_81", check_beat_joint, _m("check_in", "char_length(v_dist) not between 1 and 80", "char_length(v_dist) not between 1 and 81")),
    ("dist_null_dropped", check_beat_joint, _m("check_in", "or v_dist is null ", "")),
    ("joint_working_null_dropped", check_beat_joint, _m("check_in", "\n     or p_joint_working is null", "")),
    ("beat_or_to_and", check_beat_joint, _m("check_in", "not between 1 and 80\n     or v_dist", "not between 1 and 80\n     and v_dist")),
    ("joint_name_80", check_beat_joint, _m("check_in", "not between 1 and 60", "not between 1 and 80")),
    ("joint_role_optional", check_beat_joint, _m("check_in", "p_joint_role is null or ", "")),
    ("joint_name_untrimmed", check_beat_joint, lambda s: _resub_in(s, "check_in", r"(v_jname\s+text\s*:=\s*)[^;]+;", r"\1p_joint_name;")),
    ("joint_name_btrim_only", check_beat_joint, lambda s: _resub_in(s, "check_in", r"(v_jname\s+text\s*:=\s*)[^;]+;", r"\1pg_catalog.btrim(p_joint_name);")),
    # --- officer gate
    ("officer_gate_moved_after_input", check_not_officer_first, lambda s: _sub_in(_sub_in(
        s, "check_in", "  if not public.is_active_officer() then\n    raise exception using errcode = 'P0001', message = 'not_officer';\n  end if;\n", ""),
        "check_in", "  if p_selfie_path is null", "  if not public.is_active_officer() then\n    raise exception using errcode = 'P0001', message = 'not_officer';\n  end if;\n  if p_selfie_path is null")),
    ("officer_gate_weakened", check_not_officer_first, _m("start_work", "if not public.is_active_officer() then", "if public.is_admin() then")),
    # --- selfie path regex
    ("regex_unanchored_start", check_selfie_regex, _m("check_in", "'^checkin-selfies/'", "'checkin-selfies/'")),
    ("regex_unanchored_end", check_selfie_regex, _m("check_in", r"\.jpg$'", r"\.jpg'")),
    ("regex_any_uid", check_selfie_regex, _m("check_in", "v_uid::text", "'[0-9a-f-]{36}'")),
    ("regex_uuid_loose", check_selfie_regex, _m("check_in", "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", "[0-9a-f-]{36}")),
    ("regex_uuid_dot_allowed", check_selfie_regex, _m("check_in", "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", "[0-9a-f./-]{36}")),
    ("regex_uuid_upper_allowed", check_selfie_regex, _m("check_in", "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", "[0-9a-fA-F]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")),
    ("regex_any_date", check_selfie_regex, _m("check_in", "pg_catalog.to_char(public.ist_today(), 'YYYY-MM-DD')", r"'\d{4}-\d{2}-\d{2}'")),
    ("regex_date_wrong_format", check_selfie_regex, _m("check_in", "'YYYY-MM-DD')", "'YYYY-MM-DD') || '.*'")),
    ("regex_any_bucket", check_selfie_regex, _m("check_in", "'^checkin-selfies/'", "'^[a-z-]+/'")),
    ("regex_jpg_dot_unescaped", check_selfie_regex, _m("check_in", r"\.jpg$", ".jpg$")),
    ("regex_null_path_allowed", check_selfie_regex, _m("check_in", "if p_selfie_path is null\n     or ", "if ")),
    ("regex_match_negation_flipped", check_selfie_regex, _m("check_in", "p_selfie_path !~", "p_selfie_path ~")),
    # --- storage lookup
    ("storage_bucket_or", check_storage_lookup, _m("check_in", "where o.bucket_id = 'checkin-selfies'\n                   and", "where o.bucket_id = 'checkin-selfies'\n                   or")),
    ("storage_bucket_dropped", check_storage_lookup, _m("check_in", "o.bucket_id = 'checkin-selfies'\n                   and ", "")),
    ("storage_other_bucket", check_storage_lookup, _m("check_in", "o.bucket_id = 'checkin-selfies'", "o.bucket_id = 'visit-photos'")),
    ("storage_strip_off_by_one", check_storage_lookup, _m("check_in", "char_length('checkin-selfies/') + 1", "char_length('checkin-selfies/')")),
    ("storage_unstripped", check_storage_lookup, _m("check_in", "o.name = substr(p_selfie_path, char_length('checkin-selfies/') + 1)", "o.name = p_selfie_path")),
    ("storage_wrong_schema", check_storage_lookup, _m("check_in", "from storage.objects o", "from public.objects o")),
    ("storage_exists_flipped", check_storage_lookup, _m("check_in", "if not exists (select 1 from storage.objects", "if exists (select 1 from storage.objects")),
    ("storage_age_dropped", check_storage_lookup, lambda s: _resub_in(s, "check_in", r"\s+and o\.created_at >= now\(\) - interval '10 minutes'", "")),
    ("storage_age_60_min", check_storage_lookup, _m("check_in", "o.created_at >= now() - interval '10 minutes'", "o.created_at >= now() - interval '60 minutes'")),
    ("storage_age_flipped", check_storage_lookup, _m("check_in", "o.created_at >= now()", "o.created_at <= now()")),
    ("storage_age_strict_gt", check_storage_lookup, _m("check_in", "o.created_at >= now()", "o.created_at > now()")),
    # --- check_in ordering / rows
    ("lookup_before_path_check", check_ordering_checkin, lambda s: _sub_in(_resub_in(
        s, "check_in", r"  if p_selfie_path is null.*?message = 'bad_path';\n  end if;\n", ""),
        "check_in", "  if exists (select 1 from public.attendance a", "  if p_selfie_path is null then\n    raise exception using errcode = 'P0001', message = 'bad_path';\n  end if;\n  if exists (select 1 from public.attendance a")),
    ("joint_name_raw_stored", check_checkin_rows, _m("check_in", "p_joint_working, v_jrole, v_jname,", "p_joint_working, v_jrole, p_joint_name,")),
    ("joint_role_raw_stored", check_checkin_rows, _m("check_in", "p_joint_working, v_jrole, v_jname,", "p_joint_working, p_joint_role, v_jname,")),
    ("beat_raw_stored", check_checkin_rows, _m("check_in", "values (v_uid, public.ist_today(), v_beat,", "values (v_uid, public.ist_today(), p_beat,")),
    ("work_date_current_date", check_checkin_rows, _m("check_in", "values (v_uid, public.ist_today(),", "values (v_uid, current_date,")),
    ("photo_kind_changed", check_checkin_rows, _m("check_in", "'checkin_selfie'", "'shop'")),
    ("else_keeps_name", check_checkin_rows, _m("check_in", "    v_jname := null;\n", "")),
    ("unique_violation_unmapped", check_checkin_rows, _m("check_in", "exception when unique_violation then\n    raise exception using errcode = 'P0001', message = 'already_checked_in';", "exception when unique_violation then\n    raise exception using errcode = 'P0001', message = 'bad_input';")),
    ("precheck_any_day", check_checkin_rows, _m("check_in", "where a.officer_id = v_uid and a.work_date = public.ist_today())", "where a.officer_id = v_uid)")),
    # --- identity derived from the session
    ("ci_officer_param_added", check_identity_derived, _m("check_in", "p_taken_at timestamptz, p_selfie_path text)", "p_taken_at timestamptz, p_selfie_path text, p_officer_id uuid)")),
    ("sw_work_date_param_added", check_identity_derived, _m("start_work", "p_fix_at timestamptz)", "p_fix_at timestamptz, p_work_date date)")),
    ("sw_uid_reassigned", check_identity_derived, _m("start_work", "begin\n  if not public.is_active_officer()", "begin\n  v_uid := coalesce(v_uid, auth.uid());\n  if not public.is_active_officer()")),
    ("ci_date_from_now", check_identity_derived, _m("check_in", "a.work_date = public.ist_today()", "a.work_date = now()::date")),
    # --- start_work state machine
    ("sw_no_lock", check_start_work, _m("start_work", "\n   for update", "")),
    ("sw_share_lock", check_start_work, _m("start_work", "for update", "for share")),
    ("sw_started_client_time", check_start_work, _m("start_work", "set work_started_at = now()", "set work_started_at = p_fix_at")),
    ("sw_no_on_conflict", check_start_work, _m("start_work", "\n  on conflict do nothing", "")),
    ("sw_source_app", check_start_work, _m("start_work", "p_fix_at, 'web')", "p_fix_at, 'app')")),
    ("sw_recorded_now", check_start_work, _m("start_work", "p_accuracy, p_fix_at, 'web')", "p_accuracy, now(), 'web')")),
    ("sw_lock_other_officer", check_start_work, _m("start_work", "where a.officer_id = v_uid and a.work_date", "where a.work_date")),
    ("sw_update_unscoped", check_start_work, _m("start_work", "   where id = v_att.id\n", "")),
    ("sw_finished_check_dropped", check_start_work, _m("start_work", "  if v_att.work_ended_at is not null then\n    raise exception using errcode = 'P0001', message = 'day_finished';\n  end if;\n", "")),
    ("sw_early_return_writes", check_sw_early_return, _m("start_work", "    return v_att.work_started_at;\n  end if;", "    update public.attendance set beat = beat where id = v_att.id;\n    return v_att.work_started_at;\n  end if;")),
    ("sw_early_return_pings", check_sw_early_return, _m("start_work", "    return v_att.work_started_at;\n  end if;", "    insert into public.location_pings (officer_id, lat, lng, recorded_at) values (v_uid, p_lat, p_lng, p_fix_at) on conflict do nothing;\n    return v_att.work_started_at;\n  end if;")),
    ("sw_early_return_now", check_sw_early_return, _m("start_work", "    return v_att.work_started_at;\n  end if;", "    return now();\n  end if;")),
    ("sw_early_return_dropped", check_sw_early_return, _m("start_work", "  if v_att.work_started_at is not null then\n    return v_att.work_started_at;\n  end if;\n", "")),
    ("sw_early_return_before_finished", check_sw_early_return, lambda s: _sub_in(_sub_in(s, "start_work", "  if v_att.work_started_at is not null then\n    return v_att.work_started_at;\n  end if;\n", ""), "start_work", "  if v_att.work_ended_at is not null then", "  if v_att.work_started_at is not null then\n    return v_att.work_started_at;\n  end if;\n  if v_att.work_ended_at is not null then")),
    ("sw_update_before_fix", check_sw_no_write_before_fix, _m("start_work", "\n  if p_lat is null", "\n  update public.attendance set work_started_at = now() where id = v_att.id;\n  if p_lat is null")),
    ("sw_ping_before_fix", check_sw_no_write_before_fix, _m("start_work", "\n  if p_lat is null", "\n  insert into public.location_pings (officer_id, lat, lng, recorded_at) values (v_uid, p_lat, p_lng, p_fix_at);\n  if p_lat is null")),
    ("sw_fix_check_dropped", check_sw_no_write_before_fix, lambda s: _resub_in(s, "start_work", r"  if p_lat is null.*?message = 'bad_input';\n  end if;\n", "")),
    # --- error keys
    ("key_renamed", check_error_keys, _m("start_work", "'day_finished'", "'already_finished'")),
    ("errcode_changed", check_error_keys, _m("check_in", "errcode = 'P0001', message = 'bad_path'", "errcode = 'P0002', message = 'bad_path'")),
    ("key_leaks_data", check_error_keys, _m("check_in", "message = 'bad_path'", "message = 'bad_path:' || p_selfie_path")),
    # --- security
    ("ci_invoker", check_security, _m("check_in", "security definer ", "")),
    ("sw_search_path_public", check_security, _m("start_work", "set search_path = ''", "set search_path = public")),
    ("hav_no_search_path", check_security, _m("haversine_m", " set search_path = ''", "")),
    ("joint_role_unqualified", check_security, _m("check_in", "p_joint_role public.joint_role,", "p_joint_role joint_role,")),
    ("revoke_misses_anon", check_signatures_consistent, lambda s: _sub(s, "public.start_work(double precision, double precision, real, timestamptz) from public, anon;", "public.start_work(double precision, double precision, real, timestamptz) from public;")),
    ("grant_to_anon", check_signatures_consistent, lambda s: _sub(s, "real, timestamptz) to authenticated;", "real, timestamptz) to authenticated, anon;")),
    ("drop_wrong_signature", check_signatures_consistent, lambda s: _sub(s, "drop function if exists public.start_work(double precision, double precision, real, timestamptz);", "drop function if exists public.start_work(double precision, double precision, double precision, timestamptz);")),
    ("revoke_wrong_signature", check_signatures_consistent, lambda s: _sub(s, "revoke execute on function public.check_in(text, text, boolean,", "revoke execute on function public.check_in(text, text, text,")),
    ("ist_today_unqualified", check_schema_qualified, _m("start_work", "a.work_date = public.ist_today()", "a.work_date = ist_today()")),
    ("table_unqualified", check_schema_qualified, _m("check_in", "insert into public.photos", "insert into photos")),
    ("dynamic_sql", check_no_dynamic_sql, _m("start_work", "  update public.attendance", "  execute 'update public.attendance set work_started_at = now()';\n  update public.attendance")),
    ("format_sql", check_no_dynamic_sql, _m("check_in", "  return v_att;", "  perform format('%I', p_beat);\n  return v_att;")),
    # --- haversine
    ("hav_volatile", check_haversine, _m("haversine_m", "language sql immutable", "language sql volatile")),
    ("hav_lng_swapped", check_haversine, _m("haversine_m", "pg_catalog.radians(lng2 - lng1)", "pg_catalog.radians(lng2 - lat1)")),
    ("hav_radius", check_haversine, _m("haversine_m", "6371000.0", "6378137.0")),
    ("hav_no_clamp", check_haversine, _m("haversine_m", "least(1.0,", "least(0.5,")),
    ("hav_not_strict", check_haversine_null_propagates, _m("haversine_m", "immutable strict", "immutable")),
    ("hav_asin_unqualified", check_haversine_pg_catalog, _m("haversine_m", "pg_catalog.asin(", "asin(")),
    ("hav_sqrt_unqualified", check_haversine_pg_catalog, _m("haversine_m", "pg_catalog.sqrt(", "sqrt(")),
    ("hav_definer", check_haversine, _m("haversine_m", "language sql immutable", "language sql immutable security definer")),
    # --- table prep
    ("source_extra_value", check_table_prep, lambda s: _sub(s, "check (source in ('web', 'app'))", "check (source in ('web', 'app', 'sms'))")),
    ("source_default_app", check_table_prep, lambda s: _sub(s, "source text not null default 'web'", "source text not null default 'app'")),
    ("source_nullable", check_table_prep, lambda s: _sub(s, "source text not null default 'web'", "source text default 'web'")),
    ("index_not_unique", check_table_prep, lambda s: _sub(s, "create unique index if not exists", "create index if not exists")),
    ("index_partial", check_table_prep, lambda s: _sub(s, "(officer_id, source, recorded_at);", "(officer_id, source, recorded_at) where source = 'web';")),
    ("index_columns_reordered", check_table_prep, lambda s: _sub(s, "(officer_id, source, recorded_at);", "(officer_id, recorded_at, source);")),
    ("index_missing_source", check_table_prep, lambda s: _sub(s, "(officer_id, source, recorded_at);", "(officer_id, recorded_at);")),
    ("ping_distance_double", check_table_prep, lambda s: _sub(s, "ping_distance_m real", "ping_distance_m double precision")),
    # --- re-runnable
    ("no_begin", check_rerunnable, lambda s: _sub(s, "begin;\n", "", 1)),
    ("no_commit", check_rerunnable, lambda s: _sub(s, "\ncommit;", "")),
    ("index_not_idempotent", check_rerunnable, lambda s: _sub(s, "create unique index if not exists", "create unique index")),
    ("drop_function_missing", check_rerunnable, lambda s: _sub(s, "drop function if exists public.check_in(text, text, boolean, public.joint_role, text, double precision, double precision, real, timestamptz, text);\n", "")),
]


@pytest.mark.parametrize("checker,mutate", [(c, m) for _, c, m in MUTATIONS],
                         ids=[n for n, _, _ in MUTATIONS])
def test_mutation_is_caught(checker, mutate):
    mutated = mutate(SQL_TEXT)
    assert mutated != SQL_TEXT
    with pytest.raises(AssertionError):
        checker(mutated)


def test_haversine_pg_catalog_check_catches_unqualified_call():
    with pytest.raises(AssertionError):
        check_haversine_pg_catalog(_sub_in(SQL_TEXT, "haversine_m", "pg_catalog.cos(pg_catalog.radians(lat1))",
                                           "cos(pg_catalog.radians(lat1))"))
