/**
 * Hosted Pooled: one Node HTTP server with
 *   GET  /            sign-up page (email + building → personal connector link)
 *   POST /signup      creates the user and an API key, shows the link
 *   ALL  /mcp/:key    the MCP endpoint Claude connects to (Streamable HTTP, stateless)
 *   ALL  /mcp         same, with "Authorization: Bearer <key>"
 *   GET  /r/:slug     public status page for a run (no names or items)
 *   GET  /static/*    background video, poster image and logo (with byte ranges for video)
 *   GET  /health
 * plus a once-a-minute job that sends reminders and closes runs at their cutoff.
 */
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { eq } from "drizzle-orm";
import { createDb, isMain, loadEnv, runMigrations, runs, users, type Db } from "@pooled/db";
import { closeDueRuns, createApiKey, deleteAccount, describeDeletion, displayName, loadRun, previewDeletion, remindDueRuns, userForApiKey, type Notifier } from "@pooled/core";
import { demoRun } from "./demo";
import { createNotifier } from "./email";
import { checkEmailPage, deleteConfirmPage, deletedPage, errorPage, linkPage, notFoundPage, runPage, setupPage, signupPage, totalsPage, unsubscribedPage } from "./pages";
import { createRunServer } from "./run-tools";

export { esc } from "./pages";

export interface AppOptions {
  db: Db;
  notify: Notifier & { live?: boolean };
  publicUrl?: string;
  /** Browser key for Google Places address autocomplete; without it the form keeps a plain building box. */
  mapsKey?: string;
  now?: () => Date;
}

const MAX_BODY = 1_000_000;
/** Private pages (setup links, totals) ask search engines and link previews not to keep them. */
const PRIVATE = { "X-Robots-Tag": "noindex, nofollow, noarchive", "Referrer-Policy": "no-referrer" };
const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), "../public");
const STATIC: Record<string, string> = { "pool.mp4": "video/mp4", "poster.jpg": "image/jpeg", "logo.svg": "image/svg+xml" };

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("body too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function send(res: ServerResponse, status: number, body: string, type = "text/html; charset=utf-8", extra: Record<string, string> = {}) {
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...extra });
  res.end(body);
}

