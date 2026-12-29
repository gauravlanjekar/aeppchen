import assert from "node:assert/strict";
import { contentType } from "../src/aws.ts";
import { after, before, mock, test } from "node:test";
import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { dataWriters, fileKey, type FileInput, type User } from "../src/apps.ts";
import { sha256 } from "../src/tokens.ts";
import { start } from "./setup.ts";

const olivia: User = { sub: "oid-olivia", email: "olivia@example.com", guest: false };
const asha: User = { sub: "oid-asha", email: "asha@example.com", guest: false };
const ben: User = { sub: "oid-ben", email: "ben@example.com", guest: false };
const file = (path: string, text: string): FileInput => ({ path, body: Buffer.from(text) });
const index = (text = "hello") => [file("index.html", text)];

let env: Awaited<ReturnType<typeof start>>;
before(async () => { env = await start(); });
after(() => env.stop());

test("deploy reports what is live, and changes must start from it", async () => {
  const one = await env.apps.deploy(olivia, "sales", index("one"));
  assert.equal(one.app.live, one.version.version);
  assert.equal(one.version.files[0]!.sha256, sha256("one"));
  assert.equal(env.kv.get("app:sales"), `${one.app.live} 1`);

  await assert.rejects(env.apps.deploy(olivia, "sales", index("blind")), /based on an unknown version/);
  const two = await env.apps.deploy(olivia, "sales", index("two"), one.app.live);
  await assert.rejects(env.apps.deploy(olivia, "sales", index("stale"), one.app.live), /The live version is/);

  await env.apps.rollback(olivia, "sales", one.version.version);
  // A mistake Claude nearly made in an early test: editing a local copy that a rollback had made out of date.
  await assert.rejects(env.apps.deploy(olivia, "sales", index("stale"), two.version.version), /The live version is/);
  assert.equal(Buffer.from((await env.apps.source(olivia, "sales", undefined, "index.html")).body!).toString(), "one");
});

test("of several simultaneous deploys, exactly one wins and the edge agrees with it", async () => {
  const { app } = await env.apps.deploy(olivia, "race", index("0"));
  const results = await Promise.allSettled([1, 2, 3, 4].map((n) => env.apps.deploy(olivia, "race", index(String(n)), app.live)));
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(env.kv.get("app:race")!.split(" ")[0], (await env.apps.details(olivia, "race")).app.live);
});

test("simultaneous first deploys cannot both take a name", async () => {
  const results = await Promise.allSettled([olivia, asha, ben].map((u) => env.apps.deploy(u, "popular", index())));
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
});

test("a large app arrives in parts and is then frozen", async () => {
  const { version } = await env.apps.addFiles(olivia, "parts", [file("data.json", "1")]);
  await assert.rejects(env.apps.publish(olivia, "parts", version), /index.html is required/);
  await env.apps.addFiles(olivia, "parts", index(), version);
  await env.apps.addFiles(olivia, "parts", index(), version); // the same content again is a safe retry
  await assert.rejects(env.apps.addFiles(olivia, "parts", index("other"), version), /already sent with other content/);

  env.objects.delete(fileKey("parts", version, "data.json"));
  await assert.rejects(env.apps.publish(olivia, "parts", version), /did not arrive.*data.json/);
  await env.apps.addFiles(olivia, "parts", [file("data.json", "1")], version);
  await env.apps.publish(olivia, "parts", version);
  await assert.rejects(env.apps.addFiles(olivia, "parts", [file("late.js", "x")], version), /cannot change/);
});

test("publishing again repairs a failed update at the edge", async () => {
  const update = env.edge.update;
  env.edge.update = async () => { throw new Error("CloudFront is down"); };
  const { version } = await env.apps.addFiles(olivia, "repair", index());
  await assert.rejects(env.apps.publish(olivia, "repair", version), /NOT taken effect/);
  env.edge.update = update;
  await env.apps.publish(olivia, "repair", version);
  assert.equal(env.kv.get("app:repair"), `${version} 1`);
});

test("rollback refuses drafts", async () => {
  await env.apps.deploy(olivia, "drafts", index());
  const { version } = await env.apps.addFiles(olivia, "drafts", index("draft"));
  await assert.rejects(env.apps.rollback(olivia, "drafts", version), /never published/);
});

