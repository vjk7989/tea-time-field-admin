"""Edge-case tests for 006_pings.sql (T2.4a; build-plan T2.4a, 2.9 thresholds, 2.11; ADR-024/025).

The PL/pgSQL bodies of add_pings / _insert_pings are *executed* with the interpreter from
test_005_record_visit_edge.py (imported, not copied). This module adds only what 006 needs:
array subscripts / empty array literals / cardinality(), generate_series() in FROM, SELECT INTO a
RECORD, plain GET DIAGNOSTICS ROW_COUNT, nested calls add_pings -> _insert_pings, and a
location_pings table with the 001/004 constraints (NOT NULL, source check, FK to profiles, unique
(officer_id, source, recorded_at) from 004, ON CONFLICT DO NOTHING).

Points are `[{lat, lng, acc, t}]`. Times are seconds relative to now() (12:00 IST on 2026-12-02).

Every behavioural checker also runs on hostile mutations of the migration and must fail there.
"""
import hashlib
import random
import re
import uuid

import pglast
import pytest
from pglast import ast, enums

from tests.sql import test_005_record_visit_edge as E
from tests.sql.sqlutil import MIGRATIONS

SQL_TEXT = (MIGRATIONS / "006_pings.sql").read_text(encoding="utf-8")
SQL_004 = (MIGRATIONS / "004_checkin.sql").read_text(encoding="utf-8")
RUN_SQL = SQL_TEXT

UID, OTHER, ADMIN, SLEEPER = E.UID, E.OTHER, E.ADMIN, E.SLEEPER
STRANGER = "77777777-1111-4222-8333-966666666666"   # no profile at all
LAT, LNG = 28.61, 77.21
SPEED_MPS = 150000.0 / 3600.0                        # 150 km/h
M_PER_DEG = 6371000.0 * 3.141592653589793 / 180.0    # along a meridian (004 haversine radius)
IP_SIG = ["uuid", "jsonb", "text", "uuid"]
PING_COLS = {"id", "officer_id", "lat", "lng", "accuracy_m", "recorded_at", "source"}
PING_UQ = ("officer_id", "source", "recorded_at")


# ---------------------------------------------------------------- interpreter extension

class Interp6(E.Interp):
    def __init__(self, sql, name, db, uid, calls=None):
        super().__init__(sql, name, db, uid)
        self.sql = sql
        self.rowcount = 0
        self.calls = calls if calls is not None else []

    def ev(self, n, env):
        if isinstance(n, ast.A_Indirection):
            if len(n.indirection) != 1 or not isinstance(n.indirection[0], ast.A_Indices) \
                    or n.indirection[0].is_slice:
                raise E.Unsupported("indirection")
            base, i = self.ev(n.arg, env), self.ev(n.indirection[0].uidx, env)
            if base is None or i is None:
                return None
            if not isinstance(base, list):
                raise E.Unsupported("subscript of a non-array")
            return base[i - 1] if 1 <= i <= len(base) else None
        if isinstance(n, ast.A_ArrayExpr):
            return [self.ev(x, env) for x in n.elements or ()]
        if isinstance(n, ast.TypeCast) and n.typeName.arrayBounds:
            v = self.ev(n.arg, env)
            if v not in (None, []):
                raise E.Unsupported("non-empty array cast")
            return v
        return super().ev(n, env)

    def _cast(self, a, tn):
        if E._typ(tn) == "float4" and isinstance(a, float) and a != 0 and E.math.isfinite(a) \
                and E._to_float(a, 4) == 0:
            raise E.SqlError("22003", "value out of range: underflow")   # float8 -> real (PG >= 12)
        if E._typ(tn) == "uuid" and a is not None:
            try:
                return str(uuid.UUID(a))
            except (ValueError, AttributeError, TypeError):
                raise E.SqlError("22P02", f"invalid input syntax for type uuid: {a!r}")
        return super()._cast(a, tn)

    def _call(self, n, env):
        name = E._fn(n)
        name = name[len("pg_catalog."):] if name.startswith("pg_catalog.") else name
        if name == "cardinality":
            v = self.ev(n.args[0], env)
            return None if v is None else len(v)
        if name == "extract":
            field = self.ev(n.args[0], env)
            if field != "epoch":
                raise E.Unsupported(field)
            return self.ev(n.args[1], env)
        if name == "hashtextextended":
            text, seed = (self.ev(a, env) for a in n.args)
            if text is None or seed is None:
                return None
            return int.from_bytes(hashlib.sha256(f"{seed}:{text}".encode()).digest()[:8], "big", signed=True)
        if name == "pg_advisory_xact_lock":
            key = self.ev(n.args[0], env)
            if key is None:
                raise E.SqlError("22004", "null lock key")
            self.db.locks.append(key)
            return None
        if name == "public._insert_pings":
            args = [self.ev(a, env) for a in n.args]
            sub = Interp6(self.sql, "_insert_pings", self.db, self.uid, self.calls)
            self.calls.append(dict(zip(sub.params, args)))
            return sub.execute(dict(zip(sub.params, args)))
        return super()._call(n, env)

    def _from_item(self, item, env):
        if isinstance(item, ast.RangeFunction):
            ((fc, _),) = item.functions
            if E._fn(fc).split(".")[-1] == "generate_series":
                lo, hi = (self.ev(a, env) for a in fc.args)
                a = item.alias.aliasname
                return [] if lo is None or hi is None else [{a: i, f"{a}.{a}": i} for i in range(lo, hi + 1)]
        return super()._from_item(item, env)

    def _insert_ping(self, s, env):
        hook = self.db.hooks.pop("public.location_pings", None)
        if hook:
            hook(self.db)
        cols = [c.name for c in s.cols]
        if set(cols) - PING_COLS:
            raise E.SqlError("42703", f"unknown columns {set(cols) - PING_COLS}")
        (vals,) = s.selectStmt.valuesLists
        row = {c: None for c in PING_COLS}
        row.update(recorded_at=0.0, source="web")
        row.update({c: self.ev(v, env) for c, v in zip(cols, vals)})
        row["id"] = len(self.db.t["public.location_pings"]) + 1000
        for c in ("officer_id", "lat", "lng", "recorded_at", "source"):
            if row[c] is None:
                raise E.SqlError("23502", f"null value in column {c}")
        if row["source"] not in ("web", "app"):
            raise E.SqlError("23514", "location_pings_source_check")
        if not any(p["id"] == row["officer_id"] for p in self.db.t["public.profiles"]):
            raise E.SqlError("23503", "location_pings_officer_id_fkey")
        if any(all(r[k] == row[k] for k in PING_UQ) for r in self.db.t["public.location_pings"]):
            oc = s.onConflictClause
            if oc is not None and oc.action == enums.OnConflictAction.ONCONFLICT_NOTHING and (
                    oc.infer is None or [e.name for e in oc.infer.indexElems] == list(PING_UQ)):
                return []
            raise E.SqlError("23505", "duplicate key value violates unique constraint "
                                      '"location_pings_officer_source_recorded_uq"')
        self.db.t["public.location_pings"].append(row)
        self.db.log.append(("insert", "public.location_pings", None, dict(row)))
        return [[]]

    def s_execsql(self, st, env):
        s = E._pstmt(E._q(st["sqlstmt"]))
        if isinstance(s, ast.SelectStmt):
            rows = self.select(s, env)
        elif isinstance(s, ast.InsertStmt) and (s.relation.schemaname, s.relation.relname) == \
                ("public", "location_pings"):
            rows = self._insert_ping(s, env)
        elif isinstance(s, ast.InsertStmt):
            rows = self.insert(s, env)
        else:
            raise E.Unsupported(type(s).__name__)
        if st.get("into"):
            tgt = st["target"]
            if "PLpgSQL_rec" in tgt:
                names = [t.name or (t.val.fields[-1].sval if isinstance(t.val, ast.ColumnRef) else "?column?")
                         for t in s.targetList]
                env[tgt["PLpgSQL_rec"]["refname"]] = dict(zip(names, rows[0])) if rows else None
            else:
                self._into(tgt, rows, env)
        self.rowcount = len(rows)
        env["found"] = bool(rows)

    def s_perform(self, st, env):
        q = E._q(st["expr"]).strip()
        rows = self.select(E._pstmt(q if q.lower().startswith("select") else "select " + q), env)
        env["found"] = bool(rows)

    def s_getdiag(self, st, env):
        if st.get("is_stacked"):
            return super().s_getdiag(st, env)
        for it in st["diag_items"]:
            it = it["PLpgSQL_diag_item"]
            if it["kind"] != "ROW_COUNT":
                raise E.Unsupported(it["kind"])
            env[self.dnames[it["target"]]] = self.rowcount


