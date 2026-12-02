"""Edge-case tests for 008_employee_view.sql (T3.1a; build-plan T3.1a, 2.9, 2.11; ADR-025).

The view's SELECT is *evaluated* with the SQL interpreter of test_007_daily_report_edge.py (Interp7,
imported, not copied). This module adds what the view needs: LEFT JOIN, LEFT JOIN LATERAL with
NULL-extension (column lists parsed from 001 + later ALTER TABLE ADD COLUMN), row-level security
(the SELECT policies of 002_rls.sql are parsed and evaluated per base-table row when the view is
security_invoker; a non-invoker view runs as its owner and bypasses RLS), AT TIME ZONE for
'Asia/Kolkata' and 'UTC', current_date (the server runs in UTC), implicit timestamp -> timestamptz
in comparisons (session time zone UTC), and a movable clock so the IST/UTC date split can be hit.

Timestamps are seconds relative to now(). The default clock is 2026-12-02 12:00 IST (06:30 UTC), so
the IST day is [-43200, +43200). EARLY is 2026-12-02 01:00 IST = 2026-12-01 19:30 UTC, when
current_date (UTC) is still yesterday. Every behavioural checker also runs on hostile mutations and
must fail there.
"""
import datetime
from functools import lru_cache

import pglast
import pytest
from pglast import ast, enums

from tests.sql import test_005_record_visit_edge as E
from tests.sql import test_007_daily_report_edge as D7
from tests.sql.sqlutil import MIGRATIONS

SQL_TEXT = (MIGRATIONS / "008_employee_view.sql").read_text(encoding="utf-8")
RUN_SQL = SQL_TEXT
RLS_SQL = (MIGRATIONS / "002_rls.sql").read_text(encoding="utf-8")
SCHEMA_FILES = ["001_schema.sql", "002_rls.sql", "003_storage.sql", "004_checkin.sql",
                "005_record_visit.sql", "006_pings.sql", "007_daily_report.sql"]

UID, OTHER, ADMIN, SLEEPER, STRANGER = E.UID, E.OTHER, E.ADMIN, E.SLEEPER, D7.STRANGER
O3 = "33333333-1111-4222-8333-933333333333"
O4 = "44444444-1111-4222-8333-944444444444"
O5 = "55555555-1111-4222-8333-955555555555"
TODAY, YDAY = D7.TODAY, D7.YDAY
IST = datetime.timedelta(hours=5, minutes=30)
UTC = datetime.timezone.utc
NOON = E.NOW                                                        # 12:00 IST
EARLY = datetime.datetime(2026, 12, 1, 19, 30, tzinfo=UTC)          # 01:00 IST on 2026-12-02
VIEW = "employee_today_v"
COLUMNS = ["id", "username", "full_name", "hq", "active", "attendance_id", "beat",
           "distributor_name", "joint_working", "joint_role", "joint_name",
           "checked_in_at", "work_started_at", "work_ended_at", "selfie_path",
           "visits_today", "orders_today", "last_lat", "last_lng", "last_seen",
           "status", "location_off_since"]
STATUSES = {"not_checked_in", "checked_in", "working", "finished"}
FORBIDDEN = ("phone", "token", "hash", "device", "audio", "checkin_lat", "checkin_lng", "notes", "reason")
# values that must never come out of the view
CHECKIN_LAT, CHECKIN_LNG = 12.3456789, 76.5432198
SECRETS = {CHECKIN_LAT, CHECKIN_LNG, "visit-audio/secret.webm", "SECRET NOTES", "Secret reason",
           "visit-photos/secret-shop.jpg", "v1.SECRETENC.x", "ef" * 32}
ALL_PRIVS = {"select", "insert", "update", "delete", "truncate", "references", "trigger"}
CMP = ("<", ">", "<=", ">=", "=", "<>")


# ---------------------------------------------------------------- schema and policies

@lru_cache(maxsize=None)
def _table_columns():
    """{schema.table: [columns]} from 001 CREATE TABLE plus ALTER TABLE ADD COLUMN in 001-007."""
    cols = {}
    for f in SCHEMA_FILES:
        for s in E._parse((MIGRATIONS / f).read_text(encoding="utf-8")):
            if isinstance(s, ast.CreateStmt):
                key = f"{s.relation.schemaname or 'public'}.{s.relation.relname}"
                cols[key] = [e.colname for e in s.tableElts if isinstance(e, ast.ColumnDef)]
            if isinstance(s, ast.AlterTableStmt):
                key = f"{s.relation.schemaname or 'public'}.{s.relation.relname}"
                for c in s.cmds:
                    if c.subtype == enums.AlterTableType.AT_AddColumn and c.def_.colname not in cols[key]:
                        cols[key].append(c.def_.colname)
    return cols


@lru_cache(maxsize=None)
def _select_policies():
    """{schema.table: [USING expressions]} of the permissive SELECT/ALL policies for authenticated."""
    out = {}
    for s in E._parse(RLS_SQL):
        if isinstance(s, ast.CreatePolicyStmt) and s.cmd_name in ("select", "all") and s.permissive:
            roles = {"public" if r.roletype == enums.RoleSpecType.ROLESPEC_PUBLIC else r.rolename
                     for r in s.roles or ()} or {"public"}
            if roles & {"authenticated", "public"}:
                out.setdefault(f"{s.table.schemaname}.{s.table.relname}", []).append(s.qual)
    return out


def _view_stmt(sql):
    vs = [s for s in E._parse(sql) if isinstance(s, ast.ViewStmt)]
    assert len(vs) == 1, "exactly one view"
    return vs[0]


