// D1: the demo dataset (demo/data.ts), its fake-Supabase loader and RPC stand-ins, and the DEV-only SQL.
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { decryptPhone, phoneHash } from "@/lib/crypto";
import { generateDemo, haversineM, type Demo } from "@/demo/data";
import { demoState, registerDemoRpcs } from "@/demo/fake";
import { buildSql } from "@/scripts/demo-sql";
import { FAKE_ANON_KEY, createFake } from "./fake-supabase/handler";

const dataKey = Buffer.alloc(32, 7);
const hashKey = Buffer.alloc(32, 9);
const NOW = new Date("2026-12-03T05:30:00Z"); // 11:00 IST, a Thursday
const TODAY = "2026-12-03";
const without = (s: Record<string, unknown>, ...keys: string[]) => Object.fromEntries(Object.entries(s).filter(([k]) => !keys.includes(k)));
const stripEnc = (x: Demo) => ({ ...x, shops: x.shops.map((s) => without(s, "phone_enc")) });

let d: Demo;
beforeAll(() => {
  d = generateDemo({ now: NOW, dataKey, hashKey });
});

const officers = () => d.profiles.filter((p) => p.role === "officer");
const idOf = (username: string) => d.profiles.find((p) => p.username === username)!.id;
const msOf = (iso: string) => Date.parse(iso);

describe("determinism", () => {
  it("same seed and clock give the same data (phone_enc aside, which uses a random IV)", () => {
    const again = generateDemo({ now: NOW, dataKey, hashKey });
    expect(stripEnc(again)).toEqual(stripEnc(d));
    d.shops.forEach((s, i) => expect(decryptPhone(again.shops[i]!.phone_enc, dataKey)).toBe(decryptPhone(s.phone_enc, dataKey)));
  });
  it("a different seed gives different data", () => {
    const other = generateDemo({ now: NOW, dataKey, hashKey, seed: 7 });
    expect(other.visits.map((v) => v.created_at)).not.toEqual(d.visits.map((v) => v.created_at));
  });
  it("an earlier day is unchanged when generating a day later", () => {
    const later = generateDemo({ now: new Date(NOW.getTime() + 86_400_000), dataKey, hashKey });
    const day = "2026-11-20";
    expect(later.attendance.filter((a) => a.work_date === day)).toEqual(d.attendance.filter((a) => a.work_date === day));
    expect(later.visits.filter((v) => v.created_at.startsWith("2026-11-20") || v.created_at.startsWith("2026-11-19T18"))).toEqual(
      d.visits.filter((v) => v.created_at.startsWith("2026-11-20") || v.created_at.startsWith("2026-11-19T18")),
    );
  });
  it("never uses Math.random", async () => {
    const { readFileSync } = await import("node:fs");
    expect(readFileSync("demo/data.ts", "utf8")).not.toMatch(/Math\.random/);
  });
});

describe("people and places", () => {
  it("has 8 officers and 1 admin, Suresh inactive, two Ravis", () => {
    expect(officers()).toHaveLength(8);
    expect(d.profiles.filter((p) => p.role === "admin").map((p) => p.full_name)).toEqual(["Meenakshi Iyer"]);
    expect(officers().filter((p) => !p.active).map((p) => p.full_name)).toEqual(["Suresh Nair"]);
    expect(officers().filter((p) => p.full_name.startsWith("Ravi ")).map((p) => p.full_name).sort()).toEqual(["Ravi Kumar", "Ravi Shankar"]);
    for (const n of ["Karthik Subramanian", "Lakshmi Narayanan", "Arjun Reddy", "Priya Venkatesh", "Divya Krishnan"]) {
      expect(officers().map((p) => p.full_name)).toContain(n);
    }
  });
  it("covers the seven HQs and real neighbourhood beats", () => {
    expect(new Set(officers().map((p) => p.hq))).toEqual(new Set(["Chennai", "Madurai", "Coimbatore", "Bengaluru", "Hyderabad", "Kochi", "Tiruchirappalli"]));
    const beats = new Set(d.attendance.map((a) => a.beat));
    for (const b of ["T. Nagar – Pondy Bazaar", "Anna Nagar", "Gandhipuram", "Jayanagar 4th Block", "Kukatpally", "Edappally"]) expect(beats).toContain(b);
    expect(d.attendance.some((a) => /^Sri .* (Agencies|Distributors)$/.test(a.distributor_name))).toBe(true);
  });
  it("has unique usernames, names, shop names, shopkeepers and phones", () => {
    const uniq = (xs: string[]) => expect(new Set(xs).size).toBe(xs.length);
    uniq(d.profiles.map((p) => p.username));
    uniq(d.profiles.map((p) => p.full_name));
    uniq(d.shops.map((s) => s.name));
    uniq(d.shops.map((s) => s.shopkeeper_name));
    uniq(d.shops.map((s) => s.phone_hash));
    for (const p of d.profiles) expect(p.username).toMatch(/^[a-z0-9_.]{3,30}$/);
  });
  it("has about 60 shops with Tamil-style names", () => {
    expect(d.shops).toHaveLength(60);
    expect(d.shops.some((s) => s.name === "Sri Murugan Stores")).toBe(true);
    expect(d.shops.some((s) => s.name === "Ananda Bhavan Provisions")).toBe(true);
    expect(d.shops.some((s) => s.name === "Lakshmi Tea Stall")).toBe(true);
  });
});

