export interface Env {
  DB: D1Database;
  IMAGES: R2Bucket;
  DEV_EMAIL?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
}

import { buildPushPayload } from "@block65/webcrypto-web-push";
// Push copy lives in the same dictionary as the UI: a notification is UI, and the Worker composes it.
import { translate } from "../public/i18n.js";

type Handler = (c: Ctx) => Promise<Response>;
type Ctx = { req: Request; env: Env; url: URL; email: string; p: string[]; ctx: ExecutionContext };

const json = (data: unknown, status = 200) => Response.json(data, { status });
const error = (message: string, status = 400) => json({ error: message }, status);

const normEmail = (v: unknown) => (typeof v === "string" ? v.trim().toLowerCase() : "");
const parse = <T,>(s: string | null | undefined, fallback: T): T => {
  try {
    return (JSON.parse(s ?? "null") as T) ?? fallback;
  } catch {
    return fallback;
  }
};

// A locked group's entries are frozen: bills and payments may not be added, edited or deleted, because each of
// those moves the balances the plan was cut from.
const lockedError = () => error("group is locked; unlock it to change entries", 409);

// VND has no subunit. A participant's share is `amount * weight / total weight`, floored; the leftover
// đồng go one each to the heaviest weights, then in declaration order, so the shares always sum to amount.
export function split(amount: number, weights: Record<string, number>) {
  const participants = Object.keys(weights);
  const ws = participants.map((p) => weights[p]);
  const total = ws.reduce((a, b) => a + b, 0);
  if (!total) return participants.map((p) => [p, 0] as const);
  const shares = ws.map((w) => Math.floor((amount * w) / total));
  let rem = amount - shares.reduce((a, b) => a + b, 0);
  const order = ws.map((w, i) => i).sort((a, b) => ws[b] - ws[a] || a - b);
  for (let k = 0; rem > 0; k = (k + 1) % order.length, rem -= 1) shares[order[k]] += 1;
  return participants.map((p, i) => [p, shares[i]] as const);
}

const routes: { method: string; re: RegExp; fn: Handler }[] = [];
function on(method: string, path: string, fn: Handler) {
  routes.push({ method, re: new RegExp(`^${path.replace(/:\w+/g, "([^/]+)")}$`), fn });
}

function jwtClaims(req: Request): Record<string, unknown> {
  const jwt = req.headers.get("cf-access-jwt-assertion");
  if (!jwt) return {};
  try {
    const payload = jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(atob(payload + "=".repeat((4 - (payload.length % 4)) % 4)));
  } catch {
    return {};
  }
}

// The app token has no display name; the full identity does.
async function identityName(req: Request): Promise<string> {
  const iss = jwtClaims(req).iss;
  const cookie = req.headers.get("cookie");
  const token = cookie && /(?:^|;\s*)CF_Authorization=([^;]+)/.exec(cookie)?.[1];
  if (typeof iss !== "string" || !iss.startsWith("https://") || !token) return "";
  try {
    const res = await fetch(`${iss}/cdn-cgi/access/get-identity`, { headers: { cookie: `CF_Authorization=${token}` } });
    if (!res.ok) return "";
    const name = (await res.json() as { name?: unknown }).name;
    return typeof name === "string" ? name.trim().slice(0, 60) : "";
  } catch {
    return "";
  }
}

// Membership and the lock are one row, so a route that needs both pays a single round trip: a group the caller
// cannot see answers null, and a frozen group carries the plan it froze.
async function groupAccess(env: Env, id: string, email: string) {
  return env.DB.prepare(
    `SELECT g.locked_at, g.settle_plan FROM groups g JOIN members m ON m.group_id = g.id AND m.email = ? WHERE g.id = ?`,
  )
    .bind(email, id)
    .first<{ locked_at: string | null; settle_plan: string | null }>();
}

async function membersOf(env: Env, groupId: string) {
  const { results } = await env.DB.prepare(
    `SELECT m.email, COALESCE(u.name, m.email) AS name, u.qr AS qr, u.bank AS bank, u.account AS account
     FROM members m LEFT JOIN users u ON u.email = m.email
     WHERE m.group_id = ? ORDER BY m.created_at, m.email`,
  )
    .bind(groupId)
    .all<{ email: string; name: string; qr: string | null; bank: string | null; account: string | null }>();
  return results.map((m) => ({ ...m, qr: qrUrl(m.qr) }));
}

// R2 layout: `qrs/<uuid>`, `<kind>/<group-id>/<uuid>`. Every key is produced here and nowhere else. The uuid
// is minted per upload and sits exactly where an entry id used to, so an old key and a new one are the same
// shape: one pattern serves both, and nothing writes the older segment any more, which makes every key
// write-once — the reason a URL can be cached as immutable.
const qrKey = () => `qrs/${crypto.randomUUID()}`;
const qrUrl = (key: string | null) => (key ? `/img/${key}` : null);

const meOut = (email: string, row: { name: string; qr: string | null; bank: string | null; account: string | null } | null) => ({
  email,
  name: row?.name ?? email,
  qr: qrUrl(row?.qr ?? null),
  bank: row?.bank ?? null,
  account: row?.account ?? null,
});
// One object per upload, under the group it belongs to. The group is still readable from the key, so a group
// delete sweeps its pictures by prefix and the access check needs nothing but the key.
const entryKey = (kind: "bills" | "payments", groupId: string) => `${kind}/${groupId}/${crypto.randomUUID()}`;

// `<kind>/<id>/<uuid>.<ext>` for bills and payments; `qrs/<email>` for a person's QR, written before this split.
// Keys written before the layout split (`<group-id>/<uuid>.<ext>`) are still served; nothing was migrated.
const LEGACY_RE = /^([0-9a-f-]{36})\/[A-Za-z0-9-]+\.[a-z0-9]{1,8}$/;

async function deleteImages(env: Env, keys: string[]) {
  await Promise.all(keys.map((k) => env.IMAGES.delete(k).catch(() => undefined)));
}