test("only the owner can read or change an app", async () => {
  const { app } = await env.apps.deploy(olivia, "mine", index());
  await env.apps.setAccess(olivia, "mine", "company", [], (await env.apps.details(olivia, "mine")).app.rev);
  const v = app.live!;
  const attempts = {
    addFiles: () => env.apps.addFiles(ben, "mine", index()), addToVersion: () => env.apps.addFiles(ben, "mine", index(), v),
    publish: () => env.apps.publish(ben, "mine", v, v), deploy: () => env.apps.deploy(ben, "mine", index(), v),
    rollback: () => env.apps.rollback(ben, "mine", v), details: () => env.apps.details(ben, "mine"),
    source: () => env.apps.source(ben, "mine"), takeOffline: () => env.apps.takeOffline(ben, "mine"),
    bringOnline: () => env.apps.bringOnline(ben, "mine"), delete: () => env.apps.delete(ben, "mine"), erase: () => env.apps.eraseVersion(ben, "mine", v), setAccess: () => env.apps.setAccess(ben, "mine", "private", []),
  };
  for (const [name, attempt] of Object.entries(attempts)) await assert.rejects(attempt, /do not own|belongs to someone else/, name);
  assert.deepEqual(await env.apps.list(ben), []);
  assert.ok((await env.apps.list(olivia)).some((a) => a.name === "mine"));
});

test("an invitation belongs to the first person who uses it, not to the name", async () => {
  await env.apps.deploy(olivia, "invite", index());
  await env.apps.setAccess(olivia, "invite", "people", ["Asha@Example.com"]);
  assert.equal(await env.apps.open(ben, "invite"), null);
  assert.ok(await env.apps.open(asha, "invite"));
  const newcomer = { sub: "oid-someone-new", email: asha.email, guest: false }; // the company gave the name to someone else
  assert.equal(await env.apps.open(newcomer, "invite"), null);
  assert.ok(await env.apps.open({ ...asha, email: "asha.married@example.com" }, "invite"), "renamed, but the same person");

  await env.apps.setAccess(olivia, "invite", "people", [asha.email, ben.email]);
  assert.equal(await env.apps.open(newcomer, "invite"), null, "still bound after editing the list");
  const both = await Promise.all([env.apps.open(asha, "invite"), env.apps.open(ben, "invite")]);
  assert.ok(both.every(Boolean));
});

test("an unused invitation expires after 30 days, and setting the list again renews it", async () => {
  await env.apps.deploy(olivia, "expiring", index());
  await env.apps.setAccess(olivia, "expiring", "people", [asha.email, ben.email]);
  assert.ok(await env.apps.open(asha, "expiring"));
  const start = Date.now();
  mock.timers.enable({ apis: ["Date"], now: start + 31 * 24 * 3600_000 });
  try {
    assert.ok(await env.apps.open(asha, "expiring"), "used invitations do not expire");
    assert.equal(await env.apps.open(ben, "expiring"), null);
    await env.apps.setAccess(olivia, "expiring", "people", [asha.email, ben.email]);
    assert.ok(await env.apps.open(ben, "expiring"));
  } finally {
    mock.timers.reset();
  }
});

const ada: User = { sub: "oid-ada", email: "ada@example.com", guest: false };
const revOf = async (name: string) => (await env.apps.adminDetails(name))!.app.rev;
const stored = (name: string) => [...env.objects.keys()].filter((k) => k.startsWith(`apps/${name}/`)).length;
const inDays = async (days: number, work: () => Promise<void>) => {
  mock.timers.enable({ apis: ["Date"], now: Date.now() + days * 24 * 3600_000 });
  try { await work(); } finally { mock.timers.reset(); }
};

