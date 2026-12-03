// Deterministic demo dataset (fake South Indian field staff, shops, visits, pings and reports).
// Portable: node built-ins plus lib/crypto only, erasable TypeScript only (runs under node type stripping).
// Same seed + same "now" gives the same rows, except phone_enc (AES-GCM uses a random IV; phones decrypt equal).
// Per-day content is keyed by (seed, officer, IST date), so re-generating on a later day keeps older days identical.
import { createHash } from "node:crypto";
import { encryptPhone, phoneHash } from "../lib/crypto.ts";

export const DEFAULT_SEED = 20260101;
export const WINDOW_DAYS = 30;
/** Pings: every ~60 s today and yesterday, every ~3 min for days 2-6, none older (retention purges them anyway). */
const PING_FULL_DAYS = 2;
const PING_SPARSE_DAYS = 7;
/** Photos and audio exist for the last 10 days only. */
const MEDIA_DAYS = 10;

const IST_MS = 330 * 60_000;
const DAY_MS = 86_400_000;
const MIN = 60_000;

export const istDateOf = (ms: number): string => new Date(ms + IST_MS).toISOString().slice(0, 10);
export const addDays = (d: string, n: number): string => new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const istMs = (date: string, hh: number, mm = 0): number => Date.parse(`${date}T00:00:00Z`) - IST_MS + (hh * 60 + mm) * MIN;
const iso = (ms: number): string => new Date(ms).toISOString();
const weekday = (date: string): number => new Date(`${date}T00:00:00Z`).getUTCDay();

// ---- seeded randomness ---------------------------------------------------------------------------------------------
export type Rng = {
  next(): number;
  int(a: number, b: number): number;
  range(a: number, b: number): number;
  chance(p: number): boolean;
  pick<T>(list: readonly T[]): T;
  shuffle<T>(list: readonly T[]): T[];
};

function makeRng(key: string): Rng {
  let s = createHash("sha256").update(key).digest().readUInt32LE(0);
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (a: number, b: number) => a + Math.floor(next() * (b - a + 1));
  return {
    next,
    int,
    range: (a, b) => a + next() * (b - a),
    chance: (p) => next() < p,
    pick: (list) => list[int(0, list.length - 1)] as (typeof list)[number],
    shuffle: (list) => {
      const out = [...list];
      for (let i = out.length - 1; i > 0; i--) {
        const j = int(0, i);
        [out[i], out[j]] = [out[j] as (typeof out)[number], out[i] as (typeof out)[number]];
      }
      return out;
    },
  };
}

function uuidOf(...parts: string[]): string {
  const h = createHash("sha256").update(["demo", ...parts].join("|")).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${"89ab"[parseInt(h.slice(16, 17), 16) & 3]}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

// ---- geometry ------------------------------------------------------------------------------------------------------
type LL = { lat: number; lng: number };
const R = 6_371_000;
export function haversineM(a: LL, b: LL): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}
const shift = (p: LL, northM: number, eastM: number): LL => ({
  lat: p.lat + northM / 111_320,
  lng: p.lng + eastM / (111_320 * Math.cos((p.lat * Math.PI) / 180)),
});
const jitter = (rng: Rng, p: LL, maxM: number): LL => shift(p, rng.range(-maxM, maxM), rng.range(-maxM, maxM));
const r6 = (n: number) => Math.round(n * 1e6) / 1e6;

