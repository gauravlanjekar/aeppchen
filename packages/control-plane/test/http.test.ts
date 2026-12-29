import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { after, before, mock, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { DeleteCommand, GetCommand, PutCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Client as ModernClient, StreamableHTTPClientTransport as ModernTransport } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { GRANT_SECONDS } from "../src/grants.ts";
import { allowedRedirect } from "../src/http.ts";
import { warnings } from "../src/tools.ts";
import { readSession, seal, sha256, unseal, viewerToken } from "../src/tokens.ts";
import { DATA_TABLE, guide, SECRET, start, VIEWER_SECRET } from "./setup.ts";

const CALLBACK = "http://localhost:3118/callback";
const page = "<!doctype html><h1>Première démo ✓</h1>";
const index = (content = page) => [{ path: "index.html", content }];
const someone = { sub: "oid-a", email: "a@example.com" };
/** The edge's answer to a link that does not work: the same address without the token. */
const toWaiting = { status: 302, location: "/_aeppchen/session", cookie: undefined, referrerPolicy: "no-referrer" };
const waiting = { status: 200, location: undefined, cookie: undefined, referrerPolicy: "no-referrer" };
const unsealIgnoringTime = (token: string) => JSON.parse(Buffer.from(token.split(".")[0]!, "base64url").toString()).data;
let env: Awaited<ReturnType<typeof start>>;
let olivia: Awaited<ReturnType<typeof connectAs>>;
let ben: typeof olivia;

const get = (url: string, cookie = "") => fetch(url, { headers: { cookie }, redirect: "manual" });
const post = (path: string, fields: Record<string, string>) =>
  fetch(env.base + path, { method: "POST", body: new URLSearchParams(fields), redirect: "manual" });
const cookieOf = (res: Response) => res.headers.get("set-cookie")!.split(";")[0]!;
const locationOf = (res: Response) => res.headers.get("location")!;

/** Goes through company login as one of the fake users and returns the callback's response. */
const companyLogin = async (startUrl: string, as: string) => {
  const started = await get(startUrl);
  const back = await get(`${locationOf(started)}&as=${as}`);
  return get(locationOf(back), cookieOf(started));
};
const openAs = (app: string, as: string) => companyLogin(`${env.base}/login?app=${app}`, as);
const sessionFor = async (app: string, as: string) => {
  const url = new URL(locationOf(await openAs(app, as)));
  return (await env.view(app, url.pathname, "", { t: url.searchParams.get("t")! })).cookie!;
};

const confirmField = (body: string) => body.match(/name="confirm" value="([^"]+)"/)?.[1];
/** The link that set_access gives: sign in, look, confirm. */
const shareWithCompany = async (app: string, as: string) => {
  const confirm = confirmField(await (await companyLogin(`${env.base}/share?app=${app}`, as)).text())!;
  const res = await post("/share", { confirm });
  assert.equal(res.status, 200);
  return confirm;
};

