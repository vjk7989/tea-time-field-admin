"""Edge-case and anti-spoofing tests for 005_record_visit.sql (T2.3a; build-plan 2.8-2.11, ADR-024).

There is no live database. Instead of matching text, these tests *execute* the PL/pgSQL bodies:

* `pglast.parse_plpgsql` gives the statement tree of record_visit / shop_seen. A small interpreter
  runs that tree (IF, assignments, SELECT INTO, FOR over a query, nested BEGIN/EXCEPTION blocks with
  savepoint rollback, RAISE / bare RAISE, RETURN, RETURN QUERY) against an in-memory database with
  the 001 constraints that matter here (unique client_key / phone_hash / (visit_id, kind), NOT NULL,
  the visits CHECKs).
* SQL expressions are evaluated with SQL three-valued logic; regexes with Postgres ARE semantics
  (`~` is a search, `$` is end of string); timestamps are seconds relative to now(); jsonb keeps
  JSON null distinct from SQL NULL; text -> float8/real/timestamptz casts fail like Postgres does.
* public.haversine_m is evaluated from its real 004 body, STRICT flag included.
* A concurrent writer is modelled with an insert hook that commits a conflicting row just before
  record_visit inserts its visit, so the unique_violation race path really runs.
* Every behavioural checker also runs on hostile mutations of the migration and must fail there,
  so no checker can pass vacuously. Interpreter limits raise `Unsupported`, never AssertionError,
  so an unsupported construct can never be mistaken for a caught mutation.
"""
import copy
import datetime
import json
import math
import re
import struct
import uuid
from decimal import Decimal
from functools import lru_cache

import pglast
import pytest
from pglast import ast, enums
from pglast.stream import RawStream

from tests.sql.sqlutil import MIGRATIONS, functions, grants

SQL_TEXT = (MIGRATIONS / "005_record_visit.sql").read_text(encoding="utf-8")
HAV_SQL = (MIGRATIONS / "004_checkin.sql").read_text(encoding="utf-8")

UID = "3f2a7c1e-9b4d-4e8a-a1c2-0d5e6f7a8b9c"      # the caller (auth.uid())
OTHER = "8d1e2f3a-4b5c-4d6e-8f70-a1b2c3d4e5f6"    # another active officer
ADMIN = "5a5a5a5a-1111-4222-8333-944444444444"    # an admin (not an officer)
SLEEPER = "6b6b6b6b-1111-4222-8333-955555555555"  # an inactive officer
U = "0b7e6a52-1c3d-4f8e-9a0b-c1d2e3f4a5b6"        # a server-generated object uuid
DAY = "2026-12-02"
YESTERDAY = "2026-12-01"
TODAY = datetime.date(2026, 12, 2)                 # public.ist_today()
NOW = datetime.datetime(2026, 12, 2, 6, 30, tzinfo=datetime.timezone.utc)  # 12:00 IST
HASH = "ab" * 32
HASH2 = "cd" * 32
KINDS = ("shop_front", "shop_banner", "shop_selfie")
REASONS = ("Price", "Stock full", "Owner absent", "Other")
NAMES = {UID: "Asha Rao", OTHER: "Bilal Khan", ADMIN: "Admin User", SLEEPER: "Old Officer"}

RV_SIG = ["uuid", "text", "text", "text", "text", "text", "float8", "float8", "public.visit_outcome",
          "text", "numeric", "text", "text", "jsonb"]
RV_PARAMS = ["p_client_key", "p_shop_name", "p_shopkeeper_name", "p_area", "p_phone_enc",
             "p_phone_hash", "p_lat", "p_lng", "p_outcome", "p_order_notes", "p_order_value",
             "p_reason", "p_audio_path", "p_photos"]
SIGS = {"record_visit": RV_SIG, "shop_seen": ["text"]}
VIEW_COLS = ["id", "client_key", "officer_id", "officer_name", "work_date", "created_at", "shop_id",
             "shop_name", "shopkeeper_name", "area", "phone_enc", "outcome", "order_notes",
             "order_value", "not_converted_reason", "audio_path", "lat", "lng"]
BUILTINS = {"char_length", "abs", "now", "substr"}   # resolve from pg_catalog with search_path ''
OK_CAST_TYPES = {"float8", "float4", "timestamptz", "text", "interval", "uuid", "jsonb", "numeric"}

OR = enums.BoolExprType.OR_EXPR
AND = enums.BoolExprType.AND_EXPR
NOT = enums.BoolExprType.NOT_EXPR
K = enums.A_Expr_Kind
BEGIN = enums.TransactionStmtKind.TRANS_STMT_BEGIN
COMMIT = enums.TransactionStmtKind.TRANS_STMT_COMMIT


class Unsupported(Exception):
    """Interpreter limitation. Deliberately not an AssertionError (see module docstring)."""


class SqlError(Exception):
    def __init__(self, sqlstate, message, constraint=None, table=None):
        super().__init__(f"{sqlstate}: {message}")
        self.sqlstate = sqlstate
        self.message = message
        self.constraint = constraint
        self.table = table


class _Return(Exception):
    def __init__(self, value):
        super().__init__()
        self.value = value


SQLSTATES = {"unique_violation": "23505", "division_by_zero": "22012",
             "not_null_violation": "23502", "check_violation": "23514"}


# ---------------------------------------------------------------- generic helpers

def _parse(sql):
    return [s.stmt for s in pglast.parse_sql(sql)]


def _sql(node):
    return RawStream()(node)


def _flat(s):
    return re.sub(r"\s+", " ", s).strip()


def _fn(node):
    return ".".join(s.sval for s in node.funcname)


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
    return ".".join(names)


def _walk(node):
    if isinstance(node, ast.Node):
        yield node
        for a in node.__slots__:
            yield from _walk(getattr(node, a))
    elif isinstance(node, (list, tuple)):
        for v in node:
            yield from _walk(v)


def _sub(text, old, new):
    assert old in text, old
    return text.replace(old, new, 1)


def _seg(sql, fn):
    start = sql.index(f"create function public.{fn}(")
    return start, sql.index("$$;", start)


def _sub_in(sql, fn, old, new):
    """Replace `old` once, only inside CREATE FUNCTION public.<fn>; fail loudly if it is gone."""
    start, end = _seg(sql, fn)
    seg = sql[start:end]
    assert old in seg, (fn, old)
    return sql[:start] + seg.replace(old, new, 1) + sql[end:]


def _resub_in(sql, fn, pattern, repl):
    start, end = _seg(sql, fn)
    new, n = re.subn(pattern, repl, sql[start:end], count=1, flags=re.S)
    assert n == 1, (fn, pattern)
    return sql[:start] + new + sql[end:]


@lru_cache(maxsize=None)
def _pexpr(text):
    return pglast.parse_sql("select " + text)[0].stmt.targetList[0].val


@lru_cache(maxsize=None)
def _pstmt(text):
    return pglast.parse_sql(text)[0].stmt


def _q(e):
    return e["PLpgSQL_expr"]["query"]


@lru_cache(maxsize=None)
def _compile(sql, name):
    st = next(s for s in pglast.split(sql) if f"create function public.{name}(" in s)
    tree = pglast.parse_plpgsql(st)[0]["PLpgSQL_function"]
    cf = _funcs(sql)[name]
    ins = (enums.FunctionParameterMode.FUNC_PARAM_IN, enums.FunctionParameterMode.FUNC_PARAM_DEFAULT)
    params = [p.name for p in cf.parameters if p.mode in ins]
    return tree["datums"], tree["action"], params, bool(cf.returnType.setof)


def _tree_nodes(obj, key):
    """Every dict value stored under `key` anywhere in a parse_plpgsql JSON tree."""
    if isinstance(obj, dict):
        for k, v in obj.items():
            if k == key:
                yield v
            yield from _tree_nodes(v, key)
    elif isinstance(obj, list):
        for v in obj:
            yield from _tree_nodes(v, key)


def _tree_queries(sql, name):
    """(parse mode, query) for every PLpgSQL_expr in the function, declarations included."""
    datums, action, _, _ = _compile(sql, name)
    return [(e.get("parseMode"), e["query"]) for e in _tree_nodes([datums, action], "PLpgSQL_expr")]


def _parsed(mode, q):
    if mode == 3:
        return _pexpr(q.split(":=", 1)[1].strip())
    if mode == 0:
        return _pstmt(q)
    return _pexpr(q)


# ---------------------------------------------------------------- values: json, time, casts

class _JNull:
    __slots__ = ()

    def __repr__(self):
        return "JNULL"


JNULL = _JNull()   # jsonb 'null' (distinct from SQL NULL = None)


class RawJSON(str):
    """Pass literal JSON text as p_photos (e.g. a scalar, or a number Python cannot hold)."""


def _jfix(v):
    if v is None:
        return JNULL
    if isinstance(v, list):
        return [_jfix(x) for x in v]
    if isinstance(v, dict):
        return {k: _jfix(x) for k, x in v.items()}
    return v


def to_jsonb(obj):
    if obj is None:
        return None
    text = obj if isinstance(obj, RawJSON) else json.dumps(obj)
    return _jfix(json.loads(text, parse_float=Decimal))


def _jtype(v):
    if v is JNULL:
        return "null"
    if isinstance(v, bool):
        return "boolean"
    if isinstance(v, (int, float, Decimal)):
        return "number"
    if isinstance(v, str):
        return "string"
    if isinstance(v, list):
        return "array"
    if isinstance(v, dict):
        return "object"
    raise Unsupported(f"not a jsonb value: {v!r}")


def _jtext(v):
    if v is None or v is JNULL:
        return None
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, str):
        return v
    if isinstance(v, (int, float, Decimal)):
        return str(v)
    return json.dumps(v, default=str)


def _jarrow(v, key):
    if isinstance(v, dict) and isinstance(key, str):
        return v.get(key)
    if isinstance(v, list) and isinstance(key, int) and -len(v) <= key < len(v):
        return v[key]
    return None


def _jlen(v):
    if not isinstance(v, list):
        raise SqlError("22023", "cannot get array length of a non-array")
    return len(v)


def iso(sec):
    return (NOW + datetime.timedelta(seconds=sec)).isoformat()


def _to_ts(s):
    t = s.strip()
    special = {"now": 0.0, "infinity": math.inf, "-infinity": -math.inf}
    if t.lower() in special:
        return special[t.lower()]
    try:
        dt = datetime.datetime.fromisoformat(t)
    except ValueError:
        raise SqlError("22007", f"invalid input syntax for type timestamp with time zone: {s!r}")
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=datetime.timezone.utc)
    return (dt - NOW).total_seconds()


def _to_float(v, bits):
    if isinstance(v, bool):
        raise SqlError("42846", "cannot cast boolean")
    if isinstance(v, str):
        t = v.strip()
        try:
            f = float(t)
        except ValueError:
            raise SqlError("22P02", f"invalid input syntax for type double precision: {v!r}")
        if not math.isfinite(f) and t.lower().lstrip("+-") not in ("infinity", "inf", "nan"):
            raise SqlError("22003", f"{v!r} is out of range for type double precision")
    else:
        f = float(v)
    if bits == 4:
        if math.isfinite(f) and abs(f) > 3.4028234663852886e38:
            raise SqlError("22003", "out of range for type real")
        f = struct.unpack("f", struct.pack("f", f))[0]
    return f


def _interval_s(text):
    m = re.fullmatch(r"\s*(\d+)\s*(second|seconds|minute|minutes|hour|hours|day|days)\s*", text)
    if not m:
        raise Unsupported(f"interval {text!r}")
    mult = {"s": 1, "m": 60, "h": 3600, "d": 86400}[m.group(2)[0]]
    return int(m.group(1)) * mult


def _pg_regex(pattern, flags=0):
    """Postgres ARE -> Python: an unescaped `$` is end of string, not 'before a final newline'."""
    return re.compile(re.sub(r"(?<!\\)\$", r"\\Z", pattern), re.ASCII | flags)


def _substr(s, start, count=None):
    begin = start - 1
    end = None if count is None else begin + count
    begin = max(begin, 0)
    if end is not None:
        end = max(end, 0)
    return s[begin:end]


def _regexp_replace(s, pat, rep, flags=""):
    if "\\" in rep:
        raise Unsupported("back-references")
    return _pg_regex(pat).sub(rep, s, count=0 if "g" in flags else 1)


def _to_char(d, fmt):
    if fmt != "YYYY-MM-DD":
        raise Unsupported(fmt)
    return d.strftime("%Y-%m-%d")


def _extract(field, v):
    if field != "epoch":
        raise Unsupported(field)
    return v


STRICT_FUNCS = {
    "char_length": len, "abs": abs, "substr": _substr, "regexp_replace": _regexp_replace,
    "to_char": _to_char, "jsonb_typeof": _jtype, "jsonb_array_length": _jlen, "extract": _extract,
    "power": math.pow, "sin": math.sin, "cos": math.cos, "radians": math.radians,
    "asin": math.asin, "sqrt": math.sqrt, "lower": str.lower,
    "strpos": lambda s, sub: s.find(sub) + 1, "position": lambda s, sub: s.find(sub) + 1,
}


def _hav_def():
    f = _funcs(HAV_SQL)["haversine_m"]
    strict = _opt(f, "strict")
    expr = _parse(_opt(f, "as").arg[0].sval)[0].targetList[0].val
    return bool(strict and strict.arg.boolval), expr


HAV_STRICT, HAV_EXPR = _hav_def()


def hav(a, b, c, d):
    """Reference haversine (metres)."""
    p1, p2 = math.radians(a), math.radians(c)
    h = (math.sin(math.radians(c - a) / 2) ** 2
         + math.cos(p1) * math.cos(p2) * math.sin(math.radians(d - b) / 2) ** 2)
    return 2 * 6371000.0 * math.asin(min(1.0, math.sqrt(h)))


# ---------------------------------------------------------------- in-memory database

COLUMNS = {
    "public.shops": {"id", "name", "shopkeeper_name", "area", "lat", "lng", "phone_enc", "phone_hash",
                     "created_by", "created_at"},
    "public.visits": {"id", "attendance_id", "client_key", "shop_id", "officer_id", "audio_path",
                      "outcome", "order_notes", "order_value", "not_converted_reason", "lat", "lng",
                      "created_at"},
    "public.photos": {"id", "officer_id", "kind", "attendance_id", "visit_id", "path", "lat", "lng",
                      "accuracy_m", "taken_at", "distance_from_shop_m", "ping_distance_m"},
}
NOT_NULL = {
    "public.shops": {"id", "name", "shopkeeper_name", "phone_enc", "phone_hash", "created_at"},
    "public.visits": {"id", "attendance_id", "client_key", "shop_id", "officer_id", "outcome", "created_at"},
    "public.photos": {"id", "officer_id", "kind", "path", "lat", "lng", "accuracy_m", "taken_at"},
}
# (constraint name, columns) as Postgres names them in 001. Unique indexes created by the migration
# under test are added per run from its CREATE UNIQUE INDEX statements (see _sql_uniques).
UNIQUES = {
    "public.shops": [("shops_pkey", ("id",), None), ("shops_phone_hash_key", ("phone_hash",), None)],
    "public.visits": [("visits_pkey", ("id",), None), ("visits_client_key_key", ("client_key",), None)],
    "public.photos": [("photos_pkey", ("id",), None),
                      ("photos_attendance_id_kind_key", ("attendance_id", "kind"), None),
                      ("photos_visit_id_kind_key", ("visit_id", "kind"), None)],
}