def _invoker(v):
    opt = next((o for o in v.options or () if o.defname == "security_invoker"), None)
    if opt is None:
        return False
    val = opt.arg.sval if isinstance(opt.arg, ast.String) else getattr(opt.arg, "boolval", opt.arg)
    return str(val).lower() in ("true", "on", "1", "yes", "t")


def _names(select):
    return [t.name or (t.val.fields[-1].sval if isinstance(t.val, ast.ColumnRef) else "?column?")
            for t in select.targetList]


# ---------------------------------------------------------------- interpreter extension

class Interp8(D7.Interp7):
    """Evaluates a plain SELECT (no PL/pgSQL) for `uid`, applying 002 RLS when `rls` is true."""

    def __init__(self, db, uid, now_utc=NOON, rls=True):   # not super(): no function to compile
        self.db, self.uid, self.now_utc, self.rls = db, uid, now_utc, rls
        self.sql, self.name, self.err, self.out, self.rowcount, self.calls = None, VIEW, None, [], 0, []
        self.uniques = dict(E.UNIQUES)

    # ---- values
    def _ts(self, naive, offset):
        """Seconds relative to now() of a naive timestamp read in a zone at `offset` from UTC."""
        return ((naive - offset).replace(tzinfo=UTC) - self.now_utc).total_seconds()

    def ev(self, n, env):
        if isinstance(n, ast.SQLValueFunction):
            op = enums.SQLValueFunctionOp
            if n.op == op.SVFOP_CURRENT_DATE:
                return self.now_utc.date()                 # the database server runs in UTC
            if n.op in (op.SVFOP_CURRENT_TIMESTAMP, op.SVFOP_LOCALTIMESTAMP):
                return 0.0
            raise E.Unsupported(f"SQLValueFunction {n.op}")
        return super().ev(n, env)

    def _cast(self, a, tn):
        if E._typ(tn) == "date" and isinstance(a, datetime.date):
            return a if not isinstance(a, datetime.datetime) else a.date()
        return super()._cast(a, tn)

    def _aexpr(self, n, env):
        op = n.name[-1].sval if n.name else None
        if n.kind == E.K.AEXPR_OP and n.lexpr is not None and op in CMP:
            lv, r = self.ev(n.lexpr, env), self.ev(n.rexpr, env)
            if lv is None or r is None:
                return None
            # timestamp (naive) vs timestamptz: Postgres reads the naive side in the session zone (UTC)
            if isinstance(lv, datetime.datetime) and isinstance(r, float):
                lv = self._ts(lv, datetime.timedelta(0))
            if isinstance(r, datetime.datetime) and isinstance(lv, float):
                r = self._ts(r, datetime.timedelta(0))
            return {"<": lambda: lv < r, ">": lambda: lv > r, "<=": lambda: lv <= r,
                    ">=": lambda: lv >= r, "=": lambda: lv == r, "<>": lambda: lv != r}[op]()
        return super()._aexpr(n, env)

    def _call(self, n, env):
        name = E._fn(n)
        name = name[len("pg_catalog."):] if name.startswith("pg_catalog.") else name
        if name == "public.ist_today":
            return (self.now_utc + IST).date()
        if name == "public.is_admin":
            return any(p["id"] == self.uid and p["role"] == "admin" and p["active"]
                       for p in self.db.t["public.profiles"])
        if name == "timezone":
            zone, v = (self.ev(a, env) for a in n.args)
            if v is None or zone is None:
                return None
            offsets = {"Asia/Kolkata": IST, "UTC": datetime.timedelta(0)}
            if zone not in offsets or not isinstance(v, datetime.datetime):
                raise E.Unsupported(f"timezone {zone!r}")
            return self._ts(v, offsets[zone])
        return super()._call(n, env)

    # ---- relations
    def _visible(self, table, row):
        if not self.rls:
            return True
        return any(self.ev(q, dict(row)) is True for q in _select_policies().get(table, ()))

    def _nulls(self, item):
        if isinstance(item, ast.RangeVar):
            alias = item.alias.aliasname if item.alias else item.relname
            cols = _table_columns()[f"{item.schemaname}.{item.relname}"]
            return {alias: None, **{f"{alias}.{c}": None for c in cols}}
        if isinstance(item, ast.RangeSubselect):
            a = item.alias.aliasname
            return {a: None, **{f"{a}.{c}": None for c in _names(item.subquery)}}
        if isinstance(item, ast.JoinExpr):
            return {**self._nulls(item.larg), **self._nulls(item.rarg)}
        raise E.Unsupported(type(item).__name__)

    def _from_item(self, item, env):
        if isinstance(item, ast.RangeVar):
            if not item.schemaname:
                raise E.Unsupported(f"unqualified relation {item.relname}")
            out = super()._from_item(item, env)
            key = f"{item.schemaname}.{item.relname}"
            return [b for b in out if self._visible(key, b["__star"])]
        if isinstance(item, ast.JoinExpr):
            jt = enums.JoinType
            if item.jointype not in (jt.JOIN_INNER, jt.JOIN_LEFT) or item.usingClause or item.isNatural:
                raise E.Unsupported(f"join {item.jointype}")
            out = []
            for left in self._from_item(item.larg, env):
                lateral = getattr(item.rarg, "lateral", False)
                renv = {**env, **left} if lateral else env
                hit = False
                for right in self._from_item(item.rarg, renv):
                    m = {**left, **right}
                    m.pop("__star", None)
                    if item.quals is None or self.ev(item.quals, {**env, **m}) is True:
                        out.append(m)
                        hit = True
                if not hit and item.jointype == jt.JOIN_LEFT:
                    m = {**left, **self._nulls(item.rarg)}
                    m.pop("__star", None)
                    out.append(m)
            return out
        return super()._from_item(item, env)


