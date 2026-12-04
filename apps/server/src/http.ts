/**
 * Hosted Pooled: one Node HTTP server with
 *   GET  /            sign-up page (email + building → personal connector link)
 *   POST /signup      creates the user and an API key, shows the link
 *   ALL  /mcp/:key    the MCP endpoint Claude connects to (Streamable HTTP, stateless)
 *   ALL  /mcp         same, with "Authorization: Bearer <key>"
 *   GET  /r/:slug     public status page for a run (no names or items)
 *   GET  /health
 * plus a once-a-minute job that sends reminders and closes runs at their cutoff.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { eq } from "drizzle-orm";
import { createDb, isMain, loadEnv, runMigrations, users, type Db } from "@pooled/db";
import { closeDueRuns, createApiKey, displayName, formatWhen, loadRun, remindDueRuns, userForApiKey, type Notifier } from "@pooled/core";
import { createNotifier } from "./email";
import { createRunServer } from "./run-tools";

export interface AppOptions {
  db: Db;
  notify: Notifier & { live?: boolean };
  publicUrl?: string;
  now?: () => Date;
}

const MAX_BODY = 1_000_000;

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

export function esc(s: unknown): string {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function send(res: ServerResponse, status: number, body: string, type = "text/html; charset=utf-8") {
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  res.end(body);
}

function page(title: string, body: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>
:root{--bg:#fbfaf7;--fg:#1d1c1a;--muted:#6b6862;--card:#fff;--line:#e4e1da;--accent:#2f6f4f}
@media (prefers-color-scheme:dark){:root{--bg:#161614;--fg:#eceae4;--muted:#a19d94;--card:#1f1f1c;--line:#34332f;--accent:#7cc29b}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
main{max-width:620px;margin:0 auto;padding:40px 16px 64px}h1{font-size:28px;margin:0 0 4px}h2{font-size:18px;margin:28px 0 8px}
.sub{color:var(--muted);margin:0 0 24px}.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:20px;margin:16px 0}
label{display:block;font-weight:600;margin:14px 0 4px}label span{font-weight:400;color:var(--muted)}
input{width:100%;padding:10px 12px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--fg);font:inherit}
button{margin-top:18px;padding:11px 18px;border:0;border-radius:8px;background:var(--accent);color:#fff;font:inherit;font-weight:600;cursor:pointer}
code,.link{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:14px}.link{display:block;word-break:break-all;padding:12px;border:1px dashed var(--line);border-radius:8px;background:var(--bg)}
ol{padding-left:20px}li{margin:6px 0}.muted{color:var(--muted)}.warn{color:#b4532a}.stat{font-size:22px;font-weight:700}
</style></head><body><main>${body}</main></body></html>`;
}

function signupPage(error?: string) {
  return page(
    "Pooled",
    `<h1>Pooled</h1><p class="sub">Shared grocery runs for your building, through Claude. Neighbors put their items into one Instacart order and split the delivery fee, service fee and tip.</p>
<div class="card"><h2 style="margin-top:0">Get your Claude connector link</h2>
${error ? `<p class="warn">${esc(error)}</p>` : ""}
<form method="post" action="/signup">
<label for="email">Email <span>(for run updates and what you owe)</span></label><input id="email" name="email" type="email" required autocomplete="email">
<label for="name">First name</label><input id="name" name="name" required maxlength="60" autocomplete="given-name">
<label for="building">Building or dorm <span>(where orders get delivered)</span></label><input id="building" name="building" required maxlength="100" placeholder="e.g. Wilbur Hall">
<label for="venmo">Venmo <span>(optional, so people can pay you back if you organize)</span></label><input id="venmo" name="venmo" maxlength="31" placeholder="@your-handle">
<button type="submit">Get my link</button></form></div>
<h2>How it works</h2><ol><li>Tell Claude what groceries you need. Pooled finds an open run for your building, or Claude can start one.</li>
<li>Claude shows you exactly what you're agreeing to and only adds your items after you say yes.</li>
<li>When the run closes, the organizer's Claude fills one Instacart cart with everyone's items. They check out and pay.</li>
<li>Pooled emails everyone what they owe: their items plus an equal share of the fees.</li></ol>
<p class="muted">Class project (CS 221, Stanford). Pooled never takes payment; Instacart checkout happens in the organizer's own account.</p>`,
  );
}

function linkPage(link: string, name: string) {
  return page(
    "Your Pooled link",
    `<h1>You're set, ${esc(name)}</h1><p class="sub">This is your personal connector link. It works like a password: don't share it.</p>
<div class="card"><span class="link" id="link">${esc(link)}</span></div>
<h2>Add it to Claude (2 minutes)</h2><ol>
<li>In Claude (claude.ai or the desktop app), open <b>Settings → Connectors</b> and click <b>Add custom connector</b>.</li>
<li>Name it <b>Pooled</b>, paste the link above as the URL, and save.</li>
<li>If you'll organize runs, also connect <b>Instacart</b> from the connector directory, so Claude can fill your cart.</li>
<li>Try: <i>"I need oat milk, eggs and a 12-pack of La Croix. Is there a Pooled run in my building?"</i></li></ol>
<p class="muted">Lost the link? Sign up again with the same email to get a new one.</p>`,
  );
}

function runPage(run: NonNullable<Awaited<ReturnType<typeof loadRun>>>, publicUrl: string) {
  const status =
    run.status === "open" ? `Open until ${formatWhen(run.cutoffAt)}` : run.status === "closed" ? "Closed: the order is being placed" : run.status === "settled" ? "Ordered" : "Canceled";
  return page(
    `${run.store} run · ${run.building}`,
    `<h1>${esc(run.store)} run</h1><p class="sub">Delivering to ${esc(run.building)} · organized by ${esc(displayName(run.organizer))}</p>
<div class="card"><div class="stat">${run.members.length} of ${run.minMembers}+ people</div><p>${esc(status)}</p>${run.note ? `<p class="muted">${esc(run.note)}</p>` : ""}</div>
${
  run.status === "open"
    ? `<h2>Want in?</h2><ol><li>Get your Claude connector link at <a href="${esc(publicUrl)}/">${esc(publicUrl)}</a>.</li>
<li>Tell Claude: <i>"Join Pooled run <code>${esc(run.slug)}</code> with …"</i> and list what you need.</li></ol>`
    : ""
}`,
  );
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
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) return send(res, 400, signupPage("Please enter a valid email."));
    if (!name || !building) return send(res, 400, signupPage("Please fill in your name and building."));
    if (venmo && !/^@?[A-Za-z0-9_-]{2,30}$/.test(venmo)) return send(res, 400, signupPage("That Venmo handle doesn't look right."));
    if (venmo && !venmo.startsWith("@")) venmo = `@${venmo}`;

    const [existing] = await opts.db.select().from(users).where(eq(users.email, email));
    // With live email, an existing account is only touched via its inbox: no profile change here.
    const user = existing
      ? opts.notify.live
        ? existing
        : (await opts.db.update(users).set({ name, building, ...(venmo ? { venmo } : {}) }).where(eq(users.id, existing.id)).returning())[0]!
      : (await opts.db.insert(users).values({ email, name, building, venmo: venmo || null }).returning())[0]!;
    const key = await createApiKey(opts.db, user.id, "web signup");
    const link = `${baseUrl(req)}/mcp/${key}`;
    try {
      await opts.notify.send({
        to: email,
        subject: "Your Pooled connector link",
        text: `Hi ${name},\n\nHere's your personal Pooled link. Add it in Claude under Settings → Connectors → Add custom connector:\n\n${link}\n\nKeep it private: it works like a password.`,
      });
    } catch (e) {
      console.error("[pooled] signup email failed:", e);
    }
    // An existing account only gets its new link by email when email delivery is live, so
    // typing someone else's address on this page doesn't hand over their account.
    if (existing && opts.notify.live)
      return send(res, 200, page("Check your email", `<h1>Check your email</h1><p class="sub">You already have an account, so we emailed a fresh connector link to ${esc(email)}.</p>`));
    return send(res, 200, linkPage(link, name));
  }

  return async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://x");
    const path = url.pathname.replace(/\/+$/, "") || "/";
    try {
      if (path === "/health") return send(res, 200, "ok", "text/plain");
      if (path === "/" && req.method === "GET") return send(res, 200, signupPage());
      if (path === "/signup" && req.method === "POST") return await handleSignup(req, res);
      const mcpKey = path.match(/^\/mcp\/([A-Za-z0-9_-]{10,100})$/);
      if (mcpKey) return await handleMcp(req, res, mcpKey[1]);
      if (path === "/mcp") return await handleMcp(req, res, (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "") || undefined);
      const runSlug = path.match(/^\/r\/([a-z0-9-]{3,80})$/);
      if (runSlug && req.method === "GET") {
        const run = await loadRun(opts.db, runSlug[1]!);
        if (!run) return send(res, 404, page("Not found", "<h1>No run here</h1><p class='sub'>Check the link, or start one from Claude.</p>"));
        return send(res, 200, runPage(run, baseUrl(req)));
      }
      return send(res, 404, page("Not found", "<h1>Not found</h1>"));
    } catch (e) {
      console.error("[pooled] request failed:", e);
      if (!res.headersSent) send(res, 500, page("Error", "<h1>Something went wrong</h1>"));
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
  createServer(createApp({ db, notify, publicUrl })).listen(port, () => {
    console.error(`[pooled] listening on :${port}${publicUrl ? ` (${publicUrl})` : ""}; email ${notify.live ? "on" : "off (log only)"}`);
  });
  const run = () => tick(db, notify, publicUrl).catch((e) => console.error("[pooled] tick failed:", e));
  void run();
  setInterval(run, 60_000);
}