describe("window and counts", () => {
  const startMs = Date.parse(`${TODAY}T00:00:00Z`) - 29 * 86_400_000 - 330 * 60_000;
  it("covers exactly the last 30 IST days", () => {
    expect(d.days).toHaveLength(30);
    expect(d.days[0]).toBe("2026-11-04");
    expect(d.days[29]).toBe(TODAY);
    for (const a of d.attendance) expect(d.days).toContain(a.work_date);
    for (const v of d.visits) expect(msOf(v.created_at)).toBeGreaterThanOrEqual(startMs);
    for (const v of d.visits) expect(msOf(v.created_at)).toBeLessThanOrEqual(NOW.getTime());
    for (const p of d.location_pings) {
      expect(msOf(p.recorded_at)).toBeGreaterThanOrEqual(startMs);
      expect(msOf(p.recorded_at)).toBeLessThanOrEqual(NOW.getTime());
    }
  });
  it("gives each officer 5-12 visits on every finished working day, about 40% orders", () => {
    const finished = d.attendance.filter((a) => a.work_date !== TODAY);
    expect(finished.length).toBeGreaterThan(100);
    for (const a of finished) {
      const n = d.visits.filter((v) => v.attendance_id === a.id).length;
      expect(n, `${a.officer_id} ${a.work_date}`).toBeGreaterThanOrEqual(5);
      expect(n).toBeLessThanOrEqual(12);
    }
    const share = d.visits.filter((v) => v.outcome === "order").length / d.visits.length;
    expect(share).toBeGreaterThan(0.33);
    expect(share).toBeLessThan(0.47);
  });
  it("has no work on Sundays (past days) and none for Suresh in the last 9 days", () => {
    for (const a of d.attendance.filter((x) => x.work_date !== TODAY)) expect(new Date(`${a.work_date}T00:00:00Z`).getUTCDay()).not.toBe(0);
    const suresh = idOf("suresh.nair");
    const recent = d.attendance.filter((a) => a.officer_id === suresh && a.work_date > "2026-11-24");
    expect(recent).toHaveLength(0);
    expect(d.attendance.some((a) => a.officer_id === suresh)).toBe(true);
  });
  it("has joint working with consistent role and name", () => {
    const joint = d.attendance.filter((a) => a.joint_working);
    expect(joint.length).toBeGreaterThan(10);
    for (const a of d.attendance) {
      if (a.joint_working) expect([a.joint_role, a.joint_name]).toEqual([expect.stringMatching(/^(TSM|SSO)$/), expect.stringMatching(/\S/)]);
      else expect([a.joint_role, a.joint_name]).toEqual([null, null]);
    }
  });
});