// Uploading for an entry id before saving leaves an object behind if the form is abandoned, so a group
// delete sweeps by prefix rather than trusting D1. Nothing schedules this; deletion is the only leak path.
async function deletePrefix(env: Env, prefix: string) {
  for (;;) {
    const { objects } = await env.IMAGES.list({ prefix, limit: 1000 });
    if (!objects.length) return;
    await deleteImages(env, objects.map((o) => o.key));
    if (objects.length < 1000) return;
  }
}

async function displayName(env: Env, email: string) {
  const row = await env.DB.prepare("SELECT name FROM users WHERE email = ?").bind(email).first<{ name: string }>();
  return row?.name ?? email;
}

async function notifyBillCreated(env: Env, groupId: string, actor: string, bill: { title: string; amount: number; participants: string[] }) {
  const targets = bill.participants.filter((p) => p !== actor);
  if (!targets.length) return;
  const group = await env.DB.prepare("SELECT name FROM groups WHERE id = ?").bind(groupId).first<{ name: string }>();
  const who = await displayName(env, actor);
  const amount = bill.amount.toLocaleString("vi-VN") + " ₫";
  const title = bill.title ? `${bill.title} · ${amount}` : amount;
  await sendPush(
    env,
    targets,
    translate("vi-vn", "push.billTitle", { name: who, group: group?.name ?? "" }),
    translate("vi-vn", "push.billBody", { title }),
    `/${groupId}`,
  );
}

// One subscription is one browser: `browser` narrows the send to the caller's own device, for the self-check.
async function sendPush(env: Env, to: string[], title: string, body: string, url: string, browser?: string): Promise<number> {
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY || !to.length) return 0;
  const { results } = await env.DB.prepare(
    `SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE email IN (${to.map(() => "?").join(",")})${browser ? " AND endpoint = ?" : ""}`,
  )
    .bind(...to, ...(browser ? [browser] : []))
    .all<{ endpoint: string; p256dh: string; auth: string }>();
  // `sub` is a contact URI for the push service, not a delivery address. Required per RFC 8292: a
  // missing subject silently disables push rather than borrowing some other deployment's identity.
  if (!env.VAPID_SUBJECT) {
    console.log("push skipped: VAPID_SUBJECT is not set");
    return 0;
  }
  const vapid = { subject: env.VAPID_SUBJECT, publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY };
  let sent = 0;
  await Promise.all(
    results.map(async (r) => {
      const sub = { endpoint: r.endpoint, expirationTime: null, keys: { p256dh: r.p256dh, auth: r.auth } };
      // the library rejects non-https; loopback is allowed only for local testing
      const endpoint = env.DEV_EMAIL ? sub.endpoint.replace(/^http:\/\//, "https://") : sub.endpoint;
      const payload = await buildPushPayload({ data: JSON.stringify({ title, body, url }), options: { ttl: 3600 } }, { ...sub, endpoint }, vapid).catch((e) => {
        console.log("push payload failed", String(e));
        return null;
      });
      if (!payload) return;
      const res = await fetch(r.endpoint, payload).catch((e) => {
        console.log("push failed", r.endpoint.slice(0, 40), String(e));
        return null;
      });
      if (res?.ok) sent++;
      // 404/410 mean the browser dropped the subscription
      if (res && (res.status === 404 || res.status === 410)) {
        await env.DB.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").bind(r.endpoint).run();
      }
    }),
  );
  return sent;
}

// The viewer's net position in each group: paid minus their share, adjusted by payments.
async function balancesOf(env: Env, groupIds: string[], email: string) {
  const out = new Map<string, number>(groupIds.map((g) => [g, 0]));
  if (!groupIds.length) return out;
  const ph = groupIds.map(() => "?").join(",");
  const { results: bills } = await env.DB.prepare(
    `SELECT group_id, amount, paid_by, weights FROM bills WHERE group_id IN (${ph})`,
  )
    .bind(...groupIds)
    .all<{ group_id: string; amount: number; paid_by: string; weights: string | null }>();
  const { results: pays } = await env.DB.prepare(
    `SELECT group_id, amount, from_email, to_email FROM payments WHERE group_id IN (${ph})`,
  )
    .bind(...groupIds)
    .all<{ group_id: string; amount: number; from_email: string; to_email: string }>();

  for (const b of bills) {
    if (b.paid_by === email) out.set(b.group_id, (out.get(b.group_id) ?? 0) + b.amount);
    const weights = parse<Record<string, number>>(b.weights, {});
    const mine = Object.keys(weights).length ? split(b.amount, weights).find(([p]) => p === email) : undefined;
    if (mine) out.set(b.group_id, (out.get(b.group_id) ?? 0) - mine[1]);
  }
  for (const p of pays) {
    if (p.from_email === email) out.set(p.group_id, (out.get(p.group_id) ?? 0) + p.amount);
    if (p.to_email === email) out.set(p.group_id, (out.get(p.group_id) ?? 0) - p.amount);
  }
  return out;
}

const groupOut = (g: Record<string, unknown>) => ({
  id: g.id,
  name: g.name,
  createdBy: g.created_by,
  createdAt: g.created_at,
  // A group whose settlement plan is frozen: entries are read-only and only a settle-up payment is accepted.
  locked: Boolean(g.locked_at),
  ...(g.member_count !== undefined ? { memberCount: g.member_count } : {}),
});

// `shares` is derived here so every client shows the same đồng the summary charges; only `weights` is stored.
const sharesOf = (amount: number, weights: Record<string, number> | null) =>
  weights && Object.keys(weights).length ? Object.fromEntries(split(amount, weights)) : {};

const billOut = (b: Record<string, unknown>) => {
  // weights is the only stored list: its keys are the participants, in declaration order.
  const weights = parse<Record<string, number> | null>(b.weights as string, null);
  return {
    id: b.id as string,
    groupId: b.group_id as string,
    title: b.title as string,
    amount: b.amount as number,
    paidBy: b.paid_by as string,
    participants: Object.keys(weights ?? {}),
    weights,
    shares: sharesOf(b.amount as number, weights),
    image: (b.image ?? null) as string | null,
    createdBy: b.created_by as string,
    createdAt: b.created_at as string,
  };
};

