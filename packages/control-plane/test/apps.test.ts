import assert from "node:assert/strict";
import { contentType } from "../src/aws.ts";
import { after, afterEach, before, mock, test } from "node:test";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { DeleteCommand, GetCommand, PutCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { dataWriters, fileKey, type FileInput, type User } from "../src/apps.ts";
import { Data } from "../src/data.ts";
import { sha256 } from "../src/tokens.ts";
import { DATA_TABLE, start } from "./setup.ts";

const olivia: User = { sub: "oid-olivia", email: "olivia@example.com", guest: false };
const asha: User = { sub: "oid-asha", email: "asha@example.com", guest: false };
const ben: User = { sub: "oid-ben", email: "ben@example.com", guest: false };
const file = (path: string, text: string): FileInput => ({ path, body: Buffer.from(text) });
const index = (text = "hello") => [file("index.html", text)];

let env: Awaited<ReturnType<typeof start>>;
before(async () => { env = await start(); });
after(() => env.stop());
afterEach(() => { env.dataHooks.before = undefined; });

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

test("a deleted app can be brought back for 23 days and is then erased for good", async () => {
  await env.apps.deploy(olivia, "leaving", index());
  await env.apps.deploy(olivia, "leaving-2", index()); // must survive: its name starts the same
  await env.apps.delete(olivia, "leaving");
  await assert.rejects(env.apps.open(olivia, "leaving"), /taken offline by its owner/);
  await assert.rejects(env.apps.deploy(olivia, "leaving", index("x")), /Bring it back online first/);

  await inDays(22, () => env.apps.cleanUp());
  assert.equal(stored("leaving"), 1);
  await env.apps.bringOnline(olivia, "leaving");
  await inDays(24, () => env.apps.cleanUp());
  assert.ok(await env.apps.open(olivia, "leaving"), "bringing it back cancelled the deletion");

  await env.apps.delete(olivia, "leaving");
  await inDays(24, () => env.apps.cleanUp());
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

// ---- Shared data of deleted apps ----

/** Waits the full time after closing, unlike the one behind `env.apps`. */
const waitingData = () => new Data({ db: env.db, table: DATA_TABLE });
const addRecord = (app: string) => waitingData().save(app, "tasks", randomUUID(), { rev: 0, data: { n: 1 } }, olivia,
  { signal: new AbortController().signal, check: async () => {} });
const withRecords = async (name: string, records = 2) => {
  await env.apps.deploy(olivia, name, index());
  for (let i = 0; i < records; i++) await addRecord(name);
  return name;
};
const recordsOf = async (name: string) => (await env.db.send(new QueryCommand({
  TableName: DATA_TABLE, KeyConditionExpression: "pk = :pk AND begins_with(sk, :r)", ExpressionAttributeValues: { ":pk": `APP#${name}`, ":r": "REC#" },
}))).Items!.length;
const erasedMark = async (name: string) => (await env.apps.adminDetails(name))!.app.deleted?.erased;
const setEraseDate = (name: string, time: number) => env.db.send(new UpdateCommand({
  TableName: "aeppchen", Key: { pk: `APP#${name}`, sk: "META" },
  UpdateExpression: "SET deleteAfter = :time", ExpressionAttributeValues: { ":time": new Date(time).toISOString() },
}));
/** Deleted, and due without waiting. */
const deletedAndDue = async (name: string) => {
  await env.apps.delete(olivia, name);
  await setEraseDate(name, Date.now());
};
const deleteNow = async (apps: typeof env.apps, name: string) => apps.adminDeleteNow(ada, name, await revOf(name));
const failDeletesOf = (name: string) => {
  env.dataHooks.before = (command) => {
    if (command instanceof DeleteCommand && command.input.Key!.pk === `APP#${name}`) throw Object.assign(new Error("secret text"), { name: "Unavailable" });
  };
};
const slowDeletes = () => { env.dataHooks.before = async (command) => { if (command instanceof DeleteCommand) await sleep(600); }; };
const both = <T>(names: string[], read: (name: string) => Promise<T>) => Promise.all(names.map(read));

test("T-008 #5: a deleted app comes back with its data until day 23, and after that only its records are gone", async () => {
  const name = await withRecords("data-undo");
  const other = await withRecords("data-undo-2");
  await env.apps.delete(olivia, name);
  await inDays(22.9, () => env.apps.cleanUp());
  await env.apps.bringOnline(olivia, name);
  assert.equal(await recordsOf(name), 2);
  await addRecord(name); // the data was not closed

  await env.apps.delete(olivia, name);
  await inDays(23.1, () => env.apps.cleanUp());

  assert.deepEqual([await recordsOf(name), await recordsOf(other), await erasedMark(name)], [0, 2, true]);
});

test("T-008 #6: 'Delete now' erases the data at once, and marks the app erased only when that is certain", async () => {
  const name = await withRecords("data-now");
  const apps = env.appsWith({ data: waitingData() });

  await deleteNow(apps, name);

  assert.deepEqual([await recordsOf(name), await erasedMark(name)], [0, false]);
  await inDays(1 / 24 / 60, () => apps.cleanUp());
  assert.equal(await erasedMark(name), true);
});

test("T-008 #6: a failing erase leaves the app unmarked without an error, others go on, and the next run finishes it", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const error = t.mock.method(console, "error");
  const name = await withRecords("data-fails");
  const other = await withRecords("data-goes-on");
  failDeletesOf(name);

  await deleteNow(env.apps, name);
  await deletedAndDue(other);
  await env.apps.cleanUp();

  assert.deepEqual(await both([name, other], recordsOf), [2, 0]);
  assert.deepEqual(await both([name, other], erasedMark), [false, true]);
  assert.equal(error.mock.callCount(), 0);
  const logged = String(warn.mock.calls[0]!.arguments[0]);
  assert.match(logged, /"app":"data-fails","error":"Unavailable"/);
  assert.doesNotMatch(logged, /secret text|ALERT/);

  env.dataHooks.before = undefined;
  await env.apps.cleanUp();
  assert.deepEqual([await recordsOf(name), await erasedMark(name)], [0, true]);
});

test("T-008 #6: erasing that still fails an hour later fails the run, after the other apps", async (t) => {
  t.mock.method(console, "warn", () => {});
  const error = t.mock.method(console, "error", () => {});
  const name = await withRecords("data-stuck");
  const other = await withRecords("data-unstuck");
  failDeletesOf(name);
  await deleteNow(env.apps, name);
  await deletedAndDue(other);

  await inDays(2 / 24, () => assert.rejects(env.apps.cleanUp(), /shared data of data-stuck keeps failing \(Unavailable\)/));

  assert.equal(await erasedMark(other), true);
  assert.equal(error.mock.callCount(), 1);
  env.dataHooks.before = undefined;
  await env.apps.cleanUp();
  assert.equal(await erasedMark(name), true);
});

test("T-008 #6: a large app is erased over several runs, and others that are due are erased in the meantime", async () => {
  const names = [await withRecords("data-large-1", 30), await withRecords("data-large-2", 30)];
  for (const name of names) await deletedAndDue(name);
  const apps = env.appsWith({ eraseMilliseconds: { app: 500 } });
  slowDeletes();

  await apps.cleanUp();

  assert.deepEqual(await both(names, recordsOf), [5, 5], "one batch of 25 each");
  assert.deepEqual(await both(names, erasedMark), [false, false]);
  env.dataHooks.before = undefined;
  await apps.cleanUp();
  assert.deepEqual(await both(names, recordsOf), [0, 0]);
  assert.deepEqual(await both(names, erasedMark), [true, true]);
});

test("T-008 #6: a run stops erasing data when its own time is up, and a later run finishes", async () => {
  const names = [await withRecords("data-run-1", 30), await withRecords("data-run-2", 30)];
  for (const name of names) await deletedAndDue(name);
  const apps = env.appsWith({ eraseMilliseconds: { run: 500 } });
  slowDeletes();

  await apps.cleanUp();

  assert.deepEqual((await both(names, recordsOf)).sort((a, b) => a - b), [5, 30]);
  env.dataHooks.before = undefined;
  await apps.cleanUp();
  assert.deepEqual(await both(names, recordsOf), [0, 0]);
});

test("T-008 #6: one app gets 10 seconds and one run 30", async () => {
  const given: number[] = [];
  const apps = env.appsWith({ data: { async erase(_app, until) { given.push(until - Date.now()); mock.timers.tick(9_000); return true; } } });
  for (const name of ["time-1", "time-2", "time-3", "time-4"]) {
    await env.apps.deploy(olivia, name, index());
    await deletedAndDue(name);
  }
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    await apps.cleanUp();
  } finally {
    mock.timers.reset();
  }

  assert.deepEqual(given, [10_000, 10_000, 10_000, 3_000]);
  await env.apps.cleanUp(); // the last one's run ended before its versions were saved
});

test("T-008 #6: two runs finishing the same app at once both succeed", async () => {
  const name = await withRecords("data-twice");
  await deleteNow(env.appsWith({ data: { erase: async () => false } }), name);
  let arrived = 0, release = () => {};
  const together = new Promise<void>((resolve) => { release = resolve; });
  const apps = env.appsWith({ data: { async erase() { if (++arrived === 2) release(); await together; return true; } } });

  await Promise.all([apps.cleanUp(), apps.cleanUp()]);

  assert.deepEqual([arrived, await erasedMark(name)], [2, true]);
});

test("T-008 #5: once erasing has begun, neither the owner nor an admin can bring the app back", async () => {
  const name = await withRecords("data-begun");
  await deleteNow(env.appsWith({ data: { erase: async () => false } }), name);
  const rev = await revOf(name);

  await assert.rejects(env.apps.bringOnline(olivia, name), /do not own an app/);
  for (const act of ["adminBringOnline", "adminTakeOffline", "adminDelete", "adminDeleteNow"] as const) {
    await assert.rejects(env.apps[act](ada, name, rev), /no app with that name/, act);
  }

  assert.equal(await revOf(name), rev);
  await env.apps.cleanUp();
  assert.deepEqual([await recordsOf(name), await erasedMark(name)], [0, true]);
});

test("T-008 #6: the time limits also hold for apps left over from an earlier run", async () => {
  const given: number[] = [];
  const apps = env.appsWith({ data: { async erase(_app, until) { given.push(until - Date.now()); mock.timers.tick(9_000); return false; } } });
  for (const name of ["rest-1", "rest-2", "rest-3", "rest-4"]) {
    await env.apps.deploy(olivia, name, index());
    await deletedAndDue(name);
  }
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    await apps.cleanUp();
    given.length = 0;
    await apps.cleanUp();
  } finally {
    mock.timers.reset();
  }

  assert.deepEqual(given, [10_000, 10_000, 10_000, 3_000]);
  await env.apps.cleanUp();
});

