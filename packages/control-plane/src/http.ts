import { randomUUID } from "node:crypto";
import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { cors } from "hono/cors";
import { html } from "hono/html";
import { adminPages } from "./admin.ts";
import { APP_NAME, dataWriters, Refused, type App, type Apps, type User } from "./apps.ts";
import type { GrantRef, Grants, RefreshRef } from "./grants.ts";
import { alert } from "./alerts.ts";
import { SetupProblem, SignInRefused, type Oidc, type Pending } from "./oidc.ts";
import { seal, sha256, unseal, viewerToken } from "./tokens.ts";
import { mcpHandler, type Guide, type ToolPage } from "./tools.ts";

const HOUR = 3600;
const DAY = 24 * HOUR;
const CODE_SECONDS = 60;
const CONSENT_SECONDS = 300;

type OAuthRequest = Partial<Record<"client_id" | "redirect_uri" | "response_type" | "code_challenge" | "code_challenge_method" | "state" | "resource", string>>;
type Next = { type: "admin" } | { type: "view" | ToolPage; app: string } | { type: "connect"; request: OAuthRequest };
/** The pages whose button does something. Each has its own type of token, so one cannot be used for the other. */
type ConfirmPage = Exclude<ToolPage, "export">;
type Confirmation = { user: User; app: string; rev: number };
type Consent = { id: string; request: OAuthRequest; ref: GrantRef };
type Code = { ref: GrantRef; uri: string; challenge: string; client: string };

/** Only Claude may register: its hosted apps, or a local client such as Claude Code. */
export function allowedRedirect(uri: unknown): boolean {
  if (uri === "https://claude.ai/api/mcp/auth_callback" || uri === "https://claude.com/api/mcp/auth_callback") return true;
  try {
    const u = new URL(String(uri));
    return u.protocol === "http:" && ["localhost", "127.0.0.1"].includes(u.hostname);
  } catch {
    return false;
  }
}

const page = (title: string, body: unknown) => html`<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title>
<style>body{font:16px system-ui;max-width:26rem;margin:15vh auto;padding:0 1rem}button{padding:.6rem 1.2rem;font:inherit}</style>
<h1>${title}</h1>${body}</html>`;