@lru_cache(maxsize=None)
def _sql_uniques(sql):
    """Unique indexes the migration itself creates: {table: [(name, cols)]}."""
    out = {}
    for s in _parse(sql):
        if isinstance(s, ast.IndexStmt) and s.unique:
            if any(p.expr is not None for p in s.indexParams):
                raise Unsupported("expression unique index")
            key = f"{s.relation.schemaname}.{s.relation.relname}"
            out.setdefault(key, []).append((s.idxname, tuple(p.name for p in s.indexParams), s.whereClause))
    return out
PHOTO_KINDS = {"checkin_selfie", "shop_front", "shop_banner", "shop_selfie"}


def _new_id():
    return str(uuid.uuid4())


def _defaults(table):
    row = {c: None for c in COLUMNS[table]}
    row["id"] = _new_id()
    if "created_at" in row:
        row["created_at"] = 0.0
    return row


def _check(table, row):
    for c in NOT_NULL.get(table, ()):
        if row.get(c) is None:
            raise SqlError("23502", f"null value in column {c} of {table}")
    if table == "public.visits":
        if not (row["outcome"] == "not_converted"
                or (row["order_notes"] is not None and re.search(r"\S", row["order_notes"]))):
            raise SqlError("23514", "visits order notes check")
        if row["order_value"] is not None and not row["order_value"] >= 0:
            raise SqlError("23514", "visits order_value check")
        if row["outcome"] not in ("order", "not_converted"):
            raise SqlError("22P02", "invalid visit_outcome")
    if table == "public.photos":
        if (row["attendance_id"] is None) == (row["visit_id"] is None):
            raise SqlError("23514", "photos num_nonnulls check")
        if row["kind"] not in PHOTO_KINDS:
            raise SqlError("22P02", "invalid photo_kind")


class DB:
    def __init__(self):
        self.t = {k: [] for k in ("public.profiles", "public.attendance", "public.shops", "public.visits",
                                  "public.photos", "public.location_pings", "storage.objects")}
        self.log = []     # ("insert"|"update", table, before, after)
        self.hooks = {}   # table -> callable(db) run once, just before an insert into that table
        self.ext = []     # rows committed by a concurrent session: they survive our rollbacks
        self.today = TODAY

    def snap(self):
        return copy.deepcopy(self.t), len(self.log)

    def restore(self, snap):
        t, n = snap
        self.t = copy.deepcopy(t)
        del self.log[n:]
        for table, row in self.ext:
            if not any(r["id"] == row["id"] for r in self.t[table]):
                self.t[table].append(dict(row))

    def ext_insert(self, table, row):
        self.t[table].append(row)
        self.ext.append((table, dict(row)))
        return row


class Result:
    def __init__(self, value=None, error=None, sqlstate=None, log=()):
        self.value, self.error, self.sqlstate, self.log = value, error, sqlstate, list(log)

    @property
    def ok(self):
        return self.error is None

    @property
    def outcome(self):
        return "ok" if self.ok else self.error

    def __repr__(self):
        return f"Result(value={self.value!r}, error={self.error!r}, sqlstate={self.sqlstate!r})"


# ---------------------------------------------------------------- PL/pgSQL interpreter

class Interp:
    def __init__(self, sql, name, db, uid):
        self.datums, self.action, self.params, self.setof = _compile(sql, name)
        self.dnames = [next(iter(d.values())).get("refname") for d in self.datums]
        self.uniques = {t: UNIQUES.get(t, []) + _sql_uniques(sql).get(t, [])
                        for t in set(UNIQUES) | set(_sql_uniques(sql))}
        self.db, self.uid = db, uid
        self.err = None
        self.out = []

    # ---- expressions
    def ev(self, n, env):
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
            raise Unsupported(type(v).__name__)
        if isinstance(n, ast.ColumnRef):
            if any(isinstance(f, ast.A_Star) for f in n.fields):
                raise Unsupported("star outside select list")
            parts = [f.sval for f in n.fields]
            name = ".".join(parts)
            if name in env:
                return env[name]
            if len(parts) == 2 and parts[0] in env and (env[parts[0]] is None or isinstance(env[parts[0]], dict)):
                rec = env[parts[0]]
                return None if rec is None else rec.get(parts[1])
            raise Unsupported(f"unknown identifier {name}")
        if isinstance(n, ast.TypeCast):
            return self._cast(self.ev(n.arg, env), n.typeName)
        if isinstance(n, ast.BoolExpr):
            if n.boolop == NOT:
                v = self.ev(n.args[0], env)
                return None if v is None else not v
            saw_null = False
            for a in n.args:   # left to right, short-circuit (what the executor does)
                v = self.ev(a, env)
                if v is None:
                    saw_null = True
                elif n.boolop == OR and v is True:
                    return True
                elif n.boolop == AND and v is False:
                    return False
            return None if saw_null else (n.boolop == AND)
        if isinstance(n, ast.NullTest):
            v = self.ev(n.arg, env)
            return (v is None) if n.nulltesttype == enums.NullTestType.IS_NULL else (v is not None)
        if isinstance(n, ast.A_Expr):
            return self._aexpr(n, env)
        if isinstance(n, ast.CaseExpr):
            if n.arg is not None:
                raise Unsupported("simple CASE")
            for w in n.args:
                if self.ev(w.expr, env) is True:
                    return self.ev(w.result, env)
            return None if n.defresult is None else self.ev(n.defresult, env)
        if isinstance(n, ast.CoalesceExpr):
            for a in n.args:
                v = self.ev(a, env)
                if v is not None:
                    return v
            return None
        if isinstance(n, ast.MinMaxExpr):
            vals = [v for v in (self.ev(a, env) for a in n.args) if v is not None]
            if not vals:
                return None
            return min(vals) if n.op == enums.MinMaxOp.IS_LEAST else max(vals)
        if isinstance(n, ast.SubLink):
            if n.subLinkType != enums.SubLinkType.EXISTS_SUBLINK:
                raise Unsupported("sublink")
            return bool(self.select(n.subselect, env))
        if isinstance(n, ast.FuncCall):
            return self._call(n, env)
        raise Unsupported(type(n).__name__)

    def _cast(self, a, tn):
        t = _typ(tn)
        if a is None:
            return None
        if t == "interval":
            return _interval_s(a)
        if t == "text":
            return a if isinstance(a, str) else _jtext(a)
        if t in ("float8", "float4"):
            return _to_float(a, 8 if t == "float8" else 4)
        if t == "timestamptz":
            return _to_ts(a) if isinstance(a, str) else a
        if t == "public.photo_kind":
            if a not in PHOTO_KINDS:
                raise SqlError("22P02", f"invalid input value for enum photo_kind: {a!r}")
            return a
        if t == "numeric":
            return Decimal(str(a))
        raise Unsupported(f"cast to {t}")

    def _aexpr(self, n, env):
        op = n.name[-1].sval if n.name else None
        if n.kind in (K.AEXPR_BETWEEN, K.AEXPR_NOT_BETWEEN):
            x, lo, hi = self.ev(n.lexpr, env), self.ev(n.rexpr[0], env), self.ev(n.rexpr[1], env)
            if None in (x, lo, hi):
                return None
            inside = lo <= x <= hi
            return inside if n.kind == K.AEXPR_BETWEEN else not inside
        if n.kind == K.AEXPR_IN:
            x = self.ev(n.lexpr, env)
            items = [self.ev(i, env) for i in n.rexpr]
            if x is None:
                return None
            hit = any(i is not None and i == x for i in items)
            res = True if hit else (None if any(i is None for i in items) else False)
            return res if op == "=" else (None if res is None else not res)
        if n.kind == K.AEXPR_OP_ANY:
            if op != "=":
                raise Unsupported(op)
            x, arr = self.ev(n.lexpr, env), self.ev(n.rexpr, env)
            if arr is None:
                return None
            if not arr:
                return False
            if x is None:
                return None
            if any(i is not None and i == x for i in arr):
                return True
            return None if any(i is None for i in arr) else False
        if n.kind in (K.AEXPR_DISTINCT, K.AEXPR_NOT_DISTINCT):
            a, b = self.ev(n.lexpr, env), self.ev(n.rexpr, env)
            dist = (a is None) != (b is None) or (a is not None and a != b)
            return dist if n.kind == K.AEXPR_DISTINCT else not dist
        if n.kind == K.AEXPR_NULLIF:
            a, b = self.ev(n.lexpr, env), self.ev(n.rexpr, env)
            return None if (a is not None and b is not None and a == b) else a
        if n.kind == K.AEXPR_LIKE:
            a, pat = self.ev(n.lexpr, env), self.ev(n.rexpr, env)
            if a is None or pat is None:
                return None
            rx = "".join(".*" if c == "%" else "." if c == "_" else re.escape(c) for c in pat)
            hit = re.fullmatch(rx, a, re.S) is not None
            return hit if op == "~~" else not hit
        if n.kind != K.AEXPR_OP:
            raise Unsupported(f"A_Expr kind {n.kind}")
        r = self.ev(n.rexpr, env)
        if n.lexpr is None:
            if op != "-":
                raise Unsupported(op)
            return None if r is None else -r
        lv = self.ev(n.lexpr, env)
        if op == "||" and isinstance(lv, list):
            return lv + [r]
        if op in ("->", "->>"):
            if lv is None or r is None:
                return None
            v = _jarrow(lv, r)
            return v if op == "->" else _jtext(v)
        if lv is None or r is None:
            return None
        if op == "/" and isinstance(lv, int) and isinstance(r, int):
            if r == 0:
                raise SqlError("22012", "division by zero")
            return int(lv / r)
        ops = {"<": lambda a, b: a < b, ">": lambda a, b: a > b, "<=": lambda a, b: a <= b,
               ">=": lambda a, b: a >= b, "=": lambda a, b: a == b, "<>": lambda a, b: a != b,
               "+": lambda a, b: a + b, "-": lambda a, b: a - b, "*": lambda a, b: a * b,
               "/": lambda a, b: a / b, "||": lambda a, b: f"{a}{b}",
               "~": lambda a, b: _pg_regex(b).search(a) is not None,
               "!~": lambda a, b: _pg_regex(b).search(a) is None,
               "~*": lambda a, b: _pg_regex(b, re.I).search(a) is not None,
               "!~*": lambda a, b: _pg_regex(b, re.I).search(a) is None}
        if op not in ops:
            raise Unsupported(f"operator {op}")
        return ops[op](lv, r)

    def _call(self, n, env):
        name = _fn(n)
        if name.startswith("pg_catalog."):
            name = name[len("pg_catalog."):]
        if name == "now":
            return 0.0
        if name == "auth.uid":
            return self.uid
        if name == "public.ist_today":
            return self.db.today
        if name == "public.is_active_officer":
            return any(p["id"] == self.uid and p["role"] == "officer" and p["active"]
                       for p in self.db.t["public.profiles"])
        args = [self.ev(a, env) for a in n.args or ()]
        if name == "jsonb_build_object":
            return {args[i]: args[i + 1] for i in range(0, len(args), 2)}
        if name == "public.haversine_m":
            if HAV_STRICT and any(a is None for a in args):
                return None
            return self.ev(HAV_EXPR, dict(zip(("lat1", "lng1", "lat2", "lng2"), args)))
        if name not in STRICT_FUNCS:
            raise Unsupported(f"function {name}")
        if any(a is None for a in args):
            return None
        return STRICT_FUNCS[name](*args)

    # ---- queries
    def _from_item(self, item, env):
        if isinstance(item, ast.RangeVar):
            if not item.schemaname:
                raise Unsupported(f"unqualified relation {item.relname}")
            key = f"{item.schemaname}.{item.relname}"
            alias = item.alias.aliasname if item.alias else item.relname
            out = []
            for r in self.db.t[key]:
                b = dict(r)
                b.update({f"{alias}.{c}": v for c, v in r.items()})
                b["__star"] = r
                out.append(b)
            return out
        if isinstance(item, ast.JoinExpr):
            if item.jointype != enums.JoinType.JOIN_INNER:
                raise Unsupported("outer join")
            out = []
            for a in self._from_item(item.larg, env):
                for b in self._from_item(item.rarg, env):
                    m = {**a, **b}
                    m.pop("__star", None)
                    if item.quals is None or self.ev(item.quals, {**env, **m}) is True:
                        out.append(m)
            return out
        if isinstance(item, ast.RangeFunction):
            ((fc, _),) = item.functions
            if _fn(fc).split(".")[-1] != "jsonb_array_elements":
                raise Unsupported(_fn(fc))
            arr = self.ev(fc.args[0], env)
            if arr is None:
                return []
            if not isinstance(arr, list):
                raise SqlError("22023", "cannot extract elements from a non-array")
            alias = item.alias.aliasname
            col = item.alias.colnames[0].sval if item.alias.colnames else "value"
            return [{f"{alias}.{col}": e, col: e} for e in arr]
        raise Unsupported(type(item).__name__)

    def select(self, s, env):
        if not isinstance(s, ast.SelectStmt) or s.intoClause is not None:
            raise Unsupported("select shape")
        rows = [{}]
        for item in s.fromClause or ():
            items = self._from_item(item, env)
            rows = [{**a, **b} for a in rows for b in items]
        if s.whereClause is not None:
            rows = [r for r in rows if self.ev(s.whereClause, {**env, **r}) is True]
        for sb in reversed(s.sortClause or ()):
            desc = sb.sortby_dir == enums.SortByDir.SORTBY_DESC
            keyed = [(self.ev(sb.node, {**env, **r}), r) for r in rows]
            nn = sorted([k for k in keyed if k[0] is not None], key=lambda k: k[0], reverse=desc)
            nl = [k for k in keyed if k[0] is None]
            rows = [r for _, r in (nl + nn if desc else nn + nl)]
        if s.limitCount is not None:
            rows = rows[:self.ev(s.limitCount, env)]
        out = []
        for r in rows:
            vals = []
            for t in s.targetList:
                v = t.val
                if isinstance(v, ast.ColumnRef) and isinstance(v.fields[-1], ast.A_Star):
                    vals.append(dict(r["__star"]))
                else:
                    vals.append(self.ev(v, {**env, **r}))
            out.append(vals)
        return out

    def insert(self, s, env):
        if not s.relation.schemaname:
            raise Unsupported("unqualified insert target")
        table = f"{s.relation.schemaname}.{s.relation.relname}"
        hook = self.db.hooks.pop(table, None)
        if hook:
            hook(self.db)
        cols = [c.name for c in s.cols]
        unknown = set(cols) - COLUMNS[table]
        if unknown:
            raise SqlError("42703", f"column(s) {unknown} of {table} do not exist")
        (vals,) = s.selectStmt.valuesLists
        row = _defaults(table)
        row.update({c: self.ev(v, env) for c, v in zip(cols, vals)})
        _check(table, row)
        target = row
        for cname, key, pred in self.uniques.get(table, ()):
            if any(row.get(k) is None for k in key):
                continue
            if pred is not None and self.ev(pred, row) is not True:
                continue
            hit = next((r for r in self.db.t[table] if all(r.get(k) == row[k] for k in key)
                        and (pred is None or self.ev(pred, r) is True)), None)
            if hit is None:
                continue
            oc = s.onConflictClause
            if oc is not None and [e.name for e in oc.infer.indexElems] == list(key):
                if oc.action == enums.OnConflictAction.ONCONFLICT_NOTHING:
                    return []
                before = dict(hit)
                cenv = {**env, **{f"excluded.{c}": v for c, v in row.items()}, **hit,
                        **{f"{s.relation.relname}.{c}": v for c, v in hit.items()}}
                if oc.whereClause is not None and self.ev(oc.whereClause, cenv) is not True:
                    return []
                upd = {t.name: self.ev(t.val, cenv) for t in oc.targetList}
                hit.update(upd)
                _check(table, hit)
                self.db.log.append(("update", table, before, dict(hit)))
                target = hit
                break
            raise SqlError("23505", f'duplicate key value violates unique constraint "{cname}"',
                           constraint=cname, table=s.relation.relname)
        else:
            self.db.t[table].append(row)
            self.db.log.append(("insert", table, None, dict(row)))
        rc = s.returningClause
        if rc is None:
            return [[]]
        renv = {**env, **target}
        return [[self.ev(t.val, renv) for t in rc.exprs]]

    # ---- statements
    def run(self, stmts, env):
        for st in stmts:
            ((kind, body),) = st.items()
            getattr(self, "s_" + kind.replace("PLpgSQL_stmt_", ""))(body, env)

    def s_block(self, st, env):
        exc = st.get("exceptions")
        if not exc:
            return self.run(st["body"], env)
        snap = self.db.snap()
        try:
            self.run(st["body"], env)
        except SqlError as e:
            for h in exc["PLpgSQL_exception_block"]["exc_list"]:
                h = h["PLpgSQL_exception"]
                conds = [c["PLpgSQL_condition"]["condname"] for c in h["conditions"]]
                for c in conds:
                    if c != "others" and c not in SQLSTATES:
                        raise Unsupported(f"condition {c}")
                if any(c == "others" or SQLSTATES[c] == e.sqlstate for c in conds):
                    self.db.restore(snap)
                    prev, self.err = self.err, e
                    env["sqlstate"], env["sqlerrm"] = e.sqlstate, e.message
                    try:
                        self.run(h["action"], env)
                    finally:
                        self.err = prev
                    return
            raise

    def s_if(self, st, env):
        if self.ev(_pexpr(_q(st["cond"])), env) is True:
            return self.run(st.get("then_body", []), env)
        for ei in st.get("elsif_list", []):
            ei = ei["PLpgSQL_if_elsif"]
            if self.ev(_pexpr(_q(ei["cond"])), env) is True:
                return self.run(ei.get("stmts", []), env)
        self.run(st.get("else_body", []), env)

    def s_raise(self, st, env):
        opts = {o["PLpgSQL_raise_option"]["opt_type"]: self.ev(_pexpr(_q(o["PLpgSQL_raise_option"]["expr"])), env)
                for o in st.get("options", [])}
        if not opts and not st.get("condname") and not st.get("message"):
            if self.err is None:
                raise Unsupported("bare raise outside a handler")
            raise self.err
        if st.get("elog_level") != 21:
            raise Unsupported("raise below exception level")
        raise SqlError(opts.get(0, "P0001"), opts.get(1, st.get("message")))

    def s_assign(self, st, env):
        name, expr = _q(st["expr"]).split(":=", 1)
        env[name.strip()] = self.ev(_pexpr(expr.strip()), env)

    def _into(self, target, rows, env):
        fields = [f["name"] for f in target["PLpgSQL_row"]["fields"]]
        first = rows[0] if rows else [None] * len(fields)
        for f, v in zip(fields, first):
            env[f] = v

    def s_execsql(self, st, env):
        s = _pstmt(_q(st["sqlstmt"]))
        if isinstance(s, ast.SelectStmt):
            rows = self.select(s, env)
        elif isinstance(s, ast.InsertStmt):
            rows = self.insert(s, env)
        else:
            raise Unsupported(f"statement {type(s).__name__}")
        if st.get("into"):
            self._into(st["target"], rows, env)
        env["found"] = bool(rows)

    def s_fors(self, st, env):
        rows = self.select(_pstmt(_q(st["query"])), env)
        for r in rows:
            self._into(st["var"], [r], env)
            self.run(st["body"], env)
        env["found"] = bool(rows)

    def s_return(self, st, env):
        raise _Return(self.ev(_pexpr(_q(st["expr"])), env) if st.get("expr") else None)

    def s_getdiag(self, st, env):
        if not st.get("is_stacked") or self.err is None:
            raise Unsupported("GET DIAGNOSTICS outside a handler")
        e = self.err
        vals = {"CONSTRAINT_NAME": e.constraint or "", "MESSAGE_TEXT": e.message,
                "RETURNED_SQLSTATE": e.sqlstate, "TABLE_NAME": e.table or "",
                "SCHEMA_NAME": "public" if e.table else "", "COLUMN_NAME": "",
                "PG_EXCEPTION_DETAIL": "", "PG_EXCEPTION_HINT": "", "PG_EXCEPTION_CONTEXT": ""}
        for it in st["diag_items"]:
            it = it["PLpgSQL_diag_item"]
            if it["kind"] not in vals:
                raise Unsupported(f"diag item {it['kind']}")
            env[self.dnames[it["target"]]] = vals[it["kind"]]

    def s_return_query(self, st, env):
        self.out.extend(self.select(_pstmt(_q(st["query"])), env))

    def __getattr__(self, name):
        if name.startswith("s_"):
            raise Unsupported(f"PL/pgSQL statement {name[2:]}")
        raise AttributeError(name)

    def execute(self, inputs):
        if set(inputs) != set(self.params):
            raise Unsupported(f"inputs {sorted(set(inputs) ^ set(self.params))}")
        env = {"found": False}
        for d in self.datums:
            ((k, v),) = d.items()
            if k not in ("PLpgSQL_var", "PLpgSQL_rec"):
                continue
            name = v["refname"]
            if name in self.params:
                env[name] = inputs[name]
                continue
            if name == "found":
                continue
            typ = v.get("datatype", {}).get("PLpgSQL_type", {}).get("typname", "")
            dv = v.get("default_val")
            val = self.ev(_pexpr(_q(dv)), env) if dv else None
            if typ.startswith("_") and val == "{}":
                val = []
            env[name] = val
        try:
            self.run([self.action], env)
        except _Return as r:
            return self.out if self.setof else r.value
        if self.setof:
            return self.out
        raise SqlError("2F005", "control reached end of function without RETURN")


