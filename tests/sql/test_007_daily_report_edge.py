"""Edge-case tests for 007_daily_report.sql (T2.5a; build-plan T2.5a, 2.9, 2.11; ADR-024/025).

build_daily_report and finish_work are *executed* with the PL/pgSQL interpreter of
test_005_record_visit_edge.py / test_006_pings_edge.py (imported, not copied). This module adds what
007 needs: aggregates (count(*), FILTER, sum, min, max, jsonb_agg ... ORDER BY), the window function
lag() over a named WINDOW, sub-selects in FROM, whole-row references (to_jsonb(r)), date::timestamp
and AT TIME ZONE, numeric arithmetic and round(numeric, 1), UPDATE, SELECT ... FOR UPDATE (logged
as a lock), functions without parameters, nested finish_work -> build_daily_report, and a
daily_reports table with the 001 constraints (NOT NULL, report_via enum, FK to profiles,
unique (officer_id, work_date), ON CONFLICT DO NOTHING / DO UPDATE, RETURNING *).

Timestamps are seconds relative to now() = 2026-12-02 12:00 IST, so the IST day 2026-12-02 is
[-43200, +43200). Every behavioural checker also runs on hostile mutations and must fail there.
"""
import datetime
import json
import math
import re
from decimal import ROUND_HALF_UP, Decimal
from functools import lru_cache

import pglast
import pytest
from pglast import ast, enums

from tests.sql import test_005_record_visit_edge as E
from tests.sql import test_006_pings_edge as S6
from tests.sql.sqlutil import MIGRATIONS

SQL_TEXT = (MIGRATIONS / "007_daily_report.sql").read_text(encoding="utf-8")
RUN_SQL = SQL_TEXT

UID, OTHER, ADMIN, SLEEPER, STRANGER = E.UID, E.OTHER, E.ADMIN, E.SLEEPER, S6.STRANGER
TODAY = E.TODAY
YDAY = TODAY - datetime.timedelta(days=1)
TMRW = TODAY + datetime.timedelta(days=1)
DAY_START, DAY_END = -43200.0, 43200.0        # 00:00 IST today / 00:00 IST tomorrow
north = S6.north

B, F = "build_daily_report", "finish_work"
BDR_SIG = ["uuid", "date", "public.report_via"]
SUMMARY_KEYS = ["beat", "distributor_name", "joint_working", "joint_role", "joint_name",
                "checked_in_at", "work_started_at", "work_ended_at", "visits", "orders",
                "order_value", "km", "first_visit_at", "last_visit_at", "visit_list"]
VISIT_KEYS = {"at", "shop_name", "shopkeeper_name", "outcome", "order_value"}
REPORT_COLS = {"id", "officer_id", "work_date", "summary", "sent_via", "sent_at", "read_at"}
AGGS = {"count", "sum", "min", "max", "jsonb_agg", "avg"}
SECRETS = ("v1.SECRETENC.x", "ef" * 32, "visit-audio/secret.webm", "SECRET NOTES", "Secret reason")


# ---------------------------------------------------------------- compile (functions without params)

@lru_cache(maxsize=None)
def _compile(sql, name):
    st = next(s for s in pglast.split(sql) if f"create function public.{name}(" in s)
    tree = pglast.parse_plpgsql(st)[0]["PLpgSQL_function"]
    cf = E._funcs(sql)[name]
    ins = (enums.FunctionParameterMode.FUNC_PARAM_IN, enums.FunctionParameterMode.FUNC_PARAM_DEFAULT)
    params = [p.name for p in cf.parameters or () if p.mode in ins]
    return tree["datums"], tree["action"], params, bool(cf.returnType.setof)


def _tree_queries(sql, name):
    datums, action, _, _ = _compile(sql, name)
    return [(e.get("parseMode"), e["query"]) for e in E._tree_nodes([datums, action], "PLpgSQL_expr")]


def _interval(text):
    parts = re.findall(r"(\d+)\s*(second|seconds|minute|minutes|hour|hours|day|days)", text)
    if not parts or re.sub(r"(\d+)\s*[a-z]+", "", text).strip():
        raise E.Unsupported(f"interval {text!r}")
    return sum(int(n) * {"s": 1, "m": 60, "h": 3600, "d": 86400}[u[0]] for n, u in parts)


# ---------------------------------------------------------------- interpreter extension

