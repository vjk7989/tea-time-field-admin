/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  anonClient, checkIn, createLiveUser, fullDay, istDay, JPEG, liveEnabled, purgeLiveUsers, rpc, serviceClient,
  startWork, upload, type LiveUser,
} from "./setup";

// RLS, storage and role-escalation checks (T4.2b AC 1-3, 5-8). Live project only.
describe.skipIf(!liveEnabled)("live RLS", () => {
  let A: LiveUser, B: LiveUser, ADMIN: LiveUser;
  let bDay: Awaited<ReturnType<typeof fullDay>>;
  let bObject: string; // B's selfie object name (bucket checkin-selfies)
  const svc = () => serviceClient();

  beforeAll(async () => {
    try {
      A = await createLiveUser("officer", "Live A");
      B = await createLiveUser("officer", "Live B");
      ADMIN = await createLiveUser("admin", "Live Admin");
      const aci = await checkIn(A);
      if (aci.error) throw new Error(`A check_in failed: ${aci.error.message}`);
      bDay = await fullDay(B);
      const { data } = await svc().from("photos").select("path").eq("attendance_id", bDay.attendanceId).eq("kind", "checkin_selfie").single();
      bObject = String(data?.path).replace(/^checkin-selfies\//, "");
    } catch (e) {
      await purgeLiveUsers();
      throw e;
    }
  });
  afterAll(async () => {
    await purgeLiveUsers();
  });

  describe("table isolation", () => {
    it.each(["attendance", "visits", "photos", "location_pings", "daily_reports"])("officer A cannot read B's %s", async (table) => {
      const other = await A.client.from(table).select("officer_id").eq("officer_id", B.id);
      expect(other.error).toBeNull();
      expect(other.data).toEqual([]);
      const all = await A.client.from(table).select("officer_id");
      expect(all.error).toBeNull();
      expect((all.data ?? []).every((r: any) => r.officer_id === A.id)).toBe(true);
    });

    it("A cannot read B's profile, unvisited shops, or employee_today_v rows", async () => {
      const prof = await A.client.from("profiles").select("id");
      expect((prof.data ?? []).map((r: any) => r.id)).toEqual([A.id]);
      const shops = await A.client.from("shops").select("id");
      expect(shops.data).toEqual([]); // B's shop is not one A visited
      const view = await A.client.from("employee_today_v").select("id");
      expect(view.error).toBeNull();
      expect((view.data ?? []).map((r: any) => r.id)).toEqual([A.id]);
    });

    it("no direct writes to any table", async () => {
      const row = { officer_id: A.id };
      for (const t of ["profiles", "shops", "attendance", "visits", "photos", "location_pings", "daily_reports"]) {
        const ins = await A.client.from(t).insert(row);
        expect(ins.error, `insert ${t}`).not.toBeNull();
        const upd = await A.client.from(t).update({ officer_id: A.id }).eq("officer_id", B.id).select();
        expect(upd.error || (upd.data ?? []).length === 0, `update ${t}`).toBeTruthy();
        const del = await A.client.from(t).delete().eq("officer_id", B.id).select();
        expect(del.error || (del.data ?? []).length === 0, `delete ${t}`).toBeTruthy();
      }
      // the data is intact (service role view)
      const att = await svc().from("attendance").select("id").eq("officer_id", B.id);
      expect(att.data).toHaveLength(1);
      const role = await svc().from("profiles").select("role").eq("id", A.id).single();
      expect(role.data?.role).toBe("officer");
    });

    it("cannot call the builder or auto_reports (not even with the service key)", async () => {
      const args = { p_officer: B.id, p_date: istDay(), p_via: "auto" };
      expect((await rpc(A.client, "build_daily_report", args)).error).not.toBeNull();
      expect((await rpc(A.client, "auto_reports")).error).not.toBeNull();
      expect((await rpc(ADMIN.client, "auto_reports")).error).not.toBeNull();
      expect((await rpc(svc(), "auto_reports")).error).not.toBeNull();
      expect((await rpc(svc(), "build_daily_report", args)).error).not.toBeNull();
      expect((await rpc(svc(), "purge_old_pings")).error).not.toBeNull();
    });
  });

  describe("storage", () => {
    it("cannot read, sign, upload into or overwrite B's objects", async () => {
      const dl = await A.client.storage.from("checkin-selfies").download(bObject);
      expect(dl.error).not.toBeNull();
      const signed = await A.client.storage.from("checkin-selfies").createSignedUrl(bObject, 60);
      expect(signed.error).not.toBeNull();
      const into = await upload(A.client, "visit-photos", B.id);
      expect(into.error).not.toBeNull();
      const over = await A.client.storage.from("checkin-selfies").upload(bObject, JPEG, { contentType: "image/jpeg", upsert: true });
      expect(over.error).not.toBeNull();
    });

    it("cannot delete (own or B's); the object survives", async () => {
      const own = await upload(A.client, "visit-photos", A.id);
      expect(own.error).toBeNull();
      await A.client.storage.from("visit-photos").remove([own.name]);
      await A.client.storage.from("checkin-selfies").remove([bObject]);
      const mine = await svc().storage.from("visit-photos").download(own.name);
      expect(mine.error).toBeNull();
      const theirs = await svc().storage.from("checkin-selfies").download(bObject);
      expect(theirs.error).toBeNull();
    });

    it("wrong mime and over 5 MB are rejected", async () => {
      const png = await upload(A.client, "visit-photos", A.id, { type: "image/png", ext: "jpg" });
      expect(png.error).not.toBeNull();
      const big = await upload(A.client, "visit-photos", A.id, { bytes: Buffer.alloc(5 * 1024 * 1024 + 1) });
      expect(big.error).not.toBeNull();
      const audioAsImage = await upload(A.client, "visit-audio", A.id, { type: "image/jpeg", ext: "webm" });
      expect(audioAsImage.error).not.toBeNull();
    });
  });

  describe("anon key alone", () => {
    it("reads nothing and calls nothing", async () => {
      const anon = anonClient();
      for (const t of ["profiles", "shops", "attendance", "visits", "photos", "location_pings", "daily_reports", "employee_today_v"]) {
        const r = await anon.from(t).select("*");
        expect(r.error || (r.data ?? []).length === 0, t).toBeTruthy();
      }
      expect((await rpc(anon, "check_in", {})).error).not.toBeNull();
      expect((await rpc(anon, "reports_for_day", { p_date: istDay() })).error).not.toBeNull();
      const objs = await anon.storage.from("checkin-selfies").download(bObject);
      expect(objs.error).not.toBeNull();
    });
  });

  describe("inactive officer", () => {
    it("a banned officer cannot sign in and an existing JWT reads nothing", async () => {
      const I = await createLiveUser("officer", "Live Inactive");
      expect((await checkIn(I)).error).toBeNull();
      expect((await I.client.from("attendance").select("id")).data).toHaveLength(1);
      const off = await svc().from("profiles").update({ active: false }).eq("id", I.id);
      expect(off.error).toBeNull();
      const ban = await svc().auth.admin.updateUserById(I.id, { ban_duration: "876000h" });
      expect(ban.error).toBeNull();
      const fresh = await anonClient().auth.signInWithPassword({ email: I.email, password: I.password });
      expect(fresh.error).not.toBeNull();
      expect((await I.client.from("attendance").select("id")).data ?? []).toEqual([]);
      expect((await I.client.from("profiles").select("id")).data ?? []).toEqual([]);
      expect((await startWork(I)).error?.message).toBe("not_officer");
    });
  });

  describe("admin", () => {
    it("reads everything", async () => {
      const att = await ADMIN.client.from("attendance").select("officer_id").in("officer_id", [A.id, B.id]);
      expect(new Set((att.data ?? []).map((r: any) => r.officer_id))).toEqual(new Set([A.id, B.id]));
      for (const t of ["visits", "photos", "location_pings", "daily_reports", "shops"]) {
        const r = await ADMIN.client.from(t).select("*", { count: "exact", head: true });
        expect(r.error, t).toBeNull();
        expect(r.count ?? 0, t).toBeGreaterThan(0);
      }
      const view = await ADMIN.client.from("employee_today_v").select("id").in("id", [A.id, B.id]);
      expect(new Set((view.data ?? []).map((r: any) => r.id))).toEqual(new Set([A.id, B.id]));
      const prof = await ADMIN.client.from("profiles").select("id").in("id", [A.id, B.id, ADMIN.id]);
      expect(prof.data).toHaveLength(3);
      const objs = await ADMIN.client.storage.from("checkin-selfies").download(bObject);
      expect(objs.error).toBeNull();
    });

    it("officers calling admin RPCs get not_admin", async () => {
      const day = istDay();
      const calls: [string, Record<string, unknown>][] = [
        ["reports_for_day", { p_date: day }],
        ["mark_report_read", { p_id: bDay.report.id }],
        ["analytics", { p_days: 7 }],
        ["sales_summary", { p_from: day, p_to: day }],
      ];
      for (const [fn, args] of calls) expect((await rpc(A.client, fn, args)).error?.message, fn).toBe("not_admin");
      const ok = await rpc(ADMIN.client, "reports_for_day", { p_date: day });
      expect(ok.error).toBeNull();
    });
  });

  describe("role escalation", () => {
    it("updateUser({ data: { role } }) does not make a user an admin", async () => {
      const U = await createLiveUser("officer", "Live Sneaky");
      const up = await U.client.auth.updateUser({ data: { role: "admin" } });
      expect(up.error).toBeNull(); // user_metadata is writable by the user; it must carry no authority
      await U.client.auth.refreshSession();
      const prof = await svc().from("profiles").select("role").eq("id", U.id).single();
      expect(prof.data?.role).toBe("officer");
      const got = await svc().auth.admin.getUserById(U.id);
      expect(got.data.user?.app_metadata?.role).toBe("officer");
      expect((await rpc(U.client, "reports_for_day", { p_date: istDay() })).error?.message).toBe("not_admin");
      expect(((await U.client.from("profiles").select("role")).data ?? []).every((r: any) => r.role === "officer")).toBe(true);
    });
  });
});