def call(db, fn, sql, uid, inputs, calls=None):
    inputs = dict(inputs)
    inputs["p_points"] = E.to_jsonb(inputs["p_points"])
    snap = db.snap()
    start = len(db.log)
    try:
        value = Interp6(sql, fn, db, uid, calls).execute(inputs)
    except E.SqlError as e:
        db.restore(snap)
        return E.Result(error=e.message, sqlstate=e.sqlstate)
    return E.Result(value=value, log=db.log[start:])


# ---------------------------------------------------------------- world

def P(at, lat=LAT, lng=LNG, acc=10.0, **extra):
    """One point at now()+at seconds; `extra` adds or overrides keys (t= replaces the timestamp)."""
    d = {"lat": lat, "lng": lng, "acc": acc, "t": E.iso(at)}
    d.update(extra)
    return d


def north(m):
    """Latitude `m` metres north of LAT."""
    return LAT + m / M_PER_DEG


class W:
    def __init__(self, started=-3600.0, ended=None, attend=True, day=E.TODAY):
        self.db = E.DB()
        self.db.locks = []
        for uid, name in E.NAMES.items():
            self.db.t["public.profiles"].append({"id": uid, "full_name": name,
                                                 "role": "admin" if uid == ADMIN else "officer",
                                                 "active": uid != SLEEPER})
        if attend:
            self.attend(UID, day=day, started=started, ended=ended)
        for uid in (OTHER, SLEEPER):
            self.attend(uid)
        self.calls = []

    def attend(self, uid, day=E.TODAY, started=-3600.0, ended=None):
        self.db.t["public.attendance"].append({"id": E._new_id(), "officer_id": uid, "work_date": day,
                                               "checked_in_at": -4000.0, "work_started_at": started,
                                               "work_ended_at": ended})

    def add(self, points, uid=UID, sql=RUN_SQL):
        return call(self.db, "add_pings", sql, uid, {"p_points": points}, self.calls)

    def ins(self, points, officer=UID, source="web", sql=RUN_SQL):
        return call(self.db, "_insert_pings", sql, None,
                    {"p_officer": officer, "p_points": points, "p_source": source, "p_device": None})

    def seed(self, t, lat=LAT, lng=LNG, officer=UID, source="web"):
        self.db.t["public.location_pings"].append({"id": len(self.pings(None, None)) + 1, "officer_id": officer,
                                                   "lat": lat, "lng": lng, "accuracy_m": 10.0,
                                                   "recorded_at": float(t), "source": source})

    def pings(self, officer=UID, source="web"):
        return [p for p in self.db.t["public.location_pings"]
                if (officer is None or p["officer_id"] == officer) and (source is None or p["source"] == source)]

    def times(self, officer=UID, source="web"):
        return sorted(p["recorded_at"] for p in self.pings(officer, source))


def ok(r, accepted, rejected, tracking=True):
    assert r.ok, r
    assert r.value == {"accepted": accepted, "rejected": rejected, "tracking": tracking}, r.value


def outcome(points, sql=RUN_SQL, world=None, **kw):
    """(accepted, rejected, tracking) of one add_pings call on a fresh world, or the error key."""
    w = world or W(**kw)
    r = w.add(points, sql=sql)
    if not r.ok:
        return r.error
    v = r.value
    return v["accepted"], v["rejected"], v["tracking"]


def inserted_times(r):
    return [row["recorded_at"] for kind, table, _, row in r.log
            if kind == "insert" and table == "public.location_pings"]


# ================================================================ behavioural checkers

def check_offline_burst(sql):
    """60 points, 60 s apart, newest 50 min old, posted shuffled: all accepted, inserted in t order."""
    w = W(started=-7200.0)
    pts = [P(-3000 - 60 * (59 - i), lat=north(30 * i)) for i in range(60)]
    shuffled = pts[:]
    random.Random(6).shuffle(shuffled)
    r = w.add(shuffled, sql=sql)
    ok(r, 60, 0)
    want = [-3000.0 - 60 * (59 - i) for i in range(60)]
    assert inserted_times(r) == want
    row = w.pings()[0]
    assert row["accuracy_m"] == 10.0 and row["officer_id"] == UID and row["source"] == "web"


def check_replay(sql):
    w = W(started=-7200.0)
    pts = [P(-3000 - 60 * i) for i in range(60)]
    ok(w.add(pts, sql=sql), 60, 0)
    r = w.add(pts, sql=sql)
    ok(r, 0, 60)
    assert inserted_times(r) == [] and len(w.pings()) == 60


def check_ten_second_spacing(sql):
    w = W()
    r = w.add([P(-300 + 10 * i) for i in range(30)], sql=sql)
    ok(r, 10, 20)
    assert w.times() == [-300.0 + 30 * k for k in range(10)]


