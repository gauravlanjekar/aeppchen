import { GetCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { alert } from "./alerts.ts";
import type { App } from "./apps.ts";
import { DataError, WRITE_MILLISECONDS, type Access, type Data, type ErrorCode } from "./data.ts";
import { readSession } from "./tokens.ts";

const ROOT = "/_aeppchen/data";
export const COOKIE = "__Host-aeppchen";
/** What DynamoDB calls a refusal because of too much load, once the SDK has given up repeating. */
const THROTTLED = new Set(["ThrottlingException", "ProvisionedThroughputExceededException", "RequestLimitExceeded"]);
const STATUS: Record<ErrorCode, ContentfulStatusCode> = {
  invalid: 400, signed_out: 401, not_found: 404, conflict: 409, exists: 409, deleted: 409, full: 409, too_large: 413, too_many_requests: 429, busy: 503,
};

/** A refusal that only the HTTP layer makes. */
class Refusal extends Error {
  readonly status: ContentfulStatusCode;
  readonly code: "invalid" | "wrong_origin" | "not_allowed";

  constructor(status: ContentfulStatusCode, code: Refusal["code"], message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const signedOut = () => new DataError("signed_out", "You are signed out. Reload the page to sign in again.");
const wrongOrigin = () => new Refusal(403, "wrong_origin", "This request did not come from the app itself.");
const wrongMethod = () => new Refusal(405, "invalid", "That method cannot be used here.");

type Session = NonNullable<ReturnType<typeof readSession>>;
/** The fields of an app's record that decide about its data. */
type Meta = Pick<App, "epoch" | "offline" | "deleteAfter" | "deleted"> & { owner: { sub: string }; dataWriters?: "owner" | "everyone" };
/** Where a request was when it failed, for the log. */
type Step = "session" | "limit" | "app" | "read" | "write";
type Env = {
  Bindings: { lambdaContext?: { awsRequestId?: string } };
  Variables: { step: Step; session: Session; mayChange: boolean; access: Access };
};
const isWrite = (method: string) => method === "PUT" || method === "DELETE";

/** One line in the log. Never give it data, a body, a cookie or an error's message: they can quote records. */
const log = (action: string, { app, email }: Session, more: object) =>
  console.log(JSON.stringify({ at: new Date().toISOString(), app, action, by: email, ...more }));

/** The HTTP API for the shared data of apps. It is the security boundary: it does not rely on the edge having checked anything. */
export function createDataHttp(deps: {
  data: Data; db: DynamoDBDocumentClient; table: string; appsDomain: string; secret: () => Promise<string | undefined>;
}) {
  const { data, db, table, appsDomain } = deps;
  // JSON can spend 6 bytes on one byte of text (\u0041), and the rest is for what surrounds the data.
  const maxBodyBytes = 6 * data.limits.recordKilobytes * 1024 + 1024;
  const http = new Hono<Env>();

  /** Reads the app as it is now, refuses a session from before it changed, and says whether this person may change data. */
  async function mayChangeNow({ app, epoch, sub }: Session, signal?: AbortSignal): Promise<boolean> {
    const { Item } = await db.send(new GetCommand({
      TableName: table, Key: { pk: `APP#${app}`, sk: "META" }, ConsistentRead: true,
      ProjectionExpression: "#epoch, #offline, #deleteAfter, #deleted, #owner.#sub, #dataWriters",
      ExpressionAttributeNames: {
        "#epoch": "epoch", "#offline": "offline", "#deleteAfter": "deleteAfter", "#deleted": "deleted", "#owner": "owner", "#sub": "sub", "#dataWriters": "dataWriters",
      },
    }), { abortSignal: signal });
    const meta = Item as Meta | undefined;
    if (!meta || meta.epoch !== epoch || meta.offline || meta.deleted || meta.deleteAfter) throw signedOut();
    return meta.owner.sub === sub || meta.dataWriters === "everyone";
  }

  http.use(async (c, next) => {
    await next();
    c.header("Cache-Control", "private, no-store");
  });

  // The order matters: nothing is read or counted for someone without a session, and nothing for a request from another site.
  http.use(async (c, next) => {
    c.set("step", "session");
    const cookie = getCookie(c, COOKIE);
    // Without our cookie the secret is not even loaded.
    const session = cookie ? readSession(await deps.secret(), cookie) : null;
    if (!session) throw signedOut();
    c.set("session", session);

    const { method } = c.req;
    const writing = isWrite(method);
    const site = c.req.header("sec-fetch-site");
    if (site !== undefined && site !== "same-origin") throw wrongOrigin();
    if (writing && c.req.header("origin") !== `https://${session.app}.${appsDomain}`) throw wrongOrigin();
    if (method === "PUT") {
      const type = c.req.header("content-type")?.split(";")[0]!.trim().toLowerCase();
      if (type !== "application/json") throw new Refusal(415, "invalid", "Send the record as application/json.");
      if ((await c.req.arrayBuffer()).byteLength > maxBodyBytes) throw new DataError("too_large", "That is too much to store in one record.");
    }

    c.set("step", "limit");
    await data.countRequest(session.app, session.sub, writing ? "change" : "read");

    // Started before the app is read, so that a write cannot be stored long after access ended.
    const signal = AbortSignal.timeout(WRITE_MILLISECONDS);
    const checkAccess = async () => {
      const mayChange = await mayChangeNow(session, writing ? signal : undefined);
      if (writing && !mayChange) throw new Refusal(403, "not_allowed", "You may read this data but not change it.");
      return mayChange;
    };
    c.set("step", "app");
    c.set("mayChange", await checkAccess());
    c.set("access", { signal, check: async () => { await checkAccess(); } });

    if (method === "HEAD") throw wrongMethod(); // Hono would answer it like GET
    c.set("step", writing ? "write" : "read");
    await next();
  });

  http.get(`${ROOT}/`, async (c) => c.json({ ...(await data.status(c.var.session.app)), mayChange: c.var.mayChange }));

  http.get(`${ROOT}/:collection`, async (c) => c.json(await data.list(c.var.session.app, c.req.param("collection"), c.req.query("after"))));

  const record = `${ROOT}/:collection/:id` as const;

  http.get(record, async (c) => c.json(await data.get(c.var.session.app, c.req.param("collection"), c.req.param("id"))));

  http.put(record, async (c) => {
    // The parser's error quotes the body, so it is not passed on.
    const body = (await c.req.json().catch(() => { throw new DataError("invalid", "The request is not valid JSON."); })) as { rev?: unknown; data?: unknown } | null;
    const { session, access } = c.var;
    // Data refuses a revision that is not a whole number.
    const change = { rev: body?.rev as number, data: body?.data };
    const { collection, id } = c.req.param();
    const saved = await data.save(session.app, collection, id, change, session, access);
    const repeated = change.rev === 0 && !saved.created; // nothing was stored this time
    log(change.rev === 0 ? "data_create" : "data_change", session, { collection, id, rev: saved.record.rev, ...(repeated && { repeated }) });
    return c.json(saved.record, saved.created ? 201 : 200);
  });

  http.delete(record, async (c) => {
    const given = c.req.query("rev") ?? "";
    const rev = /^\d+$/.test(given) ? Number(given) : NaN; // Number("") would be 0
    const { collection } = c.req.param();
    const removed = await data.remove(c.var.session.app, collection, c.req.param("id"), rev, c.var.access);
    log("data_delete", c.var.session, { collection, ...removed });
    return c.json({ id: removed.id, deleted: true });
  });

  for (const path of [`${ROOT}/`, `${ROOT}/:collection`, record]) http.all(path, () => { throw wrongMethod(); });
  http.notFound((c) => c.json({ error: "not_found", message: "There is nothing at this address." }, 404));

  // Messages of unknown errors and `details` can quote records: of the details, only `retryAfter` and the `current` of a conflict go out.
  http.onError((err, c) => {
    if (err instanceof Refusal) return c.json({ error: err.code, message: err.message }, err.status);
    // A write that ends as busy or as a fault may have been stored all the same, and this can then be its only trace.
    if (c.var.step === "write" && (!(err instanceof DataError) || err.code === "busy")) {
      log("data_write_unsure", c.var.session, { path: c.req.path });
    }
    if (err instanceof DataError) {
      const { current, retryAfter, first } = err.details;
      if (first) log("data_refused", c.var.session, { code: err.code, kind: isWrite(c.req.method) ? "change" : "read" });
      if (retryAfter !== undefined) c.header("Retry-After", String(retryAfter));
      return c.json({ error: err.code, message: err.message, ...(err.code === "conflict" && { current }) }, STATUS[err.code]);
    }
    // AbortError: the time for a write ran out while the app was being read.
    if (err.name === "AbortError" || THROTTLED.has(err.name)) {
      return c.json({ error: "busy", message: "Too much is going on at once. It is safe to try again." }, STATUS.busy);
    }
    // The ID of the failed call to AWS, or else of this run of the Lambda.
    const request = (err as { $metadata?: { requestId?: string } }).$metadata?.requestId ?? c.env?.lambdaContext?.awsRequestId;
    alert("data", `step=${c.var.step} error=${err.name} request=${request ?? "unknown"}`);
    return c.json({ error: "failed", message: "Something went wrong." }, 500);
  });

  return http;
}
