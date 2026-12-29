import { setTimeout as sleep } from "node:timers/promises";
import { ConditionalCheckFailedException, TransactionCanceledException } from "@aws-sdk/client-dynamodb";
import {
  DeleteCommand, GetCommand, QueryCommand, TransactWriteCommand, UpdateCommand,
  type DynamoDBDocumentClient, type TransactWriteCommandInput,
} from "@aws-sdk/lib-dynamodb";
import type { User } from "./apps.ts";

export const DATA_LIMITS = { recordKilobytes: 100, recordsPerApp: 10000, dataMegabytesPerApp: 20, requestsPerMinute: 120, changesPerMinute: 30 };
export type DataLimits = typeof DATA_LIMITS;

type Person = Omit<User, "guest">;
export type DataRecord = { id: string; rev: number; data: object; createdAt: string; createdBy: string; changedAt: string; changedBy: string };
/** `check` throws if the person may no longer write. It is called before a write is repeated. */
export type Access = { signal: AbortSignal; check: () => Promise<void> };
export type ErrorCode = "invalid" | "signed_out" | "not_found" | "conflict" | "exists" | "deleted" | "full" | "too_large" | "too_many_requests" | "busy";
/** `current` comes with `conflict`. `retryAfter` (seconds) and `first` (the first refusal here, for the log) come with `too_many_requests`. */
type Details = { current?: DataRecord; retryAfter?: number; first?: boolean };

/**
 * A refusal with the code of the HTTP API. Its message never contains anything from a record.
 * `details` can hold a whole record: never log it, or the error as a whole. Log `code`.
 */
export class DataError extends Error {
  override readonly name = "DataError";
  readonly code: ErrorCode;
  readonly details: Details;

  constructor(code: ErrorCode, message: string, details: Details = {}) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

type Item = {
  pk: string; sk: string; rev: number; data: string; bytes: number; deleted?: boolean;
  createdAt: string; createdBy: Person; changedAt: string; changedBy: Person;
};
type Write = NonNullable<TransactWriteCommandInput["TransactItems"]>[number];

const COLLECTION = /^[a-z][a-z0-9-]{0,29}$/;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** How long a write may take in all, so that it cannot be stored long after access ended. */
export const WRITE_MILLISECONDS = 2000;
const WRITE_ATTEMPTS = 5;
const RETRY_WAIT_MILLISECONDS = 50;
/** Reasons for a cancelled transaction after which nothing was stored and trying again can work. */
const PASSING = new Set(["TransactionConflict", "ThrottlingError", "ProvisionedThroughputExceeded"]);
const CLOSE_ATTEMPTS = 5;
/** Failures of erasing after which a later call can do what this one could not. */
const LATER = new Set(["TransactionConflictException", "ProvisionedThroughputExceededException", "ThrottlingException", "RequestLimitExceeded"]);
const canWait = (err: unknown) => LATER.has((err as Error).name);
const MAX_DEPTH = 100;
const DELETED_KEPT_SECONDS = 24 * 3600;
const ERASED_AT_ONCE = 25;
/** How long after closing an app a look for its records is sure to see every write that got in before. */
const ERASE_SETTLE_MILLISECONDS = 10_000;

const key = (app: string, sk: string) => ({ pk: `APP#${app}`, sk });
const statsKey = (app: string) => key(app, "STATS");
const prefix = (collection: string) => `REC#${collection}#`;
const recordKey = (app: string, collection: string, id: string) => key(app, prefix(collection) + id);

const busy = () => new DataError("busy", "Saving took too long, probably because many people saved at once. It is safe to try again.");
const notFound = () => new DataError("not_found", "There is no such record.");

/** Full jitter: anything up to 50 ms after the first attempt, then twice as much after each further one. */
const backOff = (attempt: number, signal?: AbortSignal) => sleep(Math.random() * RETRY_WAIT_MILLISECONDS * 2 ** (attempt - 1), undefined, { signal });

/** The parser's own error quotes the text, so it is not passed on. */
function parseStored(text: string): object {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("A stored record is not valid JSON.");
  }
}

const toRecord = (item: Item): DataRecord => ({
  id: item.sk.slice(item.sk.lastIndexOf("#") + 1), rev: item.rev, data: parseStored(item.data),
  createdAt: item.createdAt, createdBy: item.createdBy.email, changedAt: item.changedAt, changedBy: item.changedBy.email,
});