test("T-008 #6: the hour starts when erasing starts, not when the owner deleted the app", async (t) => {
  t.mock.method(console, "warn", () => {});
  const name = await withRecords("data-due-fails");
  await env.apps.delete(olivia, name);
  failDeletesOf(name);

  await inDays(23.1, () => env.apps.cleanUp());

  assert.equal(await erasedMark(name), false);
  env.dataHooks.before = undefined;
  await inDays(23.2, () => env.apps.cleanUp());
  assert.equal(await erasedMark(name), true);
});

/** Drafts beside the live version, returned by name. */
const withVersions = async (name: string, drafts: number) => {
  await env.apps.deploy(olivia, name, index());
  const versions: string[] = [];
  for (let i = 0; i < drafts; i++) versions.push((await env.apps.addFiles(olivia, name, index(`draft ${i}`))).version);
  return versions;
};
const statusesOf = async (name: string, versions: string[]) => {
  const found = (await env.apps.details(olivia, name)).versions;
  return versions.map((v) => found.find((f) => f.version === v)!.status);
};
const listForErasing = (name: string, versions: string[]) => env.db.send(new UpdateCommand({
  TableName: "aeppchen", Key: { pk: `APP#${name}`, sk: "META" },
  UpdateExpression: "SET erasing = :versions", ExpressionAttributeValues: { ":versions": versions },
}));
const pendingOf = async (name: string) => (await env.apps.adminDetails(name))!.app.erasing;
/** Counts what is erased in S3, and lets each erasure take `milliseconds` of a mocked clock. */
const countingFiles = (milliseconds = 0) => {
  const erased: string[] = [];
  const files = { ...env.files, async erase(prefix: string) { erased.push(prefix); if (milliseconds) mock.timers.tick(milliseconds); await env.files.erase(prefix); } };
  return { erased, files };
};
const atFixedTime = async (work: () => Promise<void>) => {
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try { await work(); } finally { mock.timers.reset(); }
};
/** The database, with something happening just before a version is saved. */
const beforeSavingVersions = (happens: (key: { pk: string; sk: string }) => unknown) => ({
  send: async (command: any) => {
    if (command instanceof PutCommand && String(command.input.Item!.sk).startsWith("VERSION#")) {
      await happens({ pk: command.input.Item!.pk, sk: command.input.Item!.sk });
    }
    return env.db.send(command);
  },
}) as unknown as typeof env.db;

