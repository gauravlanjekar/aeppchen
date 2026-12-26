import assert from "node:assert/strict";
import { after, before, mock, test } from "node:test";
import { LIMITS, type User } from "../src/apps.ts";
import { start } from "./setup.ts";

const olivia: User = { sub: "oid-olivia", email: "olivia@example.com", guest: false };
const ben: User = { sub: "oid-ben", email: "ben@example.com", guest: false };
const index = (text = "hello") => [{ path: "index.html", body: Buffer.from(text) }];
const big = (path: string, megabytes: number) => ({ path, body: Buffer.alloc(megabytes * 1024 ** 2) });
const day = 24 * 3600_000;

let env: Awaited<ReturnType<typeof start>>;
before(async () => { env = await start({ versionMegabytes: 2, versionsPerApp: 2, appsPerPerson: 3, changesPerHour: 5 }); });
after(() => env.stop());
const versions = async (name: string) => (await env.apps.details(olivia, name)).versions.filter((v) => v.status !== "erased").map((v) => v.version);

test("the size limit counts all files of a version, however they are sent", async () => {
  await assert.rejects(env.apps.deploy(olivia, "size", [...index(), big("a.bin", 3)]), /at most 2 MB/);
  const { version } = await env.apps.addFiles(olivia, "size", [...index(), big("a.bin", 1)]);
  await assert.rejects(env.apps.addFiles(olivia, "size", [big("b.bin", 1)], version), /at most 2 MB/);
  await env.apps.addFiles(olivia, "size", [big("a.bin", 1)], version); // sending a file again does not count twice
  assert.ok(![...env.objects.keys()].some((k) => k.endsWith("b.bin")));
});

test("old versions and unfinished uploads are erased, but never the live one", async () => {
  const all: string[] = [];
  for (const n of [1, 2, 3, 4]) all.push((await env.apps.deploy(olivia, "many", index(String(n)), all.at(-1))).version.version);
  // Versions from the same second have no fixed order, so make the oldest one live by its name.
  const oldest = [...all].sort()[0]!;
  await env.apps.rollback(olivia, "many", oldest);
  const draft = (await env.apps.addFiles(olivia, "many", index("draft"))).version;

  await env.apps.tidy();
  const kept = await versions("many");
  assert.equal(kept.length, 4, "live, two others, and the new draft");
  assert.ok(kept.includes(oldest) && kept.includes(draft));
  assert.equal([...env.objects.keys()].filter((k) => k.startsWith("apps/many/")).length, 4);

  mock.timers.enable({ apis: ["Date"], now: Date.now() + (LIMITS.draftDays + 1) * day });
  try {
    await env.apps.tidy();
  } finally {
    mock.timers.reset();
  }
  assert.ok(!(await versions("many")).includes(draft));
  assert.ok(await env.apps.open(olivia, "many"));
});

test("tidying happens once a day", async () => {
  let runs = 0;
  const { tidy } = env.apps;
  env.apps.tidy = async () => { runs++; };
  try {
    for (let minute = 0; minute < 24 * 60; minute += 5) await env.apps.cleanUpAll(new Date(Date.UTC(2027, 0, 1, 0, minute + 2)));
  } finally {
    env.apps.tidy = tidy;
  }
  assert.equal(runs, 1);
});

test("one person can have a limited number of apps, and deleting one makes room", async () => {
  for (const name of ["ben-one", "ben-two", "ben-three"]) await env.apps.deploy(ben, name, index());
  await assert.rejects(env.apps.deploy(ben, "ben-four", index()), /You have 3 apps/);
  await env.apps.delete(ben, "ben-one");
  await env.apps.deploy(ben, "ben-four", index());
});

test("changes per hour are limited for each person, also when made at the same time", async () => {
  const user = { sub: "oid-busy", email: "busy@example.com", guest: false };
  const results = await Promise.allSettled(Array.from({ length: 12 }, () => env.apps.countChange(user)));
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 5);
  await env.apps.countChange(ben);
  mock.timers.enable({ apis: ["Date"], now: Date.now() + 3600_000 });
  try {
    await env.apps.countChange(user);
  } finally {
    mock.timers.reset();
  }
});