def check_dedupe_window(sql):
    # inside the batch: gap 24 s -> rejected, 25 s -> accepted (window is open: |dt| < 25)
    assert outcome([P(-100), P(-76)], sql) == (1, 1, True)
    assert outcome([P(-100), P(-75)], sql) == (2, 0, True)
    assert outcome([P(-100), P(-100)], sql) == (1, 1, True)
    # against stored pings, both directions
    for dt, want in ((24, (0, 1, True)), (-24, (0, 1, True)), (25, (1, 0, True)), (-25, (1, 0, True)),
                     (0.5, (0, 1, True)), (0, (0, 1, True))):
        w = W()
        w.seed(-200)
        assert outcome([P(-200 + dt)], sql, world=w) == want, dt


def check_dedupe_per_officer_and_source(sql):
    w = W()
    w.seed(-200, source="app")
    w.seed(-200, officer=OTHER)
    ok(w.add([P(-190)], sql=sql), 1, 0)
    # the same holds for another source through _insert_pings: web pings do not block 'app'
    ok(w.ins([P(-185)], source="app", sql=sql), 0, 1)   # within 15 s of the seeded app ping at -200
    ok(w.ins([P(-170)], source="app", sql=sql), 1, 0)   # 30 s from app@-200; web@-190 is irrelevant


def check_teleport(sql):
    # 200 km jump 60 s later, inside one batch: first accepted, jump rejected, the next point near
    # the first is compared with the first (the jump was never accepted)
    w = W()
    r = w.add([P(-300), P(-240, lat=north(200000)), P(-180, lat=north(100))], sql=sql)
    ok(r, 2, 1)
    assert w.times() == [-300.0, -180.0]
    # against a stored ping (previous)
    w = W()
    w.seed(-300)
    ok(w.add([P(-240, lat=north(200000))], sql=sql), 0, 1)
    # against a stored later ping (next)
    w = W()
    w.seed(-240, lat=north(200000))
    ok(w.add([P(-300)], sql=sql), 0, 1)
    # 150 km/h boundary over 60 s = 2500 m
    for metres, want in ((2490, (1, 0, True)), (2510, (0, 1, True))):
        w = W()
        w.seed(-300)
        assert outcome([P(-240, lat=north(metres))], sql, world=w) == want, metres
        w = W()
        w.seed(-240, lat=north(metres))
        assert outcome([P(-300)], sql, world=w) == want, ("next", metres)
        assert outcome([P(-300), P(-240, lat=north(metres))], sql) == (want[0] + 1, want[1], True)


def check_teleport_same_officer_same_source_only(sql):
    far = north(200000)
    w = W()
    w.seed(-300, lat=far, officer=OTHER)
    w.seed(-180, lat=far, officer=OTHER)
    w.seed(-300, lat=far, source="app")
    w.seed(-180, lat=far, source="app")
    ok(w.add([P(-240)], sql=sql), 1, 0)


def check_future(sql):
    assert outcome([P(60)], sql) == (1, 0, True)
    assert outcome([P(60.001)], sql) == (0, 1, True)
    assert outcome([P(61)], sql) == (0, 1, True)
    assert outcome([P(59)], sql) == (1, 0, True)


def check_twelve_hours(sql):
    kw = {"started": -50000.0}
    assert outcome([P(-43200)], sql, **kw) == (1, 0, True)
    assert outcome([P(-43199)], sql, **kw) == (1, 0, True)
    assert outcome([P(-43200.001)], sql, **kw) == (0, 1, True)
    assert outcome([P(-43201)], sql, **kw) == (0, 1, True)


def check_work_window(sql):
    assert outcome([P(-3600)], sql, started=-3600.0) == (1, 0, True)
    assert outcome([P(-3599)], sql, started=-3600.0) == (1, 0, True)
    assert outcome([P(-3600.001)], sql, started=-3600.0) == (0, 1, True)
    assert outcome([P(-3601)], sql, started=-3600.0) == (0, 1, True)
    # finished day (D3): late upload of the offline buffer is accepted for started <= t <= ended,
    # every result says tracking:false
    day = {"started": -3600.0, "ended": -60.0}
    assert outcome([P(-60)], sql, **day) == (1, 0, False)
    assert outcome([P(-60.001)], sql, **day) == (1, 0, False)
    assert outcome([P(-59.999)], sql, **day) == (0, 1, False)
    assert outcome([P(-59)], sql, **day) == (0, 1, False)
    assert outcome([P(-3600)], sql, **day) == (1, 0, False)
    assert outcome([P(-3600.001)], sql, **day) == (0, 1, False)
    assert outcome([], sql, **day) == (0, 0, False)
    w = W(**day)
    late = [P(-600 + 60 * i) for i in range(10)]          # -600 .. -60 inside, then -0 after the end
    r = w.add(late + [P(0)], sql=sql)
    ok(r, 10, 1, False)
    assert w.times() == [-600.0 + 60 * i for i in range(10)]
    ok(w.add(late, sql=sql), 0, 10, False)                # the same late batch again: nothing new
    # the other rules still apply to a late upload
    assert outcome([P(-120), P(-110)], sql, **day) == (1, 1, False)
    assert outcome([P(-180), P(-120, lat=north(200000))], sql, **day) == (1, 1, False)
    assert outcome([P(-120, acc=0)], sql, **day) == (0, 1, False)


def check_not_working(sql):
    pts = [P(-200), P(-100)]
    cases = [W(attend=False),                                   # not checked in
             W(started=None),                                   # checked in, not started
             W(started=None, ended=-10.0)]                      # ended without a start (corrupt row)
    w = W(attend=False)
    w.attend(UID, day=E.datetime.date(2026, 12, 1))
    cases.append(w)                                             # only yesterday's day, still open
    for w in cases:
        r = w.add(pts, sql=sql)
        ok(r, 0, 2, False)
        assert w.pings(None, None) == [] and r.log == []
        ok(w.add([], sql=sql), 0, 0, False)
        assert w.db.locks == []


def check_empty_array(sql):
    w = W()
    r = w.add([], sql=sql)
    ok(r, 0, 0, True)
    assert r.log == []


def check_bad_input(sql):
    for bad in (None, {}, {"lat": LAT}, "x", 5, E.RawJSON("null"), E.RawJSON("true"),
                [P(-3000 + 30 * i) for i in range(61)]):
        w = W()
        r = w.add(bad, sql=sql)
        assert (r.error, r.sqlstate) == ("bad_input", "P0001"), (bad if not isinstance(bad, list) else 61, r)
        assert w.pings(None, None) == []
    w = W()
    ok(w.add([P(-3000 + 30 * i) for i in range(60)], sql=sql), 60, 0)


def check_unsorted(sql):
    # processing in input order would accept -90 and reject -100 and -70 (1 accepted)
    w = W()
    r = w.add([P(-90), P(-100), P(-70)], sql=sql)
    ok(r, 2, 1)
    assert w.times() == [-100.0, -70.0]
    r = W().add([P(-60), P(-180), P(-120)], sql=sql)
    ok(r, 3, 0)
    assert inserted_times(r) == [-180.0, -120.0, -60.0]