export function createHttp(deps: {
  apps: Apps; grants: Grants; adminIds: string[]; oidc: Oidc; signingSecret: () => Promise<string>; viewerSecret: () => Promise<string>; viewUrl: (app: string) => string; guide: Guide;
}) {
  const { apps, grants, oidc, viewerSecret, viewUrl, guide } = deps;
  const http = new Hono();
  const mcp = mcpHandler(apps, viewUrl, guide);
  // A Lambda Function URL only receives requests for its own host name, so Host can be trusted.
  const baseOf = (c: Context) => {
    const host = c.req.header("host") ?? "";
    return `${/^(localhost|127\.0\.0\.1)(:|$)/.test(host) ? "http" : "https"}://${host}`;
  };

  let secret = "";
  http.use(async (c, next) => {
    secret = await deps.signingSecret();
    await next();
    c.header("Cache-Control", "no-store");
    c.header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
    c.header("Referrer-Policy", "no-referrer");
    c.header("X-Content-Type-Options", "nosniff");
  });
  http.use("/.well-known/*", cors());
  http.onError((err, c) => {
    if (err instanceof Refused) return c.html(page("Not possible", html`<p>${err.message}</p>`), 403);
    console.error(err);
    return c.html(page("Something went wrong", html`<p>The details are in the server log.</p>`), 500);
  });

  // ---- OAuth server for Claude ----

  const resource = (c: Context) => c.json({ resource: `${baseOf(c)}/mcp`, authorization_servers: [baseOf(c)], scopes_supported: ["deploy"] });
  http.get("/.well-known/oauth-protected-resource", resource);
  http.get("/.well-known/oauth-protected-resource/mcp", resource);
  http.get("/.well-known/oauth-authorization-server", (c) => {
    const base = baseOf(c);
    return c.json({
      issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`,
      response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"], scopes_supported: ["deploy"],
    });
  });

  http.post("/register", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { redirect_uris?: unknown; client_name?: unknown } | null;
    const uris = body?.redirect_uris;
    if (!Array.isArray(uris) || !uris.length || uris.length > 5 || !uris.every(allowedRedirect)) {
      return c.json({ error: "invalid_redirect_uri" }, 400);
    }
    return c.json({
      client_id: seal(secret, "client", { id: randomUUID(), uris }, 365 * DAY), // the ID carries its own data, so nothing is stored
      client_name: String(body?.client_name ?? "MCP client").slice(0, 100),
      redirect_uris: uris, grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none",
    }, 201);
  });

  http.get("/authorize", (c) => {
    const { client_id, redirect_uri, response_type, code_challenge, code_challenge_method, state, resource } = c.req.query();
    const request = { client_id, redirect_uri, response_type, code_challenge, code_challenge_method, state, resource };
    const client = unseal<{ uris: string[] }>(secret, "client", client_id);
    const problem =
      !client || !redirect_uri || !client.uris.includes(redirect_uri) ? "Unknown client or redirect address."
      : response_type !== "code" || code_challenge_method !== "S256" || !code_challenge ? "PKCE with S256 is required."
      : resource && resource !== `${baseOf(c)}/mcp` ? "Unknown resource."
      : null;
    if (problem) return c.html(page("Cannot connect", html`<p>${problem}</p>`), 400);
    return signIn(c, { type: "connect", request }, { prompt: "select_account", offline: true });
  });

  const askToConnect = (c: Context, request: OAuthRequest, user: User, ref: GrantRef) => {
    const consent: Consent = { id: randomUUID(), request, ref };
    const grant = seal(secret, "consent", consent, CONSENT_SECONDS);
    return c.html(page("Connect Aeppchen", html`
<p>Signed in as <b>${user.email}</b>.</p>
<p>Allow <b>${new URL(request.redirect_uri!).host}</b> to act as you in Aeppchen?</p>
<p>For the apps you own, it can:</p>
<ul><li>read all files, including earlier versions</li><li>publish, change and roll back apps</li><li>choose who can open them (you confirm it yourself when that is the whole company)</li><li>choose who can change their shared data (you confirm it yourself when that is everyone who can open them)</li><li>take them offline and delete them</li></ul>
<p>It can also create new apps.</p>
<form method="post" action="/authorize"><input type="hidden" name="grant" value="${grant}"><button>Allow</button></form>
<p>If you did not start this from Claude, close this page.</p>`));
  };

  http.post("/authorize", async (c) => {
    const grant = unseal<Consent>(secret, "consent", (await c.req.parseBody()).grant);
    if (!grant || !(await grants.useOnce(grant.id, CONSENT_SECONDS))) return c.html(page("Cannot connect", html`<p>This page has expired or was already used. Start again from Claude.</p>`), 400);
    const { request, ref } = grant;
    const code: Code = {
      ref, uri: request.redirect_uri!, challenge: request.code_challenge!, client: sha256(request.client_id!),
    };
    const to = new URL(request.redirect_uri!);
    to.searchParams.set("code", seal(secret, "code", code, CODE_SECONDS));
    if (request.state) to.searchParams.set("state", request.state);
    return c.redirect(to.href, 302);
  });

  http.post("/token", async (c) => {
    const p = await c.req.parseBody();
    const client = sha256(String(p.client_id ?? ""));
    let grant: { ref: GrantRef; n?: number; expires: number };
    if (p.grant_type === "authorization_code") {
      const code = unseal<Code>(secret, "code", p.code);
      const valid = code && code.client === client && code.uri === p.redirect_uri
        && code.challenge === sha256(String(p.code_verifier ?? ""), "base64url");
      const active = valid && (await grants.activate(code.ref, client));
      if (!active) return c.json({ error: "invalid_grant" }, 400);
      grant = { ref: code.ref, ...active };
    } else if (p.grant_type === "refresh_token") {
      const old = unseal<RefreshRef>(secret, "refresh", p.refresh_token);
      let next;
      try {
        next = old && (await grants.rotate(old, client));
      } catch (err) {
        alert("login", (err as Error).message); // for example, the login provider is unreachable or the client secret has expired
        return c.json({ error: "temporarily_unavailable" }, 503);
      }
      if (!old || !next) return c.json({ error: "invalid_grant" }, 400);
      grant = { ref: { sub: old.sub, id: old.id }, ...next };
    } else {
      return c.json({ error: "unsupported_grant_type" }, 400);
    }
    // Neither token outlives the sign-in it came from.
    const left = grant.expires - Math.floor(Date.now() / 1000);
    const seconds = Math.min(HOUR, left);
    return c.json({
      access_token: seal(secret, "access", { ref: grant.ref, aud: `${baseOf(c)}/mcp` }, seconds),
      refresh_token: seal(secret, "refresh", { ...grant.ref, n: grant.n ?? 0 }, left),
      token_type: "Bearer", expires_in: seconds, scope: "deploy",
    });
  });

  http.all("/mcp", async (c) => {
    const base = baseOf(c);
    const token = unseal<{ ref: GrantRef; aud: string }>(secret, "access", c.req.header("authorization")?.replace(/^Bearer /i, ""));
    const grant = token?.aud === `${base}/mcp` ? await grants.check(token.ref) : null;
    if (!grant) {
      c.header("WWW-Authenticate", `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp", scope="deploy"`);
      return c.json({ error: "invalid_token" }, 401);
    }
    if (c.req.method !== "POST") return c.body(null, 405, { Allow: "POST" }); // stateless: no streams or sessions
    return mcp(c.req.raw, grant.user, base);
  });

  // ---- Company login, for opening apps and for connecting Claude ----

  const callbackUrl = (c: Context) => `${baseOf(c)}/auth/callback`;
  const cookieName = (state: string) => `__Host-login-${state}`;

  /** The cookie ties the login to the browser that started it, so nobody can finish it with another person's account. */
  async function signIn(c: Context, next: Next, options?: { prompt?: string; offline?: boolean }) {
    const { url, pending } = await oidc.begin(callbackUrl(c), options);
    setCookie(c, cookieName(pending.state), seal(secret, "login", { pending, next }, 600), {
      path: "/", secure: true, httpOnly: true, sameSite: "Lax", maxAge: 600,
    });
    return c.redirect(url, 302);
  }

  const finishAdminLogin = adminPages(http, {
    apps, viewUrl, secret: () => secret, adminIds: deps.adminIds,
    signIn: (c) => signIn(c, { type: "admin" }, { prompt: "select_account" }),
    message: (c, title, text, status) => c.html(page(title, html`<p>${text}</p><p><a href="/admin">Go to the admin page</a></p>`), status),
  });

  // ---- What an assistant can prepare but not do: opening an app or its data to more people, and downloading a copy ----

  for (const type of ["share", "share-data", "export"] as const) http.get(`/${type}`, (c) => {
    const app = c.req.query("app") ?? "";
    if (!APP_NAME.test(app)) return c.html(page("Unknown app", ""), 400);
    return signIn(c, { type, app });
  });

  /** The end of a confirmation page. The button works only for this user, app and state of the app. */
  const confirmButton = (type: ConfirmPage, user: User, app: App, label: string) => {
    const confirmation: Confirmation = { user, app: app.name, rev: app.rev };
    return html`<p><a href="${viewUrl(app.name)}" target="_blank" rel="noopener noreferrer">Look at the app first</a></p>
<form method="post" action="/${type}"><input type="hidden" name="confirm" value="${seal(secret, type, confirmation, CONSENT_SECONDS)}"><button>${label}</button></form>
<p>If you did not ask for this, close this page. Nothing has changed.</p>`;
  };

  /** What the button of a confirmation page does. */
  const onConfirm = (type: ConfirmPage, expired: string, apply: (c: Context, confirmed: Confirmation) => Promise<Response>) =>
    http.post(`/${type}`, async (c) => {
      const confirmed = unseal<Confirmation>(secret, type, (await c.req.parseBody()).confirm);
      if (!confirmed) return c.html(page(expired, html`<p>This page has expired. Open the link again.</p>`), 400);
      return apply(c, confirmed);
    });

  async function askToShare(c: Context, user: User, name: string) {
    const { app } = await apps.details(user, name); // refuses everyone but the owner
    if (app.audience === "company") return c.html(page("Already shared", html`<p>Everyone in the company can open <b>${name}</b>.</p>`));
    return c.html(page("Share with the whole company?", html`
<p>Signed in as <b>${user.email}</b>.</p>
<p>All employees will be able to open <b>${name}</b> and read <b>all</b> of its data, including data the page does not show. Later versions are shared too.</p>
<p>${dataWriters(app) === "everyone"
  ? html`They will also be able to <b>change and delete</b> its shared data. Their changes and deletions cannot be undone.`
  : "They will not be able to change its shared data. Only you can."}</p>
${confirmButton("share", user, app, "Share with everyone")}`));
  }

  onConfirm("share", "Not shared", async (c, { user, app, rev }) => {
    await apps.setAccess(user, app, "company", [], rev);
    return c.html(page("Shared", html`<p>Everyone in the company can now open <a href="${viewUrl(app)}">${app}</a>.</p>`));
  });

  const openers = (app: App) =>
    app.audience === "company" ? "everyone in the company"
    : app.audience === "people" ? `you and the people you invited (${app.people.length})`
    : "only you";
  const whoCanOpen = (app: App) => `${app.live && !app.offline ? "Right now" : "Once it is online"}, ${openers(app)} can open it.`;

  async function askToShareData(c: Context, user: User, name: string) {
    const { app } = await apps.details(user, name); // refuses everyone but the owner
    if (dataWriters(app) === "everyone") {
      return c.html(page("Already allowed", html`<p>Everyone who can open <b>${name}</b> can change its shared data.</p>`));
    }
    return c.html(page("Let everyone change the data?", html`
<p>Signed in as <b>${user.email}</b>.</p>
<p>Everyone who can open <b>${name}</b>, <b>including people invited later</b>, will be able to add, change and delete <b>all</b> records in its shared data.</p>
<p>Their changes and deletions cannot be undone. You can let only yourself change it again at any time: ask Claude.</p>
<p>${whoCanOpen(app)}</p>
${confirmButton("share-data", user, app, "Let everyone change the data")}`));
  }

  onConfirm("share-data", "Not changed", async (c, { user, app, rev }) => {
    await apps.setDataAccess(user, app, "everyone", rev);
    return c.html(page("Changed", html`<p>Everyone who can open <a href="${viewUrl(app)}">${app}</a> can now change and delete its shared data.</p>`));
  });

  http.get("/login", (c) => {
    const app = c.req.query("app") ?? "";
    if (!APP_NAME.test(app)) return c.html(page("Unknown app", ""), 400);
    return signIn(c, { type: "view", app });
  });

  http.get("/auth/callback", async (c) => {
    const { state = "", code, error } = c.req.query();
    const name = cookieName(/^[\w-]{43}$/.test(state) ? state : "invalid");
    const login = unseal<{ pending: Pending; next: Next }>(secret, "login", getCookie(c, name));
    if (login?.pending.state !== state) {
      return c.html(page("Sign-in expired", html`<p>Go back to the app and try again.</p>`), 400);
    }
    deleteCookie(c, name, { path: "/", secure: true });
    if (error || !code) return c.html(page("Sign-in was not completed", html`<p>${error ?? "No code was returned"}</p>`), 400);

    let user: User;
    let refreshToken: string | undefined;
    try {
      ({ user, refreshToken } = await oidc.finish(code, callbackUrl(c), login!.pending));
    } catch (err) {
      const { message } = err as Error;
      if (err instanceof SignInRefused) console.error(JSON.stringify({ action: "login_failed", message }));
      else alert("login", message);
      return c.html(page("Sign-in failed", html`<p>${err instanceof SetupProblem ? err.message : "The details are in the server log."}</p>`), 502);
    }

    await apps.remember(user);
    const { next } = login!;
    if (next.type === "share") return askToShare(c, user, next.app);
    if (next.type === "share-data") return askToShareData(c, user, next.app);
    if (next.type === "export") {
      const link = await apps.export(user, next.app); // refuses everyone but the owner
      return c.html(page("Your copy is ready", html`
<p><a href="${link}">Download ${next.app}.zip</a></p>
<p>The link works for 5 minutes. The file holds the app, the data files published with it and the libraries it uses. The README inside says how to run it.</p>
<p><b>Shared data is not included:</b> what people saved while using the app is not in the file.</p>
<p><b>The copy has no login.</b> Take care where you put it.</p>`));
    }
    if (next.type === "admin") return finishAdminLogin(c, user);
    if (next.type === "connect") {
      if (user.guest) return c.html(page("No access", html`<p><b>${user.email}</b> is a guest. Guests can open apps they are invited to, but cannot create apps.</p>`), 403);
      if (!refreshToken) throw new Error("The login provider sent no refresh token. It must allow the offline_access scope.");
      return askToConnect(c, next.request, user, await grants.begin(user, refreshToken));
    }
    const app = await apps.open(user, next.app);
    console.log(JSON.stringify({ action: "open", app: next.app, by: user.email, allowed: Boolean(app) }));
    if (!app) {
      return c.html(page("No access", html`<p><b>${user.email}</b> cannot open <b>${next.app}</b>, or it does not exist. Ask its owner to invite you.</p>`), 403);
    }
    return c.redirect(`${viewUrl(app.name)}/_aeppchen/session?t=${viewerToken(await viewerSecret(), "x2", app.name, app.epoch, user, 60)}`, 302);
  });

  return http;
}