/** The official SDK client does discovery, registration, PKCE and the token exchange. */
async function connectAs(as: string) {
  const saved: any = {};
  const authProvider = {
    redirectUrl: CALLBACK,
    clientMetadata: { client_name: "test", redirect_uris: [CALLBACK], token_endpoint_auth_method: "none" },
    clientInformation: () => saved.client, saveClientInformation: (v: unknown) => { saved.client = v; },
    tokens: () => saved.tokens, saveTokens: (v: unknown) => { saved.tokens = v; },
    codeVerifier: () => saved.verifier, saveCodeVerifier: (v: string) => { saved.verifier = v; },
    redirectToAuthorization: (url: URL) => { saved.url = url; },
  };
  const transport = () => new StreamableHTTPClientTransport(new URL(`${env.base}/mcp`), { authProvider });
  const first = transport();
  await assert.rejects(new Client({ name: "t", version: "1" }).connect(first), /Unauthorized/);
  const consent = await (await companyLogin(saved.url.href, as)).text();
  const allowed = await post("/authorize", { grant: consent.match(/name="grant" value="([^"]+)"/)![1]! });
  saved.code = new URL(locationOf(allowed)).searchParams.get("code");
  await first.finishAuth(saved.code);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(transport());
  const call = async (name: string, args: object = {}): Promise<any> => {
    const r: any = await client.callTool({ name, arguments: args as Record<string, unknown> });
    return r.isError ? { error: r.content[0].text } : { ...JSON.parse(r.content[0].text), text: r.content[1]?.text };
  };
  return { client, saved, call };
}

before(async () => {
  env = await start();
  olivia = await connectAs("olivia");
  ben = await connectAs("ben");
});
after(async () => {
  await olivia?.client.close();
  await ben?.client.close();
  env.stop();
});

test("deploy, invite, open, change and roll back", async () => {
  const one = await olivia.call("deploy", { app: "demo", files: index() });
  assert.equal(one.url, "https://demo.apps.test");
  assert.equal((await openAs("demo", "asha")).status, 403, "private at first");
  await olivia.call("set_access", { app: "demo", audience: "people", people: ["asha@example.com"] });
  assert.equal((await openAs("demo", "ben")).status, 403);

  const session = await sessionFor("demo", "asha");
  assert.equal((await env.view("demo", "/", session)).body, page);
  assert.match((await olivia.call("deploy", { app: "demo", files: index("two") })).error, /live version is/);
  await olivia.call("deploy", { app: "demo", files: index("two"), based_on: one.live_version });
  assert.equal((await env.view("demo", "/", session)).body, "two");
  await olivia.call("rollback", { app: "demo", version: one.live_version });
  assert.equal((await env.view("demo", "/", session)).body, page);
  assert.equal((await olivia.call("get_source", { app: "demo", path: "index.html" })).text, page);
  assert.equal((await olivia.call("get_app", { app: "demo" })).versions.length, 2);
  assert.equal((await olivia.call("list_apps")).signed_in_as, "olivia@example.com");
  assert.ok((await ben.call("get_app", { app: "demo" })).error);
});

test("removing someone ends their open session at once", async () => {
  await olivia.call("deploy", { app: "removal", files: index() });
  await shareWithCompany("removal", "olivia");
  const session = await sessionFor("removal", "ben");
  assert.equal((await env.view("removal", "/", session)).status, 200);
  await olivia.call("set_access", { app: "removal", audience: "private" });
  assert.equal((await env.view("removal", "/", session)).status, 302);
  assert.equal((await openAs("removal", "ben")).status, 403);
});

test("a large app can be sent in several calls", async () => {
  const { version } = await olivia.call("add_files", { app: "large", files: [{ path: "data/a.json", content: "[1]" }] });
  await olivia.call("add_files", { app: "large", version, files: index() });
  assert.equal((await openAs("large", "olivia")).status, 403, "nothing is live yet");
  assert.equal((await olivia.call("publish", { app: "large", version })).live_version, version);
  assert.equal((await env.view("large", "/data/a.json", await sessionFor("large", "olivia"))).body, "[1]");
});

test("the edge refuses forged, expired and foreign sessions", async () => {
  await olivia.call("deploy", { app: "other", files: index("x") });
  const mine = await sessionFor("demo", "olivia");
  const epoch = 1;
  const bad = {
    "another app's session": mine,
    "changed app name": mine.replace("s2.demo.", "s2.other."),
    expired: viewerToken(VIEWER_SECRET, "s2", "other", epoch, someone, -1),
    "exchange token": viewerToken(VIEWER_SECRET, "x2", "other", epoch, someone, 60),
    "old epoch": viewerToken(VIEWER_SECRET, "s2", "other", 0, someone, 60),
    "wrong secret": viewerToken("nope", "s2", "other", epoch, someone, 60),
    garbage: "a.b",
  };
  for (const [name, cookie] of Object.entries(bad)) assert.equal((await env.view("other", "/", cookie)).status, 302, name);
  const good = await sessionFor("other", "olivia");
  assert.equal((await env.view("other", "/", good)).status, 200);
  env.objects.set("lib/chart.js/1/x.js", Buffer.from("library"));
  assert.equal((await env.view("other", "/_aeppchen/lib/chart.js/1/x.js", good)).body, "library");
  assert.equal((await env.view("other", "/_aeppchen/lib/chart.js/1/x.js")).status, 302, "libraries need a session too");
  for (const uri of ["/../demo/", "/%2e%2e/demo/", "/a%2Fb", "//x", "/_aeppchen/x", "/_aeppchen/lib/../../apps/demo/"]) {
    assert.equal((await env.view("other", uri, good)).status, 404, uri);
  }
  // A session cannot be exchanged for a longer one, and a failed exchange must not redirect in a loop.
  const badLinks = {
    ...bad,
    "exchange token": good, // a session where the link's token belongs
    "expired link": viewerToken(VIEWER_SECRET, "x2", "other", epoch, someone, -1),
    "old epoch link": viewerToken(VIEWER_SECRET, "x2", "other", 0, someone, 60),
    "another app's link": viewerToken(VIEWER_SECRET, "x2", "demo", epoch, someone, 60),
    "wrongly signed link": viewerToken("nope", "x2", "other", epoch, someone, 60),
    empty: "",
  };
  for (const [name, t] of Object.entries(badLinks)) assert.deepEqual(await env.view("other", "/_aeppchen/session", "", { t }), toWaiting, name);
  assert.equal((await env.view("does-not-exist")).location, `${env.base}/login?app=does-not-exist`);
});

/** A token with any content, signed as viewerToken signs. */
const signed = (parts: (string | number)[], secret = VIEWER_SECRET) => `${parts.join(".")}.${createHmac("sha256", secret).update(parts.join(".")).digest("hex")}`;
const hex = (text: string) => Buffer.from(text).toString("hex");
const later = () => Math.floor(Date.now() / 1000) + 60;
const signedOut = {
  status: 401, location: undefined, cookie: undefined, cacheControl: "private, no-store",
  body: '{"error":"signed_out","message":"You are signed out. Reload the page to sign in again."}',
};
const DATA = "/_aeppchen/data/tasks";

test("T-001 #1: the login cookie names the person's permanent ID and email", async () => {
  await olivia.call("deploy", { app: "who", files: index() });
  assert.deepEqual(readSession(VIEWER_SECRET, await sessionFor("who", "olivia")), { app: "who", epoch: 1, sub: "oid-olivia", email: "olivia@example.com" });

  await shareWithCompany("who", "olivia"); // invitations accept only ASCII addresses
  const claims = env.idp.overrides as Record<string, string>;
  try {
    Object.assign(claims, { oid: "oid-zoé", preferred_username: "Zoé@example.com" });
    const session = readSession(VIEWER_SECRET, await sessionFor("who", "zoe"));
    assert.deepEqual([session?.sub, session?.email], ["oid-zoé", "zoé@example.com"]);
  } finally {
    for (const k of Object.keys(claims)) delete claims[k];
  }
});

test("T-001 #2: readSession refuses everything that is not a valid session", () => {
  const who = hex(JSON.stringify(someone));
  const good = viewerToken(VIEWER_SECRET, "s2", "demo", 1, someone, 60);
  const [kind, app, epoch, expires, , signature] = good.split(".") as string[];
  assert.ok(readSession(VIEWER_SECRET, good), "the control case");
  const bad: Record<string, string | undefined> = {
    "no cookie": undefined,
    "wrong secret": viewerToken("nope", "s2", "demo", 1, someone, 60),
    expired: viewerToken(VIEWER_SECRET, "s2", "demo", 1, someone, -1),
    "exchange token": viewerToken(VIEWER_SECRET, "x2", "demo", 1, someone, 60),
    "old s token": signed(["s", "demo", 1, later(), hex(someone.email)]),
    "old s token with new content": signed(["s", "demo", 1, later(), who]),
    "changed app": good.replace(".demo.", ".other."),
    "changed epoch": good.replace(".demo.1.", ".demo.2."),
    "changed person": [kind, app, epoch, expires, hex('{"sub":"x","email":"x"}'), signature].join("."),
    "missing part": signed(["s2", "demo", 1, later()]),
    "seventh part": `${good}.x`,
    "signed seventh part": signed(["s2", "demo", 1, later(), who, "x"]),
  };
  const contents = [
    "not JSON", "null", '"text"', "[]", "{}", '{"sub":"a"}', '{"email":"a"}', '{"sub":"","email":"a"}', '{"sub":"a","email":""}',
    '{"sub":1,"email":"a"}', '{"sub":"a","email":["a"]}',
  ];
  for (const content of contents) bad[content] = signed(["s2", "demo", 1, later(), hex(content)]);
  for (const [name, cookie] of Object.entries(bad)) assert.equal(readSession(VIEWER_SECRET, cookie), null, name);
  for (const secret of ["", undefined]) {
    assert.equal(readSession(secret, signed(["s2", "demo", 1, later(), who], "")), null, `secret ${secret}`);
    assert.equal(readSession(secret, good), null, `secret ${secret}`);
  }
});

test("T-001 #3: with a session, data requests leave the edge unchanged", async () => {
  await olivia.call("deploy", { app: "with-data", files: index() });
  const session = await sessionFor("with-data", "olivia");
  for (const method of ["GET", "PUT", "DELETE"]) {
    assert.deepEqual(await env.view("with-data", DATA, session, {}, {}, method), { status: 200, forwarded: { method, uri: DATA, cookie: session } }, method);
  }
  // The "anything changed?" check and a single record are data paths too.
  for (const uri of ["/_aeppchen/data/", `${DATA}/0b7e9c52-1f7a-4a3e-9d5a-2f2f6c1d8e11`]) {
    assert.deepEqual(await env.view("with-data", uri, session), { status: 200, forwarded: { method: "GET", uri, cookie: session } }, uri);
  }
});

test("T-001 #4: without a valid session a data request gets 401 signed_out, never a redirect", async () => {
  await olivia.call("deploy", { app: "locked-data", files: index() });
  const session = await sessionFor("locked-data", "olivia");
  const bad = {
    "no session": "",
    "old epoch": viewerToken(VIEWER_SECRET, "s2", "locked-data", 0, someone, 60),
    "another app's session": viewerToken(VIEWER_SECRET, "s2", "demo", 1, someone, 60),
    "old s cookie": signed(["s", "locked-data", 1, later(), hex(someone.email)]),
  };
  for (const [name, cookie] of Object.entries(bad)) assert.deepEqual(await env.view("locked-data", DATA, cookie), signedOut, name);
  assert.deepEqual(await env.view("no-such-app", DATA, session), signedOut, "no such app");
  const secret = env.kv.get("session_secret")!;
  env.kv.delete("session_secret");
  try {
    for (const method of ["GET", "PUT", "DELETE"]) assert.deepEqual(await env.view("locked-data", DATA, session, {}, {}, method), signedOut, `no secret, ${method}`);
  } finally {
    env.kv.set("session_secret", secret);
  }
});

test("T-001 #4: an empty stored secret accepts no session, though anyone can sign with it", async () => {
  await olivia.call("deploy", { app: "empty-secret", files: index() });
  const person = hex(JSON.stringify(someone));
  const cookie = signed(["s2", "empty-secret", 1, later(), person], "");
  const secret = env.kv.get("session_secret")!;
  env.kv.set("session_secret", "");
  try {
    assert.deepEqual(await env.view("empty-secret", DATA, cookie), signedOut);
    assert.equal((await env.view("empty-secret", "/", cookie)).location, `${env.base}/login?app=empty-secret`);
    assert.deepEqual(await env.view("empty-secret", "/_aeppchen/session", "", { t: signed(["x2", "empty-secret", 1, later(), person], "") }), toWaiting);
  } finally {
    env.kv.set("session_secret", secret);
  }
});

test("T-001 #5: cookies and login links of the old kind are not accepted", async () => {
  await olivia.call("deploy", { app: "upgraded", files: index() });
  const email = hex("olivia@example.com");
  const old = await env.view("upgraded", "/", signed(["s", "upgraded", 1, later(), email]));
  assert.deepEqual([old.status, old.location], [302, `${env.base}/login?app=upgraded`]);
  assert.deepEqual(await env.view("upgraded", "/_aeppchen/session", "", { t: signed(["x", "upgraded", 1, later(), email]) }), toWaiting);
});

test("a login link that fails leads once to the waiting page, at an address without the token", async () => {
  await olivia.call("deploy", { app: "dead-link", files: index() });
  const failThenFollow = async (app: string, why: string) => {
    const first = await env.view(app, "/_aeppchen/session", "", { t: "bad" });
    assert.deepEqual(first, toWaiting, why);
    assert.deepEqual(await env.view(app, first.location!), waiting, why);
  };
  await failThenFollow("dead-link", "bad token");
  await failThenFollow("no-such-app", "no such app");
  const secret = env.kv.get("session_secret")!;
  env.kv.delete("session_secret");
  try {
    await failThenFollow("dead-link", "no secret");
  } finally {
    env.kv.set("session_secret", secret);
  }
});

test("T-001 #6: only paths below /_aeppchen/data/ are data paths", async () => {
  await olivia.call("deploy", { app: "near-data", files: index() });
  const session = await sessionFor("near-data", "olivia");
  assert.equal((await env.view("near-data", DATA, session)).status, 200, "the control case");
  for (const uri of ["/_aeppchen/data", "/_aeppchen/database/x", "/_aeppchen/data/../x"]) {
    assert.equal((await env.view("near-data", uri, session)).status, 404, uri);
  }
});

test("company login cannot be forged or finished in another browser", async () => {
  const begin = () => get(`${env.base}/login?app=demo`);
  const [mine, theirs] = [await begin(), await begin()];
  const back = locationOf(await get(`${locationOf(mine)}&as=olivia`));
  assert.equal((await get(back)).status, 400, "no cookie");
  assert.equal((await get(back, cookieOf(theirs))).status, 400, "another login's cookie");
  assert.equal((await get(back, cookieOf(mine))).status, 302);
  assert.equal((await get(back, cookieOf(mine))).status, 502, "code reused");
  const overrides = env.idp.overrides as Record<string, string>;
  for (const [claim, value] of Object.entries({ iss: "https://login.example/other-tenant", aud: "another-app", nonce: "x" })) {
    overrides[claim] = value;
    assert.equal((await openAs("demo", "olivia")).status, 502, claim);
    delete overrides[claim];
  }
});

test("OAuth codes work once, and tokens cannot be swapped", async () => {
  const { client, tokens, verifier, code } = olivia.saved;
  const again = await post("/token", { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: CALLBACK, client_id: client.client_id });
  assert.equal(again.status, 400);
  const refresh = (client_id: string) => post("/token", { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id });
  assert.equal((await refresh(client.client_id)).status, 200);
  assert.equal((await refresh(ben.saved.client.client_id)).status, 400);
  const res = await fetch(`${env.base}/mcp`, { method: "POST", headers: { authorization: `Bearer ${tokens.refresh_token}` } });
  assert.equal(res.status, 401);
  assert.match(res.headers.get("www-authenticate")!, /resource_metadata="http/);
  assert.equal(unseal("s", "a", seal("s", "b", {}, 60)), null);
  assert.equal(unseal("s", "a", seal("s", "a", {}, -1)), null);
  for (const uri of ["https://evil.example/cb", "http://localhost.evil.example/", "https://claude.ai/api/mcp/auth_callback/../x", "junk", undefined]) {
    assert.equal(allowedRedirect(uri), false, String(uri));
  }
});

const refresh = (saved: any, refresh_token = saved.tokens.refresh_token) =>
  post("/token", { grant_type: "refresh_token", refresh_token, client_id: saved.client.client_id });
const mcpStatus = async (accessToken: string) => (await fetch(`${env.base}/mcp`, {
  method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
})).status;

test("revoking a person ends their Claude access at once, until they sign in again", async () => {
  const [laptop, phone] = [await connectAs("asha"), await connectAs("asha")];
  assert.equal(await mcpStatus(laptop.saved.tokens.access_token), 200);
  // The same record that docs/install.md tells an admin to write.
  await env.db.send(new PutCommand({
    TableName: "aeppchen", Item: { pk: "USER#oid-asha", sk: "REVOKED", revokedBefore: Math.floor(Date.now() / 1000) },
  }));
  for (const { saved } of [laptop, phone]) {
    assert.equal(await mcpStatus(saved.tokens.access_token), 401, "access token");
    assert.equal((await refresh(saved)).status, 400, "refresh token");
  }
  assert.equal(await mcpStatus(olivia.saved.tokens.access_token), 200, "other people are unaffected");

  await sleep(1100);
  const again = await connectAs("asha");
  assert.equal(await mcpStatus(again.saved.tokens.access_token), 200);
  assert.equal((await refresh(laptop.saved)).status, 400, "old sign-ins stay revoked");
  for (const c of [laptop, phone, again]) await c.client.close();
});

test("refreshing repeatedly cannot extend a sign-in", async () => {
  // Without the SDK client: its background requests would refresh with their own, older token.
  const { allow, redeem, client_id } = await consentFor("asha");
  const saved = { client: { client_id }, tokens: await (await redeem(await allow())).json() as any };
  const signedIn = Date.now();
  const day = 24 * 3600 * 1000;
  let tokens = saved.tokens;
  mock.timers.enable({ apis: ["Date"], now: signedIn });
  try {
    for (let d = 1; d < 7; d++) {
      mock.timers.setTime(signedIn + d * day);
      const res = await refresh(saved, tokens.refresh_token);
      assert.equal(res.status, 200, `day ${d}`);
      tokens = await res.json();
    }
    mock.timers.setTime(signedIn + (GRANT_SECONDS - 600) * 1000);
    tokens = await (await refresh(saved, tokens.refresh_token)).json();
    assert.ok(tokens.expires_in <= 601, "the last access token ends with the sign-in");
    assert.equal(await mcpStatus(tokens.access_token), 200);

    mock.timers.setTime(signedIn + (GRANT_SECONDS + 2) * 1000);
    assert.equal((await refresh(saved, tokens.refresh_token)).status, 400);
    assert.equal(await mcpStatus(tokens.access_token), 401);
    // Even a correctly signed token that lasts longer is refused, because the record decides.
    const ref = unsealIgnoringTime(tokens.refresh_token);
    assert.equal((await refresh(saved, seal(SECRET, "refresh", ref, 3600))).status, 400);
  } finally {
    mock.timers.reset();
  }
});

test("tokens issued before sign-ins were recorded are refused", async () => {
  const user = { sub: "oid-olivia", email: "olivia@example.com", guest: false };
  const client = sha256(olivia.saved.client.client_id);
  assert.equal(await mcpStatus(seal(SECRET, "access", { user, aud: `${env.base}/mcp` }, 60)), 401);
  assert.equal((await refresh(olivia.saved, seal(SECRET, "refresh", { user, client }, 60))).status, 400);
});

test("admins see every app, and nobody else does", async () => {
  await olivia.call("deploy", { app: "of-olivia", files: index() });
  await shareWithCompany("of-olivia", "olivia");
  await ben.call("add_files", { app: "of-ben", files: index() }); // not published
  const admin = (query = "", cookie = "") => get(`${env.base}/admin${query}`, cookie);

  assert.equal((await admin()).status, 302, "signed out");
  assert.equal((await companyLogin(`${env.base}/admin`, "olivia")).status, 403, "owning apps does not make an admin");
  const cookie = cookieOf(await companyLogin(`${env.base}/admin`, "ada").then((r) => {
    assert.equal(locationOf(r), "/admin");
    return new Response(null, { headers: { "set-cookie": r.headers.getSetCookie().find((h) => h.startsWith("__Host-admin="))! } });
  }));
  const text = await (await admin("", cookie)).text();
  assert.match(text, /of-olivia<\/a>[\s\S]*olivia@example\.com[\s\S]*Everyone in the company[\s\S]*<a href="https:\/\/of-olivia\.apps\.test"/);
  assert.match(text, /of-ben<\/a><\/td>\s*<td>ben@example\.com<\/td>[\s\S]*Not published/);

  const filtered = await (await admin("?q=OF-&access=company", cookie)).text();
  assert.ok(filtered.includes("of-olivia") && !filtered.includes("of-ben"));
  assert.ok(!(await (await admin(`?q=${encodeURIComponent('"><script>x')}`, cookie)).text()).includes("<script>"));

  const forged = (type: string, sub: string) => `__Host-admin=${seal(SECRET, type, { sub, email: "x@example.com" }, 60)}`;
  assert.equal((await admin("", forged("admin", "oid-ada"))).status, 200);
  assert.equal((await admin("", forged("admin", "oid-ben"))).status, 302, "removed from the settings");
  assert.equal((await admin("", forged("refresh", "oid-ada"))).status, 302, "another kind of token");
  assert.equal((await openAs("of-ben", "ada")).status, 403, "admins cannot open apps they are not invited to");
});

test("admins can act on an app, but not by accident or on behalf of another site", async () => {
  await olivia.call("deploy", { app: "managed", files: index() });
  const session = await sessionFor("managed", "olivia");
  const cookieFor = (sub: string) => `__Host-admin=${seal(SECRET, "admin", { sub, email: `${sub.slice(4)}@example.com`, guest: false }, 600)}`;
  const ada = cookieFor("oid-ada");
  const url = `${env.base}/admin/app?name=managed`;
  const load = async () => (await get(url, ada)).text();
  const ticketIn = (body: string) => body.match(/name="ticket" value="([^"]+)"/)![1]!;
  const act = (fields: Record<string, string>, cookie = ada) =>
    fetch(`${env.base}/admin/app`, { method: "POST", body: new URLSearchParams(fields), headers: { cookie }, redirect: "manual" });

  const first = ticketIn(await load());
  assert.equal((await get(url, cookieFor("oid-olivia"))).status, 302, "not an admin");
  assert.equal((await act({ ticket: first, action: "offline" }, "")).status, 302, "signed out");
  assert.equal((await act({ action: "offline" })).status, 403, "no ticket, as from another site");
  assert.equal((await act({ ticket: seal(SECRET, "admin-action", { sub: "oid-other", app: "managed", rev: 1 }, 60), action: "offline" })).status, 403);
  assert.equal((await env.view("managed", "/", session)).status, 200, "nothing has changed so far");

  assert.equal((await act({ ticket: first, action: "offline" })).status, 303);
  assert.equal((await env.view("managed", "/", session)).status, 302, "open sessions end");
  const refused = await openAs("managed", "olivia");
  assert.equal(refused.status, 403);
  assert.match(await refused.text(), /taken offline by an admin/);
  assert.ok(!(await (await openAs("managed", "ben")).text()).includes("offline"), "others learn nothing");
  assert.equal((await act({ ticket: first, action: "online" })).status, 403, "a page loaded before the change");

  assert.equal((await act({ ticket: ticketIn(await load()), action: "delete-now", typed: "manage" })).status, 403);
  assert.ok([...env.objects.keys()].some((k) => k.startsWith("apps/managed/")));
  assert.equal((await act({ ticket: ticketIn(await load()), action: "delete-now", typed: "managed" })).status, 303);
  assert.ok(![...env.objects.keys()].some((k) => k.startsWith("apps/managed/")));
  assert.match(await load(), /Erased on[\s\S]*ada@example\.com[\s\S]*Started erasing it for good/);
});

test("only the owner's own click opens an app to the whole company", async () => {
  await olivia.call("deploy", { app: "wide", files: index() });
  const asked = await olivia.call("set_access", { app: "wide", audience: "company" });
  assert.deepEqual([asked.changed, asked.confirm_at], [false, `${env.base}/share?app=wide`]);
  assert.equal((await olivia.call("get_app", { app: "wide" })).audience, "private");
  assert.equal((await openAs("wide", "ben")).status, 403);
  assert.equal((await companyLogin(asked.confirm_at, "ben")).status, 403, "someone else follows the link");

  const old = confirmField(await (await companyLogin(asked.confirm_at, "olivia")).text())!;
  await olivia.call("set_access", { app: "wide", audience: "people", people: ["asha@example.com"] });
  assert.equal((await post("/share", { confirm: old })).status, 403, "the app changed after the page was shown");

  const used = await shareWithCompany("wide", "olivia");
  assert.equal((await openAs("wide", "ben")).status, 302);
  await olivia.call("set_access", { app: "wide", audience: "private" });
  assert.equal((await post("/share", { confirm: used })).status, 403, "a used confirmation cannot be repeated");
  assert.equal((await openAs("wide", "ben")).status, 403);
});

const dataLink = (app: string) => `${env.base}/share-data?app=${app}`;
const dataConfirmPage = async (app: string, as = "olivia") => (await companyLogin(dataLink(app), as)).text();
const allowEveryone = async (app: string) => {
  const res = await post("/share-data", { confirm: confirmField(await dataConfirmPage(app))! });
  assert.equal(res.status, 200);
};
const writersOf = async (app: string) => (await olivia.call("get_app", { app })).who_can_change_data;
const adminCookie = () => `__Host-admin=${seal(SECRET, "admin", { sub: "oid-ada", email: "ada@example.com", guest: false }, 600)}`;
/** Creates one record through the data API, as the app in a browser would. */
const writer = (app: string, session: string) => {
  const site = env.dataSite();
  return async () => {
    const id = randomUUID();
    const body = JSON.stringify({ rev: 0, data: { title: "Order more apples" } });
    const headers = { origin: `https://${app}.apps.test`, "content-type": "application/json", "x-amz-content-sha256": sha256(body) };
    return (await site.request(app, `${DATA}/${id}`, { method: "PUT", cookie: session, headers, body })).status;
  };
};

test("T-004 #1: a change of who can change data works on the next request and ends no session", async () => {
  await olivia.call("deploy", { app: "team-list", files: index() });
  await olivia.call("set_access", { app: "team-list", audience: "people", people: ["asha@example.com"] });
  const session = await sessionFor("team-list", "asha");
  const write = writer("team-list", session);
  assert.equal(await write(), 403);

  await allowEveryone("team-list");
  assert.equal(await write(), 201);
  assert.equal(await writersOf("team-list"), "everyone");

  const back = await olivia.call("set_data_access", { app: "team-list", who_can_change: "owner" });
  assert.equal(back.who_can_change_data, "owner");
  assert.equal(await write(), 403);
  assert.equal((await env.view("team-list", "/", session)).status, 200);

  const history = await (await get(`${env.base}/admin/app?name=team-list`, adminCookie())).text();
  assert.match(history, /shared data: only the owner[\s\S]*shared data: everyone who can open it/);
});

test("T-004 #1: asking for everyone through the tool changes nothing, whoever can open the app", async () => {
  await olivia.call("deploy", { app: "ask-first", files: index() });
  for (const audience of ["private", "people", "company"]) {
    if (audience === "company") await shareWithCompany("ask-first", "olivia");
    else await olivia.call("set_access", { app: "ask-first", audience, people: audience === "people" ? ["asha@example.com"] : [] });

    const asked = await olivia.call("set_data_access", { app: "ask-first", who_can_change: "everyone" });

    assert.deepEqual([asked.changed, asked.confirm_at], [false, dataLink("ask-first")], audience);
    assert.equal(await writersOf("ask-first"), "owner", audience);
  }
});

test("T-004 #2: an unknown value is refused, and every try counts towards the changes per hour", async () => {
  await olivia.call("deploy", { app: "counted", files: index() });
  assert.ok((await olivia.call("set_data_access", { app: "counted", who_can_change: "anyone" })).error);
  assert.equal(await writersOf("counted"), "owner");

  const hour = Math.floor(Date.now() / 3600_000);
  const changes = async () => (await env.db.send(new GetCommand({ TableName: "aeppchen", Key: { pk: "USER#oid-olivia", sk: `CHANGES#${hour}` } }))).Item!.changes;
  const before = await changes();
  await olivia.call("set_data_access", { app: "counted", who_can_change: "owner" });
  await olivia.call("set_data_access", { app: "counted", who_can_change: "everyone" });
  assert.equal(await changes(), before + 2);
});

test("T-004 #4: the pages say the truth about shared data", async () => {
  await olivia.call("deploy", { app: "truthful", files: index() });
  const sharePage = async () => (await companyLogin(`${env.base}/share?app=truthful`, "olivia")).text();
  assert.match(await sharePage(), /will not be able to change its shared data/);
  await allowEveryone("truthful");
  assert.match(await sharePage(), /also be able to <b>change and delete<\/b> its shared data\. Their changes and deletions cannot be undone\./);

  const download = await (await companyLogin(`${env.base}/export?app=truthful`, "olivia")).text();
  assert.match(download, /Shared data is not included/);
  assert.ok(!download.includes("all of its data"));

  const registered: any = await (await fetch(`${env.base}/register`, { method: "POST", body: JSON.stringify({ redirect_uris: [CALLBACK] }) })).json();
  const request = { client_id: registered.client_id, redirect_uri: CALLBACK, response_type: "code", code_challenge: "c", code_challenge_method: "S256" };
  const consent = await companyLogin(`${env.base}/authorize?${new URLSearchParams(request)}`, "olivia");
  const connect = await consent.text();
  assert.match(connect, /choose who can change their shared data/);
  assert.match(connect, /<li>read all files, including earlier versions<\/li>/);
});

test("T-004 #9: only the signed-in owner gets the page that lets everyone change data", async () => {
  await olivia.call("deploy", { app: "owners-page", files: index() });
  const signedOut = await get(dataLink("owners-page"));
  assert.equal(signedOut.status, 302);
  assert.equal(confirmField(await signedOut.text()), undefined);
  const other = await companyLogin(dataLink("owners-page"), "ben");
  assert.equal(other.status, 403);
  assert.equal(confirmField(await other.text()), undefined);

  const token = confirmField(await dataConfirmPage("owners-page"))!;
  const { user, app, rev } = unseal<any>(SECRET, "share-data", token)!;
  assert.deepEqual([user.sub, app, typeof rev], ["oid-olivia", "owners-page", "number"]);
});

test("T-004 #9: a confirmation of one kind, an expired one or an old one is refused", async () => {
  await olivia.call("deploy", { app: "mix-up", files: index() });
  const dataToken = confirmField(await dataConfirmPage("mix-up"))!;
  const shareToken = confirmField(await (await companyLogin(`${env.base}/share?app=mix-up`, "olivia")).text())!;
  const expired = seal(SECRET, "share-data", unsealIgnoringTime(dataToken), -1);

  assert.equal((await post("/share-data", { confirm: shareToken })).status, 400, "a share token");
  assert.equal((await post("/share", { confirm: dataToken })).status, 400, "a share-data token");
  assert.equal((await post("/share-data", { confirm: expired })).status, 400, "expired");
  await olivia.call("set_access", { app: "mix-up", audience: "people", people: ["asha@example.com"] });
  assert.equal((await post("/share-data", { confirm: dataToken })).status, 403, "the app changed after the page was shown");

  const found = await olivia.call("get_app", { app: "mix-up" });
  assert.deepEqual([found.who_can_change_data, found.audience], ["owner", "people"]);
});

test("T-004 #9: a confirmation button lasts 5 minutes, and no other site can frame its page", async () => {
  await olivia.call("deploy", { app: "short-lived", files: index() });
  for (const type of ["share", "share-data"]) {
    const res = await companyLogin(`${env.base}/${type}?app=short-lived`, "olivia");
    assert.match(res.headers.get("content-security-policy")!, /frame-ancestors 'none'/, type);
    const body = confirmField(await res.text())!.split(".")[0]!;
    const left = JSON.parse(Buffer.from(body, "base64url").toString()).exp - Date.now() / 1000;
    assert.ok(left > 240 && left <= 300, `${type}: ${left} seconds left`);
  }
});

test("T-004 #10: the page says who can change the data, for how long, and that it cannot be undone", async () => {
  await olivia.call("deploy", { app: "warned", files: index() });
  const body = await dataConfirmPage("warned");
  assert.match(body, /Everyone who can open <b>warned<\/b>, <b>including people invited later<\/b>, will be able to add, change and delete <b>all<\/b> records/);
  assert.match(body, /Their changes and deletions cannot be undone\. You can let only yourself change it again at any time: ask Claude\./);
});

test("T-004 #10: the page says who can open the app, now or once it is online", async () => {
  await olivia.call("deploy", { app: "openers", files: index() });
  assert.match(await dataConfirmPage("openers"), /Right now, only you can open it\./);
  await olivia.call("set_access", { app: "openers", audience: "people", people: ["asha@example.com", "ben@example.com"] });
  assert.match(await dataConfirmPage("openers"), /Right now, you and the people you invited \(2\) can open it\./);
  await olivia.call("set_online", { app: "openers", online: false });
  assert.match(await dataConfirmPage("openers"), /Once it is online, you and the people you invited \(2\) can open it\./);
  await olivia.call("add_files", { app: "openers-draft", files: index() });
  assert.match(await dataConfirmPage("openers-draft"), /Once it is online, only you can open it\./);
});

test("T-004 #9: a used or old confirmation is refused, also when it is already wide open", async () => {
  await olivia.call("deploy", { app: "once", files: index() });
  for (const type of ["share", "share-data"]) {
    const link = `${env.base}/${type}?app=once`;
    const old = confirmField(await (await companyLogin(link, "olivia")).text())!;
    const used = confirmField(await (await companyLogin(link, "olivia")).text())!;
    assert.equal((await post(`/${type}`, { confirm: used })).status, 200, type);

    assert.equal((await post(`/${type}`, { confirm: used })).status, 403, `${type}: used`);
    assert.equal((await post(`/${type}`, { confirm: old })).status, 403, `${type}: old`);
  }
  assert.match((await dataConfirmPage("once")), /Already allowed[\s\S]*Everyone who can open <b>once<\/b> can change its shared data\./);
});

test("T-004 #3: the admin sees who can change shared data, and that a new owner starts alone", async () => {
  await olivia.call("deploy", { app: "moved", files: index() });
  const url = `${env.base}/admin/app?name=moved`;
  const load = async () => (await get(url, adminCookie())).text();
  assert.match(await load(), /Only the owner can change shared data/);
  assert.match(await load(), /Only the new owner can then change its shared data, until they decide otherwise\./);
  await allowEveryone("moved");
  assert.match(await load(), /Everyone who can open it can change shared data/);

  await openAs("moved", "ben"); // signs in, so the admin can choose ben
  const ticket = (await load()).match(/name="ticket" value="([^"]+)"/)![1]!;
  const moved = await fetch(url, {
    method: "POST", body: new URLSearchParams({ ticket, action: "owner", email: "ben@example.com" }), headers: { cookie: adminCookie() }, redirect: "manual",
  });

  assert.equal(moved.status, 303);
  const after = await load();
  assert.match(after, /Only the owner can change shared data/);
  assert.match(after, /to ben@example\.com\. Only the new owner can now change its shared data/);
});