class Interp7(S6.Interp6):
    def __init__(self, sql, name, db, uid, calls=None):   # not super(): E._compile needs parameters
        self.datums, self.action, self.params, self.setof = _compile(sql, name)
        self.dnames = [next(iter(d.values())).get("refname") for d in self.datums]
        self.uniques = dict(E.UNIQUES)
        self.db, self.uid, self.sql, self.name = db, uid, sql, name
        self.err, self.out, self.rowcount = None, [], 0
        self.calls = calls if calls is not None else []

    # ---- values
    def _cast(self, a, tn):
        t = E._typ(tn)
        if a is None:
            return None
        if t == "interval":
            return _interval(a)
        if t == "timestamp":
            if isinstance(a, datetime.date) and not isinstance(a, datetime.datetime):
                return datetime.datetime(a.year, a.month, a.day)
            raise E.Unsupported("timestamp cast")
        if t == "numeric":
            if isinstance(a, float):
                return Decimal(format(a, ".15g"))          # float8 -> numeric keeps 15 digits
            return Decimal(a) if isinstance(a, int) else Decimal(str(a))
        if t == "int4":
            return int(a)
        if t == "jsonb":
            return E.to_jsonb(E.RawJSON(a)) if isinstance(a, str) else a
        if t == "public.report_via":
            if a not in ("finish", "auto"):
                raise E.SqlError("22P02", f"invalid input value for enum report_via: {a!r}")
            return a
        return super()._cast(a, tn)

    def _aexpr(self, n, env):
        op = n.name[-1].sval if n.name else None
        if n.kind == E.K.AEXPR_OP and n.lexpr is not None and op in ("+", "-", "*", "/", "<", ">", "<=",
                                                                     ">=", "=", "<>"):
            lv, r = self.ev(n.lexpr, env), self.ev(n.rexpr, env)
            if lv is None or r is None:
                return None
            if isinstance(lv, Decimal) and isinstance(r, float):
                r = Decimal(repr(r))
            elif isinstance(r, Decimal) and isinstance(lv, float):
                lv = Decimal(repr(lv))
            if op == "/" and isinstance(lv, int) and isinstance(r, int):
                if r == 0:
                    raise E.SqlError("22012", "division by zero")
                return int(lv / r)
            if op == "/" and r == 0:
                raise E.SqlError("22012", "division by zero")
            return {"+": lambda: lv + r, "-": lambda: lv - r, "*": lambda: lv * r, "/": lambda: lv / r,
                    "<": lambda: lv < r, ">": lambda: lv > r, "<=": lambda: lv <= r, ">=": lambda: lv >= r,
                    "=": lambda: lv == r, "<>": lambda: lv != r}[op]()
        return super()._aexpr(n, env)

    def ev(self, n, env):
        if isinstance(n, ast.ColumnRef) and len(n.fields) == 2 and isinstance(n.fields[1], ast.A_Star):
            alias = n.fields[0].sval
            if alias in env and isinstance(env[alias], dict):
                return dict(env[alias])
        return super().ev(n, env)

    def _call(self, n, env):
        name = E._fn(n)
        name = name[len("pg_catalog."):] if name.startswith("pg_catalog.") else name
        if n.over is not None:
            return self._window(name, n, env)
        if name in AGGS:
            return self._agg(name, n, env)
        if name == "timezone":
            zone, v = (self.ev(a, env) for a in n.args)
            if zone != "UTC" or not isinstance(v, datetime.datetime):
                raise E.Unsupported("timezone")
            return (v.replace(tzinfo=datetime.timezone.utc) - E.NOW).total_seconds()
        if name == "round":
            args = [self.ev(a, env) for a in n.args]
            if any(a is None for a in args):
                return None
            x, digits = (args + [0])[:2]
            if not isinstance(x, Decimal):
                raise E.Unsupported("round of a non-numeric")
            return x.quantize(Decimal(1).scaleb(-digits), rounding=ROUND_HALF_UP)
        if name == "to_jsonb":
            v = self.ev(n.args[0], env)
            return _jsonb(v)
        if name == "public.build_daily_report":
            args = [self.ev(a, env) for a in n.args]
            if len(args) == 3 and args[2] is not None:
                args[2] = self._cast(args[2], E._pexpr("1::public.report_via").typeName)
            sub = Interp7(self.sql, B, self.db, self.uid, self.calls)
            self.calls.append(dict(zip(sub.params, args)))
            return sub.execute(dict(zip(sub.params, args)))
        return super()._call(n, env)

    def _agg(self, name, n, env):
        if "__group" not in env or n.agg_distinct:
            raise E.Unsupported(f"aggregate {name} outside an aggregated select")
        base = {k: v for k, v in env.items() if k != "__group"}
        rows = env["__group"]
        if n.agg_filter is not None:
            rows = [r for r in rows if self.ev(n.agg_filter, {**base, **r}) is True]
        if n.agg_order:
            rows = self._sorted(rows, n.agg_order, base)
        if name == "count" and n.agg_star:
            return len(rows)
        vals = [self.ev(n.args[0], {**base, **r}) for r in rows]
        if name == "jsonb_agg":
            return [E.JNULL if v is None else v for v in vals] if rows else None
        vals = [v for v in vals if v is not None]
        if name == "count":
            return len(vals)
        if not vals:
            return None
        if name == "sum":
            return sum(vals[1:], vals[0])
        if name == "min":
            return min(vals)
        if name == "max":
            return max(vals)
        raise E.Unsupported(name)

    def _window(self, name, n, env):
        if name != "lag":
            raise E.Unsupported(f"window function {name}")
        wd = n.over
        if wd.name and not wd.orderClause and not wd.partitionClause:
            wd = env["__windows"][wd.name]
        if wd.frameOptions != 1058 and not (wd.frameOptions & 1):
            raise E.Unsupported("window frame")
        rows, cur = env["__rows"], env["__rowid"]
        me = next(r for r in rows if r["__rowid"] == cur)
        part = [r for r in rows if all(self.ev(p, {**env, **r}) == self.ev(p, {**env, **me})
                                       for p in wd.partitionClause or ())]
        order = self._sorted(part, wd.orderClause, env)
        pos = next(i for i, r in enumerate(order) if r["__rowid"] == cur)
        k = self.ev(n.args[1], env) if len(n.args) > 1 else 1
        if not 0 <= pos - k < len(order):
            return self.ev(n.args[2], env) if len(n.args) > 2 else None
        return self.ev(n.args[0], {**env, **order[pos - k]})

    def _sorted(self, rows, sortby, env):
        for sb in reversed(sortby or ()):
            if sb.sortby_nulls != enums.SortByNulls.SORTBY_NULLS_DEFAULT or sb.useOp:
                raise E.Unsupported("sort options")
            desc = sb.sortby_dir == enums.SortByDir.SORTBY_DESC
            keyed = [(self.ev(sb.node, {**env, **r}), r) for r in rows]
            nn = sorted([k for k in keyed if k[0] is not None], key=lambda k: k[0], reverse=desc)
            nl = [k for k in keyed if k[0] is None]
            rows = [r for _, r in (nl + nn if desc else nn + nl)]
        return rows

    # ---- queries
    def _from_item(self, item, env):
        if isinstance(item, ast.RangeSubselect):
            sub = item.subquery
            names = [t.name or (t.val.fields[-1].sval if isinstance(t.val, ast.ColumnRef) else "?column?")
                     for t in sub.targetList]
            a = item.alias.aliasname
            return [{**{f"{a}.{c}": v for c, v in zip(names, vals)}, **dict(zip(names, vals))}
                    for vals in self.select(sub, env)]
        out = super()._from_item(item, env)
        if isinstance(item, ast.RangeVar):
            alias = item.alias.aliasname if item.alias else item.relname
            for b in out:
                b[alias] = dict(b["__star"])     # whole-row reference, e.g. to_jsonb(r)
        return out

    def select(self, s, env):
        if not isinstance(s, ast.SelectStmt) or s.intoClause is not None or s.groupClause \
                or s.havingClause or s.distinctClause or s.valuesLists or s.op != enums.SetOperation.SETOP_NONE:
            raise E.Unsupported("select shape")
        rows = [{}]
        for item in s.fromClause or ():
            items = self._from_item(item, env)
            rows = [{**a, **b} for a in rows for b in items]
        if s.whereClause is not None:
            rows = [r for r in rows if self.ev(s.whereClause, {**env, **r}) is True]
        for lc in s.lockingClause or ():
            rels = [i for i in s.fromClause if isinstance(i, ast.RangeVar)]
            for rv in rels:
                alias = rv.alias.aliasname if rv.alias else rv.relname
                self.db.log.append(("lock", f"{rv.schemaname}.{rv.relname}", None,
                                    {"strength": lc.strength.name, "ids": [r.get(f"{alias}.id") for r in rows]}))
        has_agg = any(isinstance(x, ast.FuncCall) and x.over is None
                      and E._fn(x).split(".")[-1] in AGGS for x in E._walk(list(s.targetList)))
        if has_agg:
            if s.sortClause or s.limitCount is not None or s.windowClause:
                raise E.Unsupported("aggregate with sort/limit/window")
            g = {**env, "__group": rows}
            return [[self.ev(t.val, g) for t in s.targetList]]
        rows = self._sorted(rows, s.sortClause, env)
        if s.limitCount is not None:
            rows = rows[:self.ev(s.limitCount, env)]
        for i, r in enumerate(rows):
            r["__rowid"] = i
        windows = {w.name: w for w in s.windowClause or ()}
        out = []
        for r in rows:
            renv = {**env, **r, "__rows": rows, "__windows": windows}
            vals = []
            for t in s.targetList:
                v = t.val
                if isinstance(v, ast.ColumnRef) and isinstance(v.fields[-1], ast.A_Star) and len(v.fields) == 1:
                    vals.append(dict(r["__star"]))
                else:
                    vals.append(self.ev(v, renv))
            out.append(vals)
        return out

    def _insert_report(self, s, env):
        table = "public.daily_reports"
        hook = self.db.hooks.pop(table, None)
        if hook:
            hook(self.db)
        cols = [c.name for c in s.cols]
        if set(cols) - REPORT_COLS:
            raise E.SqlError("42703", f"unknown columns {set(cols) - REPORT_COLS}")
        (vals,) = s.selectStmt.valuesLists
        row = {c: None for c in REPORT_COLS}
        row.update(id=E._new_id(), sent_at=0.0)
        row.update({c: self.ev(v, env) for c, v in zip(cols, vals)})
        for c in ("id", "officer_id", "work_date", "summary", "sent_via", "sent_at"):
            if row[c] is None:
                raise E.SqlError("23502", f"null value in column {c}")
        if row["sent_via"] not in ("finish", "auto"):
            raise E.SqlError("22P02", "invalid input value for enum report_via")
        if not any(p["id"] == row["officer_id"] for p in self.db.t["public.profiles"]):
            raise E.SqlError("23503", "daily_reports_officer_id_fkey")
        target = row
        hit = next((r for r in self.db.t[table] if (r["officer_id"], r["work_date"]) ==
                    (row["officer_id"], row["work_date"])), None)
        if hit is not None:
            oc = s.onConflictClause
            if oc is None or (oc.infer is not None and
                              [e.name for e in oc.infer.indexElems] != ["officer_id", "work_date"]):
                raise E.SqlError("23505", 'duplicate key value violates unique constraint '
                                          '"daily_reports_officer_id_work_date_key"')
            if oc.action == enums.OnConflictAction.ONCONFLICT_NOTHING:
                return []
            cenv = {**env, **{f"excluded.{c}": v for c, v in row.items()}, **hit,
                    **{f"daily_reports.{c}": v for c, v in hit.items()}}
            if oc.whereClause is not None and self.ev(oc.whereClause, cenv) is not True:
                return []
            before = dict(hit)
            hit.update({t.name: self.ev(t.val, cenv) for t in oc.targetList})
            self.db.log.append(("update", table, before, dict(hit)))
            target = hit
        else:
            self.db.t[table].append(row)
            self.db.log.append(("insert", table, None, dict(row)))
        rc = s.returningClause
        if rc is None:
            return [[]]
        if len(rc.exprs) == 1 and isinstance(rc.exprs[0].val, ast.ColumnRef) \
                and isinstance(rc.exprs[0].val.fields[-1], ast.A_Star):
            return [[dict(target)]]
        return [[self.ev(t.val, {**env, **target}) for t in rc.exprs]]

    def _update(self, s, env):
        if s.fromClause or s.returningClause:
            raise E.Unsupported("update shape")
        table = f"{s.relation.schemaname}.{s.relation.relname}"
        if not s.relation.schemaname:
            raise E.Unsupported("unqualified update target")
        alias = s.relation.alias.aliasname if s.relation.alias else s.relation.relname

        def bind(r):
            return {**env, **r, **{f"{alias}.{c}": v for c, v in r.items()}}
        hits = [r for r in self.db.t[table] if s.whereClause is None or self.ev(s.whereClause, bind(r)) is True]
        for r in hits:
            new = {t.name: self.ev(t.val, bind(r)) for t in s.targetList}
            before = dict(r)
            r.update(new)
            self.db.log.append(("update", table, before, dict(r)))
        return [[] for _ in hits]

    def s_return(self, st, env):
        if st.get("expr"):
            return super().s_return(st, env)
        # `return v_var;` -- libpg_query's JSON drops retvarno, so read the variable from the source line
        line = E._body(self.sql, self.name).splitlines()[st["lineno"] - 1]
        m = re.fullmatch(r"\s*return\s+(\w+)\s*;\s*", line, re.I)
        if not m or m.group(1) not in env:
            raise E.Unsupported(f"return without expression: {line!r}")
        raise E._Return(env[m.group(1)])

    def s_execsql(self, st, env):
        s = E._pstmt(E._q(st["sqlstmt"]))
        if isinstance(s, ast.SelectStmt):
            rows = self.select(s, env)
        elif isinstance(s, ast.InsertStmt) and s.relation.relname == "daily_reports":
            if s.relation.schemaname != "public":
                raise E.Unsupported("unqualified insert target")
            rows = self._insert_report(s, env)
        elif isinstance(s, ast.InsertStmt):
            rows = self.insert(s, env)
        elif isinstance(s, ast.UpdateStmt):
            rows = self._update(s, env)
        else:
            raise E.Unsupported(type(s).__name__)
        if st.get("into"):
            tgt = st["target"]
            if "PLpgSQL_row" not in tgt:
                raise E.Unsupported("into target")
            self._into(tgt, rows, env)
        self.rowcount = len(rows)
        env["found"] = bool(rows)