def call(db, fn, sql, uid, inputs):
    inputs = dict(inputs)
    if "p_photos" in inputs:
        inputs["p_photos"] = to_jsonb(inputs["p_photos"])
    snap = db.snap()
    start = len(db.log)
    try:
        value = Interp(sql, fn, db, uid).execute(inputs)
    except SqlError as e:
        db.restore(snap)   # the whole statement rolls back
        return Result(error=e.message, sqlstate=e.sqlstate)
    return Result(value=value, log=db.log[start:])


# ---------------------------------------------------------------- world builder

class World:
    def __init__(self):
        self.db = DB()
        for uid, name in NAMES.items():
            self.db.t["public.profiles"].append({
                "id": uid, "full_name": name, "role": "admin" if uid == ADMIN else "officer",
                "active": uid != SLEEPER})
        self.att = {UID: self.attend(UID), OTHER: self.attend(OTHER), SLEEPER: self.attend(SLEEPER)}

    def attend(self, uid, day=TODAY, started=-3600.0, ended=None):
        aid = _new_id()
        self.db.t["public.attendance"].append({
            "id": aid, "officer_id": uid, "work_date": day, "checked_in_at": -4000.0,
            "work_started_at": started, "work_ended_at": ended})
        return aid

    def att_row(self, uid):
        return next(a for a in self.db.t["public.attendance"] if a["id"] == self.att[uid])

    def obj(self, bucket, name, age=60.0, owner=UID):
        self.db.t["storage.objects"].append({"id": _new_id(), "bucket_id": bucket, "name": name,
                                             "created_at": None if age is None else -age, "owner": owner})

    def upload(self, bucket="visit-photos", uid=UID, day=None, ext="jpg", age=60.0):
        name = f"{uid}/{day or self.db.today.isoformat()}/{_new_id()}.{ext}"
        self.obj(bucket, name, age, uid)
        return f"{bucket}/{name}"

    def upload_any(self, path):
        """Create an object under every plausible reading of `path`, so only the regex can reject it."""
        for bucket in ("visit-photos", "visit-audio", "checkin-selfies"):
            for name in {path, path[12:], path[13:], path.split("/", 1)[-1]}:
                self.obj(bucket, name)

    def photo(self, kind, uid=UID, lat=28.6102, lng=77.2102, acc=8.0, taken=-120, age=60.0, **extra):
        d = {"kind": kind, "path": self.upload(uid=uid, age=age), "lat": lat, "lng": lng,
             "accuracy_m": acc, "taken_at": iso(taken)}
        d.update(extra)
        return d

    def photos(self, uid=UID, **kw):
        return [self.photo(k, uid=uid, **kw) for k in KINDS]

    def rv(self, uid=UID, **kw):
        base = dict(p_client_key=_new_id(), p_shop_name="Sharma Tea Stall", p_shopkeeper_name="R. Sharma",
                    p_area="Sector 9", p_phone_enc="v1.aaaa.bbbb", p_phone_hash=HASH, p_lat=28.61,
                    p_lng=77.21, p_outcome="order", p_order_notes="2 cases", p_order_value=Decimal("1500"),
                    p_reason=None, p_audio_path=None)
        base.update(kw)
        if "p_photos" not in kw:
            base["p_photos"] = self.photos(uid=uid)
        return base

    def call(self, fn="record_visit", sql=SQL_TEXT, uid=UID, **inputs):
        return call(self.db, fn, sql, uid, inputs)

    def visit(self, sql=SQL_TEXT, uid=UID, **kw):
        return self.call("record_visit", sql, uid, **self.rv(uid=uid, **kw))

    def seen(self, phone_hash, sql=SQL_TEXT, uid=UID):
        return self.call("shop_seen", sql, uid, p_phone_hash=phone_hash)

    def seed_shop(self, phone_hash=HASH2, lat=28.70, lng=77.30, **kw):
        row = {"id": _new_id(), "name": "Old Name", "shopkeeper_name": "Old Keeper", "area": "Old Area",
               "lat": lat, "lng": lng, "phone_enc": "v1.old.enc", "phone_hash": phone_hash,
               "created_by": OTHER, "created_at": -86400.0}
        row.update(kw)
        self.db.t["public.shops"].append(row)
        return row["id"]

    def visit_row(self, officer, shop_id, created_at, client_key=None):
        return {"id": _new_id(), "attendance_id": self.att.get(officer) or _new_id(),
                "client_key": client_key or _new_id(), "shop_id": shop_id, "officer_id": officer,
                "audio_path": None, "outcome": "not_converted", "order_notes": None, "order_value": None,
                "not_converted_reason": None, "lat": 28.7, "lng": 77.3, "created_at": created_at}

    def seed_visit(self, officer, shop_id, created_at, client_key=None):
        row = self.visit_row(officer, shop_id, created_at, client_key)
        self.db.t["public.visits"].append(row)
        return row["id"]

    def ping(self, officer, recorded_at, lat, lng):
        self.db.t["public.location_pings"].append({"id": len(self.db.t["public.location_pings"]) + 1,
                                                   "officer_id": officer, "lat": lat, "lng": lng,
                                                   "accuracy_m": 10.0, "recorded_at": recorded_at,
                                                   "source": "web"})

    def rows(self, table):
        return self.db.t[f"public.{table}"]

    def counts(self):
        return {t: len(self.rows(t)) for t in ("shops", "visits", "photos")}

    def one(self, table, **match):
        hits = [r for r in self.rows(table) if all(r.get(k) == v for k, v in match.items())]
        assert len(hits) == 1, (table, match, len(hits))
        return hits[0]


def _visit_outcome(sql=SQL_TEXT, uid=UID, world=None, **kw):
    w = world or World()
    return w.visit(sql=sql, uid=uid, **kw).outcome


# ================================================================ behavioural checkers

def check_happy_path(sql):
    w = World()
    before = w.counts()
    r = w.visit(sql=sql, p_shop_name="  Sharma Tea Stall \t", p_order_notes="\n 2 cases ")
    assert r.ok, r
    assert r.value["duplicate"] is False and r.value["seen_before"] is None, r.value
    assert w.counts() == {"shops": before["shops"] + 1, "visits": before["visits"] + 1,
                          "photos": before["photos"] + 3}
    v = w.one("visits", id=r.value["visit_id"])
    assert v["officer_id"] == UID and v["attendance_id"] == w.att[UID]
    assert v["order_notes"] == "2 cases" and v["order_value"] == Decimal("1500")
    assert v["not_converted_reason"] is None and (v["lat"], v["lng"]) == (28.61, 77.21)
    s = w.one("shops", id=v["shop_id"])
    assert (s["name"], s["shopkeeper_name"], s["area"]) == ("Sharma Tea Stall", "R. Sharma", "Sector 9")
    assert s["created_by"] == UID and s["phone_hash"] == HASH and s["phone_enc"] == "v1.aaaa.bbbb"
    ph = [p for p in w.rows("photos") if p["visit_id"] == v["id"]]
    assert sorted(p["kind"] for p in ph) == sorted(KINDS)
    assert all(p["officer_id"] == UID and p["attendance_id"] is None for p in ph)


def check_gates(sql):
    for uid in (SLEEPER, ADMIN, None, _new_id()):
        w = World()
        r = w.call("record_visit", sql, uid, **w.rv(uid=UID))
        assert r.error == "not_officer", (uid, r)
        # garbage input: the officer check still wins
        r = w.call("record_visit", sql, uid, **w.rv(p_photos=None, p_shop_name=None, p_client_key=None))
        assert r.error == "not_officer", (uid, r)
    w = World()
    w.db.t["public.attendance"] = [a for a in w.db.t["public.attendance"] if a["officer_id"] != UID]
    assert w.visit(sql=sql).error == "not_started", "no attendance today"
    w.attend(UID, day=TODAY - datetime.timedelta(days=1))
    assert w.visit(sql=sql).error == "not_started", "yesterday's open day must not count"
    w = World()
    w.att_row(UID)["work_started_at"] = None
    assert w.visit(sql=sql).error == "not_started", "checked in but work not started"
    w = World()
    w.att_row(UID)["work_ended_at"] = -60.0
    assert w.visit(sql=sql).error == "day_finished"
    w = World()
    w.db.t["public.attendance"] = [a for a in w.db.t["public.attendance"] if a["officer_id"] != UID]
    assert w.att[OTHER]
    assert w.visit(sql=sql).error == "not_started", "another officer's attendance must not count"
    # with an extra open day yesterday the visit binds to today's attendance row
    w = World()
    w.attend(UID, day=TODAY - datetime.timedelta(days=1))
    r = w.visit(sql=sql)
    assert r.ok and w.one("visits", id=r.value["visit_id"])["attendance_id"] == w.att[UID]


def check_replay(sql):
    w = World()
    a = w.visit(sql=sql)
    assert a.ok, a
    key = w.one("visits", id=a.value["visit_id"])["client_key"]
    counts = w.counts()
    snapshot = copy.deepcopy(w.db.t)
    # a retry with stale/missing photos and garbage fields: duplicate lookup precedes validation
    b = w.call("record_visit", sql, UID, **w.rv(p_client_key=key, p_shop_name=None, p_phone_hash="nope",
                                                 p_lat=None, p_outcome=None, p_photos=None))
    assert b.ok, b
    assert b.value["duplicate"] is True and b.value["visit_id"] == a.value["visit_id"], b.value
    assert b.log == [], f"replay wrote: {b.log}"
    assert w.counts() == counts and w.db.t == snapshot
    # a retry with a fully valid but different payload changes nothing either
    c = w.visit(sql=sql, p_client_key=key, p_phone_hash=HASH2, p_shop_name="Other Shop")
    assert c.ok and c.value["duplicate"] is True and c.value["visit_id"] == a.value["visit_id"]
    assert c.log == [] and w.counts() == counts
    assert not any(s["phone_hash"] == HASH2 for s in w.rows("shops"))