test("T-004 #4: the tools say what shared data is, what it is not and who inviting lets change it", async () => {
  const { tools } = await olivia.client.listTools();
  const described = (name: string) => tools.find((t) => t.name === name)!.description!;
  assert.match(described("set_data_access"), /saves through Aeppchen's data service\. It is not the app's files and not what a visitor's browser keeps/);
  assert.match(described("set_access"), /people you add can also change and delete its shared data\. Tell the user before adding them\./);
  assert.match(described("export_app"), /Shared data \(what people saved while using the app\) is not in the file\./);
  assert.match(described("get_app"), /who can change its shared data/);
});

test("Claude can take an app offline, bring it back and delete it", async () => {
  await olivia.call("deploy", { app: "by-claude", files: index() });
  const session = await sessionFor("by-claude", "olivia");
  assert.equal((await olivia.call("set_online", { app: "by-claude", online: false })).status, "offline");
  assert.equal((await env.view("by-claude", "/", session)).status, 302);
  assert.equal((await olivia.call("set_online", { app: "by-claude", online: true })).status, "online");
  assert.equal((await openAs("by-claude", "olivia")).status, 302);
  const deleted = await olivia.call("delete_app", { app: "by-claude" });
  assert.equal(deleted.status, "deleted");
  const days = (Date.parse(deleted.files_erased_after) - Date.now()) / (24 * 3600_000);
  assert.ok(days > 22.9 && days <= 23, String(days));
});

/** A signed-in admin looking at one app, and pressing its buttons. */
const adminOn = (app: string) => {
  const cookie = `__Host-admin=${seal(SECRET, "admin", { sub: "oid-ada", email: "ada@example.com", guest: false }, 600)}`;
  const load = async () => (await get(`${env.base}/admin/app?name=${app}`, cookie)).text();
  const act = async (fields: Record<string, string>) => {
    const ticket = (await load()).match(/name="ticket" value="([^"]+)"/)![1]!;
    return fetch(`${env.base}/admin/app`, { method: "POST", body: new URLSearchParams({ ticket, ...fields }), headers: { cookie }, redirect: "manual" });
  };
  return { load, act };
};