// ---- reference data ------------------------------------------------------------------------------------------------
type Today = "working" | "finished" | "location_off" | "checked_in" | "absent";
const OFFICERS: { username: string; full_name: string; hq: string; active: boolean; today: Today }[] = [
  { username: "karthik.subramanian", full_name: "Karthik Subramanian", hq: "Chennai", active: true, today: "working" },
  { username: "lakshmi.narayanan", full_name: "Lakshmi Narayanan", hq: "Chennai", active: true, today: "finished" },
  { username: "arjun.reddy", full_name: "Arjun Reddy", hq: "Hyderabad", active: true, today: "location_off" },
  { username: "priya.venkatesh", full_name: "Priya Venkatesh", hq: "Bengaluru", active: true, today: "checked_in" },
  { username: "suresh.nair", full_name: "Suresh Nair", hq: "Kochi", active: false, today: "absent" },
  { username: "divya.krishnan", full_name: "Divya Krishnan", hq: "Coimbatore", active: true, today: "working" },
  { username: "ravi.kumar", full_name: "Ravi Kumar", hq: "Madurai", active: true, today: "absent" },
  { username: "ravi.shankar", full_name: "Ravi Shankar", hq: "Tiruchirappalli", active: true, today: "working" },
];
const ADMIN = { username: "meenakshi.iyer", full_name: "Meenakshi Iyer" };
/** Suresh Nair left 9 days ago: his history stops there. */
const INACTIVE_LAST_OFFSET = 9;

type Beat = { name: string; lat: number; lng: number };
const HQS: { hq: string; shops: number; distributors: string[]; beats: Beat[] }[] = [
  {
    hq: "Chennai",
    shops: 10,
    distributors: ["Sri Balaji Agencies", "Sri Meenakshi Distributors"],
    beats: [
      { name: "T. Nagar – Pondy Bazaar", lat: 13.0418, lng: 80.2341 },
      { name: "Anna Nagar", lat: 13.085, lng: 80.2101 },
      { name: "Adyar", lat: 13.0067, lng: 80.257 },
      { name: "Mylapore", lat: 13.0339, lng: 80.2619 },
    ],
  },
  {
    hq: "Madurai",
    shops: 8,
    distributors: ["Pandian Trading Company", "Sri Kamakshi Agencies"],
    beats: [
      { name: "Anna Nagar (Madurai)", lat: 9.9206, lng: 78.145 },
      { name: "Simmakkal", lat: 9.9252, lng: 78.1198 },
      { name: "Goripalayam", lat: 9.939, lng: 78.137 },
    ],
  },
  {
    hq: "Coimbatore",
    shops: 8,
    distributors: ["Kongu Distributors", "Sri Ranganathar Agencies"],
    beats: [
      { name: "Gandhipuram", lat: 11.0183, lng: 76.9725 },
      { name: "RS Puram", lat: 11.0071, lng: 76.9503 },
      { name: "Peelamedu", lat: 11.024, lng: 77.002 },
    ],
  },
  {
    hq: "Bengaluru",
    shops: 8,
    distributors: ["Sri Venkateshwara Distributors", "Namma Agencies"],
    beats: [
      { name: "Jayanagar 4th Block", lat: 12.925, lng: 77.5938 },
      { name: "Indiranagar", lat: 12.9784, lng: 77.6408 },
      { name: "Malleshwaram", lat: 13.0035, lng: 77.571 },
    ],
  },
  {
    hq: "Hyderabad",
    shops: 8,
    distributors: ["Sri Lakshmi Narasimha Agencies", "Charminar Distributors"],
    beats: [
      { name: "Kukatpally", lat: 17.4948, lng: 78.3996 },
      { name: "Ameerpet", lat: 17.4375, lng: 78.4483 },
      { name: "Secunderabad", lat: 17.4399, lng: 78.4983 },
    ],
  },
  {
    hq: "Kochi",
    shops: 8,
    distributors: ["Malabar Trading Agencies", "Sri Padmanabha Distributors"],
    beats: [
      { name: "Edappally", lat: 10.0261, lng: 76.3083 },
      { name: "Kaloor", lat: 9.9944, lng: 76.2999 },
      { name: "Fort Kochi", lat: 9.9658, lng: 76.2421 },
    ],
  },
  {
    hq: "Tiruchirappalli",
    shops: 10,
    distributors: ["Cauvery Agencies", "Sri Ranga Distributors"],
    beats: [
      { name: "Srirangam", lat: 10.8625, lng: 78.6932 },
      { name: "Thillai Nagar", lat: 10.8183, lng: 78.685 },
      { name: "Cantonment", lat: 10.805, lng: 78.6856 },
    ],
  },
];

