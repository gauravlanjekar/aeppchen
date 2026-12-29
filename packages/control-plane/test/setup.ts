import crypto from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import vm from "node:vm";
import { ConditionalCheckFailedException, CreateTableCommand, DynamoDBClient, TransactionCanceledException } from "@aws-sdk/client-dynamodb";
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { getRequestListener } from "@hono/node-server";
// @ts-expect-error no types
import dynalite from "dynalite";
import { Apps, type Edge, type Files, type Limits } from "../src/apps.ts";
import { createDataHttp } from "../src/data-http.ts";
import { Data, type DataLimits } from "../src/data.ts";
import { Grants, type Vault } from "../src/grants.ts";
import { createHttp } from "../src/http.ts";
import { oidcClient } from "../src/oidc.ts";
import { sha256 } from "../src/tokens.ts";
import { startIdp } from "./fake-idp.js";

const FUNCTION_HOST = "data.lambda-url.test";
export type DataRequest = { method?: string; cookie?: string; query?: Record<string, string>; headers?: Record<string, string>; body?: string };

export const SECRET = "oauth-secret";
export const VIEWER_SECRET = "viewer-secret";
const skillFile = (name: string) => readFileSync(new URL(`../../../skill/aeppchen/${name}`, import.meta.url), "utf8");
export const guide = { skill: skillFile("SKILL.md"), template: skillFile("template.html") };
export const viewUrl = (app: string) => `https://${app}.apps.test`;
export const DATA_TABLE = "aeppchen-data";

/** `before` sees every command for the data table before it runs. It can wait, or throw to make the command fail. */
export type DataHooks = { before?: (command: any) => unknown };

export const transactionCancelled = (...codes: string[]) =>
  new TransactionCanceledException({ message: "Transaction cancelled", $metadata: {}, CancellationReasons: codes.map((Code) => ({ Code })) });

/**
 * dynalite has no transactions. This stand-in runs each Put or Update with its own condition, and puts back what was
 * there if one is refused. Commands for the data table run one at a time, so nobody sees a transaction half done.
 */
function addTransactions(db: DynamoDBDocumentClient, hooks: DataHooks) {
  const send = db.send.bind(db) as (command: any, options?: any) => Promise<any>;
  let queue: Promise<unknown> = Promise.resolve();
  const alone = (work: () => Promise<unknown>) => {
    const result = queue.then(work);
    queue = result.catch(() => {});
    return result;
  };

  const transact = async (writes: any[]) => {
    const undo: (() => Promise<unknown>)[] = [];
    const codes: string[] = [];
    try {
      for (const { Put, Update } of writes) {
        const { TableName } = Put ?? Update;
        const Key = Put ? { pk: Put.Item.pk, sk: Put.Item.sk } : Update.Key;
        const { Item } = await send(new GetCommand({ TableName, Key }));
        try {
          await send(Put ? new PutCommand(Put) : new UpdateCommand(Update));
          codes.push("None");
          undo.push(() => send(Item ? new PutCommand({ TableName, Item }) : new DeleteCommand({ TableName, Key })));
        } catch (err) {
          if (!(err instanceof ConditionalCheckFailedException)) throw err;
          codes.push("ConditionalCheckFailed");
        }
      }
      if (codes.some((code) => code !== "None")) throw transactionCancelled(...codes);
      return {};
    } catch (err) {
      for (const restore of undo) await restore();
      throw err;
    }
  };

  db.send = (async (command: any, options?: any) => {
    const transaction = command instanceof TransactWriteCommand;
    if (!transaction && command.input.TableName !== DATA_TABLE) return send(command, options);
    await hooks.before?.(command);
    return alone(async () => {
      if (!transaction) return send(command, options);
      if (options?.abortSignal?.aborted) throw Object.assign(new Error("Request aborted"), { name: "AbortError" });
      return transact(command.input.TransactItems!);
    });
  }) as typeof db.send;
}

/** What a browser gets from an app's address. `forwarded` is a data request on its way to the data Lambda. */
type Seen = { status: number; location?: string; cookie?: string; body?: string; cacheControl?: string; referrerPolicy?: string; forwarded?: { method: string; uri: string; cookie?: string } };