test("T-008 #6: a version already erased is not erased in S3 again", async () => {
  const versions = await withVersions("versions-done", 3);
  await listForErasing("versions-done", versions.slice(0, 2));
  await env.apps.cleanUp();
  const { erased, files } = countingFiles();

  await listForErasing("versions-done", versions);
  await env.appsWith({ files }).cleanUp();

  assert.deepEqual(erased, [fileKey("versions-done", versions[2]!), "exports/versions-done/"]);
  assert.equal(await pendingOf("versions-done"), undefined);
});

test("T-008 #6: many versions take several runs, which each get further, and the others are erased too", async () => {
  const versions = await withVersions("versions-many", 7);
  await listForErasing("versions-many", versions);
  const other = await withRecords("data-behind");
  await deletedAndDue(other);
  const { files } = countingFiles(1000);
  const apps = env.appsWith({ files, eraseMilliseconds: { run: 5000 } });

  await atFixedTime(async () => {
    await apps.cleanUp();
    const left = (await statusesOf("versions-many", versions)).filter((s) => s !== "erased").length;
    assert.ok(left >= 4 && left < 7, String(left));
    assert.deepEqual(await pendingOf("versions-many"), versions, "the list stays until all are done");
    for (let run = 0; run < 3; run++) await apps.cleanUp();
  });

  assert.deepEqual(await statusesOf("versions-many", versions), versions.map(() => "erased"));
  assert.equal(await pendingOf("versions-many"), undefined);
  assert.equal(await erasedMark(other), true);
});

