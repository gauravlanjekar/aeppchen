import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { handle } from "@hono/aws-lambda";
import { warnBeforeExpiry } from "./alerts.ts";
import { Apps } from "./apps.ts";
import { kmsVault, kvsEdge, s3Files, ssmSecrets } from "./aws.ts";
import { Data } from "./data.ts";
import skill from "../../../skill/aeppchen/SKILL.md";
import template from "../../../skill/aeppchen/template.html";
import { Grants } from "./grants.ts";
import { createHttp } from "./http.ts";
import { oidcClient } from "./oidc.ts";
import { refreshed, selfMadeSecret } from "./secrets.ts";

const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

const secrets = ssmSecrets(env("SECRETS_PREFIX"), env("KMS_KEY"));
const getClientSecret = refreshed(async () => {
  const value = await secrets.get("oidc-client-secret");
  if (!value) throw new Error("The login provider's client secret is missing. See docs/install.md.");
  return value;
});

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
const edge = kvsEdge(env("KVS_ARN"));
const apps = new Apps({
  db, table: env("TABLE"), files: s3Files(env("BUCKET")), edge, data: new Data({ db, table: env("DATA_TABLE") }),
  limits: JSON.parse(process.env.LIMITS || "{}"),
});
const oidc = oidcClient({ issuer: env("OIDC_ISSUER"), clientId: env("OIDC_CLIENT_ID"), getClientSecret });
const signingSecret = selfMadeSecret(secrets, "signing-secret");
const viewerSecret = selfMadeSecret(secrets, "viewer-secret", edge.setSecret);
const web = handle(createHttp({
  apps,
  grants: new Grants({ db, table: env("TABLE"), vault: kmsVault(env("KMS_KEY")), renew: oidc.renew }),
  oidc,
  adminIds: (process.env.ADMIN_IDS ?? "").split(",").filter(Boolean),
  signingSecret,
  viewerSecret,
  guide: { skill, template },
  viewUrl: (app) => `https://${app}.${env("APPS_DOMAIN")}`,
}));

/** Also runs on a schedule. Web requests cannot imitate that: AWS sets the top level of the event. */
export const handler = async (event: any, context: any) => {
  if (event.source !== "aws.events") return web(event, context);
  const time = new Date(event.time);
  warnBeforeExpiry(process.env.OIDC_SECRET_EXPIRES, time);
  // Also when nobody signs in: after an admin deletes the secret, the edge must stop accepting the old one.
  await viewerSecret();
  await apps.cleanUpAll(time);
};