def _jsonb(v):
    """to_jsonb: a deep copy; dates become ISO text, numerics stay exact."""
    if isinstance(v, dict):
        return {k: _jsonb(x) for k, x in v.items()}
    if isinstance(v, list):
        return [_jsonb(x) for x in v]
    if isinstance(v, datetime.date):
        return v.isoformat()
    return v


def _jdefault(v):
    if isinstance(v, Decimal):
        return float(v)
    if isinstance(v, (datetime.date, datetime.datetime)):
        return v.isoformat()
    if v is E.JNULL:
        return None
    raise TypeError(type(v))


def call(db, fn, sql, uid, inputs, calls=None):
    snap = db.snap()
    start = len(db.log)
    try:
        value = Interp7(sql, fn, db, uid, calls).execute(dict(inputs))
    except E.SqlError as e:
        db.restore(snap)
        return E.Result(error=e.message, sqlstate=e.sqlstate)
    return E.Result(value=value, log=db.log[start:])


# ---------------------------------------------------------------- world

def vid(n):
    """Deterministic visit id; a higher n sorts later."""
    return f"00000000-0000-4000-8000-{n:012d}"


class W:
    def __init__(self, today=True, **att):
        self.db = E.DB()
        self.db.t["public.daily_reports"] = []
        for uid, name in E.NAMES.items():
            self.db.t["public.profiles"].append({"id": uid, "full_name": name,
                                                 "role": "admin" if uid == ADMIN else "officer",
                                                 "active": uid != SLEEPER})
        self.att = {}
        self.attend(UID, YDAY, started=-90000.0)          # yesterday, never finished
        if today:
            self.attend(UID, TODAY, **att)
        self.attend(OTHER, TODAY)
        self.calls = []
        self._pid = 0

    def attend(self, uid, day=TODAY, started=-3600.0, ended=None, joint=None, checked=-4000.0):
        row = {"id": E._new_id(), "officer_id": uid, "work_date": day, "beat": "Beat 7",
               "distributor_name": "Gupta Traders", "joint_working": joint is not None,
               "joint_role": joint[0] if joint else None, "joint_name": joint[1] if joint else None,
               "checked_in_at": checked, "checkin_lat": 28.6, "checkin_lng": 77.2,
               "work_started_at": started, "work_ended_at": ended}
        self.db.t["public.attendance"].append(row)
        self.att[(uid, day)] = row["id"]
        return row

    def arow(self, uid=UID, day=TODAY):
        return next(a for a in self.db.t["public.attendance"] if a["id"] == self.att[(uid, day)])

    def shop(self, name="Sharma Tea Stall", keeper="R. Sharma"):
        row = {"id": E._new_id(), "name": name, "shopkeeper_name": keeper, "area": "Sector 9",
               "lat": 28.61, "lng": 77.21, "phone_enc": SECRETS[0], "phone_hash": SECRETS[1],
               "created_by": UID, "created_at": -86400.0}
        self.db.t["public.shops"].append(row)
        return row["id"]

    def visit(self, at, uid=UID, day=TODAY, outcome="order", value=Decimal("100.00"), shop=None, id=None):
        row = {"id": id or E._new_id(), "attendance_id": self.att[(uid, day)], "client_key": E._new_id(),
               "shop_id": shop or self.shop(), "officer_id": uid, "audio_path": SECRETS[2],
               "outcome": outcome, "order_notes": SECRETS[3] if outcome == "order" else None,
               "order_value": value, "not_converted_reason": SECRETS[4] if outcome != "order" else None,
               "lat": 28.61, "lng": 77.21, "created_at": float(at)}
        self.db.t["public.visits"].append(row)
        return row

    def ping(self, t, m=0.0, acc=10.0, uid=UID, source="web", lat="north"):
        self._pid += 1
        self.db.t["public.location_pings"].append({
            "id": self._pid, "officer_id": uid, "lat": north(m) if lat == "north" else lat,
            "lng": S6.LNG, "accuracy_m": acc, "recorded_at": float(t), "source": source})

    def build(self, day=TODAY, via="auto", officer=UID, sql=RUN_SQL):
        return call(self.db, B, sql, None, {"p_officer": officer, "p_date": day, "p_via": via}, self.calls)

    def finish(self, uid=UID, sql=RUN_SQL):
        return call(self.db, F, sql, uid, {}, self.calls)

    def reports(self, uid=UID, day=TODAY):
        return [r for r in self.db.t["public.daily_reports"] if r["officer_id"] == uid and r["work_date"] == day]


def summary(r):
    assert r.ok, r
    return r.value["summary"]


def km(pings, sql=RUN_SQL, day=TODAY, world=None):
    """km of a fresh world with `pings` = [(t, metres north, acc?, source?, uid?)]."""
    w = world or W()
    for p in pings:
        w.ping(*p) if isinstance(p, tuple) else w.ping(**p)
    return summary(w.build(day=day, sql=sql))["km"]


def writes(r):
    return [e for e in r.log if e[0] in ("insert", "update")]


# ================================================================ behavioural checkers