const paymentOut = (p: Record<string, unknown>) => ({
  id: p.id as string,
  groupId: p.group_id as string,
  from: p.from_email as string,
  to: p.to_email as string,
  amount: p.amount as number,
  image: (p.image ?? null) as string | null,
  createdBy: p.created_by as string,
  createdAt: p.created_at as string,
});

function parseAmount(v: unknown): number | null {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : null;
}

// A bill's involved people and their shares are one thing: `weights` maps email -> weight, and its keys
// are the participants. String keys keep JSON decimal-safe. An absent map means the fallback person at 1.
function parseWeights(v: unknown, allowed: Set<string>, fallback: string): Record<string, number> | string {
  if (v === undefined || v === null) return { [fallback]: 1 };
  if (typeof v !== "object" || Array.isArray(v)) return "weights must be an object";
  const out: Record<string, number> = {};
  for (const [raw, w] of Object.entries(v as Record<string, unknown>)) {
    const email = normEmail(raw);
    if (!email) continue;
    if (!allowed.has(email)) return `not a member of this group: ${email}`;
    if (typeof w !== "number" || !Number.isFinite(w) || w < 1) return `weight for ${email} must be at least 1`;
    out[email] = w;
  }
  if (!Object.keys(out).length) return "participants required";
  return out;
}

const asId = (v: unknown) => (typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v) ? v : "");

// The key is minted by the upload endpoint, so the client echoes it back instead of naming it. What is checked
// is scope: the key must name this group and end in a uuid. A value equal to what is already stored stays
// valid, which is how a key written under the older layout survives an edit.
function pickImage(v: unknown, scope: string, before: string | null = null): string | null {
  if (v === before) return before;
  if (typeof v !== "string" || !v.startsWith(`${scope}/`)) return null;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v.slice(scope.length + 1)) ? v : null;
}

async function jsonBody(req: Request): Promise<Record<string, unknown>> {
  const b = await req.json().catch(() => null);
  return b && typeof b === "object" ? (b as Record<string, unknown>) : {};
}

// --- groups ---

on("POST", "/api/join/:token", async ({ env, email, p }) => {
  const [token] = p;
  const g = await env.DB.prepare("SELECT id, name FROM groups WHERE invite_token = ?")
    .bind(token)
    .first<{ id: string; name: string }>();
  if (!g) return error("invite link is invalid or was rotated", 404);
  await env.DB.prepare("INSERT OR IGNORE INTO members (group_id, email, created_at) VALUES (?, ?, ?)")
    .bind(g.id, email, new Date().toISOString())
    .run();
  return json({ id: g.id, name: g.name, joined: true });
});

// The Access name is a default: stored once, PATCH /api/me overrides it. It is read on the insert that creates
// the row, so an existing profile is one statement and never asks Access again; a row created without a display
// name keeps its email until its owner picks one.
async function ensureUserName(env: Env, req: Request, email: string) {
  const existing = await env.DB.prepare("SELECT name FROM users WHERE email = ?").bind(email).first<{ name: string }>();
  if (existing) return;
  const name = (await identityName(req)) || email;
  await env.DB.prepare("INSERT INTO users (email, name) VALUES (?, ?) ON CONFLICT (email) DO NOTHING")
    .bind(email, name)
    .run();
}

on("GET", "/api/push/key", async ({ env }) => json({ publicKey: env.VAPID_PUBLIC_KEY ?? "" }));

on("POST", "/api/push/subscribe", async ({ req, env, email }) => {
  const b = await jsonBody(req);
  const endpoint = typeof b.endpoint === "string" ? b.endpoint : "";
  const keys = (b.keys ?? {}) as Record<string, unknown>;
  const p256dh = typeof keys.p256dh === "string" ? keys.p256dh : "";
  const auth = typeof keys.auth === "string" ? keys.auth : "";
  const local = env.DEV_EMAIL && /^http:\/\/(127\.0\.0\.1|localhost):\d+\//.test(endpoint);
  if ((!endpoint.startsWith("https://") && !local) || !p256dh || !auth) return error("invalid subscription");
  // The endpoint identifies the browser: a rotated endpoint arrives as a new row, and the old one is
  // dropped later by the 404/410 sweep. Rows for other browsers stay — they are separate devices.
  await env.DB.prepare(
    `INSERT INTO push_subscriptions (endpoint, email, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (endpoint) DO UPDATE SET email = excluded.email, p256dh = excluded.p256dh, auth = excluded.auth, created_at = excluded.created_at`,
  )
    .bind(endpoint, email, p256dh, auth, new Date().toISOString())
    .run();
  return json({ ok: true }, 201);
});

on("DELETE", "/api/push/subscribe", async ({ req, env, email }) => {
  const raw = (await jsonBody(req)).endpoint;
  if (typeof raw !== "string" || !raw) return error("endpoint required");
  const { meta } = await env.DB.prepare("DELETE FROM push_subscriptions WHERE endpoint = ? AND email = ?")
    .bind(raw, email)
    .run();
  return json({ deleted: meta.changes });
});

// A one-shot self-check of this browser: the body names the caller's own subscription, so the other devices
// signed in to the same account stay quiet. The copy follows the language the app shows, so a Vietnamese UI
// never gets an English notification.
on("POST", "/api/push/test", async ({ req, env, email }) => {
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY || !env.VAPID_SUBJECT) return error("push not configured", 409);
  const { lang, endpoint } = await jsonBody(req);
  if (typeof endpoint !== "string" || !endpoint) return error("endpoint required");
  const locale = typeof lang === "string" ? lang : "";
  const sent = await sendPush(env, [email], translate(locale, "push.testTitle"), translate(locale, "push.testBody"), "/", endpoint);
  return json({ sent: sent > 0 });
});

on("GET", "/api/me", async ({ req, env, email }) => {
  await ensureUserName(env, req, email);
  const row = await env.DB.prepare("SELECT name, qr, bank, account FROM users WHERE email = ?")
    .bind(email)
    .first<{ name: string; qr: string | null; bank: string | null; account: string | null }>();
  return json(meOut(email, row));
});