ACC_CASES = [(0, False), (0.0001, False), (0.0099, False), (0.01, True), (0.0100001, True), (200, True), (200.01, False), (None, False), (-1, False),
             (1, True), (199.99, True), (201, False), ("10", False), (E.RawJSON("1e39"), False),
             (200.00001, False), (200.0000001, False),
             (E.RawJSON("1e-46"), False), (E.RawJSON("1e-300"), False)]


def check_accuracy(sql):
    for acc, good in ACC_CASES:
        p = P(-100, acc=acc)
        if isinstance(acc, E.RawJSON):
            p = E.RawJSON('[{"lat": 28.61, "lng": 77.21, "acc": %s, "t": "%s"}]' % (acc, E.iso(-100)))
            got = outcome(p, sql)
        else:
            got = outcome([p], sql)
        assert got == ((1, 0, True) if good else (0, 1, True)), (acc, got)
    p = P(-100)
    del p["acc"]
    assert outcome([p], sql) == (0, 1, True)
    w = W()
    w.add([P(-100, acc=0.01), P(-50, acc=200)], sql=sql)
    assert sorted(p["accuracy_m"] for p in w.pings()) == [E._to_float(0.01, 4), 200.0]


COORD_CASES = [((90, LNG), True), ((90.0001, LNG), False), ((-90, LNG), True), ((-90.0001, LNG), False),
               ((LAT, 180), True), ((LAT, 180.0001), False), ((LAT, -180), True), ((LAT, -180.0001), False),
               ((0, 0), False), ((0.0099, -0.0099), False), ((-0.0099, 0.0099), False),
               ((0.01, 0), True), ((0, 0.01), True), ((-0.01, 0.0099), True), ((0.0099, -0.01), True),
               ((0, 5), True), ((5, 0), True), ((LAT, LNG), True)]


def check_coordinates(sql):
    for (lat, lng), good in COORD_CASES:
        got = outcome([P(-100, lat=lat, lng=lng)], sql)
        assert got == ((1, 0, True) if good else (0, 1, True)), ((lat, lng), got)


def _malformed():
    t = E.iso(-100)
    out = [("string_elem", "x"), ("number_elem", 5), ("null_elem", None), ("bool_elem", True),
           ("empty_array_elem", []), ("nested_array", [P(-100)]), ("nested_pair", [28.61, 77.21]),
           ("empty_object", {})]
    for key in ("lat", "lng", "acc", "t"):
        p = P(-100)
        del p[key]
        out.append((f"missing_{key}", p))
        out.append((f"null_{key}", P(-100, **{key: None})))
        out.append((f"object_{key}", P(-100, **{key: {"v": 1}})))
        out.append((f"array_{key}", P(-100, **{key: [1]})))
        out.append((f"bool_{key}", P(-100, **{key: True})))
    out += [("string_lat", P(-100, lat="28.61")), ("string_lng", P(-100, lng="77.21")),
            ("string_acc", P(-100, acc="10")), ("numeric_t", P(-100, t=1764657000)),
            ("bad_t", P(-100, t="not a date")), ("empty_t", P(-100, t="")),
            ("t_infinity", P(-100, t="infinity")), ("t_minus_infinity", P(-100, t="-infinity")),
            ("t_year_99999", P(-100, t="99999-01-01T00:00:00+00:00")),
            ("huge_lat", E.RawJSON('{"lat": 1e400, "lng": 77.21, "acc": 10, "t": "%s"}' % t)),
            ("huge_acc", E.RawJSON('{"lat": 28.61, "lng": 77.21, "acc": 1e39, "t": "%s"}' % t))]
    return out


MALFORMED = _malformed()


def _batch(elems):
    parts = [e if isinstance(e, E.RawJSON) else E.json.dumps(e) for e in elems]
    return E.RawJSON("[" + ", ".join(parts) + "]")


def check_malformed(sql):
    for name, el in MALFORMED:
        got = outcome(_batch([el]), sql)
        assert got == (0, 1, True), (name, got)
    # all of them mixed with 5 good points 60 s apart: good ones accepted, every bad one counted
    good = [P(-400 + 60 * i) for i in range(5)]
    mixed = [x for pair in zip(good, [e for _, e in MALFORMED]) for x in pair] + [e for _, e in MALFORMED[5:]]
    w = W()
    r = w.add(_batch(mixed), sql=sql)
    ok(r, 5, len(MALFORMED))
    assert w.times() == [-400.0 + 60 * i for i in range(5)]


def check_identity(sql):
    w = W()
    r = w.add([P(-100, officer_id=OTHER, source="app", officer=OTHER)], sql=sql)
    ok(r, 1, 0)
    (row,) = w.pings(None, None)
    assert row["officer_id"] == UID and row["source"] == "web"
    assert w.calls == [{"p_officer": UID, "p_points": E.to_jsonb([P(-100, officer_id=OTHER, source="app",
                                                                        officer=OTHER)]),
                        "p_source": "web", "p_device": None}]
    # OTHER's call writes OTHER's rows only
    ok(w.add([P(-100)], uid=OTHER, sql=sql), 1, 0)
    assert len(w.pings(OTHER)) == 1 and len(w.pings(UID)) == 1


def check_not_officer(sql):
    for uid in (SLEEPER, ADMIN, STRANGER, None):
        w = W()
        for bad in ([P(-100)], [], None, {}):
            r = w.add(bad, uid=uid, sql=sql)
            assert (r.error, r.sqlstate) == ("not_officer", "P0001"), (uid, bad, r)
        assert w.pings(None, None) == [] and w.calls == []


def check_concurrent_identical_ping(sql):
    """A concurrent session commits the very same (officer, source, t) between our checks and our
    insert: ON CONFLICT DO NOTHING turns it into a counted rejection, never a 23505."""
    w = W()
    w.db.hooks["public.location_pings"] = lambda db: db.ext_insert("public.location_pings", {
        "id": 999, "officer_id": UID, "lat": LAT, "lng": LNG, "accuracy_m": 5.0,
        "recorded_at": -100.0, "source": "web"})
    r = w.add([P(-100), P(-40)], sql=sql)
    ok(r, 1, 1)
    assert w.times() == [-100.0, -40.0]


AFTER_TYPE_CHECK = {"bad_t", "empty_t", "t_infinity", "t_minus_infinity", "t_year_99999", "huge_lat", "huge_acc"}


def _type_check_cond(sql):
    _, action, _, _ = E._compile(sql, "_insert_pings")
    loop = next(x for x in E._tree_nodes(action, "PLpgSQL_stmt_fors")
                if "jsonb_array_elements" in E._q(x["query"]))
    block = loop["body"][0]["PLpgSQL_stmt_block"]
    return E._pexpr(E._q(block["body"][0]["PLpgSQL_stmt_if"]["cond"]))