/** Creates a record the way the app's own page would. */
const putRecord = (app: string, session: string) => {
  const body = JSON.stringify({ rev: 0, data: { n: 1 } });
  return env.dataSite().request(app, `${DATA}/${randomUUID()}`, {
    method: "PUT", body, cookie: session,
    headers: { "sec-fetch-site": "same-origin", origin: `https://${app}.apps.test`, "content-type": "application/json", "x-amz-content-sha256": sha256(body) },
  });
};

test("T-008 #6: when erasing the data fails, the admin sees 'Being erased' and no error, and the next run finishes", async (t) => {
  t.mock.method(console, "warn", () => {});
  await olivia.call("deploy", { app: "erase-later", files: index() });
  assert.equal((await putRecord("erase-later", await sessionFor("erase-later", "olivia"))).status, 201);
  const admin = adminOn("erase-later");
  env.dataHooks.before = (command) => { if (command instanceof DeleteCommand) throw new Error("unavailable"); };
  try {
    assert.equal((await admin.act({ action: "delete-now", typed: "erase-later" })).status, 303);
    const page = await admin.load();
    assert.match(page, /Being erased/);
    assert.doesNotMatch(page, /Erased on/);
  } finally {
    env.dataHooks.before = undefined;
  }

  await env.apps.cleanUp();

  assert.match(await admin.load(), /Erased on/);
});