/** Serve a file from public/, honoring a single "bytes=a-b" range (Safari needs it for video). */
async function serveStatic(req: IncomingMessage, res: ServerResponse, name: string) {
  const type = STATIC[name];
  if (!type || (req.method !== "GET" && req.method !== "HEAD")) return send(res, 404, notFoundPage("Not found", "That file doesn't exist."));
  const path = join(PUBLIC_DIR, name);
  const { size } = await stat(path);
  const base = { "Content-Type": type, "Cache-Control": "public, max-age=86400", "Accept-Ranges": "bytes", "X-Content-Type-Options": "nosniff" };
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
  if (m && (m[1] || m[2])) {
    let start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
    let end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
    if (!m[1]) end = size - 1;
    if (start >= size || start > end) {
      res.writeHead(416, { ...base, "Content-Range": `bytes */${size}` });
      return res.end();
    }
    res.writeHead(206, { ...base, "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": end - start + 1 });
    if (req.method === "HEAD") return res.end();
    createReadStream(path, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, { ...base, "Content-Length": size });
  if (req.method === "HEAD") return res.end();
  createReadStream(path).pipe(res);
}

export function createApp(opts: AppOptions) {
  const now = () => opts.now?.() ?? new Date();

  function baseUrl(req: IncomingMessage) {
    if (opts.publicUrl) return opts.publicUrl.replace(/\/$/, "");
    const proto = (req.headers["x-forwarded-proto"] as string | undefined)?.split(",")[0] ?? "http";
    return `${proto}://${req.headers.host ?? "localhost"}`;
  }

  async function handleMcp(req: IncomingMessage, res: ServerResponse, key: string | undefined) {
    const user = await userForApiKey(opts.db, key);
    if (!user) return send(res, 401, JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message: "Invalid or missing Pooled link." }, id: null }), "application/json");
    if (req.method !== "POST")
      return send(res, 405, JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null }), "application/json");
    let body: unknown;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return send(res, 400, JSON.stringify({ jsonrpc: "2.0", error: { code: -32700, message: "Parse error" }, id: null }), "application/json");
    }
    // Stateless: a fresh server + transport per request, acting as this user.
    const server = createRunServer({ db: opts.db, userId: user.id, notify: opts.notify, publicUrl: baseUrl(req), now });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  async function handleSignup(req: IncomingMessage, res: ServerResponse) {
    const form = new URLSearchParams(await readBody(req));
    const email = (form.get("email") ?? "").trim().toLowerCase();
    const name = (form.get("name") ?? "").trim().slice(0, 60);
    const building = (form.get("building") ?? "").trim().slice(0, 100);
    let venmo = (form.get("venmo") ?? "").trim();
    const fail = (msg: string) => send(res, 400, signupPage(msg, opts.mapsKey));
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) return fail("Please enter a valid email.");
    if (!name || !building) return fail(opts.mapsKey ? "Please fill in your name and pick your address from the list." : "Please fill in your name and building.");
    if (!venmo) return fail("Please add your Venmo handle, so people can pay you back.");
    if (!/^@?[A-Za-z0-9_-]{2,30}$/.test(venmo)) return fail("That Venmo handle doesn't look right.");
    if (!venmo.startsWith("@")) venmo = `@${venmo}`;
    // Exact location from Google Places (optional: absent when the lookup didn't load).
    const lat = Number(form.get("lat")), lng = Number(form.get("lng"));
    const hasPoint = form.get("lat") && form.get("lng") && Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
    const place = hasPoint
      ? { address: (form.get("address") ?? "").trim().slice(0, 300) || null, placeId: (form.get("place_id") ?? "").trim().slice(0, 300) || null, lat, lng }
      : { address: null, placeId: null, lat: null, lng: null };

    const notifyNearby = form.get("notify_nearby") === "1";

    const [existing] = await opts.db.select().from(users).where(eq(users.email, email));
    // With live email, an existing account is only touched via its inbox: no profile change here.
    const user = existing
      ? opts.notify.live
        ? existing
        : (await opts.db.update(users).set({ name, building, ...place, notifyNearby, venmo }).where(eq(users.id, existing.id)).returning())[0]!
      : (await opts.db.insert(users).values({ email, name, building, ...place, notifyNearby, venmo }).returning())[0]!;
    const key = await createApiKey(opts.db, user.id, "web signup");
    const link = `${baseUrl(req)}/mcp/${key}`;
    const setupUrl = `${baseUrl(req)}/setup/${key}`;
    try {
      await opts.notify.send({
        to: email,
        subject: "Get started with Pooled",
        text:
          `Hi ${name},\n\nYou're signed up for Pooled. One step left: copy this line into Claude:\n\n` +
          `Help me set up Pooled, a shared grocery delivery service. My setup page: ${setupUrl}\n\n` +
          `Claude reads your setup page and walks you through adding Pooled.\n\n` +
          `Prefer to do it yourself? In Claude, open Customize → Connectors → + → Add custom connector, name it Pooled, and use this URL:\n${link}\n\n` +
          `Keep both links private: they work like a password.`,
      });
    } catch (e) {
      console.error("[pooled] signup email failed:", e);
    }
    // An existing account only gets its new link by email when email delivery is live, so
    // typing someone else's address on this page doesn't hand over their account.
    if (existing && opts.notify.live) return send(res, 200, checkEmailPage(email));
    return send(res, 200, linkPage(link, name, setupUrl));
  }

  return async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://x");
    const path = url.pathname.replace(/\/+$/, "") || "/";
    try {
      if (path === "/health") return send(res, 200, "ok", "text/plain");
      if (path === "/" && req.method === "GET") return send(res, 200, signupPage(undefined, opts.mapsKey));
      if (path === "/signup" && req.method === "POST") return await handleSignup(req, res);
      const file = path.match(/^\/static\/([a-z0-9.-]+)$/);
      if (file) return await serveStatic(req, res, file[1]!);
      const mcpKey = path.match(/^\/mcp\/([A-Za-z0-9_-]{10,100})$/);
      if (mcpKey) return await handleMcp(req, res, mcpKey[1]);
      if (path === "/mcp") return await handleMcp(req, res, (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "") || undefined);
      // Sample pages with made-up data (no database, no email), for demos.
      if (path === "/demo/totals" && req.method === "GET") return send(res, 200, totalsPage(demoRun("settled")));
      if (path === "/demo/totals-before" && req.method === "GET") return send(res, 200, totalsPage(demoRun("open")));
      if (path === "/demo/run" && req.method === "GET") return send(res, 200, runPage(demoRun("open"), baseUrl(req)));
      const setup = path.match(/^\/setup\/([A-Za-z0-9_-]{10,100})$/);
      if (setup && req.method === "GET") {
        const user = await userForApiKey(opts.db, setup[1]);
        if (!user) return send(res, 404, notFoundPage("Setup link not found", "Sign up again with your email to get a new one."));
        return send(res, 200, setupPage(displayName(user), `${baseUrl(req)}/mcp/${setup[1]}`, `${baseUrl(req)}/setup/${setup[1]}/delete`), undefined, PRIVATE);
      }
      const del = path.match(/^\/setup\/([A-Za-z0-9_-]{10,100})\/delete$/);
      if (del && (req.method === "GET" || req.method === "POST")) {
        const user = await userForApiKey(opts.db, del[1]);
        if (!user) return send(res, 404, notFoundPage("Link not found", "This account may already be deleted."), undefined, PRIVATE);
        if (req.method === "GET") {
          const p = (await previewDeletion(opts.db, user.id))!;
          const blocked = p.blockers.length
            ? `You're organizing a run that has closed but isn't settled (${p.blockers.map((b) => b.store).join(", ")}). People are waiting on that order: report the total through Claude first, then delete your account.`
            : null;
          return send(res, 200, deleteConfirmPage(displayName(user), describeDeletion(p), blocked, path), undefined, PRIVATE);
        }
        const r = await deleteAccount(opts.db, { userId: user.id, now: now(), notify: opts.notify });
        if (r.status !== "deleted") return send(res, 409, deleteConfirmPage(displayName(user), [], r.message, path), undefined, PRIVATE);
        return send(res, 200, deletedPage(), undefined, PRIVATE);
      }
      const totals = path.match(/^\/t\/([A-Za-z0-9_-]{16,64})$/);
      if (totals && req.method === "GET") {
        const [row] = await opts.db.select({ id: runs.id }).from(runs).where(eq(runs.totalsToken, totals[1]!));
        const run = row ? await loadRun(opts.db, row.id) : null;
        if (!run) return send(res, 404, notFoundPage("No run here", "This totals link isn't valid. Ask Claude for your run's link."));
        return send(res, 200, totalsPage(run), undefined, PRIVATE);
      }
      const unsub = path.match(/^\/unsubscribe\/([A-Za-z0-9_-]{10,80})$/);
      if (unsub && req.method === "GET") {
        const done = await opts.db.update(users).set({ notifyNearby: false }).where(eq(users.unsubscribeToken, unsub[1]!)).returning({ id: users.id });
        return send(res, done.length ? 200 : 404, unsubscribedPage(done.length > 0));
      }
      const runSlug = path.match(/^\/r\/([a-z0-9-]{3,80})$/);
      if (runSlug && req.method === "GET") {
        const run = await loadRun(opts.db, runSlug[1]!);
        if (!run) return send(res, 404, notFoundPage("No run here", "Check the link, or start one from Claude."));
        return send(res, 200, runPage(run, baseUrl(req)));
      }
      return send(res, 404, notFoundPage("Not found", "That page doesn't exist."));
    } catch (e) {
      console.error("[pooled] request failed:", e);
      if (!res.headersSent) send(res, 500, errorPage());
    }
  };
}