def check_type_check(sql):
    """D4: every structurally malformed element is rejected by the type check itself (TRUE, not
    NULL), so a missing key never reaches the casts; a well-formed point passes it (FALSE)."""
    cond = _type_check_cond(sql)
    it = Interp6(sql, "_insert_pings", W().db, None)
    for name, el in MALFORMED:
        if name in AFTER_TYPE_CHECK:
            continue
        assert it.ev(cond, {"v_el": E.to_jsonb(el)}) is True, name
    for good in (P(-100), P(-100, acc=0), P(-100, lat=999), P(-100, t="x"), P(-100, extra=1)):
        assert it.ev(cond, {"v_el": E.to_jsonb(good)}) is False, good


def check_lock_key(sql):
    """D2: one advisory lock per (officer, source), taken by every call that may write."""
    w = W()
    w.add([P(-100)], sql=sql)
    w.add([], sql=sql)
    w.ins([P(-100)], source="app", sql=sql)
    w.add([P(-100)], uid=OTHER, sql=sql)
    w.ins([P(-100)], officer=OTHER, source="app", sql=sql)
    assert len(w.db.locks) == 5, w.db.locks
    a, b, c, d, e = w.db.locks
    assert a == b and len({a, c, d, e}) == 4
    f = W(ended=-60.0)
    f.add([P(-120)], sql=sql)
    assert f.db.locks == [a], "a late upload after finishing writes too, so it must lock as well"


BEHAVIOUR = [check_offline_burst, check_replay, check_ten_second_spacing, check_dedupe_window,
             check_dedupe_per_officer_and_source, check_teleport, check_teleport_same_officer_same_source_only,
             check_future, check_twelve_hours, check_work_window, check_not_working, check_empty_array,
             check_bad_input, check_unsorted, check_accuracy, check_coordinates, check_malformed,
             check_identity, check_not_officer, check_concurrent_identical_ping, check_type_check, check_lock_key]


# ================================================================ static checkers

def _stmts(sql):
    return E._parse(sql)


def _fn_sig(objwithargs):
    return [E._typ(a) for a in objwithargs.objargs]


def _create_sig(f):
    ins = (enums.FunctionParameterMode.FUNC_PARAM_IN, enums.FunctionParameterMode.FUNC_PARAM_DEFAULT)
    return [E._typ(p.argType) for p in f.parameters if p.mode in ins]


def check_signatures(sql):
    fs = E._funcs(sql)
    assert set(fs) == {"_insert_pings", "add_pings"}
    assert [p.name for p in fs["_insert_pings"].parameters] == ["p_officer", "p_points", "p_source", "p_device"]
    assert _create_sig(fs["_insert_pings"]) == IP_SIG
    assert [p.name for p in fs["add_pings"].parameters] == ["p_points"], "no officer parameter on add_pings"
    assert _create_sig(fs["add_pings"]) == ["jsonb"]
    for f in fs.values():
        assert E._typ(f.returnType) == "jsonb" and not f.returnType.setof
        assert E._opt(f, "security").arg.boolval is True
        assert E._opt(f, "language").arg.sval == "plpgsql"
        sp = E._opt(f, "set")
        assert sp is not None and sp.arg.name == "search_path" and sp.arg.args[0].val.sval == ""


def _grants(sql, fn):
    out = []
    for s in _stmts(sql):
        if isinstance(s, ast.GrantStmt) and s.objtype == enums.ObjectType.OBJECT_FUNCTION:
            for o in s.objects:
                if o.objname[-1].sval == fn:
                    out.append((s.is_grant, [p.priv_name for p in s.privileges or ()],
                                {g.rolename if g.roletype == enums.RoleSpecType.ROLESPEC_CSTRING else "public"
                                 for g in s.grantees}, [x.sval for x in o.objname], _fn_sig(o)))
    return out


def check_grants(sql):
    fs = E._funcs(sql)
    ip = _grants(sql, "_insert_pings")
    assert ip == [(False, ["execute"], {"public", "anon", "authenticated"}, ["public", "_insert_pings"], IP_SIG)], ip
    ap = _grants(sql, "add_pings")
    assert ap == [(False, ["execute"], {"public", "anon"}, ["public", "add_pings"], ["jsonb"]),
                  (True, ["execute"], {"authenticated"}, ["public", "add_pings"], ["jsonb"])], ap
    # every grant/revoke comes after the CREATE of the function it names
    stmts = _stmts(sql)
    for n in fs:
        created = next(i for i, s in enumerate(stmts) if isinstance(s, ast.CreateFunctionStmt)
                       and s.funcname[-1].sval == n)
        assert all(i > created for i, s in enumerate(stmts) if isinstance(s, ast.GrantStmt)
                   and s.objects[0].objname[-1].sval == n), n


def check_rerunnable(sql):
    stmts = _stmts(sql)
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
            assert not s.replace or n in drops
            assert n in drops and drops[n][0] < i, f"{n} is not dropped first"
            assert drops[n][1] == ["public", n] and drops[n][2] == _create_sig(s), (n, drops[n])
        assert not isinstance(s, (ast.CreateStmt, ast.AlterTableStmt, ast.IndexStmt, ast.CreateEnumStmt)), \
            "006 must not touch tables, indexes or types"


def check_no_dynamic_sql(sql):
    for name in ("_insert_pings", "add_pings"):
        body = E._body(sql, name)
        assert not re.search(r"\bexecute\b", body, re.I), name
        assert not re.search(r"\b(format|quote_ident|quote_literal|quote_nullable)\s*\(", body, re.I), name
        _, action, _, _ = E._compile(sql, name)
        r = repr(action)
        for k in ("dynexecute", "dynfors", "open"):
            assert f"PLpgSQL_stmt_{k}" not in r, (name, k)


def check_schema_qualified(sql):
    for name in ("_insert_pings", "add_pings"):
        for mode, q in E._tree_queries(sql, name):
            for n in E._walk(E._parsed(mode, q)):
                if isinstance(n, ast.RangeVar):
                    assert n.schemaname == "public", (name, n.relname)
                if isinstance(n, ast.FuncCall):
                    fn = E._fn(n)
                    assert "." in fn or fn in {"abs", "now"}, (name, fn)


def check_ping_unique_index_in_004(sql=None):
    """ON CONFLICT DO NOTHING relies on 004's (officer_id, source, recorded_at) unique index."""
    idx = [s for s in E._parse(SQL_004) if isinstance(s, ast.IndexStmt) and s.unique
           and s.relation.relname == "location_pings"]
    assert [tuple(p.name for p in i.indexParams) for i in idx] == [PING_UQ]