test("a deleted app can be brought back for 30 days and is then erased for good", async () => {
  await env.apps.deploy(olivia, "leaving", index());
  await env.apps.deploy(olivia, "leaving-2", index()); // must survive: its name starts the same
  await env.apps.delete(olivia, "leaving");
  await assert.rejects(env.apps.open(olivia, "leaving"), /taken offline by its owner/);
  await assert.rejects(env.apps.deploy(olivia, "leaving", index("x")), /Bring it back online first/);

  await inDays(29, () => env.apps.cleanUp());
  assert.equal(stored("leaving"), 1);
  await env.apps.bringOnline(olivia, "leaving");
  await inDays(31, () => env.apps.cleanUp());
  assert.ok(await env.apps.open(olivia, "leaving"), "bringing it back cancelled the deletion");

  await env.apps.delete(olivia, "leaving");
  await inDays(31, () => env.apps.cleanUp());
  assert.deepEqual([stored("leaving"), stored("leaving-2")], [0, 1]);
  assert.equal(await env.apps.open(olivia, "leaving"), null);
  assert.ok(!(await env.apps.list(olivia)).some((a) => a.name === "leaving"));
  await assert.rejects(env.apps.bringOnline(olivia, "leaving"), /do not own/);
  for (const user of [olivia, ben]) await assert.rejects(env.apps.deploy(user, "leaving", index()), /used before/);
  const { events } = (await env.apps.adminDetails("leaving"))!;
  assert.deepEqual(events.map((e) => e.action), ["erase", "delete", "bring_online", "delete", "publish", "create"]);
});

test("the owner cannot undo what an admin did", async () => {
  const { app } = await env.apps.deploy(olivia, "blocked", index());
  await env.apps.adminTakeOffline(ada, "blocked", await revOf("blocked"));
  await assert.rejects(env.apps.open(olivia, "blocked"), /by an admin/);
  for (const attempt of [env.apps.bringOnline, env.apps.takeOffline, env.apps.delete]) {
    await assert.rejects(attempt.call(env.apps, olivia, "blocked"), /Only an admin/);
  }
  await env.apps.deploy(olivia, "blocked", index("fixed"), app.live); // may prepare a fix
  await assert.rejects(env.apps.open(olivia, "blocked"), /by an admin/, "which does not bring it back");
  await env.apps.adminBringOnline(ada, "blocked", await revOf("blocked"));
  assert.ok(await env.apps.open(olivia, "blocked"));
  await assert.rejects(env.apps.adminDeleteNow(ada, "blocked", app.rev), /changed this app at the same time/, "an old page");
});

test("deleting now erases everything, and continues after an interruption", async () => {
  const { version } = await env.apps.deploy(olivia, "leak", index("salaries"));
  await env.apps.addFiles(olivia, "leak", index("draft"));
  const erase = env.files.erase;
  env.files.erase = async () => { throw new Error("S3 is down"); };
  try {
    await assert.rejects(env.apps.adminDeleteNow(ada, "leak", await revOf("leak")), /S3 is down/);
    assert.equal(await env.apps.open(olivia, "leak"), null, "closed at once all the same");
  } finally {
    env.files.erase = erase;
  }
  assert.equal(stored("leak"), 2);
  await env.apps.cleanUp();
  assert.equal(stored("leak"), 0);
  const { Item } = await env.db.send(new GetCommand({ TableName: "aeppchen", Key: { pk: "APP#leak", sk: `VERSION#${version.version}` } }));
  assert.deepEqual([Item!.status, Item!.files], ["erased", []], "file names are gone too");
});

test("an erased version cannot come back, and the live one cannot be erased", async () => {
  const one = await env.apps.deploy(olivia, "history", index("one"));
  const v1 = one.version.version;
  await assert.rejects(env.apps.eraseVersion(olivia, "history", v1), /is live/);
  await env.apps.deploy(olivia, "history", index("two"), v1);
  await env.apps.eraseVersion(olivia, "history", v1);
  assert.equal(stored("history"), 1);
  await assert.rejects(env.apps.rollback(olivia, "history", v1), /was erased/);
  await assert.rejects(env.apps.publish(olivia, "history", v1), /was erased/);
  await assert.rejects(env.apps.source(olivia, "history", v1), /was erased/);
});

test("erasing a version while rolling back to it never leaves it live without files", async () => {
  for (let i = 0; i < 15; i++) {
    const name = `overlap-${i}`;
    const v1 = (await env.apps.deploy(olivia, name, index("one"))).version.version;
    await env.apps.deploy(olivia, name, index("two"), v1);
    await Promise.allSettled([env.apps.rollback(olivia, name, v1), env.apps.eraseVersion(olivia, name, v1)]);
    const { app } = await env.apps.details(olivia, name);
    assert.ok(env.objects.has(fileKey(name, app.live!, "index.html")), name);
  }
});

