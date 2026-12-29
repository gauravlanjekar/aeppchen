import { createHash, createHmac, timingSafeEqual } from "node:crypto";

const now = () => Math.floor(Date.now() / 1000);
const mac = (secret: string, text: string, enc: "hex" | "base64url") => createHmac("sha256", secret).update(text).digest(enc);
const same = (a: string, b: string) => {
  const [x, y] = [Buffer.from(a), Buffer.from(b)]; // compare bytes: equal text lengths can differ in bytes
  return x.length === y.length && timingSafeEqual(x, y);
};

export const sha256 = (data: string | Uint8Array, enc: "hex" | "base64url" = "hex") => createHash("sha256").update(data).digest(enc);

/** Signed, not encrypted. `type` stops one kind of token being used as another. */
export function seal(secret: string, type: string, data: object, seconds: number): string {
  const body = Buffer.from(JSON.stringify({ data, type, exp: now() + seconds })).toString("base64url");
  return `${body}.${mac(secret, body, "base64url")}`;
}

export function unseal<T>(secret: string, type: string, token: unknown): T | null {
  const [body, signature, extra] = String(token ?? "").split(".");
  if (!body || !signature || extra !== undefined || !same(signature, mac(secret, body, "base64url"))) return null;
  const parsed = JSON.parse(Buffer.from(body, "base64url").toString());
  return parsed.type === type && parsed.exp > now() ? (parsed.data as T) : null;
}

/** `sub` is the permanent user ID. An email address can later belong to someone else. */
type Person = { sub: string; email: string };

/**
 * Lets a browser start a session on an app's own address. packages/edge/viewer.js parses this format:
 * kind.app.epoch.expiry.hex(JSON {sub, email}).hex(hmac), where kind is x2 (exchange) or s2 (session).
 */
export function viewerToken(secret: string, kind: "x2" | "s2", app: string, epoch: number, { sub, email }: Person, seconds: number): string {
  const text = [kind, app, epoch, now() + seconds, Buffer.from(JSON.stringify({ sub, email })).toString("hex")].join(".");
  return `${text}.${mac(secret, text, "hex")}`;
}

/** Checks the session cookie that viewer.js sets. The caller must still compare app and epoch with the app's current state. */
export function readSession(secret: string | undefined, cookie: unknown): (Person & { app: string; epoch: number }) | null {
  if (!secret) return null; // Node accepts an empty HMAC key, so anyone could sign
  const parts = String(cookie ?? "").split(".");
  if (parts.length !== 6) return null;
  const [kind, app, epoch, expires, person, signature] = parts as [string, string, string, string, string, string];
  if (kind !== "s2" || !same(signature, mac(secret, parts.slice(0, 5).join("."), "hex")) || !(Number(expires) > now())) return null;
  let parsed: Partial<Person> | null;
  try {
    parsed = JSON.parse(Buffer.from(person, "hex").toString());
  } catch {
    return null;
  }
  const { sub, email } = parsed ?? {};
  if (typeof sub !== "string" || !sub || typeof email !== "string" || !email) return null;
  return { app, epoch: Number(epoch), sub, email };
}
