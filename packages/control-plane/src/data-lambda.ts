import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { handle } from "@hono/aws-lambda";
import { ssmSecrets } from "./aws.ts";
import { COOKIE, createDataHttp } from "./data-http.ts";
import { Data, DATA_LIMITS } from "./data.ts";
import { refreshed } from "./secrets.ts";

/** DynamoDB items end at 400 KB, and an item holds more than the record's data. */
const MAX_RECORD_KILOBYTES = 350;
/** A token has only letters, digits, dots and the hyphens of an app's name. */
const OUR_COOKIE = new RegExp(`^${COOKIE}=[\\w.-]+$`);
/** The only headers that the API reads. The adapter takes the host from elsewhere and sets the content length itself. */
const USED_HEADERS = ["content-type", "origin", "sec-fetch-site"];
const MISSING = new Error("The session secret is missing.");

const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

const secrets = ssmSecrets(env("SECRETS_PREFIX"), env("KMS_KEY"));
const loadSecret = refreshed(async () => {
  const value = await secrets.get("viewer-secret");
  if (!value) throw MISSING; // thrown, so that it is not remembered
  return value;
});
/** Only the control plane makes the secret. Without it nobody is signed in; any other fault stays a fault. */
const secret = () => loadSecret().catch((err) => {
  if (err !== MISSING) throw err;
  return undefined;
});

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
const limits = { ...DATA_LIMITS, ...JSON.parse(process.env.LIMITS || "{}") };
limits.recordKilobytes = Math.min(limits.recordKilobytes, MAX_RECORD_KILOBYTES);
const web = handle(createDataHttp({
  data: new Data({ db, table: env("DATA_TABLE"), limits }),
  db,
  table: env("TABLE"),
  appsDomain: env("APPS_DOMAIN"),
  secret,
}));

/**
 * The adapter logs a request that it cannot read, with all its cookies, before any of our code runs.
 * So it only gets our own cookie, the headers that are used, and a body only where one is used. Function URLs
 * repeat the cookies in `headers.cookie`, which would replace the filtered ones.
 */
export const handler = (event: any, context: any) => web({
  ...event,
  headers: Object.fromEntries(USED_HEADERS.map((name) => [name, event.headers?.[name]])), // the adapter skips missing ones
  cookies: (event.cookies ?? []).filter((cookie: string) => OUR_COOKIE.test(cookie)),
  body: event.requestContext.http.method === "PUT" ? event.body : undefined,
}, context);