test("an admin can give an app to someone who has signed in before", async () => {
  await env.apps.deploy(olivia, "handover", index());
  const change = async (to: string) => env.apps.adminChangeOwner(ada, "handover", await revOf("handover"), to);
  await assert.rejects(change("zoe@example.com"), /has not signed in/);
  await env.apps.remember({ sub: "oid-guest", email: "guest@example.com", guest: true });
  await assert.rejects(change("guest@example.com"), /guests cannot own/);
  await env.apps.remember(ben);
  await change("Ben@example.com");
  assert.equal(await env.apps.open(olivia, "handover"), null);
  assert.ok(await env.apps.open(ben, "handover"));
  await assert.rejects(env.apps.details(olivia, "handover"), /do not own/);
  assert.ok((await env.apps.list(ben)).some((a) => a.name === "handover"));
});

test("guests cannot create or manage apps", async () => {
  const guest = { ...olivia, guest: true };
  await env.apps.deploy(olivia, "was-hers", index());
  await assert.rejects(env.apps.deploy(guest, "guest-app", index()), /Guests/);
  await assert.rejects(env.apps.source(guest, "was-hers"), /Guests/);
});

const metaOf = async (name: string) => (await env.apps.details(olivia, name)).app;

test("T-004 #1: letting everyone change data needs the click, going back does not, and sessions go on", async () => {
  await env.apps.deploy(olivia, "writers", index());
  await assert.rejects(env.apps.setDataAccess(olivia, "writers", "everyone"), /Only the owner can let everyone/);
  const before = await metaOf("writers");
  assert.equal(dataWriters(before), "owner");

  await env.apps.setDataAccess(olivia, "writers", "everyone", before.rev);
  assert.equal(dataWriters(await metaOf("writers")), "everyone");
  await env.apps.setDataAccess(olivia, "writers", "owner");

  const after = await metaOf("writers");
  assert.deepEqual([dataWriters(after), after.epoch], ["owner", before.epoch]);
});

test("T-004 #2: nobody but the owner of an existing app can choose who changes its data", async () => {
  await env.apps.deploy(olivia, "not-yours", index());
  await assert.rejects(env.apps.setDataAccess(ben, "not-yours", "owner"), /do not own/);
  await assert.rejects(env.apps.setDataAccess({ ...olivia, guest: true }, "not-yours", "owner"), /Guests/);
  await env.apps.delete(olivia, "not-yours");
  await assert.rejects(env.apps.setDataAccess(olivia, "not-yours", "owner"), /is deleted/);
  await env.apps.adminDeleteNow(asha, "not-yours", (await metaOf("not-yours")).rev);
  await assert.rejects(env.apps.setDataAccess(olivia, "not-yours", "owner"), /do not own/);
});

test("T-004 #3: apps without the setting say owner, and changing who can open them leaves it alone", async () => {
  await env.apps.deploy(olivia, "unset", index());
  const stored = await env.db.send(new GetCommand({ TableName: "aeppchen", Key: { pk: "APP#unset", sk: "META" } }));
  assert.equal(stored.Item!.dataWriters, undefined, "like an app from before the setting existed");
  assert.equal(dataWriters(await metaOf("unset")), "owner");

  await env.apps.setDataAccess(olivia, "unset", "everyone", (await metaOf("unset")).rev);
  await env.apps.setAccess(olivia, "unset", "people", ["ben@example.com"]);
  await env.apps.setAccess(olivia, "unset", "private", []);
  assert.equal(dataWriters(await metaOf("unset")), "everyone");
});

test("T-004 #3: a new owner starts with only themselves changing data", async () => {
  await env.apps.deploy(olivia, "new-hands", index());
  await env.apps.setDataAccess(olivia, "new-hands", "everyone", (await metaOf("new-hands")).rev);
  await env.apps.remember(ben);
  const app = await env.apps.adminChangeOwner(asha, "new-hands", (await metaOf("new-hands")).rev, ben.email);
  assert.equal(dataWriters(app), "owner");
  assert.equal(dataWriters((await env.apps.details(ben, "new-hands")).app), "owner");
});

test("reserved and malformed names are refused", async () => {
  for (const name of ["www", "login", "a", "Bad", "ends-", "1st", "a.b", "x".repeat(32)]) {
    await assert.rejects(env.apps.deploy(olivia, name, index()), /not available/, name);
  }
});

test("files with an unknown ending are plain downloads", () => {
  for (const path of ["a.constructor", "b.exe", "c"]) assert.equal(contentType(path), "application/octet-stream");
  assert.equal(contentType("INDEX.HTML"), "text/html; charset=utf-8");
});