def view_rows(sql, db, uid, now_utc=NOON):
    """SELECT * FROM public.employee_today_v as `uid` (role authenticated)."""
    v = _view_stmt(sql)
    it = Interp8(db, uid, now_utc, rls=_invoker(v))
    names = _names(v.query)
    return [dict(zip(names, r)) for r in it.select(v.query, {})]


def view_privileges(sql):
    """Replay GRANT/REVOKE on the view from the worst case (every role holds every privilege)."""
    privs = {r: set(ALL_PRIVS) for r in ("public", "anon", "authenticated")}
    stmts = E._parse(sql)
    vpos = next(i for i, s in enumerate(stmts) if isinstance(s, ast.ViewStmt))
    for i, s in enumerate(stmts):
        if not (isinstance(s, ast.GrantStmt) and s.objtype == enums.ObjectType.OBJECT_TABLE):
            continue
        if not any(o.relname == VIEW for o in s.objects):
            continue
        assert i > vpos, "grant/revoke before the view exists fails on a fresh database"
        assert all(o.schemaname == "public" for o in s.objects if o.relname == VIEW)
        names = ALL_PRIVS if not s.privileges else {p.priv_name for p in s.privileges}
        for g in s.grantees:
            role = "public" if g.roletype == enums.RoleSpecType.ROLESPEC_PUBLIC else g.rolename
            cur = privs.setdefault(role, set())
            cur |= names if s.is_grant else set()
            cur -= set() if s.is_grant else names
    return {r: privs[r] | (privs["public"] if r != "public" else set()) for r in privs}


# ---------------------------------------------------------------- world

def _row(table, **vals):
    row = {c: None for c in _table_columns()[table]}
    unknown = set(vals) - set(row)
    assert not unknown, (table, unknown)
    row.update(vals)
    return row


class World:
    def __init__(self, now_utc=NOON):
        self.now_utc = now_utc
        self.today = (now_utc + IST).date()
        midnight = datetime.datetime.combine(self.today, datetime.time())
        self.day_start = ((midnight - IST).replace(tzinfo=UTC) - now_utc).total_seconds()
        self.db = E.DB()
        self.att = {}
        self._pid = 0
        for uid, name in E.NAMES.items():
            self.officer(uid, name, role="admin" if uid == ADMIN else "officer", active=uid != SLEEPER)

    def officer(self, uid, name=None, role="officer", active=True):
        self.db.t["public.profiles"].append(_row(
            "public.profiles", id=uid, username=f"user_{uid[:8]}", full_name=name or f"Officer {uid[:4]}",
            role=role, hq="Delhi", active=active, created_at=-86400.0 * 30))
        return uid

    def attend(self, uid, day=None, checked=-4000.0, started=-3600.0, ended=None, joint=None, beat="Beat 7"):
        day = day or self.today
        row = _row("public.attendance", id=E._new_id(), officer_id=uid, work_date=day, beat=beat,
                   distributor_name=f"Dist {uid[:4]}", joint_working=joint is not None,
                   joint_role=joint[0] if joint else None, joint_name=joint[1] if joint else None,
                   checked_in_at=checked, checkin_lat=CHECKIN_LAT, checkin_lng=CHECKIN_LNG,
                   work_started_at=started, work_ended_at=ended)
        self.db.t["public.attendance"].append(row)
        self.att[(uid, day)] = row
        return row

    def photo(self, att=None, kind="checkin_selfie", path=None, visit=None):
        officer = (att or visit)["officer_id"]
        path = path or f"checkin-selfies/{officer}/{self.today}/{E._new_id()}.jpg"
        self.db.t["public.photos"].append(_row(
            "public.photos", id=E._new_id(), officer_id=officer, kind=kind,
            attendance_id=att["id"] if att else None, visit_id=visit["id"] if visit else None,
            path=path, lat=CHECKIN_LAT, lng=CHECKIN_LNG, accuracy_m=8.0, taken_at=-3900.0))
        return path

    def visit(self, att, outcome="order", at=-600.0):
        shop = _row("public.shops", id=E._new_id(), name="Sharma Tea Stall", shopkeeper_name="R. Sharma",
                    phone_enc="v1.SECRETENC.x", phone_hash=E._new_id(), created_by=att["officer_id"],
                    created_at=-86400.0)
        self.db.t["public.shops"].append(shop)
        row = _row("public.visits", id=E._new_id(), attendance_id=att["id"], client_key=E._new_id(),
                   shop_id=shop["id"], officer_id=att["officer_id"], audio_path="visit-audio/secret.webm",
                   outcome=outcome, order_notes="SECRET NOTES" if outcome == "order" else None,
                   order_value=None, not_converted_reason="Secret reason" if outcome != "order" else None,
                   lat=28.61, lng=77.21, created_at=float(at))
        self.db.t["public.visits"].append(row)
        return row

    def visits(self, att, orders=0, lost=0):
        for _ in range(orders):
            self.visit(att, "order")
        for _ in range(lost):
            self.visit(att, "not_converted")

    def ping(self, uid, t, lat=28.6, lng=77.2, source="web", id=None):
        self._pid += 1
        self.db.t["public.location_pings"].append(_row(
            "public.location_pings", id=id or self._pid, officer_id=uid, lat=lat, lng=lng, accuracy_m=10.0,
            recorded_at=float(t), source=source))

    def view(self, uid=ADMIN, sql=None):
        return view_rows(sql or RUN_SQL, self.db, uid, self.now_utc)

    def by_id(self, uid=ADMIN, sql=None):
        rows = self.view(uid, sql)
        ids = [r["id"] for r in rows]
        assert len(ids) == len(set(ids)), f"duplicate officer rows: {ids}"
        return {r["id"]: r for r in rows}