def check_summary_shape(sql):
    w = W(joint=("TSM", "K. Iyer"), started=-3600.0, checked=-4000.0)
    w.visit(-3000, value=Decimal("1500.00"))
    w.ping(-600, 0)
    w.ping(-540, 500)
    r = w.build(sql=sql)
    assert r.ok, r
    rep = r.value
    assert set(rep) == REPORT_COLS
    assert rep["officer_id"] == UID and rep["work_date"] == TODAY.isoformat() and rep["sent_via"] == "auto"
    assert rep["read_at"] is None
    s = rep["summary"]
    assert set(s) == set(SUMMARY_KEYS)
    assert (s["beat"], s["distributor_name"]) == ("Beat 7", "Gupta Traders")
    assert (s["joint_working"], s["joint_role"], s["joint_name"]) == (True, "TSM", "K. Iyer")
    assert (s["checked_in_at"], s["work_started_at"], s["work_ended_at"]) == (-4000.0, -3600.0, None)
    assert isinstance(s["joint_working"], bool)
    for k in ("visits", "orders"):
        assert type(s[k]) is int, k
    for k in ("order_value", "km"):
        assert isinstance(s[k], (int, Decimal)) and not isinstance(s[k], bool), k
    assert (s["visits"], s["orders"], s["order_value"], s["km"]) == (1, 1, Decimal("1500"), Decimal("0.5"))
    assert s["first_visit_at"] == s["last_visit_at"] == -3000.0
    assert isinstance(s["visit_list"], list) and set(s["visit_list"][0]) == VISIT_KEYS
    # not joint working: the three joint fields are false / null / null
    s = summary(W().build(sql=sql))
    assert (s["joint_working"], s["joint_role"], s["joint_name"]) == (False, None, None)


def check_zero_day(sql):
    s = summary(W().build(sql=sql))
    assert (s["visits"], s["orders"], s["order_value"], s["km"]) == (0, 0, 0, 0)
    assert type(s["visits"]) is int and type(s["orders"]) is int
    assert s["order_value"] is not None and s["km"] is not None
    assert s["first_visit_at"] is None and s["last_visit_at"] is None
    assert s["visit_list"] == []


def _scope_world():
    w = W()
    w.attend(UID, TMRW, started=None)
    w.visit(-3000, value=Decimal("1500.00"))
    w.visit(-2000, outcome="not_converted", value=Decimal("50.00"))    # value on a non-order
    w.visit(-1000, value=None)                                          # order without a value
    w.visit(DAY_END - 60, value=Decimal("250.50"))                      # 23:59 IST
    w.visit(DAY_END + 60, day=TMRW, value=Decimal("999.00"))            # 00:01 IST next day
    w.visit(DAY_START - 60, day=YDAY, value=Decimal("777.00"))          # 23:59 IST yesterday
    w.visit(-1500, uid=OTHER, value=Decimal("333.00"))                  # another officer
    return w


def check_visit_scope(sql):
    w = _scope_world()
    s = summary(w.build(sql=sql))
    assert (s["visits"], s["orders"], s["order_value"]) == (4, 3, Decimal("1750.50")), s
    assert (s["first_visit_at"], s["last_visit_at"]) == (-3000.0, DAY_END - 60)
    s = summary(w.build(day=TMRW, sql=sql))
    assert (s["visits"], s["orders"], s["order_value"]) == (1, 1, Decimal("999.00"))
    assert s["first_visit_at"] == s["last_visit_at"] == DAY_END + 60
    s = summary(w.build(day=YDAY, sql=sql))
    assert (s["visits"], s["orders"], s["order_value"]) == (1, 1, Decimal("777.00"))
    s = summary(w.build(officer=OTHER, sql=sql))
    assert (s["visits"], s["orders"], s["order_value"]) == (1, 1, Decimal("333.00"))


def check_order_value_nulls(sql):
    w = W()
    w.visit(-300, value=None)
    w.visit(-200, outcome="not_converted", value=Decimal("40.00"))
    s = summary(w.build(sql=sql))
    assert (s["visits"], s["orders"], s["order_value"]) == (2, 1, 0), s
    assert s["order_value"] is not None


def check_first_last(sql):
    w = W()
    for t in (-100, -3000, -50, -2000):
        w.visit(t)
    s = summary(w.build(sql=sql))
    assert (s["first_visit_at"], s["last_visit_at"]) == (-3000.0, -50.0)


def check_visit_list(sql):
    w = W()
    a = w.shop("Alpha Store", "A. Keeper")
    b = w.shop("Beta Mart", "B. Keeper")
    # inserted out of time order; ids sort opposite to time; two visits share a timestamp
    w.visit(-100, shop=a, value=Decimal("10.00"), id=vid(1))
    w.visit(-300, shop=b, outcome="not_converted", value=None, id=vid(5))
    w.visit(-200, shop=a, value=None, id=vid(4))
    w.visit(-200, shop=b, value=Decimal("20.00"), id=vid(3))
    w.visit(-400, uid=OTHER, shop=a, id=vid(9))
    s = summary(w.build(sql=sql))
    vl = s["visit_list"]
    assert [set(v) for v in vl] == [VISIT_KEYS] * 4, vl
    assert [(v["at"], v["shop_name"], v["shopkeeper_name"], v["outcome"], v["order_value"]) for v in vl] == [
        (-300.0, "Beta Mart", "B. Keeper", "not_converted", None),
        (-200.0, "Beta Mart", "B. Keeper", "order", Decimal("20.00")),   # vid(3) < vid(4)
        (-200.0, "Alpha Store", "A. Keeper", "order", None),
        (-100.0, "Alpha Store", "A. Keeper", "order", Decimal("10.00")),
    ], vl


def check_no_secrets(sql):
    w = W()
    w.visit(-300)
    w.visit(-200, outcome="not_converted", value=None)
    r = w.build(sql=sql)
    text = json.dumps(r.value, default=_jdefault)
    for secret in SECRETS:
        assert secret not in text, secret
    for v in summary(r)["visit_list"]:
        assert not {"phone_enc", "phone_hash", "audio_path", "order_notes", "lat", "lng", "id",
                    "client_key", "not_converted_reason"} & set(v)


def check_km_basic(sql):
    assert km([(-600, 0), (-540, 500), (-480, 1200)], sql) == Decimal("1.2")
    assert km([], sql) == 0
    assert km([(-600, 700)], sql) == 0                       # one ping: no step
    assert km([(-600, 0), (-540, 0)], sql) == Decimal("0.0")


def check_km_any_source(sql):
    pings = [dict(t=-600, m=0), dict(t=-540, m=600, source="app"), dict(t=-480, m=0)]
    assert km(pings, sql) == Decimal("1.2")
    pings = [dict(t=-600, m=0, source="app"), dict(t=-540, m=600), dict(t=-480, m=0, source="app")]
    assert km(pings, sql) == Decimal("1.2")


def check_km_accuracy(sql):
    def trip(acc):
        return km([dict(t=-600, m=0), dict(t=-540, m=2000, acc=acc), dict(t=-480, m=0)], sql)
    assert trip(100.0) == Decimal("4.0")
    assert trip(99.5) == Decimal("4.0")
    assert trip(100.5) == Decimal("0.0")       # excluded: the step skips it (0 m to 0 m)
    assert trip(101.0) == Decimal("0.0")
    assert trip(150.0) == Decimal("0.0")
    assert trip(None) == Decimal("0.0")        # NULL accuracy is not <= 100


def check_km_gap(sql):
    assert km([(-900, 0), (-600, 1000)], sql) == Decimal("1.0")          # exactly 300 s
    assert km([(-900.001, 0), (-600, 1000)], sql) == Decimal("0.0")      # 300.001 s
    assert km([(-901, 0), (-600, 1000)], sql) == Decimal("0.0")
    assert km([(-899, 0), (-600, 1000)], sql) == Decimal("1.0")
    # a gap drops only that step; the steps after it count again
    assert km([(-1500, 0), (-1000, 5000), (-940, 5300), (-880, 5600)], sql) == Decimal("0.6")