const SHOP_PREFIX = [
  "Sri Murugan", "Ananda Bhavan", "Lakshmi", "Kavitha", "Vinayaga", "Annapoorna", "Saravana", "Balaji", "Meenakshi", "Pandian",
  "Chola", "Kamakshi", "Raja", "Ganesh", "Nandhini", "Selvam", "Karpagam", "Arasu", "Thendral", "Mahalakshmi",
  "Bharathi", "Kumaran", "Sakthi", "Aishwarya", "Padmavathi", "Venkateswara", "Thirumala", "Gokulam", "Murali", "Rajeswari",
];
const SHOP_SUFFIX = ["Stores", "Provisions", "Tea Stall", "Supermarket", "General Stores", "Departmental Store", "Kirana", "Tea Shop", "Mart", "Traders"];
const FIRST = [
  "Murugesan", "Selvaraj", "Kannan", "Ramesh", "Vijayalakshmi", "Palanisamy", "Sundaram", "Jayanthi", "Govindan", "Anand",
  "Rajendran", "Kamala", "Natarajan", "Saraswathi", "Venkatesan", "Parvathi", "Mani", "Thangavel", "Revathi", "Chandran",
  "Shanmugam", "Bhuvaneswari", "Gopalakrishnan", "Malathi",
];
const LAST = ["Pillai", "Gounder", "Naidu", "Chettiar", "Reddy", "Iyer", "Nair", "Menon", "Rao", "Thevar", "Mudaliar", "Achari"];
const JOINT_NAMES = ["Ramesh Iyer", "Vignesh Babu", "Senthil Kumar", "Anitha Raj", "Mohan Das", "Gopal Rao", "Shanthi Devi", "Prakash Menon"];
const PRODUCTS = ["Tea Time Gold 250 g", "Tea Time Elaichi 100 g", "Tea Time Strong 500 g", "Tea Time Premium Dust 1 kg", "Tea Time Masala 100 g", "Tea Time Green 50 g"];
const REASONS = [
  "Stock already available",
  "Owner not available, revisit tomorrow",
  "Price concern, wants a better margin",
  "Will order through the distributor",
  "Switching brand next month",
  "Payment pending from the last order",
];

// 64x48 placeholder JPEGs (flat colours) so signed URLs open as real images.
const JPEG_B64: Record<string, string> = {
  shop_front: "/9j/2wBDABQODxIPDRQSEBIXFRQYHjIhHhwcHj0sLiQySUBMS0dARkVQWnNiUFVtVkVGZIhlbXd7gYKBTmCNl4x9lnN+gXz/2wBDARUXFx4aHjshITt8U0ZTfHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHz/wAARCAAwAEADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAP/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAAP/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCwCaIAAAAAAAAAAAAAAAAAAAAAD//Z",
  shop_banner: "/9j/2wBDABQODxIPDRQSEBIXFRQYHjIhHhwcHj0sLiQySUBMS0dARkVQWnNiUFVtVkVGZIhlbXd7gYKBTmCNl4x9lnN+gXz/2wBDARUXFx4aHjshITt8U0ZTfHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHz/wAARCAAwAEADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFgEBAQEAAAAAAAAAAAAAAAAAAAQF/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AoAMlaAAAAAAAAAAAAAAAAAAAAAA//9k=",
  shop_selfie: "/9j/2wBDABQODxIPDRQSEBIXFRQYHjIhHhwcHj0sLiQySUBMS0dARkVQWnNiUFVtVkVGZIhlbXd7gYKBTmCNl4x9lnN+gXz/2wBDARUXFx4aHjshITt8U0ZTfHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHz/wAARCAAwAEADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAT/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAAT/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCoBKtAAAAAAAAAAAAAAAAAAAAAAf/Z",
  checkin_selfie: "/9j/2wBDABQODxIPDRQSEBIXFRQYHjIhHhwcHj0sLiQySUBMS0dARkVQWnNiUFVtVkVGZIhlbXd7gYKBTmCNl4x9lnN+gXz/2wBDARUXFx4aHjshITt8U0ZTfHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHz/wAARCAAwAEADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAP/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAAT/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCgC1MAAAAAAAAAAAAAAAAAAAAAA//Z",
};
// 0.2 s of 8 kHz mono silence (WAV) as the voice-note placeholder.
const WAV_B64 = (() => {
  const n = 1600;
  const b = Buffer.alloc(44 + n);
  b.write("RIFF", 0);
  b.writeUInt32LE(36 + n, 4);
  b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(8000, 24);
  b.writeUInt32LE(8000, 28);
  b.writeUInt16LE(1, 32);
  b.writeUInt16LE(8, 34);
  b.write("data", 36);
  b.writeUInt32LE(n, 40);
  b.fill(128, 44);
  return b.toString("base64");
})();

