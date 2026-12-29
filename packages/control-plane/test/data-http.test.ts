import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, afterEach, before, describe, mock, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { GetCommand, TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { Data } from "../src/data.ts";
import { sha256, viewerToken } from "../src/tokens.ts";
import { DATA_TABLE, start, transactionCancelled, VIEWER_SECRET, type DataRequest } from "./setup.ts";

let env: Awaited<ReturnType<typeof start>>;
let site: ReturnType<typeof env.dataSite>;
before(async () => { env = await start(); site = env.dataSite(); });
after(() => env.stop());
afterEach(() => { env.dataHooks.before = undefined; mock.restoreAll(); mock.timers.reset(); });

const ada = { sub: "oid-ada", email: "ada@example.com", guest: false };
const bob = { sub: "oid-bob", email: "bob@example.com", guest: false };
const ROOT = "/_aeppchen/data/";

let apps = 0;
async function newApp() {
  const name = `data-app-${++apps}`;
  await env.apps.deploy(ada, name, [{ path: "index.html", body: Buffer.from("hi") }]);
  return name;
}

const epochOf = (app: string) => Number(env.kv.get(`app:${app}`)!.split(" ")[1]);
const session = (app: string, who: { sub: string; email: string } = ada, epoch = epochOf(app)) => viewerToken(VIEWER_SECRET, "s2", app, epoch, who, 600);
const originOf = (app: string) => `https://${app}.apps.test`;

/** What the app's own page would send. */
function fromBrowser(app: string, method: string, body?: string): Record<string, string> {
  if (method === "GET" || method === "HEAD") return { "sec-fetch-site": "same-origin" };
  const origin = { "sec-fetch-site": "same-origin", origin: originOf(app) };
  return method === "PUT" ? { ...origin, "content-type": "application/json", "x-amz-content-sha256": sha256(body ?? "") } : origin;
}

/** Every reply that is ours must forbid caching. */
async function read(response: Response) {
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  const text = await response.text();
  return { status: response.status, retryAfter: response.headers.get("retry-after"), body: text ? JSON.parse(text) : undefined };
}

/** A request as the app's page sends it, through the edge. `uri` is relative to the data path. */
async function call(app: string, uri: string, options: DataRequest & { who?: { sub: string; email: string }; on?: typeof site } = {}) {
  const { who = ada, on = site, method = "GET", body } = options;
  return read(await on.request(app, ROOT + uri, { cookie: session(app, who), ...options, headers: { ...fromBrowser(app, method, body), ...options.headers } }));
}

const put = (app: string, id: string, rev: number, data: unknown, options: Parameters<typeof call>[2] = {}) =>
  call(app, `tasks/${id}`, { method: "PUT", body: JSON.stringify({ rev, data }), ...options });
const del = (app: string, id: string, rev: number, options: Parameters<typeof call>[2] = {}) =>
  call(app, `tasks/${id}`, { method: "DELETE", query: { rev: String(rev) }, ...options });

const stored = async (app: string) => new Data({ db: env.db, table: DATA_TABLE }).status(app);
const nothingStored = { change: 0, records: 0, bytes: 0 };

const setWriters = (app: string, writers: "owner" | "everyone") => env.db.send(new UpdateCommand({
  TableName: "aeppchen", Key: { pk: `APP#${app}`, sk: "META" }, UpdateExpression: "SET dataWriters = :w", ExpressionAttributeValues: { ":w": writers },
}));

const assertError = (reply: { status: number; body: any }, status: number, error: string) => {
  assert.deepEqual({ status: reply.status, error: reply.body.error }, { status, error });
  assert.equal(typeof reply.body.message, "string");
};

describe("requests", () => {
  test("T-003 #1: create, check, read, list, change and delete give the stated status and fields", async () => {
    const app = await newApp(), id = randomUUID();

    const created = await put(app, id, 0, { title: "a" });
    assert.equal(created.status, 201);
    assert.deepEqual(Object.keys(created.body).sort(), ["changedAt", "changedBy", "createdAt", "createdBy", "data", "id", "rev"]);
    assert.deepEqual([created.body.id, created.body.rev, created.body.data, created.body.createdBy], [id, 1, { title: "a" }, ada.email]);

    assert.deepEqual(await call(app, ""), { status: 200, retryAfter: null, body: { change: 1, records: 1, bytes: 13, mayChange: true } });
    assert.deepEqual((await call(app, `tasks/${id}`)).body, created.body);
    assert.deepEqual((await call(app, "tasks")).body, { change: 1, records: [created.body], next: null });

    const changed = await put(app, id, 1, { title: "b" });
    assert.deepEqual([changed.status, changed.body.rev, changed.body.data], [200, 2, { title: "b" }]);

    assert.deepEqual(await del(app, id, 2), { status: 200, retryAfter: null, body: { id, deleted: true } });
  });

  test("T-003 #1: a list continues after the given ID", async () => {
    const app = await newApp();
    const [first, second] = [randomUUID(), randomUUID()].sort() as [string, string];
    await put(app, first, 0, {});
    await put(app, second, 0, {});

    const page = await call(app, "tasks", { query: { after: first } });

    assert.deepEqual(page.body.records.map((r: { id: string }) => r.id), [second]);
  });

  test("T-003 #1: a create repeated after a lost reply answers 200 with the stored record", async () => {
    const app = await newApp(), id = randomUUID();
    const created = await put(app, id, 0, { n: 1 });

    const again = await put(app, id, 0, { n: 1 });

    assert.deepEqual([again.status, again.body], [200, created.body]);
  });

  test("T-003 #1: a bad request is 400 invalid, and a delete without rev does not count as rev 0", async () => {
    const app = await newApp(), id = randomUUID();
    await put(app, id, 0, {});

    assertError(await call(app, `tasks/${id}`, { method: "PUT", body: "{not json" }), 400, "invalid");
    assertError(await call(app, `tasks/${id}`, { method: "PUT", body: "null" }), 400, "invalid");
    assertError(await call(app, `tasks/${id}`, { method: "PUT", body: JSON.stringify({ data: {} }) }), 400, "invalid");
    assertError(await call(app, `tasks/${id}`, { method: "PUT", body: JSON.stringify({ rev: "1", data: {} }) }), 400, "invalid");
    assertError(await put(app, id, 1, [1]), 400, "invalid");
    for (const query of [{}, { rev: "" }, { rev: "1.0" }, { rev: "x" }] as Record<string, string>[]) {
      assertError(await call(app, `tasks/${id}`, { method: "DELETE", query }), 400, "invalid");
    }
  });

  test("T-003 #1: a missing or deleted record is 404 not_found, as is any other address", async () => {
    const app = await newApp();

    assertError(await call(app, `tasks/${randomUUID()}`), 404, "not_found");
    assertError(await del(app, randomUUID(), 1), 404, "not_found");
    assertError(await call(app, "tasks/a/b"), 404, "not_found");
  });

  test("T-003 #1: conflict carries the current record, exists and deleted do not", async () => {
    const app = await newApp(), id = randomUUID();
    const created = await put(app, id, 0, { n: 1 });

    const conflict = await put(app, id, 7, { n: 2 });
    assertError(conflict, 409, "conflict");
    assert.deepEqual(conflict.body.current, created.body);
    assert.deepEqual((await del(app, id, 7)).body.current, created.body);

    const exists = await put(app, id, 0, { n: 2 });
    assertError(exists, 409, "exists");
    assert.equal(exists.body.current, undefined);

    await del(app, id, 1);
    assertError(await put(app, id, 0, { n: 1 }), 409, "deleted");
  });

  test("T-003 #1: a full app is 409 full, and a record over the limit 413 too_large", async () => {
    const app = await newApp();
    const small = env.dataSite({ recordsPerApp: 1, recordKilobytes: 1 });
    await put(app, randomUUID(), 0, {}, { on: small });

    assertError(await put(app, randomUUID(), 0, {}, { on: small }), 409, "full");
    assertError(await put(app, randomUUID(), 0, { s: "a".repeat(1024) }, { on: small }), 413, "too_large");
  });

  test("T-003 #1: any other method is 405 invalid", async () => {
    const app = await newApp();

    for (const [method, uri] of [["POST", `tasks/${randomUUID()}`], ["PATCH", "tasks"], ["OPTIONS", ""], ["PUT", "tasks"], ["DELETE", ""]] as const) {
      assertError(await call(app, uri, { method, body: method === "PUT" ? "{}" : undefined }), 405, "invalid");
    }
    const head = await site.request(app, ROOT, { method: "HEAD", cookie: session(app) });
    assert.equal(head.status, 405);
  });

  test("T-003 #1: too many requests are 429 with the seconds to wait", async () => {
    const app = await newApp();
    const strict = env.dataSite({ requestsPerMinute: 1 });
    mock.timers.enable({ apis: ["Date"], now: Math.floor(Date.now() / 60_000) * 60_000 + 1000 });
    await call(app, "", { on: strict });

    const refused = await call(app, "", { on: strict });

    assertError(refused, 429, "too_many_requests");
    assert.equal(refused.retryAfter, "59");
  });

  test("T-003 #1: writes count towards the lower limit for changes", async () => {
    const app = await newApp();
    const strict = env.dataSite({ changesPerMinute: 1 });
    mock.timers.enable({ apis: ["Date"], now: Math.floor(Date.now() / 60_000) * 60_000 + 1000 });
    await put(app, randomUUID(), 0, {}, { on: strict });

    assertError(await del(app, randomUUID(), 1, { on: strict }), 429, "too_many_requests");
    assert.equal((await call(app, "", { on: strict })).status, 200);
  });

  test("T-003 #1: saving that keeps colliding is 503 busy", async () => {
    const app = await newApp();
    env.dataHooks.before = (command) => {
      if (command instanceof TransactWriteCommand) throw transactionCancelled("TransactionConflict", "None");
    };

    assertError(await put(app, randomUUID(), 0, {}), 503, "busy");
  });

  test("T-003 #1: throttling that is left after the SDK's repeats is 503 busy", async () => {
    const app = await newApp();
    for (const name of ["ThrottlingException", "ProvisionedThroughputExceededException", "RequestLimitExceeded"]) {
      env.dataHooks.before = () => { throw Object.assign(new Error("slow down"), { name }); };

      assertError(await call(app, ""), 503, "busy");
    }
  });

  test("T-003 #1: a fault is 500 failed and says nothing about it", async () => {
    const app = await newApp();
    env.dataHooks.before = () => { throw new Error("secret-marker"); };

    const reply = await call(app, "");

    assertError(reply, 500, "failed");
    assert.doesNotMatch(JSON.stringify(reply.body), /secret-marker/);
  });

  test("T-003 #1: a PUT without the right body hash is refused like AWS does", async () => {
    const app = await newApp();
    const body = JSON.stringify({ rev: 0, data: {} });
    const { "x-amz-content-sha256": hash, ...headers } = fromBrowser(app, "PUT", body);

    const wrongHashes: Record<string, string>[] = [{}, { "x-amz-content-sha256": sha256("other") }];
    for (const extra of wrongHashes) {
      const reply = await site.request(app, `${ROOT}tasks/${randomUUID()}`, { method: "PUT", body, cookie: session(app), headers: { ...headers, ...extra } });
      assert.equal(reply.status, 403);
    }
    assert.deepEqual(await stored(app), nothingStored);
  });
});

describe("who may do what", () => {
  test("T-003 #2: no reply contains anyone's permanent ID", async () => {
    const app = await newApp(), id = randomUUID();
    await setWriters(app, "everyone");

    const replies = [
      await put(app, id, 0, { n: 1 }),
      await put(app, id, 0, { n: 1 }),
      await put(app, id, 1, { n: 2 }, { who: bob }),
      await put(app, id, 1, { n: 3 }),
      await call(app, ""),
      await call(app, "tasks", { who: bob }),
      await call(app, `tasks/${id}`, { who: bob }),
      await del(app, id, 2, { who: bob }),
    ];

    assert.doesNotMatch(JSON.stringify(replies), /oid-/);
  });

  test("T-003 #3: the owner can write, an invited person can read but gets 403, and mayChange says so", async () => {
    const app = await newApp(), id = randomUUID();
    await env.apps.setAccess(ada, app, "people", [bob.email]);
    assert.equal((await put(app, id, 0, { n: 1 })).status, 201);

    assertError(await put(app, randomUUID(), 0, {}, { who: bob }), 403, "not_allowed");
    assertError(await put(app, id, 1, {}, { who: bob }), 403, "not_allowed");
    assertError(await del(app, id, 1, { who: bob }), 403, "not_allowed");
    assert.deepEqual((await call(app, `tasks/${id}`, { who: bob })).body.data, { n: 1 });
    assert.equal((await call(app, "", { who: bob })).body.mayChange, false);
    assert.equal((await call(app, "")).body.mayChange, true);
    assert.equal((await stored(app)).change, 1);
  });

  test("T-003 #3: with dataWriters everyone the invited person can write", async () => {
    const app = await newApp(), id = randomUUID();
    await env.apps.setAccess(ada, app, "people", [bob.email]);
    await setWriters(app, "everyone");

    assert.equal((await put(app, id, 0, {}, { who: bob })).status, 201);
    assert.equal((await del(app, id, 1, { who: bob })).status, 200);
    assert.equal((await call(app, "", { who: bob })).body.mayChange, true);
  });

  test("T-003 #4: another person with the owner's email cannot write", async () => {
    const app = await newApp();
    const namesake = { sub: "oid-new-ada", email: ada.email };

    assertError(await put(app, randomUUID(), 0, {}, { who: namesake }), 403, "not_allowed");
    assert.equal((await call(app, "", { who: namesake })).body.mayChange, false);
    assert.deepEqual(await stored(app), nothingStored);
  });

  test("T-003 #5: without the edge, no, a forged or an exchange token is 401 and touches no table", async () => {
    const app = await newApp();
    const cookies = [
      undefined,
      "rubbish",
      viewerToken("another secret", "s2", app, 1, ada, 600),
      viewerToken(VIEWER_SECRET, "x2", app, 1, ada, 600),
      viewerToken(VIEWER_SECRET, "s2", app, 1, ada, -1),
    ];
    const paths = [`${ROOT}tasks/${randomUUID()}?rev=1`, "/", "/x%0ay", ROOT, `${ROOT}tasks`];
    const send = mock.method(env.db, "send");

    for (const cookie of cookies) {
      for (const path of paths) {
        for (const method of ["GET", "PUT", "DELETE", "POST", "OPTIONS", "HEAD"]) {
          const body = method === "PUT" ? JSON.stringify({ rev: 0, data: {} }) : undefined;
          const headers = { ...fromBrowser(app, method, body), ...(cookie && { cookie: `__Host-aeppchen=${cookie}` }) };
          const reply = await site.api.request(`https://fn.test${path}`, { method, body, headers });
          assert.equal(reply.status, 401, `${method} ${path}`); // a reply to HEAD has no body to check
        }
      }
    }
    assert.equal(send.mock.callCount(), 0);
  });

  test("T-003 #6: naming another app anywhere changes nothing", async () => {
    const [mine, other] = [await newApp(), await newApp()];
    const id = randomUUID();
    const elsewhere = { host: `${other}.apps.test`, "x-forwarded-host": `${other}.apps.test`, "x-aeppchen-app": other };
    const headers = { ...fromBrowser(mine, "PUT"), ...elsewhere, cookie: `__Host-aeppchen=${session(mine)}` };

    const reply = await site.api.request(`https://${other}.apps.test${ROOT}tasks/${id}?app=${other}`, {
      method: "PUT", headers, body: JSON.stringify({ rev: 0, data: {}, app: other }),
    });

    assert.equal(reply.status, 201);
    assert.equal((await stored(mine)).records, 1);
    assert.deepEqual(await stored(other), nothingStored);
  });

  test("T-003 #7: PUT and DELETE from any other origin are 403 and change nothing", async () => {
    const app = await newApp(), sibling = await newApp(), id = randomUUID();
    await put(app, id, 0, {});
    const before = await stored(app);
    const origins = [originOf(sibling), "null", undefined, `http://${app}.apps.test`, `${originOf(app)}.evil.example`, originOf(app).toUpperCase()];

    for (const origin of origins) {
      for (const method of ["PUT", "DELETE"]) {
        const body = method === "PUT" ? JSON.stringify({ rev: 1, data: { n: 2 } }) : undefined;
        const { origin: _, "sec-fetch-site": __, ...headers } = fromBrowser(app, method, body);
        const reply = await site.request(app, `${ROOT}tasks/${id}`, {
          method, body, query: { rev: "1" }, cookie: session(app), headers: { ...headers, ...(origin !== undefined && { origin }) },
        });
        assertError(await read(reply), 403, "wrong_origin");
      }
    }
    assert.deepEqual(await stored(app), before);
  });

  test("T-003 #7: a request from the same site or another one is 403, whatever it is", async () => {
    const app = await newApp(), id = randomUUID();
    await put(app, id, 0, {});
    const before = await stored(app);

    for (const from of ["same-site", "cross-site", "none"]) {
      const headers = { "sec-fetch-site": from };
      assertError(await call(app, "", { headers }), 403, "wrong_origin");
      assertError(await put(app, id, 1, { n: 2 }, { headers }), 403, "wrong_origin");
      assertError(await del(app, id, 1, { headers }), 403, "wrong_origin");
    }
    assert.deepEqual(await stored(app), before);
  });

  test("T-003 #7: nothing is read or counted for a request from elsewhere", async () => {
    const app = await newApp();
    const cookie = `__Host-aeppchen=${session(app)}`;
    const elsewhere: [string, Record<string, string>][] = [
      ["GET", { "sec-fetch-site": "same-site" }],
      ["PUT", { "content-type": "application/json", origin: originOf("sibling") }],
      ["DELETE", {}],
    ];
    const send = mock.method(env.db, "send");

    for (const [method, headers] of elsewhere) {
      const body = method === "PUT" ? JSON.stringify({ rev: 0, data: {} }) : undefined;
      const reply = await site.api.request(`https://fn.test${ROOT}tasks/${randomUUID()}?rev=1`, { method, body, headers: { ...headers, cookie } });
      assertError(await read(reply), 403, "wrong_origin");
    }
    assert.equal(send.mock.callCount(), 0);
  });

  test("T-003 #8: an app that is marked as erased is 401 whether or not it is offline", async () => {
    const app = await newApp();
    await env.db.send(new UpdateCommand({
      TableName: "aeppchen", Key: { pk: `APP#${app}`, sk: "META" }, UpdateExpression: "SET deleted = :d",
      ExpressionAttributeValues: { ":d": { at: "2026-01-01", erased: true } },
    }));

    assertError(await call(app, ""), 401, "signed_out");
  });

  test("T-003 #7: PUT as text/plain is 415", async () => {
    const app = await newApp();

    assertError(await put(app, randomUUID(), 0, {}, { headers: { "content-type": "text/plain" } }), 415, "invalid");
    assert.deepEqual(await stored(app), nothingStored);
  });

  const endings: [string, (app: string) => Promise<unknown>][] = [
    ["setAccess", (app) => env.apps.setAccess(ada, app, "people", [bob.email])],
    ["takeOffline", (app) => env.apps.takeOffline(ada, app)],
    ["delete", (app) => env.apps.delete(ada, app)],
    ["a change of owner", async (app) => {
      await env.apps.remember(bob);
      await env.apps.adminChangeOwner(ada, app, (await env.apps.adminDetails(app))!.app.rev, bob.email);
    }],
  ];
  for (const [name, end] of endings) {
    test(`T-003 #8: after ${name}, a session from before is 401 even while the edge has the old epoch`, async () => {
      const app = await newApp(), id = randomUUID();
      await put(app, id, 0, {});
      const cookie = session(app), atTheEdge = env.kv.get(`app:${app}`)!;

      await end(app);
      env.kv.set(`app:${app}`, atTheEdge);

      assertError(await call(app, `tasks/${id}`, { cookie }), 401, "signed_out");
      assertError(await put(app, id, 1, { n: 2 }, { cookie }), 401, "signed_out");
      assertError(await del(app, id, 1, { cookie }), 401, "signed_out");
      assert.equal((await stored(app)).change, 1);
    });
  }

  test("T-003 #8: an app that is offline, erased or unknown is 401 even with the current epoch", async () => {
    const offline = await newApp(), erased = await newApp();
    await env.apps.takeOffline(ada, offline);
    await env.apps.adminDeleteNow(ada, erased, (await env.apps.adminDetails(erased))!.app.rev);

    assertError(await call(offline, ""), 401, "signed_out");
    assertError(await call(erased, ""), 401, "signed_out");
    env.kv.set("app:never-made", "none 1");
    assertError(await call("never-made", ""), 401, "signed_out");
  });

  test("T-003 #8: an app waiting to be erased is 401 whether or not it is marked offline", async () => {
    const app = await newApp();
    await env.db.send(new UpdateCommand({
      TableName: "aeppchen", Key: { pk: `APP#${app}`, sk: "META" }, UpdateExpression: "SET deleteAfter = :d", ExpressionAttributeValues: { ":d": "2099-01-01" },
    }));

    assertError(await call(app, ""), 401, "signed_out");
  });

  test("T-003 #9: names, times and revisions in the body do not set the record's own", async () => {
    const app = await newApp(), id = randomUUID();
    const claims = { createdBy: "mallory", changedBy: "mallory", createdAt: "1999", changedAt: "1999", rev: 99, id: "other" };
    const body = JSON.stringify({ ...claims, rev: 0, data: claims });

    const { body: record } = await call(app, `tasks/${id}`, { method: "PUT", body });

    assert.deepEqual([record.id, record.rev, record.createdBy, record.changedBy], [id, 1, ada.email, ada.email]);
    assert.notEqual(record.createdAt, "1999");
    assert.notEqual(record.changedAt, "1999");
    assert.deepEqual(record.data, claims);
  });

  test("T-003 #10: a wrong cursor, ID or collection is 400", async () => {
    const app = await newApp();

    for (const after of ["", "x", "../x", "REC#", randomUUID().toUpperCase()]) {
      assertError(await call(app, "tasks", { query: { after } }), 400, "invalid");
    }
    for (const collection of ["REC%23", "Tasks", "%23"]) {
      assertError(await call(app, collection), 400, "invalid");
      assertError(await call(app, `${collection}/${randomUUID()}`, { method: "PUT", body: `{"rev":0,"data":{}}` }), 400, "invalid");
    }
    for (const id of ["REC%23", "%23", "x", randomUUID().toUpperCase()]) {
      assertError(await call(app, `tasks/${id}`), 400, "invalid");
      assertError(await call(app, `tasks/${id}`, { method: "DELETE", query: { rev: "1" } }), 400, "invalid");
    }
  });

  test("T-003 #10: ../x is 400 at the API itself, which the edge already refuses", async () => {
    const app = await newApp();
    const headers = { cookie: `__Host-aeppchen=${session(app)}` };

    const reply = await site.api.request(`https://fn.test${ROOT}..%2Fx/${randomUUID()}`, { headers });

    assertError(await read(reply), 400, "invalid");
    assert.equal((await site.request(app, `${ROOT}..%2Fx`, { cookie: session(app) })).status, 404);
  });

  test("T-003 #10: very deeply nested JSON is 400", async () => {
    const app = await newApp();
    const deep = "[".repeat(100_000) + "]".repeat(100_000);

    assertError(await call(app, `tasks/${randomUUID()}`, { method: "PUT", body: `{"rev":0,"data":{"a":${deep}}}` }), 400, "invalid");
    assertError(await call(app, `tasks/${randomUUID()}`, { method: "PUT", body: `{"rev":0,"data":${"[".repeat(100_000)}` }), 400, "invalid");
    assert.deepEqual(await stored(app), nothingStored);
  });

  test("T-003 #10: a body over 6 times the record limit plus 1 KB is 413 without being parsed", async () => {
    const app = await newApp();
    const small = env.dataSite({ recordKilobytes: 1 });
    const body = `{"rev":0,"data":{}}`;
    const send = (text: string) => call(app, `tasks/${randomUUID()}`, { on: small, method: "PUT", body: text });

    assert.equal((await send(body.padEnd(7 * 1024))).status, 201);
    assertError(await send(body.padEnd(7 * 1024 + 1)), 413, "too_large");
    assertError(await send("{not json".padEnd(7 * 1024 + 1)), 413, "too_large");
    assert.equal((await stored(app)).records, 1);
  });

  test("T-003 #7: PUT needs application/json, not merely something other than text/plain", async () => {
    const app = await newApp();

    for (const type of ["", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "application/jsonp"]) {
      assertError(await put(app, randomUUID(), 0, {}, { headers: { "content-type": type } }), 415, "invalid");
    }
    assert.deepEqual(await stored(app), nothingStored);
    assert.equal((await put(app, randomUUID(), 0, {}, { headers: { "content-type": "Application/JSON; charset=utf-8" } })).status, 201);
  });

  test("T-003 #10: the body limit counts bytes, not characters", async () => {
    const app = await newApp();
    const small = env.dataSite({ recordKilobytes: 1 });
    const body = JSON.stringify({ rev: 0, data: {}, padding: "é".repeat(4000) }); // about 4,000 characters, 8,000 bytes

    assertError(await call(app, `tasks/${randomUUID()}`, { on: small, method: "PUT", body }), 413, "too_large");
    assert.deepEqual(await stored(app), nothingStored);
  });

  test("T-003 #1: one person's request limit does not stop another person, or the same person in another app", async () => {
    const app = await newApp(), other = await newApp();
    const strict = env.dataSite({ requestsPerMinute: 1 });
    mock.timers.enable({ apis: ["Date"], now: Math.floor(Date.now() / 60_000) * 60_000 + 1000 });
    await call(app, "", { on: strict });
    assertError(await call(app, "", { on: strict }), 429, "too_many_requests");

    assert.equal((await call(app, "", { on: strict, who: bob })).status, 200);
    assert.equal((await call(other, "", { on: strict })).status, 200);
  });

  test("T-003 #8: the session's epoch has to be the app's, not merely not older", async () => {
    const app = await newApp();
    const next = epochOf(app) + 1;
    env.kv.set(`app:${app}`, `${env.kv.get(`app:${app}`)!.split(" ")[0]} ${next}`);

    assertError(await call(app, "", { cookie: session(app, ada, next) }), 401, "signed_out");
  });

  test("T-003 #8: the app is read strongly consistent, and only the fields that decide", async () => {
    const app = await newApp();
    const send = mock.method(env.db, "send");

    await call(app, "");

    const reads = send.mock.calls.map((c) => c.arguments[0] as unknown)
      .filter((c): c is GetCommand => c instanceof GetCommand && c.input.TableName === "aeppchen");
    assert.equal(reads.length, 1);
    const { ConsistentRead, ProjectionExpression, ExpressionAttributeNames } = reads[0]!.input;
    assert.equal(ConsistentRead, true);
    const fields = ProjectionExpression!.split(", ").map((path) => path.split(".").map((part) => ExpressionAttributeNames![part]).join("."));
    assert.deepEqual(fields.sort(), ["dataWriters", "deleteAfter", "deleted", "epoch", "offline", "owner.sub"]);
  });

  /** Makes the next write collide once, after `meanwhile` has happened. */
  const collideOnce = (meanwhile: () => Promise<unknown>) => {
    env.dataHooks.before = async (command) => {
      if (!(command instanceof TransactWriteCommand)) return;
      env.dataHooks.before = undefined;
      await meanwhile();
      throw transactionCancelled("TransactionConflict", "None");
    };
  };

  test("T-003 #14: a write that is repeated while access holds is stored", async () => {
    const app = await newApp();
    collideOnce(async () => {});

    assert.equal((await put(app, randomUUID(), 0, {})).status, 201);
  });

  test("T-003 #14: if access ends while a write is repeated, it is 401 and nothing is stored", async () => {
    const app = await newApp();
    collideOnce(() => env.apps.takeOffline(ada, app));

    assertError(await put(app, randomUUID(), 0, {}), 401, "signed_out");
    assert.deepEqual(await stored(app), nothingStored);
  });

  test("T-003 #14: if the right to change is taken back while a write is repeated, it is 403 and nothing changes", async () => {
    const app = await newApp(), id = randomUUID();
    await setWriters(app, "everyone");
    await put(app, id, 0, {});

    collideOnce(() => setWriters(app, "owner"));
    assertError(await put(app, randomUUID(), 0, {}, { who: bob }), 403, "not_allowed");
    await setWriters(app, "everyone");
    collideOnce(() => setWriters(app, "owner"));
    assertError(await del(app, id, 1, { who: bob }), 403, "not_allowed");

    assert.equal((await stored(app)).change, 1);
  });

  /** Runs `first` before the app is read. It gets the signal that the read was given. */
  const beforeReadingTheApp = (first: (signal?: AbortSignal) => Promise<unknown>) => {
    const send = env.db.send.bind(env.db) as (command: unknown, options?: unknown) => Promise<any>;
    mock.method(env.db, "send", async (command: unknown, options?: { abortSignal?: AbortSignal }) => {
      if (command instanceof GetCommand && command.input.TableName === "aeppchen") await first(options?.abortSignal);
      return send(command, options);
    });
  };

  test("T-003 #14: a read of the app that takes too long is cut off with 503", async () => {
    const app = await newApp();
    beforeReadingTheApp(async (signal) => {
      await sleep(3000, undefined, { signal });
      throw new Error("the read was not cut off");
    });

    assertError(await put(app, randomUUID(), 0, {}), 503, "busy");
  });

  test("T-003 #14: the two seconds for a write cover reading the app and storing together", async () => {
    const app = await newApp();
    beforeReadingTheApp(() => sleep(1200));
    env.dataHooks.before = async (command) => {
      if (command instanceof TransactWriteCommand) await sleep(1200);
    };

    assertError(await put(app, randomUUID(), 0, {}), 503, "busy");
    mock.restoreAll();
    assert.deepEqual(await stored(app), nothingStored);
  });
});