test("T-008 #6: a deleted app with many versions saves them over several runs, without S3 for each, and is marked last", async () => {
  const name = "versions-deleted";
  await withVersions(name, 6);
  await addRecord(name);
  const { erased, files } = countingFiles();
  const db = beforeSavingVersions(() => mock.timers.tick(1000));
  const apps = env.appsWith({ db, files, eraseMilliseconds: { run: 3000 } });
  const saved = async () => (await env.db.send(new QueryCommand({
    TableName: "aeppchen", KeyConditionExpression: "pk = :pk AND begins_with(sk, :v)", ExpressionAttributeValues: { ":pk": `APP#${name}`, ":v": "VERSION#" },
  }))).Items!.filter((v) => v.status === "erased").length;

  await atFixedTime(async () => {
    await deleteNow(apps, name);
    assert.deepEqual([await saved(), await erasedMark(name), await recordsOf(name)], [3, false, 0]);
    await apps.cleanUp();
    await apps.cleanUp();
  });

  assert.deepEqual([await saved(), await erasedMark(name)], [7, true]);
  assert.ok(erased.every((prefix) => prefix === `apps/${name}/` || prefix === `exports/${name}/`), String(erased));
});

test("T-008 #6: a run that is out of time begins nothing, without an error", async () => {
  const versions = await withVersions("run-over", 1);
  const name = await withRecords("data-not-begun");
  await deletedAndDue(name);
  const apps = env.appsWith({ eraseMilliseconds: { run: 0 }, limits: { draftDays: -1 } });
  env.kv.delete("app:run-over");

  await apps.cleanUp();
  await apps.tidy();
  const repaired = await apps.repairEdge();

  assert.deepEqual([await recordsOf(name), await erasedMark(name), repaired], [2, undefined, []]);
  assert.deepEqual(await statusesOf("run-over", versions), ["draft"]);
  await env.apps.cleanUp();
  await env.apps.repairEdge();
});

test("T-008 #6: an app still not erased a day after erasing began fails the run, after the other apps, naming only it", async (t) => {
  const error = t.mock.method(console, "error", () => {});
  const name = await withRecords("data-overdue");
  const apps = env.appsWith({ data: { erase: async (app) => app !== name } });
  await deleteNow(apps, name);
  const other = await withRecords("data-not-overdue");
  await deletedAndDue(other);

  await inDays(23 / 24, () => apps.cleanUp());
  await deletedAndDue(await withRecords("data-after-overdue"));
  await inDays(1.01, () => assert.rejects(apps.cleanUp(), { message: "data-overdue is still not erased a day after erasing was due." }));

  assert.deepEqual(await both([other, "data-after-overdue"], erasedMark), [true, true]);
  assert.equal(error.mock.callCount(), 1);
  await inDays(1.01, () => assert.rejects(env.appsWith({ eraseMilliseconds: { run: 0 } }).cleanUp(), /still not erased/));
  await inDays(1.01, () => env.apps.cleanUp());
  assert.equal(await erasedMark(name), true);
});

test("T-008 #6: a version that another run saved first is no error, and counts if it was saved as erased", async () => {
  for (const [name, change, marked] of [
    ["saved-erased", "SET rev = rev + :one, #status = :status", true],
    ["saved-other", "SET rev = rev + :one, #by = :status", false],
  ] as const) {
    await withVersions(name, 0);
    const db = beforeSavingVersions((key) => env.db.send(new UpdateCommand({
      TableName: "aeppchen", Key: key, UpdateExpression: change,
      ExpressionAttributeNames: change.includes("#by") ? { "#by": "by" } : { "#status": "status" },
      ExpressionAttributeValues: { ":one": 1, ":status": "erased" },
    })));

    await deleteNow(env.appsWith({ db }), name);

    assert.equal(await erasedMark(name), marked, name);
    await env.apps.cleanUp();
    assert.equal(await erasedMark(name), true, name);
  }
});