def check_km_ist_day(sql):
    assert km([(DAY_START, 0), (DAY_START + 60, 500)], sql) == Decimal("0.5")
    assert km([(DAY_START - 0.001, 0), (DAY_START + 60, 500)], sql) == 0
    # yesterday's last ping 30 s before midnight does not join today's route
    assert km([(DAY_START - 30, 50000), (DAY_START, 0), (DAY_START + 60, 500)], sql) == Decimal("0.5")
    assert km([(DAY_END - 120, 0), (DAY_END - 60, 500)], sql) == Decimal("0.5")
    assert km([(DAY_END - 60, 0), (DAY_END, 500)], sql) == 0
    assert km([(DAY_END - 60, 0), (DAY_END - 0.001, 500)], sql) == Decimal("0.5")
    # those yesterday pings belong to yesterday's report
    w = W()
    w.ping(DAY_START - 90, 0)
    w.ping(DAY_START - 30, 400)
    w.ping(DAY_START + 30, 50000)
    assert summary(w.build(day=YDAY, sql=sql))["km"] == Decimal("0.4")
    assert summary(w.build(sql=sql))["km"] == 0


def check_km_own_officer(sql):
    w = W()
    w.ping(-600, 0)
    w.ping(-570, 90000, uid=OTHER)
    w.ping(-540, 300)
    w.ping(-510, 0, uid=OTHER)
    assert summary(w.build(sql=sql))["km"] == Decimal("0.3")


def check_km_time_order(sql):
    w = W()
    w.ping(-480, 0)          # ids do not follow time
    w.ping(-600, 0)
    w.ping(-540, 1000)
    assert summary(w.build(sql=sql))["km"] == Decimal("2.0")


def check_km_rounding(sql):
    for metres, want in ((1249, "1.2"), (1251, "1.3"), (49, "0.0"), (51, "0.1"), (12345, "12.3")):
        got = km([(-600, 0), (-540, metres)], sql)
        assert got == Decimal(want) and got.as_tuple().exponent == -1, (metres, got)
    # the sum is rounded once, not every step
    got = km([(-600, 0), (-540, 140), (-480, 280), (-420, 420)], sql)
    assert got == Decimal("0.4"), got


def check_km_null_coordinates(sql):
    w = W()
    w.ping(-600, 0)
    w.ping(-540, lat=None)
    w.ping(-480, 500)
    w.ping(-420, 1000)
    v = summary(w.build(sql=sql))["km"]
    assert v == Decimal("0.5") and not Decimal(v).is_nan() and math.isfinite(float(v)), v


def check_no_attendance(sql):
    w = W(today=False)
    r = w.build(sql=sql)
    assert (r.error, r.sqlstate) == ("no_attendance", "P0001"), r
    assert w.db.t["public.daily_reports"] == []
    r = w.build(officer=STRANGER, sql=sql)
    assert r.error == "no_attendance"


def check_build_idempotent(sql):
    w = W()
    w.visit(-300)
    first = w.build(via="finish", sql=sql)
    assert first.ok and first.value["sent_via"] == "finish"
    w.visit(-100)                                     # later data does not rewrite the stored report
    again = w.build(via="auto", sql=sql)
    assert again.ok, again
    assert again.value == first.value
    assert writes(again) == []
    assert len(w.reports()) == 1 and w.reports()[0]["sent_via"] == "finish"
    assert summary(again)["visits"] == 1
    # auto first, then finish
    w = W()
    a = w.build(via="auto", sql=sql)
    f = w.build(via="finish", sql=sql)
    assert a.ok and f.ok and f.value == a.value and f.value["sent_via"] == "auto"
    assert len(w.reports()) == 1
    # another officer's / another day's report is independent
    assert w.build(officer=OTHER, sql=sql).value["officer_id"] == OTHER
    assert len(w.db.t["public.daily_reports"]) == 2


def check_build_race(sql):
    """A concurrent session commits the report between our reads and our insert."""
    w = W()
    theirs = {"id": E._new_id(), "officer_id": UID, "work_date": TODAY, "summary": {"by": "other session"},
              "sent_via": "auto", "sent_at": -5.0, "read_at": None}
    w.db.hooks["public.daily_reports"] = lambda db: db.ext_insert("public.daily_reports", dict(theirs))
    r = w.build(via="finish", sql=sql)
    assert r.ok, r
    assert r.value == _jsonb(theirs)
    assert len(w.reports()) == 1
    # the same race inside finish_work: no error, the existing row comes back, the day is ended
    w = W()
    w.db.hooks["public.daily_reports"] = lambda db: db.ext_insert("public.daily_reports", dict(theirs))
    r = w.finish(sql=sql)
    assert r.ok and r.value == _jsonb(theirs), r
    assert w.arow()["work_ended_at"] == 0.0 and len(w.reports()) == 1


def check_finish_basic(sql):
    w = W()
    w.visit(-300)
    w.ping(-600, 0)
    w.ping(-540, 800)
    y_before, o_before = dict(w.arow(UID, YDAY)), dict(w.arow(OTHER, TODAY))
    r = w.finish(sql=sql)
    assert r.ok, r
    assert r.value["sent_via"] == "finish" and r.value["officer_id"] == UID and r.value["work_date"] == TODAY.isoformat()
    s = r.value["summary"]
    assert s["work_ended_at"] == 0.0, "the report must see the end time set in the same call"
    assert (s["visits"], s["km"]) == (1, Decimal("0.8"))
    assert w.arow()["work_ended_at"] == 0.0
    assert w.arow(UID, YDAY) == y_before and w.arow(OTHER, TODAY) == o_before
    assert len(w.reports()) == 1 and w.db.t["public.daily_reports"] == w.reports()
    assert w.calls == [{"p_officer": UID, "p_date": TODAY, "p_via": "finish"}]
    upd = [e for e in r.log if e[0] == "update"]
    assert len(upd) == 1 and upd[0][1] == "public.attendance"
    assert {k for k in upd[0][3] if upd[0][3][k] != upd[0][2][k]} == {"work_ended_at"}


def check_finish_locks(sql):
    w = W()
    r = w.finish(sql=sql)
    assert r.ok, r
    kinds = [(e[0], e[1]) for e in r.log]
    assert kinds[0] == ("lock", "public.attendance"), kinds
    assert r.log[0][3] == {"strength": "LCS_FORUPDATE", "ids": [w.att[(UID, TODAY)]]}
    assert kinds.index(("update", "public.attendance")) > 0
    assert kinds.index(("insert", "public.daily_reports")) > 0


def check_finish_twice(sql):
    w = W()
    first = w.finish(sql=sql)
    assert first.ok
    second = w.finish(sql=sql)
    assert second.ok, second
    assert second.value == first.value
    assert writes(second) == [], writes(second)
    assert w.arow()["work_ended_at"] == 0.0 and len(w.reports()) == 1
    third = w.build(via="auto", sql=sql)
    assert third.value == first.value and third.value["sent_via"] == "finish"
    assert len(w.db.t["public.daily_reports"]) == 1


def check_auto_then_finish(sql):
    w = W()
    auto = w.build(via="auto", sql=sql)
    assert auto.ok
    f = w.finish(sql=sql)
    assert f.ok, f
    assert f.value == auto.value and f.value["sent_via"] == "auto"
    assert w.arow()["work_ended_at"] == 0.0
    again = w.finish(sql=sql)
    assert again.value == auto.value and writes(again) == []
    assert len(w.reports()) == 1


def check_finish_ended_with_report(sql):
    w = W(ended=-60.0)
    built = w.build(via="auto", sql=sql)
    r = w.finish(sql=sql)
    assert r.ok and r.value == built.value, r
    assert writes(r) == [] and w.arow()["work_ended_at"] == -60.0


def check_day_finished(sql):
    w = W(ended=-60.0)
    before = [dict(a) for a in w.db.t["public.attendance"]]
    r = w.finish(sql=sql)
    assert (r.error, r.sqlstate) == ("day_finished", "P0001"), r
    assert w.db.t["public.daily_reports"] == [] and w.db.t["public.attendance"] == before


def check_not_officer(sql):
    for uid in (SLEEPER, ADMIN, None, STRANGER):
        w = W()
        for u in (SLEEPER, ADMIN):
            w.attend(u)
        before = [dict(a) for a in w.db.t["public.attendance"]]
        r = w.finish(uid=uid, sql=sql)
        assert (r.error, r.sqlstate) == ("not_officer", "P0001"), (uid, r)
        assert w.db.t["public.daily_reports"] == [] and w.db.t["public.attendance"] == before
        assert w.calls == []