def check_replay_seen_before(sql):
    w = World()
    sid = w.seed_shop(HASH)
    w.seed_visit(OTHER, sid, -7200.0)
    w.seed_visit(OTHER, sid, -3600.0)
    a = w.visit(sql=sql, p_phone_hash=HASH)
    assert a.ok and a.value["seen_before"] == {"at": -3600.0, "by_name": "Bilal Khan"}, a
    key = w.one("visits", id=a.value["visit_id"])["client_key"]
    w.seed_visit(OTHER, sid, 500.0)   # a later visit must not show up as "seen before" on replay
    b = w.visit(sql=sql, p_client_key=key)
    assert b.ok and b.value == {"visit_id": a.value["visit_id"], "duplicate": True,
                                "seen_before": {"at": -3600.0, "by_name": "Bilal Khan"}}, b


def check_conflict(sql):
    w = World()
    theirs = w.visit(sql=sql, uid=OTHER)
    assert theirs.ok, theirs
    key = w.one("visits", id=theirs.value["visit_id"])["client_key"]
    counts = w.counts()
    for kw in ({}, {"p_photos": None, "p_shop_name": None}):
        r = w.visit(sql=sql, p_client_key=key, **kw)
        assert not r.ok and r.error == "client_key_conflict" and r.sqlstate == "P0001", r
        assert r.value is None and r.log == [] and w.counts() == counts
        assert theirs.value["visit_id"] not in str(r.error)
    # the owner's own replay is still a duplicate
    r = w.visit(sql=sql, uid=OTHER, p_client_key=key)
    assert r.ok and r.value["duplicate"] is True and r.value["visit_id"] == theirs.value["visit_id"]
    w2 = World()
    assert w2.visit(sql=sql, p_client_key=None).error == "bad_input"


def _race(sql, winner):
    w = World()
    sid = w.seed_shop(HASH2)
    key = _new_id()
    won = w.visit_row(winner, sid, -1.0, client_key=key)
    w.db.hooks["public.visits"] = lambda db: db.ext_insert("public.visits", dict(won))
    counts = w.counts()
    r = w.visit(sql=sql, p_client_key=key)
    return w, won, counts, r


def check_race(sql):
    w, won, counts, r = _race(sql, UID)
    assert r.ok, r
    assert r.value == {"visit_id": won["id"], "duplicate": True, "seen_before": None}, r.value
    assert r.log == [], "the losing insert (shop and visit) must be rolled back, no photos written"
    assert w.counts() == {**counts, "visits": counts["visits"] + 1}
    w, won, counts, r = _race(sql, OTHER)
    assert r.error == "client_key_conflict", r
    assert w.counts() == {**counts, "visits": counts["visits"] + 1}
    # a unique_violation that is not about this client_key is re-raised, not swallowed
    w = World()

    def boom(db):
        raise SqlError("23505", "some other unique constraint")
    w.db.hooks["public.visits"] = boom
    counts = w.counts()
    r = w.visit(sql=sql)
    assert not r.ok and r.sqlstate == "23505", r
    assert w.counts() == counts


def check_race_seen_before(sql):
    """The race duplicate reports seen_before exactly like the normal duplicate path."""
    w = World()
    sid = w.seed_shop(HASH2)
    w.seed_visit(OTHER, sid, -7200.0)
    w.seed_visit(OTHER, sid, -3600.0)
    key = _new_id()
    won = w.visit_row(UID, sid, -1.0, client_key=key)
    w.db.hooks["public.visits"] = lambda db: db.ext_insert("public.visits", dict(won))
    raced = w.visit(sql=sql, p_client_key=key, p_phone_hash=HASH2)
    assert raced.ok, raced
    want = {"visit_id": won["id"], "duplicate": True, "seen_before": {"at": -3600.0, "by_name": "Bilal Khan"}}
    assert raced.value == want, raced.value
    replay = w.visit(sql=sql, p_client_key=key)   # the normal (pre-check) duplicate path
    assert replay.ok and replay.value == raced.value, (replay.value, raced.value)


def _photos_written(w):
    return sorted(p["path"] for p in w.rows("photos"))


def check_photo_reuse(sql):
    """A storage object backs at most one photos row (unique photos.path = photos_path_uq)."""
    w = World()
    ps = w.photos()
    first = w.visit(sql=sql, p_photos=ps)
    assert first.ok, first
    counts, written = w.counts(), _photos_written(w)
    # all three reused, for another shop, under a new client_key
    r = w.visit(sql=sql, p_photos=copy.deepcopy(ps), p_phone_hash=HASH2)
    assert r.error == "bad_photos" and r.sqlstate == "P0001", r
    assert r.log == [] and w.counts() == counts and _photos_written(w) == written
    assert not any(x["phone_hash"] == HASH2 for x in w.rows("shops")), "no shop may be left behind"
    # one reused path, inserted last after two good rows: everything still rolls back
    fresh = w.photos()
    fresh[2] = {**fresh[2], "path": ps[2]["path"]}
    r = w.visit(sql=sql, p_photos=fresh)
    assert r.error == "bad_photos", r
    assert w.counts() == counts and _photos_written(w) == written
    # reuse under a different kind is still reuse
    swapped = [{**ps[1], "kind": "shop_front"}, w.photo("shop_banner"), w.photo("shop_selfie")]
    r = w.visit(sql=sql, p_photos=swapped)
    assert r.error == "bad_photos", r
    assert w.counts() == counts
    # the original visit is untouched and its client_key still replays as a duplicate
    key = w.one("visits", id=first.value["visit_id"])["client_key"]
    assert w.visit(sql=sql, p_client_key=key).value == {**first.value, "duplicate": True}
    # any other unique violation on photos is re-raised, not reported as bad_photos
    w = World()

    def other_violation(db):
        raise SqlError("23505", 'duplicate key value violates unique constraint "photos_visit_id_kind_key"',
                       constraint="photos_visit_id_kind_key", table="photos")
    w.db.hooks["public.photos"] = other_violation
    counts = w.counts()
    r = w.visit(sql=sql)
    assert not r.ok and r.sqlstate == "23505" and r.error != "bad_photos", r
    assert w.counts() == counts


def check_photo_reuse_cross_kind(sql):
    """A path already recorded as a check-in selfie cannot become a shop photo."""
    w = World()
    path = w.upload()
    w.db.t["public.photos"].append({
        "id": _new_id(), "officer_id": UID, "kind": "checkin_selfie", "attendance_id": w.att[UID],
        "visit_id": None, "path": path, "lat": 28.61, "lng": 77.21, "accuracy_m": 9.0, "taken_at": -3000.0,
        "distance_from_shop_m": None, "ping_distance_m": None})
    counts = w.counts()
    ps = w.photos()
    ps[0]["path"] = path
    r = w.visit(sql=sql, p_photos=ps)
    assert r.error == "bad_photos" and r.sqlstate == "P0001", r
    assert r.log == [] and w.counts() == counts


LEGACY_COORDS = [(28.70, None), (None, 77.30), (None, None)]


def _legacy_distances(sql, lat, lng):
    w = World()
    w.seed_shop(HASH2, lat=lat, lng=lng)
    ps = w.photos()
    r = w.visit(sql=sql, p_phone_hash=HASH2, p_photos=ps, p_lat=28.61, p_lng=77.21)
    assert r.ok, r
    return [(w.one("photos", path=p["path"])["distance_from_shop_m"], hav(p["lat"], p["lng"], 28.61, 77.21))
            for p in ps]


def check_legacy_shop_coords(sql):
    """Shop coordinates are used only when both are set; otherwise the visit's lat/lng."""
    for lat, lng in LEGACY_COORDS:
        for got, want in _legacy_distances(sql, lat, lng):
            assert got is not None and math.isclose(got, want, rel_tol=1e-9), ((lat, lng), got, want)


def check_no_dead_vars(sql):
    """Every declared variable is read somewhere (v_before was assigned and never used)."""
    for name in ("record_visit", "shop_seen"):
        body = _body(sql, name)
        decl = re.search(r"(?is)\bdeclare\b(.*?)\bbegin\b", body)
        if not decl:
            continue
        rest = body[decl.end():]
        for m in re.finditer(r"(?m)^\s*(v_\w+)\s", decl.group(1)):
            v = m.group(1)
            reads = re.findall(rf"\b{v}\b(?!\s*:=)", rest)
            dflt = re.findall(rf":=[^;]*\b{v}\b", decl.group(1))
            assert reads or dflt, f"{name}: {v} is never read"


def check_path_index(sql):
    idx = [s for s in _parse(sql) if isinstance(s, ast.IndexStmt)]
    assert len(idx) == 1, "expected exactly one index: photos_path_uq"
    i = idx[0]
    assert i.idxname == "photos_path_uq" and i.unique and i.if_not_exists
    assert (i.relation.schemaname, i.relation.relname) == ("public", "photos")
    assert [p.name for p in i.indexParams] == ["path"] and all(p.expr is None for p in i.indexParams)
    assert i.whereClause is None, "a partial index would let some rows reuse a path"
    assert not i.concurrent, "CREATE INDEX CONCURRENTLY cannot run inside the migration transaction"


def check_upsert_no_overwrite(sql):
    w = World()
    sid = w.seed_shop(HASH2, lat=28.70, lng=77.30)
    before = copy.deepcopy(w.one("shops", id=sid))
    counts = w.counts()
    r = w.visit(sql=sql, p_phone_hash=HASH2, p_shop_name="New Name", p_shopkeeper_name="New Keeper",
                p_area="New Area", p_phone_enc="v1.new.enc", p_lat=28.61, p_lng=77.21)
    assert r.ok, r
    assert w.one("shops", id=sid) == before, "an existing shop must never be overwritten"
    assert w.counts()["shops"] == counts["shops"]
    assert w.one("visits", id=r.value["visit_id"])["shop_id"] == sid
    shop_writes = [e for e in r.log if e[1] == "public.shops"]
    assert all(op == "update" and b == a for op, _, b, a in shop_writes), shop_writes
    # new shop: created from the (trimmed) input, created_by = caller, at the visit's lat/lng
    r = w.visit(sql=sql, p_phone_hash="ef" * 32, p_shop_name=" New Shop ", p_shopkeeper_name="\tK ",
                p_area="   ", p_lat=28.62, p_lng=77.22)
    assert r.ok, r
    s = w.one("shops", phone_hash="ef" * 32)
    assert (s["name"], s["shopkeeper_name"], s["area"], s["created_by"], s["lat"], s["lng"]) == \
        ("New Shop", "K", None, UID, 28.62, 77.22), s


def check_seen_before(sql):
    w = World()
    r = w.visit(sql=sql)
    assert r.ok and r.value["seen_before"] is None, "a brand-new shop has no seen_before"
    w = World()
    sid = w.seed_shop(HASH)
    other = w.seed_shop(HASH2)
    w.seed_visit(UID, sid, -7200.0)
    w.seed_visit(OTHER, sid, -3600.0)
    w.seed_visit(UID, other, -10.0)   # another shop's later visit is irrelevant
    r = w.visit(sql=sql, p_phone_hash=HASH)
    assert r.ok and r.value["seen_before"] == {"at": -3600.0, "by_name": "Bilal Khan"}, r
    r = w.visit(sql=sql, p_phone_hash=HASH)
    assert r.ok and r.value["seen_before"] == {"at": 0.0, "by_name": "Asha Rao"}, r


def check_shop_distance(sql):
    w = World()
    far = (28.61 + 0.5, 77.21)   # ~55 km away: stored, never rejected
    photos = [w.photo("shop_front"), w.photo("shop_banner", lat=28.6145, lng=77.2155),
              w.photo("shop_selfie", lat=far[0], lng=far[1])]
    r = w.visit(sql=sql, p_photos=photos)
    assert r.ok, r
    for p in photos:
        row = w.one("photos", path=p["path"])
        want = hav(p["lat"], p["lng"], 28.61, 77.21)
        assert math.isclose(row["distance_from_shop_m"], want, rel_tol=1e-9), (p, row)
    assert w.one("photos", path=photos[2]["path"])["distance_from_shop_m"] > 50000
    # existing shop: distance to the shop's stored location, not to the visit's lat/lng
    w = World()
    w.seed_shop(HASH2, lat=28.70, lng=77.30)
    photos = w.photos()
    r = w.visit(sql=sql, p_phone_hash=HASH2, p_photos=photos, p_lat=28.61, p_lng=77.21)
    assert r.ok, r
    for p in photos:
        row = w.one("photos", path=p["path"])
        assert math.isclose(row["distance_from_shop_m"], hav(p["lat"], p["lng"], 28.70, 77.30), rel_tol=1e-9)


def check_photo_rows(sql):
    w = World()
    photos = w.photos()
    photos[0].update({"officer_id": OTHER, "visit_id": _new_id(), "distance_from_shop_m": 0,
                      "ping_distance_m": 0, "attendance_id": w.att[UID], "note": "x"})
    r = w.visit(sql=sql, p_photos=photos)
    assert r.ok, r
    for p in photos:
        row = w.one("photos", path=p["path"])
        assert row["officer_id"] == UID and row["visit_id"] == r.value["visit_id"]
        assert row["attendance_id"] is None and row["kind"] == p["kind"]
        assert (row["lat"], row["lng"], row["accuracy_m"]) == (p["lat"], p["lng"], p["accuracy_m"])
        assert row["taken_at"] == -120.0
        assert row["distance_from_shop_m"] != 0 and row["ping_distance_m"] is None


def check_ping_own_only(sql):
    w = World()
    t = -120.0
    w.ping(OTHER, t, 28.6102, 77.2102)            # same instant, same spot: another officer's
    w.ping(UID, t - 300, 28.6102, 77.2112)        # in window, close in space (~100 m), but 300 s off
    w.ping(UID, t + 200, 28.6202, 77.2102)        # nearest in time (~1.1 km): this one wins
    w.ping(UID, t + 601, 28.6102, 77.2102)        # outside +-10 min
    photos = w.photos()
    r = w.visit(sql=sql, p_photos=photos)
    assert r.ok, r
    want = hav(28.6102, 77.2102, 28.6202, 77.2102)
    for p in photos:
        got = w.one("photos", path=p["path"])["ping_distance_m"]
        assert got is not None and math.isclose(got, want, rel_tol=1e-9), (got, want)


def check_ping_window(sql):
    def one(pings, taken=-120.0):
        w = World()
        for off, lat in pings:
            w.ping(UID, taken + off, lat, 77.2102)
        photos = w.photos(taken=taken)
        r = w.visit(sql=sql, p_photos=photos)
        assert r.ok, r
        return [w.one("photos", path=p["path"])["ping_distance_m"] for p in photos]

    d = lambda lat: hav(28.6102, 77.2102, lat, 77.2102)   # noqa: E731
    assert one([]) == [None] * 3, "no pings -> NULL"
    assert one([(600, 28.62)]) == [d(28.62)] * 3, "+10 min exactly is inside"
    assert one([(-600, 28.62)]) == [d(28.62)] * 3, "-10 min exactly is inside"
    assert one([(601, 28.62)]) == [None] * 3, "+10 min + 1 s is outside"
    assert one([(-601, 28.62)]) == [None] * 3, "-10 min - 1 s is outside"
    assert one([(-100, 28.62), (100, 28.63)]) == [d(28.62)] * 3, "tie -> the earlier ping"
    assert one([(-50, 28.62), (40, 28.63)]) == [d(28.63)] * 3, "nearest in time wins"
    # a ping found for one photo must not leak into the next photo's NULL result
    w = World()
    w.ping(UID, -60.0, 28.62, 77.2102)
    photos = [w.photo("shop_front", taken=-60), w.photo("shop_banner", taken=-1790),
              w.photo("shop_selfie", taken=-60)]
    r = w.visit(sql=sql, p_photos=photos)
    assert r.ok, r
    got = [w.one("photos", path=p["path"])["ping_distance_m"] for p in photos]
    assert got[1] is None and got[0] is not None and got[2] is not None, got