def check_serialised_per_officer(sql):
    """The ±25 s check and the insert are check-then-act. Two concurrent add_pings calls of one
    officer (two tabs, or a heartbeat racing an offline flush) both pass the check unless the
    function takes a lock first (pg_advisory_xact_lock keyed on officer and source, or SELECT ...
    FOR UPDATE on the attendance row) before reading location_pings."""
    datums, action, _, _ = E._compile(sql, "_insert_pings")
    qs = [(m, q) for m, q in E._tree_queries(sql, "_insert_pings")]
    first_ping_read = next(i for i, (_, q) in enumerate(qs) if "location_pings" in q)
    locked = False
    for m, q in qs[:first_ping_read]:
        node = E._parsed(m, q)
        if isinstance(node, ast.SelectStmt) and node.lockingClause and "attendance" in q:
            locked = True
        for n in E._walk(node):
            if isinstance(n, ast.FuncCall) and E._fn(n).endswith("pg_advisory_xact_lock"):
                refs = {".".join(f.sval for f in c.fields) for c in E._walk(n) if isinstance(c, ast.ColumnRef)}
                assert {"p_officer", "p_source"} <= refs, refs
                locked = True
    assert locked, "no per-officer lock before the ±25 s duplicate check"


STATIC = [check_signatures, check_grants, check_rerunnable, check_no_dynamic_sql, check_schema_qualified,
          check_ping_unique_index_in_004, check_serialised_per_officer]


# ================================================================ tests on the real file

@pytest.mark.parametrize("fn", ["_insert_pings", "add_pings"])
def test_plpgsql_bodies_parse(fn):
    """Postgres validates PL/pgSQL bodies at CREATE FUNCTION; a syntax error fails the migration."""
    st = next(s for s in pglast.split(SQL_TEXT) if f"create function public.{fn}(" in s)
    assert pglast.parse_plpgsql(st)


@pytest.mark.parametrize("checker", BEHAVIOUR + STATIC, ids=lambda c: c.__name__)
def test_real_file_passes(checker):
    checker(RUN_SQL)


def test_concurrent_batches_are_serialised():
    check_serialised_per_officer(RUN_SQL)


def test_offline_burst_60_points_all_accepted_in_t_order():
    check_offline_burst(RUN_SQL)


def test_same_batch_twice_second_accepts_zero():
    check_replay(RUN_SQL)


def test_ten_second_spacing_one_in_three():
    check_ten_second_spacing(RUN_SQL)


def test_200km_jump_in_60s_rejected():
    w = W()
    ok(w.add([P(-120), P(-60, lat=north(200000))]), 1, 1)


def test_future_tolerance_60_accepted_61_rejected():
    assert outcome([P(60)]) == (1, 0, True)
    assert outcome([P(61)]) == (0, 1, True)


def test_empty_array_while_working():
    ok(W().add([]), 0, 0, True)


@pytest.mark.parametrize("acc,good", ACC_CASES, ids=repr)
def test_accuracy(acc, good):
    if isinstance(acc, E.RawJSON):
        pts = E.RawJSON('[{"lat": 28.61, "lng": 77.21, "acc": %s, "t": "%s"}]' % (acc, E.iso(-100)))
    else:
        pts = [P(-100, acc=acc)]
    assert outcome(pts) == ((1, 0, True) if good else (0, 1, True))


@pytest.mark.parametrize("coords,good", COORD_CASES, ids=repr)
def test_coordinates(coords, good):
    assert outcome([P(-100, lat=coords[0], lng=coords[1])]) == ((1, 0, True) if good else (0, 1, True))


@pytest.mark.parametrize("name,el", MALFORMED, ids=[m[0] for m in MALFORMED])
def test_malformed_element_counted_rejected(name, el):
    assert outcome(_batch([el])) == (0, 1, True)


@pytest.mark.parametrize("n,want", [(0, (0, 0, True)), (1, (1, 0, True)), (60, (60, 0, True)), (61, "bad_input")])
def test_batch_size_boundary(n, want):
    assert outcome([P(-3600 + 30 * i) for i in range(n)]) == want


def test_insert_pings_source_app_is_independent_of_web():
    w = W()
    ok(w.add([P(-100)]), 1, 0)
    ok(w.ins([P(-100)], source="app"), 1, 0)
    assert w.times(source="app") == [-100.0] and w.times() == [-100.0]


def test_another_officers_far_ping_does_not_reject():
    check_teleport_same_officer_same_source_only(RUN_SQL)


@pytest.mark.parametrize("at,want", [(-60, (1, 0, False)), (-59.999, (0, 1, False))], ids=["t_eq_ended", "ended_plus_1ms"])
def test_late_upload_after_finish(at, want):
    """D3: after finish_work, points with started <= t <= ended are still stored; tracking is false."""
    assert outcome([P(at)], started=-3600.0, ended=-60.0) == want


@pytest.mark.parametrize("acc", ["1e-50", "1e-46", "1e-300"])
def test_tiny_positive_accuracy_rejected_without_error(acc):
    """D5: accuracy must be >= 0.01, so a value below real's range is rejected and counted before
    the ::real cast could raise 22003 (which would turn the whole batch into a 500)."""
    pts = E.RawJSON('[{"lat": 28.61, "lng": 77.21, "acc": %s, "t": "%s"}, %s]'
                    % (acc, E.iso(-100), E.json.dumps(P(-40))))
    got = outcome(pts)
    assert got == (1, 1, True), got


# ================================================================ mutation tests

IP, AP = "_insert_pings", "add_pings"


def _m(fn, old, new):
    return lambda sql: E._sub_in(sql, fn, old, new)


def _g(old, new):
    def f(sql):
        assert old in sql, old
        return sql.replace(old, new, 1)
    return f


DEDUPE = ("select 1 into v_inserted from public.location_pings p\n"
          "       where p.officer_id = p_officer and p.source = p_source\n")
PREV = ("select p.lat, p.lng, p.recorded_at into v_prev from public.location_pings p\n"
        "       where p.officer_id = p_officer and p.source = p_source")
NEXT = ("select p.lat, p.lng, p.recorded_at into v_next from public.location_pings p\n"
        "       where p.officer_id = p_officer and p.source = p_source")

