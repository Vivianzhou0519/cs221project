/**
 * HTML for the public site: full-screen pool video, the script "Pooled" logo and a frosted
 * glass panel. All text is Garamond: Cormorant Garamond for display (the closest free,
 * web-licensed match to ITC Garamond Bold Condensed, whose desktop license doesn't cover web
 * embedding) and EB Garamond for body text and forms.
 */
import { combinedOrder, computeSettlement, displayName, formatWhen, serviceOf, type RunView } from "@pooled/core";
import { RUN_INSTRUCTIONS } from "./run-tools";

/** Money on pages always shows cents ("$4.00"), so columns line up. */
const money = (cents: number) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function esc(s: unknown): string {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

const CSS = `
:root{--ink:#0b0b0b;--muted:#1f3a47;--glass:rgba(255,255,255,.16);--glass-line:rgba(255,255,255,.5);--field:rgba(255,255,255,.66);--field-line:rgba(255,255,255,.85);--serif:"Cormorant Garamond","EB Garamond",Garamond,Georgia,serif}
*{box-sizing:border-box}html,body{min-height:100%}
body{margin:0;color:var(--ink);font:18px/1.5 "EB Garamond",Garamond,Georgia,serif;background:#8fd8f2 url(/static/poster.jpg) 70% 50%/cover fixed}
.bg{position:fixed;inset:0;z-index:-1;overflow:hidden}
.bg video{width:100%;height:100%;object-fit:cover;object-position:70% 50%;display:block}
.bg::after{content:"";position:absolute;inset:0;background:linear-gradient(90deg,rgba(255,255,255,.18),rgba(255,255,255,0) 55%)}
@media (prefers-reduced-motion:reduce){.bg video{display:none}}
.wrap{min-height:100vh;display:grid;grid-template-columns:minmax(0,1.15fr) minmax(340px,560px);gap:clamp(24px,4vw,64px);align-items:center;padding:clamp(24px,8vh,110px) clamp(16px,4.5vw,65px)}
.hero{align-self:start;padding-top:clamp(8px,6vh,72px)}
.logo{display:block;width:min(100%,520px);height:auto}
.tagline{font-family:var(--serif);font-weight:700;font-size:clamp(24px,2.5vw,38px);line-height:1.05;letter-spacing:-.015em;margin:18px 0 0 clamp(0px,6vw,90px);max-width:14em}
.panel{background:var(--glass);border:1px solid var(--glass-line);border-radius:30px;-webkit-backdrop-filter:blur(20px) saturate(1.25);backdrop-filter:blur(20px) saturate(1.25);padding:clamp(24px,3.4vw,48px);box-shadow:0 24px 70px rgba(0,70,100,.18)}
.panel h1,.panel h2,.how h2{font-family:var(--serif);font-weight:700;line-height:1;letter-spacing:-.01em;margin:0}
.panel h1{font-size:clamp(40px,3.8vw,56px)}.panel h2{font-size:30px;margin-top:30px}
.lead{margin:8px 0 0;color:var(--muted)}
label{display:block;font-weight:600;font-size:17px;margin:16px 0 6px}label span{font-weight:400;color:var(--muted)}
input{width:100%;padding:12px 14px;border:1px solid var(--field-line);border-radius:12px;background:var(--field);color:var(--ink);font:inherit}
input::placeholder{color:#5b6b72}input:focus{outline:2px solid var(--ink);outline-offset:1px}
.btn{display:inline-block;width:100%;margin-top:22px;padding:14px 22px;border:0;border-radius:999px;background:var(--ink);color:#fff;font:inherit;font-weight:600;cursor:pointer;text-align:center;text-decoration:none}
.btn:hover{background:#2a2a2a}.btn:focus-visible{outline:3px solid #fff;outline-offset:2px}
ol.steps{list-style:none;counter-reset:s;padding:0;margin:12px 0 0}
ol.steps li{counter-increment:s;position:relative;padding:0 0 12px 40px}
ol.steps li::before{content:counter(s);position:absolute;left:0;top:-6px;font-family:var(--serif);font-weight:700;font-size:32px;line-height:1}
.how{padding:0 clamp(16px,4.5vw,65px) clamp(56px,10vh,110px)}
.how-inner{background:var(--glass);border:1px solid var(--glass-line);border-radius:30px;-webkit-backdrop-filter:blur(20px) saturate(1.25);backdrop-filter:blur(20px) saturate(1.25);padding:clamp(28px,4vw,56px);box-shadow:0 24px 70px rgba(0,70,100,.18)}
.how h2{font-size:clamp(40px,4.2vw,60px)}
.how .lead{font-size:19px}
.how ol{list-style:none;counter-reset:h;padding:0;margin:clamp(24px,4vh,36px) 0 0;display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:clamp(14px,1.6vw,22px)}
.how li{counter-increment:h;background:rgba(255,255,255,.42);border:1px solid rgba(255,255,255,.75);border-radius:22px;padding:22px 22px 24px;font-size:18px;line-height:1.45}
.how li::before{content:counter(h);display:block;font-family:var(--serif);font-weight:700;font-size:clamp(48px,4.6vw,68px);line-height:.85;margin-bottom:14px}
.how li b{display:block;font-family:var(--serif);font-weight:700;font-size:26px;line-height:1.1;margin-bottom:6px}
.how + .how{padding-top:0}
.instr-head{display:flex;gap:16px;align-items:flex-end;justify-content:space-between;flex-wrap:wrap}
.instr-head .btn{width:auto;margin:0;padding:10px 22px}
.instr{margin:22px 0 0;padding:22px 24px;white-space:pre-wrap;word-wrap:break-word;font:17px/1.55 "EB Garamond",Garamond,Georgia,serif;background:rgba(255,255,255,.42);border:1px solid rgba(255,255,255,.75);border-radius:22px;max-height:520px;overflow:auto}
.linkbox{margin-top:18px;display:flex;gap:8px;align-items:stretch}
.link{flex:1;min-width:0;word-break:break-all;padding:12px 14px;border-radius:12px;background:var(--field);border:1px solid var(--field-line);font-size:16px;line-height:1.4}
.copy{flex:none;width:auto;margin:0;padding:0 18px;border-radius:12px}
.warn{background:rgba(255,236,224,.85);border:1px solid #f0b48f;color:#7a2e0e;border-radius:12px;padding:10px 14px;margin:16px 0 0}
.stat{font-family:var(--serif);font-size:clamp(44px,5vw,64px);line-height:1;margin-top:18px}
.foot{margin:26px 0 0;font-size:13px;color:var(--muted)}
gmp-place-autocomplete{display:block;width:100%;color-scheme:light;background:var(--field);border:1px solid var(--field-line);border-radius:12px;font-family:"EB Garamond",Garamond,serif}
.picked{margin:6px 2px 0;font-size:15px;color:var(--muted)}
.page{max-width:1080px;margin:0 auto;padding:clamp(20px,5vh,56px) clamp(16px,4vw,40px) clamp(48px,8vh,96px)}
.page .logo{width:min(46%,260px)}
.glass{background:var(--glass);border:1px solid var(--glass-line);border-radius:30px;-webkit-backdrop-filter:blur(20px) saturate(1.25);backdrop-filter:blur(20px) saturate(1.25);padding:clamp(22px,3.6vw,48px);box-shadow:0 24px 70px rgba(0,70,100,.18);margin-top:18px}
.glass h1,.glass h2{font-family:var(--serif);font-weight:700;line-height:1;letter-spacing:-.01em;margin:0}
.glass h1{font-size:clamp(40px,4.4vw,60px)}.glass h2{font-size:30px;margin-top:34px}
.metrics{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin-top:22px}
.metric{background:rgba(255,255,255,.5);border:1px solid rgba(255,255,255,.75);border-radius:18px;padding:12px 16px}
.metric .l{font-size:15px;color:var(--muted)}.metric .v{font-family:var(--serif);font-weight:700;font-size:clamp(26px,2.6vw,36px);line-height:1.1}
.tbl{width:100%;border-collapse:collapse;margin-top:10px;font-size:17px}
.tbl th{text-align:left;font-weight:400;font-size:15px;color:var(--muted);padding:0 8px 8px}
.tbl td{padding:12px 8px;border-top:1px solid rgba(11,11,11,.12);vertical-align:top}
.tbl .r{text-align:right;white-space:nowrap}.tbl .who{font-weight:600}.tbl .its{font-size:15px;color:var(--muted)}
.pill{display:inline-block;font-size:14px;padding:2px 10px;border-radius:999px;white-space:nowrap}
.pill.paid{background:#e6f2dc;color:#27500a}.pill.owe{background:#faeeda;color:#633806}.pill.org{background:#e6f1fb;color:#0c447c}
.note{font-size:15px;color:var(--muted);margin:16px 0 0}
@media (max-width:760px){.metrics{grid-template-columns:repeat(2,minmax(0,1fr))}.tbl .hide-sm{display:none}}
label.check{display:flex;gap:10px;align-items:flex-start;font-weight:400;font-size:17px;margin:18px 0 0;cursor:pointer}
label.check input{width:18px;height:18px;margin:4px 0 0;flex:none;accent-color:var(--ink)}
a{color:inherit}code{font-family:inherit;font-weight:600;background:var(--field);padding:1px 6px;border-radius:6px}
@media (max-width:1100px){.how ol{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (max-width:900px){.wrap{grid-template-columns:1fr;align-items:start;min-height:auto}.hero{padding-top:0}.logo{width:min(66%,380px)}.tagline{margin-left:0}}
@media (max-width:560px){.how ol{grid-template-columns:1fr}}
`;

function pageShell(title: string, body: string) {
  return layout(title, "", "", "").replace(/<main>[\s\S]*<\/main>/, () => `<main class="page">${body}</main>`);
}

function layout(title: string, hero: string, panel: string, after = "") {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><meta name="description" content="Shared grocery runs for your building, through Claude.">
<link rel="icon" href="/static/logo.svg" type="image/svg+xml">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Cormorant+Garamond:wght@600;700&family=EB+Garamond:ital,wght@0,400;0,600;1,400&display=swap" rel="stylesheet">
<style>${CSS}</style></head><body>
<div class="bg" aria-hidden="true"><video autoplay muted loop playsinline preload="auto" poster="/static/poster.jpg?v=3"><source src="/static/pool.mp4?v=3" type="video/mp4"></video></div>
<main><div class="wrap"><section class="hero">${hero}</section><section class="panel">${panel}</section></div>${after}</main>
</body></html>`;
}

const LOGO = `<a href="/" aria-label="Pooled home"><img class="logo" src="/static/logo.svg" alt="Pooled" width="608" height="245"></a>`;

function hero(tagline = "Split the grocery run with your whole building.") {
  return `${LOGO}<p class="tagline">${esc(tagline)}</p>`;
}

const HOW_IT_WORKS = `<section class="how" aria-labelledby="how"><div class="how-inner"><h2 id="how">How it works</h2>
<p class="lead">One shared delivery order for your building, from Instacart, Shipt or Uber Eats, coordinated by Claude.</p><ol>
<li><b>Ask Claude</b>Say what groceries you need. Claude finds an open run for your building, or starts one.</li>
<li><b>Say yes</b>Claude shows exactly what you're agreeing to, and only adds your items after you approve.</li>
<li><b>One order</b>At the cutoff, the organizer places a single order, and Claude fills the cart where it can. They check out and pay.</li>
<li><b>Settle up</b>Pooled emails everyone what they owe: their items plus an equal share of the fees.</li></ol></div></section>`;

/** The exact instructions Pooled's connector gives Claude, shown so people can see (or reuse) them. */
const CLAUDE_INSTRUCTIONS = `<section class="how" aria-labelledby="claude-instr"><div class="how-inner">
<div class="instr-head"><div><h2 id="claude-instr">Claude instructions</h2>
<p class="lead">This is what Pooled tells Claude when you connect it. You can also paste it into a Claude project's instructions.</p></div>
<button class="btn" type="button" onclick="navigator.clipboard.writeText(document.getElementById('instr').textContent).then(()=>{this.textContent='Copied'})">Copy</button></div>
<pre class="instr" id="instr">${esc(RUN_INSTRUCTIONS)}</pre></div></section>`;

export function signupPage(error?: string, mapsKey?: string) {
  return layout(
    "Pooled · shared grocery runs",
    hero(),
    `<h1>Get started</h1>
<p class="lead">Sign up, then add your Pooled link to Claude.</p>
${error ? `<p class="warn" role="alert">${esc(error)}</p>` : ""}
<form method="post" action="/signup">
<label for="email">Email <span>for run updates and what you owe</span></label><input id="email" name="email" type="email" required autocomplete="email">
<label for="name">First name</label><input id="name" name="name" required maxlength="60" autocomplete="given-name">
<label for="building">${mapsKey ? "Address" : "Building or dorm"} <span>where orders get delivered</span></label><input id="building" name="building" required maxlength="100" placeholder="e.g. Wilbur Hall">
<div id="place-box"></div><p class="picked" id="picked" hidden></p>
<input type="hidden" name="address" id="address"><input type="hidden" name="lat" id="lat"><input type="hidden" name="lng" id="lng"><input type="hidden" name="place_id" id="place_id">
<label for="venmo">Venmo <span>optional, so people can pay you back</span></label><input id="venmo" name="venmo" maxlength="31" placeholder="@your-handle">
<label class="check"><input type="checkbox" name="notify_nearby" value="1" checked> Email me when a neighbor starts a run nearby. You can turn this off anytime.</label>
<button class="btn" type="submit">Get my link</button></form>${mapsKey ? placesScript(mapsKey) : ""}`,
    HOW_IT_WORKS + CLAUDE_INSTRUCTIONS,
  );
}

/**
 * Google Places address autocomplete. The plain "building" box stays as the no-JS / no-key
 * fallback; when Places loads, it's swapped for the autocomplete, and picking a result fills
 * the hidden address/lat/lng/place_id fields that the server stores for proximity matching.
 */
function placesScript(key: string) {
  return `<script>
window.initPlaces = async function () {
  try {
    const { PlaceAutocompleteElement } = await google.maps.importLibrary("places");
    const typed = document.getElementById("building"), box = document.getElementById("place-box");
    const ac = new PlaceAutocompleteElement({ includedRegionCodes: ["us"] });
    ac.id = "place-ac";
    box.appendChild(ac);
    typed.type = "hidden"; typed.required = false; typed.value = "";
    const set = (id, v) => { document.getElementById(id).value = v ?? ""; };
    async function use(place) {
      await place.fetchFields({ fields: ["displayName", "formattedAddress", "location", "id"] });
      const addr = place.formattedAddress || "";
      set("building", (place.displayName || addr.split(",")[0] || "").slice(0, 100));
      set("address", addr); set("lat", place.location.lat()); set("lng", place.location.lng()); set("place_id", place.id);
      const p = document.getElementById("picked"); p.textContent = "Delivering to " + addr; p.hidden = false;
    }
    ac.addEventListener("gmp-select", (e) => use(e.placePrediction.toPlace()));
    ac.addEventListener("gmp-placeselect", (e) => use(e.place));
    typed.form.addEventListener("submit", (e) => {
      if (!document.getElementById("lat").value) {
        e.preventDefault();
        const p = document.getElementById("picked"); p.textContent = "Pick your address from the list."; p.hidden = false;
      }
    });
  } catch (err) { console.warn("Address lookup unavailable; using the plain building box.", err); }
};
</script><script async src="https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(key)}&loading=async&libraries=places&callback=initPlaces"></script>`;
}

export function linkPage(link: string, name: string) {
  return layout(
    "Your Pooled link",
    hero(`You're set, ${name}.`),
    `<h1>Your connector link</h1>
<p class="lead">It works like a password, so keep it to yourself.</p>
<div class="linkbox"><span class="link" id="link">${esc(link)}</span><button class="btn copy" type="button" onclick="navigator.clipboard.writeText(document.getElementById('link').textContent).then(()=>{this.textContent='Copied'})">Copy</button></div>
<h2>Add it to Claude</h2><ol class="steps">
<li>In Claude, open <b>Customize → Connectors</b>, click <b>+</b>, then <b>Add custom connector</b>.</li>
<li>Name it <b>Pooled</b>, paste the link as the URL, and add it.</li>
<li>If you'll organize runs, also connect the service you'll order from, like <b>Instacart</b>, <b>Shipt</b> or <b>Uber Eats</b>, from the connector directory.</li>
<li>Try: <i>"I need oat milk, eggs and a 12-pack of La Croix. Is there a Pooled run in my building?"</i></li></ol>
<p class="foot">Lost the link? Sign up again with the same email to get a new one.</p>`,
  );
}