// Bank code and account number are what let a settle-up mint a VietQR code; blank clears them.
on("PATCH", "/api/me", async ({ req, env, email }) => {
  const body = await jsonBody(req);
  if (body.name === undefined) return error("name required (1-60 chars)");
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name || name.length > 60) return error("name required (1-60 chars)");
  await env.DB.prepare("INSERT INTO users (email, name) VALUES (?, ?) ON CONFLICT (email) DO UPDATE SET name = excluded.name")
    .bind(email, name)
    .run();
  // A half-filled pair cannot form a code, so store neither. `undefined` means "not in this request" and keeps the
  // stored value, which is what the QR-upload path and any other partial edit rely on.
  if (body.bank !== undefined || body.account !== undefined) {
    const cur = await env.DB.prepare("SELECT bank, account FROM users WHERE email = ?")
      .bind(email)
      .first<{ bank: string | null; account: string | null }>();
    const bank = body.bank === undefined ? (cur?.bank ?? "") : typeof body.bank === "string" ? body.bank.trim().toUpperCase() : "";
    const account = body.account === undefined ? (cur?.account ?? "") : typeof body.account === "string" ? body.account.trim() : "";
    await env.DB.prepare("UPDATE users SET bank = ?, account = ? WHERE email = ?")
      .bind(bank && account ? bank : null, bank && account ? account : null, email)
      .run();
  }
  const row = await env.DB.prepare("SELECT name, qr, bank, account FROM users WHERE email = ?")
    .bind(email)
    .first<{ name: string; qr: string | null; bank: string | null; account: string | null }>();
  return json(meOut(email, row));
});

// A group's activity clock is a stored column, moved by every write that changes an entry: the list orders on
// it, so it is also the index the page reads, instead of a maximum recomputed per row from two tables.
const touchGroup = (env: Env, id: string) =>
  env.DB.prepare("UPDATE groups SET updated_at = ? WHERE id = ?").bind(new Date().toISOString(), id);

on("GET", "/api/groups", async ({ env, email, url }) => {
  const q = (url.searchParams.get("q") ?? "").trim().slice(0, 80);
  const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 5, 1), 50);
  const offset = Math.max(Number(url.searchParams.get("offset")) || 0, 0);
  const filter = `EXISTS (SELECT 1 FROM members m WHERE m.group_id = g.id AND m.email = ?)${q ? " AND g.name LIKE ?" : ""}`;
  const args = q ? [email, `%${q}%`] : [email];

  const total = await env.DB.prepare(`SELECT COUNT(*) AS c FROM groups g WHERE ${filter}`)
    .bind(...args)
    .first<{ c: number }>();
  const { results } = await env.DB.prepare(
    `SELECT g.*, (SELECT COUNT(*) FROM members x WHERE x.group_id = g.id) AS member_count
     FROM groups g
     WHERE ${filter}
     ORDER BY g.updated_at DESC
     LIMIT ? OFFSET ?`,
  )
    .bind(...args, limit, offset)
    .all<Record<string, unknown>>();
  const balances = await balancesOf(env, results.map((g) => g.id as string), email);
  return json({
    groups: results.map((g) => ({ ...groupOut(g), updatedAt: g.updated_at, myBalance: balances.get(g.id as string) ?? 0 })),
    total: total?.c ?? 0,
    limit,
    offset,
  });
});

on("POST", "/api/groups", async ({ req, env, email }) => {
  const body = await jsonBody(req);
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name || name.length > 80) return error("name required (1-80 chars)");
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO groups (id, name, created_by, created_at, updated_at, invite_token) VALUES (?, ?, ?, ?, ?, ?)").bind(id, name, email, now, now, crypto.randomUUID()),
    env.DB.prepare("INSERT INTO members (group_id, email, created_at) VALUES (?, ?, ?)").bind(id, email, now),
  ]);
  return json({ id, name, createdBy: email, createdAt: now, memberCount: 1 }, 201);
});

on("GET", "/api/groups/:id", async ({ req, env, email, p }) => {
  const [id] = p;
  if (!(await groupAccess(env, id, email))) return error("forbidden", 403);
  await ensureUserName(env, req, email);
  const g = await env.DB.prepare("SELECT * FROM groups WHERE id = ?").bind(id).first<Record<string, unknown>>();
  if (!g) return error("not found", 404);
  return json({ ...groupOut(g), inviteToken: g.invite_token, members: await membersOf(env, id), me: email });
});

on("PATCH", "/api/groups/:id", async ({ req, env, email, p }) => {
  const [id] = p;
  if (!(await groupAccess(env, id, email))) return error("forbidden", 403);
  const body = await jsonBody(req);
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name || name.length > 80) return error("name required (1-80 chars)");
  await env.DB.prepare("UPDATE groups SET name = ? WHERE id = ?").bind(name, id).run();
  return json({ id, name });
});

on("DELETE", "/api/groups/:id", async ({ env, email, p }) => {
  const [id] = p;
  if (!(await groupAccess(env, id, email))) return error("forbidden", 403);
  await removeGroupData(env, id);
  return json({ ok: true });
});

// Locking freezes the settle-up plan as it reads at that moment, so the table stops reshuffling while people pay.
// Any member may lock or unlock; the group has no owner above the rest, and a lock is reversible.
on("PATCH", "/api/groups/:id/lock", async ({ req, env, email, p }) => {
  const [id] = p;
  if (!(await groupAccess(env, id, email))) return error("forbidden", 403);
  const body = await jsonBody(req).catch(() => ({}) as { locked?: boolean });
  const locked = body.locked !== false; // locking is the default, since that is the point of the call
  if (!locked) {
    await env.DB.prepare("UPDATE groups SET locked_at = NULL, settle_plan = NULL WHERE id = ?").bind(id).run();
    return json({ id, locked: false });
  }
  const members = await membersOf(env, id);
  const [bills, payments] = [await billsOf(env, id), await paymentsOf(env, id)];
  const plan = await summaryOf(env, members, bills, payments);
  await env.DB.prepare("UPDATE groups SET locked_at = ?, settle_plan = ? WHERE id = ?")
    .bind(new Date().toISOString(), JSON.stringify(plan.settlements), id)
    .run();
  return json({ id, locked: true, settlements: plan.settlements });
});