describe("values", () => {
  it("phones are valid Indian mobile numbers that decrypt and hash back", () => {
    for (const s of d.shops) {
      const phone = decryptPhone(s.phone_enc, dataKey);
      expect(phone).toMatch(/^[6-9]\d{9}$/);
      expect(phone).toMatch(/^98765/);
      expect(phoneHash(phone!, hashKey)).toBe(s.phone_hash);
      expect(decryptPhone(s.phone_enc, Buffer.alloc(32, 1))).toBeNull();
    }
  });
  it("order values are within 500..25000 and only orders carry them", () => {
    const orders = d.visits.filter((v) => v.outcome === "order");
    expect(orders.length).toBeGreaterThan(100);
    for (const v of orders) {
      expect(v.order_value!).toBeGreaterThanOrEqual(500);
      expect(v.order_value!).toBeLessThanOrEqual(25_000);
      expect(v.order_notes).toMatch(/\S/);
      expect(v.not_converted_reason).toBeNull();
    }
    for (const v of d.visits.filter((x) => x.outcome === "not_converted")) {
      expect([v.order_value, v.order_notes]).toEqual([null, null]);
      expect(v.not_converted_reason).toMatch(/\S/);
    }
    expect(Math.max(...orders.map((v) => v.order_value!))).toBeGreaterThan(10_000);
  });
  it("contains no production-looking values", () => {
    const text = JSON.stringify({ ...stripEnc(d), storage: undefined, shops: d.shops.map((s) => without(s, "phone_enc", "phone_hash")) });
    expect(text).not.toMatch(/supabase\.co|eyJ[A-Za-z0-9_-]{10,}|https?:\/\/|@|AIza|service_role|-----BEGIN/);
    expect(text).not.toMatch(/(?<![\w-])[A-Za-z0-9+/]{40,}={0,2}(?![\w-])/);
  });
  it("ids are unique per table", () => {
    for (const t of [d.shops, d.attendance, d.visits, d.photos, d.daily_reports] as { id: string }[][]) expect(new Set(t.map((r) => r.id)).size).toBe(t.length);
    expect(new Set(d.visits.map((v) => v.client_key)).size).toBe(d.visits.length);
  });
  it("every shop was created by an officer no later than its first visit", () => {
    for (const s of d.shops) {
      const first = Math.min(...d.visits.filter((v) => v.shop_id === s.id).map((v) => msOf(v.created_at)));
      expect(msOf(s.created_at)).toBeLessThanOrEqual(first);
      expect(officers().map((p) => p.id)).toContain(s.created_by);
    }
  });
});

describe("today (live map)", () => {
  const att = (u: string) => d.attendance.find((a) => a.officer_id === idOf(u) && a.work_date === TODAY);
  const last = (u: string) => d.location_pings.filter((p) => p.officer_id === idOf(u)).map((p) => msOf(p.recorded_at)).sort((a, b) => a - b).at(-1);
  it("has a spread of statuses", () => {
    expect(att("karthik.subramanian")?.work_started_at).toBeTruthy();
    expect(att("karthik.subramanian")?.work_ended_at).toBeNull();
    expect(att("lakshmi.narayanan")?.work_ended_at).toBeTruthy();
    expect(d.daily_reports.some((r) => r.officer_id === idOf("lakshmi.narayanan") && r.work_date === TODAY && r.read_at === null)).toBe(true);
    expect(att("priya.venkatesh")).toBeTruthy();
    expect(att("priya.venkatesh")?.work_started_at).toBeNull();
    expect(att("ravi.kumar")).toBeUndefined();
    expect(att("suresh.nair")).toBeUndefined();
  });
  it("has fresh pings for working officers and a stale last ping for the location-off officer", () => {
    expect(NOW.getTime() - last("karthik.subramanian")!).toBeLessThan(2 * 60_000);
    expect(NOW.getTime() - last("divya.krishnan")!).toBeLessThan(2 * 60_000);
    expect(NOW.getTime() - last("arjun.reddy")!).toBeGreaterThan(10 * 60_000);
    expect(att("arjun.reddy")?.work_ended_at).toBeNull();
  });
  it("pings arrive about every 60 s on recent days, with a gap over 5 minutes on some", () => {
    const deltas: number[] = [];
    let gaps = 0;
    for (const a of d.attendance.filter((x) => x.work_date >= "2026-12-02")) {
      const ts = d.location_pings.filter((p) => p.officer_id === a.officer_id && p.recorded_at.startsWith(a.work_date.slice(0, 7))).map((p) => msOf(p.recorded_at));
      const day = ts.filter((t) => t >= msOf(a.work_started_at ?? a.checked_in_at) && t < msOf(a.work_started_at ?? a.checked_in_at) + 86_400_000).sort((x, y) => x - y);
      for (let i = 1; i < day.length; i++) {
        const dt = (day[i]! - day[i - 1]!) / 1000;
        deltas.push(dt);
        if (dt > 300) gaps++;
      }
    }
    deltas.sort((x, y) => x - y);
    const median = deltas[Math.floor(deltas.length / 2)]!;
    expect(median).toBeGreaterThan(50);
    expect(median).toBeLessThan(70);
    expect(gaps).toBeGreaterThan(0);
  });
  it("keeps visits near their shops mostly, with a few far ones", () => {
    const far = d.photos.filter((p) => p.distance_from_shop_m != null && p.distance_from_shop_m > 150).length;
    expect(far).toBeGreaterThan(0);
    expect(far).toBeLessThan(d.photos.length / 4);
    const shop = new Map(d.shops.map((s) => [s.id, s]));
    const v = d.visits[0]!;
    expect(haversineM(v, shop.get(v.shop_id)!)).toBeLessThan(500);
  });
});