/** Reminders + closing; safe to call as often as you like. */
export async function tick(db: Db, notify: Notifier, publicUrl: string | undefined, now = new Date()) {
  const reminded = await remindDueRuns(db, { now, notify, publicUrl });
  const closed = await closeDueRuns(db, { now, notify, publicUrl });
  if (reminded || closed.length) console.error(`[pooled] tick: ${reminded} reminded, ${closed.map((c) => `${c.slug}=${c.outcome}`).join(", ") || "none closed"}`);
}

if (isMain(import.meta.url)) {
  loadEnv();
  await runMigrations(process.env.DATABASE_URL);
  const { db } = createDb();
  const notify = createNotifier();
  const publicUrl = process.env.PUBLIC_URL ?? (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : undefined);
  const port = Number(process.env.PORT ?? 3000);
  const mapsKey = process.env.GOOGLE_MAPS_API_KEY;
  createServer(createApp({ db, notify, publicUrl, mapsKey })).listen(port, () => {
    console.error(`[pooled] listening on :${port}${publicUrl ? ` (${publicUrl})` : ""}; email ${notify.live ? "on" : "off (log only)"}; address lookup ${mapsKey ? "on" : "off"}`);
  });
  const run = () => tick(db, notify, publicUrl).catch((e) => console.error("[pooled] tick failed:", e));
  void run();
  setInterval(run, 60_000);
}