# ---------------------------------------------------------------- input / outcome tables

S = lambda n: "s" * n   # noqa: E731
INPUT_CASES = [
    ({}, "ok"),
    (dict(p_shop_name=None), "bad_input"), (dict(p_shop_name=""), "bad_input"),
    (dict(p_shop_name=" \t\n\r\f\v "), "bad_input"), (dict(p_shop_name="a"), "ok"),
    (dict(p_shop_name=S(80)), "ok"), (dict(p_shop_name=S(81)), "bad_input"),
    (dict(p_shop_name=" \t" + S(80) + "\n "), "ok"),
    (dict(p_shopkeeper_name=None), "bad_input"), (dict(p_shopkeeper_name=""), "bad_input"),
    (dict(p_shopkeeper_name="   "), "bad_input"), (dict(p_shopkeeper_name="k"), "ok"),
    (dict(p_shopkeeper_name=S(60)), "ok"), (dict(p_shopkeeper_name=S(61)), "bad_input"),
    (dict(p_area=None), "ok"), (dict(p_area=""), "ok"), (dict(p_area="  \t"), "ok"),
    (dict(p_area=S(120)), "ok"), (dict(p_area=" " + S(120) + " "), "ok"), (dict(p_area=S(121)), "bad_input"),
    (dict(p_phone_hash=None), "bad_input"), (dict(p_phone_hash=""), "bad_input"),
    (dict(p_phone_hash=HASH[:63]), "bad_input"), (dict(p_phone_hash=HASH + "a"), "bad_input"),
    (dict(p_phone_hash=HASH.upper()), "bad_input"), (dict(p_phone_hash="g" * 64), "bad_input"),
    (dict(p_phone_hash=HASH + "\n"), "bad_input"), (dict(p_phone_hash=" " + HASH), "bad_input"),
    (dict(p_phone_hash=HASH[:-1] + "G"), "bad_input"), (dict(p_phone_hash="0" * 64), "ok"),
    (dict(p_phone_hash="0123456789abcdef" * 4), "ok"),
    (dict(p_phone_enc=None), "bad_input"), (dict(p_phone_enc=""), "bad_input"),
    (dict(p_phone_enc="x"), "ok"), (dict(p_phone_enc=S(500)), "ok"), (dict(p_phone_enc=S(501)), "bad_input"),
    (dict(p_outcome=None), "bad_input"),
    (dict(p_lat=None), "bad_input"), (dict(p_lng=None), "bad_input"),
    (dict(p_lat=90.0), "ok"), (dict(p_lat=-90.0), "ok"),
    (dict(p_lat=90.000001), "bad_input"), (dict(p_lat=-90.000001), "bad_input"),
    (dict(p_lng=180.0), "ok"), (dict(p_lng=-180.0), "ok"),
    (dict(p_lng=180.000001), "bad_input"), (dict(p_lng=-180.000001), "bad_input"),
    (dict(p_lat=0.0, p_lng=0.0), "bad_input"), (dict(p_lat=0.0099, p_lng=-0.0099), "bad_input"),
    (dict(p_lat=0.01, p_lng=0.0), "ok"), (dict(p_lat=0.0, p_lng=0.01), "ok"),
    (dict(p_lat=float("nan")), "bad_input"), (dict(p_lng=float("inf")), "bad_input"),
]

OUTCOME_CASES = [
    (dict(p_order_notes=None), "bad_input"), (dict(p_order_notes=""), "bad_input"),
    (dict(p_order_notes=" \n\t "), "bad_input"), (dict(p_order_notes="x"), "ok"),
    (dict(p_order_notes=S(1000)), "ok"), (dict(p_order_notes="\n" + S(1000) + " "), "ok"),
    (dict(p_order_notes=S(1001)), "bad_input"),
    (dict(p_order_value=None), "ok"), (dict(p_order_value=Decimal("0")), "ok"),
    (dict(p_order_value=Decimal("-0.01")), "bad_input"), (dict(p_order_value=Decimal("10000000")), "ok"),
    (dict(p_order_value=Decimal("10000000.01")), "bad_input"), (dict(p_order_value=float("nan")), "bad_input"),
    (dict(p_reason="Price"), "bad_input"), (dict(p_reason=""), "bad_input"), (dict(p_reason="  "), "bad_input"),
    (dict(p_outcome="not_converted", p_reason=None), "ok"),
    *[(dict(p_outcome="not_converted", p_reason=x), "ok") for x in REASONS],
    (dict(p_outcome="not_converted", p_reason=" Price\t"), "ok"),
    (dict(p_outcome="not_converted", p_reason="price"), "bad_input"),
    (dict(p_outcome="not_converted", p_reason="Prices"), "bad_input"),
    (dict(p_outcome="not_converted", p_reason="Stock  full"), "bad_input"),
    (dict(p_outcome="not_converted", p_reason="Unknown"), "bad_input"),
    (dict(p_outcome="not_converted", p_reason=""), "bad_input"),
    (dict(p_outcome="not_converted", p_order_notes=S(5000), p_order_value=Decimal("-5")), "ok"),
    (dict(p_outcome="not_converted", p_order_notes=None, p_order_value=None), "ok"),
]


def check_input_limits(sql):
    for over, want in INPUT_CASES:
        assert _visit_outcome(sql, **over) == want, (over, want)


def check_outcome_rules(sql):
    for over, want in OUTCOME_CASES:
        assert _visit_outcome(sql, **over) == want, (over, want)
    w = World()
    r = w.visit(sql=sql, p_outcome="not_converted", p_order_notes="ignored", p_order_value=Decimal("99"),
                p_reason=" Owner absent ")
    assert r.ok, r
    v = w.one("visits", id=r.value["visit_id"])
    assert (v["order_notes"], v["order_value"], v["not_converted_reason"]) == (None, None, "Owner absent"), v
    r = w.visit(sql=sql, p_order_notes=" 3 cases ", p_order_value=None)
    v = w.one("visits", id=r.value["visit_id"])
    assert (v["order_notes"], v["order_value"], v["not_converted_reason"]) == ("3 cases", None, None), v


# ---------------------------------------------------------------- photo tables

def _ph(fn):
    """A photos case: fn(world, photos) -> p_photos."""
    return fn


def _replace(i, **kw):
    def f(w, ps):
        ps[i].update(kw)
        return ps
    return f


def _drop_key(i, key):
    def f(w, ps):
        del ps[i][key]
        return ps
    return f


PHOTO_SET_CASES = [
    ("sql_null", lambda w, ps: None),
    ("json_null", lambda w, ps: RawJSON("null")),
    ("object", lambda w, ps: ps[0]),
    ("string", lambda w, ps: "photos"),
    ("number", lambda w, ps: 3),
    ("empty_array", lambda w, ps: []),
    ("two_photos", lambda w, ps: ps[:2]),
    ("four_photos_dup_kind", lambda w, ps: ps + [w.photo("shop_front")]),
    ("four_photos_checkin_extra", lambda w, ps: ps + [w.photo("checkin_selfie")]),
    ("dup_kind", lambda w, ps: [ps[0], w.photo("shop_front"), ps[2]]),
    ("checkin_selfie_kind", _replace(2, kind="checkin_selfie")),
    ("kind_case", _replace(0, kind="Shop_Front")),
    ("kind_padded", _replace(0, kind=" shop_front")),
    ("kind_unknown", _replace(0, kind="shop_back")),
    ("dup_path_across_kinds", lambda w, ps: [ps[0], {**ps[1], "path": ps[0]["path"]}, ps[2]]),
    ("null_element", lambda w, ps: [ps[0], None, ps[2]]),
    ("array_element", lambda w, ps: [ps[0], [ps[1]], ps[2]]),
    ("string_element", lambda w, ps: [ps[0], ps[1]["path"], ps[2]]),
    ("missing_kind", _drop_key(0, "kind")), ("missing_path", _drop_key(0, "path")),
    ("missing_lat", _drop_key(0, "lat")), ("missing_lng", _drop_key(1, "lng")),
    ("missing_accuracy", _drop_key(2, "accuracy_m")), ("missing_taken_at", _drop_key(2, "taken_at")),
    ("lat_as_string", _replace(0, lat="28.6102")), ("lng_as_string", _replace(0, lng="77.2102")),
    ("accuracy_as_string", _replace(1, accuracy_m="8")), ("taken_at_as_number", _replace(1, taken_at=1764657000)),
    ("kind_as_number", _replace(0, kind=1)), ("path_as_number", _replace(0, path=7)),
    ("path_json_null", _replace(0, path=None)), ("kind_json_null", _replace(0, kind=None)),
    ("lat_json_null", _replace(0, lat=None)), ("lat_bool", _replace(0, lat=True)),
    ("path_as_object", _replace(0, path={"p": "x"})), ("path_as_array", lambda w, ps: [{**ps[0], "path": [ps[0]["path"]]}, ps[1], ps[2]]),
    ("taken_at_garbage", _replace(0, taken_at="yesterday-ish")), ("taken_at_empty", _replace(0, taken_at="")),
    ("taken_at_infinity", _replace(0, taken_at="infinity")), ("taken_at_minus_infinity", _replace(0, taken_at="-infinity")),
    ("lat_overflow", lambda w, ps: RawJSON(json.dumps(ps).replace('"lat": 28.6102', '"lat": 1e400', 1))),
    ("accuracy_overflow_real", lambda w, ps: RawJSON(json.dumps(ps).replace('"accuracy_m": 8.0', '"accuracy_m": 1e39', 1))),
]

PHOTO_OK_CASES = [
    ("extra_keys_ignored", _replace(0, officer_id=OTHER, visit_id=U, note="x", distance_from_shop_m=0)),
    ("kinds_any_order", lambda w, ps: [ps[2], ps[0], ps[1]]),
    ("taken_at_ist_offset", _replace(0, taken_at=(NOW - datetime.timedelta(seconds=60)).astimezone(
        datetime.timezone(datetime.timedelta(hours=5, minutes=30))).isoformat())),
    ("integer_coordinates", _replace(0, lat=28, lng=77, accuracy_m=5)),
]

PHOTO_GEO_CASES = [
    (dict(lat=90.0), "ok"), (dict(lat=90.000001), "bad_photos"), (dict(lat=-90.000001), "bad_photos"),
    (dict(lng=180.0), "ok"), (dict(lng=-180.0), "ok"), (dict(lng=180.000001), "bad_photos"),
    (dict(lng=-180.000001), "bad_photos"),
    (dict(lat=0.0, lng=0.0), "bad_photos"), (dict(lat=0.0099, lng=0.0099), "bad_photos"),
    (dict(lat=-0.005, lng=0.005), "bad_photos"),
    (dict(lat=0.0, lng=77.21), "ok"), (dict(lat=28.61, lng=0.0), "ok"), (dict(lat=0.01, lng=0.0), "ok"),
    (dict(acc=0.0), "bad_photos"), (dict(acc=-1.0), "bad_photos"), (dict(acc=0.001), "ok"),
    (dict(acc=100.0), "ok"), (dict(acc=100.01), "bad_photos"), (dict(acc=200.0), "bad_photos"),
    (dict(taken=-1800), "ok"), (dict(taken=-1800.5), "bad_photos"), (dict(taken=-1801), "bad_photos"),
    (dict(taken=-86400), "bad_photos"), (dict(taken=0), "ok"), (dict(taken=60), "ok"),
    (dict(taken=60.5), "bad_photos"), (dict(taken=61), "bad_photos"), (dict(taken=3600), "bad_photos"),
]

GOOD_PATH = f"visit-photos/{UID}/{DAY}/{U}.jpg"
HOSTILE_PATHS = [
    "", " ",
    f"visit-photos/{OTHER}/{DAY}/{U}.jpg",                          # another officer's folder
    f"visit-photos/{UID.upper()}/{DAY}/{U}.jpg",
    f"visit-photos/{UID}0/{DAY}/{U}.jpg", f"visit-photos/{UID[:-1]}/{DAY}/{U}.jpg",
    f"checkin-selfies/{UID}/{DAY}/{U}.jpg",                         # other buckets
    f"visit-audio/{UID}/{DAY}/{U}.jpg", f"visit-audio/{UID}/{DAY}/{U}.webm",
    f"{UID}/{DAY}/{U}.jpg", f"VISIT-PHOTOS/{UID}/{DAY}/{U}.jpg", f"visit_photos/{UID}/{DAY}/{U}.jpg",
    f"/{GOOD_PATH}", f" {GOOD_PATH}", f"{GOOD_PATH} ", f"{GOOD_PATH}\n", f"\n{GOOD_PATH}",
    f"x/{GOOD_PATH}", f"{GOOD_PATH}/x.jpg", f"{GOOD_PATH}.jpg", f"{GOOD_PATH}?x=1", f"{GOOD_PATH}#",
    f"https://x.supabase.co/storage/v1/object/{GOOD_PATH}",
    f"visit-photos/{UID}/{YESTERDAY}/{U}.jpg", f"visit-photos/{UID}/2026-12-03/{U}.jpg",   # not today (IST)
    f"visit-photos/{UID}/2026-12-2/{U}.jpg", f"visit-photos/{UID}/20261202/{U}.jpg",
    f"visit-photos/{UID}/02-12-2026/{U}.jpg",
    f"visit-photos/{UID}/../{OTHER}/{DAY}/{U}.jpg", f"visit-photos/{OTHER}/../{UID}/{DAY}/{U}.jpg",
    f"visit-photos/{UID}/{DAY}/../{U}.jpg", f"visit-photos/{UID}/{DAY}/./{U}.jpg",
    f"visit-photos/{UID}/{DAY}/..%2f{U}.jpg", f"visit-photos/{UID}/{DAY}/" + "../" * 12 + ".jpg",
    f"visit-photos//{UID}/{DAY}/{U}.jpg", f"visit-photos/{UID}//{DAY}/{U}.jpg",
    f"visit-photos/{UID}/{DAY}/sub/{U}.jpg",
    f"visit-photos\\{UID}\\{DAY}\\{U}.jpg", f"visit-photos/{UID}\\{DAY}\\{U}.jpg",   # windows separators
    f"C:\\visit-photos\\{UID}\\{DAY}\\{U}.jpg", f"visit-photos/{UID}/{DAY}\\{U}.jpg",
    f"visit-photos/{UID}/{DAY}/{U.upper()}.jpg", f"visit-photos/{UID}/{DAY}/{U[:8].upper()}{U[8:]}.jpg",
    f"visit-photos/{UID}/{DAY}/{U}.jpeg", f"visit-photos/{UID}/{DAY}/{U}.JPG",
    f"visit-photos/{UID}/{DAY}/{U}.png", f"visit-photos/{UID}/{DAY}/{U}.jpg.png",
    f"visit-photos/{UID}/{DAY}/{U}.png.jpg", f"visit-photos/{UID}/{DAY}/{U}.webm",
    f"visit-photos/{UID}/{DAY}/{U}", f"visit-photos/{UID}/{DAY}/{U}xjpg",
    f"visit-photos/{UID}/{DAY}/{U.replace('-', '')}.jpg", f"visit-photos/{UID}/{DAY}/{{{U}}}.jpg",
    f"visit-photos/{UID}/{DAY}/{U[:-1]}.jpg", f"visit-photos/{UID}/{DAY}/{U}0.jpg",
    f"visit-photos/{UID}/{DAY}/x{U}.jpg", f"visit-photos/{UID}/{DAY}/{'g' * 8}{U[8:]}.jpg",
    f"visit-photos/{UID}/{DAY}/{U.replace('a', chr(0x430))}.jpg",                 # Cyrillic a
    f"visit-photos/{UID}/{DAY}/{U}.jpg\u200b",                                    # zero-width space
]
GOOD_PATHS = [GOOD_PATH, f"visit-photos/{UID}/{DAY}/ffffffff-0000-9999-aaaa-bbbbbbbbbbbb.jpg"]