describe("media", () => {
  it("has placeholder JPEGs for photos and selfies in the fake storage", () => {
    expect(d.photos.length).toBeGreaterThan(100);
    for (const p of d.photos) {
      const o = d.storage[p.path];
      expect(o, p.path).toBeDefined();
      expect(o!.contentType).toBe("image/jpeg");
      expect(Buffer.from(o!.data, "base64").subarray(0, 2).toString("hex")).toBe("ffd8");
      expect(p.path.startsWith(p.kind === "checkin_selfie" ? "checkin-selfies/" : "visit-photos/")).toBe(true);
      expect(p.path).toContain(`/${p.officer_id}/`);
    }
    for (const v of d.visits.filter((x) => x.audio_path)) expect(d.storage[v.audio_path!]).toBeDefined();
  });
  it("has three photos per recent visit", () => {
    const v = d.visits.find((x) => x.created_at.startsWith("2026-12-02"))!;
    expect(d.photos.filter((p) => p.visit_id === v.id).map((p) => p.kind).sort()).toEqual(["shop_banner", "shop_front", "shop_selfie"]);
  });
});

describe("reports", () => {
  it("mixes sent and auto-sent, read and unread, with a visit_list", () => {
    expect(d.daily_reports.some((r) => r.sent_via === "finish")).toBe(true);
    expect(d.daily_reports.some((r) => r.sent_via === "auto")).toBe(true);
    expect(d.daily_reports.some((r) => r.read_at === null)).toBe(true);
    expect(d.daily_reports.some((r) => r.read_at !== null)).toBe(true);
    const r = d.daily_reports.find((x) => x.work_date !== TODAY)!;
    const a = d.attendance.find((x) => x.officer_id === r.officer_id && x.work_date === r.work_date)!;
    expect(r.summary.visits).toBe(d.visits.filter((v) => v.attendance_id === a.id).length);
    expect((r.summary.visit_list as unknown[]).length).toBe(r.summary.visits);
    expect(Number(r.summary.km)).toBeGreaterThan(0);
  });
});