const listen = async (server: Server) => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://localhost:${(server.address() as AddressInfo).port}`;
};

/** Everything runs for real except S3, CloudFront and the company's login provider. */
export async function start(limits: Partial<Limits> = {}) {
  const dynamo: Server = dynalite({ createTableMs: 0 });
  const dynamoUrl = await listen(dynamo);
  const client = new DynamoDBClient({ endpoint: dynamoUrl, region: "eu-central-1", credentials: { accessKeyId: "x", secretAccessKey: "y" } });
  await client.send(new CreateTableCommand({
    TableName: "aeppchen", BillingMode: "PAY_PER_REQUEST",
    AttributeDefinitions: ["pk", "sk", "ownerSub"].map((AttributeName) => ({ AttributeName, AttributeType: "S" as const })),
    KeySchema: [{ AttributeName: "pk", KeyType: "HASH" }, { AttributeName: "sk", KeyType: "RANGE" }],
    GlobalSecondaryIndexes: [{
      IndexName: "byOwner", Projection: { ProjectionType: "ALL" },
      KeySchema: [{ AttributeName: "ownerSub", KeyType: "HASH" }, { AttributeName: "pk", KeyType: "RANGE" }],
    }],
  }));
  await client.send(new CreateTableCommand({
    TableName: DATA_TABLE, BillingMode: "PAY_PER_REQUEST",
    AttributeDefinitions: ["pk", "sk"].map((AttributeName) => ({ AttributeName, AttributeType: "S" as const })),
    KeySchema: [{ AttributeName: "pk", KeyType: "HASH" }, { AttributeName: "sk", KeyType: "RANGE" }],
  }));
  const db = DynamoDBDocumentClient.from(client, { marshallOptions: { removeUndefinedValues: true } });
  const dataHooks: DataHooks = {};
  addTransactions(db, dataHooks);

  const objects = new Map<string, Uint8Array>();
  const kv = new Map<string, string>([["session_secret", VIEWER_SECRET]]);
  const files: Files = {
    async put(key, body) { objects.set(key, body); },
    async get(key) { return objects.get(key)!; },
    async link(key, fileName) { return `https://files.test/${key}?as=${fileName}`; },
    async erase(prefix) { for (const k of objects.keys()) if (k.startsWith(prefix)) objects.delete(k); },
    async list(prefix) { return [...objects].filter(([k]) => k.startsWith(prefix)).map(([key, b]) => ({ key, bytes: b.length })); },
  };
  const edge: Edge = {
    async update(app, read) { kv.set(`app:${app}`, await read()); },
    async all() { return new Map([...kv].filter(([k]) => k.startsWith("app:")).map(([k, v]) => [k.slice(4), v])); },
  };
  // Nothing writes in the same instant as these tests erase, so erasing need not wait. Tests of the wait make their own.
  const appsDeps = {
    db, table: "aeppchen", files, edge, data: new Data({ db, table: DATA_TABLE, settleMilliseconds: 0 }),
    limits: { appsPerPerson: 1000, changesPerHour: 1000, ...limits },
  };
  const apps = new Apps(appsDeps);
  const appsWith = (changes: Partial<ConstructorParameters<typeof Apps>[0]>) => new Apps({ ...appsDeps, ...changes });

  const idp = await startIdp({ clientId: "client", clientSecret: "idp-secret" });
  const oidc = oidcClient({ issuer: idp.issuer, clientId: "client", getClientSecret: async () => "idp-secret" });
  // Not encryption, but it refuses a wrong context like the real one.
  const vault: Vault = {
    async lock(text, context) { return `locked:${JSON.stringify(context)}:${text}`; },
    async unlock(locked, context) {
      const prefix = `locked:${JSON.stringify(context)}:`;
      if (!locked.startsWith(prefix)) throw new Error("wrong context");
      return locked.slice(prefix.length);
    },
  };
  const http = createHttp({
    apps, grants: new Grants({ db, table: "aeppchen", vault, renew: oidc.renew }), adminIds: ["oid-ada"], oidc, viewUrl, guide,
    signingSecret: async () => SECRET, viewerSecret: async () => VIEWER_SECRET,
  });
  const api = createServer(getRequestListener(http.fetch));
  const base = await listen(api);
  kv.set("login_url", `${base}/login`);

  // Runs the edge function with a Map in place of the KeyValueStore.
  const source = readFileSync(new URL("../../edge/viewer.js", import.meta.url), "utf8").replace(/^import .*$/gm, "");
  const cf = { kvs: () => ({ async get(key: string) { if (!kv.has(key)) throw new Error("KeyNotFound"); return kv.get(key); } }) };
  const handler = vm.runInNewContext(`${source}\nhandler`, { cf, crypto, Date });

  /** Requests an app's address the way CloudFront would. */
  const view = async (app: string, uri = "/", cookie = "", query: Record<string, string> = {}, headers: Record<string, string> = {}, method = "GET"): Promise<Seen> => {
    const out = await handler({
      request: {
        method, uri, headers: { host: { value: `${app}.apps.test` }, ...Object.fromEntries(Object.entries(headers).map(([k, value]) => [k, { value }])) },
        querystring: Object.fromEntries(Object.entries(query).map(([k, value]) => [k, { value }])),
        cookies: cookie ? { "__Host-aeppchen": { value: cookie } } : {},
      },
    });
    if (out.statusCode) {
      const json = out.headers["content-type"]?.value === "application/json";
      const referrerPolicy = out.headers["referrer-policy"]?.value as string | undefined;
      return { status: out.statusCode as number, location: out.headers.location?.value as string | undefined, cookie: out.cookies?.["__Host-aeppchen"]?.value as string | undefined, ...(json && { body: out.body as string, cacheControl: out.headers["cache-control"]?.value as string }), ...(referrerPolicy && { referrerPolicy }) };
    }
    // A data request that is let through would reach the data Lambda. The simulation ends here.
    if (out.uri.startsWith("/_aeppchen/data/")) {
      return { status: 200, forwarded: { method: out.method as string, uri: out.uri as string, cookie: out.cookies["__Host-aeppchen"]?.value as string | undefined } };
    }
    const body = objects.get(out.uri.slice(1));
    return { status: body ? 200 : 403, body: body && Buffer.from(body).toString() };
  };

  const stop = () => {
    idp.stop();
    for (const s of [api, dynamo]) { s.close(); s.closeAllConnections?.(); }
    client.destroy();
  };
  /**
   * The data API as browsers reach it: through viewer.js, then with the Host of a function URL. `api` is the same
   * without the edge in front. Each call makes its own, with its own limits.
   */
  const dataSite = (limits: Partial<DataLimits> = {}) => {
    const api = createDataHttp({
      data: new Data({ db, table: DATA_TABLE, limits }), db, table: "aeppchen", appsDomain: "apps.test", secret: async () => VIEWER_SECRET,
    });
    const request = async (app: string, uri: string, { method = "GET", cookie = "", query = {}, headers = {}, body }: DataRequest = {}): Promise<Response> => {
      const seen = await view(app, uri, cookie, query, headers, method);
      if (!seen.forwarded) {
        return new Response(seen.body, { status: seen.status, headers: seen.cacheControl ? { "cache-control": seen.cacheControl } : {} });
      }
      // Lambda refuses a body whose hash CloudFront was not told.
      if (method === "PUT" && headers["x-amz-content-sha256"] !== sha256(body ?? "")) {
        return Response.json({ message: "The request signature we calculated does not match the signature you provided." }, { status: 403 });
      }
      return api.request(`https://${FUNCTION_HOST}${seen.forwarded.uri}?${new URLSearchParams(query)}`, {
        method, body, headers: { ...headers, host: FUNCTION_HOST, cookie: `__Host-aeppchen=${seen.forwarded.cookie}` },
      });
    };
    return { api, request };
  };

  return { base, dynamoUrl, db, dataHooks, dataSite, apps, appsWith, kv, objects, edge, files, idp, view, stop };
}