def _photos_outcome(sql, fn, world=None):
    w = world or World()
    return w.visit(sql=sql, p_photos=fn(w, w.photos())).outcome


def check_photo_sets(sql):
    for name, fn in PHOTO_SET_CASES:
        w = World()
        r = w.visit(sql=sql, p_photos=fn(w, w.photos()))
        assert r.error == "bad_photos" and r.sqlstate == "P0001", (name, r)
    for name, fn in PHOTO_OK_CASES:
        assert _photos_outcome(sql, fn) == "ok", name


def check_photo_geo(sql):
    for over, want in PHOTO_GEO_CASES:
        for i in range(3):
            w = World()
            ps = w.photos()
            ps[i] = w.photo(KINDS[i], **over)
            got = w.visit(sql=sql, p_photos=ps).outcome
            assert got == want, (over, i, got)


def _path_outcome(sql, path, uid=UID, world=None):
    w = world or World()
    w.upload_any(path)
    ps = w.photos(uid=uid)
    ps[1]["path"] = path
    return w.visit(sql=sql, uid=uid, p_photos=ps).outcome


def check_photo_paths(sql):
    for p in GOOD_PATHS:
        assert _path_outcome(sql, p) == "ok", p
    for p in HOSTILE_PATHS:
        assert _path_outcome(sql, p) == "bad_photos", repr(p)
    # the uid in the rule is the caller's, not a constant
    assert _path_outcome(sql, GOOD_PATH, uid=OTHER) == "bad_photos"
    assert _path_outcome(sql, GOOD_PATH.replace(UID, OTHER), uid=OTHER) == "ok"
    # the date in the rule follows ist_today(), it is not a constant
    w = World()
    w.db.today = datetime.date(2027, 1, 31)
    w.att_row(UID)["work_date"] = w.db.today
    assert _path_outcome(sql, GOOD_PATH, world=w) == "bad_photos"
    w = World()
    w.db.today = datetime.date(2027, 1, 31)
    w.att_row(UID)["work_date"] = w.db.today
    assert _path_outcome(sql, GOOD_PATH.replace(DAY, "2027-01-31"), world=w) == "ok"


def check_photo_storage(sql):
    def with_obj(bucket, name, age):
        w = World()
        ps = w.photos()
        ps[0]["path"] = GOOD_PATH
        if bucket:
            w.obj(bucket, name, age)
        return w.visit(sql=sql, p_photos=ps).outcome

    stripped = GOOD_PATH[len("visit-photos/"):]
    assert with_obj("visit-photos", stripped, 60) == "ok"
    assert with_obj("visit-photos", stripped, 0) == "ok"
    assert with_obj("visit-photos", stripped, 1800) == "ok", "exactly 30 min old is still fresh"
    assert with_obj("visit-photos", stripped, 1801) == "bad_photos", "over 30 min old is a replay"
    assert with_obj("visit-photos", stripped, 86400) == "bad_photos"
    assert with_obj("visit-photos", stripped, None) == "bad_photos", "NULL created_at"
    assert with_obj(None, None, None) == "bad_photos", "no object at all"
    assert with_obj("visit-audio", stripped, 60) == "bad_photos", "object only in the audio bucket"
    assert with_obj("checkin-selfies", stripped, 60) == "bad_photos"
    assert with_obj("visit-photos", GOOD_PATH, 60) == "bad_photos", "name must have the bucket stripped"
    assert with_obj("visit-photos", stripped[1:], 60) == "bad_photos"
    assert with_obj("visit-photos", stripped + "x", 60) == "bad_photos"
    assert with_obj("visit-photos", stripped.replace(UID, OTHER), 60) == "bad_photos"


AUDIO_GOOD = [("webm", 60), ("m4a", 60), ("webm", 1800), ("m4a", 0)]


def _audio_hostile():
    base = f"visit-audio/{UID}/{DAY}/{U}"
    return [
        "", " ", f"{base}.mp3", f"{base}.WEBM", f"{base}.ogg", f"{base}.mp4", f"{base}.webm.m4a",
        f"{base}.m4a.webm.jpg", f"{base}.jpg", f"{base}", f"{base}.webm\n", f" {base}.webm",
        f"visit-photos/{UID}/{DAY}/{U}.webm", f"visit-photos/{UID}/{DAY}/{U}.m4a",   # audio in the photo bucket
        f"checkin-selfies/{UID}/{DAY}/{U}.webm",
        f"visit-audio/{OTHER}/{DAY}/{U}.webm", f"visit-audio/{UID}/{YESTERDAY}/{U}.webm",
        f"visit-audio/{UID}/{DAY}/{U.upper()}.webm", f"visit-audio/{UID}/../{OTHER}/{DAY}/{U}.webm",
        f"visit-audio\\{UID}\\{DAY}\\{U}.webm", f"/visit-audio/{UID}/{DAY}/{U}.webm",
        f"visit-audio/{UID}/{DAY}/sub/{U}.webm",
    ]


def check_audio(sql):
    for ext, age in AUDIO_GOOD:
        w = World()
        p = w.upload("visit-audio", ext=ext, age=age)
        r = w.visit(sql=sql, p_audio_path=p)
        assert r.ok, (ext, age, r)
        assert w.one("visits", id=r.value["visit_id"])["audio_path"] == p
    assert World().visit(sql=sql, p_audio_path=None).ok
    for p in _audio_hostile():
        w = World()
        w.upload_any(p)
        assert w.visit(sql=sql, p_audio_path=p).error == "bad_photos", repr(p)
    good = f"visit-audio/{UID}/{DAY}/{U}.webm"
    stripped = good[len("visit-audio/"):]
    for bucket, name, age in ((None, None, None), ("visit-photos", stripped, 60), ("visit-audio", stripped, 1801),
                              ("visit-audio", stripped, None), ("visit-audio", good, 60)):
        w = World()
        if bucket:
            w.obj(bucket, name, age)
        assert w.visit(sql=sql, p_audio_path=good).error == "bad_photos", (bucket, name, age)
    w = World()
    w.obj("visit-audio", stripped, 60)
    assert _visit_outcome(sql, world=w, p_audio_path=good, uid=OTHER) == "bad_photos", "caller's uid only"


def check_validation_order(sql):
    """Gate -> client_key -> inputs -> outcome -> photos -> audio; earlier keys win."""
    w = World()
    assert w.visit(sql=sql, p_shop_name="", p_photos=None).error == "bad_input"
    assert w.visit(sql=sql, p_outcome="order", p_order_notes="", p_photos=[]).error == "bad_input"
    w.att_row(UID)["work_ended_at"] = -1.0
    assert w.visit(sql=sql, p_shop_name="", p_photos=None).error == "day_finished"
    w = World()
    assert w.visit(sql=sql, p_photos=[], p_audio_path="nope").error == "bad_photos"


# ---------------------------------------------------------------- shop_seen

BAD_HASHES = [None, "", HASH[:63], HASH + "a", HASH.upper(), "g" * 64, HASH + "\n", " " + HASH,
              HASH + " ", f"x{HASH}", HASH[:-1] + "G", HASH[:32] + "-" + HASH[33:], "%" * 64]


def check_shop_seen(sql):
    for uid in (SLEEPER, ADMIN, None, _new_id()):
        assert World().seen(HASH, sql=sql, uid=uid).error == "not_officer", uid
        assert World().seen("bad", sql=sql, uid=uid).error == "not_officer", uid
    for h in BAD_HASHES:
        assert World().seen(h, sql=sql).error == "bad_input", repr(h)
    w = World()
    assert w.seen(HASH, sql=sql).value == [], "unknown shop -> 0 rows"
    w.seed_shop(HASH)
    assert w.seen(HASH, sql=sql).value == [], "shop without visits -> 0 rows"
    w = World()
    sid = w.seed_shop(HASH)
    other = w.seed_shop(HASH2)
    w.seed_visit(OTHER, sid, -7200.0)
    w.seed_visit(UID, sid, -3600.0)
    w.seed_visit(OTHER, sid, -60.0)
    w.seed_visit(UID, other, -1.0)
    r = w.seen(HASH, sql=sql)
    assert r.ok and r.value == [[-60.0, "Bilal Khan", False]], r
    r = w.seen(HASH, sql=sql, uid=OTHER)
    assert r.value == [[-60.0, "Bilal Khan", True]], r
    w.seed_visit(UID, sid, -5.0)
    r = w.seen(HASH, sql=sql)
    assert r.value == [[-5.0, "Asha Rao", True]], r
    shop = w.one("shops", id=sid)
    flat = [str(x) for row in r.value for x in row]
    assert shop["phone_enc"] not in flat and shop["phone_hash"] not in flat and sid not in flat
    assert r.log == [], "shop_seen must not write"


def _return_query(sql):
    _, action, _, _ = _compile(sql, "shop_seen")
    (rq,) = list(_tree_nodes(action, "PLpgSQL_stmt_return_query"))
    return _pstmt(_q(rq["query"]))


def check_shop_seen_shape(sql):
    f = _funcs(sql)["shop_seen"]
    assert f.returnType.setof
    outs = [(p.name, _typ(p.argType)) for p in f.parameters
            if p.mode == enums.FunctionParameterMode.FUNC_PARAM_TABLE]
    assert outs == [("last_visit_at", "timestamptz"), ("by_name", "text"), ("by_me", "bool")], outs
    q = _return_query(sql)
    assert len(q.targetList) == 3
    tl = _flat(" ".join(_sql(t.val) for t in q.targetList))
    assert "phone" not in tl and "lat" not in tl and "audio" not in tl and "client_key" not in tl, tl
    assert q.limitCount is not None and q.limitCount.val.ival == 1
    joins = [n for n in _walk(q.fromClause) if isinstance(n, ast.JoinExpr)]
    assert all(j.jointype == enums.JoinType.JOIN_INNER for j in joins)


# ================================================================ static checkers

def check_security(sql):
    funcs = _funcs(sql)
    assert set(funcs) == {"record_visit", "shop_seen"}
    for name, f in funcs.items():
        ins = [p for p in f.parameters if p.mode != enums.FunctionParameterMode.FUNC_PARAM_TABLE]
        assert [_typ(p.argType) for p in ins] == SIGS[name], name
        assert _opt(f, "security") is not None and _opt(f, "security").arg.boolval is True, name
        assert _opt(f, "language").arg.sval == "plpgsql", name
        s = _opt(f, "set")
        assert s and s.arg.name == "search_path", name
        assert [a.val.sval for a in s.arg.args or []] in ([""], []), name
    assert _typ(funcs["record_visit"].returnType) == "jsonb"
    assert [p.name for p in funcs["record_visit"].parameters] == RV_PARAMS


def _objsig(owa):
    return [_typ(t) for t in owa.objargs]


def _roles(g):
    return {"public" if r.roletype == enums.RoleSpecType.ROLESPEC_PUBLIC else r.rolename for r in g.grantees}


def check_signatures_consistent(sql):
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
        if g.objtype != enums.ObjectType.OBJECT_FUNCTION:
            continue
        (o,) = g.objects
        name = o.objname[-1].sval
        assert [x.sval for x in o.objname] == ["public", name]
        assert _objsig(o) == SIGS[name], (name, _objsig(o))
        assert [p.priv_name for p in g.privileges] == ["execute"]
        seen.setdefault(name, []).append((g.is_grant, _roles(g)))
    for name in SIGS:
        assert seen.get(name) == [(False, {"public", "anon"}), (True, {"authenticated"})], (name, seen.get(name))


def _view(sql):
    vs = [s for s in _parse(sql) if isinstance(s, ast.ViewStmt)]
    assert len(vs) == 1
    return vs[0]


def check_view(sql):
    v = _view(sql)
    assert (v.view.schemaname, v.view.relname) == ("public", "visits_v")
    opts = {o.defname: o.arg.sval for o in v.options or []}
    assert opts == {"security_invoker": "true"}, opts
    q = v.query
    cols = [t.name or t.val.fields[-1].sval for t in q.targetList]
    assert cols == VIEW_COLS, cols
    assert "client_key" in cols
    assert not [c for c in cols if "path" in c and c != "audio_path"], "no photo paths in visits_v"
    rels = {(n.schemaname, n.relname) for n in _walk(q.fromClause) if isinstance(n, ast.RangeVar)}
    assert rels == {("public", "visits"), ("public", "attendance"), ("public", "shops"), ("public", "profiles")}, rels
    assert all(j.jointype == enums.JoinType.JOIN_INNER for j in _walk(q.fromClause) if isinstance(j, ast.JoinExpr))
    assert q.whereClause is None


def _view_grants(sql):
    out = []
    for g in grants(_parse(sql)):
        if g.objtype == enums.ObjectType.OBJECT_TABLE:
            (o,) = g.objects
            assert (o.schemaname, o.relname) == ("public", "visits_v")
            privs = None if g.privileges is None else [p.priv_name for p in g.privileges]
            out.append((g.is_grant, privs, _roles(g)))
    return out


def check_view_grants(sql):
    vg = _view_grants(sql)
    revokes = [x for x in vg if not x[0]]
    grants_ = [x for x in vg if x[0]]
    assert any(p is None and {"public", "anon"} <= r for _, p, r in revokes), vg
    assert grants_ == [(True, ["select"], {"authenticated"})], grants_


def check_view_authenticated_select_only(sql):
    """Supabase's default privileges give `authenticated` ALL on every new relation in public, and
    002 only altered the defaults for anon/public. 2.11: 'The authenticated role has SELECT only',
    so the migration must take the non-select privileges back from authenticated explicitly."""
    vg = _view_grants(sql)
    writes = {"insert", "update", "delete", "truncate", "references", "trigger"}
    gi = next(i for i, x in enumerate(vg) if x[0])
    assert any(not g and "authenticated" in r and (p is None or writes <= set(p))
               for g, p, r in vg[:gi]), f"no revoke of non-select privileges from authenticated: {vg}"


def check_identity(sql):
    funcs = _funcs(sql)
    for name in funcs:
        got = [p.name for p in funcs[name].parameters
               if p.mode != enums.FunctionParameterMode.FUNC_PARAM_TABLE]
        assert not [n for n in got if re.search(r"officer|uid|user|_by$|created|attendance|work_date", n)], got
    qs = _tree_queries(sql, "record_visit")
    uses = [q for _, q in qs if "auth.uid()" in q]
    assert uses == ["auth.uid()"], f"auth.uid() must be read once, into v_uid: {uses}"
    datums, action, _, _ = _compile(sql, "record_visit")
    vuid = next(d["PLpgSQL_var"] for d in datums if d.get("PLpgSQL_var", {}).get("refname") == "v_uid")
    assert _q(vuid["default_val"]) == "auth.uid()"
    assigned = [_q(a["expr"]).split(":=")[0].strip() for a in _tree_nodes(action, "PLpgSQL_stmt_assign")]
    rows = [t for k in ("target", "var") for t in _tree_nodes(action, k) if isinstance(t, dict) and "PLpgSQL_row" in t]
    into = [f["name"] for t in rows for f in t["PLpgSQL_row"]["fields"]]
    dnames = [next(iter(d.values())).get("refname") for d in datums]
    into += [dnames[i["PLpgSQL_diag_item"]["target"]] for g in _tree_nodes(action, "PLpgSQL_stmt_getdiag")
             for i in g["diag_items"]]
    assert "v_uid" not in assigned and "v_uid" not in into, "v_uid must never be reassigned"
    want = {"public.shops": {"created_by": "v_uid"}, "public.visits": {"officer_id": "v_uid"},
            "public.photos": {"officer_id": "v_uid"}}
    seen = set()
    for mode, q in qs:
        if mode != 0:
            continue
        s = _pstmt(q)
        if isinstance(s, ast.InsertStmt):
            t = f"{s.relation.schemaname}.{s.relation.relname}"
            m = dict(zip([c.name for c in s.cols], (_sql(v) for v in s.selectStmt.valuesLists[0])))
            for col, val in want[t].items():
                assert m.get(col) == val, (t, col, m.get(col))
            seen.add(t)
    assert seen == set(want), seen
    pings = [_pstmt(q) for m, q in qs if m == 0 and "location_pings" in q]
    assert len(pings) == 1
    conj = _sql(pings[0].whereClause)
    assert re.match(r"lp\.officer_id = v_uid AND ", conj), conj