def one(w, officer=UID, sql=None, caller=ADMIN):
    rows = w.by_id(caller, sql)
    assert officer in rows, (officer, list(rows))
    return rows[officer]


# ================================================================ behavioural checkers

def check_columns(sql):
    """AC1 column list (names and order); no phone/token/device/audio/check-in coordinate columns or values."""
    w = World()
    att = w.attend(UID, started=-3600.0)
    w.photo(att)
    v = w.visit(att, "order")
    w.visit(att, "not_converted")
    w.photo(visit=v, kind="shop_front", path="visit-photos/secret-shop.jpg")
    w.ping(UID, -30)
    rows = w.view(ADMIN, sql)
    assert rows and all(list(r) == COLUMNS for r in rows), list(rows[0])
    for c in COLUMNS:
        assert not any(bad in c for bad in FORBIDDEN), c
    for r in rows:
        for k, val in r.items():
            assert not (isinstance(val, (str, float)) and val in SECRETS), (k, val)


def check_status(sql):
    """status for no attendance / checked in / working / finished / ended without start."""
    w = World()
    for o in (O3, O4, O5):
        w.officer(o)
    w.attend(OTHER, started=None)
    w.attend(O3, started=-3600.0)
    w.attend(O4, started=-3600.0, ended=-60.0)
    w.attend(O5, started=None, ended=-60.0)
    rows = w.by_id(ADMIN, sql)
    assert set(rows) == {UID, OTHER, SLEEPER, O3, O4, O5}, set(rows)
    got = {k: rows[k]["status"] for k in (UID, OTHER, O3, O4, O5)}
    assert got == {UID: "not_checked_in", OTHER: "checked_in", O3: "working", O4: "finished",
                   O5: "finished"}, got
    assert {r["status"] for r in rows.values()} <= STATUSES
    u = rows[UID]
    assert u["attendance_id"] is None and u["beat"] is None and u["checked_in_at"] is None
    assert (u["visits_today"], u["orders_today"]) == (0, 0)
    assert type(u["visits_today"]) is int and type(u["orders_today"]) is int
    assert u["selfie_path"] is None and u["last_seen"] is None and u["location_off_since"] is None
    o3 = rows[O3]
    assert o3["attendance_id"] == w.att[(O3, w.today)]["id"] and o3["beat"] == "Beat 7"
    assert o3["work_started_at"] == -3600.0 and o3["work_ended_at"] is None
    assert rows[O5]["location_off_since"] is None


def check_officers_only(sql):
    """Every officer exactly once, inactive ones included (active false); admins never listed."""
    w = World()
    w.attend(SLEEPER, started=-3600.0)            # deactivated mid-day
    rows = w.by_id(ADMIN, sql)
    assert set(rows) == {UID, OTHER, SLEEPER}, set(rows)
    assert rows[SLEEPER]["active"] is False and rows[UID]["active"] is True
    assert rows[SLEEPER]["status"] == "working"
    assert rows[UID]["username"] == f"user_{UID[:8]}" and rows[UID]["full_name"] == E.NAMES[UID]
    assert rows[UID]["hq"] == "Delhi"


def check_counts_today_only(sql):
    """visits_today/orders_today count only today's attendance: not yesterday's open day, not others."""
    w = World()
    yday = w.attend(UID, day=YDAY, checked=-90000.0, started=-89000.0)      # never finished
    w.visits(yday, orders=3, lost=2)
    today = w.attend(UID, started=-3600.0)
    w.visits(today, orders=1, lost=1)
    other = w.attend(OTHER, started=-3600.0)
    w.visits(other, orders=4, lost=3)
    w.visits(w.attend(SLEEPER, day=YDAY), orders=2)                          # only yesterday
    rows = w.by_id(ADMIN, sql)
    assert (rows[UID]["visits_today"], rows[UID]["orders_today"]) == (2, 1), rows[UID]
    assert rows[UID]["attendance_id"] == today["id"]
    assert (rows[OTHER]["visits_today"], rows[OTHER]["orders_today"]) == (7, 4)
    assert (rows[SLEEPER]["visits_today"], rows[SLEEPER]["orders_today"]) == (0, 0)
    assert rows[SLEEPER]["status"] == "not_checked_in" and rows[SLEEPER]["attendance_id"] is None


def check_zero_visits(sql):
    """Checked in today without visits: 0 and 0 (not null)."""
    w = World()
    w.attend(UID, started=None)
    r = one(w, sql=sql)
    assert (r["visits_today"], r["orders_today"]) == (0, 0)


def check_last_ping_latest_any_source(sql):
    """last_* = the latest ping today, whatever its source; insertion order does not matter."""
    w = World()
    w.attend(UID, started=-3600.0)
    w.ping(UID, -500, lat=28.5001, source="web")
    w.ping(UID, -100, lat=28.5003, lng=77.3003, source="app")      # latest
    w.ping(UID, -300, lat=28.5002, source="web")
    w.ping(UID, -42000, lat=28.5000, source="app")
    r = one(w, sql=sql)
    assert (r["last_lat"], r["last_lng"], r["last_seen"]) == (28.5003, 77.3003, -100.0), r


def check_last_ping_tie_break(sql):
    """Web and app ping at the same instant: the higher id wins, whatever the storage order."""
    for order in ((101, 202), (202, 101)):
        w = World()
        w.attend(UID, started=-3600.0)
        w.ping(UID, -400, lat=28.3000, id=999)      # older ping with the highest id
        for pid in order:
            w.ping(UID, -100, lat={101: 28.0101, 202: 28.0202}[pid], lng={101: 77.0101, 202: 77.0202}[pid],
                   source="app" if pid == 202 else "web", id=pid)
        r = one(w, sql=sql)
        assert (r["last_lat"], r["last_lng"], r["last_seen"]) == (28.0202, 77.0202, -100.0), (order, r)