export function checkEmailPage(email: string) {
  return layout(
    "Check your email",
    hero("Check your inbox."),
    `<h1>We emailed you</h1><p class="lead">You already have an account, so a fresh connector link went to ${esc(email)}.</p>
<a class="btn" href="/">Back</a>`,
  );
}

export function unsubscribedPage(ok: boolean) {
  return layout(
    ok ? "Unsubscribed" : "Link not found",
    hero(ok ? "You're unsubscribed." : "Nothing here."),
    ok
      ? `<h1>No more neighbor emails</h1><p class="lead">You won't get emails when someone nearby starts a run. Emails about runs you join still come through. To turn them back on, ask Claude to update your Pooled profile.</p><a class="btn" href="/">Go to Pooled</a>`
      : `<h1>Link not found</h1><p class="lead">This unsubscribe link isn't valid. Ask Claude to update your Pooled profile instead.</p><a class="btn" href="/">Go to Pooled</a>`,
  );
}

export function notFoundPage(title: string, text: string) {
  return layout(title, hero("Nothing here."), `<h1>${esc(title)}</h1><p class="lead">${esc(text)}</p><a class="btn" href="/">Go to Pooled</a>`);
}

export function errorPage() {
  return notFoundPage("Something went wrong", "Please try again in a moment.");
}