def check_upsert_clause(sql):
    ins = [_pstmt(q) for m, q in _tree_queries(sql, "record_visit") if m == 0 and "into public.shops" in q]
    assert len(ins) == 1
    s = ins[0]
    oc = s.onConflictClause
    assert oc is not None and oc.action == enums.OnConflictAction.ONCONFLICT_UPDATE
    assert [e.name for e in oc.infer.indexElems] == ["phone_hash"] and oc.infer.whereClause is None
    assert oc.whereClause is None
    assert [(t.name, _sql(t.val)) for t in oc.targetList] == [("phone_hash", "excluded.phone_hash")], \
        "DO UPDATE may only re-set phone_hash to itself (a no-op)"
    assert [_sql(t.val) for t in s.returningClause.exprs] == ["id", "lat", "lng"]


def check_no_distance_rejection(sql):
    """No guard (any IF condition) looks at a distance."""
    _, action, _, _ = _compile(sql, "record_visit")
    for st in _tree_nodes(action, "PLpgSQL_stmt_if"):
        c = _q(st["cond"])
        assert not re.search(r"haversine|distance|ping", c, re.I), c


def check_schema_qualified(sql):
    for name in ("record_visit", "shop_seen"):
        datums, _, _, _ = _compile(sql, name)
        for d in datums:
            typ = d.get("PLpgSQL_var", {}).get("datatype", {}).get("PLpgSQL_type", {}).get("typname", "")
            if "%rowtype" in typ:
                assert typ.startswith("public."), typ
        for mode, q in _tree_queries(sql, name):
            for n in _walk(_parsed(mode, q)):
                if isinstance(n, ast.RangeVar):
                    assert n.schemaname in ("public", "storage"), (name, n.relname)
                if isinstance(n, ast.FuncCall):
                    fn = _fn(n)
                    assert "." in fn or fn in BUILTINS, (name, fn)
                if isinstance(n, ast.TypeCast):
                    t = _typ(n.typeName)
                    assert t in OK_CAST_TYPES or t.startswith("public."), (name, t)
        f = _flat(_body(sql, name))
        assert not re.search(r"(?<![\w.])(ist_today|is_active_officer|uid|haversine_m)\(", f), name
    v = _view(sql)
    assert all(n.schemaname == "public" for n in _walk(v.query) if isinstance(n, ast.RangeVar))


def check_no_dynamic_sql(sql):
    for name in ("record_visit", "shop_seen"):
        body = _body(sql, name)
        assert not re.search(r"\bexecute\b", body, re.I), name
        assert not re.search(r"\b(format|quote_ident|quote_literal|quote_nullable)\s*\(", body, re.I), name
        _, action, _, _ = _compile(sql, name)
        r = repr(action)
        assert "PLpgSQL_stmt_dynexecute" not in r and "PLpgSQL_stmt_dynfors" not in r, name


def check_rerunnable(sql):
    stmts = _parse(sql)
    tx = [(i, s.kind) for i, s in enumerate(stmts) if isinstance(s, ast.TransactionStmt)]
    assert tx == [(0, BEGIN), (len(stmts) - 1, COMMIT)], tx
    for i, s in enumerate(stmts):
        if isinstance(s, ast.CreateFunctionStmt):
            prev = stmts[i - 1]
            assert isinstance(prev, ast.DropStmt) and prev.missing_ok, s.funcname[-1].sval
            assert prev.objects[0].objname[-1].sval == s.funcname[-1].sval
        if isinstance(s, ast.ViewStmt):
            prev = stmts[i - 1]
            assert isinstance(prev, ast.DropStmt) and prev.missing_ok
            assert prev.removeType == enums.ObjectType.OBJECT_VIEW
            assert [x.sval for x in prev.objects[0]] == ["public", "visits_v"]
        assert not isinstance(s, (ast.CreateStmt, ast.CreateEnumStmt, ast.CompositeTypeStmt, ast.AlterTableStmt)), \
            "005 must not touch tables or types"
        if isinstance(s, ast.IndexStmt):
            assert s.if_not_exists and s.unique and s.idxname == "photos_path_uq", \
                "the only DDL allowed is `create unique index if not exists photos_path_uq`"
            assert (s.relation.schemaname, s.relation.relname) == ("public", "photos")


BEHAVIOUR = [check_happy_path, check_gates, check_replay, check_replay_seen_before, check_conflict,
             check_race, check_upsert_no_overwrite, check_seen_before, check_shop_distance,
             check_photo_rows, check_ping_own_only, check_ping_window, check_input_limits,
             check_outcome_rules, check_photo_sets, check_photo_geo, check_photo_paths,
             check_photo_storage, check_audio, check_validation_order, check_shop_seen,
             check_race_seen_before, check_photo_reuse, check_photo_reuse_cross_kind, check_legacy_shop_coords]
STATIC = [check_shop_seen_shape, check_security, check_signatures_consistent, check_view, check_view_grants,
          check_identity, check_upsert_clause, check_no_distance_rejection, check_schema_qualified,
          check_no_dynamic_sql, check_rerunnable, check_path_index, check_no_dead_vars]


# ================================================================ tests on the real file

@pytest.mark.parametrize("checker", BEHAVIOUR + STATIC, ids=lambda c: c.__name__)
def test_real_file_passes(checker):
    checker(SQL_TEXT)


@pytest.mark.parametrize("fn", ["record_visit", "shop_seen"])
def test_plpgsql_bodies_parse(fn):
    st = next(s for s in pglast.split(SQL_TEXT) if f"create function public.{fn}(" in s)
    assert pglast.parse_plpgsql(st)


def test_haversine_dependency_is_strict():
    """ADR-024: a NULL coordinate yields a NULL distance, never a false 'far away'."""
    assert HAV_STRICT


@pytest.mark.parametrize("over,want", INPUT_CASES, ids=lambda v: repr(v)[:60])
def test_input_limit(over, want):
    assert _visit_outcome(**over) == want


@pytest.mark.parametrize("over,want", OUTCOME_CASES, ids=lambda v: repr(v)[:60])
def test_outcome_rule(over, want):
    assert _visit_outcome(**over) == want


@pytest.mark.parametrize("name,fn", PHOTO_SET_CASES, ids=[c[0] for c in PHOTO_SET_CASES])
def test_photo_set_rejected(name, fn):
    w = World()
    r = w.visit(p_photos=fn(w, w.photos()))
    assert r.error == "bad_photos" and r.sqlstate == "P0001", r


@pytest.mark.parametrize("name,fn", PHOTO_OK_CASES, ids=[c[0] for c in PHOTO_OK_CASES])
def test_photo_set_accepted(name, fn):
    assert _photos_outcome(SQL_TEXT, fn) == "ok"


@pytest.mark.parametrize("over,want", PHOTO_GEO_CASES, ids=lambda v: repr(v)[:50])
def test_photo_geo_and_time(over, want):
    w = World()
    ps = w.photos()
    ps[2] = w.photo(KINDS[2], **over)
    assert w.visit(p_photos=ps).outcome == want


@pytest.mark.parametrize("path", HOSTILE_PATHS, ids=lambda p: repr(p)[-60:])
def test_hostile_photo_path_rejected(path):
    assert _path_outcome(SQL_TEXT, path) == "bad_photos"


@pytest.mark.parametrize("path", GOOD_PATHS)
def test_good_photo_path_accepted(path):
    assert _path_outcome(SQL_TEXT, path) == "ok"


@pytest.mark.parametrize("path", _audio_hostile(), ids=lambda p: repr(p)[-50:])
def test_hostile_audio_path_rejected(path):
    w = World()
    w.upload_any(path)
    assert w.visit(p_audio_path=path).error == "bad_photos"


@pytest.mark.parametrize("h", BAD_HASHES, ids=repr)
def test_shop_seen_bad_hash(h):
    assert World().seen(h).error == "bad_input"


def test_replay_same_officer_returns_original_and_inserts_nothing():
    check_replay(SQL_TEXT)


def test_other_officers_client_key_conflicts_without_leak():
    check_conflict(SQL_TEXT)


def test_unique_violation_race_is_a_duplicate():
    check_race(SQL_TEXT)


def test_existing_shop_never_overwritten():
    check_upsert_no_overwrite(SQL_TEXT)


def test_second_visit_reusing_photo_objects_gets_bad_photos_and_writes_nothing():
    check_photo_reuse(SQL_TEXT)


def test_photo_path_used_by_checkin_selfie_rejected():
    check_photo_reuse_cross_kind(SQL_TEXT)


@pytest.mark.parametrize("lat,lng", LEGACY_COORDS, ids=["lat_only", "lng_only", "neither"])
def test_legacy_shop_partial_coords_use_visit_coords(lat, lng):
    for got, want in _legacy_distances(SQL_TEXT, lat, lng):
        assert got is not None and math.isclose(got, want, rel_tol=1e-9), (got, want)


def test_race_duplicate_seen_before_matches_normal_duplicate():
    check_race_seen_before(SQL_TEXT)


def test_photos_path_unique_index_exists():
    check_path_index(SQL_TEXT)


def test_no_unused_variables():
    check_no_dead_vars(SQL_TEXT)


def test_ping_distance_uses_only_callers_pings():
    check_ping_own_only(SQL_TEXT)


def test_visits_v_authenticated_gets_select_only():
    check_view_authenticated_select_only(SQL_TEXT)


# ================================================================ mutation tests

def _m(fn, old, new):
    return lambda sql: _sub_in(sql, fn, old, new)


def _r(fn, pattern, repl):
    return lambda sql: _resub_in(sql, fn, pattern, repl)


def _g(old, new):
    return lambda sql: _sub(sql, old, new)


def _gre(pattern, repl):
    def f(sql):
        new, n = re.subn(pattern, repl, sql, count=1, flags=re.S | re.I)
        assert n == 1, pattern
        return new
    return f