def check_last_ping_own(sql):
    """Another officer's newer ping never becomes this officer's last position."""
    w = World()
    w.attend(UID, started=-3600.0)
    w.attend(OTHER, started=-3600.0)
    w.ping(UID, -200, lat=28.1)
    w.ping(OTHER, -10, lat=28.9)
    rows = w.by_id(ADMIN, sql)
    assert (rows[UID]["last_lat"], rows[UID]["last_seen"]) == (28.1, -200.0)
    assert (rows[OTHER]["last_lat"], rows[OTHER]["last_seen"]) == (28.9, -10.0)
    assert rows[SLEEPER]["last_seen"] is None and rows[SLEEPER]["last_lat"] is None


def check_last_ping_ist_day(sql):
    """23:59 IST yesterday is not today's ping; 00:00:00 IST today is."""
    for t, want in ((-60.0, None), (-0.001, None), (0.0, 0.0), (0.001, 0.001)):
        w = World()
        w.attend(UID, started=-3600.0)
        w.ping(UID, w.day_start + t, lat=28.4)
        r = one(w, sql=sql)
        expect = None if want is None else w.day_start + want
        assert r["last_seen"] == expect, (t, r["last_seen"])
        assert (r["last_lat"] is None) == (want is None), (t, r)
        assert r["location_off_since"] == (-3600.0 if want is None else expect), (t, r)


def _off(sql, started=-3600.0, ended=None, ping=None, attend=True, clock=NOON):
    w = World(clock)
    if attend:
        w.attend(UID, started=started, ended=ended)
    if ping is not None:
        w.ping(UID, ping)
    return one(w, sql=sql)["location_off_since"]


def check_location_off(sql):
    """Working: off when no ping or the last ping is > 300 s old; never while finished/checked in/absent."""
    assert _off(sql, ping=-300.0) is None                     # exactly 5:00 old: still on
    assert _off(sql, ping=-300.001) == -300.001               # just over: off since last_seen
    assert _off(sql, ping=-299.0) is None
    assert _off(sql, ping=-301.0) == -301.0
    assert _off(sql, ping=30.0) is None                        # within the future tolerance
    assert _off(sql) == -3600.0                                # working, no ping -> work_started_at
    assert _off(sql, ended=-60.0, ping=-5000.0) is None        # finished -> null
    assert _off(sql, ended=-60.0) is None
    assert _off(sql, started=None, ping=-5000.0) is None       # checked in, not started -> null
    assert _off(sql, started=None) is None
    assert _off(sql, attend=False, ping=-5000.0) is None      # not checked in -> null


def check_location_off_no_ping_today(sql):
    """Working with only yesterday's pings: off since work_started_at, last_seen null."""
    w = World()
    w.attend(UID, started=-3600.0)
    w.ping(UID, w.day_start - 1.0)
    r = one(w, sql=sql)
    assert r["last_seen"] is None and r["location_off_since"] == -3600.0


def check_selfie(sql):
    """selfie_path = checkin_selfie of TODAY's attendance only; other kinds and yesterday ignored."""
    w = World()
    yday = w.attend(UID, day=YDAY, checked=-90000.0, started=-89000.0)
    w.photo(yday, path="checkin-selfies/uid/2026-12-01/yesterday.jpg")
    today = w.attend(UID, started=-3600.0)
    w.photo(today, kind="shop_front", path="checkin-selfies/uid/2026-12-02/not-a-selfie.jpg")
    v = w.visit(today)
    w.photo(visit=v, kind="shop_selfie", path="visit-photos/secret-shop.jpg")
    o = w.attend(OTHER, started=-3600.0)
    w.photo(o, path="checkin-selfies/other/2026-12-02/other.jpg")
    rows = w.by_id(ADMIN, sql)
    assert rows[UID]["selfie_path"] is None, rows[UID]["selfie_path"]     # today has no selfie
    assert rows[OTHER]["selfie_path"] == "checkin-selfies/other/2026-12-02/other.jpg"
    path = w.photo(today, path="checkin-selfies/uid/2026-12-02/today.jpg")
    rows = w.by_id(ADMIN, sql)
    assert rows[UID]["selfie_path"] == path


def _rls_world():
    w = World()
    u = w.attend(UID, started=-3600.0)
    w.visits(u, orders=1)
    w.photo(u, path="checkin-selfies/uid/today.jpg")
    w.ping(UID, -1000, lat=28.11, lng=77.11)
    o = w.attend(OTHER, started=-3600.0)
    w.visits(o, orders=3, lost=2)
    w.photo(o, path="checkin-selfies/other/today.jpg")
    w.ping(OTHER, -20, lat=28.99, lng=77.99)
    s = w.attend(SLEEPER, started=-3600.0)
    w.visits(s, lost=1)
    w.ping(SLEEPER, -50, lat=28.55, lng=77.55)
    return w


def check_rls_officer(sql):
    """An officer sees exactly one row, their own, and none of another officer's position or counts."""
    w = _rls_world()
    rows = w.view(UID, sql)
    assert len(rows) == 1 and rows[0]["id"] == UID, [r["id"] for r in rows]
    r = rows[0]
    assert (r["last_lat"], r["last_lng"], r["last_seen"]) == (28.11, 77.11, -1000.0)
    assert (r["visits_today"], r["orders_today"]) == (1, 1)
    assert r["selfie_path"] == "checkin-selfies/uid/today.jpg"
    assert r["location_off_since"] == -1000.0
    leaked = {28.99, 77.99, 28.55, 77.55, "checkin-selfies/other/today.jpg", OTHER, SLEEPER}
    assert not [v for v in r.values() if isinstance(v, (str, float)) and v in leaked]
    rows = w.view(OTHER, sql)
    assert [(x["id"], x["last_lat"], x["visits_today"]) for x in rows] == [(OTHER, 28.99, 5)]