// ---- row types (real column names) ---------------------------------------------------------------------------------
export type ProfileRow = { id: string; username: string; full_name: string; role: "officer" | "admin"; hq: string | null; active: boolean; created_at: string };
export type ShopRow = {
  id: string;
  name: string;
  shopkeeper_name: string;
  area: string;
  lat: number;
  lng: number;
  phone_enc: string;
  phone_hash: string;
  created_by: string;
  created_at: string;
};
export type AttendanceRow = {
  id: string;
  officer_id: string;
  work_date: string;
  beat: string;
  distributor_name: string;
  joint_working: boolean;
  joint_role: "TSM" | "SSO" | null;
  joint_name: string | null;
  checked_in_at: string;
  checkin_lat: number;
  checkin_lng: number;
  work_started_at: string | null;
  work_ended_at: string | null;
};
export type VisitRow = {
  id: string;
  attendance_id: string;
  client_key: string;
  shop_id: string;
  officer_id: string;
  audio_path: string | null;
  outcome: "order" | "not_converted";
  order_notes: string | null;
  order_value: number | null;
  not_converted_reason: string | null;
  lat: number;
  lng: number;
  created_at: string;
};
export type PhotoRow = {
  id: string;
  officer_id: string;
  kind: "checkin_selfie" | "shop_front" | "shop_banner" | "shop_selfie";
  attendance_id: string | null;
  visit_id: string | null;
  path: string;
  lat: number;
  lng: number;
  accuracy_m: number;
  taken_at: string;
  distance_from_shop_m: number | null;
  ping_distance_m: number | null;
};
export type PingRow = { officer_id: string; lat: number; lng: number; accuracy_m: number; recorded_at: string };
export type ReportRow = {
  id: string;
  officer_id: string;
  work_date: string;
  summary: Record<string, unknown>;
  sent_via: "finish" | "auto";
  sent_at: string;
  read_at: string | null;
};
export type StoredObject = { contentType: string; size: number; data: string };

export type Demo = {
  seed: number;
  now: string;
  today: string;
  /** Oldest first, WINDOW_DAYS entries ending today (IST). */
  days: string[];
  admin: { username: string; full_name: string };
  profiles: ProfileRow[];
  shops: ShopRow[];
  attendance: AttendanceRow[];
  visits: VisitRow[];
  photos: PhotoRow[];
  location_pings: PingRow[];
  daily_reports: ReportRow[];
  /** key: `<bucket>/<path>` */
  storage: Record<string, StoredObject>;
};

export type DemoOptions = {
  now?: Date;
  seed?: number;
  /** 32-byte AES key (FIELD_ASSIST_DATA_KEY decoded) and HMAC key (>= 32 bytes). */
  dataKey: Buffer;
  hashKey: Buffer;
};

// ---- generator -----------------------------------------------------------------------------------------------------
type Anchor = { t: number; p: LL };
const ORDER_MIN = 500;
const ORDER_MAX = 25_000;