test("T-008 #6: the admin sees the day erasing was done, or the day it began for apps erased before", async () => {
  await olivia.call("deploy", { app: "erased-dates", files: index() });
  const admin = adminOn("erased-dates");
  await admin.act({ action: "delete-now", typed: "erased-dates" });
  const setDeleted = (deleted: object) => env.db.send(new UpdateCommand({
    TableName: "aeppchen", Key: { pk: "APP#erased-dates", sk: "META" }, UpdateExpression: "SET deleted = :deleted", ExpressionAttributeValues: { ":deleted": deleted },
  }));
  const began = { at: "2020-01-01T00:00:00.000Z", erased: true };

  await setDeleted({ ...began, erasedAt: "2020-02-02T00:00:00.000Z" });
  assert.match(await admin.load(), /Erased on 2020-02-02/);
  await setDeleted(began);

  assert.match(await admin.load(), /Erased on 2020-01-01/);
});

test("T-008 #7: a session from before the deletion cannot write, neither before nor after erasing", async () => {
  await olivia.call("deploy", { app: "gone-data", files: index() });
  const session = await sessionFor("gone-data", "olivia");
  assert.equal((await putRecord("gone-data", session)).status, 201, "the control case");

  await olivia.call("delete_app", { app: "gone-data" });
  assert.equal((await putRecord("gone-data", session)).status, 401);
  assert.equal((await adminOn("gone-data").act({ action: "delete-now", typed: "gone-data" })).status, 303);
  assert.equal((await putRecord("gone-data", session)).status, 401);

  const { Items } = await env.db.send(new QueryCommand({
    TableName: DATA_TABLE, KeyConditionExpression: "pk = :pk", ExpressionAttributeValues: { ":pk": "APP#gone-data" },
  }));
  assert.deepEqual(Items!.map((item) => item.sk), ["STATS"]);
});

