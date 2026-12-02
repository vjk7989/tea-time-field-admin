// Create the first admin user (T4.2a). Node 22 built-ins only.
//   node scripts/create-admin.mjs --username <name> [--full-name "<Full Name>"]
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY come from env. The password is read from a hidden prompt,
// entered twice (>= 12 characters). No secret is taken from argv or printed.
// The role is set in app_metadata only (user_metadata is user-controlled and never carries a role).
import { fileURLToPath } from "node:url";

const USERNAME_RE = /^[a-z0-9_.]{3,30}$/;

export function parseArgs(argv) {
  let username;
  let fullName;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--username" && i + 1 < argv.length) username = argv[++i];
    else if (argv[i] === "--full-name" && i + 1 < argv.length) fullName = argv[++i];
    else throw new Error("unsupported argument (usage: --username <name> [--full-name <text>]; secrets are never argv)");
  }
  if (!username || !USERNAME_RE.test(username)) throw new Error("--username is required (3-30 of a-z 0-9 _ .)");
  return { username, fullName: fullName?.trim() || username };
}

const escapeRe = (c) => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Redacts each secret, its URL-encoded form, and any copy split by whitespace or line breaks. */
function makeRedactor(secrets) {
  return (text) => {
    let s = String(text);
    for (const secret of secrets()) {
      if (!secret || secret.trim() === "") continue;
      for (const v of new Set([secret, encodeURIComponent(secret)])) {
        s = s.replace(new RegExp([...v].map(escapeRe).join("\\s*"), "g"), "***");
      }
    }
    return s;
  };
}

const pending = new WeakMap(); // input already read from a stream but not yet consumed by a prompt

/** Hidden prompt on a TTY (raw mode, no echo). Piped stdin works too; several lines may arrive in one chunk. */
export function readHidden(prompt, stdin = process.stdin, stderr = process.stderr) {
  return new Promise((resolve, reject) => {
    stderr.write(prompt);

    // Scan buffered text: returns { line } at the first terminator (rest stays buffered), { abort } on Ctrl-C.
    const scan = (text) => {
      let buf = "";
      const chars = [...text];
      for (let i = 0; i < chars.length; i++) {
        const ch = chars[i];
        if (ch === "\r" || ch === "\n") {
          let rest = chars.slice(i + 1);
          if (ch === "\r" && rest[0] === "\n") rest = rest.slice(1); // CRLF
          pending.set(stdin, rest.join(""));
          return { line: buf };
        }
        if (ch === "\u0003") return { abort: true };
        if (ch === "\u007f" || ch === "\b") buf = buf.slice(0, -1);
        else buf += ch;
      }
      pending.set(stdin, text); // unfinished line stays buffered
      return {};
    };

    // One cleanup for every exit path: Ctrl-C, errors and normal finish all restore the terminal.
    let listening = false;
    const cleanup = () => {
      if (!listening) return;
      listening = false;
      stdin.removeListener("data", onData);
      if (stdin.isTTY) stdin.setRawMode(false);
      stdin.pause();
    };
    const settle = (r) => {
      if (r.abort) {
        cleanup();
        pending.delete(stdin);
        reject(new Error("aborted"));
        return true;
      }
      if (r.line === undefined) return false;
      cleanup();
      stderr.write("\n");
      resolve(r.line);
      return true;
    };
    const onData = (chunk) => {
      settle(scan((pending.get(stdin) ?? "") + chunk.toString("utf8")));
    };

    // input left over from an earlier chunk may already hold a full line
    const carried = pending.get(stdin) ?? "";
    if (carried !== "" && settle(scan(carried))) return;
    listening = true;
    if (stdin.isTTY) stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", onData);
  });
}

export async function main({
  argv = process.argv.slice(2),
  env = process.env,
  fetch: doFetch = globalThis.fetch,
  prompt = readHidden,
  out = (s) => process.stdout.write(`${s}\n`),
  err = (s) => process.stderr.write(`${s}\n`),
} = {}) {
  const key = env.SUPABASE_SERVICE_ROLE_KEY?.trim() || undefined;
  const secrets = [key];
  const redact = makeRedactor(() => secrets);
  try {
    const { username, fullName } = parseArgs(argv);
    const base = (env.SUPABASE_URL ?? "").trim().replace(/\/+$/, "");
    if (!/^https?:\/\/[^\s/]+/.test(base)) throw new Error("SUPABASE_URL is not set or invalid");
    if (!key) throw new Error("SUPABASE_SERVICE_ROLE_KEY is not set");

    const p1 = await prompt("Password: ");
    const p2 = await prompt("Repeat password: ");
    secrets.push(p1, p2);
    if (p1 !== p2) throw new Error("passwords do not match");
    if (p1.trim() === "") throw new Error("password must not be blank");
    if ([...p1].length < 12) throw new Error("password must be at least 12 characters");

    const res = await doFetch(`${base}/auth/v1/admin/users`, {
      method: "POST",
      headers: { apikey: key, authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({
        email: `${username}@users.field-assist.internal`,
        password: p1,
        email_confirm: true,
        user_metadata: { username, full_name: fullName },
        app_metadata: { role: "admin" },
      }),
    });
    const text = await res.text();
    if (!res.ok) {
      let msg = "";
      try {
        const j = JSON.parse(text);
        msg = String(j.msg ?? j.message ?? j.error_code ?? "");
      } catch {
        /* body is not JSON */
      }
      msg = redact(msg).slice(0, 200); // redact first, then truncate
      throw new Error(`user creation failed: HTTP ${res.status}${msg ? `: ${msg}` : ""}`);
    }
    out(`admin created: ${username}`);
    return 0;
  } catch (e) {
    err(`error: ${redact(e instanceof Error ? e.message : e)}`);
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main();
}