test("T-008 #6: erasing a version that could not be saved as erased says so, and the next run finishes", async () => {
  const [version] = await withVersions("version-unsaved", 1);
  const db = beforeSavingVersions((key) => env.db.send(new UpdateCommand({
    TableName: "aeppchen", Key: key, UpdateExpression: "SET rev = rev + :one", ExpressionAttributeValues: { ":one": 1 },
  })));

  await assert.rejects(env.appsWith({ db }).eraseVersion(olivia, "version-unsaved", version!), /not erased yet/);

  assert.deepEqual(await pendingOf("version-unsaved"), [version]);
  await env.apps.cleanUp();
  assert.deepEqual(await statusesOf("version-unsaved", [version!]), ["erased"]);
});

test("T-008 #6: erasing one version is not cut short by the time limit of a run", async () => {
  const [version] = await withVersions("version-now", 1);

  await env.appsWith({ eraseMilliseconds: { run: 0 } }).eraseVersion(olivia, "version-now", version!);

  assert.deepEqual(await statusesOf("version-now", [version!]), ["erased"]);
});

test("T-008 #6: the daily tidy also runs when erasing fails, and the run still fails", async (t) => {
  t.mock.method(console, "error", () => {});
  const versions = await withVersions("tidied-anyway", 1);
  const name = await withRecords("data-failing-daily");
  const apps = env.appsWith({ data: { erase: async () => false }, limits: { draftDays: -1 } });
  await deleteNow(apps, name);
  const dailyRun = new Date("2030-01-01T03:00:00Z");

  await inDays(1.01, () => assert.rejects(apps.cleanUpAll(dailyRun), /still not erased/));

  assert.deepEqual(await statusesOf("tidied-anyway", versions), ["erased"]);
  await env.apps.cleanUp();
});

test("T-008 #6: the app that has been due longest is served first", async () => {
  const dueHoursAgo = { "order-c": 2, "order-a": 4, "order-d": 1, "order-b": 3 };
  for (const [name, hours] of Object.entries(dueHoursAgo)) {
    await env.apps.deploy(olivia, name, index());
    await env.apps.delete(olivia, name);
    await setEraseDate(name, Date.now() - hours * 3600_000);
  }
  const served: string[] = [];
  // Each run has time for one app only.
  const apps = env.appsWith({ data: { async erase(app) { served.push(app); mock.timers.tick(6000); return true; } }, eraseMilliseconds: { run: 5000 } });

  await atFixedTime(async () => {
    for (let run = 0; run < 4; run++) await apps.cleanUp();
  });

  assert.deepEqual(served, ["order-a", "order-b", "order-c", "order-d"]);
  await env.apps.cleanUp();
});

test("T-008 #6: an app that is due for more than a day but was never begun is reported", async (t) => {
  t.mock.method(console, "error", () => {});
  const name = await withRecords("data-never-begun");
  await env.apps.delete(olivia, name);
  await setEraseDate(name, Date.now() - 25 * 3600_000);

  await assert.rejects(env.appsWith({ eraseMilliseconds: { run: 0 } }).cleanUp(), /data-never-begun is still not erased/);

  await env.apps.cleanUp();
  assert.equal(await erasedMark(name), true);
});

test("T-008 #7: a write that was under way when the app was erased stores nothing", async () => {
  const name = await withRecords("data-late");
  let reached = () => {}, release = () => {};
  const held = new Promise<void>((resolve) => { reached = resolve; });
  const go = new Promise<void>((resolve) => { release = resolve; });
  env.dataHooks.before = async (command) => {
    if (!(command instanceof TransactWriteCommand)) return;
    reached();
    await go;
  };
  const write = assert.rejects(addRecord(name), /no longer available/);
  await held;

  await deleteNow(env.apps, name);
  release();
  await write;

  assert.equal(await recordsOf(name), 0);
});

test("T-008 #8: an app deleted before the upgrade keeps the date it was shown", async () => {
  const name = await withRecords("data-old");
  await env.apps.delete(olivia, name);
  await setEraseDate(name, Date.now() + 30 * 24 * 3600_000);

  await inDays(29, () => env.apps.cleanUp());
  assert.equal(await recordsOf(name), 2);
  await inDays(31, () => env.apps.cleanUp());
  assert.equal(await recordsOf(name), 0);
});