async function removeGroupData(env: Env, id: string) {
  // Rows first: a sweep that fails afterwards leaves an unreferenced object, which a later sweep can still find,
  // where the other order would leave rows pointing at objects that are already gone.
  await env.DB.batch([
    env.DB.prepare("DELETE FROM bills WHERE group_id = ?").bind(id),
    env.DB.prepare("DELETE FROM payments WHERE group_id = ?").bind(id),
    env.DB.prepare("DELETE FROM members WHERE group_id = ?").bind(id),
    env.DB.prepare("DELETE FROM groups WHERE id = ?").bind(id),
  ]);
  // Prefixes, not ids: this also removes images uploaded for entries that were never saved.
  await Promise.all([deletePrefix(env, `bills/${id}/`), deletePrefix(env, `payments/${id}/`)]);
}

on("POST", "/api/groups/:id/invite", async ({ env, email, p }) => {
  const [id] = p;
  if (!(await groupAccess(env, id, email))) return error("forbidden", 403);
  const token = crypto.randomUUID();
  await env.DB.prepare("UPDATE groups SET invite_token = ? WHERE id = ?").bind(token, id).run();
  return json({ inviteToken: token });
});

on("POST", "/api/groups/:id/members", async ({ req, env, email, p }) => {
  const [id] = p;
  if (!(await groupAccess(env, id, email))) return error("forbidden", 403);
  const invited = normEmail((await jsonBody(req)).email);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(invited)) return error("valid email required");
  await env.DB.prepare("INSERT OR IGNORE INTO members (group_id, email, created_at) VALUES (?, ?, ?)")
    .bind(id, invited, new Date().toISOString())
    .run();
  return json({ members: await membersOf(env, id) }, 201);
});

on("DELETE", "/api/groups/:id/members/:member", async ({ env, email, p }) => {
  const [id, raw] = p;
  const target = normEmail(decodeURIComponent(raw));
  if (!(await groupAccess(env, id, email))) return error("forbidden", 403);
  await env.DB.prepare("DELETE FROM members WHERE group_id = ? AND email = ?").bind(id, target).run();
  if (!(await membersOf(env, id)).length) await removeGroupData(env, id);
  return json({ ok: true });
});

// --- bills ---

async function billsOf(env: Env, id: string) {
  const { results } = await env.DB.prepare("SELECT * FROM bills WHERE group_id = ? ORDER BY created_at DESC, rowid DESC")
    .bind(id)
    .all<Record<string, unknown>>();
  return results.map(billOut);
}

on("GET", "/api/groups/:id/bills", async ({ env, email, p }) => {
  const [id] = p;
  if (!(await groupAccess(env, id, email))) return error("forbidden", 403);
  return json(await billsOf(env, id));
});

on("POST", "/api/groups/:id/bills", async ({ req, env, email, p, ctx }) => {
  const [id] = p;
  const access = await groupAccess(env, id, email);
  if (!access) return error("forbidden", 403);
  if (access.locked_at) return lockedError();
  const body = await jsonBody(req);
  const amount = parseAmount(body.amount);
  if (!amount) return error("amount must be a positive integer (VND)");
  const allowed = new Set((await membersOf(env, id)).map((m) => m.email));
  const paidBy = normEmail(body.paidBy) || email;
  if (!allowed.has(paidBy)) return error("paidBy must be a member of this group");
  const weights = parseWeights(body.weights, allowed, paidBy);
  if (typeof weights === "string") return error(weights);
  const title = typeof body.title === "string" ? body.title.trim().slice(0, 200) : "";
  // The client mints the id so it can upload the image before the row exists; reject a live id instead of
  // silently adopting someone else's bill.
  const billId = body.id === undefined ? crypto.randomUUID() : asId(body.id);
  if (!billId) return error("id must be a UUID");
  if (await env.DB.prepare("SELECT 1 AS ok FROM bills WHERE id = ?").bind(billId).first()) return error("id already used", 409);
  const bill = {
    id: billId,
    title,
    amount,
    paidBy,
    weights,
    createdAt: new Date().toISOString(),
    createdBy: email,
  };
  const image = pickImage(body.image, `bills/${id}`);
  if (image && !(await env.IMAGES.head(image))) return error("image no longer exists", 409);
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO bills (id, group_id, title, amount, paid_by, weights, image, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).bind(bill.id, id, bill.title, bill.amount, bill.paidBy, JSON.stringify(weights), image, email, bill.createdAt),
    touchGroup(env, id),
  ]);
  ctx.waitUntil(notifyBillCreated(env, id, email, { ...bill, participants: Object.keys(weights) }).catch(() => undefined));
  return json(
    billOut({
      id: bill.id, group_id: id, title: bill.title, amount: bill.amount, paid_by: bill.paidBy,
      weights: JSON.stringify(weights), image, created_by: email, created_at: bill.createdAt,
    }),
    201,
  );
});

