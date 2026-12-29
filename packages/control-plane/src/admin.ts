import type { Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { html } from "hono/html";
import { APP_NAME, dataWriters, UNDO_DAYS, type App,type Apps, type Event, type User } from "./apps.ts";
import { seal, unseal } from "./tokens.ts";

const COOKIE = "__Host-admin";
const SESSION_SECONDS = 3600;
const PAGE_SECONDS = 900;

const STYLE = `
:root { color-scheme: light dark; --page: light-dark(#f9f9f9, #0b0b0b); --card: light-dark(#fff, #191919); --ink: light-dark(#191919, #efefef);
  --ink2: light-dark(#666, #9c9c9c); --line: light-dark(#e7e7e7, #303030); --link: light-dark(#1757ac, #6aabf1); --warn: light-dark(#8a4b00, #f2a600); }
* { box-sizing: border-box; }
body { font: 15px/1.5 system-ui, sans-serif; margin: 0; background: var(--page); color: var(--ink); }
main { max-width: 72rem; margin: 0 auto; padding: 2rem 1rem; }
a { color: var(--link); }
header, form.filters { display: flex; flex-wrap: wrap; gap: .75rem; align-items: center; }
header { justify-content: space-between; margin-bottom: 1.5rem; }
h1 { font-size: 1.5rem; margin: 0; }
p { margin: 0; } .quiet { color: var(--ink2); }
input, select, button { font: inherit; color: inherit; background: var(--card); border: 1px solid var(--line); border-radius: .375rem; padding: .45rem .75rem; }
input { flex: 1 1 14rem; } button { cursor: pointer; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: .5rem; margin: 1rem 0; overflow-x: auto; }
table { border-collapse: collapse; width: 100%; }
th, td { text-align: left; padding: .65rem 1rem; border-top: 1px solid var(--line); white-space: nowrap; }
thead th { border: 0; color: var(--ink2); font-weight: 500; font-size: .875rem; }
.wide { color: var(--warn); font-weight: 600; }
.empty { padding: 2rem 1rem; text-align: center; }
h2 { font-size: 1.1rem; margin: 2rem 0 .5rem; }
.action { display: flex; flex-wrap: wrap; gap: .75rem 1.5rem; align-items: center; justify-content: space-between; padding: 1rem; border-top: 1px solid var(--line); }
.action:first-child { border: 0; } .action p { flex: 1 1 20rem; } .action form { display: flex; flex-wrap: wrap; gap: .5rem; }
.danger { color: light-dark(#b3261e, #ff8a80); border-color: currentColor; }
`;

/** Version names start with the time they were created: yyyymmddhhmmss. */
const publishedAt = (version: string) => version.replace(/^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d).*/, "$1-$2-$3 $4:$5");

const audience = (app: App) =>
  app.audience === "company" ? html`<span class="wide">Everyone in the company</span>`
  : app.audience === "people" ? `Owner and ${app.people.length} invited`
  : "Only the owner";

const sharedData = (app: App) =>
  dataWriters(app) === "everyone" ? html`<span class="wide">Everyone who can open it can change shared data</span>`
  : "Only the owner can change shared data";

const day = (iso: string) => iso.slice(0, 10);
const status = (app: App) =>
  app.deleteAfter ? html`<span class="wide">Erased after ${day(app.deleteAfter)}</span>`
  : app.offline ? html`<span class="wide">Offline (by ${app.offline.by === "admin" ? "an admin" : "the owner"})</span>`
  : app.live ? `Online, version from ${publishedAt(app.live)}`
  : html`<span class="quiet">Not published</span>`;

const erasure = ({ at, erased, erasedAt }: NonNullable<App["deleted"]>) => (erased ? `Erased on ${day(erasedAt ?? at)}` : "Being erased");

const EVENTS: Record<string, (e: Event) => string> = {
  create: () => "Created", publish: () => "Published a version", rollback: () => "Went back to an earlier version",
  set_access: (e) => `Changed who can open it: ${{ company: "everyone in the company", people: "invited people", private: "only the owner" }[String(e.audience)]}`,
  set_data_access: (e) => `Changed who can change its shared data: ${e.writers === "everyone" ? "everyone who can open it" : "only the owner"}`,
  take_offline: () => "Took it offline", bring_online: () => "Brought it back online", delete: () => "Deleted it, with time to undo",
  erase_version: () => "Erased one version", erase: () => "Started erasing it for good",export: () => "Downloaded a copy", tidy: (e) => `Erased ${(e.versions as string[]).length} old or unfinished versions`, change_owner: (e) => `Changed the owner from ${e.from} to ${e.to}${e.writersReset ? ". Only the new owner can now change its shared data" : ""}`,
};