function checkCollection(collection: string) {
  if (!COLLECTION.test(collection)) throw new DataError("invalid", "That is not a valid name for a collection.");
}

function checkId(id: string) {
  if (!ID.test(id)) throw new DataError("invalid", "An ID must be a UUID in lower case.");
}

function checkName(collection: string, id: string) {
  checkCollection(collection);
  checkId(id);
}

function checkWrite(collection: string, id: string, rev: number) {
  checkName(collection, id);
  if (!Number.isSafeInteger(rev) || rev < 0) throw new DataError("invalid", "That is not a valid revision.");
}

/** Whether objects and lists are nested more than `levels` deep. It looks no further than that. */
const deeperThan = (value: unknown, levels: number): boolean =>
  typeof value === "object" && value !== null && (levels === 0 || Object.values(value).some((inner) => deeperThan(inner, levels - 1)));

function toText(data: unknown): string {
  if (typeof data !== "object" || data === null || Array.isArray(data)) throw new DataError("invalid", "data must be a JSON object.");
  // Far below what would exhaust the stack when a reply wraps the record in further levels.
  if (deeperThan(data, MAX_DEPTH)) throw new DataError("invalid", "data is nested too deeply.");
  return JSON.stringify(data);
}

/** All rules about the records of apps, and all that knows how DynamoDB stores them. Who may read or write is decided by the caller. */
export class Data {
  readonly #db: DynamoDBDocumentClient;
  readonly #table: string;
  readonly limits: Readonly<DataLimits>;
  /** Who was refused in the current minute, so that asking again costs no write. */
  readonly #refused = { minute: 0, who: new Set<string>() };
  readonly #settleMilliseconds: number;

  constructor(deps: { db: DynamoDBDocumentClient; table: string; limits?: Partial<DataLimits>; settleMilliseconds?: number }) {
    this.#db = deps.db;
    this.#table = deps.table;
    this.limits = { ...DATA_LIMITS, ...deps.limits };
    this.#settleMilliseconds = deps.settleMilliseconds ?? ERASE_SETTLE_MILLISECONDS;
  }