export function generateDemo(opts: DemoOptions): Demo {
  const seed = opts.seed ?? DEFAULT_SEED;
  const nowMs = (opts.now ?? new Date()).getTime();
  const today = istDateOf(nowMs);
  const days = Array.from({ length: WINDOW_DAYS }, (_, i) => addDays(today, i - (WINDOW_DAYS - 1)));
  const id = (...p: string[]) => uuidOf(String(seed), ...p);
  const rngFor = (...p: string[]) => makeRng([String(seed), ...p].join(":"));

  const profiles: ProfileRow[] = [
    ...OFFICERS.map((o) => ({
      id: id("profile", o.username),
      username: o.username,
      full_name: o.full_name,
      role: "officer" as const,
      hq: o.hq,
      active: o.active,
      created_at: iso(istMs(addDays(today, -60), 10)),
    })),
    { id: id("profile", ADMIN.username), username: ADMIN.username, full_name: ADMIN.full_name, role: "admin", hq: null, active: true, created_at: iso(istMs(addDays(today, -60), 10)) },
  ];
  const officerId = (username: string) => id("profile", username);

  // Shops ------------------------------------------------------------------------------------------------------------
  const shopRng = rngFor("shops");
  const usedPhones = new Set<string>();
  const usedKeepers = new Set<string>();
  const shopMeta: { hq: string; beat: Beat }[] = [];
  const shops: ShopRow[] = [];
  let n = 0;
  for (const h of HQS) {
    for (let j = 0; j < h.shops; j++, n++) {
      const beat = h.beats[j % h.beats.length] as Beat;
      const pos = jitter(shopRng, beat, 450);
      const name = `${SHOP_PREFIX[n % SHOP_PREFIX.length]} ${SHOP_SUFFIX[(n + Math.floor(n / SHOP_PREFIX.length) * 3) % SHOP_SUFFIX.length]}`;
      let keeper = "";
      do keeper = `${shopRng.pick(FIRST)} ${shopRng.pick(LAST)}`;
      while (usedKeepers.has(keeper));
      usedKeepers.add(keeper);
      let phone = "";
      do phone = `98765${String(shopRng.int(0, 99999)).padStart(5, "0")}`;
      while (usedPhones.has(phone));
      usedPhones.add(phone);
      shops.push({
        id: id("shop", String(n)),
        name,
        shopkeeper_name: keeper,
        area: beat.name,
        lat: r6(pos.lat),
        lng: r6(pos.lng),
        phone_enc: encryptPhone(phone, opts.dataKey),
        phone_hash: phoneHash(phone, opts.hashKey),
        created_by: "",
        created_at: "",
      });
      shopMeta.push({ hq: h.hq, beat });
    }
  }
  const shopIdx = new Map(shops.map((s, i) => [s.id, i]));

  const attendance: AttendanceRow[] = [];
  const visits: VisitRow[] = [];
  const photos: PhotoRow[] = [];
  const pings: PingRow[] = [];
  const reports: ReportRow[] = [];
  const storage: Record<string, StoredObject> = {};
  const firstVisit = new Map<string, { at: number; officer: string }>();
  const put = (key: string, contentType: string, data: string) => {
    storage[key] = { contentType, size: Buffer.from(data, "base64").length, data };
  };

  for (const date of days) {
    const offset = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${date}T00:00:00Z`)) / DAY_MS);
    const isToday = offset === 0;
    for (const o of OFFICERS) {
      const rng = rngFor("day", o.username, date);
      const hq = HQS.find((h) => h.hq === o.hq) as (typeof HQS)[number];
      let scenario: Today = "working";
      if (isToday) scenario = o.today;
      else if (weekday(date) === 0 || rng.chance(0.07) || (!o.active && offset < INACTIVE_LAST_OFFSET)) scenario = "absent";
      if (scenario === "absent") continue;

      const uid = officerId(o.username);
      const midnight = istMs(date, 0);
      const beat = rng.pick(hq.beats);
      const distributor = rng.pick(hq.distributors);
      const joint = rng.chance(0.22);
      const home = jitter(rng, beat, 200);

      // Timeline
      let checkin: number;
      let started: number | null;
      let ended: number | null = null;
      let cutoff = Number.POSITIVE_INFINITY; // visits strictly after this are not yet done
      let pingEnd = Number.POSITIVE_INFINITY;
      let via: "finish" | "auto" = "finish";
      if (!isToday) {
        checkin = istMs(date, 9, rng.int(0, 40));
        started = checkin + rng.int(3, 9) * MIN;
        via = rng.chance(0.22) ? "auto" : "finish";
      } else if (scenario === "checked_in") {
        checkin = Math.max(midnight + MIN, nowMs - 25 * MIN);
        started = null;
      } else if (scenario === "finished") {
        started = Math.max(midnight + 10 * MIN, nowMs - 6 * 60 * MIN);
        checkin = Math.max(midnight + MIN, started - 6 * MIN);
        ended = nowMs - 15 * MIN;
        cutoff = ended - 5 * MIN;
        pingEnd = ended;
      } else {
        started = Math.max(midnight + 10 * MIN, nowMs - (4 * 60 + rng.int(0, 40)) * MIN);
        checkin = Math.max(midnight + MIN, started - 6 * MIN);
        cutoff = nowMs - MIN;
        pingEnd = scenario === "location_off" ? nowMs - 12 * MIN : nowMs;
      }

      const attId = id("att", o.username, date);
      const plan = started === null ? 0 : rng.int(5, 12);
      const pool = rng.shuffle(shops.filter((_, i) => shopMeta[i]?.hq === o.hq));
      pool.sort((a, b) => Number((shopMeta[shopIdx.get(b.id) as number] as { beat: Beat }).beat === beat) - Number((shopMeta[shopIdx.get(a.id) as number] as { beat: Beat }).beat === beat));

      type Planned = { shop: ShopRow; created: number; pos: LL; order: boolean };
      const planned: Planned[] = [];
      const anchors: Anchor[] = [{ t: checkin, p: home }];
      if (started !== null) anchors.push({ t: started, p: home });
      let t = started ?? checkin;
      let at: LL = home;
      for (let i = 0; i < plan; i++) {
        const shop = pool[i % pool.length] as ShopRow;
        const shopPos = { lat: shop.lat, lng: shop.lng };
        const travel = Math.max(4, Math.round((haversineM(at, shopPos) / 22_000) * 60) + rng.int(0, 5));
        const dwell = rng.int(8, 18);
        const arrive = t + travel * MIN;
        const created = arrive + dwell * MIN;
        const far = rng.chance(0.06);
        const pos = far ? jitter(rng, shopPos, 400) : jitter(rng, shopPos, 40);
        anchors.push({ t: arrive, p: shopPos }, { t: created, p: shopPos });
        planned.push({ shop, created, pos, order: rng.chance(0.4) });
        t = created;
        at = shopPos;
      }
      const done = planned.filter((v) => v.created <= cutoff);
      if (started !== null && !isToday) {
        const last = done.length ? (done[done.length - 1] as Planned).created : started;
        if (via === "auto") {
          ended = istMs(date, 21, 0);
          pingEnd = last + 40 * MIN;
        } else {
          ended = last + rng.int(10, 50) * MIN;
          pingEnd = ended;
        }
      }
      if (started !== null) anchors.push({ t: Math.max(t, ended ?? t) + MIN, p: at });

      attendance.push({
        id: attId,
        officer_id: uid,
        work_date: date,
        beat: beat.name,
        distributor_name: distributor,
        joint_working: joint,
        joint_role: joint ? rng.pick(["TSM", "SSO"] as const) : null,
        joint_name: joint ? rng.pick(JOINT_NAMES) : null,
        checked_in_at: iso(checkin),
        checkin_lat: r6(home.lat),
        checkin_lng: r6(home.lng),
        work_started_at: started === null ? null : iso(started),
        work_ended_at: ended === null ? null : iso(ended),
      });

      // Pings
      const interval = offset < PING_FULL_DAYS ? 60 : offset < PING_SPARSE_DAYS ? 180 : 0;
      const dayPings: PingRow[] = [];
      if (started !== null && interval > 0) {
        const pr = rngFor("ping", o.username, date);
        const span = Math.min(pingEnd, anchors[anchors.length - 1]?.t ?? started) - started;
        let gap: [number, number] | null = null;
        if (!isToday && span > 3 * 60 * MIN && pr.chance(interval === 60 ? 0.5 : 0.3)) {
          const g0 = started + span * pr.range(0.3, 0.7);
          gap = [g0, g0 + pr.int(6, 14) * MIN];
        }
        for (let k = 0; ; k++) {
          const tk = started + k * interval * 1000 + (k === 0 ? 0 : pr.int(-6, 6) * 1000);
          if (tk > pingEnd || tk > nowMs) break;
          if (gap && tk >= gap[0] && tk < gap[1]) continue;
          let a = anchors[0] as Anchor;
          let b = a;
          for (let q = 0; q < anchors.length; q++) {
            const cur = anchors[q] as Anchor;
            if (cur.t <= tk) a = b = cur;
            if (cur.t > tk) {
              b = cur;
              break;
            }
          }
          const f = b.t === a.t ? 0 : (tk - a.t) / (b.t - a.t);
          const base = { lat: a.p.lat + (b.p.lat - a.p.lat) * f, lng: a.p.lng + (b.p.lng - a.p.lng) * f };
          const p = jitter(pr, base, a.p === b.p ? 5 : 12);
          dayPings.push({ officer_id: uid, lat: r6(p.lat), lng: r6(p.lng), accuracy_m: Math.round(pr.range(6, 32) * 10) / 10, recorded_at: iso(tk) });
        }
        pings.push(...dayPings);
      }
      const pingTimes = dayPings.map((p) => Date.parse(p.recorded_at));
      const nearestPing = (when: number, p: LL): number | null => {
        let best: number | null = null;
        for (let i = 0; i < dayPings.length; i++) {
          if (Math.abs((pingTimes[i] as number) - when) > 10 * MIN) continue;
          const d = haversineM(p, dayPings[i] as PingRow);
          if (best === null || d < best) best = d;
        }
        return best === null ? null : Math.round(best);
      };

      // Visits, photos, audio
      const media = offset < MEDIA_DAYS;
      const folder = (bucket: string, ext: string, key: string) => `${bucket}/${uid}/${date}/${id("obj", key)}.${ext}`;
      if (media) {
        const path = folder("checkin-selfies", "jpg", `${attId}:selfie`);
        put(path, "image/jpeg", JPEG_B64.checkin_selfie as string);
        photos.push({
          id: id("photo", attId, "checkin_selfie"),
          officer_id: uid,
          kind: "checkin_selfie",
          attendance_id: attId,
          visit_id: null,
          path,
          lat: r6(home.lat),
          lng: r6(home.lng),
          accuracy_m: 12,
          taken_at: iso(checkin),
          distance_from_shop_m: null,
          ping_distance_m: null,
        });
      }
      let km = 0;
      let prev: LL = home;
      const visitList: Record<string, unknown>[] = [];
      let orders = 0;
      let value = 0;
      done.forEach((v, i) => {
        const vid = id("visit", o.username, date, String(i));
        km += haversineM(prev, v.pos);
        prev = v.pos;
        let audio: string | null = null;
        if (media && rng.chance(0.35)) {
          audio = folder("visit-audio", "webm", `${vid}:audio`);
          put(audio, "audio/wav", WAV_B64);
        }
        const amount = v.order ? Math.min(ORDER_MAX, Math.max(ORDER_MIN, Math.round((ORDER_MIN + rng.next() ** 2 * (ORDER_MAX - ORDER_MIN)) / 10) * 10)) : null;
        const items = rng
          .shuffle(PRODUCTS)
          .slice(0, rng.int(2, 3))
          .map((p) => `${rng.int(2, 24)} x ${p}`)
          .join(", ");
        visits.push({
          id: vid,
          attendance_id: attId,
          client_key: id("ck", vid),
          shop_id: v.shop.id,
          officer_id: uid,
          audio_path: audio,
          outcome: v.order ? "order" : "not_converted",
          order_notes: v.order ? items : null,
          order_value: amount,
          not_converted_reason: v.order ? null : rng.pick(REASONS),
          lat: r6(v.pos.lat),
          lng: r6(v.pos.lng),
          created_at: iso(v.created),
        });
        if (v.order) {
          orders++;
          value += amount as number;
        }
        visitList.push({ at: iso(v.created), shop_name: v.shop.name, shopkeeper_name: v.shop.shopkeeper_name, outcome: v.order ? "order" : "not_converted", order_value: amount });
        const prior = firstVisit.get(v.shop.id);
        if (!prior || v.created < prior.at) firstVisit.set(v.shop.id, { at: v.created, officer: uid });
        if (media) {
          (["shop_front", "shop_banner", "shop_selfie"] as const).forEach((kind, ki) => {
            const taken = v.created - (4 - ki) * MIN;
            const p = jitter(rng, v.pos, 8);
            const path = folder("visit-photos", "jpg", `${vid}:${kind}`);
            put(path, "image/jpeg", JPEG_B64[kind] as string);
            photos.push({
              id: id("photo", vid, kind),
              officer_id: uid,
              kind,
              attendance_id: null,
              visit_id: vid,
              path,
              lat: r6(p.lat),
              lng: r6(p.lng),
              accuracy_m: Math.round(rng.range(5, 30) * 10) / 10,
              taken_at: iso(taken),
              distance_from_shop_m: Math.round(haversineM(p, v.shop)),
              ping_distance_m: interval > 0 ? nearestPing(taken, p) : Math.round(rng.range(15, 140)),
            });
          });
        }
      });

      // Daily report
      if (started !== null && ended !== null) {
        const sentAt = via === "auto" ? ended : ended + MIN;
        const read =
          isToday
            ? null
            : rng.chance(offset >= 4 ? 0.85 : 0.4)
              ? iso(sentAt + rng.int(20, 600) * MIN)
              : null;
        reports.push({
          id: id("report", o.username, date),
          officer_id: uid,
          work_date: date,
          sent_via: via,
          sent_at: iso(sentAt),
          read_at: read,
          summary: {
            beat: beat.name,
            distributor_name: distributor,
            joint_working: joint,
            joint_role: attendance[attendance.length - 1]?.joint_role ?? null,
            joint_name: attendance[attendance.length - 1]?.joint_name ?? null,
            checked_in_at: iso(checkin),
            work_started_at: iso(started),
            work_ended_at: iso(ended),
            visits: done.length,
            orders,
            order_value: value,
            km: Math.round((km * 1.25) / 100) / 10,
            first_visit_at: done.length ? iso((done[0] as Planned).created) : null,
            last_visit_at: done.length ? iso((done[done.length - 1] as Planned).created) : null,
            visit_list: visitList,
          },
        });
      }
    }
  }

  // Shops belong to whoever visited first, a few minutes before that visit.
  shops.forEach((s, i) => {
    const f = firstVisit.get(s.id);
    const meta = shopMeta[i] as { hq: string };
    const fallback = OFFICERS.find((x) => x.hq === meta.hq && x.active) ?? (OFFICERS[0] as (typeof OFFICERS)[number]);
    s.created_by = f?.officer ?? officerId(fallback.username);
    s.created_at = iso(f ? f.at - 5 * MIN : istMs(days[0] as string, 10));
  });

  return {
    seed,
    now: iso(nowMs),
    today,
    days,
    admin: ADMIN,
    profiles,
    shops,
    attendance,
    visits,
    photos,
    location_pings: pings,
    daily_reports: reports,
    storage,
  };
}