const layout = (title: string, body: unknown) => html`<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title} · Aeppchen admin</title>
<style>${STYLE}</style>
<main>${body}</main></html>`;

const row = (app: App, viewUrl: (app: string) => string) => html`<tr>
<td><a href="/admin/app?name=${app.name}">${app.name}</a></td>
<td>${app.owner.email}</td>
<td>${audience(app)}</td>
<td>${status(app)}</td>
<td>${app.live && !app.offline ? html`<a href="${viewUrl(app.name)}" target="_blank" rel="noopener noreferrer">Open</a>` : ""}</td>
</tr>`;

const FILTERS = { "": "Any access", company: "Everyone in the company", people: "Invited people", private: "Only the owner" };

/**
 * Pages for the people who run this installation. They are about apps rather than their content: being an admin does not let
 * anyone open an app they are not invited to.
 */
export function adminPages(http: Hono, deps: {
  apps: Apps; adminIds: string[]; secret: () => string; viewUrl: (app: string) => string;
  signIn: (c: Context) => Promise<Response>; message: (c: Context, title: string, text: string, status: 200 | 403) => Response | Promise<Response>;
}) {
  const { apps, secret, viewUrl } = deps;
  const isAdmin = (user: User) => deps.adminIds.includes(user.sub);

  /** Checked on every request, so removing someone from the settings takes effect at once. */
  const signedIn = (c: Context) => {
    const user = unseal<User>(secret(), "admin", getCookie(c, COOKIE));
    return user && isAdmin(user) ? user : null;
  };

  http.get("/admin", async (c) => {
    const user = signedIn(c);
    if (!user) return deps.signIn(c);

    const query = (c.req.query("q") ?? "").trim().toLowerCase().slice(0, 100);
    const access = c.req.query("access") ?? "";
    const all = (await apps.all()).filter((a) => !a.deleted);
    const shown = all
      .filter((a) => (!query || a.name.includes(query) || a.owner.email.includes(query)) && (!access || a.audience === access))
      .sort((a, b) => (b.live ?? "").localeCompare(a.live ?? "") || a.name.localeCompare(b.name));
    const live = all.filter((a) => a.live && !a.offline).length;
    const owners = new Set(all.map((a) => a.owner.sub)).size;

    return c.html(layout("Apps", html`
<header>
  <div><h1>Apps</h1><p class="quiet">${live} online, ${all.length - live} not online, ${owners} ${owners === 1 ? "owner" : "owners"}</p></div>
  <form method="post" action="/admin/logout"><span class="quiet">${user.email}</span> <button>Sign out</button></form>
</header>
<form class="filters" method="get" action="/admin">
  <input type="search" name="q" value="${query}" placeholder="Search by app or owner" aria-label="Search by app or owner">
  <select name="access" aria-label="Who can open it">
    ${Object.entries(FILTERS).map(([value, label]) => html`<option value="${value}" ${value === access ? "selected" : ""}>${label}</option>`)}
  </select>
  <button>Show</button>
</form>
<div class="card">
${shown.length
  ? html`<table><thead><tr><th>App</th><th>Owner</th><th>Who can open it</th><th>Status (UTC)</th><th></th></tr></thead>
<tbody>${shown.map((a) => row(a, viewUrl))}</tbody></table>`
  : html`<p class="empty quiet">${all.length ? "No apps match." : "Nobody has created an app yet."}</p>`}
</div>
<p class="quiet">${shown.length < all.length ? `Showing ${shown.length} of ${all.length}. ` : ""}You can only open apps that you own or that are shared with you.</p>`));
  });

  http.get("/admin/app", async (c) => {
    const user = signedIn(c);
    if (!user) return deps.signIn(c);
    const name = c.req.query("name") ?? "";
    const found = APP_NAME.test(name) ? await apps.adminDetails(name) : null;
    if (!found) return c.html(layout("Not found", html`<h1>There is no app with that name</h1><p><a href="/admin">All apps</a></p>`), 404);
    const { app, events } = found;
    // Ties each button to this admin and to the state shown, so other sites cannot press it and old pages cannot undo newer changes.
    const ticket = seal(secret(), "admin-action", { sub: user.sub, app: name, rev: app.rev }, PAGE_SECONDS);
    const action = (what: string, text: unknown, button: string, extra: unknown = "", danger = false) => html`<div class="action"><p>${text}</p>
<form method="post" action="/admin/app"><input type="hidden" name="ticket" value="${ticket}"><input type="hidden" name="action" value="${what}">${extra}
<button ${danger ? html`class="danger"` : ""}>${button}</button></form></div>`;

    return c.html(layout(name, html`
<p><a href="/admin">All apps</a></p>
<header><div><h1>${name}</h1><p class="quiet">${app.deleted ? erasure(app.deleted) : html`${app.owner.email} · ${audience(app)} · ${sharedData(app)} · ${status(app)}`}</p></div></header>
${app.deleted ? "" : html`<div class="card">
${app.offline
  ? action("online", app.deleteAfter ? "Cancel the deletion and bring the app back online." : "Bring the app back online for the people it is shared with.", "Bring back online")
  : ""}
${app.offline?.by === "admin" ? "" : action("offline", "Nobody can open the app, and only an admin can bring it back. Its files are kept.", "Take offline")}
${action("owner", "Give the app to someone else. The current owner loses access unless it is shared with them. Only the new owner can then change its shared data, until they decide otherwise.", "Change owner",
    html`<input type="email" name="email" required placeholder="New owner's sign-in name" aria-label="New owner's sign-in name">`)}
${app.deleteAfter ? "" : action("delete", `Take the app offline and erase it after ${UNDO_DAYS} days. Until then it can be brought back.`, "Delete", "", true)}
${action("delete-now", html`Erase the app, all its versions and its shared data <b>now</b>. This cannot be undone.`, "Delete now",
    html`<input name="typed" required autocomplete="off" placeholder="Type the app's name" aria-label="Type the app's name">`, true)}
</div>`}
<h2>History</h2>
<div class="card"><table><thead><tr><th>When (UTC)</th><th>Who</th><th>What</th></tr></thead>
<tbody>${events.map((e) => html`<tr><td>${e.at.slice(0, 16).replace("T", " ")}</td><td>${e.by.email}</td><td>${EVENTS[e.action]?.(e) ?? e.action}</td></tr>`)}</tbody></table></div>`));
  });

  http.post("/admin/app", async (c) => {
    const user = signedIn(c);
    if (!user) return deps.signIn(c);
    const form = await c.req.parseBody();
    const ticket = unseal<{ sub: string; app: string; rev: number }>(secret(), "admin-action", form.ticket);
    if (ticket?.sub !== user.sub) return deps.message(c, "Nothing changed", "That page was open for too long. Go back and load it again.", 403);
    const { app, rev } = ticket;
    if (form.action === "offline") await apps.adminTakeOffline(user, app, rev);
    else if (form.action === "online") await apps.adminBringOnline(user, app, rev);
    else if (form.action === "delete") await apps.adminDelete(user, app, rev);
    else if (form.action === "owner") await apps.adminChangeOwner(user, app, rev, String(form.email ?? ""));
    else if (form.action === "delete-now") {
      if (String(form.typed ?? "").trim() !== app) return deps.message(c, "Nothing changed", "The name you typed does not match the app.", 403);
      await apps.adminDeleteNow(user, app, rev);
    } else return deps.message(c, "Nothing changed", "Unknown action.", 403);
    return c.redirect(`/admin/app?name=${app}`, 303);
  });

  http.post("/admin/logout", (c) => {
    deleteCookie(c, COOKIE, { path: "/", secure: true });
    return deps.message(c, "Signed out", "You are signed out of the Aeppchen admin page.", 200);
  });

  /** Called by the login callback once the company account is known. */
  return function finishLogin(c: Context, user: User) {
    const allowed = isAdmin(user);
    console.log(JSON.stringify({ action: "admin_login", by: user.email, sub: user.sub, allowed }));
    if (!allowed) return deps.message(c, "No access", `${user.email} is not an Aeppchen admin.`, 403);
    setCookie(c, COOKIE, seal(secret(), "admin", user, SESSION_SECONDS), {
      path: "/", secure: true, httpOnly: true, sameSite: "Lax", maxAge: SESSION_SECONDS,
    });
    return c.redirect("/admin", 302);
  };
}