def check_rls_no_profile(sql):
    """Inactive officer and a user without a profile see no rows at all."""
    w = _rls_world()
    assert w.view(SLEEPER, sql) == []
    assert w.view(STRANGER, sql) == []


def check_rls_admin(sql):
    """An admin sees every officer with each officer's own counts and last position."""
    w = _rls_world()
    rows = w.by_id(ADMIN, sql)
    assert set(rows) == {UID, OTHER, SLEEPER}
    got = {k: (r["visits_today"], r["orders_today"], r["last_lat"], r["selfie_path"]) for k, r in rows.items()}
    assert got == {UID: (1, 1, 28.11, "checkin-selfies/uid/today.jpg"),
                   OTHER: (5, 3, 28.99, "checkin-selfies/other/today.jpg"),
                   SLEEPER: (1, 0, 28.55, None)}, got


def check_ist_day_not_utc(sql):
    """At 01:00 IST (UTC still yesterday) today's IST attendance and pings are used, not UTC's."""
    w = World(EARLY)
    assert w.today == TODAY and w.day_start == -3600.0
    yday = w.attend(UID, day=YDAY, checked=-80000.0, started=-79000.0)     # yesterday, still open
    w.visits(yday, orders=2)
    today = w.attend(UID, checked=-1800.0, started=-1200.0)
    w.visits(today, lost=1)
    w.ping(UID, w.day_start - 60.0, lat=28.7)                              # 23:59 IST yesterday
    r = one(w, sql=sql)
    assert r["attendance_id"] == today["id"], "attendance of the IST day"
    assert (r["status"], r["visits_today"], r["orders_today"]) == ("working", 1, 0)
    assert r["last_seen"] is None and r["location_off_since"] == -1200.0
    w.ping(UID, w.day_start, lat=28.8)                                     # 00:00 IST today
    r = one(w, sql=sql)
    assert (r["last_seen"], r["last_lat"]) == (-3600.0, 28.8)


BEHAVIOUR = [check_columns, check_status, check_officers_only, check_counts_today_only, check_zero_visits,
             check_last_ping_latest_any_source, check_last_ping_tie_break, check_last_ping_own, check_last_ping_ist_day,
             check_location_off, check_location_off_no_ping_today, check_selfie, check_rls_officer,
             check_rls_no_profile, check_rls_admin, check_ist_day_not_utc]


# ================================================================ static checkers

def check_invoker(sql):
    v = _view_stmt(sql)
    assert (v.view.schemaname, v.view.relname) == ("public", VIEW)
    assert _invoker(v), "security_invoker = true"
    assert v.withCheckOption == 0


def check_grants(sql):
    """ADR-025: revoke ALL from public, anon AND authenticated, then SELECT to authenticated only."""
    eff = view_privileges(sql)
    assert eff["authenticated"] == {"select"}, eff
    assert eff["anon"] == set() and eff["public"] == set(), eff
    revs = [s for s in E._parse(sql) if isinstance(s, ast.GrantStmt) and not s.is_grant]
    assert any(not s.privileges and {"public", "anon", "authenticated"} <=
               {"public" if g.roletype == enums.RoleSpecType.ROLESPEC_PUBLIC else g.rolename
                for g in s.grantees} for s in revs), "one REVOKE ALL from public, anon, authenticated"


def check_rerunnable(sql):
    stmts = E._parse(sql)
    tx = [(i, s.kind) for i, s in enumerate(stmts) if isinstance(s, ast.TransactionStmt)]
    assert tx == [(0, E.BEGIN), (len(stmts) - 1, E.COMMIT)], tx
    vi, v = next((i, s) for i, s in enumerate(stmts) if isinstance(s, ast.ViewStmt))
    # drop + plain create (not CREATE OR REPLACE): a re-run must succeed even after a later migration
    # (T5) appended a column, which CREATE OR REPLACE VIEW cannot drop.
    assert not v.replace, "plain CREATE VIEW after DROP VIEW IF EXISTS, not CREATE OR REPLACE"
    d = stmts[vi - 1]
    assert isinstance(d, ast.DropStmt) and d.removeType == enums.ObjectType.OBJECT_VIEW,         "DROP VIEW IF EXISTS immediately before CREATE VIEW"
    assert d.missing_ok, "DROP VIEW must say IF EXISTS (first run)"
    assert [[x.sval for x in o] for o in d.objects] == [["public", VIEW]], d.objects
    assert d.behavior == enums.DropBehavior.DROP_RESTRICT, "no CASCADE: never drop dependants silently"
    drops = [s for s in stmts if isinstance(s, ast.DropStmt)]
    assert drops == [d], "no other DROP"
    for s in stmts:
        assert not isinstance(s, (ast.CreateStmt, ast.AlterTableStmt, ast.IndexStmt, ast.CreateFunctionStmt,
                                  ast.CreatePolicyStmt, ast.CreateEnumStmt)), type(s).__name__


def check_schema_qualified(sql):
    v = _view_stmt(sql)
    for n in E._walk(v.query):
        if isinstance(n, ast.RangeVar):
            assert n.schemaname == "public", n.relname
        if isinstance(n, ast.FuncCall):
            assert "." in E._fn(n), E._fn(n)


STATIC = [check_invoker, check_grants, check_rerunnable, check_schema_qualified]


# ================================================================ tests on the real file

def test_interpreter_reads_schema_columns():
    cols = _table_columns()
    assert "source" in cols["public.location_pings"] and "checkin_lat" in cols["public.attendance"]
    assert set(_select_policies()) >= {"public.profiles", "public.attendance", "public.visits",
                                       "public.photos", "public.location_pings"}