def check_not_started(sql):
    cases = [W(today=False),                       # only yesterday's (open, started) day
             W(started=None),                      # checked in, not started
             W(started=None, ended=-10.0)]         # corrupt: ended without a start
    for w in cases:
        before = [dict(a) for a in w.db.t["public.attendance"]]
        r = w.finish(sql=sql)
        assert (r.error, r.sqlstate) == ("not_started", "P0001"), r
        assert w.db.t["public.daily_reports"] == [] and w.db.t["public.attendance"] == before
        assert w.calls == []


BEHAVIOUR = [check_summary_shape, check_zero_day, check_visit_scope, check_order_value_nulls, check_first_last,
             check_visit_list, check_no_secrets, check_km_basic, check_km_any_source, check_km_accuracy,
             check_km_gap, check_km_ist_day, check_km_own_officer, check_km_time_order, check_km_rounding,
             check_km_null_coordinates, check_no_attendance, check_build_idempotent, check_build_race,
             check_finish_basic, check_finish_locks, check_finish_twice, check_auto_then_finish,
             check_finish_ended_with_report, check_day_finished, check_not_officer, check_not_started]


# ================================================================ static checkers

def _create_sig(f):
    ins = (enums.FunctionParameterMode.FUNC_PARAM_IN, enums.FunctionParameterMode.FUNC_PARAM_DEFAULT)
    return [E._typ(p.argType) for p in f.parameters or () if p.mode in ins]


def check_signatures(sql):
    fs = E._funcs(sql)
    assert set(fs) == {B, F}
    assert [p.name for p in fs[B].parameters] == ["p_officer", "p_date", "p_via"]
    assert _create_sig(fs[B]) == BDR_SIG
    assert not fs[F].parameters, "finish_work takes no parameters (the officer is auth.uid())"
    for f in fs.values():
        assert E._typ(f.returnType) == "jsonb" and not f.returnType.setof
        assert E._opt(f, "security").arg.boolval is True
        assert E._opt(f, "language").arg.sval == "plpgsql"
        sp = E._opt(f, "set")
        assert sp is not None and sp.arg.name == "search_path" and sp.arg.args[0].val.sval == ""


def _fn_sig(objwithargs):
    return [E._typ(a) for a in objwithargs.objargs or ()]


def _grants(sql, fn):
    out = []
    for s in E._parse(sql):
        if isinstance(s, ast.GrantStmt) and s.objtype == enums.ObjectType.OBJECT_FUNCTION:
            for o in s.objects:
                if o.objname[-1].sval == fn:
                    out.append((s.is_grant, [p.priv_name for p in s.privileges or ()],
                                {g.rolename if g.roletype == enums.RoleSpecType.ROLESPEC_CSTRING else "public"
                                 for g in s.grantees}, [x.sval for x in o.objname], _fn_sig(o)))
    return out


def check_grants(sql):
    assert _grants(sql, B) == [(False, ["execute"], {"public", "anon", "authenticated", "service_role"},
                                   ["public", B], BDR_SIG)], _grants(sql, B)
    assert _grants(sql, F) == [(False, ["execute"], {"public", "anon"}, ["public", F], []),
                                  (True, ["execute"], {"authenticated"}, ["public", F], [])], _grants(sql, F)
    stmts = E._parse(sql)
    for n in (B, F):
        created = next(i for i, s in enumerate(stmts) if isinstance(s, ast.CreateFunctionStmt)
                       and s.funcname[-1].sval == n)
        assert all(i > created for i, s in enumerate(stmts) if isinstance(s, ast.GrantStmt)
                   and s.objects[0].objname[-1].sval == n), n


def check_rerunnable(sql):
    stmts = E._parse(sql)
    tx = [(i, s.kind) for i, s in enumerate(stmts) if isinstance(s, ast.TransactionStmt)]
    assert tx == [(0, E.BEGIN), (len(stmts) - 1, E.COMMIT)], tx
    drops = {}
    for i, s in enumerate(stmts):
        if isinstance(s, ast.DropStmt):
            assert s.missing_ok and s.removeType == enums.ObjectType.OBJECT_FUNCTION
            for o in s.objects:
                drops[o.objname[-1].sval] = (i, [x.sval for x in o.objname], _fn_sig(o))
        if isinstance(s, ast.CreateFunctionStmt):
            n = s.funcname[-1].sval
            assert n in drops and drops[n][0] < i, f"{n} is not dropped first"
            assert drops[n][1] == ["public", n] and drops[n][2] == _create_sig(s), (n, drops[n])
        assert not isinstance(s, (ast.CreateStmt, ast.AlterTableStmt, ast.IndexStmt, ast.CreateEnumStmt)), \
            "007 must not touch tables, indexes or types"


def check_no_dynamic_sql(sql):
    for name in (B, F):
        body = E._body(sql, name)
        assert not re.search(r"\bexecute\b", body, re.I), name
        assert not re.search(r"\b(format|quote_ident|quote_literal|quote_nullable)\s*\(", body, re.I), name
        _, action, _, _ = _compile(sql, name)
        for k in ("dynexecute", "dynfors", "open"):
            assert f"PLpgSQL_stmt_{k}" not in repr(action), (name, k)


def check_schema_qualified(sql):
    for name in (B, F):
        datums, _, _, _ = _compile(sql, name)
        for d in datums:
            typ = next(iter(d.values())).get("datatype", {}).get("PLpgSQL_type", {}).get("typname", "")
            if "%" in typ:
                assert typ.startswith("public."), (name, typ)
        for mode, q in _tree_queries(sql, name):
            for n in E._walk(E._parsed(mode, q)):
                if isinstance(n, ast.RangeVar):
                    assert n.schemaname == "public", (name, n.relname)
                if isinstance(n, ast.FuncCall):
                    assert "." in E._fn(n), (name, E._fn(n))


def check_end_set_once(sql):
    """finish_work writes only work_ended_at, as coalesce(work_ended_at, now()), on the locked row."""
    ups = [E._parsed(m, q) for m, q in _tree_queries(sql, F) if q.lstrip().lower().startswith("update")]
    assert len(ups) == 1
    u = ups[0]
    assert (u.relation.schemaname, u.relation.relname) == ("public", "attendance")
    assert [t.name for t in u.targetList] == ["work_ended_at"]
    v = u.targetList[0].val
    assert isinstance(v, ast.CoalesceExpr) and len(v.args) == 2
    assert isinstance(v.args[0], ast.ColumnRef) and [f.sval for f in v.args[0].fields] == ["work_ended_at"]
    assert isinstance(v.args[1], ast.FuncCall) and E._fn(v.args[1]) == "pg_catalog.now"
    assert E._flat(E._sql(u.whereClause)) == "id = v_att.id"


def check_lock_static(sql):
    qs = [E._parsed(m, q) for m, q in _tree_queries(sql, F)]
    sel = [q for q in qs if isinstance(q, ast.SelectStmt) and any(
        isinstance(i, ast.RangeVar) and i.relname == "attendance" for i in q.fromClause or ())]
    assert len(sel) == 1 and sel[0].lockingClause, "the attendance read must be SELECT ... FOR UPDATE"
    assert sel[0].lockingClause[0].strength == enums.LockClauseStrength.LCS_FORUPDATE


STATIC = [check_signatures, check_grants, check_rerunnable, check_no_dynamic_sql, check_schema_qualified,
          check_end_set_once, check_lock_static]


# ================================================================ tests on the real file

@pytest.mark.parametrize("fn", [B, F])
def test_plpgsql_bodies_parse(fn):
    st = next(s for s in pglast.split(SQL_TEXT) if f"create function public.{fn}(" in s)
    assert pglast.parse_plpgsql(st)


@pytest.mark.parametrize("checker", BEHAVIOUR + STATIC, ids=lambda c: c.__name__)
def test_real_file_passes(checker):
    checker(RUN_SQL)


def test_summary_has_exactly_the_ac_keys_and_types():
    check_summary_shape(RUN_SQL)


def test_zero_visits_zero_pings_gives_zeros_and_nulls():
    check_zero_day(RUN_SQL)