on("PATCH", "/api/groups/:id/bills/:bill", async ({ req, env, email, p }) => {
  const [id, billId] = p;
  const access = await groupAccess(env, id, email);
  if (!access) return error("forbidden", 403);
  if (access.locked_at) return lockedError();
  const row = await env.DB.prepare("SELECT * FROM bills WHERE id = ? AND group_id = ?")
    .bind(billId, id)
    .first<Record<string, unknown>>();
  if (!row) return error("not found", 404);
  const body = await jsonBody(req);
  const current = billOut(row);
  const amount = body.amount === undefined ? current.amount : parseAmount(body.amount);
  if (!amount) return error("amount must be a positive integer (VND)");
  const allowed = new Set((await membersOf(env, id)).map((m) => m.email));
  const paidBy = body.paidBy === undefined ? current.paidBy : normEmail(body.paidBy);
  if (!allowed.has(paidBy as string)) return error("paidBy must be a member of this group");
  const prev = body.weights ?? current.weights ?? null;
  const weights = parseWeights(prev, allowed, paidBy as string);
  if (typeof weights === "string") return error(weights);
  const title = body.title === undefined ? current.title : typeof body.title === "string" ? body.title.trim().slice(0, 200) : current.title;
  const before = (current.image as string | null) ?? null;
  // The upload already minted the key; this only checks it sits under this entry. An absent field means "not in
  // this request" and keeps what is stored, which is what every other partial edit relies on.
  const image = body.image === undefined ? before : pickImage(body.image, `bills/${id}`, before);
  if (image !== before && image && !(await env.IMAGES.head(image))) return error("image no longer exists", 409);
  // Compare-and-swap on the image read above: an edit that raced another edit or a delete learns it lost instead
  // of leaving the object it just wrote referenced by nothing.
  const { meta } = await env.DB.prepare(
    "UPDATE bills SET title = ?, amount = ?, paid_by = ?, weights = ?, image = ? WHERE id = ? AND group_id = ? AND image IS ?",
  )
    .bind(title, amount, paidBy, JSON.stringify(weights), image, billId, id, before)
    .run();
  if (!meta.changes) {
    if (image && image !== before) await deleteImages(env, [image]);
    return error("entry changed; please retry", 409);
  }
  await touchGroup(env, id);
  if (before && before !== image) await deleteImages(env, [before]);
  return json(billOut({ ...row, title, amount, paid_by: paidBy, weights: JSON.stringify(weights), image }));
});

on("DELETE", "/api/groups/:id/bills/:bill", async ({ env, email, p }) => {
  const [id, billId] = p;
  const access = await groupAccess(env, id, email);
  if (!access) return error("forbidden", 403);
  if (access.locked_at) return lockedError();
  // The row states the key it pointed at as it is removed, so the delete needs no preceding read and cannot act on
  // a value an edit has since replaced. No row means the entry is already gone.
  const { results } = await env.DB.prepare("DELETE FROM bills WHERE id = ? AND group_id = ? RETURNING image")
    .bind(billId, id)
    .all<{ image: string | null }>();
  if (!results.length) return error("not found", 404);
  await touchGroup(env, id);
  await deleteImages(env, results.map((r) => r.image).filter(Boolean) as string[]);
  return json({ ok: true });
});

// --- payments ---

async function paymentsOf(env: Env, id: string) {
  const { results } = await env.DB.prepare("SELECT * FROM payments WHERE group_id = ? ORDER BY created_at DESC, rowid DESC")
    .bind(id)
    .all<Record<string, unknown>>();
  return results.map(paymentOut);
}

on("GET", "/api/groups/:id/payments", async ({ env, email, p }) => {
  const [id] = p;
  if (!(await groupAccess(env, id, email))) return error("forbidden", 403);
  return json(await paymentsOf(env, id));
});

on("POST", "/api/groups/:id/payments", async ({ req, env, email, p }) => {
  const [id] = p;
  const access = await groupAccess(env, id, email);
  if (!access) return error("forbidden", 403);
  const body = await jsonBody(req);
  const amount = parseAmount(body.amount);
  if (!amount) return error("amount must be a positive integer (VND)");
  const allowed = new Set((await membersOf(env, id)).map((m) => m.email));
  const from = normEmail(body.from);
  const to = normEmail(body.to);
  if (!allowed.has(from) || !allowed.has(to)) return error("from and to must be members of this group");
  if (from === to) return error("from and to must differ");
  // While locked the only permitted payment is one that settles a row of the frozen plan — same payer, same payee,
  // no more than that row still has left. The plan already reflects every payment made before the freeze, so only
  // those made since count against a row, or a pair that paid earlier would be refused its own remainder.
  if (access.locked_at) {
    const plan = parse<{ from: string; to: string; amount: number }[]>(access.settle_plan, []);
    const row = plan.find((r) => r.from === from && r.to === to);
    if (!row) return error("only a settle-up payment is allowed while the group is locked", 409);
    const { results } = await env.DB.prepare(
      "SELECT amount FROM payments WHERE group_id = ? AND from_email = ? AND to_email = ? AND created_at > ?",
    )
      .bind(id, from, to, access.locked_at)
      .all<{ amount: number }>();
    const left = row.amount - results.reduce((sum, p) => sum + p.amount, 0);
    if (amount > left) return error("payment exceeds the settle-up amount left", 409);
  }
  const payId = body.id === undefined ? crypto.randomUUID() : asId(body.id);
  if (!payId) return error("id must be a UUID");
  if (await env.DB.prepare("SELECT 1 AS ok FROM payments WHERE id = ?").bind(payId).first()) return error("id already used", 409);
  const payment = { id: payId, from, to, amount, createdBy: email, createdAt: new Date().toISOString() };
  const image = pickImage(body.image, `payments/${id}`);
  if (image && !(await env.IMAGES.head(image))) return error("image no longer exists", 409);
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO payments (id, group_id, from_email, to_email, amount, image, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).bind(payment.id, id, from, to, amount, image, email, payment.createdAt),
    touchGroup(env, id),
  ]);
  return json({ ...payment, image }, 201);
});

on("PATCH", "/api/groups/:id/payments/:payment", async ({ req, env, email, p }) => {
  const [id, paymentId] = p;
  const access = await groupAccess(env, id, email);
  if (!access) return error("forbidden", 403);
  if (access.locked_at) return lockedError();
  const row = await env.DB.prepare("SELECT * FROM payments WHERE id = ? AND group_id = ?")
    .bind(paymentId, id)
    .first<Record<string, unknown>>();
  if (!row) return error("not found", 404);
  const body = await jsonBody(req);
  const current = paymentOut(row);
  const amount = body.amount === undefined ? current.amount : parseAmount(body.amount);
  if (!amount) return error("amount must be a positive integer (VND)");
  const allowed = new Set((await membersOf(env, id)).map((m) => m.email));
  const from = body.from === undefined ? current.from : normEmail(body.from);
  const to = body.to === undefined ? current.to : normEmail(body.to);
  if (!allowed.has(from as string) || !allowed.has(to as string)) return error("from and to must be members of this group");
  if (from === to) return error("from and to must differ");
  const before = (current.image as string | null) ?? null;
  const image = body.image === undefined ? before : pickImage(body.image, `payments/${id}`, before);
  if (image !== before && image && !(await env.IMAGES.head(image))) return error("image no longer exists", 409);
  const { meta } = await env.DB.prepare(
    "UPDATE payments SET from_email = ?, to_email = ?, amount = ?, image = ? WHERE id = ? AND group_id = ? AND image IS ?",
  )
    .bind(from, to, amount, image, paymentId, id, before)
    .run();
  if (!meta.changes) {
    if (image && image !== before) await deleteImages(env, [image]);
    return error("entry changed; please retry", 409);
  }
  await touchGroup(env, id);
  if (before && before !== image) await deleteImages(env, [before]);
  return json({ ...current, from, to, amount, image });
});

