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

/**
 * Lets a browser start a session on an app's own address. packages/edge/viewer.js parses this format:
 * kind.app.epoch.expiry.hex(email).hex(hmac), where kind is x (exchange) or s (session).
 */
export function viewerToken(secret: string, kind: "x" | "s", app: string, epoch: number, email: string, seconds: number): string {
  const text = [kind, app, epoch, now() + seconds, Buffer.from(email).toString("hex")].join(".");
  return `${text}.${mac(secret, text, "hex")}`;
}