def test_visit_at_2359_ist_counted_0001_next_day_not():
    check_visit_scope(RUN_SQL)


def test_order_value_ignores_null_and_not_converted():
    check_order_value_nulls(RUN_SQL)


def test_visit_list_time_ordered_listed_fields_only():
    check_visit_list(RUN_SQL)
    check_no_secrets(RUN_SQL)


@pytest.mark.parametrize("acc,want", [(100.0, "4.0"), (100.5, "0.0"), (None, "0.0")], ids=repr)
def test_km_accuracy_boundary(acc, want):
    assert km([dict(t=-600, m=0), dict(t=-540, m=2000, acc=acc), dict(t=-480, m=0)]) == Decimal(want)


@pytest.mark.parametrize("gap,want", [(300, "1.0"), (300.001, "0.0")], ids=repr)
def test_km_gap_boundary(gap, want):
    assert km([(-600 - gap, 0), (-600, 1000)]) == Decimal(want)


@pytest.mark.parametrize("n", [0, 1])
def test_km_zero_or_one_ping_is_zero(n):
    assert km([(-600, 0)][:n]) == 0


def test_finish_work_twice_same_row_one_report():
    check_finish_twice(RUN_SQL)


def test_finish_then_auto_and_auto_then_finish_one_row_first_sender_wins():
    check_build_idempotent(RUN_SQL)
    check_auto_then_finish(RUN_SQL)


def test_report_inserted_concurrently_returns_existing_no_error():
    check_build_race(RUN_SQL)


def test_builder_not_executable_by_api_roles():
    check_grants(RUN_SQL)


# ================================================================ mutation tests

def _m(fn, old, new):
    return lambda sql: E._sub_in(sql, fn, old, new)


def _g(old, new):
    def f(sql):
        assert old in sql, old
        return sql.replace(old, new, 1)
    return f


def _both(*ms):
    def f(sql):
        for m in ms:
            sql = m(sql)
        return sql
    return f


SUM_ARGS = "    'beat', v_att.beat,\n"

