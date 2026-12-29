import { isDailyRun } from "./alerts.ts";
import { packageApp, usedLibraries } from "./export.ts";
import { randomBytes } from "node:crypto";
import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { GetCommand, PutCommand, QueryCommand, ScanCommand, UpdateCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { sha256 } from "./tokens.ts";

export type User = { sub: string; email: string; guest: boolean };
export type Audience = "private" | "people" | "company";
/** Who may change an app's shared data. "everyone" means everyone who can open the app. */
export type DataWriters = "owner" | "everyone";
export type FileInput = { path: string; body: Uint8Array };
export type FileInfo = { path: string; bytes: number; sha256: string };
/** `sub` is filled in when an invited person first opens the app. From then on the name alone is not enough. */
type Person = { email: string; sub?: string; invitedAt?: string };
export type App = {
  name: string; owner: Omit<User, "guest">; audience: Audience; people: Person[];
  /** Missing means "owner". Read it with `dataWriters`. */
  dataWriters?: DataWriters;
  /** Set while nobody may open the app. If an admin did it, the owner cannot undo it. */
  offline?: { by: "owner" | "admin"; at: string };
  /** When the files are erased. Until then the app is only offline and can be brought back. */
  deleteAfter?: string;
  /**
   * Set for good. The record stays, so that the name is never used again. `at` is when erasing began, and `erasedAt`
   * when it was done, which apps erased by earlier versions do not have.
   */
  deleted?: { at: string; erased: boolean; erasedAt?: string };
  /** Versions being erased. They can no longer go live, and an interrupted erasure continues later. */
  erasing?: string[];
  live?: string; epoch: number; rev: number; createdAt: string; updatedAt: string;
};
export type Version = { version: string; status: "draft" | "published" | "erased"; files: FileInfo[]; by: string; createdAt: string; rev: number };

export interface Files {
  put(key: string, body: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array>;
  list(prefix: string): Promise<{ key: string; bytes: number }[]>;
  /** Deletes everything whose key starts with this. */
  erase(prefix: string): Promise<void>;
  /** An address that downloads this one file and works for a few minutes, for anyone who has it. */
  link(key: string, fileName: string): Promise<string>;
}
export interface Edge {
  /** Stores what `read` returns, calling it again if another write got in between. */
  update(app: string, read: () => Promise<string>): Promise<void>;
  /** What is stored now, by app name. */
  all(): Promise<Map<string, string>>;
}

export interface AppData {
  /**
   * Removes the app's shared data. False means: call it again later, because time ran out at `until` (milliseconds) or
   * it cannot yet be sure to have found everything.
   */
  erase(app: string, until: number): Promise<boolean>;
}

/** A refusal that is safe and useful to show to the user. Anything else is a fault. */
export class Refused extends Error {}
/** The owner has to confirm on a page of Aeppchen, where an assistant cannot do it for them. */
export class ConfirmFirst extends Refused {}

export type Event = { action: string; at: string; by: { email: string }; [detail: string]: unknown };
export type KnownPerson = User & { seenAt: string };

export const APP_NAME = /^[a-z][a-z0-9-]{0,29}[a-z0-9]$/;
/** Shown in the history for what Aeppchen does by itself. */
const SYSTEM: User = { sub: "aeppchen", email: "aeppchen", guest: false };
const RESERVED = new Set(["admin", "api", "app", "apps", "auth", "help", "login", "mail", "aeppchen", "status", "www"]);
// Words that make an app's address look like a company login page, and encoded look-alike letters (xn--).
const MISLEADING = /^xn--|(^|-)(log-?in|log-?on|sign-?in|sso|o?auth|mfa|password|entra|microsoft|okta)(-|$)/;
const MAX_FILES = 300;
/** Generous, against mistakes and assistants stuck in a loop. An installation can change them. Nothing live is ever removed. */
export const LIMITS = { versionMegabytes: 25, versionsPerApp: 20, draftDays: 7, appsPerPerson: 25, changesPerHour: 200 };
export type Limits = typeof LIMITS;
/** After this, an unused invitation no longer works: the company may have given the name to someone else. */
const INVITATION_DAYS = 30;
export const UNDO_DAYS = 23;
/**
 * `app`: how long one app's shared data may take, so that a large app does not hold up the others. `run`: after this long
 * a run begins nothing new, which keeps it well within the Lambda's 60 seconds. The rest waits for the next run.
 */
const ERASE_MILLISECONDS = { app: 10_000, run: 30_000 };
/**
 * A failure to erase data is left to the next run. From this long after erasing began (`deleted.at`, not the day the
 * owner deleted the app), a failure fails the run, which is reported.
 */
const ERASE_FAILURE_GRACE_MILLISECONDS = 3600_000;
/** An app that is still not erased this long after erasing began fails the run, also without any error. */
const ERASE_OVERDUE_MILLISECONDS = 24 * 3600_000;

const key = (name: string, sk: string) => ({ pk: `APP#${name}`, sk });
export const fileKey = (name: string, version: string, path = "") => `apps/${name}/${version}/${path}`;
const edgeValue = (app: App) => `${app.live ?? "none"} ${app.epoch}`;
const isErasing = (app: App, version: string) => Boolean(app.erasing?.includes(version));
const timestamp = () => new Date().toISOString();
const eraseDate = () => new Date(Date.now() + UNDO_DAYS * 24 * 3600_000).toISOString();
/**
 * Since when an app has been due or being erased. One with only versions to erase has no such date and counts from its
 * last change: it goes behind all that was due before that, and ahead of all that becomes due later.
 */
const waitingSince = (app: App) => app.deleted?.at ?? app.deleteAfter ?? app.updatedAt;
const isOverdue = (app: App) =>
  !app.deleted?.erased && Boolean(app.deleted || app.deleteAfter) && Date.now() - Date.parse(waitingSince(app)) >= ERASE_OVERDUE_MILLISECONDS;
const newVersion = () => `${timestamp().replace(/\D/g, "").slice(0, 14)}-${randomBytes(3).toString("hex")}`;
const conflict = "Someone else changed this app at the same time. Look at it again with get_app, then retry.";

/** An invitation without a date is from before dates were kept, and counts from the last change to the app. */
export const invitation = (app: App, p: Person): "used" | "waiting" | "expired" =>
  p.sub ? "used" : Date.now() - Date.parse(p.invitedAt ?? app.updatedAt) < INVITATION_DAYS * 24 * 3600_000 ? "waiting" : "expired";

export const dataWriters = (app: App): DataWriters => app.dataWriters ?? "owner";

/** All rules about apps live here, including who may do what. */
export class Apps {
  readonly #db: DynamoDBDocumentClient;
  readonly #table: string;
  readonly #files: Files;
  readonly #edge: Edge;
  readonly #limits: Limits;
  readonly #data: AppData;
  readonly #eraseMilliseconds: typeof ERASE_MILLISECONDS;

  constructor(deps: {
    db: DynamoDBDocumentClient; table: string; files: Files; edge: Edge; data: AppData; limits?: Partial<Limits>;
    eraseMilliseconds?: Partial<typeof ERASE_MILLISECONDS>;
  }) {
    this.#db = deps.db;
    this.#table = deps.table;
    this.#files = deps.files;
    this.#edge = deps.edge;
    this.#limits = { ...LIMITS, ...deps.limits };
    this.#data = deps.data;
    this.#eraseMilliseconds = { ...ERASE_MILLISECONDS, ...deps.eraseMilliseconds };
  }

  // ---- Records ----

  async #get<T>(name: string, sk: string): Promise<T | undefined> {
    const { Item } = await this.#db.send(new GetCommand({ TableName: this.#table, Key: key(name, sk), ConsistentRead: true }));
    return Item as T | undefined;
  }

  /** Writes a record only if it has not changed since it was read. `rev` 0 means it must not exist yet. */
  async #save<T extends { rev: number }>(name: string, sk: string, record: T, extra: object = {}): Promise<T> {
    const next = { ...record, rev: record.rev + 1 };
    try {
      await this.#db.send(new PutCommand({
        TableName: this.#table,
        Item: { ...next, ...key(name, sk), ...extra },
        ...(record.rev === 0
          ? { ConditionExpression: "attribute_not_exists(pk)" }
          : { ConditionExpression: "rev = :rev", ExpressionAttributeValues: { ":rev": record.rev } }),
      }));
    } catch (err) {
      if (err instanceof ConditionalCheckFailedException) throw new Refused(conflict);
      throw err;
    }
    return next;
  }

  #saveApp(app: App) {
    return this.#save(app.name, "META", { ...app, updatedAt: timestamp() }, { ownerSub: app.owner.sub });
  }

  async #event(user: User, app: string, action: string, data: object = {}) {
    const at = timestamp();
    console.log(JSON.stringify({ at, app, action, by: user.email, ...data }));
    await this.#db.send(new PutCommand({
      TableName: this.#table,
      Item: { ...key(app, `EVENT#${at}#${randomBytes(4).toString("hex")}`), action, at, by: user, ...data },
    }));
  }

  #refuseGuests(user: User) {
    if (user.guest) throw new Refused("Guests can open apps they are invited to, but cannot create or manage apps.");
  }

  async #owned(user: User, name: string): Promise<App> {
    this.#refuseGuests(user);
    const app = await this.#get<App>(name, "META");
    if (app?.owner.sub !== user.sub || app.deleted) throw new Refused("You do not own an app with that name. Use list_apps to see yours.");
    return app;
  }

  /** For changes, which make no sense while the app is waiting to be erased. */
  async #ownedToChange(user: User, name: string): Promise<App> {
    const app = await this.#owned(user, name);
    if (app.deleteAfter) throw new Refused("This app is deleted and will be erased. Bring it back online first.");
    return app;
  }

  /** For admins. The caller must have checked that. `rev` is the state the admin was looking at. */
  async #asAdmin(name: string, rev: number): Promise<App> {
    const app = await this.#get<App>(name, "META");
    if (!app || app.deleted) throw new Refused("There is no app with that name.");
    if (app.rev !== rev) throw new Refused(conflict);
    return app;
  }

  async #ownedOrNew(user: User, name: string): Promise<App> {
    this.#refuseGuests(user);
    const existing = await this.#get<App>(name, "META");
    if (existing) {
      if (existing.deleted) throw new Refused("That name was used before and cannot be used again. Choose another.");
      if (existing.owner.sub !== user.sub) throw new Refused("That name belongs to someone else. Choose another.");
      return this.#ownedToChange(user, name);
    }
    if (!APP_NAME.test(name) || RESERVED.has(name)) throw new Refused("That name is not available. Choose another.");
    if (MISLEADING.test(name)) throw new Refused("That name could be mistaken for a login page. Choose another.");
    const { appsPerPerson } = this.#limits;
    if ((await this.list(user)).filter((a) => !a.deleteAfter).length >= appsPerPerson) {
      throw new Refused(`You have ${appsPerPerson} apps, which is the most one person can have here. Delete one you no longer need, or ask an admin.`);
    }
    const now = timestamp();
    const app = await this.#saveApp({ name, owner: { sub: user.sub, email: user.email }, audience: "private", people: [], epoch: 1, rev: 0, createdAt: now, updatedAt: now });
    await this.#event(user, name, "create");
    return app;
  }

  /** `app` must have been read first: that order is what stops a version from going live while it is being erased. */
  async #version(app: App, version: string): Promise<Version> {
    const found = await this.#get<Version>(app.name, `VERSION#${version}`);
    if (found?.status === "erased" || isErasing(app, version)) throw new Refused("That version was erased.");
    if (!found) throw new Refused("That version does not exist.");
    return found;
  }

  /** The edge always gets the current record, so overlapping changes cannot leave an old version live. */
  #syncEdge(name: string) {
    return this.#edge.update(name, async () => {
      const app = await this.#get<App>(name, "META");
      return edgeValue(app!);
    });
  }

  /** Runs every few minutes, for changes that were saved but never reached the edge. Returns the apps it repaired. */
  async repairEdge(runEnd = this.#runEnd()): Promise<string[]> {
    const [apps, stored] = await Promise.all([this.all(), this.#edge.all()]);
    // syncEdge reads the record again, so a change made meanwhile is never overwritten with this older list.
    const outdated = apps.filter((a) => (a.live || stored.has(a.name)) && stored.get(a.name) !== edgeValue(a)).map((a) => a.name);
    const repaired: string[] = [];
    for (const name of outdated) {
      if (Date.now() >= runEnd) break;
      await this.#syncEdge(name);
      repaired.push(name);
    }
    if (repaired.length) console.log(JSON.stringify({ action: "repair_edge", apps: repaired }));
    return repaired;
  }

  /** Records a saved change and sends it to the edge. A failure there must be reported: visitors still get the old state. */
  async #finish({ name, live, deleteAfter, deleted }: App, event?: Promise<void>) {
    const [synced, logged] = await Promise.allSettled([live || deleted ? this.#syncEdge(name) : undefined, event]);
    if (synced.status === "rejected") {
      console.error(synced.reason);
      // Publishing what is already live only sends the saved state again. Repeating the original call could undo a newer change.
      throw new Refused(
        "The change was saved but has NOT taken effect for visitors yet, so people who were removed may still have the app open. " +
        "This is repaired automatically within about 5 minutes. Do not repeat the original call." +
        (deleteAfter || deleted ? "" : ` To retry now, call publish with version ${live}.`));
    }
    if (logged.status === "rejected") throw logged.reason;
  }

  // ---- Publishing ----

  #checkBase(app: App, basedOn?: string) {
    if (app.live && basedOn !== app.live) {
      throw new Refused(
        `The live version is ${app.live}, but this change was based on ${basedOn ?? "an unknown version"}. ` +
        "Read the live files with get_source, apply the change to them, and pass that version as based_on.");
    }
  }

  async #addFiles(name: string, draft: Version, files: FileInput[]): Promise<Version> {
    const known = new Map(draft.files.map((f) => [f.path, f]));
    for (const file of files) {
      const info = { path: file.path, bytes: file.body.length, sha256: sha256(file.body) };
      const before = known.get(file.path);
      // Sending the same file again is a safe retry. Different content could race with publishing, so it needs a new version.
      if (before && before.sha256 !== info.sha256) throw new Refused(`${file.path} was already sent with other content. Start a new version.`);
      known.set(file.path, info);
    }
    if (known.size > MAX_FILES) throw new Refused(`An app can have at most ${MAX_FILES} files.`);
    const megabytes = [...known.values()].reduce((sum, f) => sum + f.bytes, 0) / 1024 ** 2;
    if (megabytes > this.#limits.versionMegabytes) {
      throw new Refused(`An app can be at most ${this.#limits.versionMegabytes} MB, and this one would be ${megabytes.toFixed(1)} MB. Leave out or shrink large files.`);
    }
    // Record the files before storing them: publish refuses while a recorded file is missing.
    const saved = await this.#save(name, `VERSION#${draft.version}`, { ...draft, files: [...known.values()] });
    await Promise.all(files.map((f) => this.#files.put(fileKey(name, draft.version, f.path), f.body)));
    return saved;
  }

  async #makeLive(user: User, app: App, version: Version, action: string): Promise<App> {
    const changed = app.live !== version.version;
    const current = changed ? await this.#saveApp({ ...app, live: version.version }) : app;
    const event = changed ? this.#event(user, app.name, action, { version: version.version, previous: app.live }) : undefined;
    // Also when nothing changed, so a retry repairs a failed sync.
    await this.#finish(current, event);
    return current;
  }

  async addFiles(user: User, name: string, files: FileInput[], version?: string): Promise<Version> {
    if (!version) {
      await this.#ownedOrNew(user, name);
      const draft: Version = { version: newVersion(), status: "draft", files: [], by: user.email, createdAt: timestamp(), rev: 0 };
      return this.#addFiles(name, draft, files);
    }
    const app = await this.#ownedToChange(user, name);
    const draft = await this.#version(app, version);
    if (draft.status !== "draft") throw new Refused("That version has been published and cannot change. Start a new one.");
    return this.#addFiles(name, draft, files);
  }

  async publish(user: User, name: string, version: string, basedOn?: string) {
    const app = await this.#ownedToChange(user, name);
    let target = await this.#version(app, version);
    if (app.live !== version) this.#checkBase(app, basedOn);
    if (target.status === "draft") {
      if (!target.files.some((f) => f.path === "index.html")) throw new Refused("index.html is required at the top level.");
      const prefix = fileKey(name, version);
      const stored = new Set((await this.#files.list(prefix)).map((f) => f.key.slice(prefix.length)));
      const missing = target.files.filter((f) => !stored.has(f.path)).map((f) => f.path);
      if (missing.length) throw new Refused(`These files did not arrive. Send them again: ${missing.join(", ")}`);
      target = await this.#save(name, `VERSION#${version}`, { ...target, status: "published" });
    }
    return { app: await this.#makeLive(user, app, target, "publish"), version: target };
  }

  async deploy(user: User, name: string, files: FileInput[], basedOn?: string) {
    if (!files.some((f) => f.path === "index.html")) throw new Refused("index.html is required at the top level.");
    const existing = await this.#get<App>(name, "META");
    if (existing?.owner.sub === user.sub && !existing.deleteAfter) this.#checkBase(existing, basedOn); // before storing anything
    const draft = await this.addFiles(user, name, files);
    return this.publish(user, name, draft.version, basedOn);
  }

  async rollback(user: User, name: string, version: string) {
    const app = await this.#ownedToChange(user, name);
    const target = await this.#version(app, version);
    if (target.status !== "published") throw new Refused("That version was never published.");
    return { app: await this.#makeLive(user, app, target, "rollback"), version: target };
  }

  // ---- Reading ----

  async list(user: User): Promise<App[]> {
    const { Items } = await this.#db.send(new QueryCommand({
      TableName: this.#table, IndexName: "byOwner",
      KeyConditionExpression: "ownerSub = :sub", ExpressionAttributeValues: { ":sub": user.sub },
    }));
    return ((Items ?? []) as App[]).filter((a) => !a.deleted);
  }

  /** Every app, deleted ones included, for admins. The caller must have checked that. Only app records are in this index, so the scan is small. */
  async all(): Promise<App[]> {
    const found: App[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const page = await this.#db.send(new ScanCommand({ TableName: this.#table, IndexName: "byOwner", ExclusiveStartKey: start }));
      found.push(...((page.Items ?? []) as App[]));
      start = page.LastEvaluatedKey;
    } while (start);
    return found;
  }

  async details(user: User, name: string): Promise<{ app: App; versions: Version[] }> {
    const app = await this.#owned(user, name);
    const { Items } = await this.#db.send(new QueryCommand({
      TableName: this.#table, KeyConditionExpression: "pk = :pk AND begins_with(sk, :v)",
      ExpressionAttributeValues: { ":pk": key(name, "").pk, ":v": "VERSION#" }, ScanIndexForward: false, Limit: 20,
    }));
    return { app, versions: (Items ?? []) as Version[] };
  }

  async source(user: User, name: string, version?: string, path?: string): Promise<{ version: Version; file?: FileInfo; body?: Uint8Array }> {
    const app = await this.#owned(user, name);
    const wanted = version ?? app.live;
    if (!wanted) throw new Refused("This app has not been published yet.");
    const found = await this.#version(app, wanted);
    if (!path) return { version: found };
    const file = found.files.find((f) => f.path === path);
    if (!file) throw new Refused("That file does not exist in this version.");
    return { version: found, file, body: await this.#files.get(fileKey(name, wanted, path)) };
  }

  /** Packs the live version with the libraries it uses, and returns a download address that works for a few minutes. */
  async export(user: User, name: string): Promise<string> {
    const { version: { version, files: infos } } = await this.source(user, name);
    await this.countChange(user);
    const load = async (key: string, path: string) => ({ path, body: await this.#files.get(key) });
    const files = await Promise.all(infos.map((f) => load(fileKey(name, version, f.path), f.path)));
    const libraries = usedLibraries(files);
    const keys = (await Promise.all(libraries.map((l) => this.#files.list(`lib/${l}/`)))).flat().map((f) => f.key);
    const packed = packageApp(name, version, files, libraries, await Promise.all(keys.map((k) => load(k, k))));
    const key = `exports/${name}/${randomBytes(16).toString("hex")}.zip`; // S3 removes these after a day
    await this.#files.put(key, packed);
    await this.#event(user, name, "export", { version });
    return this.#files.link(key, `${name}.zip`);
  }

  // ---- Access ----

  /**
   * `confirmedRev` is missing unless the owner confirmed on a page. It must be the state they saw there, also when
   * nothing gets wider any more: a used or old confirmation never counts again.
   */
  #checkClick(app: App, confirmedRev: number | undefined, needed: boolean, otherwise: string) {
    if (confirmedRev === undefined) {
      if (needed) throw new ConfirmFirst(otherwise);
    } else if (confirmedRev !== app.rev) throw new Refused("The app changed in the meantime. Start again.");
  }

  /** `confirmedRev` is the state of the app that the owner saw when confirming, and is needed to open it to the company. */
  async setAccess(user: User, name: string, audience: Audience, emails: string[], confirmedRev?: number): Promise<App> {
    if ((audience === "people") !== emails.length > 0) throw new Refused("List people when audience is people, and only then.");
    const app = await this.#ownedToChange(user, name);
    const widens = audience === "company" && app.audience !== "company";
    this.#checkClick(app, confirmedRev, widens, "Only the owner can open an app to the whole company, on a page of Aeppchen.");
    const known = new Map(app.people.map((p) => [p.email, p]));
    const people = [...new Set(emails.map((e) => e.toLowerCase()))].map((email): Person => {
      const before = known.get(email);
      return before?.sub ? before : { email, invitedAt: timestamp() };
    });
    // A new epoch ends every open session, so removed people lose access at once and others sign in again silently.
    const saved = await this.#saveApp({ ...app, audience, people, epoch: app.epoch + 1 });
    const event = this.#event(user, name, "set_access", { audience, people: people.map((p) => p.email) });
    await this.#finish(saved, event);
    return saved;
  }

  /**
   * Letting everyone change data needs the owner's click, whoever can open the app: hidden instructions could make an
   * assistant ask for it, and changed records have no undo. No new epoch: the data API reads this on every request.
   */
  async setDataAccess(user: User, name: string, writers: DataWriters, confirmedRev?: number): Promise<App> {
    const app = await this.#ownedToChange(user, name);
    const widens = writers === "everyone" && dataWriters(app) !== "everyone";
    this.#checkClick(app, confirmedRev, widens, "Only the owner can let everyone change an app's data, on a page of Aeppchen.");
    const saved = await this.#saveApp({ ...app, dataWriters: writers });
    await this.#event(user, name, "set_data_access", { writers });
    return saved;
  }

  /** Decides whether someone may view an app. Returns null both for "no" and for "no such app". */
  async open(user: User, name: string): Promise<App | null> {
    const app = await this.#mayOpen(user, name);
    // Only said to people who could open it. Nobody gets a session, and taking it offline ended the open ones.
    if (app?.offline) throw new Refused(`This app was taken offline by ${app.offline.by === "admin" ? "an admin" : "its owner"}.`);
    return app;
  }

  async #mayOpen(user: User, name: string, retries = 3): Promise<App | null> {
    const app = await this.#get<App>(name, "META");
    if (!app?.live || app.deleted) return null;
    if (app.owner.sub === user.sub) return app;
    if (app.audience === "company") return user.guest ? null : app;
    if (app.audience !== "people") return null;
    if (app.people.some((p) => p.sub === user.sub)) return app;
    const invited = app.people.find((p) => p.email === user.email && invitation(app, p) === "waiting");
    if (!invited) return null;
    try {
      return await this.#saveApp({ ...app, people: app.people.map((p) => (p === invited ? { ...p, sub: user.sub } : p)) });
    } catch (err) {
      // Someone else opened or changed the app at the same moment. Decide again from the new record.
      if (err instanceof Refused && retries > 0) return this.#mayOpen(user, name, retries - 1);
      throw err;
    }
  }
  // ---- Offline, deleting and erasing ----

  async #setOffline(user: User, app: App, by: "owner" | "admin", deleteAfter?: string): Promise<App> {
    // A new epoch ends every open session.
    const saved = await this.#saveApp({ ...app, offline: { by, at: timestamp() }, deleteAfter, epoch: app.epoch + 1 });
    await this.#finish(saved, this.#event(user, app.name, deleteAfter && !app.deleteAfter ? "delete" : "take_offline", { as: by, deleteAfter }));
    return saved;
  }

  async #setOnline(user: User, app: App, by: "owner" | "admin"): Promise<App> {
    if (!app.offline) return app;
    const saved = await this.#saveApp({ ...app, offline: undefined, deleteAfter: undefined });
    await this.#finish(saved, this.#event(user, app.name, "bring_online", { as: by }));
    return saved;
  }

  async #ownedUnlessAdminActed(user: User, name: string): Promise<App> {
    const app = await this.#owned(user, name);
    if (app.offline?.by === "admin") throw new Refused("An admin took this app offline. Only an admin can change that.");
    return app;
  }

  async takeOffline(user: User, name: string) {
    const app = await this.#ownedUnlessAdminActed(user, name);
    return app.offline ? app : this.#setOffline(user, app, "owner");
  }

  async bringOnline(user: User, name: string) {
    return this.#setOnline(user, await this.#ownedUnlessAdminActed(user, name), "owner");
  }

  /** Offline at once, erased after `UNDO_DAYS` days. */
  async delete(user: User, name: string) {
    const app = await this.#ownedUnlessAdminActed(user, name);
    return app.deleteAfter ? app : this.#setOffline(user, app, "owner", eraseDate());
  }

  async eraseVersion(user: User, name: string, version: string): Promise<void> {
    const app = await this.#ownedToChange(user, name);
    if (app.live === version) throw new Refused("That version is live. Publish another one first, then erase it.");
    await this.#version(app, version);
    // Saved on the app's own record, so it cannot overlap with making that version live.
    await this.#saveApp({ ...app, erasing: [...(app.erasing ?? []), version] });
    await this.#event(user, name, "erase_version", { version });
    // The owner asked for it and waits for the answer, so no time limit cuts it short.
    await this.#continueErasing(name, Infinity);
    if ((await this.#get<Version>(name, `VERSION#${version}`))?.status !== "erased") {
      throw new Refused("That version is not erased yet. It can no longer go live, and erasing it continues within about 5 minutes.");
    }
  }

  #runEnd() {
    return Date.now() + this.#eraseMilliseconds.run;
  }

  /** Saves that a version's files are gone. False if it is not saved as erased, because something else changed it first. */
  async #markVersionErased(name: string, record: Version): Promise<boolean> {
    const sk = `VERSION#${record.version}`;
    try {
      // The names of files can say a lot too.
      await this.#save(name, sk, { ...record, status: "erased", files: [] });
      return true;
    } catch (err) {
      if (!(err instanceof Refused)) throw err;
      return (await this.#get<Version>(name, sk))?.status === "erased";
    }
  }

  /**
   * Erases the `listed` versions, or all of a deleted app, whose files are gone already. Those saved as erased are not
   * touched again, so that every run gets further. True if all are now saved as erased, false also when time ran out.
   */
  async #eraseVersions(name: string, runEnd: number, listed?: string[]): Promise<boolean> {
    const records = new Map((await this.#records<Version>(name, "VERSION#")).map((r) => [r.version, r]));
    let all = true;
    for (const version of listed ?? records.keys()) {
      const record = records.get(version);
      if (record?.status === "erased") continue;
      if (Date.now() >= runEnd) return false;
      if (listed) {
        await this.#files.erase(fileKey(name, version));
        await this.#files.erase(`exports/${name}/`); // a recent export may contain it
      }
      if (record) all = (await this.#markVersionErased(name, record)) && all;
    }
    return all;
  }

  /** True once all shared data of a deleted app is certainly gone. */
  async #eraseData({ name, deleted }: App, runEnd: number): Promise<boolean> {
    try {
      return await this.#data.erase(name, Math.min(Date.now() + this.#eraseMilliseconds.app, runEnd));
    } catch (err) {
      // Only the error's name: messages about data can quote it.
      const error = (err as Error).name;
      if (Date.now() - Date.parse(deleted!.at) >= ERASE_FAILURE_GRACE_MILLISECONDS) {
        throw new Error(`Erasing the shared data of ${name} keeps failing (${error}).`);
      }
      console.warn(JSON.stringify({ action: "erase_data_postponed", app: name, error }));
      return false;
    }
  }

  async #markErased(app: App) {
    try {
      await this.#saveApp({ ...app, erasing: undefined, deleted: { ...app.deleted!, erased: true, erasedAt: timestamp() } });
    } catch (err) {
      // Another run erased the same app meanwhile and saved first. If it was something else, the next run tries again.
      if (!(err instanceof Refused)) throw err;
    }
  }

  async #checkOverdue(app: App) {
    if (!isOverdue(app)) return;
    // Read again: this run may just have begun or finished it, or the owner may have brought it back.
    if (isOverdue((await this.#get<App>(app.name, "META"))!)) throw new Error(`${app.name} is still not erased a day after erasing was due.`);
  }

  /** Can be repeated after a failure, and does nothing when there is nothing left to erase. */
  async #continueErasing(name: string, runEnd = this.#runEnd()): Promise<void> {
    const app = (await this.#get<App>(name, "META"))!;
    if (app.deleted && !app.deleted.erased) {
      await this.#files.erase(`apps/${name}/`);
      await this.#files.erase(`exports/${name}/`);
      // The shared data first: its time is limited, and the records of many versions must not hold it up.
      const dataErased = await this.#eraseData(app, runEnd);
      const versionsErased = await this.#eraseVersions(name, runEnd);
      if (dataErased && versionsErased) await this.#markErased(app);
    } else if (app.erasing?.length && !app.deleted) {
      // While any is left, the whole list stays, and a later run goes on with it.
      if (await this.#eraseVersions(name, runEnd, app.erasing)) await this.#saveApp({ ...app, erasing: undefined });
    }
  }

  async #records<T>(name: string, prefix: string): Promise<T[]> {
    const found: T[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const page = await this.#db.send(new QueryCommand({
        TableName: this.#table, KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)", ConsistentRead: true,
        ExpressionAttributeValues: { ":pk": key(name, "").pk, ":prefix": prefix }, ExclusiveStartKey: start,
      }));
      found.push(...((page.Items ?? []) as T[]));
      start = page.LastEvaluatedKey;
    } while (start);
    return found;
  }

  async #deleteForGood(user: User | null, app: App, runEnd?: number): Promise<void> {
    const at = timestamp();
    const saved = await this.#saveApp({
      ...app, live: undefined, audience: "private", people: [], offline: app.offline ?? { by: "admin", at }, deleteAfter: undefined,
      deleted: { at, erased: false }, epoch: app.epoch + 1,
    });
    const event = this.#event(user ?? SYSTEM, app.name, "erase");
    // Erase even if the edge cannot be told yet: without the files there is nothing left to show.
    const [told, erased] = await Promise.allSettled([this.#finish(saved, event), this.#continueErasing(app.name, runEnd)]);
    if (erased.status === "rejected") throw erased.reason;
    if (told.status === "rejected") throw told.reason;
  }

  /** Runs every few minutes: erases what is due, and continues what was interrupted. */
  async cleanUp(runEnd = this.#runEnd()): Promise<void> {
    let failed: unknown;
    const oldestFirst = (await this.all()).sort((a, b) => waitingSince(a).localeCompare(waitingSince(b)));
    for (const app of oldestFirst) {
      try {
        if (Date.now() < runEnd) await this.#cleanUpApp(app, runEnd);
        await this.#checkOverdue(app);
      } catch (err) {
        console.error(app.name, err);
        failed = err;
      }
    }
    if (failed) throw failed;
  }

  async #cleanUpApp(app: App, runEnd: number) {
    if (!app.deleted && app.deleteAfter && Date.parse(app.deleteAfter) <= Date.now()) {
      // Read it again: the list can be a little old, and the owner may just have brought it back.
      const current = await this.#get<App>(app.name, "META");
      if (current?.rev === app.rev) await this.#deleteForGood(null, current, runEnd);
    } else if (app.erasing?.length || (app.deleted && !app.deleted.erased)) {
      await this.#continueErasing(app.name, runEnd);
    }
  }

  /** The scheduled run, every 5 minutes. One part failing does not stop the others. */
  async cleanUpAll(time: Date): Promise<void> {
    const daily = isDailyRun(time);
    const runEnd = this.#runEnd();
    const results = await Promise.allSettled([
      this.repairEdge(runEnd),
      this.cleanUp(runEnd).finally(() => (daily ? this.tidy(runEnd) : undefined)),
    ]);
    for (const r of results) if (r.status === "rejected") throw r.reason;
  }

  /** Runs once a day: erases drafts nobody finished, and the oldest versions of apps that have many. */
  async tidy(runEnd = this.#runEnd()): Promise<void> {
    const draftsBefore = new Date(Date.now() - this.#limits.draftDays * 24 * 3600_000).toISOString();
    let failed: unknown;
    for (const { name } of await this.all()) {
      if (Date.now() >= runEnd) break; // tomorrow is soon enough
      try {
        const app = await this.#get<App>(name, "META");
        if (!app || app.deleted || app.deleteAfter) continue; // erased as a whole
        const versions = (await this.#records<Version>(name, "VERSION#")).filter((v) => v.status !== "erased" && v.version !== app.live && !isErasing(app, v.version));
        const drafts = versions.filter((v) => v.status === "draft" && v.createdAt < draftsBefore);
        const old = versions.filter((v) => v.status === "published").reverse().slice(this.#limits.versionsPerApp);
        const erasing = [...drafts, ...old].map((v) => v.version);
        if (!erasing.length) continue;
        // The same way as eraseVersion. If the app changed meanwhile this is refused, and tomorrow is soon enough.
        await this.#saveApp({ ...app, erasing: [...(app.erasing ?? []), ...erasing] });
        await this.#event(SYSTEM, name, "tidy", { versions: erasing });
        await this.#continueErasing(name, runEnd);
      } catch (err) {
        if (err instanceof Refused) continue;
        console.error(name, err);
        failed = err;
      }
    }
    if (failed) throw failed;
  }

  /** Counts a change made through an assistant, and refuses it when there were too many this hour. */
  async countChange(user: User): Promise<void> {
    const max = this.#limits.changesPerHour;
    const hour = Math.floor(Date.now() / 3600_000);
    try {
      await this.#db.send(new UpdateCommand({
        TableName: this.#table, Key: { pk: `USER#${user.sub}`, sk: `CHANGES#${hour}` },
        UpdateExpression: "SET #expires = :expires ADD #changes :one", ConditionExpression: "attribute_not_exists(#changes) OR #changes < :max",
        ExpressionAttributeNames: { "#changes": "changes", "#expires": "expires" },
        ExpressionAttributeValues: { ":one": 1, ":max": max, ":expires": (hour + 2) * 3600 },
      }));
    } catch (err) {
      if (!(err instanceof ConditionalCheckFailedException)) throw err;
      throw new Refused(`That is more than ${max} changes in one hour, which is the limit for one person. Stop and tell the user. It works again from the next full hour (UTC).`);
    }
  }

  // ---- For admins. The caller must have checked that the user is one. ----

  async adminDetails(name: string): Promise<{ app: App; events: Event[] } | null> {
    const app = await this.#get<App>(name, "META");
    return app ? { app, events: (await this.#records<Event>(name, "EVENT#")).reverse().slice(0, 50) } : null;
  }

  async adminTakeOffline(admin: User, name: string, rev: number) {
    const app = await this.#asAdmin(name, rev);
    return this.#setOffline(admin, app, "admin", app.deleteAfter);
  }

  async adminBringOnline(admin: User, name: string, rev: number) {
    return this.#setOnline(admin, await this.#asAdmin(name, rev), "admin");
  }

  async adminDelete(admin: User, name: string, rev: number) {
    return this.#setOffline(admin, await this.#asAdmin(name, rev), "admin", eraseDate());
  }

  async adminDeleteNow(admin: User, name: string, rev: number) {
    return this.#deleteForGood(admin, await this.#asAdmin(name, rev));
  }

  /** The new owner must have signed in before, because ownership is tied to the permanent ID and not to the name. */
  async adminChangeOwner(admin: User, name: string, rev: number, email: string): Promise<App> {
    const app = await this.#asAdmin(name, rev);
    const person = await this.person(email);
    if (!person) throw new Refused(`${email} has not signed in to Aeppchen yet. Ask them to open any app once, then try again.`);
    if (person.guest) throw new Refused(`${email} is a guest, and guests cannot own apps.`);
    if (person.sub === app.owner.sub) throw new Refused(`${email} already owns this app.`);
    // The new owner never agreed to let everyone change the data, so that is theirs to decide again.
    const saved = await this.#saveApp({ ...app, owner: { sub: person.sub, email: person.email }, dataWriters: "owner", epoch: app.epoch + 1 });
    const reset = dataWriters(app) === "everyone" && { writersReset: true };
    await this.#finish(saved, this.#event(admin, name, "change_owner", { from: app.owner.email, to: person.email, ...reset }));
    return saved;
  }

  // ---- People who have signed in ----

  async remember(user: User): Promise<void> {
    await this.#db.send(new PutCommand({
      TableName: this.#table, Item: { pk: `EMAIL#${user.email}`, sk: "PERSON", ...user, seenAt: timestamp() },
    }));
  }

  async person(email: string): Promise<KnownPerson | undefined> {
    const { Item } = await this.#db.send(new GetCommand({
      TableName: this.#table, Key: { pk: `EMAIL#${email.trim().toLowerCase()}`, sk: "PERSON" }, ConsistentRead: true,
    }));
    return Item as KnownPerson | undefined;
  }
}