@pytest.mark.parametrize("checker", BEHAVIOUR + STATIC, ids=lambda c: c.__name__)
def test_real_file_passes(checker):
    checker(RUN_SQL)


@pytest.mark.parametrize("age,want", [(300.0, None), (300.001, -300.001)], ids=repr)
def test_location_off_boundary_5_00_vs_5_00_001(age, want):
    assert _off(RUN_SQL, ping=-age) == want


@pytest.mark.parametrize("ended", [-60.0, 0.0], ids=repr)
def test_finished_is_never_location_off(ended):
    assert _off(RUN_SQL, ended=ended) is None and _off(RUN_SQL, ended=ended, ping=-9999.0) is None


@pytest.mark.parametrize("t,counted", [(-60.0, False), (0.0, True)], ids=["2359_yesterday", "0000_today"])
def test_ping_ist_midnight(t, counted):
    w = World()
    w.attend(UID)
    w.ping(UID, w.day_start + t)
    assert (one(w)["last_seen"] is not None) is counted


def test_officer_sees_exactly_one_row():
    check_rls_officer(RUN_SQL)


def test_admin_sees_all_officers_not_admins():
    check_rls_admin(RUN_SQL)
    check_officers_only(RUN_SQL)


def test_anon_has_no_privilege_authenticated_select_only():
    eff = view_privileges(RUN_SQL)
    assert eff == {"public": set(), "anon": set(), "authenticated": {"select"}}


def test_running_twice_keeps_same_definition_and_grants():
    once = view_privileges(RUN_SQL)
    body = RUN_SQL.split("begin;", 1)[1].rsplit("commit;", 1)[0]
    twice = view_privileges("begin;" + body + body + "commit;")
    assert once == twice


# ================================================================ mutation tests

def _g(old, new):
    def f(sql):
        assert old in sql, old
        return sql.replace(old, new, 1)
    return f


def _all(old, new):
    def f(sql):
        assert old in sql, old
        return sql.replace(old, new)
    return f


ATT_DAY = " and a.work_date = public.ist_today()"
PING_DAY = "\n    and l.recorded_at >= (public.ist_today()::timestamp at time zone 'Asia/Kolkata')"
OFF = "pg_catalog.now() - lp.recorded_at > interval '300 seconds'"

