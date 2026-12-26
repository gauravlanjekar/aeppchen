import { randomUUID } from "node:crypto";
import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { GetCommand, PutCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type { User } from "./apps.ts";
import type { Oidc } from "./oidc.ts";

/** What a token points at. The record on the server, not the token, says who the user is. */
export type GrantRef = { sub: string; id: string };
/** A refresh token also carries its number in the series, so that using an old one is noticed. */
export type RefreshRef = GrantRef & { n?: number };
/** `client` is missing until the person has allowed the connection. `provider` is the login provider's refresh token, encrypted. */
type Grant = { user: User; client?: string; provider?: string; createdAt: number; expires: number; n?: number; rotatedAt?: number };

/** How long Claude stays connected after a company sign-in. Refreshing never extends it. */
export const GRANT_SECONDS = 7 * 24 * 3600;

/** How long the previous refresh token still works, for retries and parallel requests. */
const GRACE_SECONDS = 60;

/** Time to allow the connection and for Claude to collect its tokens. */
const PENDING_SECONDS = 10 * 60;

/** Encrypts. The context is not secret, but must be the same again to decrypt. */
export interface Vault {
  lock(text: string, context: Record<string, string>): Promise<string>;
  unlock(locked: string, context: Record<string, string>): Promise<string>;
}

const contextOf = (ref: GrantRef) => ({ sub: ref.sub, grant: ref.id });
const now = () => Date.now() / 1000;

/**
 * One record per company sign-in from Claude. It is checked on every request, so revoking takes effect at once.
 * An admin revokes all of a person's sign-ins by writing `revokedBefore` (see docs/install.md).
 */
export class Grants {
  readonly #db: DynamoDBDocumentClient;
  readonly #table: string;
  readonly #vault: Vault;
  readonly #renew: Oidc["renew"];

  constructor(deps: { db: DynamoDBDocumentClient; table: string; vault: Vault; renew: Oidc["renew"] }) {
    this.#db = deps.db;
    this.#table = deps.table;
    this.#vault = deps.vault;
    this.#renew = deps.renew;
  }

  async #get<T>(sub: string, sk: string): Promise<T | undefined> {
    const { Item } = await this.#db.send(new GetCommand({
      TableName: this.#table, Key: { pk: `USER#${sub}`, sk }, ConsistentRead: true,
    }));
    return Item as T | undefined;
  }

  /** Records a company sign-in. A revocation covers it from this moment, even while Claude is still connecting. */
  async begin(user: User, refreshToken: string): Promise<GrantRef> {
    const ref = { sub: user.sub, id: randomUUID() };
    const grant: Grant = {
      user, createdAt: now(), expires: Math.floor(now()) + PENDING_SECONDS, provider: await this.#vault.lock(refreshToken, contextOf(ref)),
    };
    await this.#db.send(new PutCommand({ TableName: this.#table, Item: { pk: `USER#${ref.sub}`, sk: `GRANT#${ref.id}`, ...grant } }));
    return ref;
  }

  /** Hands the sign-in to a client. Works once, which also makes the OAuth code single-use. */
  async activate(ref: GrantRef, client: string): Promise<{ expires: number } | null> {
    const grant = await this.check(ref);
    if (!grant || grant.client) return null;
    const expires = Math.floor(grant.createdAt) + GRANT_SECONDS;
    return (await this.#put(ref, { ...grant, client, expires }, "attribute_exists(pk) AND attribute_not_exists(#client)", { "#client": "client" })) ? { expires } : null;
  }

  /** Returns false if the condition does not hold. */
  async #put(ref: GrantRef, grant: Grant, condition: string, names?: Record<string, string>, values?: Record<string, unknown>): Promise<boolean> {
    try {
      await this.#db.send(new PutCommand({
        TableName: this.#table, Item: { ...grant, pk: `USER#${ref.sub}`, sk: `GRANT#${ref.id}` },
        ConditionExpression: condition, ExpressionAttributeNames: names, ExpressionAttributeValues: values,
      }));
      return true;
    } catch (err) {
      if (err instanceof ConditionalCheckFailedException) return false;
      throw err;
    }
  }

  /** Returns the grant if it still allows access. */
  async check(ref: GrantRef | undefined): Promise<Grant | null> {
    if (!ref?.sub || !ref.id) return null; // also tokens issued before grants existed
    const [grant, revoked] = await Promise.all([
      this.#get<Grant>(ref.sub, `GRANT#${ref.id}`),
      this.#get<{ revokedBefore: number }>(ref.sub, "REVOKED"),
    ]);
    // DynamoDB can take days to remove expired records, so check the time here too.
    if (!grant || grant.expires <= now()) return null;
    // revokedBefore is in whole seconds. When in doubt, refuse.
    if (revoked && !(grant.createdAt >= revoked.revokedBefore + 1)) return null;
    return grant;
  }

  /** Asks the login provider whether this person may still sign in, and returns what to store. Null means no. */
  async #stillAllowed(ref: GrantRef, grant: Grant): Promise<Pick<Grant, "user" | "provider"> | null> {
    if (!grant.provider) return null;
    const answer = await this.#renew(await this.#vault.unlock(grant.provider, contextOf(ref)));
    if (!answer || answer.user.sub !== ref.sub || answer.user.guest) return null;
    return { user: answer.user, provider: answer.refreshToken ? await this.#vault.lock(answer.refreshToken, contextOf(ref)) : grant.provider };
  }

  /**
   * Exchanges a refresh token for the next one, if the company account still exists. Throws, and changes nothing, if the
   * login provider cannot say. An old token means that two parties hold tokens, so the sign-in ends.
   */
  async rotate(ref: RefreshRef, client: string): Promise<{ n: number; expires: number } | null> {
    const grant = await this.check(ref);
    if (!grant || grant.client !== client) return null;
    const [current, given] = [grant.n ?? 0, ref.n ?? 0];
    if (given === current - 1 && now() - grant.rotatedAt! < GRACE_SECONDS) return { n: current, expires: grant.expires };

    const reused = given !== current;
    const allowed = reused ? null : await this.#stillAllowed(ref, grant);
    const next: Grant = { ...grant, n: current + 1, rotatedAt: now(), ...(allowed ?? { expires: Math.floor(now()), provider: undefined }) };
    const saved = await this.#put(ref, next, "n = :n OR (attribute_exists(pk) AND attribute_not_exists(n))", undefined, { ":n": current });
    if (!saved) return this.rotate(ref, client); // another request came first
    if (!allowed) {
      console.log(JSON.stringify({ action: reused ? "refresh_token_reused" : "account_refused", by: grant.user.email, sub: ref.sub }));
      return null;
    }
    return { n: next.n!, expires: next.expires };
  }

  /** True the first time an ID is seen. Used for consent pages. */
  async useOnce(id: string, seconds: number): Promise<boolean> {
    try {
      await this.#db.send(new PutCommand({
        TableName: this.#table, Item: { pk: `USED#${id}`, sk: "USED", expires: Math.floor(now()) + seconds + 60 },
        ConditionExpression: "attribute_not_exists(pk)",
      }));
      return true;
    } catch (err) {
      if (err instanceof ConditionalCheckFailedException) return false;
      throw err;
    }
  }
}
