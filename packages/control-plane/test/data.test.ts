import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, afterEach, before, describe, mock, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { TransactionConflictException } from "@aws-sdk/client-dynamodb";
import { DeleteCommand, GetCommand, PutCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { Data, DATA_LIMITS, DataError, type Access, type DataLimits, type DataRecord, type ErrorCode } from "../src/data.ts";
import { DATA_TABLE, start, transactionCancelled } from "./setup.ts";

let env: Awaited<ReturnType<typeof start>>;
before(async () => { env = await start(); });
after(() => env.stop());
afterEach(() => { env.dataHooks.before = undefined; });

const ada = { sub: "oid-ada", email: "ada@example.com" };
const bob = { sub: "oid-bob", email: "bob@example.com" };
/** Erasing does not wait here, except in the test of the wait. */
const store = (limits: Partial<DataLimits> = {}) => new Data({ db: env.db, table: DATA_TABLE, limits, settleMilliseconds: 0 });
const access = (signal = new AbortController().signal, check = async () => {}): Access => ({ signal, check });
let apps = 0;
const newApp = () => `app-${++apps}`;

const create = (data: Data, app: string, value: unknown = { n: 1 }, id: string = randomUUID(), who = ada) =>
  data.save(app, "tasks", id, { rev: 0, data: value }, who, access());
const change = (data: Data, app: string, id: string, rev: number, value: unknown, who = ada) =>
  data.save(app, "tasks", id, { rev, data: value }, who, access());
const remove = (data: Data, app: string, id: string, rev: number) => data.remove(app, "tasks", id, rev, access());

/** A JSON object that takes exactly this many bytes. */
const sized = (bytes: number) => {
  const room = bytes - Buffer.byteLength(JSON.stringify({ s: "" }));
  return { s: "é".repeat(Math.floor(room / 2)) + "a".repeat(room % 2) };
};

const refused = (code: ErrorCode) => (err: unknown) => err instanceof DataError && err.code === code;

const readAll = async (data: Data, app: string, collection = "tasks") => {
  const records: DataRecord[] = [];
  let pages = 0;
  let next: string | undefined;
  do {
    const page = await data.list(app, collection, next);
    records.push(...page.records);
    next = page.next ?? undefined;
    pages++;
  } while (next);
  return { records, pages };
};

const isTransaction = (command: unknown) => command instanceof TransactWriteCommand;

/** Holds back the next transaction until `release`, after it has announced itself through `reached`. */
const holdNextTransaction = () => {
  let release = () => {};
  const released = new Promise<void>((resolve) => { release = resolve; });
  const reached = new Promise<void>((resolve) => {
    env.dataHooks.before = async (command) => {
      if (!isTransaction(command)) return;
      env.dataHooks.before = undefined;
      resolve();
      await released;
    };
  });
  return { reached, release };
};

describe("records", () => {
  test("T-002 #1: create, read, change and delete, with times and names set by the service", async () => {
    const data = store(), app = newApp(), id = randomUUID();

    const { record, created } = await create(data, app, { title: "a", createdBy: "mallory" }, id);
    assert.equal(created, true);
    assert.deepEqual({ ...record, createdAt: "", changedAt: "" },
      { id, rev: 1, data: { title: "a", createdBy: "mallory" }, createdAt: "", createdBy: ada.email, changedAt: "", changedBy: ada.email });
    assert.ok(Date.parse(record.createdAt));
    assert.deepEqual(await data.get(app, "tasks", id), record);

    await sleep(5);
    const changed = await change(data, app, id, 1, { title: "b" }, bob);
    assert.equal(changed.created, false);
    assert.equal(changed.record.rev, 2);
    assert.equal(changed.record.createdAt, record.createdAt);
    assert.equal(changed.record.createdBy, ada.email);
    assert.equal(changed.record.changedBy, bob.email);
    assert.ok(changed.record.changedAt > record.changedAt);
    assert.deepEqual(await data.get(app, "tasks", id), changed.record);

    assert.deepEqual(await remove(data, app, id, 2), { id, rev: 3 });
    await assert.rejects(data.get(app, "tasks", id), refused("not_found"));
    await assert.rejects(change(data, app, id, 3, {}), refused("not_found"));
    await assert.rejects(remove(data, app, id, 2), refused("not_found"));
    assert.deepEqual(await data.status(app), { change: 3, records: 0, bytes: 0 });
  });

  test("T-002 #1: bad names, IDs, revisions and data are refused and nothing is stored", async () => {
    const data = store(), app = newApp(), id = randomUUID();

    await assert.rejects(data.save(app, "tasks#x", id, { rev: 0, data: {} }, ada, access()), refused("invalid"));
    await assert.rejects(data.save(app, "Tasks", id, { rev: 0, data: {} }, ada, access()), refused("invalid"));
    await assert.rejects(create(data, app, {}, "../STATS"), refused("invalid"));
    await assert.rejects(create(data, app, {}, id.toUpperCase()), refused("invalid"));
    for (const rev of [-1, 1.5, Number.NaN, undefined as unknown as number]) {
      await assert.rejects(change(data, app, id, rev, {}), refused("invalid"));
      await assert.rejects(remove(data, app, id, rev), refused("invalid"));
    }
    let deep: unknown = {};
    for (let i = 0; i < 100_000; i++) deep = { deep };
    for (const value of [null, [], "text", 1, undefined, deep]) {
      await assert.rejects(data.save(app, "tasks", id, { rev: 0, data: value }, ada, access()), refused("invalid"));
    }
    await assert.rejects(data.list(app, "tasks", "REC#"), refused("invalid"));
    await assert.rejects(data.get(app, "ta#sks", id), refused("invalid"));
    assert.deepEqual(await data.status(app), { change: 0, records: 0, bytes: 0 });
  });

  test("T-002 #1: data nested 100 levels is stored and listed, 101 levels are refused", async () => {
    const data = store(), app = newApp();
    /** `data` is level 1. Objects and lists take turns below it. */
    const nested = (levels: number) => {
      let inner: unknown = {};
      for (let level = levels - 1; level > 1; level--) inner = level % 2 ? { inner } : [inner];
      return { inner };
    };

    await create(data, app, nested(100));
    await assert.rejects(create(data, app, nested(101)), refused("invalid"));

    const page = await data.list(app, "tasks");
    assert.deepEqual(JSON.parse(JSON.stringify(page)).records[0].data, nested(100));
    assert.equal((await data.status(app)).records, 1);
  });

  test("T-002 #1: a damaged stored text gives an error without any of it, and refusals have their own name", async () => {
    const data = store(), app = newApp(), id = randomUUID();
    await env.db.send(new PutCommand({ TableName: DATA_TABLE, Item: { pk: `APP#${app}`, sk: `REC#tasks#${id}`, rev: 1, data: '{"salary": MARKER}' } }));
    const silent = (err: Error) => err.message === "A stored record is not valid JSON." && err.cause === undefined && !err.stack!.includes("MARKER");

    await assert.rejects(data.get(app, "tasks", id), silent);
    await assert.rejects(data.list(app, "tasks"), silent);
    await assert.rejects(data.get(app, "tasks", randomUUID()), { name: "DataError" });
  });

  test("T-002 #2: data comes back exactly", async () => {
    const data = store(), app = newApp(), id = randomUUID();
    const value = JSON.parse('{ "a": "", "n": 1e21, "__proto__": 1, "é": [null] }');

    await create(data, app, value, id);

    const stored = (await data.get(app, "tasks", id)).data;
    assert.deepEqual(Object.entries(stored), [["a", ""], ["n", 1e21], ["__proto__", 1], ["é", [null]]]);
    assert.equal((await data.status(app)).bytes, Buffer.byteLength(JSON.stringify(value)));
  });

  test("T-002 #3: the same create twice, also at the same time, stores one record", async () => {
    const data = store(), app = newApp(), id = randomUUID();

    const both = await Promise.all([create(data, app, { n: 1 }, id), create(data, app, { n: 1 }, id)]);
    const later = await create(data, app, { n: 1 }, id);

    assert.deepEqual(both.map((r) => r.created).sort(), [false, true]);
    assert.deepEqual(both[0].record, both[1].record);
    assert.equal(later.created, false);
    assert.deepEqual(later.record, both[0].record);
    assert.deepEqual(await data.status(app), { change: 1, records: 1, bytes: 7 });
  });

  test("T-002 #4: an ID in use gives exists, and a deleted one stays gone", async () => {
    const data = store(), app = newApp(), id = randomUUID();
    await create(data, app, { n: 1 }, id);

    await assert.rejects(create(data, app, { n: 1 }, id, bob), refused("exists"));
    await assert.rejects(create(data, app, { n: 2 }, id), refused("exists"));
    await change(data, app, id, 1, { n: 3 });
    assert.equal((await create(data, app, { n: 1 }, id)).record.rev, 2, "a repeat after a later change");
    await assert.rejects(create(data, app, { n: 1 }, id, bob), refused("exists"));

    await remove(data, app, id, 2);
    await assert.rejects(create(data, app, { n: 1 }, id), refused("deleted"));
    await assert.rejects(create(data, app, { n: 9 }, id, bob), refused("deleted"));
    await assert.rejects(data.get(app, "tasks", id), refused("not_found"));
    assert.equal((await data.status(app)).records, 0);
  });

  const conflictWith = (rev: number) => (err: unknown) => err instanceof DataError && err.code === "conflict" && err.details.current?.rev === rev;

  test("T-002 #5: of two changes at the same time with the same rev, one wins", async () => {
    const data = store(), app = newApp(), id = randomUUID();
    await create(data, app, { n: 1 }, id);

    const results = await Promise.allSettled([change(data, app, id, 1, { who: "a" }), change(data, app, id, 1, { who: "bb" }, bob)]);

    const won = results.filter((r) => r.status === "fulfilled");
    const lost = results.filter((r) => r.status === "rejected");
    assert.equal(won.length, 1);
    assert.ok(conflictWith(2)(lost[0].reason));
    assert.deepEqual((lost[0].reason as DataError).details.current, won[0].value.record);
    assert.equal((await data.status(app)).change, 2);
  });

  test("T-002 #5: a change and a delete at the same time, and a rev that is too high, conflict", async () => {
    const data = store(), app = newApp(), first = randomUUID(), second = randomUUID();
    await create(data, app, { n: 1 }, first);
    await create(data, app, { n: 1 }, second);

    const changeFirst = await Promise.allSettled([change(data, app, first, 1, { n: 2 }), remove(data, app, first, 1)]);
    const deleteFirst = await Promise.allSettled([remove(data, app, second, 1), change(data, app, second, 1, { n: 2 })]);

    assert.deepEqual(changeFirst.map((r) => r.status), ["fulfilled", "rejected"]);
    assert.ok(conflictWith(2)((changeFirst[1] as PromiseRejectedResult).reason));
    assert.deepEqual(deleteFirst.map((r) => r.status), ["fulfilled", "rejected"]);
    assert.ok(refused("not_found")((deleteFirst[1] as PromiseRejectedResult).reason));
    await assert.rejects(change(data, app, first, 9, {}), conflictWith(2));
    await assert.rejects(remove(data, app, first, 9), conflictWith(2));
    assert.deepEqual(await data.status(app), { change: 4, records: 1, bytes: 7 });
  });

  test("T-002 #6: counters stay right after 50 parallel creates, changes and deletes", async (t) => {
    // No time limit here (#10 tests it): the stand-in runs the writes one by one, which on a busy machine takes over 2 seconds.
    t.mock.method(AbortSignal, "timeout", () => new AbortController().signal);
    const data = store(), app = newApp();
    const ids = Array.from({ length: 15 }, () => randomUUID());
    for (const id of ids) await create(data, app, sized(100), id);
    const before = await data.status(app);
    let transactions = 0;
    env.dataHooks.before = (command) => {
      if (isTransaction(command) && ++transactions % 7 === 0) throw transactionCancelled("None", "TransactionConflict");
    };

    const writes = [
      ...Array.from({ length: 20 }, (_, i) => create(data, app, sized(20 + i))),
      // Several of these aim at the same record, so some must lose.
      ...Array.from({ length: 20 }, (_, i) => change(data, app, ids[i % 10], 1, sized(20 + i * 17))),
      ...Array.from({ length: 10 }, (_, i) => remove(data, app, ids[5 + i], 1)),
    ];
    const results = await Promise.allSettled(writes);
    env.dataHooks.before = undefined;

    const successes = results.filter((r) => r.status === "fulfilled").length;
    for (const r of results) if (r.status === "rejected") assert.ok(["conflict", "not_found"].includes(r.reason.code), String(r.reason));
    assert.ok(successes > 20 && successes < 50);
    const { records } = await readAll(data, app);
    assert.deepEqual(await data.status(app), {
      change: before.change + successes,
      records: records.length,
      bytes: records.reduce((sum, r) => sum + Buffer.byteLength(JSON.stringify(r.data)), 0),
    });
  });
});

describe("limits of an app", () => {
  test("T-002 #7: a record of exactly the limit is stored, one byte more is too large", async () => {
    const data = store(), app = newApp(), id = randomUUID();
    const max = DATA_LIMITS.recordKilobytes * 1024;

    await create(data, app, sized(max), id);

    assert.equal((await data.status(app)).bytes, max);
    await assert.rejects(create(data, app, sized(max + 1)), refused("too_large"));
    await assert.rejects(change(data, app, id, 1, sized(max + 1)), refused("too_large"));
    assert.equal((await data.status(app)).change, 1);
  });

  test("T-002 #7: the number of records holds for parallel creates", async () => {
    const data = store({ recordsPerApp: 5 }), app = newApp();

    const results = await Promise.allSettled(Array.from({ length: 12 }, () => create(data, app)));

    assert.equal(results.filter((r) => r.status === "fulfilled").length, 5);
    for (const r of results) if (r.status === "rejected") assert.ok(refused("full")(r.reason));
    assert.equal((await data.status(app)).records, 5);
  });

  test("T-002 #7: the size holds for parallel writes, and a full app still allows deleting and shrinking", async () => {
    const data = store({ dataMegabytesPerApp: 3 / 1024 }), app = newApp();
    const ids = Array.from({ length: 8 }, () => randomUUID());

    const results = await Promise.allSettled(ids.map((id) => create(data, app, sized(1024), id)));

    const stored = ids.filter((_, i) => results[i].status === "fulfilled");
    assert.equal(stored.length, 3);
    for (const r of results) if (r.status === "rejected") assert.ok(refused("full")(r.reason));
    await assert.rejects(change(data, app, stored[0], 1, sized(1025)), refused("full"));
    await change(data, app, stored[0], 1, sized(1024));
    await change(data, app, stored[0], 2, sized(500));
    await remove(data, app, stored[1], 1);
    await change(data, app, stored[2], 1, sized(1500));
    assert.equal((await data.status(app)).bytes, 2000);
  });

  test("T-002 #7: an app over a lowered limit can still shrink and delete, and a repeated create still answers", async () => {
    const app = newApp(), first = randomUUID(), second = randomUUID();
    await create(store(), app, sized(1024), first);
    await create(store(), app, sized(1024), second);
    const data = store({ recordsPerApp: 1, dataMegabytesPerApp: 1 / 1024 });

    assert.equal((await create(data, app, sized(1024), first)).created, false);
    await assert.rejects(change(data, app, first, 1, sized(1025)), refused("full"));
    await change(data, app, first, 1, sized(1024));
    await change(data, app, first, 2, sized(900));
    await remove(data, app, second, 1);
    assert.equal((await data.status(app)).bytes, 900);
  });
});

describe("pages", () => {
  test("T-002 #8: paging over more than 1 MB returns every record of this app and collection once", async () => {
    const data = store(), app = newApp(), other = `${app}-b`;
    const ids = Array.from({ length: 30 }, () => randomUUID()).sort();
    // ASCII, because dynalite measures its pages in characters.
    for (const id of ids) await create(data, app, { s: "a".repeat(90 * 1024) }, id);
    // Also the one a page is likely to end on.
    const gone = ids.filter((_, i) => i % 3 === 0 || (i >= 9 && i <= 13));
    for (const id of gone) await remove(data, app, id, 1);
    await create(data, other);
    await data.save(app, "task", randomUUID(), { rev: 0, data: {} }, ada, access());
    await data.save(app, "tasks-b", randomUUID(), { rev: 0, data: {} }, ada, access());

    const { records, pages } = await readAll(data, app);

    assert.ok(pages > 1);
    assert.deepEqual(records.map((r) => r.id), ids.filter((id) => !gone.includes(id)));
    assert.equal((await readAll(data, app, "task")).records.length, 1);
  });

  test("T-002 #9: change is read before the records", async () => {
    const data = store(), app = newApp();
    await create(data, app);
    env.dataHooks.before = async (command) => {
      if (!(command instanceof QueryCommand)) return;
      env.dataHooks.before = undefined;
      await create(data, app);
    };

    const page = await data.list(app, "tasks");

    assert.equal(page.records.length, 2);
    assert.equal(page.change, 1);
    assert.equal((await data.status(app)).change, 2);
  });
});

describe("conflicting transactions", () => {
  /** Makes the first `times` transactions fail, and counts every attempt. */
  const conflicts = (times: number, delay = 0) => {
    const attempts: any[] = [];
    env.dataHooks.before = async (command) => {
      if (!isTransaction(command)) return;
      attempts.push(command.input);
      if (attempts.length > times) return;
      await sleep(delay);
      throw transactionCancelled("None", "TransactionConflict");
    };
    return attempts;
  };

  test("T-002 #10: a conflict is repeated with the same rev, after checking access again", async () => {
    const data = store(), app = newApp(), id = randomUUID();
    await create(data, app, { n: 1 }, id);
    const attempts = conflicts(4);
    let checks = 0;

    const { record } = await data.save(app, "tasks", id, { rev: 1, data: { n: 2 } }, ada, access(undefined, async () => { checks++; }));

    assert.equal(record.rev, 2);
    assert.equal(attempts.length, 5);
    assert.equal(checks, 4);
    for (const { TransactItems } of attempts) assert.equal(TransactItems[0].Put.ExpressionAttributeValues[":rev"], 1);
  });

  test("T-002 #10: busy after 5 attempts, with nothing stored", async () => {
    const data = store(), app = newApp(), id = randomUUID();
    const attempts = conflicts(Infinity);

    await assert.rejects(create(data, app, {}, id), refused("busy"));

    assert.equal(attempts.length, 5);
    env.dataHooks.before = undefined;
    await assert.rejects(data.get(app, "tasks", id), refused("not_found"));
    assert.equal((await data.status(app)).change, 0);
  });

  test("T-002 #10: a throttled transaction is repeated like a conflict, then busy", async () => {
    const data = store(), app = newApp();

    for (const reason of ["ThrottlingError", "ProvisionedThroughputExceeded"]) {
      let attempts = 0;
      env.dataHooks.before = (command) => {
        if (isTransaction(command) && ++attempts === 1) throw transactionCancelled(reason, "None");
      };
      assert.equal((await create(data, app)).created, true);
      assert.equal(attempts, 2);

      env.dataHooks.before = (command) => { if (isTransaction(command)) throw transactionCancelled("None", reason); };
      await assert.rejects(create(data, app), refused("busy"));
    }
  });

  test("T-002 #10: the longest possible wait doubles with each attempt", async (t) => {
    t.mock.method(Math, "random", () => 0.999);
    const data = store(), app = newApp();
    const starts: number[] = [];
    env.dataHooks.before = (command) => {
      if (!isTransaction(command)) return;
      starts.push(performance.now());
      throw transactionCancelled("None", "TransactionConflict");
    };

    await assert.rejects(create(data, app), refused("busy"));

    const waits = starts.slice(1).map((at, i) => at - starts[i]);
    assert.equal(waits.length, 4);
    waits.forEach((wait, i) => assert.ok(wait >= 50 * 2 ** i - 5, `wait ${i + 1} was ${wait} ms`));
  });

  test("T-002 #10: the stand-in stores nothing of a transaction that fails for any reason", async () => {
    const Key = { pk: "APP#stand-in", sk: "REC#tasks#half" };

    await assert.rejects(env.db.send(new TransactWriteCommand({ TransactItems: [
      { Put: { TableName: DATA_TABLE, Item: Key } },
      { Update: { TableName: DATA_TABLE, Key: { pk: Key.pk, sk: "STATS" }, UpdateExpression: "not an expression" } },
    ] })), { name: "ValidationException" });

    assert.equal((await env.db.send(new GetCommand({ TableName: DATA_TABLE, Key }))).Item, undefined);
  });

  test("T-002 #10: busy after 2 seconds, before 5 attempts", async () => {
    const data = store(), app = newApp();
    const attempts = conflicts(Infinity, 750);
    const started = Date.now();

    await assert.rejects(create(data, app), refused("busy"));

    assert.equal(attempts.length, 3);
    assert.ok(Date.now() - started < 3500);
    env.dataHooks.before = undefined;
    assert.equal((await data.status(app)).records, 0);
  });

  test("T-002 #10: no attempt starts after the signal has ended", async () => {
    const data = store(), app = newApp(), id = randomUUID();
    await create(data, app, { n: 1 }, id);
    const attempts = conflicts(Infinity);
    const ends = new AbortController();
    const endsInCheck = access(ends.signal, async () => ends.abort());

    await assert.rejects(data.remove(app, "tasks", id, 1, endsInCheck), refused("busy"));
    assert.equal(attempts.length, 1);

    await assert.rejects(data.save(app, "tasks", id, { rev: 1, data: {} }, ada, access(AbortSignal.abort())), refused("busy"));
    assert.equal(attempts.length, 1);
  });

  test("T-002 #10: a transaction under way is told when the signal ends", async () => {
    const data = store(), app = newApp(), id = randomUUID();
    const ends = new AbortController();
    env.dataHooks.before = (command) => { if (isTransaction(command)) ends.abort(); };

    await assert.rejects(data.save(app, "tasks", id, { rev: 0, data: {} }, ada, access(ends.signal)), refused("busy"));

    env.dataHooks.before = undefined;
    await assert.rejects(data.get(app, "tasks", id), refused("not_found"));

    // A read too: else this would answer not_found, after waiting for the reply.
    const during = new AbortController();
    env.dataHooks.before = () => during.abort();
    await assert.rejects(data.remove(app, "tasks", id, 1, access(during.signal)), refused("busy"));
  });

  test("T-002 #10: access that ended stops the repeats", async () => {
    const data = store(), app = newApp();
    const attempts = conflicts(1);
    const lost = new Error("signed out");

    await assert.rejects(data.save(app, "tasks", randomUUID(), { rev: 0, data: {} }, ada, access(undefined, async () => { throw lost; })), lost);

    assert.equal(attempts.length, 1);
    env.dataHooks.before = undefined;
    assert.equal((await data.status(app)).records, 0);
  });
});

describe("request limits", () => {
  const MINUTE = Date.UTC(2027, 0, 1, 12, 0);
  const tooMany = (retryAfter: number, first: boolean) => (err: unknown) =>
    refused("too_many_requests")(err) && (err as DataError).details.retryAfter === retryAfter && (err as DataError).details.first === first;
  const countedWrites = () => {
    const writes: unknown[] = [];
    env.dataHooks.before = (command) => { if (command instanceof UpdateCommand) writes.push(command); };
    return writes;
  };

  test("T-002 #11: request 121 within a minute is refused, without further writes, until the next minute", async (t) => {
    let now = MINUTE + 15_000;
    t.mock.method(Date, "now", () => now);
    const data = store(), app = newApp();
    for (let i = 0; i < 120; i++) await data.countRequest(app, ada.sub, "read");
    const writes = countedWrites();

    await assert.rejects(data.countRequest(app, ada.sub, "read"), tooMany(45, true));
    await assert.rejects(data.countRequest(app, ada.sub, "read"), tooMany(45, false));
    assert.equal(writes.length, 1);

    await data.countRequest(app, bob.sub, "read");
    await data.countRequest(newApp(), ada.sub, "read");
    await assert.rejects(data.countRequest(app, ada.sub, "change"), tooMany(45, true), "changes count as requests");
    now += 45_000;
    await data.countRequest(app, ada.sub, "read");
    await data.countRequest(app, ada.sub, "change");
  });

  test("T-002 #11: change 31 is refused while reading still works", async (t) => {
    let now = MINUTE;
    t.mock.method(Date, "now", () => now);
    const data = store(), app = newApp();
    for (let i = 0; i < 30; i++) await data.countRequest(app, ada.sub, "change");
    const writes = countedWrites();

    await assert.rejects(data.countRequest(app, ada.sub, "change"), tooMany(60, true));
    await assert.rejects(data.countRequest(app, ada.sub, "change"), tooMany(60, false));
    assert.equal(writes.length, 1);

    await data.countRequest(app, ada.sub, "read");
    await data.countRequest(app, bob.sub, "change");
    await data.countRequest(newApp(), ada.sub, "change");
    now += 60_000;
    await data.countRequest(app, ada.sub, "change");
  });

  test("T-002 #11: a refusal that arrives in the next minute does not block that minute", async (t) => {
    let now = MINUTE;
    t.mock.method(Date, "now", () => now);
    const data = store({ requestsPerMinute: 1 }), app = newApp();
    await data.countRequest(app, ada.sub, "read");
    let release = () => {};
    const released = new Promise<void>((resolve) => { release = resolve; });
    env.dataHooks.before = async () => {
      env.dataHooks.before = undefined;
      await released;
    };

    const late = assert.rejects(data.countRequest(app, ada.sub, "read"), refused("too_many_requests"));
    now += 60_000;
    await data.countRequest(app, bob.sub, "read");
    release();
    await late;

    await data.countRequest(app, ada.sub, "read");
  });

  test("T-002 #11: of refusals at the same time only one is the first, and the counter expires", async (t) => {
    t.mock.method(Date, "now", () => MINUTE);
    const data = store({ requestsPerMinute: 1 }), app = newApp();
    await data.countRequest(app, ada.sub, "read");

    const results = await Promise.allSettled(Array.from({ length: 4 }, () => data.countRequest(app, ada.sub, "read")));

    assert.equal(results.filter((r) => r.status === "rejected" && r.reason.details.first).length, 1);
    assert.equal(results.filter((r) => r.status === "rejected").length, 4);
    const { Item } = await env.db.send(new GetCommand({ TableName: DATA_TABLE, Key: { pk: `LIMIT#${app}#${ada.sub}`, sk: String(MINUTE / 60_000) } }));
    assert.equal(Item?.expires, MINUTE / 1000 + 120);
  });
});

describe("how records are stored", () => {
  test("T-002 #1: a deleted record keeps no data and no person, and expires after a day", async () => {
    const data = store(), app = newApp(), id = randomUUID();
    await create(data, app, { n: 1 }, id);
    const from = Math.floor(Date.now() / 1000);
    await remove(data, app, id, 1);

    const { Item } = await env.db.send(new GetCommand({ TableName: DATA_TABLE, Key: { pk: `APP#${app}`, sk: `REC#tasks#${id}` } }));

    assert.deepEqual(Object.keys(Item!).sort(), ["deleted", "expires", "pk", "rev", "sk"]);
    assert.ok(Item!.expires >= from + 86_400 && Item!.expires <= Math.floor(Date.now() / 1000) + 86_400);
  });

  // dynalite always reads the newest state, so only the request shows this.
  test("T-002 #5: every read is strongly consistent", async () => {
    const data = store(), app = newApp(), id = randomUUID();
    const reads: any[] = [];
    env.dataHooks.before = (command) => { if (command instanceof GetCommand || command instanceof QueryCommand) reads.push(command.input); };

    await create(data, app, {}, id);
    await create(data, app, {}, id);
    await data.get(app, "tasks", id);
    await data.list(app, "tasks");
    await change(data, app, id, 1, { n: 1 });
    await data.erase(app, Date.now() + 60_000);

    assert.ok(reads.length >= 6);
    for (const input of reads) assert.equal(input.ConsistentRead, true, JSON.stringify(input));
  });
});

describe("erasing", () => {
  const later = () => Date.now() + 60_000;
  const itemsOf = async (app: string) => (await env.db.send(new QueryCommand({
    TableName: DATA_TABLE, KeyConditionExpression: "pk = :pk", ExpressionAttributeValues: { ":pk": `APP#${app}` },
  }))).Items!;
  const filled = async (data: Data, records: number) => {
    const app = newApp();
    for (let i = 0; i < records; i++) await create(data, app);
    return app;
  };
  const onlyClosed = async (app: string) => {
    const items = await itemsOf(app);
    assert.deepEqual(items, [{ pk: `APP#${app}`, sk: "STATS", closed: items[0]?.closed }]);
    assert.equal(typeof items[0]!.closed, "number");
  };

  test("T-008 #7: erasing is done only 10 seconds after closing, so that a write of that instant is still found", async () => {
    const data = new Data({ db: env.db, table: DATA_TABLE }), app = await filled(data, 2);
    const closedAt = Date.now();
    mock.timers.enable({ apis: ["Date"], now: closedAt });
    try {
      assert.equal(await data.erase(app, later()), false);
      await onlyClosed(app);
      // As if a write under way at closing had become visible only now.
      await env.db.send(new PutCommand({ TableName: DATA_TABLE, Item: { pk: `APP#${app}`, sk: `REC#tasks#${randomUUID()}` } }));
      mock.timers.setTime(closedAt + 9_999);
      assert.equal(await data.erase(app, later()), false, "the first closing counts, not the latest");
      mock.timers.setTime(closedAt + 10_000);
      assert.equal(await data.erase(app, later()), true);
    } finally {
      mock.timers.reset();
    }
    await onlyClosed(app);
    assert.equal((await itemsOf(app))[0]!.closed, closedAt);
  });

  test("T-008 #7: whether the 10 seconds are over is decided before looking for records", async () => {
    const data = new Data({ db: env.db, table: DATA_TABLE }), app = await filled(data, 1);
    const closedAt = Date.now();
    mock.timers.enable({ apis: ["Date"], now: closedAt });
    try {
      assert.equal(await data.erase(app, later()), false);
      mock.timers.setTime(closedAt + 9_999);
      // The time runs out while looking: this look may still have missed a record.
      env.dataHooks.before = (command) => { if (command instanceof QueryCommand) mock.timers.setTime(closedAt + 10_000); };
      assert.equal(await data.erase(app, later()), false);
      env.dataHooks.before = undefined;
      assert.equal(await data.erase(app, later()), true);
    } finally {
      mock.timers.reset();
    }
  });

  test("T-008 #7: closing twice keeps the first time, and asks for nothing but what was set", async () => {
    const data = store(), app = await filled(data, 1);
    const returned: string[] = [];
    env.dataHooks.before = (command) => { if (command instanceof UpdateCommand) returned.push(command.input.ReturnValues!); };

    assert.equal(await data.erase(app, later()), true);
    const first = (await itemsOf(app))[0]!.closed;
    await sleep(5);
    assert.equal(await data.erase(app, later()), true);

    assert.equal((await itemsOf(app))[0]!.closed, first);
    assert.deepEqual(returned, ["UPDATED_NEW", "UPDATED_NEW"]);
  });

  test("T-008 #7: a closing that returns no time is an error", async () => {
    const data = new Data({ db: { send: async () => ({}) } as unknown as typeof env.db, table: DATA_TABLE });

    await assert.rejects(data.erase("any", later()), /returned no time/);
  });

  test("T-008 #7: the call that closes never finishes, however slow the closing is", async () => {
    const data = new Data({ db: env.db, table: DATA_TABLE }), app = await filled(data, 1);
    mock.timers.enable({ apis: ["Date"], now: Date.now() });
    try {
      env.dataHooks.before = (command) => { if (command instanceof UpdateCommand) mock.timers.tick(10_000); };
      assert.equal(await data.erase(app, later()), false);
      assert.equal(await data.erase(app, later()), true);
    } finally {
      mock.timers.reset();
    }
  });

  test("T-008 #6: throttled erasing is not finished rather than failed, also when closing, looking and deleting", async () => {
    const throttled = () => Object.assign(new Error("slow down"), { name: "ThrottlingException" });

    for (const [kind, name] of [[UpdateCommand, "ProvisionedThroughputExceededException"], [QueryCommand, "ThrottlingException"], [DeleteCommand, "RequestLimitExceeded"]] as const) {
      const data = store(), app = await filled(data, 2);
      env.dataHooks.before = (command) => { if (command instanceof kind) throw Object.assign(throttled(), { name }); };

      assert.equal(await data.erase(app, later()), false, kind.name);

      env.dataHooks.before = undefined;
      assert.equal(await data.erase(app, later()), true, kind.name);
      await onlyClosed(app);
    }
  });

  test("T-002 #12: erasing removes every record of the app and no other, and can be repeated", async () => {
    const data = store(), app = await filled(data, 30);
    const other = `${app}-b`;
    await create(data, other);
    const deleted = randomUUID();
    await create(data, app, {}, deleted);
    await remove(data, app, deleted, 1);
    const queries: any[] = [];
    env.dataHooks.before = (command) => { if (command instanceof QueryCommand) queries.push(command.input); };

    assert.equal(await data.erase(app, later()), true);
    env.dataHooks.before = undefined;
    assert.equal(await data.erase(app, later()), true);

    await onlyClosed(app);
    assert.equal((await itemsOf(other)).length, 2);
    assert.deepEqual([queries[0].Select, queries[0].ProjectionExpression], ["SPECIFIC_ATTRIBUTES", "#pk, #sk"]);
    await assert.rejects(create(data, app), refused("signed_out"));
    assert.deepEqual(await data.status(app), { change: 0, records: 0, bytes: 0 });
  });

  test("T-002 #12: erasing continues after a failure in the middle", async () => {
    const data = store(), app = await filled(data, 40);
    let deletes = 0;
    env.dataHooks.before = (command) => { if (command instanceof DeleteCommand && ++deletes === 30) throw new Error("unavailable"); };

    await assert.rejects(data.erase(app, later()), /unavailable/);
    await sleep(50); // the other deletes of the batch finish
    assert.ok((await itemsOf(app)).length > 1);

    assert.equal(await data.erase(app, later()), true);
    await onlyClosed(app);
  });

  test("T-002 #12: erasing stops when its time is up, and a later call finishes", async () => {
    const data = store(), app = await filled(data, 60);
    env.dataHooks.before = async (command) => { if (command instanceof DeleteCommand) await sleep(600); };

    assert.equal(await data.erase(app, Date.now() + 500), false);
    env.dataHooks.before = undefined;
    assert.equal((await itemsOf(app)).length, 36, "one batch of 25 is gone");

    assert.equal(await data.erase(app, later()), true);
    await onlyClosed(app);
  });

  const conflicting = () => new TransactionConflictException({ message: "Transaction is ongoing for the item", $metadata: {} });

  test("T-002 #12: closing is repeated when a write is under way, and erasing then finishes", async () => {
    const data = store(), app = await filled(data, 2);
    let updates = 0;
    env.dataHooks.before = (command) => { if (command instanceof UpdateCommand && ++updates === 1) throw conflicting(); };

    assert.equal(await data.erase(app, later()), true);

    assert.equal(updates, 2);
    await onlyClosed(app);
  });

  test("T-002 #12: erasing returns false when closing keeps meeting writes under way", async () => {
    const data = store(), app = await filled(data, 2);
    let updates = 0;
    env.dataHooks.before = (command) => {
      if (!(command instanceof UpdateCommand)) return;
      updates++;
      throw conflicting();
    };

    assert.equal(await data.erase(app, later()), false);
    assert.equal(updates, 5);
    assert.equal(await data.erase(app, Date.now()), false);
    assert.equal(updates, 6, "no repeat when the time is up");
    assert.equal((await itemsOf(app)).length, 3, "nothing is deleted before the app is closed");
  });

  test("T-002 #12: a delete that meets a write under way means not finished, after the other deletes", async () => {
    const data = store(), app = await filled(data, 40);
    let deletes = 0;
    env.dataHooks.before = async (command) => {
      if (!(command instanceof DeleteCommand)) return;
      if (++deletes === 1) throw conflicting();
      await sleep(50);
    };

    assert.equal(await data.erase(app, later()), false);
    assert.equal((await itemsOf(app)).length, 2, "only the counters and that one record are left");

    assert.equal(await data.erase(app, later()), true);
    await onlyClosed(app);
  });

  test("T-002 #12: another failure is thrown only after the deletes under way have finished", async () => {
    const data = store(), app = await filled(data, 40);
    let deletes = 0;
    env.dataHooks.before = async (command) => {
      if (!(command instanceof DeleteCommand)) return;
      if (++deletes === 1) throw new Error("unavailable");
      await sleep(50);
    };

    await assert.rejects(data.erase(app, later()), /unavailable/);

    assert.equal((await itemsOf(app)).length, 17, "the counters, 15 records not yet begun, and the failed one");
  });

  test("T-002 #12: while records are still there after erasing began, they cannot be changed or deleted", async () => {
    const data = store(), app = newApp(), id = randomUUID();
    await create(data, app, { n: 1 }, id);
    assert.equal(await data.erase(app, 0), false);
    const items = await itemsOf(app);

    await assert.rejects(change(data, app, id, 1, { n: 2 }), refused("signed_out"));
    await assert.rejects(remove(data, app, id, 1), refused("signed_out"));

    assert.deepEqual(await itemsOf(app), items);
  });

  test("T-002 #12: erasing removes all collections, also more than 1 MB of records", async () => {
    const data = store(), app = newApp();
    for (let i = 0; i < 15; i++) await create(data, app, { s: "a".repeat(90 * 1024) });
    await data.save(app, "zz-other", randomUUID(), { rev: 0, data: {} }, ada, access());

    assert.equal(await data.erase(app, later()), true);

    await onlyClosed(app);
  });

  test("T-002 #12: a save that starts before erasing and finishes after it leaves no record", async () => {
    const data = store();

    for (const [write, code] of [
      [(app: string) => create(data, app), "signed_out"],
      [(app: string, id: string) => change(data, app, id, 1, { n: 2 }), "not_found"],
      [(app: string, id: string) => remove(data, app, id, 1), "not_found"],
    ] as const) {
      const app = newApp(), id = randomUUID();
      await create(data, app, {}, id);
      const held = holdNextTransaction();
      const result = assert.rejects(write(app, id), refused(code));
      await held.reached;
      assert.equal(await data.erase(app, later()), true);
      held.release();
      await result;
      await onlyClosed(app);
    }
  });

  test("T-002 #12: no record is left when erasing runs among parallel saves", async () => {
    const data = store(), app = await filled(data, 10);

    const before = Array.from({ length: 10 }, () => create(data, app));
    const erased = data.erase(app, later());
    const during = Array.from({ length: 10 }, () => create(data, app));
    const results = await Promise.allSettled([...before, ...during]);

    assert.equal(await erased, true);
    for (const r of results) if (r.status === "rejected") assert.ok(refused("signed_out")(r.reason), String(r.reason));
    assert.ok(results.some((r) => r.status === "rejected"));
    await onlyClosed(app);
  });
});