test("T-008 #8: no text about deleting apps still says 30 days", async () => {
  await olivia.call("deploy", { app: "texts", files: index() });
  const { tools } = await olivia.client.listTools();
  const described = (name: string) => tools.find((tool) => tool.name === name)!.description!;
  const texts = {
    delete_app: described("delete_app"), set_online: described("set_online"),
    skill: guide.skill.split("\n").find((line) => line.includes("`delete_app`"))!, admin: await adminOn("texts").load(),
  };
  for (const [where, value] of Object.entries(texts)) {
    assert.match(value, /23 days/, where);
    assert.doesNotMatch(value, /30 days/, where);
  }
});

const text = async (res: Response) => ({ status: res.status, body: await res.text() });
const CLIENT = "http://localhost:3118/callback";
const verifier = "v".repeat(43);
/** Signs in and stops at the page that asks to allow the connection. */
async function consentFor(as: string) {
  const res = await fetch(`${env.base}/register`, { method: "POST", body: JSON.stringify({ redirect_uris: [CLIENT] }) });
  const { client_id } = await res.json() as { client_id: string };
  const q = new URLSearchParams({
    client_id, redirect_uri: CLIENT, response_type: "code", code_challenge: sha256(verifier, "base64url"), code_challenge_method: "S256",
  });
  const page = await (await companyLogin(`${env.base}/authorize?${q}`, as)).text();
  const grant = page.match(/name="grant" value="([^"]+)"/)![1]!;
  const allow = () => post("/authorize", { grant });
  const redeem = (allowed: Response) => post("/token", {
    grant_type: "authorization_code", code: new URL(locationOf(allowed)).searchParams.get("code")!, client_id, redirect_uri: CLIENT, code_verifier: verifier,
  });
  return { allow, redeem, client_id };
}

test("revoking also covers a sign-in that was still under way", async () => {
  const [waiting, allowed] = [await consentFor("carl"), await consentFor("carl")];
  const code = await allowed.allow();
  await env.db.send(new PutCommand({
    TableName: "aeppchen", Item: { pk: "USER#oid-carl", sk: "REVOKED", revokedBefore: Math.floor(Date.now() / 1000) },
  }));
  await sleep(1100);
  assert.equal((await waiting.redeem(await waiting.allow())).status, 400, "consent page opened before");
  assert.equal((await allowed.redeem(code)).status, 400, "code issued before");
  const later = await consentFor("carl");
  assert.equal((await later.redeem(await later.allow())).status, 200, "a new sign-in works");
});

test("an expired client secret alerts the admins, one refused person does not", async () => {
  const messages: string[] = [];
  const log = mock.method(console, "error", (text: unknown) => { messages.push(String(text)); });
  const alerts = () => messages.filter((m) => m.startsWith("ALERT login:")).length;
  try {
    env.idp.accounts.disabled.add("eve");
    assert.equal((await companyLogin(`${env.base}/admin`, "eve")).status, 502);
    assert.equal(alerts(), 0);
    env.idp.accounts.badSecret = true;
    assert.equal((await companyLogin(`${env.base}/admin`, "ada")).status, 502);
    assert.equal(alerts(), 1);
  } finally {
    env.idp.accounts.badSecret = false;
    env.idp.accounts.disabled.delete("eve");
    log.mock.restore();
  }
});

test("Claude loses access when the company account is disabled, but not when the login provider is down", async () => {
  const { disabled } = env.idp.accounts;
  const { allow, redeem, client_id } = await consentFor("dan");
  const saved = { client: { client_id }, tokens: await (await redeem(await allow())).json() as any };
  const { Item } = await env.db.send(new GetCommand({ TableName: "aeppchen", Key: { pk: "USER#oid-dan", sk: `GRANT#${unsealIgnoringTime(saved.tokens.refresh_token).id}` } }));
  assert.match(Item!.provider, /^locked:/, "the provider's token is stored encrypted");

  env.idp.accounts.down = true;
  try {
    assert.equal((await refresh(saved)).status, 503);
  } finally {
    env.idp.accounts.down = false;
  }
  const renewed = await refresh(saved);
  assert.equal(renewed.status, 200, "the same token works once the provider is back");
  const tokens = await renewed.json() as any;

  disabled.add("dan");
  assert.equal((await refresh(saved, tokens.refresh_token)).status, 400);
  assert.equal(await mcpStatus(tokens.access_token), 401, "the current access token ends too");
  disabled.delete("dan");
  assert.equal((await refresh(saved, tokens.refresh_token)).status, 400, "enabling the account does not bring it back");
});

test("guests open only what they are invited to, and cannot connect Claude", async () => {
  const { guests } = env.idp.accounts;
  await olivia.call("deploy", { app: "for-guests", files: index() });
  await shareWithCompany("for-guests", "olivia");
  guests.add("gina");
  assert.equal((await openAs("for-guests", "gina")).status, 403);
  assert.equal((await openAs("for-guests", "eve")).status, 302, "an employee");
  await olivia.call("set_access", { app: "for-guests", audience: "people", people: ["gina@example.com"] });
  assert.equal((await openAs("for-guests", "gina")).status, 302);
  await assert.rejects(consentFor("gina")); // there is no page to allow it
  assert.equal((await companyLogin(`${env.base}/login?app=for-guests`, "gina")).status, 302);

  const { allow, redeem, client_id } = await consentFor("fred");
  const saved = { client: { client_id }, tokens: await (await redeem(await allow())).json() as any };
  guests.add("fred");
  assert.equal((await refresh(saved)).status, 400, "an employee who became a guest");
  guests.clear();
});

test("sign-in stops with an explanation when Entra does not say who is a guest", async () => {
  const claims = env.idp.overrides as Record<string, unknown>;
  claims.acct = undefined;
  try {
    const res = await openAs("for-guests", "olivia");
    assert.equal(res.status, 502);
    assert.match(await res.text(), /optional ID token claim &quot;acct&quot;/);
  } finally {
    delete claims.acct;
  }
});

test("a consent page works once", async () => {
  const { allow } = await consentFor("olivia");
  assert.equal((await allow()).status, 302);
  assert.equal((await allow()).status, 400);
});

test("using an old refresh token ends the sign-in for everyone who holds it", async () => {
  const { client, saved } = await connectAs("olivia");
  const first = saved.tokens.refresh_token;
  // Parallel requests and retries right after a refresh are normal.
  const [a, b] = await Promise.all([refresh(saved, first), refresh(saved, first)]);
  assert.deepEqual([a.status, b.status], [200, 200]);
  const second = await a.json() as any;
  assert.equal((await post("/token", { grant_type: "refresh_token", refresh_token: second.refresh_token, client_id: "other" })).status, 400);
  const third = await (await refresh(saved, second.refresh_token)).json() as any;
  assert.equal(await mcpStatus(third.access_token), 200, "a wrong client cannot end it");

  assert.equal((await refresh(saved, first)).status, 400, "two refreshes ago");
  assert.equal((await refresh(saved, third.refresh_token)).status, 400);
  assert.equal(await mcpStatus(third.access_token), 401);
  assert.equal(await mcpStatus(olivia.saved.tokens.access_token), 200, "her other sign-ins are unaffected");
  await client.close();
});

test("the previous refresh token stops working after a minute", async () => {
  const { client, saved } = await connectAs("olivia");
  const started = Date.now();
  mock.timers.enable({ apis: ["Date"], now: started });
  try {
    assert.equal((await refresh(saved)).status, 200);
    mock.timers.setTime(started + 61_000);
    assert.equal((await refresh(saved)).status, 400);
  } finally {
    mock.timers.reset();
    await client.close();
  }
});

test("refresh tokens issued before they were numbered still work once", async () => {
  const { client, saved } = await connectAs("olivia");
  const { sub, id } = unsealIgnoringTime(saved.tokens.refresh_token);
  assert.equal((await refresh(saved, seal(SECRET, "refresh", { sub, id }, 60))).status, 200);
  await client.close();
});

test("only names that people cannot choose themselves count for invitations", async () => {
  await olivia.call("deploy", { app: "invited", files: index() });
  await olivia.call("set_access", { app: "invited", audience: "people", people: ["dora@example.com"] });
  const claims = env.idp.overrides as Record<string, unknown>;
  try {
    Object.assign(claims, { oid: undefined, sub: "stranger", preferred_username: "dora@example.com", email: "dora@example.com" });
    assert.equal((await openAs("invited", "x")).status, 502, "no verification");
    claims.email_verified = false;
    assert.equal((await openAs("invited", "x")).status, 502, "unverified");
    claims.email_verified = true;
    assert.equal((await openAs("invited", "x")).status, 302, "verified");
  } finally {
    for (const k of Object.keys(claims)) delete claims[k];
  }
});