MUTATIONS = [
    # coordinates
    ("lat_max_91", check_coordinates, _m(IP, "between -90 and 90", "between -90 and 91")),
    ("lat_min_91", check_coordinates, _m(IP, "between -90 and 90", "between -91 and 90")),
    ("lat_range_open", check_coordinates, _m(IP, "v_lat[v_i] between -90 and 90", "v_lat[v_i] > -90 and v_lat[v_i] < 90")),
    ("lng_max_181", check_coordinates, _m(IP, "between -180 and 180", "between -180 and 181")),
    ("lng_min_181", check_coordinates, _m(IP, "between -180 and 180", "between -181 and 180")),
    ("lng_range_open", check_coordinates, _m(IP, "v_lng[v_i] between -180 and 180", "v_lng[v_i] > -180 and v_lng[v_i] < 180")),
    ("null_island_le", check_coordinates, _m(IP, "abs(v_lat[v_i]) < 0.01", "abs(v_lat[v_i]) <= 0.01")),
    ("null_island_lng_le", check_coordinates, _m(IP, "abs(v_lng[v_i]) < 0.01", "abs(v_lng[v_i]) <= 0.01")),
    ("null_island_or", check_coordinates, _m(IP, "abs(v_lat[v_i]) < 0.01 and abs", "abs(v_lat[v_i]) < 0.01 or abs")),
    ("null_island_dropped", check_coordinates,
     _m(IP, "and not (abs(v_lat[v_i]) < 0.01 and abs(v_lng[v_i]) < 0.01)", "")),
    ("null_island_0_001", check_coordinates, _m(IP, "abs(v_lat[v_i]) < 0.01", "abs(v_lat[v_i]) < 0.001")),
    # accuracy
    ("acc_ge_0", check_accuracy, _m(IP, "v_acc[v_i] >= 0.01", "v_acc[v_i] >= 0")),
    ("acc_gt_0", check_accuracy, _m(IP, "v_acc[v_i] >= 0.01", "v_acc[v_i] > 0")),
    ("acc_ge_0_001", check_accuracy, _m(IP, "v_acc[v_i] >= 0.01", "v_acc[v_i] >= 0.001")),
    ("acc_gt_0_01", check_accuracy, _m(IP, "v_acc[v_i] >= 0.01", "v_acc[v_i] > 0.01")),
    ("acc_ge_0_1", check_accuracy, _m(IP, "v_acc[v_i] >= 0.01", "v_acc[v_i] >= 0.1")),
    ("acc_lt_200", check_accuracy, _m(IP, "v_acc[v_i] <= 200", "v_acc[v_i] < 200")),
    ("acc_le_201", check_accuracy, _m(IP, "v_acc[v_i] <= 200", "v_acc[v_i] <= 201")),
    ("acc_le_100", check_accuracy, _m(IP, "v_acc[v_i] <= 200", "v_acc[v_i] <= 100")),
    ("acc_key_accuracy", check_accuracy, _m(IP, "(v_el ->> 'acc')::double precision", "(v_el ->> 'accuracy')::double precision")),
    ("acc_compared_as_real", check_accuracy, _m(IP, "v_ac := (v_el ->> 'acc')::double precision", "v_ac := (v_el ->> 'acc')::real")),
    ("acc_type_check_lax", check_type_check, _m(IP, "jsonb_typeof(v_el -> 'acc') is distinct from 'number'", "jsonb_typeof(v_el -> 'acc') <> 'number'")),
    ("lat_type_check_lax", check_type_check, _m(IP, "jsonb_typeof(v_el -> 'lat') is distinct from 'number'", "jsonb_typeof(v_el -> 'lat') <> 'number'")),
    ("t_type_check_lax", check_type_check, _m(IP, "jsonb_typeof(v_el -> 't') is distinct from 'string'", "jsonb_typeof(v_el -> 't') <> 'string'")),
    # time
    ("future_61", check_future, _m(IP, "interval '60 seconds'", "interval '61 seconds'")),
    ("future_lt", check_future, _m(IP, "v_t[v_i] <= now()", "v_t[v_i] < now()")),
    ("future_59", check_future, _m(IP, "interval '60 seconds'", "interval '59 seconds'")),
    ("past_13h", check_twelve_hours, _m(IP, "interval '12 hours'", "interval '13 hours'")),
    ("past_11h", check_twelve_hours, _m(IP, "interval '12 hours'", "interval '11 hours'")),
    ("past_gt", check_twelve_hours, _m(IP, "v_t[v_i] >= now()", "v_t[v_i] > now()")),
    ("start_gt", check_work_window, _m(IP, "v_t[v_i] >= v_start", "v_t[v_i] > v_start")),
    ("start_dropped", check_work_window, _m(IP, "and v_t[v_i] >= v_start", "")),
    ("end_dropped", check_work_window, _m(IP, "and (v_end is null or v_t[v_i] <= v_end)", "")),
    ("end_lt", check_work_window, _m(IP, "v_t[v_i] <= v_end", "v_t[v_i] < v_end")),
    ("end_1s_grace", check_work_window, _m(IP, "v_t[v_i] <= v_end", "v_t[v_i] <= v_end + interval '1 seconds'")),
    ("ended_tracking_true", check_work_window, _m(IP, "'tracking', v_end is null)", "'tracking', true)")),
    ("ended_rejects_all", check_work_window, _m(IP, "if v_start is null then", "if v_start is null or v_end is not null then")),
    # not working
    ("not_started_tracks", check_not_working, _m(IP, "if v_start is null then", "if false then")),
    ("not_working_tracking_true", check_not_working, _m(IP, "v_n, 'tracking', false", "v_n, 'tracking', true")),
    ("not_working_rejected_0", check_not_working, _m(IP, "'rejected', v_n, 'tracking', false",
                                                     "'rejected', 0, 'tracking', false")),
    ("any_day", check_not_working, _m(IP, "and a.work_date = public.ist_today()", "")),
    # dedupe
    ("dedupe_24", check_dedupe_window, _m(IP, "interval '25 seconds'", "interval '24 seconds'")),
    ("dedupe_26", check_dedupe_window, _m(IP, "interval '25 seconds'", "interval '26 seconds'")),
    ("dedupe_ge", check_dedupe_window, _m(IP, "p.recorded_at > v_t[v_i] - interval", "p.recorded_at >= v_t[v_i] - interval")),
    ("dedupe_le", check_dedupe_window, _m(IP, "p.recorded_at < v_t[v_i] + interval", "p.recorded_at <= v_t[v_i] + interval")),
    ("dedupe_past_only", check_dedupe_window,
     _m(IP, "and p.recorded_at < v_t[v_i] + interval '25 seconds'", "and p.recorded_at <= v_t[v_i]")),
    ("dedupe_any_source", check_dedupe_per_officer_and_source,
     _m(IP, DEDUPE, DEDUPE.replace(" and p.source = p_source", ""))),
    ("dedupe_any_officer", check_dedupe_per_officer_and_source,
     _m(IP, DEDUPE, DEDUPE.replace("p.officer_id = p_officer and ", ""))),
    ("dedupe_dropped", check_ten_second_spacing, _m(IP, "      if found then\n        v_ok := false;", "      if false then\n        v_ok := false;")),
    ("replay_inserts_again", check_replay, lambda sql: _m(IP, "      on conflict do nothing;", ";")(
        _m(IP, "      if found then\n        v_ok := false;", "      if false then\n        v_ok := false;")(sql))),
    # teleport
    ("teleport_160", check_teleport, _m(IP, "> 150000.0 / 3600.0 * extract(epoch from v_t[v_i] - v_prev",
                                        "> 160000.0 / 3600.0 * extract(epoch from v_t[v_i] - v_prev")),
    ("teleport_140", check_teleport, _m(IP, "> 150000.0 / 3600.0 * extract(epoch from v_t[v_i] - v_prev",
                                        "> 140000.0 / 3600.0 * extract(epoch from v_t[v_i] - v_prev")),
    ("teleport_next_160", check_teleport, _m(IP, "> 150000.0 / 3600.0 * extract(epoch from v_next",
                                             "> 160000.0 / 3600.0 * extract(epoch from v_next")),
    ("teleport_prev_off", check_teleport, _m(IP, "if found and public.haversine_m(v_prev", "if false and public.haversine_m(v_prev")),
    ("teleport_next_off", check_teleport, _m(IP, "if found and public.haversine_m(v_next", "if false and public.haversine_m(v_next")),
    ("teleport_prev_any_officer", check_teleport_same_officer_same_source_only,
     _m(IP, PREV, PREV.replace("p.officer_id = p_officer and ", ""))),
    ("teleport_prev_any_source", check_teleport_same_officer_same_source_only,
     _m(IP, PREV, PREV.replace(" and p.source = p_source", ""))),
    ("teleport_next_any_officer", check_teleport_same_officer_same_source_only,
     _m(IP, NEXT, NEXT.replace("p.officer_id = p_officer and ", ""))),
    ("teleport_next_any_source", check_teleport_same_officer_same_source_only,
     _m(IP, NEXT, NEXT.replace(" and p.source = p_source", ""))),
    # batch handling
    ("unsorted", check_unsorted, _m(IP, "order by v_t[g], g", "order by g")),
    ("unsorted_burst", check_offline_burst, _m(IP, "order by v_t[g], g", "order by g")),
    ("max_61", check_bad_input, _m(IP, "jsonb_array_length(p_points) > 60", "jsonb_array_length(p_points) > 61")),
    ("max_59", check_bad_input, _m(IP, "jsonb_array_length(p_points) > 60", "jsonb_array_length(p_points) > 59")),
    ("non_array_ok", check_bad_input, _m(IP, "or pg_catalog.jsonb_typeof(p_points) <> 'array'\n", "\n")),
    ("null_ok", check_bad_input, _m(IP, "if p_points is null or", "if")),
    ("no_exception_handler", check_malformed, _m(IP, "    exception when others then\n      v_rejected := v_rejected + 1;\n", "")),
    ("no_on_conflict", check_concurrent_identical_ping, _m(IP, "      on conflict do nothing;", ";")),
    ("rowcount_ignored", check_concurrent_identical_ping, _m(IP, "if v_inserted = 1 then", "if true then")),
    ("empty_not_tracking", check_empty_array, _m(IP, "'tracking', v_end is null)", "'tracking', v_accepted > 0)")),
    # identity and gates
    ("ap_source_app", check_identity, _m(AP, "p_points, 'web', null)", "p_points, 'app', null)")),
    ("ap_officer_from_json", check_identity,
     _m(AP, "public._insert_pings(auth.uid(), p_points", "public._insert_pings(coalesce((p_points -> 0 ->> 'officer_id')::uuid, auth.uid()), p_points")),
    ("ap_no_gate", check_not_officer, _m(AP, "if not public.is_active_officer() then", "if false then")),
    ("ap_gate_after", check_not_officer, _m(AP, "if not public.is_active_officer() then", "if auth.uid() is null then")),
    # lock (D2)
    ("lock_dropped", check_serialised_per_officer,
     _m(IP, "  perform pg_catalog.pg_advisory_xact_lock(", "  perform pg_catalog.abs(")),
    ("lock_dropped_behaviour", check_lock_key,
     _m(IP, "  perform pg_catalog.pg_advisory_xact_lock(", "  perform pg_catalog.abs(")),
    ("lock_officer_only", check_lock_key, _m(IP, "p_officer::text || ':' || p_source", "p_officer::text")),
    ("lock_global", check_lock_key, _m(IP, "'pings:' || p_officer::text || ':' || p_source", "'pings'")),
    ("lock_after_reads", check_serialised_per_officer, lambda sql: _m(
        IP, "    if v_ok then\n      insert into",
        "    if v_ok then\n      perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended("
        "'pings:' || p_officer::text || ':' || p_source, 0));\n      insert into")(
        _m(IP, "  perform pg_catalog.pg_advisory_xact_lock(", "  perform pg_catalog.abs(")(sql))),
    # static
    ("ip_grant_authenticated", check_grants, _g("from public, anon, authenticated;", "from public, anon;")),
    ("ap_grant_anon", check_grants, _g("to authenticated;", "to authenticated, anon;")),
    ("ip_granted", check_grants, _g("revoke execute on function public._insert_pings(uuid, jsonb, text, uuid) from public, anon, authenticated;",
                                    "revoke execute on function public._insert_pings(uuid, jsonb, text, uuid) from public, anon, authenticated;\n"
                                    "grant execute on function public._insert_pings(uuid, jsonb, text, uuid) to service_role, authenticated;")),
    ("ap_officer_param", check_signatures, _g("create function public.add_pings(p_points jsonb)",
                                              "create function public.add_pings(p_points jsonb, p_officer uuid default null)")),
    ("ip_invoker", check_signatures, _m(IP, "language plpgsql security definer", "language plpgsql security invoker")),
    ("ap_no_search_path", check_signatures, _m(AP, " set search_path = ''", "")),
    ("ip_drop_missing", check_rerunnable, _g("drop function if exists public._insert_pings(uuid, jsonb, text, uuid);\n", "")),
    ("ap_drop_wrong_sig", check_rerunnable, _g("drop function if exists public.add_pings(jsonb);", "drop function if exists public.add_pings(json);")),
    ("dynamic_sql", check_no_dynamic_sql, _m(IP, "  v_n := pg_catalog.jsonb_array_length(p_points);",
                                             "  v_n := pg_catalog.jsonb_array_length(p_points);\n  execute 'select 1';")),
    ("unqualified_table", check_schema_qualified, _m(IP, "from public.location_pings p\n       where p.officer_id = p_officer and p.source = p_source\n         and p.recorded_at > v_t",
                                                     "from location_pings p\n       where p.officer_id = p_officer and p.source = p_source\n         and p.recorded_at > v_t")),
]


@pytest.mark.parametrize("name,checker,mutate", MUTATIONS, ids=[m[0] for m in MUTATIONS])
def test_mutation_is_caught(name, checker, mutate):
    mutated = mutate(RUN_SQL)
    assert mutated != RUN_SQL
    pglast.parse_sql(mutated)
    st = next(s for s in pglast.split(mutated) if "create function public._insert_pings(" in s)
    pglast.parse_plpgsql(st)   # a mutation must stay valid PL/pgSQL, else it proves nothing
    with pytest.raises(AssertionError):
        checker(mutated)


def test_mutation_ids_unique():
    names = [m[0] for m in MUTATIONS]
    assert len(names) == len(set(names))


def test_every_behaviour_checker_has_a_mutant():
    killed = {m[1] for m in MUTATIONS}
    missing = [c.__name__ for c in BEHAVIOUR + STATIC if c not in killed and c is not check_ping_unique_index_in_004]
    assert not missing, missing