MUTATIONS = [
    # summary shape
    ("key_dropped", check_summary_shape, _m(B, "    'km', v_km,\n", "")),
    ("key_renamed", check_summary_shape, _m(B, "'order_value', v_value,", "'value', v_value,")),
    ("key_extra", check_summary_shape, _m(B, SUM_ARGS, SUM_ARGS + "    'officer_id', p_officer,\n")),
    ("joint_swapped", check_summary_shape, _m(B, "'joint_role', v_att.joint_role,", "'joint_role', v_att.joint_name,")),
    ("checked_in_is_start", check_summary_shape,
     _m(B, "'checked_in_at', v_att.checked_in_at,", "'checked_in_at', v_att.work_started_at,")),
    ("visits_as_text", check_summary_shape, _m(B, "'visits', v_visits,", "'visits', v_visits::text,")),
    # zero day
    ("list_null", check_zero_day, _m(B, "order by v.created_at, v.id),\n           '[]'::jsonb)",
                                     "order by v.created_at, v.id),\n           null::jsonb)")),
    ("value_null", check_zero_day, _m(B, "filter (where v.outcome = 'order'), 0),",
                                      "filter (where v.outcome = 'order'), null),")),
    ("km_null", check_zero_day, _m(B, "/ 1000.0, 1), 0)", "/ 1000.0, 1), null)")),
    # visit scope and sums
    ("visits_by_officer", check_visit_scope, _m(B, "where v.attendance_id = v_att.id", "where v.officer_id = p_officer")),
    ("visits_any_officer", check_visit_scope,
     _m(B, "where v.attendance_id = v_att.id", "where v.attendance_id = v.attendance_id")),
    ("value_all_outcomes", check_order_value_nulls,
     _m(B, "pg_catalog.sum(v.order_value) filter (where v.outcome = 'order')", "pg_catalog.sum(v.order_value)")),
    ("orders_count_values", check_visit_scope,
     _m(B, "(pg_catalog.count(*) filter (where v.outcome = 'order'))::int",
        "(pg_catalog.count(v.order_value) filter (where v.outcome = 'order'))::int")),
    ("orders_all", check_order_value_nulls,
     _m(B, "(pg_catalog.count(*) filter (where v.outcome = 'order'))::int", "pg_catalog.count(*)::int")),
    ("first_is_max", check_first_last, _m(B, "pg_catalog.min(v.created_at)", "pg_catalog.max(v.created_at)")),
    ("last_is_min", check_first_last, _m(B, "pg_catalog.max(v.created_at)", "pg_catalog.min(v.created_at)")),
    # visit list
    ("list_desc", check_visit_list, _m(B, "order by v.created_at, v.id)", "order by v.created_at desc, v.id)")),
    ("list_by_id", check_visit_list, _m(B, "order by v.created_at, v.id)", "order by v.id)")),
    ("list_tie_desc", check_visit_list, _m(B, "order by v.created_at, v.id)", "order by v.created_at, v.id desc)")),
    ("list_unordered", check_visit_list, _m(B, " order by v.created_at, v.id)", ")")),
    ("list_phone", check_no_secrets, _m(B, "'order_value', v.order_value)", "'order_value', v.order_value, 'phone', sh.phone_enc)")),
    ("list_notes", check_no_secrets, _m(B, "'outcome', v.outcome,", "'outcome', v.outcome, 'notes', v.order_notes,")),
    ("list_audio", check_visit_list, _m(B, "'order_value', v.order_value)", "'order_value', v.order_value, 'audio', v.audio_path)")),
    ("list_shopkeeper_is_name", check_visit_list, _m(B, "'shopkeeper_name', sh.shopkeeper_name", "'shopkeeper_name', sh.name")),
    # km
    ("km_web_only", check_km_any_source, _m(B, "and p.accuracy_m <= 100", "and p.accuracy_m <= 100 and p.source = 'web'")),
    ("km_acc_lt", check_km_accuracy, _m(B, "p.accuracy_m <= 100", "p.accuracy_m < 100")),
    ("km_acc_101", check_km_accuracy, _m(B, "p.accuracy_m <= 100", "p.accuracy_m <= 101")),
    ("km_acc_200", check_km_accuracy, _m(B, "p.accuracy_m <= 100", "p.accuracy_m <= 200")),
    ("km_acc_dropped", check_km_accuracy, _m(B, "and p.accuracy_m <= 100\n", "\n")),
    ("km_acc_null_ok", check_km_accuracy, _m(B, "and p.accuracy_m <= 100", "and (p.accuracy_m <= 100 or p.accuracy_m is null)")),
    ("km_gap_lt", check_km_gap, _m(B, "<= interval '300 seconds'", "< interval '300 seconds'")),
    ("km_gap_301", check_km_gap, _m(B, "<= interval '300 seconds'", "<= interval '301 seconds'")),
    ("km_gap_299", check_km_gap, _m(B, "<= interval '300 seconds'", "<= interval '299 seconds'")),
    ("km_gap_dropped", check_km_gap, _m(B, "when p.recorded_at - pg_catalog.lag(p.recorded_at) over w <= interval '300 seconds'",
                                        "when true")),
    ("km_order_desc", check_km_gap, _m(B, "window w as (order by p.recorded_at, p.id)",
                                       "window w as (order by p.recorded_at desc, p.id)")),
    ("km_order_by_id", check_km_time_order, _m(B, "window w as (order by p.recorded_at, p.id)", "window w as (order by p.id)")),
    ("km_day_from_gt", check_km_ist_day, _m(B, "p.recorded_at >= v_from", "p.recorded_at > v_from")),
    ("km_day_to_le", check_km_ist_day, _m(B, "p.recorded_at < v_to", "p.recorded_at <= v_to")),
    ("km_day_utc", check_km_ist_day, _m(B, " - interval '5 hours 30 minutes'", "")),
    ("km_day_5h", check_km_ist_day, _m(B, "interval '5 hours 30 minutes'", "interval '5 hours'")),
    ("km_day_2days", check_km_ist_day, _m(B, "v_from + interval '1 day'", "v_from + interval '2 days'")),
    ("km_day_dropped", check_km_ist_day, _m(B, "\n         and p.recorded_at >= v_from and p.recorded_at < v_to", "")),
    ("km_any_officer", check_km_own_officer, _m(B, "where p.officer_id = p_officer", "where p.officer_id = p.officer_id")),
    ("km_round_2", check_km_rounding, _m(B, "/ 1000.0, 1)", "/ 1000.0, 2)")),
    ("km_round_0", check_km_rounding, _m(B, "/ 1000.0, 1)", "/ 1000.0, 0)")),
    ("km_no_round", check_km_rounding, _m(B, "pg_catalog.round(pg_catalog.sum(s.d)::numeric / 1000.0, 1)",
                                          "(pg_catalog.sum(s.d)::numeric / 1000.0)")),
    ("km_metres", check_km_basic, _m(B, "/ 1000.0, 1)", "/ 1.0, 1)")),
    ("km_lag_is_lead", check_km_basic, _m(B, "public.haversine_m(pg_catalog.lag(p.lat) over w, pg_catalog.lag(p.lng) over w",
                                          "public.haversine_m(p.lat, p.lng")),
    # builder errors, idempotency, race
    ("no_attendance_silent", check_no_attendance, _m(B, "  if not found then\n    raise exception using errcode = 'P0001', message = 'no_attendance';",
                                                     "  if false then\n    raise exception using errcode = 'P0001', message = 'no_attendance';")),
    ("conflict_updates", check_build_idempotent, _m(B, "on conflict (officer_id, work_date) do nothing",
                                                    "on conflict (officer_id, work_date) do update set sent_via = excluded.sent_via, summary = excluded.summary")),
    ("no_on_conflict", check_build_race, _m(B, "\n  on conflict (officer_id, work_date) do nothing", "")),
    ("no_on_conflict_idem", check_build_idempotent, _m(B, "\n  on conflict (officer_id, work_date) do nothing", "")),
    ("no_fallback_select", check_build_race, _m(B, "  if not found then\n    select r.* into v_row", "  if false then\n    select r.* into v_row")),
    ("no_fallback_idem", check_build_idempotent, _m(B, "  if not found then\n    select r.* into v_row", "  if false then\n    select r.* into v_row")),
    ("via_ignored", check_build_idempotent, _m(B, "values (p_officer, p_date, v_sum, p_via)", "values (p_officer, p_date, v_sum, 'auto')")),
    # finish_work
    ("fw_via_auto", check_finish_basic, _m(F, "v_att.work_date, 'finish')", "v_att.work_date, 'auto')")),
    ("fw_no_update", check_finish_basic, _m(F, "set work_ended_at = coalesce(work_ended_at, pg_catalog.now())",
                                            "set work_ended_at = work_ended_at")),
    ("fw_update_all_days", check_finish_basic, _m(F, "   where id = v_att.id;", "   where officer_id = v_uid;")),
    ("fw_build_before_update", check_finish_basic, _m(
        F, "  update public.attendance\n     set work_ended_at = coalesce(work_ended_at, pg_catalog.now())\n"
           "   where id = v_att.id;\n\n  return public.build_daily_report(v_uid, v_att.work_date, 'finish');",
        "  v_rep := public.build_daily_report(v_uid, v_att.work_date, 'finish');\n  update public.attendance\n"
        "     set work_ended_at = coalesce(work_ended_at, pg_catalog.now())\n   where id = v_att.id;\n  return v_rep;")),
    ("fw_no_lock", check_finish_locks, _m(F, "\n   for update;", ";")),
    ("fw_share_lock", check_finish_locks, _m(F, "\n   for update;", "\n   for share;")),
    ("fw_no_lock_static", check_lock_static, _m(F, "\n   for update;", ";")),
    ("fw_repeat_rebuilds", check_finish_twice, _m(F, "  if v_att.work_ended_at is not null then", "  if false then")),
    ("fw_repeat_rebuilds_auto", check_auto_then_finish, _m(F, "  if v_att.work_ended_at is not null then", "  if false then")),
    ("fw_ended_rejects", check_finish_ended_with_report, _m(F, "    if v_rep is null then", "    if true then")),
    ("fw_day_finished_silent", check_day_finished, _m(F, "    if v_rep is null then", "    if false then")),
    ("fw_no_gate", check_not_officer, _m(F, "if not public.is_active_officer() then", "if false then")),
    ("fw_gate_anon_only", check_not_officer, _m(F, "if not public.is_active_officer() then", "if v_uid is null then")),
    ("fw_started_not_checked", check_not_started, _m(F, "if not found or v_att.work_started_at is null then", "if not found then")),
    ("fw_any_day", check_not_started, _m(F, " and a.work_date = public.ist_today()", "")),
    ("fw_end_overwrite", check_end_set_once, _m(F, "coalesce(work_ended_at, pg_catalog.now())", "pg_catalog.now()")),
    # static
    ("bdr_grant_authenticated", check_grants, _g("from public, anon, authenticated, service_role;", "from public, anon;")),
    ("bdr_granted", check_grants, _g("revoke execute on function public.build_daily_report(uuid, date, public.report_via) from public, anon, authenticated, service_role;",
                                     "revoke execute on function public.build_daily_report(uuid, date, public.report_via) from public, anon, authenticated, service_role;\n"
                                     "grant execute on function public.build_daily_report(uuid, date, public.report_via) to authenticated;")),
    ("fw_grant_anon", check_grants, _g("to authenticated;", "to authenticated, anon;")),
    ("fw_not_revoked", check_grants, _g("revoke execute on function public.finish_work() from public, anon;\n", "")),
    ("bdr_invoker", check_signatures, _m(B, "language plpgsql security definer", "language plpgsql security invoker")),
    ("fw_invoker", check_signatures, _m(F, "language plpgsql security definer", "language plpgsql security invoker")),
    ("fw_no_search_path", check_signatures, _m(F, " set search_path = ''", "")),
    ("bdr_no_search_path", check_signatures, _m(B, " set search_path = ''", "")),
    ("fw_officer_param", check_signatures, _both(
        _g("drop function if exists public.finish_work();", "drop function if exists public.finish_work(uuid);"),
        _g("create function public.finish_work()", "create function public.finish_work(p_officer uuid default null)"))),
    ("bdr_drop_missing", check_rerunnable, _g("drop function if exists public.build_daily_report(uuid, date, public.report_via);\n", "")),
    ("fw_drop_wrong_sig", check_rerunnable, _g("drop function if exists public.finish_work();", "drop function if exists public.finish_work(uuid);")),
    ("dynamic_sql", check_no_dynamic_sql, _m(B, "  v_to   := v_from + interval '1 day';",
                                             "  v_to   := v_from + interval '1 day';\n  execute 'select 1';")),
    ("unqualified_table", check_schema_qualified, _m(B, "from public.location_pings p", "from location_pings p")),
    ("unqualified_func", check_schema_qualified, _m(B, "pg_catalog.lag(p.recorded_at)", "lag(p.recorded_at)")),
    ("unqualified_rowtype", check_schema_qualified, _m(B, "v_att     public.attendance%rowtype;", "v_att     attendance%rowtype;")),
]


@pytest.mark.parametrize("name,checker,mutate", MUTATIONS, ids=[m[0] for m in MUTATIONS])
def test_mutation_is_caught(name, checker, mutate):
    mutated = mutate(RUN_SQL)
    assert mutated != RUN_SQL
    pglast.parse_sql(mutated)
    for fn in (B, F):
        st = next(s for s in pglast.split(mutated) if f"create function public.{fn}(" in s)
        pglast.parse_plpgsql(st)   # a mutation must stay valid PL/pgSQL, else it proves nothing
    with pytest.raises(AssertionError):
        checker(mutated)


def test_mutation_ids_unique():
    names = [m[0] for m in MUTATIONS]
    assert len(names) == len(set(names))


def test_every_checker_has_a_mutant():
    killed = {m[1] for m in MUTATIONS}
    exempt = {check_km_null_coordinates}   # NULL handling comes from 004's STRICT haversine_m
    missing = [c.__name__ for c in BEHAVIOUR + STATIC if c not in killed and c not in exempt]
    assert not missing, missing