MUTATIONS = [
    # security_invoker / RLS
    ("no_security_invoker", check_rls_officer, _g(" with (security_invoker = true)", "")),
    ("security_invoker_false", check_rls_officer, _g("security_invoker = true", "security_invoker = false")),
    ("no_security_invoker_no_profile", check_rls_no_profile, _g(" with (security_invoker = true)", "")),
    ("no_security_invoker_static", check_invoker, _g(" with (security_invoker = true)", "")),
    # 5-minute boundary
    ("off_ge", check_location_off, _g(OFF, OFF.replace(">", ">="))),
    ("off_301", check_location_off, _g(OFF, OFF.replace("300", "301"))),
    ("off_299", check_location_off, _g(OFF, OFF.replace("300", "299"))),
    ("off_5h", check_location_off, _g("interval '300 seconds'", "interval '300 minutes'")),
    ("off_finished", check_location_off, _g(" and a.work_ended_at is null\n", "\n")),
    ("off_not_started", check_location_off, _g("a.work_started_at is not null and a.work_ended_at is null",
                                                "a.work_ended_at is null")),
    ("off_no_attendance", check_location_off, _g("when a.id is not null and a.work_started_at is not null",
                                                  "when true")),
    ("off_ignores_missing_ping", check_location_off, _g("(lp.recorded_at is null or ", "(")),
    ("off_coalesce_swapped", check_location_off, _g("coalesce(lp.recorded_at, a.work_started_at)",
                                                     "coalesce(a.work_started_at, lp.recorded_at)")),
    ("off_since_now", check_location_off, _g("then coalesce(lp.recorded_at, a.work_started_at)",
                                              "then pg_catalog.now()")),
    # status
    ("status_working_first", check_status, _g(
        "when a.work_ended_at is not null then 'finished'\n    when a.work_started_at is not null then 'working'",
        "when a.work_started_at is not null then 'working'\n    when a.work_ended_at is not null then 'finished'")),
    ("status_checked_in_default", check_status, _g("else 'checked_in'", "else 'not_checked_in'")),
    ("status_absent_renamed", check_status, _g("then 'not_checked_in'", "then 'absent'")),
    # day = IST today
    ("att_current_date", check_ist_day_not_utc, _g("a.work_date = public.ist_today()", "a.work_date = current_date")),
    ("ping_current_date", check_ist_day_not_utc, _g("(public.ist_today()::timestamp", "(current_date::timestamp")),
    ("all_current_date", check_ist_day_not_utc, _all("public.ist_today()", "current_date")),
    ("ping_day_utc", check_last_ping_ist_day, _g("at time zone 'Asia/Kolkata'", "at time zone 'UTC'")),
    ("ping_day_session_zone", check_last_ping_ist_day, _g(" at time zone 'Asia/Kolkata')", ")")),
    ("ping_day_gt", check_last_ping_ist_day, _g("l.recorded_at >= (", "l.recorded_at > (")),
    ("ping_no_today_filter", check_last_ping_ist_day, _g(PING_DAY, "")),
    ("ping_no_today_filter_off", check_location_off_no_ping_today, _g(PING_DAY, "")),
    ("att_any_day", check_counts_today_only, _g(ATT_DAY, "")),
    # officers
    ("no_role_filter", check_officers_only, _g("\nwhere p.role = 'officer'", "")),
    ("no_role_filter_rls", check_rls_admin, _g("\nwhere p.role = 'officer'", "")),
    ("active_only", check_officers_only, _g("where p.role = 'officer'", "where p.role = 'officer' and p.active")),
    ("inner_join_attendance", check_status, _g("left join public.attendance a", "join public.attendance a")),
    # counts
    ("visits_by_officer", check_counts_today_only, _g("where v.attendance_id = a.id", "where v.officer_id = p.id")),
    ("visits_any", check_counts_today_only, _g("where v.attendance_id = a.id", "where true")),
    ("orders_all_outcomes", check_counts_today_only, _g(" filter (where v.outcome = 'order') as orders_today",
                                                        " as orders_today")),
    ("orders_wrong_outcome", check_counts_today_only, _g("(where v.outcome = 'order')",
                                                         "(where v.outcome = 'not_converted')")),
    # last ping
    ("ping_any_officer", check_last_ping_own, _g("where l.officer_id = p.id", "where true")),
    ("ping_any_officer_rls", check_rls_admin, _g("where l.officer_id = p.id", "where true")),
    ("ping_web_only", check_last_ping_latest_any_source, _g("order by l.recorded_at desc",
                                                            "and l.source = 'web'\n  order by l.recorded_at desc")),
    ("ping_oldest", check_last_ping_latest_any_source, _g("order by l.recorded_at desc", "order by l.recorded_at")),
    ("ping_by_id", check_last_ping_latest_any_source, _g("order by l.recorded_at desc", "order by l.id desc")),
    ("no_tie_break", check_last_ping_tie_break, _g("order by l.recorded_at desc, l.id desc",
                                                   "order by l.recorded_at desc")),
    ("tie_break_lower_id", check_last_ping_tie_break, _g("order by l.recorded_at desc, l.id desc",
                                                         "order by l.recorded_at desc, l.id")),
    ("tie_break_first", check_last_ping_tie_break, _g("order by l.recorded_at desc, l.id desc",
                                                      "order by l.id desc, l.recorded_at desc")),
    ("last_lat_is_lng", check_last_ping_latest_any_source, _g("lp.lat as last_lat", "lp.lng as last_lat")),
    # selfie
    ("selfie_any_kind", check_selfie, _g(" and ph.kind = 'checkin_selfie'", "")),
    ("selfie_by_officer", check_selfie, _g("on ph.attendance_id = a.id", "on ph.officer_id = p.id")),
    # leaks
    ("leak_checkin_lat", check_columns, _g("  a.checked_in_at,\n", "  a.checked_in_at,\n  a.checkin_lat,\n")),
    ("leak_checkin_lng_renamed", check_columns, _g("  a.checked_in_at,\n",
                                                   "  a.checked_in_at,\n  a.checkin_lng as start_lng,\n")),
    ("column_dropped", check_columns, _g("  a.joint_name,\n", "")),
    # static
    ("grant_anon", check_grants, _g("grant select on public.employee_today_v to authenticated;",
                                    "grant select on public.employee_today_v to authenticated, anon;")),
    ("grant_public", check_grants, _g("grant select on public.employee_today_v to authenticated;",
                                      "grant select on public.employee_today_v to public;")),
    ("grant_insert", check_grants, _g("grant select on public.employee_today_v", "grant select, insert on public.employee_today_v")),
    ("revoke_not_authenticated", check_grants, _g("from public, anon, authenticated;", "from public, anon;")),
    ("revoke_not_anon", check_grants, _g("from public, anon, authenticated;", "from public, authenticated;")),
    ("revoke_dropped", check_grants, _g("revoke all on public.employee_today_v from public, anon, authenticated;\n", "")),
    ("grant_before_view", check_grants, lambda sql: sql.replace(
        "begin;\n", "begin;\nrevoke all on public.employee_today_v from public, anon, authenticated;\n", 1)),
    ("or_replace", check_rerunnable, _g("create view public.employee_today_v", "create or replace view public.employee_today_v")),
    ("drop_missing", check_rerunnable, _g("drop view if exists public.employee_today_v;\n", "")),
    ("drop_no_if_exists", check_rerunnable, _g("drop view if exists public.employee_today_v;", "drop view public.employee_today_v;")),
    ("drop_cascade", check_rerunnable, _g("drop view if exists public.employee_today_v;", "drop view if exists public.employee_today_v cascade;")),
    ("drop_after_create", check_rerunnable, lambda sql: E._sub(
        E._sub(sql, "drop view if exists public.employee_today_v;\n", ""),
        "\nrevoke all on public.employee_today_v", "\ndrop view if exists public.employee_today_v;\nrevoke all on public.employee_today_v")),
    ("no_transaction", check_rerunnable, _g("begin;\n", "")),
    ("unqualified_table", check_schema_qualified, _g("from public.visits v", "from visits v")),
    ("unqualified_func", check_schema_qualified, _g("pg_catalog.count(*) as visits_today", "count(*) as visits_today")),
]


@pytest.mark.parametrize("name,checker,mutate", MUTATIONS, ids=[m[0] for m in MUTATIONS])
def test_mutation_is_caught(name, checker, mutate):
    mutated = mutate(RUN_SQL)
    assert mutated != RUN_SQL
    pglast.parse_sql(mutated)            # a mutation must stay valid SQL, else it proves nothing
    with pytest.raises(AssertionError):
        checker(mutated)


def test_mutation_ids_unique():
    names = [m[0] for m in MUTATIONS]
    assert len(names) == len(set(names))


def test_every_checker_has_a_mutant():
    killed = {m[1] for m in MUTATIONS}
    exempt = {check_zero_visits}   # count(*) over no rows is 0, so dropping the coalesce is equivalent
    missing = [c.__name__ for c in BEHAVIOUR + STATIC if c not in killed and c not in exempt]
    assert not missing, missing