describe("fake Supabase loader and RPC stand-ins", () => {
  type Rec = { full_name: string; status: string; visits: number; order_value: number; read_at: string };
  type Out = { daily: Rec[]; per_officer?: Rec[]; new_shops: number; visits: number } & Rec;
  const rpc = async <T = Rec[]>(fake: ReturnType<typeof createFake>, name: string, args: object, user: string) => {
    const res = await fake.handle(
      new Request(`http://fake/rest/v1/rpc/${name}`, {
        method: "POST",
        headers: { apikey: FAKE_ANON_KEY, authorization: `Bearer ${fake.tokenFor(user)}`, "content-type": "application/json" },
        body: JSON.stringify(args),
      }),
    );
    return { status: res.status, body: (await res.json()) as T };
  };
  const loaded = () => {
    const fake = createFake();
    fake.seed(demoState(d));
    fake.setClock(() => NOW.getTime());
    registerDemoRpcs(fake, () => NOW);
    return fake;
  };
  const admin = () => idOf("meenakshi.iyer");

  it("reports_for_day lists the 7 active officers with statuses, admin only", async () => {
    const fake = loaded();
    const { body } = await rpc(fake, "reports_for_day", { p_date: TODAY }, admin());
    expect(body).toHaveLength(7);
    const status = Object.fromEntries(body.map((r) => [r.full_name, r.status]));
    expect(status).toMatchObject({ "Karthik Subramanian": "working", "Lakshmi Narayanan": "sent", "Priya Venkatesh": "checked_in", "Ravi Kumar": "not_checked_in" });
    const res = await rpc(fake, "reports_for_day", { p_date: TODAY }, idOf("karthik.subramanian"));
    expect(res.status).toBe(400);
  });
  it("mark_report_read keeps the first read_at", async () => {
    const fake = loaded();
    const r = d.daily_reports.find((x) => x.read_at === null)!;
    const first = await rpc<Rec>(fake, "mark_report_read", { p_id: r.id }, admin());
    expect(first.body.read_at).toBe(NOW.toISOString());
    fake.setClock(() => NOW.getTime() + 3600_000);
    registerDemoRpcs(fake, () => new Date(NOW.getTime() + 3600_000));
    const second = await rpc<Rec>(fake, "mark_report_read", { p_id: r.id }, admin());
    expect(second.body.read_at).toBe(NOW.toISOString());
  });
  it("analytics totals match the dataset", async () => {
    const fake = loaded();
    const { body } = await rpc<Out>(fake, "analytics", { p_days: 30 }, admin());
    expect(body.daily).toHaveLength(30);
    expect(body.daily.reduce<number>((t, x) => t + x.visits, 0)).toBe(d.visits.length);
    expect(body.per_officer!.reduce<number>((t, x) => t + x.visits, 0)).toBe(d.visits.length);
    expect(body.per_officer!.reduce<number>((t, x) => t + x.order_value, 0)).toBe(d.visits.reduce((t, v) => t + (v.order_value ?? 0), 0));
    expect(body.new_shops).toBe(60);
    expect((await rpc(fake, "analytics", { p_days: 5 }, admin())).status).toBe(400);
  });
  it("sales_summary filters by officer", async () => {
    const fake = loaded();
    const k = idOf("karthik.subramanian");
    const { body } = await rpc<Out>(fake, "sales_summary", { p_from: d.days[0], p_to: TODAY, p_officer: k }, admin());
    expect(body.visits).toBe(d.visits.filter((v) => v.officer_id === k).length);
    expect(body.per_officer).toBeUndefined();
  });
  it("visits_v rows join shop and officer names", () => {
    const rows = demoState(d).tables.visits_v!;
    expect(rows).toHaveLength(d.visits.length);
    expect(rows[0]).toMatchObject({ officer_name: expect.any(String), shop_name: expect.any(String), work_date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
  });
});

describe("demo.sql generator", () => {
  const sql = () => buildSql(d, "test key");
  it("is marked DEV ONLY, idempotent and never writes auth users", () => {
    const s = sql();
    expect(s.split("\n")[0]).toMatch(/DEV ONLY/);
    expect(s).toMatch(/NEVER RUN THIS IN PRODUCTION/);
    expect(s).not.toMatch(/insert into auth\./i);
    expect(s).not.toMatch(/insert into public\.profiles/i);
    for (const t of ["shops", "attendance", "visits", "photos", "daily_reports"]) expect(s).toContain(`insert into public.${t}`);
    const code = s.replace(/^--.*$/gm, "");
    const inserts = code.match(/^insert into public\.\w+/gm)!.length;
    expect(code.match(/on conflict do nothing/g)!.length + code.match(/where not exists/g)!.length).toBe(inserts);
    expect(s).toMatch(/^begin;$/m);
    expect(s).toMatch(/^commit;$/m);
  });
  it("references profiles by username, never by generated profile id", () => {
    const s = sql();
    expect(s).toContain("'karthik.subramanian'");
    expect(s).toContain("join _demo_p p on p.username = v.u");
    for (const p of d.profiles) expect(s).not.toContain(p.id);
  });
  it("escapes quotes and carries every row", () => {
    const s = sql();
    expect(s).toContain("'T. Nagar – Pondy Bazaar'");
    expect(s.match(new RegExp(d.visits[0]!.id, "g"))).toHaveLength(1 + d.photos.filter((p) => p.visit_id === d.visits[0]!.id).length);
    expect(s.length).toBeGreaterThan(100_000);
  });
});