  get #maxBytes() {
    return this.limits.dataMegabytesPerApp * 1024 ** 2;
  }

  // ---- Reading ----

  async #read<T>(itemKey: { pk: string; sk: string }, signal?: AbortSignal): Promise<T | undefined> {
    const { Item } = await this.#db.send(new GetCommand({ TableName: this.#table, Key: itemKey, ConsistentRead: true }), { abortSignal: signal });
    return Item as T | undefined;
  }

  async status(app: string): Promise<{ change: number; records: number; bytes: number }> {
    const stats = await this.#read<{ change?: number; records?: number; bytes?: number }>(statsKey(app));
    return { change: stats?.change ?? 0, records: stats?.records ?? 0, bytes: stats?.bytes ?? 0 };
  }

  async get(app: string, collection: string, id: string): Promise<DataRecord> {
    checkName(collection, id);
    const item = await this.#read<Item>(recordKey(app, collection, id));
    if (!item || item.deleted) throw notFound();
    return toRecord(item);
  }

  /** One page. `next` goes into `after` to get the following one. A page can be empty and still have a `next`. */
  async list(app: string, collection: string, after?: string): Promise<{ change: number; records: DataRecord[]; next: string | null }> {
    checkCollection(collection);
    if (after !== undefined) checkId(after);
    // Before the records: a write in between causes one extra read, never a missed one.
    const { change } = await this.status(app);
    const page = await this.#db.send(new QueryCommand({
      TableName: this.#table, ConsistentRead: true,
      KeyConditionExpression: "#pk = :pk AND begins_with(#sk, :prefix)", FilterExpression: "attribute_not_exists(#deleted)",
      ExpressionAttributeNames: { "#pk": "pk", "#sk": "sk", "#deleted": "deleted" },
      ExpressionAttributeValues: { ":pk": key(app, "").pk, ":prefix": prefix(collection) },
      ExclusiveStartKey: after === undefined ? undefined : recordKey(app, collection, after),
    }));
    const last = page.LastEvaluatedKey?.sk as string | undefined;
    return { change, records: ((page.Items ?? []) as Item[]).map(toRecord), next: last?.slice(prefix(collection).length) ?? null };
  }

  // ---- Writing ----

  /** `rev` 0 creates the record. `created` is false for a change, and for a create that had already been stored. */
  async save(app: string, collection: string, id: string, { rev, data }: { rev: number; data: unknown }, person: Person, access: Access): Promise<{ record: DataRecord; created: boolean }> {
    checkWrite(collection, id, rev);
    const text = toText(data);
    const bytes = Buffer.byteLength(text);
    if (bytes > this.limits.recordKilobytes * 1024) {
      throw new DataError("too_large", `A record can be at most ${this.limits.recordKilobytes} KB.`);
    }
    const now = new Date().toISOString();
    const who = { sub: person.sub, email: person.email };
    const item: Item = { ...recordKey(app, collection, id), rev: rev + 1, data: text, bytes, createdAt: now, createdBy: who, changedAt: now, changedBy: who };
    return this.#beforeDeadline(access, (signal) => (rev === 0 ? this.#create(app, item, access, signal) : this.#update(app, item, access, signal)));
  }

  async remove(app: string, collection: string, id: string, rev: number, access: Access): Promise<{ id: string; rev: number }> {
    checkWrite(collection, id, rev);
    return this.#beforeDeadline(access, async (signal) => {
      const itemKey = recordKey(app, collection, id);
      const before = await this.#current(itemKey, rev, signal);
      const deleted = { ...itemKey, rev: rev + 1, deleted: true, expires: Math.floor(Date.now() / 1000) + DELETED_KEPT_SECONDS };
      const failed = await this.#transact(
        this.#replacing(deleted, rev),
        this.#counting(app, "ADD #records :records, #bytes :bytes, #change :one", "attribute_not_exists(#closed)",
          { "#records": "records", "#bytes": "bytes" }, { ":records": -1, ":bytes": -before.bytes }),
        access, signal);
      if (failed) await this.#explain(app, itemKey, failed.record, signal);
      return { id, rev: rev + 1 };
    });
  }

  async #create(app: string, item: Item, access: Access, signal: AbortSignal) {
    const itemKey = { pk: item.pk, sk: item.sk };
    const failed = await this.#transact(
      { Put: { TableName: this.#table, Item: item, ConditionExpression: "attribute_not_exists(#pk)", ExpressionAttributeNames: { "#pk": "pk" } } },
      this.#counting(app, "ADD #records :one, #bytes :bytes, #change :one",
        "attribute_not_exists(#closed) AND (attribute_not_exists(#records) OR (#records < :maxRecords AND #bytes <= :room))",
        { "#records": "records", "#bytes": "bytes" },
        { ":bytes": item.bytes, ":maxRecords": this.limits.recordsPerApp, ":room": this.#maxBytes - item.bytes }),
      access, signal);
    if (!failed) return { record: toRecord(item), created: true };
    if (!failed.record) return this.#refuseByCounters(app, signal);
    const stored = await this.#read<Item>(itemKey, signal);
    if (!stored || stored.deleted) throw new DataError("deleted", "This record was deleted and cannot be created again.");
    // A repeat after a lost reply. Once the record was changed, the first content can no longer be compared.
    if (stored.createdBy.sub !== item.createdBy.sub || (stored.rev === 1 && stored.data !== item.data)) {
      throw new DataError("exists", "That ID is already used by another record.");
    }
    return { record: toRecord(stored), created: false };
  }

  /** `item` carries the creator of the request, which is replaced by the one of the stored record. */
  async #update(app: string, item: Item, access: Access, signal: AbortSignal) {
    const itemKey = { pk: item.pk, sk: item.sk };
    const rev = item.rev - 1;
    const before = await this.#current(itemKey, rev, signal);
    const next = { ...item, createdAt: before.createdAt, createdBy: before.createdBy };
    const delta = item.bytes - before.bytes;
    const grows = delta > 0;
    const failed = await this.#transact(
      this.#replacing(next, rev),
      this.#counting(app, "ADD #bytes :delta, #change :one", `attribute_not_exists(#closed)${grows ? " AND #bytes <= :room" : ""}`,
        { "#bytes": "bytes" }, { ":delta": delta, ...(grows && { ":room": this.#maxBytes - delta }) }),
      access, signal);
    if (failed) await this.#explain(app, itemKey, failed.record, signal);
    return { record: toRecord(next), created: false };
  }

  /** The stored record, if it is still at `rev`. Its size and creator then hold for as long as the write's condition does. */
  async #current(itemKey: { pk: string; sk: string }, rev: number, signal: AbortSignal): Promise<Item> {
    const item = await this.#read<Item>(itemKey, signal);
    if (!item || item.deleted) throw notFound();
    if (item.rev !== rev) throw new DataError("conflict", "Someone else changed this record.", { current: toRecord(item) });
    return item;
  }

  #replacing(item: object, rev: number): Write {
    return {
      Put: {
        TableName: this.#table, Item: { ...item }, ConditionExpression: "#rev = :rev AND attribute_not_exists(#deleted)",
        ExpressionAttributeNames: { "#rev": "rev", "#deleted": "deleted" }, ExpressionAttributeValues: { ":rev": rev },
      },
    };
  }

  /** The change to the app's counters that goes with every write. */
  #counting(app: string, update: string, condition: string, names: Record<string, string>, values: Record<string, number>): Write {
    return {
      Update: {
        TableName: this.#table, Key: statsKey(app), UpdateExpression: update, ConditionExpression: condition,
        ExpressionAttributeNames: { ...names, "#change": "change", "#closed": "closed" },
        ExpressionAttributeValues: { ...values, ":one": 1 },
      },
    };
  }

  /** Says why a change or deletion was refused. */
  async #explain(app: string, itemKey: { pk: string; sk: string }, recordFailed: boolean, signal: AbortSignal): Promise<never> {
    if (recordFailed) {
      const item = await this.#read<Item>(itemKey, signal);
      if (!item || item.deleted) throw notFound();
      throw new DataError("conflict", "Someone else changed this record.", { current: toRecord(item) });
    }
    return this.#refuseByCounters(app, signal);
  }

  async #refuseByCounters(app: string, signal: AbortSignal): Promise<never> {
    const stats = await this.#read<{ closed?: number }>(statsKey(app), signal);
    if (stats?.closed) throw new DataError("signed_out", "This app is no longer available.");
    throw new DataError("full", "This app has reached the most data it can store.");
  }

  /** One time limit for everything a write does, so that it cannot be stored long after access ended. */
  async #beforeDeadline<T>(access: Access, write: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const signal = AbortSignal.any([access.signal, AbortSignal.timeout(WRITE_MILLISECONDS)]);
    try {
      signal.throwIfAborted();
      return await write(signal);
    } catch (err) {
      if (signal.aborted && (err === signal.reason || (err as Error).name === "AbortError")) throw busy();
      throw err;
    }
  }

  /** Stores the record and the counters together, or nothing. Returns undefined when stored, else whether the record's condition failed. */
  async #transact(record: Write, counters: Write, access: Access, signal: AbortSignal): Promise<{ record: boolean } | undefined> {
    for (let attempt = 1; ; attempt++) {
      signal.throwIfAborted();
      try {
        await this.#db.send(new TransactWriteCommand({ TransactItems: [record, counters] }), { abortSignal: signal });
        return undefined;
      } catch (err) {
        if (!(err instanceof TransactionCanceledException)) throw err;
        const codes = (err.CancellationReasons ?? []).map((r) => r.Code);
        if (codes.includes("ConditionalCheckFailed")) return { record: codes[0] === "ConditionalCheckFailed" };
        if (!codes.some((code) => PASSING.has(code!))) throw err;
        if (attempt === WRITE_ATTEMPTS) throw busy();
      }
      await backOff(attempt, signal);
      await access.check();
    }
  }

  // ---- Request limits ----

  /** Counts a request of one person in one app, and refuses it when there were too many this minute. */
  async countRequest(app: string, sub: string, kind: "read" | "change"): Promise<void> {
    const now = Date.now();
    const minute = Math.floor(now / 60_000);
    const who = `${app} ${sub} ${kind}`;
    if (this.#refused.minute !== minute) {
      this.#refused.minute = minute;
      this.#refused.who.clear();
    }
    const refusal = (first: boolean) =>
      new DataError("too_many_requests", "Too many requests. Wait a moment.", { retryAfter: Math.ceil(((minute + 1) * 60_000 - now) / 1000), first });
    if (this.#refused.who.has(who)) throw refusal(false);
    const changing = kind === "change";
    const below = "attribute_not_exists(#requests) OR #requests < :max";
    try {
      await this.#db.send(new UpdateCommand({
        TableName: this.#table, Key: { pk: `LIMIT#${app}#${sub}`, sk: String(minute) },
        UpdateExpression: `SET #expires = :expires ADD #requests :one${changing ? ", #changes :one" : ""}`,
        ConditionExpression: changing ? `(${below}) AND (attribute_not_exists(#changes) OR #changes < :maxChanges)` : below,
        ExpressionAttributeNames: { "#expires": "expires", "#requests": "requests", ...(changing && { "#changes": "changes" }) },
        ExpressionAttributeValues: {
          ":expires": (minute + 2) * 60, ":one": 1, ":max": this.limits.requestsPerMinute,
          ...(changing && { ":maxChanges": this.limits.changesPerMinute }),
        },
      }));
    } catch (err) {
      if (!(err instanceof ConditionalCheckFailedException)) throw err;
      // Another request may have started a new minute meanwhile, which this refusal is not part of.
      const current = this.#refused.minute === minute;
      // Requests that were under way at the same time are refused too, but only one of them is the first.
      const first = current && !this.#refused.who.has(who);
      if (current) this.#refused.who.add(who);
      throw refusal(first);
    }
  }

  // ---- Erasing ----

  /**
   * Marks the app's counters as closed, at `now` if they are not yet. Returns when that was first done, or undefined if
   * writes under way or throttling kept it from being done.
   */
  async #close(app: string, now: number, until: number): Promise<number | undefined> {
    for (let attempt = 1; ; attempt++) {
      try {
        const { Attributes } = await this.#db.send(new UpdateCommand({
          TableName: this.#table, Key: statsKey(app), UpdateExpression: "SET #closed = if_not_exists(#closed, :now) REMOVE #records, #bytes, #change",
          ExpressionAttributeNames: { "#closed": "closed", "#records": "records", "#bytes": "bytes", "#change": "change" },
          // The role may not read items, so the time comes back from the update itself, and nothing but what was set.
          ExpressionAttributeValues: { ":now": now }, ReturnValues: "UPDATED_NEW",
        }));
        const closedAt: unknown = Attributes?.closed;
        if (typeof closedAt !== "number") throw new Error("Closing an app's data returned no time.");
        return closedAt;
      } catch (err) {
        if (!canWait(err)) throw err;
        if (attempt === CLOSE_ATTEMPTS || Date.now() >= until) return undefined;
      }
      await backOff(attempt);
    }
  }

  /** Deletes all at once, and waits for all of them. Returns false if a write under way or throttling kept one from being deleted. */
  async #deleteAll(keys: Record<string, unknown>[]): Promise<boolean> {
    const results = await Promise.allSettled(keys.map((Key) => this.#db.send(new DeleteCommand({ TableName: this.#table, Key }))));
    const failures = results.flatMap((r) => (r.status === "rejected" ? [r.reason] : []));
    const fault = failures.find((err) => !canWait(err));
    if (fault) throw fault;
    return failures.length === 0;
  }

  /** A page of the keys of an app's records, or undefined if throttling kept it from being read. */
  async #keys(app: string, start?: Record<string, unknown>) {
    try {
      return await this.#db.send(new QueryCommand({
        TableName: this.#table, ConsistentRead: true, ExclusiveStartKey: start,
        KeyConditionExpression: "#pk = :pk AND begins_with(#sk, :prefix)",
        // The control plane's role may read the keys only.
        ProjectionExpression: "#pk, #sk", Select: "SPECIFIC_ATTRIBUTES",
        ExpressionAttributeNames: { "#pk": "pk", "#sk": "sk" },
        ExpressionAttributeValues: { ":pk": key(app, "").pk, ":prefix": "REC#" },
      }));
    } catch (err) {
      if (!canWait(err)) throw err;
      return undefined;
    }
  }

  /**
   * Removes every record of an app, for good. Returns false when it could not finish, for example by `until` (milliseconds),
   * or cannot yet be sure to have found everything: call it again later.
   */
  async erase(app: string, until: number): Promise<boolean> {
    // Taken before closing, so that the call that closes can never be the one that finishes, however slow it is.
    const now = Date.now();
    // First, so that no write that is under way can leave a record behind.
    const closedAt = await this.#close(app, now, until);
    if (closedAt === undefined) return false;
    // Decided before looking: a query right after closing can miss a record that was stored in the same instant.
    const settled = now - closedAt >= this.#settleMilliseconds;
    let start: Record<string, unknown> | undefined;
    do {
      const page = await this.#keys(app, start);
      if (!page) return false;
      const keys = page.Items ?? [];
      let finished = true;
      for (let i = 0; i < keys.length; i += ERASED_AT_ONCE) {
        if (Date.now() >= until) return false;
        finished = (await this.#deleteAll(keys.slice(i, i + ERASED_AT_ONCE))) && finished;
      }
      if (!finished) return false;
      start = page.LastEvaluatedKey;
    } while (start);
    return settled;
  }
}