on("DELETE", "/api/groups/:id/payments/:payment", async ({ env, email, p }) => {
  const [id, paymentId] = p;
  const access = await groupAccess(env, id, email);
  if (!access) return error("forbidden", 403);
  if (access.locked_at) return lockedError();
  const { results } = await env.DB.prepare("DELETE FROM payments WHERE id = ? AND group_id = ? RETURNING image")
    .bind(paymentId, id)
    .all<{ image: string | null }>();
  if (!results.length) return error("not found", 404);
  await touchGroup(env, id);
  await deleteImages(env, results.map((r) => r.image).filter(Boolean) as string[]);
  return json({ ok: true });
});

// --- summary ---

// Balances are derived from the same rows the lists show. One group load needs the group, its bills, its
// payments and this; computing it from already-fetched rows keeps a single round trip possible.
// `frozen` is the plan stored at lock time and `frozenAt` the moment it was cut: while it is present the settle-up
// table is that plan, drawn down only by payments made after it, because the greedy matching reshuffles who pays
// whom the moment one balance crosses another.
async function summaryOf(
  env: Env,
  members: { email: string; name: string }[],
  bills: { amount: number; paidBy: string; weights: Record<string, number> | null }[],
  payments: { amount: number; from: string; to: string; createdAt: string }[],
  frozen: string | null = null,
  frozenAt: string | null = null,
) {
  const nameOf = new Map(members.map((m) => [m.email, m.name]));

  const balances = new Map<string, number>(members.map((m) => [m.email, 0]));
  // What each person's share adds up to across the bills they are in — the money they consumed, which is
  // not what they handed over (the payer covers the whole bill).
  const spent = new Map<string, number>(members.map((m) => [m.email, 0]));
  let totalSpent = 0;
  for (const b of bills) {
    totalSpent += b.amount;
    const weights = b.weights;
    if (!weights || !Object.keys(weights).length) continue;
    balances.set(b.paidBy, (balances.get(b.paidBy) ?? 0) + b.amount);
    for (const [person, share] of split(b.amount, weights)) {
      balances.set(person, (balances.get(person) ?? 0) - share);
      spent.set(person, (spent.get(person) ?? 0) + share);
    }
  }
  for (const p of payments) {
    balances.set(p.from, (balances.get(p.from) ?? 0) + p.amount);
    balances.set(p.to, (balances.get(p.to) ?? 0) - p.amount);
  }

  // While locked, the table is the frozen plan drawn down by what has been paid since the freeze: a row shrinks as
  // it is paid and disappears when done, the others keep their payer, payee and amount. The plan was computed from
  // balances that already included every earlier payment, so counting those again would cancel rows twice over —
  // a row paid before the lock would shrink by its own amount for no reason, and vanish if it had been cleared.
  const planned = frozen === null ? null : parse<{ from: string; to: string; amount: number }[]>(frozen, []);
  let rows: { from: string; to: string; amount: number }[];
  if (planned) {
    const left = planned.map((r) => ({ ...r }));
    for (const p of payments) {
      if (frozenAt && p.createdAt <= frozenAt) continue;
      const row = left.find((r) => r.from === p.from && r.to === p.to && r.amount > 0);
      if (row) row.amount = Math.max(0, row.amount - p.amount);
    }
    rows = left.filter((r) => r.amount > 0);
  } else {
    const debtors = [...balances].filter(([, v]) => v < 0).map(([who, v]) => ({ who, v: -v })).sort((a, b) => b.v - a.v);
    const creditors = [...balances].filter(([, v]) => v > 0).map(([who, v]) => ({ who, v })).sort((a, b) => b.v - a.v);
    rows = [];
    for (let i = 0, j = 0; i < debtors.length && j < creditors.length; ) {
      const amount = Math.min(debtors[i].v, creditors[j].v);
      if (amount > 0) rows.push({ from: debtors[i].who, to: creditors[j].who, amount });
      debtors[i].v -= amount;
      creditors[j].v -= amount;
      if (!debtors[i].v) i++;
      if (!creditors[j].v) j++;
    }
  }

  return {
    totalSpent,
    locked: planned !== null,
    balances: [...balances].map(([m, v]) => ({ email: m, name: nameOf.get(m) ?? m, balance: v, spent: spent.get(m) ?? 0 })),
    settlements: rows.map((t) => ({ ...t, fromName: nameOf.get(t.from) ?? t.from, toName: nameOf.get(t.to) ?? t.to })),
  };
}

// One round trip for the whole group screen: the group, both lists and the derived balances. The client
// used to fire four requests per render and again after every edit; this is the same data in one.
on("GET", "/api/groups/:id/view", async ({ req, env, email, p }) => {
  const [id] = p;
  if (!(await groupAccess(env, id, email))) return error("forbidden", 403);
  await ensureUserName(env, req, email);
  const g = await env.DB.prepare("SELECT * FROM groups WHERE id = ?").bind(id).first<Record<string, unknown>>();
  if (!g) return error("not found", 404);
  const members = await membersOf(env, id);
  const [bills, payments] = [await billsOf(env, id), await paymentsOf(env, id)];
  return json({
    ...groupOut(g),
    inviteToken: g.invite_token,
    members,
    me: email,
    myName: (await displayName(env, email)),
    bills,
    payments,
    // A locked group reports the plan it froze; the balances stay live because payments still move them.
    summary: await summaryOf(env, members, bills, payments, g.settle_plan as string | null, g.locked_at as string | null),
  });
});

