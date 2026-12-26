import { randomBytes } from "node:crypto";
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import type { User } from "./apps.ts";
import { sha256 } from "./tokens.ts";

export type Pending = { state: string; nonce: string; verifier: string };
type Discovery = { issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string };
export type Oidc = ReturnType<typeof oidcClient>;

/** Something an admin must fix. The message is safe to show to anyone. */
export class SetupProblem extends Error {}

/** The provider refused one sign-in. Everything else that fails concerns everybody, so an admin should know. */
export class SignInRefused extends Error {}

/** What a provider answers when the account, or its permission to use Aeppchen, is gone. Other errors may be temporary. */
const ENDED = new Set(["invalid_grant", "interaction_required", "login_required", "consent_required"]);

function userOf(payload: JWTPayload): User {
  // Invitations are matched on this name, so it must not be one that people can choose for themselves.
  // Entra (which sends oid) assigns preferred_username. Other providers must confirm the email address.
  const email = payload.oid ? payload.preferred_username : payload.email_verified === true ? payload.email : undefined;
  const sub = payload.oid ?? payload.sub; // oid is Entra's permanent user ID; other providers use sub
  if (!email || !sub) throw new SignInRefused("ID token has no user name or verified email");
  if (payload.oid && payload.acct === undefined) {
    throw new SetupProblem("Aeppchen cannot tell guests from employees. An admin must add the optional ID token claim \"acct\" to the app registration in Entra ID.");
  }
  // Entra sends 0 for members and 1 for guests. Anything unexpected counts as a guest, who may do less.
  return { sub: String(sub), email: String(email).toLowerCase(), guest: Boolean(payload.oid) && String(payload.acct) !== "0" };
}

const random = () => randomBytes(32).toString("base64url");

/** OpenID Connect code flow with PKCE. For Entra the issuer is one tenant, so checking it keeps other companies out. */
export function oidcClient(config: { issuer: string; clientId: string; getClientSecret: () => Promise<string> }) {
  const { issuer, clientId } = config;
  let cached: { doc: Discovery; keys: ReturnType<typeof createRemoteJWKSet> } | undefined;
  const discover = async () => {
    if (cached) return cached;
    const res = await fetch(`${issuer}/.well-known/openid-configuration`);
    if (!res.ok) throw new Error(`OIDC discovery failed: ${res.status}`);
    const doc = (await res.json()) as Discovery;
    if (doc.issuer !== issuer) throw new Error("OIDC issuer does not match");
    cached = { doc, keys: createRemoteJWKSet(new URL(doc.jwks_uri)) };
    return cached;
  };

  const requestTokens = async (fields: Record<string, string>) => {
    const { doc } = await discover();
    const res = await fetch(doc.token_endpoint, {
      method: "POST", signal: AbortSignal.timeout(10_000),
      body: new URLSearchParams({ ...fields, client_id: clientId, client_secret: await config.getClientSecret() }),
    });
    return { ok: res.ok, body: (await res.json()) as Record<string, string> };
  };
  const verify = async (idToken: string) => {
    const { keys } = await discover();
    return (await jwtVerify(idToken, keys, { issuer, audience: clientId, algorithms: ["RS256"] })).payload;
  };
  // Entra's description explains setup mistakes and contains no secrets.
  const failure = (body: Record<string, string>) =>
    new (body.error === "invalid_grant" ? SignInRefused : Error)(`Token request failed: ${body.error}: ${body.error_description}`);

  return {
    /** `offline` also asks for a refresh token, to check later whether the account still exists. */
    async begin(redirectUri: string, { prompt, offline }: { prompt?: string; offline?: boolean } = {}) {
      const { doc } = await discover();
      const pending: Pending = { state: random(), nonce: random(), verifier: random() };
      const url = new URL(doc.authorization_endpoint);
      url.search = new URLSearchParams({
        client_id: clientId, redirect_uri: redirectUri, response_type: "code", response_mode: "query",
        scope: `openid profile email${offline ? " offline_access" : ""}`, state: pending.state, nonce: pending.nonce,
        code_challenge: sha256(pending.verifier, "base64url"), code_challenge_method: "S256",
        ...(prompt && { prompt }),
      }).toString();
      return { url: url.href, pending };
    },

    async finish(code: string, redirectUri: string, pending: Pending): Promise<{ user: User; refreshToken?: string }> {
      const { ok, body } = await requestTokens({ grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: pending.verifier });
      if (!ok) throw failure(body);
      const payload = await verify(body.id_token!);
      if (payload.nonce !== pending.nonce) throw new SignInRefused("ID token nonce does not match");
      return { user: userOf(payload), refreshToken: body.refresh_token };
    },

    /** Asks the provider whether the account may still sign in. Null means no. Throws if there is no clear answer. */
    async renew(refreshToken: string): Promise<{ user: User; refreshToken?: string } | null> {
      const { ok, body } = await requestTokens({ grant_type: "refresh_token", refresh_token: refreshToken, scope: "openid profile email offline_access" });
      if (!ok) {
        if (ENDED.has(body.error!)) return null;
        throw failure(body);
      }
      return { user: userOf(await verify(body.id_token!)), refreshToken: body.refresh_token };
    },
  };
}