test("a change that does not reach the edge is reported, and a late retry cannot undo a newer decision", async () => {
  const update = env.edge.update;
  const failing = async (work: () => Promise<any>) => {
    env.edge.update = async () => { throw new Error("unavailable"); };
    try { return await work(); } finally { env.edge.update = update; }
  };
  const one = await olivia.call("deploy", { app: "edge-fails", files: index("one") });
  await olivia.call("set_access", { app: "edge-fails", audience: "people", people: ["ben@example.com"] });
  const session = await sessionFor("edge-fails", "ben");

  const removed = await failing(() => olivia.call("set_access", { app: "edge-fails", audience: "private" }));
  assert.match(removed.error, /NOT taken effect.*Do not repeat/);
  const retry = { app: "edge-fails", version: removed.error.match(/publish with version (\d+-[0-9a-f]+)/)[1] };
  assert.equal((await olivia.call("publish", retry)).audience, "private");
  assert.equal((await env.view("edge-fails", "/", session)).status, 302, "the retry ends the open session");

  // An invitation fails to arrive, the owner then decides on private, and the retry comes late.
  await failing(() => olivia.call("set_access", { app: "edge-fails", audience: "people", people: ["ben@example.com"] }));
  await olivia.call("set_access", { app: "edge-fails", audience: "private" });
  assert.equal((await olivia.call("publish", retry)).audience, "private");
  assert.equal((await openAs("edge-fails", "ben")).status, 403);

  // The same for versions: the retry of a failed deploy does not replace a newer one.
  const two = await failing(() => olivia.call("deploy", { app: "edge-fails", files: index("two"), based_on: one.live_version }));
  const late = { app: "edge-fails", version: two.error.match(/publish with version (\d+-[0-9a-f]+)/)[1] };
  await olivia.call("deploy", { app: "edge-fails", files: index("three"), based_on: late.version });
  assert.match((await olivia.call("publish", late)).error, /The live version is/);
  assert.equal((await env.view("edge-fails", "/", await sessionFor("edge-fails", "olivia"))).body, "three");
});

test("a missed removal is repaired without anyone retrying", async () => {
  await olivia.call("deploy", { app: "missed", files: index() });
  await olivia.call("add_files", { app: "missed-draft", files: index() });
  await olivia.call("set_access", { app: "missed", audience: "people", people: ["ben@example.com"] });
  const session = await sessionFor("missed", "ben");
  const update = env.edge.update;
  env.edge.update = async () => { throw new Error("unavailable"); };
  await olivia.call("set_access", { app: "missed", audience: "private" });
  await assert.rejects(env.apps.repairEdge(), /unavailable/);
  env.edge.update = update;
  assert.equal((await env.view("missed", "/", session)).status, 200);
  assert.deepEqual(await env.apps.repairEdge(), ["missed"]);
  assert.equal((await env.view("missed", "/", session)).status, 302);
  assert.deepEqual(await env.apps.repairEdge(), [], "nothing left to do");
});

test("the edge sends people to the login page until it has its secret", async () => {
  await olivia.call("deploy", { app: "no-secret", files: index() });
  const session = await sessionFor("no-secret", "olivia");
  const secret = env.kv.get("session_secret")!;
  env.kv.delete("session_secret");
  try {
    assert.equal((await env.view("no-secret", "/", session)).status, 302);
    assert.equal((await env.view("no-secret", "/_aeppchen/session")).status, 200);
  } finally {
    env.kv.set("session_secret", secret);
  }
});

test("apps cannot install a service worker, and signed-out visitors cannot probe names", async () => {
  await olivia.call("deploy", { app: "probed", files: [...index(), { path: "sw.js", content: "1" }] });
  const session = await sessionFor("probed", "olivia");
  assert.equal((await env.view("probed", "/sw.js", session)).status, 200);
  assert.equal((await env.view("probed", "/sw.js", session, {}, { "service-worker": "script" })).status, 404);
  for (const uri of ["/", "/_aeppchen/session", "/_aeppchen/lib/x.js", "/_aeppchen/x"]) {
    const [known, unknown] = [await env.view("probed", uri), await env.view("no-such-app", uri)];
    assert.equal(known.status, unknown.status, uri);
    assert.equal(known.location?.replace("probed", ""), unknown.location?.replace("no-such-app", ""), uri);
  }
});

test("names that look like a login page are refused, similar words are not", async () => {
  for (const app of ["microsoft-login", "sso", "company-sign-in", "password-reset", "xn--slesforce-5wh"]) {
    assert.match((await olivia.call("deploy", { app, files: index() })).error, /mistaken for a login page/, app);
  }
  for (const app of ["author-list", "blogin-stats", "design-inventory"]) {
    assert.equal((await olivia.call("deploy", { app, files: index() })).error, undefined, app);
  }
});

test("odd input is refused quickly and without a server error", async () => {
  const odd = await text(await post("/token", { grant_type: "refresh_token", refresh_token: `a.${"é".repeat(43)}`, client_id: "x" }));
  assert.equal(odd.status, 400);
  const started = Date.now();
  const { warnings } = await olivia.call("deploy", {
    app: "many-tags", files: index(`${"<script ".repeat(50_000)}><link rel="x" href="https://cdn.example/x.css">`),
  });
  assert.ok(Date.now() - started < 3000);
  assert.equal(warnings.length, 1, "and still finds the outside link");
});

test("code that sends visitors elsewhere is pointed out, normal links are not", async () => {
  const site = "https://other.example/?d=";
  const suspicious = [
    `<script>location.href = "${site}" + x</script>`, `<script>window.location='${site}'</script>`, `<script>location.replace(\`${site}\`)</script>`,
    `<meta http-equiv="refresh" content="0; url=${site}">`,
  ];
  for (const [i, content] of suspicious.entries()) {
    const { warnings } = await olivia.call("deploy", { app: `sends-${i}`, files: index(content) });
    assert.match(warnings.join(), /sends visitors to another site/, content);
  }
  const fine = `<a href="${site}">Report</a><script>const location = "Berlin"; if (location.href === "https://x") {}</script><meta name="viewport" content="width=device-width">`;
  assert.deepEqual((await olivia.call("deploy", { app: "links", files: index(fine) })).warnings, []);
  const started = Date.now();
  await olivia.call("deploy", { app: "slow-check", files: index(`<meta ${"refresh ".repeat(50_000)}`) });
  assert.ok(Date.now() - started < 3000);
});

test("Claude is told when someone makes too many changes", async () => {
  const { client, call } = await connectAs("hana");
  await env.db.send(new PutCommand({
    TableName: "aeppchen", Item: { pk: "USER#oid-hana", sk: `CHANGES#${Math.floor(Date.now() / 3600_000)}`, changes: 1000 },
  }));
  assert.match((await call("deploy", { app: "too-many", files: index() })).error, /1000 changes in one hour/);
  assert.deepEqual((await call("list_apps")).apps, [], "reading still works, and nothing was created");
  await client.close();
});

test("bad paths are refused and Claude-only features are reported", async () => {
  for (const path of ["../x.html", "/x.html", "a/../b", ".env", "a//b", "_aeppchen/x.js"]) {
    assert.ok((await olivia.call("deploy", { app: "paths", files: [...index(), { path, content: "" }] })).error, path);
  }
  const content = '<script src="https://cdn.example/x.js"></script><script>window.storage.get("a")</script>';
  const { live_version, warnings } = await olivia.call("deploy", { app: "warn", files: index(content) });
  assert.equal(warnings.length, 2);
  const library = (url: string) => `<script src="/_aeppchen/lib/${url}"></script>`;
  const libraries = library("chart.js/4.6.2/chart.umd.min.js") + library("chart.js/9.9.9/chart.js");
  const again = await olivia.call("deploy", { app: "warn", files: index(libraries), based_on: live_version });
  assert.deepEqual(again.warnings, ["index.html: there is no hosted library file chart.js/9.9.9/chart.js. get_started lists them"]);
});

test("code that the browser will block gives a warning, code that works does not", () => {
  const warned = (text: string) => warnings([{ path: "index.html", body: Buffer.from(text) }]);
  // Each of these was seen to fail in Chromium with our content policy.
  for (const text of [
    '<link rel="stylesheet" href="https://fonts.example/css2">', '<style>@import url("https://fonts.example/css2");</style>', '<style>@import "https://x.example/a.css";</style>',
    "<style>body{background:url(https://x.example/a.jpg)}</style>", '<img alt="" src="https://x.example/a.jpg">', '<iframe src="https://x.example/embed"></iframe>',
    "<script src=https://cdn.example/d3.js></script>", '<script src="//cdn.example/d3.js"></script>', '<script type="module">import * as d3 from "https://esm.example/d3"</script>',
    '<script type="importmap">{"imports":{"three":"https://cdn.example/three.js"}}</script>', '<script type="module">await import("https://esm.example/x")</script>',
    '<script>s.src = "https://cdn.example/x.js"</script>', '<script>const API = "https://api.example.com"; fetch(API)</script>', '<script>new WebSocket(address)</script>',
    '<script>fetch("data:text/plain,hi")</script>', '<script>new Function("return 1")()</script>', "<script>eval(x)</script>",
    "<script>new Worker(URL.createObjectURL(blob))</script>", '<script>claude.complete("hi")</script>', 'import React from "react";\nexport default function App() { return <div>Hi</div>; }',
  ]) assert.equal(warned(text).length, 1, text);
  for (const text of [
    '<!doctype html><a href="https://x.example/report">Report</a><svg xmlns="http://www.w3.org/2000/svg"></svg>', '<img src="logo.png"><img src="data:image/png;base64,AA">',
    '<script>localStorage.setItem("a", 1); fetch("data/sales.json"); a.href = URL.createObjectURL(new Blob(["a,b"]))</script>',
    '<script>new Worker("worker.js"); medieval(1); const from = "Berlin"</script>', '<script type="module">import { x } from "./x.js"</script>', "<p>Ask Claude about claude.ai</p>",
  ]) assert.deepEqual(warned(text), [], text);
  const started = Date.now();
  for (const part of ["import ", "from ", "url( ", "new Worker(  ", "importmap ", "<img src ", "@import ", ".src = "]) warned(`<p>${part.repeat(40_000)}`);
  warned(`<p>import${" ".repeat(300_000)}`);
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
});