export function runPage(run: RunView, publicUrl: string) {
  const status =
    run.status === "open" ? `Open until ${formatWhen(run.cutoffAt)}` : run.status === "closed" ? "Closed: the order is being placed" : run.status === "settled" ? "Ordered" : "Canceled";
  return layout(
    `${run.store} run · ${run.building}`,
    hero(`A ${run.store} run for ${run.building}, organized by ${displayName(run.organizer)}.`),
    `<h1>${esc(run.store)} run</h1><p class="lead">Delivering to ${esc(run.building)}</p>
<div class="stat">${run.members.length} of ${run.minMembers}+ people</div><p>${esc(status)}</p>${run.note ? `<p class="lead">${esc(run.note)}</p>` : ""}
${
  run.status === "open"
    ? `<h2>Want in?</h2><ol class="steps"><li>Get your Claude connector link at <a href="${esc(publicUrl)}/">${esc(publicUrl.replace(/^https?:\/\//, ""))}</a>.</li>
<li>Tell Claude: <i>"Join Pooled run <code>${esc(run.slug)}</code> with …"</i> and list what you need.</li></ol>`
    : ""
}`,
  );
}

/** A run's private totals page: who's in, what they ordered, and (once settled) who owes what. */
export function totalsPage(run: RunView) {
  const org = displayName(run.organizer);
  const settled = run.status === "settled" && run.feesCents != null;
  const prices = (run.linePricesJson as { line_id: string; unit_price_cents: number }[] | null) ?? [];
  const priceOf = new Map(prices.map((p) => [p.line_id, p.unit_price_cents]));
  const lines = combinedOrder(run);
  const items = (m: RunView["members"][number]) =>
    m.items.length ? m.items.map((i) => `${i.qty} × ${esc(i.name)}`).join(", ") : "No items";
  const when =
    run.status === "open"
      ? `closes ${formatWhen(run.cutoffAt)}`
      : run.status === "closed"
        ? `closed ${formatWhen(run.closedAt ?? run.cutoffAt)}, ${org} is placing the order`
        : run.status === "settled"
          ? `ordered ${formatWhen(run.settledAt ?? run.cutoffAt)}`
          : "canceled";
  const head = `<a href="/" aria-label="Pooled home"><img class="logo" src="/static/logo.svg" alt="Pooled" width="608" height="245"></a>
<section class="glass"><h1>${esc(run.store)} run</h1>
<p class="lead">${esc(serviceOf(run).label === "Other" ? "" : serviceOf(run).label + " · ")}${esc(run.building)} · ${esc(when)} · organized by ${esc(org)}${run.organizer.venmo ? ` · Venmo ${esc(run.organizer.venmo)}` : ""}</p>`;

  let body: string;
  if (settled) {
    const { settlements, itemsTotalCents } = computeSettlement(run, prices, run.feesCents!);
    const share = settlements[0]?.fees_share_cents ?? 0;
    const evenSplit = settlements.every((s) => s.fees_share_cents === share);
    body = `<div class="metrics">
<div class="metric"><div class="l">Order total</div><div class="v">${money(itemsTotalCents + run.feesCents!)}</div></div>
<div class="metric"><div class="l">Groceries</div><div class="v">${money(itemsTotalCents)}</div></div>
<div class="metric"><div class="l">Fees, tax, tip</div><div class="v">${money(run.feesCents!)}</div></div>
<div class="metric"><div class="l">Fee share each</div><div class="v">${evenSplit ? money(share) : `~${money(share)}`}</div></div></div>
<h2>Who owes what</h2>
<table class="tbl"><thead><tr><th>Person and items</th><th class="r hide-sm">Items</th><th class="r hide-sm">Fees</th><th class="r">Total</th><th class="r">Status</th></tr></thead><tbody>
${settlements
  .map((s) => {
    const m = run.members.find((x) => x.userId === s.userId)!;
    const pill = s.is_organizer ? `<span class="pill org">Paid ${esc(serviceOf(run).label === "Other" ? "the store" : serviceOf(run).label)}</span>` : m.paidAt ? `<span class="pill paid">Paid ${esc(org)}</span>` : `<span class="pill owe">Owes ${esc(org)}</span>`;
    return `<tr><td><div class="who">${esc(s.member)}</div><div class="its">${items(m)}</div></td><td class="r hide-sm">${money(s.items_cents)}</td><td class="r hide-sm">${money(s.fees_share_cents)}</td><td class="r"><b>${money(s.total_cents)}</b></td><td class="r">${pill}</td></tr>`;
  })
  .join("\n")}
</tbody></table>`;
  } else {
    body = `<div class="metrics">
<div class="metric"><div class="l">People</div><div class="v">${run.members.length}</div></div>
<div class="metric"><div class="l">Items</div><div class="v">${lines.reduce((n, l) => n + l.total_qty, 0)}</div></div>
<div class="metric"><div class="l">Status</div><div class="v">${run.status === "open" ? "Open" : run.status === "closed" ? "Ordering" : "Canceled"}</div></div>
<div class="metric"><div class="l">Totals</div><div class="v">After checkout</div></div></div>
<h2>Who's in</h2>
<table class="tbl"><thead><tr><th>Person</th><th>Items</th></tr></thead><tbody>
${run.members.map((m) => `<tr><td class="who">${esc(displayName(m.user))}${m.userId === run.organizerUserId ? " (organizer)" : ""}</td><td>${items(m)}</td></tr>`).join("\n")}
</tbody></table>
<p class="note">${run.status === "canceled" ? "This run was canceled, so nobody owes anything." : `Prices, fees and what everyone owes appear here after ${esc(org)} checks out.`}</p>`;
  }

  const order = lines.length
    ? `<h2>The order</h2><table class="tbl"><thead><tr><th>Item</th><th class="r">Qty</th>${settled ? `<th class="r">Each</th><th class="r">Line</th>` : ""}</tr></thead><tbody>
${lines
  .map((l) => {
    const p = priceOf.get(l.line_id);
    return `<tr><td>${esc(l.name)}${l.notes.length ? `<div class="its">${esc(l.notes.join("; "))}</div>` : ""}</td><td class="r">${l.total_qty}</td>${settled ? `<td class="r">${p != null ? money(p) : "n/a"}</td><td class="r">${p != null ? money(p * l.total_qty) : "n/a"}</td>` : ""}</tr>`;
  })
  .join("\n")}
</tbody></table>`
    : "";
  const foot = settled
    ? `<p class="note">Prices are what the store charged at checkout. Delivery fee, service fee, tax and tip are split equally between the ${run.members.filter((m) => m.items.length || m.userId === run.organizerUserId).length} people in the run.</p>`
    : "";
  return pageShell(`${run.store} run · ${run.building}`, `${head}${body}${order}${foot}</section>`);
}