RV = "record_visit"
SS = "shop_seen"
MUTATIONS = [
    # --- gates
    ("gate_officer_dropped", check_gates, _m(RV, "if not public.is_active_officer() then", "if false then")),
    ("gate_not_started_partial", check_gates, _m(RV, "not found or v_att.work_started_at is null", "not found")),
    ("gate_day_finished_dropped", check_gates, _m(RV, "v_att.work_ended_at is not null", "false")),
    ("gate_any_open_day", check_gates, _m(RV, "a.work_date = public.ist_today()", "a.work_date <= public.ist_today()")),
    # --- idempotency
    ("replay_lookup_dropped", check_replay, _m(RV, "if found then", "if false then")),
    ("replay_after_validation", check_replay,
     _m(RV, "if found then", "if found and p_photos is not null and p_shop_name is not null then")),
    ("replay_seen_before_includes_later", check_replay_seen_before,
     _m(RV, "and v.created_at < v_ex.created_at", "and v.id <> v_ex.id")),
    ("conflict_check_dropped", check_conflict, _m(RV, "if v_ex.officer_id <> v_uid then", "if false then")),
    ("race_handler_ignores_owner", check_race,
     _r(RV, r"(if not found then\s+raise;\s+end if;\s+)if v_ex\.officer_id <> v_uid then", r"\1if false then")),
    ("race_reraise_swallowed", check_race, _r(RV, r"if not found then\s+raise;", "if not found then\n      return null;")),
    ("race_seen_before_null", check_race_seen_before,
     _r(RV, r"(exception when unique_violation then.*?'duplicate', true,\s*'seen_before', )case when v_seen_at is null",
        r"\1case when true")),
    ("race_handler_wrong_condition", check_race, _m(RV, "exception when unique_violation then", "exception when division_by_zero then")),
    # --- shop upsert / seen_before
    ("upsert_overwrites_name", check_upsert_no_overwrite,
     _m(RV, "do update set phone_hash = excluded.phone_hash", "do update set name = excluded.name, phone_hash = excluded.phone_hash")),
    ("upsert_overwrites_enc", check_upsert_no_overwrite,
     _m(RV, "do update set phone_hash = excluded.phone_hash", "do update set phone_enc = excluded.phone_enc, phone_hash = excluded.phone_hash")),
    ("upsert_overwrites_keeper_area", check_upsert_clause,
     _m(RV, "do update set phone_hash = excluded.phone_hash", "do update set phone_hash = excluded.phone_hash, area = excluded.area")),
    ("upsert_do_nothing", check_upsert_no_overwrite,
     _m(RV, "do update set phone_hash = excluded.phone_hash", "do nothing")),
    ("seen_before_oldest", check_seen_before, _r(RV, r"(where v\.shop_id = v_shop_id\s+order by v\.created_at) desc", r"\1")),
    # --- distances
    ("ping_any_officer", check_ping_own_only, _m(RV, "where lp.officer_id = v_uid\n       and ", "where ")),
    ("ping_window_15", check_ping_window,
     _m(RV, "v_ptaken - interval '10 minutes' and v_ptaken + interval '10 minutes'",
        "v_ptaken - interval '15 minutes' and v_ptaken + interval '15 minutes'")),
    ("ping_tiebreak_later", check_ping_window, _m(RV, "lp.recorded_at\n     limit 1", "lp.recorded_at desc\n     limit 1")),
    ("ping_nearest_in_space", check_ping_own_only,
     _m(RV, "order by abs(extract(epoch from (lp.recorded_at - v_ptaken)))", "order by public.haversine_m(v_plat, v_plng, lp.lat, lp.lng)")),
    ("shop_distance_uses_visit", check_shop_distance,
     _m(RV, "returning id, lat, lng into v_shop_id, v_slat, v_slng", "returning id, p_lat, p_lng into v_shop_id, v_slat, v_slng")),
    ("shop_distance_mixes_coords", check_legacy_shop_coords,
     _r(RV, r"case when v_slat is not null and v_slng is not null.*?end,",
        "public.haversine_m(v_plat, v_plng, coalesce(v_slat, p_lat), coalesce(v_slng, p_lng)),")),
    ("shop_distance_null_when_legacy", check_legacy_shop_coords,
     _r(RV, r"case when v_slat is not null and v_slng is not null.*?end,",
        "public.haversine_m(v_plat, v_plng, v_slat, v_slng),")),
    ("path_index_dropped", check_photo_reuse, _gre(r"create unique index if not exists photos_path_uq[^;]*;\n?", "")),
    ("path_index_dropped_static", check_path_index, _gre(r"create unique index if not exists photos_path_uq[^;]*;\n?", "")),
    ("path_index_partial", check_path_index,
     _gre(r"(create unique index if not exists photos_path_uq[^;]*?)\s*;", r"\1 where visit_id is not null;")),
    ("path_index_partial_cross_kind", check_photo_reuse_cross_kind,
     _gre(r"(create unique index if not exists photos_path_uq[^;]*?)\s*;", r"\1 where visit_id is not null;")),
    ("path_index_other_table_ddl", check_rerunnable,
     _gre(r"(create unique index if not exists photos_path_uq[^;]*;)", r"\1\ncreate index if not exists visits_x on public.visits (lat);")),
    ("photo_handler_swallows_all", check_photo_reuse, _m(RV, "if v_con = 'photos_path_uq' then", "if true then")),
    ("photo_handler_dropped", check_photo_reuse, _m(RV, "if v_con = 'photos_path_uq' then", "if false then")),
    ("dead_var_added", check_no_dead_vars, _m(RV, "  v_con     text;", "  v_con     text;\n  v_unused  timestamptz;")),
    ("distance_rejects_far_photo", check_no_distance_rejection,
     _m(RV, "or v_pacc <= 0", "or public.haversine_m(v_plat, v_plng, p_lat, p_lng) > 150 or v_pacc <= 0")),
    # --- input limits
    ("shop_name_81", check_input_limits, _m(RV, "char_length(v_shop) not between 1 and 80", "char_length(v_shop) not between 1 and 81")),
    ("shop_name_untrimmed", check_input_limits, _m(RV, "v_shop    text := pg_catalog.regexp_replace(p_shop_name, '^\\s+|\\s+$', '', 'g')", "v_shop    text := p_shop_name")),
    ("keeper_61", check_input_limits, _m(RV, "char_length(v_keeper) not between 1 and 60", "char_length(v_keeper) not between 1 and 61")),
    ("area_121", check_input_limits, _m(RV, "char_length(v_area) > 120", "char_length(v_area) > 121")),
    ("hash_unanchored_end", check_input_limits, _m(RV, "p_phone_hash !~ '^[0-9a-f]{64}$'", "p_phone_hash !~ '^[0-9a-f]{64}'")),
    ("hash_case_insensitive", check_input_limits, _m(RV, "p_phone_hash !~ '^[0-9a-f]{64}$'", "p_phone_hash !~* '^[0-9a-f]{64}$'")),
    ("enc_501", check_input_limits, _m(RV, "char_length(p_phone_enc) not between 1 and 500", "char_length(p_phone_enc) not between 1 and 501")),
    ("enc_empty_ok", check_input_limits, _m(RV, "char_length(p_phone_enc) not between 1 and 500", "char_length(p_phone_enc) not between 0 and 500")),
    ("lat_range_widened", check_input_limits, _m(RV, "p_lat not between -90 and 90", "p_lat not between -91 and 91")),
    ("lng_upper_only", check_input_limits, _m(RV, "p_lng not between -180 and 180", "p_lng > 180")),
    ("null_island_or", check_input_limits, _m(RV, "(abs(p_lat) < 0.01 and abs(p_lng) < 0.01)", "(abs(p_lat) < 0.01 or abs(p_lng) < 0.01)")),
    ("null_island_dropped", check_input_limits, _m(RV, "\n     or (abs(p_lat) < 0.01 and abs(p_lng) < 0.01)", "")),
    ("outcome_null_ok", check_input_limits, _m(RV, "\n     or p_outcome is null", "")),
    # --- outcome rules
    ("notes_1001", check_outcome_rules, _m(RV, "char_length(v_notes) not between 1 and 1000", "char_length(v_notes) not between 1 and 1001")),
    ("notes_blank_ok", check_outcome_rules, _m(RV, "v_notes is null or char_length(v_notes) not between 1 and 1000", "v_notes is null")),
    ("value_negative_ok", check_outcome_rules, _m(RV, "p_order_value not between 0 and 10000000", "p_order_value not between -1 and 10000000")),
    ("value_cap_raised", check_outcome_rules, _m(RV, "p_order_value not between 0 and 10000000", "p_order_value not between 0 and 100000000")),
    ("order_reason_allowed", check_outcome_rules, _m(RV, "\n       or v_reason is not null", "")),
    ("reason_set_widened", check_outcome_rules, _m(RV, "'Owner absent', 'Other')", "'Owner absent', 'Other', 'Unknown')")),
    ("reason_case_insensitive", check_outcome_rules, _m(RV, "v_reason not in ('Price', 'Stock full', 'Owner absent', 'Other')",
                                                       "pg_catalog.lower(v_reason) not in ('price', 'stock full', 'owner absent', 'other')")),
    ("nc_notes_kept", check_outcome_rules, _m(RV, "v_notes := null;", "")),
    ("nc_value_kept", check_outcome_rules, _m(RV, "case when p_outcome = 'order' then p_order_value end", "p_order_value")),
    # --- photo set
    # `<> 3` -> `< 3` is an equivalent mutation (a 4th photo always repeats a kind or uses a foreign
    # one), so the count rule is attacked from below; the 4-photo cases still run on the real file.
    ("photo_count_upper_only", check_photo_sets, _m(RV, "jsonb_array_length(p_photos) <> 3", "jsonb_array_length(p_photos) > 3")),
    ("photo_count_dropped", check_photo_sets, _m(RV, "\n     or pg_catalog.jsonb_array_length(p_photos) <> 3", "")),
    ("photo_dup_kind_ok", check_photo_sets, _m(RV, "or v_kind = any (v_kinds) ", "")),
    # dropping only the in-call v_paths check is equivalent now: photos_path_uq still rejects the
    # second row. Each layer is attacked alone where it is the only defence, and both together here.
    ("photo_dup_path_ok", check_photo_sets,
     lambda sql: _gre(r"create unique index if not exists photos_path_uq[^;]*;\n?", "")(
         _sub_in(sql, RV, " or v_path = any (v_paths)", ""))),
    ("photo_checkin_kind_ok", check_photo_sets, _m(RV, "('shop_front', 'shop_banner', 'shop_selfie')", "('shop_front', 'shop_banner', 'shop_selfie', 'checkin_selfie')")),
    ("photo_type_guard_lat", check_photo_sets, _m(RV, "\n         or pg_catalog.jsonb_typeof(v_el->'lat') is distinct from 'number'", "")),
    ("photo_type_guard_accuracy", check_photo_sets, _m(RV, "\n         or pg_catalog.jsonb_typeof(v_el->'accuracy_m') is distinct from 'number'", "")),
    ("photo_type_guard_lng", check_photo_sets, _m(RV, "\n         or pg_catalog.jsonb_typeof(v_el->'lng') is distinct from 'number'", "")),
    ("photo_cast_error_leaks", check_photo_sets, _m(RV, "exception when others then", "exception when division_by_zero then")),
    # --- photo geo / time
    ("photo_lat_range", check_photo_geo, _m(RV, "v_plat not between -90 and 90", "v_plat not between -91 and 91")),
    ("photo_null_island_or", check_photo_geo, _m(RV, "(abs(v_plat) < 0.01 and abs(v_plng) < 0.01)", "(abs(v_plat) < 0.01 or abs(v_plng) < 0.01)")),
    ("photo_acc_zero_ok", check_photo_geo, _m(RV, "v_pacc <= 0", "v_pacc < 0")),
    ("photo_acc_200", check_photo_geo, _m(RV, "v_pacc > 100", "v_pacc > 200")),
    ("photo_taken_31", check_photo_geo, _m(RV, "v_ptaken < now() - interval '30 minutes'", "v_ptaken < now() - interval '31 minutes'")),
    ("photo_taken_29", check_photo_geo, _m(RV, "v_ptaken < now() - interval '30 minutes'", "v_ptaken < now() - interval '29 minutes'")),
    ("photo_future_120", check_photo_geo, _m(RV, "v_ptaken > now() + interval '60 seconds'", "v_ptaken > now() + interval '120 seconds'")),
    ("photo_future_flipped", check_photo_geo, _m(RV, "v_ptaken > now() + interval '60 seconds'", "v_ptaken < now() + interval '60 seconds'")),
    # --- photo path / storage
    ("path_uid_any", check_photo_paths, _m(RV, "'^visit-photos/' || v_uid::text", "'^visit-photos/' || '[0-9a-f-]{36}'")),
    ("path_unanchored_start", check_photo_paths, _m(RV, "v_path !~ ('^visit-photos/'", "v_path !~ ('visit-photos/'")),
    ("path_unanchored_end", check_photo_paths, _m(RV, "'\\.jpg$')", "'\\.jpg')")),
    ("path_jpeg_ok", check_photo_paths, _m(RV, "'\\.jpg$')", "'\\.jpe?g$')")),
    ("path_case_insensitive", check_photo_paths, _m(RV, "v_path !~ (", "v_path !~* (")),
    ("path_any_date", check_photo_paths, _m(RV, "v_folder || '/' || v_uuidre || '\\.jpg$'", "'[0-9-]{10}' || '/' || v_uuidre || '\\.jpg$'")),
    ("path_uuid_any_case", check_photo_paths,
     _m(RV, "'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'",
        "'[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'")),
    ("path_dot_unescaped", check_photo_paths, _m(RV, "'\\.jpg$')", "'.jpg$')")),
    ("storage_exists_dropped", check_photo_storage, _m(RV, "or not exists (select 1 from storage.objects o\n                      where o.bucket_id = 'visit-photos'",
                                                       "or false and not exists (select 1 from storage.objects o\n                      where o.bucket_id = 'visit-photos'")),
    ("storage_any_bucket", check_photo_storage, _m(RV, "where o.bucket_id = 'visit-photos'", "where o.bucket_id in ('visit-photos', 'visit-audio')")),
    ("storage_age_1_day", check_photo_storage, _m(RV, "and o.created_at >= now() - interval '30 minutes') then\n      raise exception using errcode = 'P0001', message = 'bad_photos';\n    end if;\n    v_kinds",
                                                  "and o.created_at >= now() - interval '1 day') then\n      raise exception using errcode = 'P0001', message = 'bad_photos';\n    end if;\n    v_kinds")),
    ("storage_age_dropped", check_photo_storage, _m(RV, "                        and o.name = substr(v_path, char_length('visit-photos/') + 1)\n                        and o.created_at >= now() - interval '30 minutes')",
                                                    "                        and o.name = substr(v_path, char_length('visit-photos/') + 1))")),
    ("storage_name_unstripped", check_photo_storage, _m(RV, "o.name = substr(v_path, char_length('visit-photos/') + 1)", "o.name = v_path")),
    # --- audio
    ("audio_ext_mp3", check_audio, _m(RV, "'\\.(webm|m4a)$')", "'\\.(webm|m4a|mp3)$')")),
    ("audio_ext_unanchored", check_audio, _m(RV, "'\\.(webm|m4a)$')", "'\\.(webm|m4a)')")),
    ("audio_any_bucket", check_audio, _m(RV, "'^visit-audio/' || v_uid::text", "'^visit-(audio|photos)/' || v_uid::text")),
    ("audio_uid_any", check_audio, _m(RV, "'^visit-audio/' || v_uid::text", "'^visit-audio/' || '[0-9a-f-]{36}'")),
    ("audio_exists_dropped", check_audio, _m(RV, "or not exists (select 1 from storage.objects o\n                      where o.bucket_id = 'visit-audio'",
                                             "or false and not exists (select 1 from storage.objects o\n                      where o.bucket_id = 'visit-audio'")),
    ("audio_age_1_day", check_audio, _r(RV, r"(o\.bucket_id = 'visit-audio'.*?interval ')30 minutes'", r"\g<1>1 day'")),
    ("audio_checked_only_if_photo", check_audio, _m(RV, "if p_audio_path is not null then", "if p_audio_path is not null and false then")),
    # --- shop_seen
    ("seen_no_limit", check_shop_seen, _m(SS, "     limit 1;", ";")),
    ("seen_oldest", check_shop_seen, _m(SS, "order by v.created_at desc", "order by v.created_at")),
    ("seen_hash_unanchored", check_shop_seen, _m(SS, "p_phone_hash !~ '^[0-9a-f]{64}$'", "p_phone_hash !~ '[0-9a-f]{64}'")),
    ("seen_hash_null_ok", check_shop_seen, _m(SS, "p_phone_hash is null or ", "")),
    ("seen_by_me_constant", check_shop_seen, _m(SS, "v.officer_id = auth.uid()", "true")),
    ("seen_officer_gate_dropped", check_shop_seen, _m(SS, "if not public.is_active_officer() then", "if false then")),
    ("seen_returns_phone", check_shop_seen_shape, _m(SS, "select v.created_at, pr.full_name,", "select v.created_at, s.phone_enc,")),
    # --- view
    ("view_definer", check_view, _g("with (security_invoker = true)", "with (security_invoker = false)")),
    ("view_no_client_key", check_view, _g("v.client_key, ", "")),
    ("view_photo_path", check_view, _g("v.lat, v.lng\n    from public.visits v",
                                       "v.lat, v.lng, (select p.path from public.photos p where p.visit_id = v.id limit 1) as photo_path\n    from public.visits v")),
    ("view_grant_insert", check_view_grants, _g("grant  select on public.visits_v", "grant  select, insert on public.visits_v")),
    ("view_grant_anon", check_view_grants, _g("grant  select on public.visits_v to authenticated", "grant  select on public.visits_v to authenticated, anon")),
    ("view_revoke_anon_dropped", check_view_grants,
     _g("revoke all on public.visits_v from public, anon, authenticated;", "revoke all on public.visits_v from public, authenticated;")),
    ("view_revoke_authenticated_dropped", check_view_authenticated_select_only,
     _g("revoke all on public.visits_v from public, anon, authenticated;", "revoke all on public.visits_v from public, anon;")),
    # --- security / structure
    ("rv_invoker", check_security, _m(RV, "language plpgsql security definer set search_path = ''", "language plpgsql set search_path = ''")),
    ("rv_no_search_path", check_security, _m(RV, "security definer set search_path = ''", "security definer")),
    ("ss_search_path_public", check_security, _m(SS, "set search_path = ''", "set search_path = public")),
    ("rv_revoke_anon_dropped", check_signatures_consistent,
     _g("jsonb) from public, anon;", "jsonb) from public;")),
    ("ss_grant_anon", check_signatures_consistent, _g("grant  execute on function public.shop_seen(text) to authenticated;",
                                                      "grant  execute on function public.shop_seen(text) to authenticated, anon;")),
    ("rv_unqualified_table", check_schema_qualified, _m(RV, "from public.location_pings lp", "from location_pings lp")),
    ("rv_unqualified_fn", check_schema_qualified,
     _m(RV, "then public.haversine_m(v_plat, v_plng, v_slat, v_slng)", "then haversine_m(v_plat, v_plng, v_slat, v_slng)")),
    ("rv_dynamic_sql", check_no_dynamic_sql, _m(RV, "  if p_client_key is null then", "  execute 'select 1';\n  if p_client_key is null then")),
    ("ss_drop_missing", check_rerunnable, _g("drop function if exists public.shop_seen(text);\n", "")),
    ("view_drop_missing", check_rerunnable, _g("drop view if exists public.visits_v;\n", "")),
    ("identity_uid_reassigned", check_identity, _m(RV, "  if p_client_key is null then", "  v_uid := coalesce(v_uid, auth.uid());\n  if p_client_key is null then")),
    ("identity_photo_officer_from_json", check_identity,
     _m(RV, "values (v_uid, (v_el->>'kind')::public.photo_kind", "values ((v_el->>'officer_id')::uuid, (v_el->>'kind')::public.photo_kind")),
]


@pytest.mark.parametrize("name,checker,mutate", MUTATIONS, ids=[m[0] for m in MUTATIONS])
def test_mutation_is_caught(name, checker, mutate):
    mutated = mutate(SQL_TEXT)
    assert mutated != SQL_TEXT
    pglast.parse_sql(mutated)   # a mutation must stay valid SQL, else it proves nothing
    with pytest.raises(AssertionError):
        checker(mutated)


def test_mutation_ids_unique():
    names = [m[0] for m in MUTATIONS]
    assert len(names) == len(set(names))