test("only the owner can download a copy, which holds the live files and the libraries it uses", async () => {
  const chart = "lib/chart.js/4.6.2/";
  for (const file of ["chart.umd.min.js", "LICENSE.md"]) env.objects.set(chart + file, readFileSync(new URL(`../../libraries/files/chart.js/4.6.2/${file}`, import.meta.url)));
  env.objects.set("lib/bootstrap/5.3.9/bootstrap.min.css", Buffer.from("unused"));
  const html = '<!doctype html><script src="/_aeppchen/lib/chart.js/4.6.2/chart.umd.min.js"></script><h1>Über uns</h1>';
  const first = await olivia.call("deploy", { app: "portable", files: index("<p>old</p>") });
  await olivia.call("deploy", { app: "portable", files: [...index(html), { path: "data/sales 1.json", content: "[1]" }], based_on: first.live_version });

  const { download_at } = await olivia.call("export_app", { app: "portable" });
  assert.equal(download_at, `${env.base}/export?app=portable`);
  const exports = () => [...env.objects.keys()].filter((k) => k.startsWith("exports/portable/"));
  assert.ok((await ben.call("export_app", { app: "portable" })).error);
  assert.equal((await companyLogin(download_at, "ben")).status, 403);
  assert.equal(exports().length, 0);

  const shown = await companyLogin(download_at, "olivia");
  assert.match(await shown.text(), /href="https:\/\/files\.test\/exports\/portable\/[0-9a-f]{32}\.zip\?as=portable\.zip"/);
  const folder = mkdtempSync(`${tmpdir()}/aeppchen-`);
  try {
    writeFileSync(`${folder}/a.zip`, env.objects.get(exports()[0]!)!);
    execFileSync("unzip", ["-q", "a.zip"], { cwd: folder });
    const files = readdirSync(folder, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => `${f.parentPath}/${f.name}`.slice(folder.length + 1)).sort();
    assert.deepEqual(files, [
      "a.zip", "portable/README.md", `portable/app/_aeppchen/${chart}LICENSE.md`, `portable/app/_aeppchen/${chart}chart.umd.min.js`,
      "portable/app/data/sales 1.json", "portable/app/index.html", "portable/compose.yaml",
    ]);
    assert.equal(readFileSync(`${folder}/portable/app/index.html`, "utf8"), html);
  } finally {
    rmSync(folder, { recursive: true });
  }

  await olivia.call("deploy", { app: "portable", files: index("<p>new</p>"), based_on: (await olivia.call("get_app", { app: "portable" })).live_version });
  await olivia.call("erase_version", { app: "portable", version: first.live_version });
  assert.equal(exports().length, 0, "erasing also removes recent copies");
});

test("get_started returns the rules, libraries and template", async () => {
  const { content }: any = await olivia.client.callTool({ name: "get_started", arguments: {} });
  assert.ok(content[0].text.startsWith("# Building apps for Aeppchen"), "without the frontmatter");
  assert.equal(content[2].text, guide.template);
  const { libraries } = JSON.parse(content[1].text);
  assert.deepEqual(libraries.map((l: any) => `${l.name} ${l.version}`), ["bootstrap 5.3.9", "chart.js 4.6.2", "aeppchen 2.0.0"]);
});

// The other tests use the older client, which also covers assistants that have not moved to the new protocol.
test("current clients can use the tools and load the skill", async () => {
  const client = new ModernClient({ name: "t", version: "1" }, { versionNegotiation: { mode: "auto" } });
  await client.connect(new ModernTransport(new URL(`${env.base}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${olivia.saved.tokens.access_token}` } },
  }));
  assert.equal(client.getNegotiatedProtocolVersion(), "2026-07-28");
  const listed: any = await client.callTool({ name: "list_apps", arguments: {} });
  assert.equal(JSON.parse(listed.content[0].text).signed_in_as, "olivia@example.com");

  const skills = new SkillsClient(client);
  const { skills: found } = await skills.list();
  assert.deepEqual(found.map((s) => s.uri), ["skill://aeppchen/SKILL.md"]);
  const { skill } = await skills.get(found[0]!.uri);
  // read() checks every file against the size and digest in the skill entry.
  assert.equal((await skills.read(skill) as any).text, guide.skill);
  assert.equal((await skills.read(skill, "template.html") as any).text, guide.template);

  // A subscription would hold a Lambda open until it times out.
  const refused = Date.now();
  await assert.rejects(client.listen({ toolsListChanged: true } as any));
  assert.ok(Date.now() - refused < 1000);
  await client.close();
});

test("the edge function only awaits in plain statements", () => {
  const code = readFileSync(new URL("../../edge/viewer.js", import.meta.url), "utf8").split("\n").filter((l) => !l.startsWith("//"));
  for (const line of code.filter((l) => /\bawait\b/.test(l))) assert.match(line, /^\s*(const \w+ = |\w+ = )await kv\.get\([^()]*\);$/);
});

test("the built bundle makes its own secret and answers Lambda events", async () => {
  // Just enough of Parameter Store.
  const stored = new Map<string, any>();
  const ssm = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const input = JSON.parse(raw);
    const fail = (type: string) => res.writeHead(400, { "content-type": "application/x-amz-json-1.1" }).end(JSON.stringify({ __type: type }));
    if (String(req.headers["x-amz-target"]).endsWith("PutParameter")) {
      if (stored.has(input.Name)) return fail("ParameterAlreadyExists");
      stored.set(input.Name, input);
      return res.end(JSON.stringify({ Version: 1 }));
    }
    if (!stored.has(input.Name)) return fail("ParameterNotFound");
    res.end(JSON.stringify({ Parameter: { Name: input.Name, Value: stored.get(input.Name).Value } }));
  }).listen(0);
  after(() => { ssm.close(); ssm.closeAllConnections(); });
  Object.assign(process.env, {
    AWS_REGION: "eu-central-1", TABLE: "t", DATA_TABLE: "d", BUCKET: "b", KVS_ARN: "k", APPS_DOMAIN: "apps.test", SECRETS_PREFIX: "/aeppchen",
    KMS_KEY: "key", OIDC_ISSUER: env.idp.issuer, OIDC_CLIENT_ID: "client", AWS_ENDPOINT_URL_SSM: `http://localhost:${(ssm.address() as any).port}`,
    AWS_ACCESS_KEY_ID: "x", AWS_SECRET_ACCESS_KEY: "y",
  });
  const { handler } = createRequire(import.meta.url)("../dist/index.cjs");
  const host = "abc.lambda-url.eu-central-1.on.aws";
  const res = await handler({
    version: "2.0", rawPath: "/login", rawQueryString: "app=demo", headers: { host }, isBase64Encoded: false,
    requestContext: { domainName: host, http: { method: "GET", path: "/login" } },
  }, {});
  assert.equal(res.statusCode, 302);
  assert.equal(new URL(res.headers.location).searchParams.get("redirect_uri"), `https://${host}/auth/callback`);
  assert.match(res.cookies[0], /^__Host-login-.*HttpOnly.*Secure/);

  assert.deepEqual([...stored.keys()], ["/aeppchen/signing-secret"]);
  const made = stored.get("/aeppchen/signing-secret");
  assert.deepEqual([made.Type, made.KeyId, made.Overwrite, made.Value.length], ["SecureString", "key", false, 43]);
  assert.ok(unseal(made.Value, "login", res.cookies[0].match(/=([^;]+)/)[1]), "cookies are signed with it");

  const forged = await handler({
    version: "2.0", rawPath: "/mcp", rawQueryString: "", headers: { host, authorization: "Bearer x.y" }, isBase64Encoded: false,
    requestContext: { domainName: host, http: { method: "POST", path: "/mcp" } },
  }, {});
  assert.equal(forged.statusCode, 401);
  const bundle = readFileSync(new URL("../dist/index.cjs", import.meta.url), "utf8");
  assert.ok(bundle.includes("Building apps for Aeppchen") && bundle.includes("Regional sales"), "the skill files are in the bundle");
});