on("GET", "/api/groups/:id/summary", async ({ env, email, p }) => {
  const [id] = p;
  const access = await groupAccess(env, id, email);
  if (!access) return error("forbidden", 403);
  const members = await membersOf(env, id);
  return json(await summaryOf(env, members, await billsOf(env, id), await paymentsOf(env, id), access.settle_plan, access.locked_at));
});

// --- images ---

// The object is a function of the entry id, so the client states its intent and the Worker owns the key.
on("POST", "/api/groups/:id/bills/:bill/image", ({ req, env, email, p }) =>
  uploadImage(req, env, email, p[0], "bills", p[1]),
);
on("POST", "/api/groups/:id/payments/:payment/image", ({ req, env, email, p }) =>
  uploadImage(req, env, email, p[0], "payments", p[1]),
);

async function uploadImage(req: Request, env: Env, email: string, groupId: string, kind: "bills" | "payments", entryId: string) {
  if (!(await groupAccess(env, groupId, email))) return error("forbidden", 403);
  if (!/^[0-9a-f-]{36}$/.test(entryId)) return error("invalid id");
  const form = await req.formData().catch(() => null);
  const file = form?.get("file");
  if (!(file instanceof File)) return error("file field required");
  if (!file.type.startsWith("image/")) return error("only images are allowed");
  if (file.size > 8 * 1024 * 1024) return error("image must be under 8 MB");
  // A key is minted per upload and returned, so replacing a picture never overwrites an object a browser may
  // still hold: the new one is a new URL, and the old is deleted once the row points at the new.
  const key = entryKey(kind, groupId);
  await env.IMAGES.put(key, file, { httpMetadata: { contentType: file.type } });
  return json({ key, url: `/img/${key}` }, 201);
}

// --- profile QR ---

// A person's payment QR is public: anyone holding the link may see where to send money.

on("POST", "/api/me/qr", async ({ req, env, email }) => {
  const form = await req.formData().catch(() => null);
  const file = form?.get("file");
  if (!(file instanceof File)) return error("file field required");
  if (!file.type.startsWith("image/")) return error("only images are allowed");
  if (file.size > 8 * 1024 * 1024) return error("image must be under 8 MB");
  // The row exists before the picture points at it, so an upload never invents a name of its own.
  await ensureUserName(env, req, email);
  const before = (await env.DB.prepare("SELECT qr FROM users WHERE email = ?").bind(email).first<{ qr: string | null }>())?.qr ?? null;
  const key = qrKey();
  await env.IMAGES.put(key, file, { httpMetadata: { contentType: file.type } });
  // Same order as an avatar: write the object, move the row, then drop the object it pointed at before.
  const { meta } = await env.DB.prepare("UPDATE users SET qr = ? WHERE email = ? AND qr IS ?")
    .bind(key, email, before)
    .run();
  if (!meta.changes) {
    await env.IMAGES.delete(key).catch(() => undefined);
    return error("QR changed while uploading; please retry", 409);
  }
  if (before) await env.IMAGES.delete(before).catch(() => undefined);
  return json({ qr: qrUrl(key) }, 201);
});

on("DELETE", "/api/me/qr", async ({ env, email }) => {
  const before = (await env.DB.prepare("SELECT qr FROM users WHERE email = ?").bind(email).first<{ qr: string | null }>())?.qr ?? null;
  const { meta } = await env.DB.prepare("UPDATE users SET qr = NULL WHERE email = ? AND qr IS ?").bind(email, before).run();
  if (!meta.changes) return error("QR changed; please retry", 409);
  if (before) await env.IMAGES.delete(before).catch(() => undefined);
  return json({ qr: null });
});

async function serveImage(req: Request, env: Env, email: string, key: string) {
  // A QR is public: it encodes where to send money, not who sent it, so it needs no membership check.
  const qr = /^qrs\/([^/]+)$/.exec(key);
  // `<kind>/<group>/<uuid>`: the uuid sits where an entry id used to, so one pattern serves both generations.
  const entry = /^(bills|payments)\/([0-9a-f-]{36})\/[0-9a-f-]{36}$/.exec(key);
  // Keys written before the layout split (`<group-id>/<uuid>.<ext>`), still served for existing rows.
  const legacy = LEGACY_RE.exec(key);
  if (qr) {
    // public
  } else if (entry) {
    if (!(await groupAccess(env, entry[2], email))) return error("forbidden", 403);
  } else if (legacy) {
    if (!(await groupAccess(env, legacy[1], email))) return error("forbidden", 403);
  } else return error("not found", 404);

  const obj = await env.IMAGES.get(key);
  if (!obj) return error("not found", 404);
  const etag = obj.httpEtag;
  // Every key is written once: a uuid is minted per upload, and an entry id was never reused either. A legacy
  // object predates that guarantee and may have been overwritten in place, so only it revalidates.
  const cacheControl = legacy ? "private, no-cache" : "private, max-age=31536000, immutable";
  if (req.headers.get("if-none-match") === etag) {
    return new Response(null, { status: 304, headers: { etag, "cache-control": cacheControl } });
  }
  return new Response(obj.body, {
    headers: {
      "content-type": obj.httpMetadata?.contentType ?? "application/octet-stream",
      etag,
      "cache-control": cacheControl,
    },
  });
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const email = normEmail(req.headers.get("cf-access-authenticated-user-email")) || (env.DEV_EMAIL ? normEmail(env.DEV_EMAIL) : "");
    if (!email) return error("unauthenticated", 401);
    if (url.pathname.startsWith("/img/")) return serveImage(req, env, email, url.pathname.slice("/img/".length));
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = url.pathname.match(r.re);
      if (m) return r.fn({ req, env, url, email, p: m.slice(1), ctx });
    }
    return error("not found", 404);
  },
};
