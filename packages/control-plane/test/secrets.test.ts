import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mock, test } from "node:test";
import { kmsVault } from "../src/aws.ts";
import { refreshed, selfMadeSecret, type SecretStore } from "../src/secrets.ts";

function memoryStore(options: { hiddenReads?: number } = {}) {
  const values = new Map<string, string>();
  let hidden = options.hiddenReads ?? 0;
  const store: SecretStore = {
    async get(name) { return values.has(name) && hidden-- > 0 ? undefined : values.get(name); },
    async create(name, value) { return values.has(name) ? false : Boolean(values.set(name, value)); },
  };
  return { values, store };
}

test("instances that start together agree on one secret, even if reads lag", async () => {
  const { store } = memoryStore({ hiddenReads: 3 });
  const loaded: string[] = [];
  const all = await Promise.all([1, 2, 3].map(() => selfMadeSecret(store, "s", async (v) => { loaded.push(v); })()));
  assert.equal(new Set([...all, ...loaded]).size, 1);
  assert.ok(all[0]!.length >= 43);
});

test("a deleted secret is replaced within 5 minutes", async () => {
  const { store, values } = memoryStore();
  const secret = selfMadeSecret(store, "s");
  const first = await secret();
  values.delete("s");
  assert.equal(await secret(), first);
  mock.timers.enable({ apis: ["Date"], now: Date.now() + 5 * 60_000 + 1 });
  try {
    assert.notEqual(await secret(), first);
  } finally {
    mock.timers.reset();
  }
});

test("a secret is not used if it could not be passed on, and the next call tries again", async () => {
  const { store } = memoryStore();
  let fail = true;
  const secret = selfMadeSecret(store, "s", async () => { if (fail) throw new Error("edge is down"); });
  await assert.rejects(secret(), /edge is down/);
  fail = false;
  assert.ok(await secret());
});

test("the vault encrypts, and refuses another person's or a changed value", async () => {
  // KMS stand-in: remembers each data key with its context.
  const keys = new Map<string, { key: Buffer; context: string }>();
  const kms = { async send({ input }: any) {
    if (input.KeySpec) {
      const [id, key] = [randomBytes(16), randomBytes(32)];
      keys.set(id.toString("hex"), { key, context: JSON.stringify(input.EncryptionContext) });
      return { Plaintext: key, CiphertextBlob: id };
    }
    const found = keys.get(Buffer.from(input.CiphertextBlob).toString("hex"));
    if (found?.context !== JSON.stringify(input.EncryptionContext)) throw new Error("InvalidCiphertextException");
    return { Plaintext: found!.key };
  } };
  const vault = kmsVault("key", kms as any);
  const token = "é".repeat(4000); // more than KMS encrypts directly
  const locked = await vault.lock(token, { sub: "a" });
  assert.equal(await vault.unlock(locked, { sub: "a" }), token);
  await assert.rejects(vault.unlock(locked, { sub: "b" }), /InvalidCiphertext/);
  const parts = locked.split(".");
  parts[3] = `${parts[3]![0] === "A" ? "B" : "A"}${parts[3]!.slice(1)}`;
  await assert.rejects(vault.unlock(parts.join("."), { sub: "a" }));
});

test("a replaced client secret is used within 5 minutes, and a failure is not remembered", async () => {
  let stored: string | undefined;
  const secret = refreshed(async () => { if (!stored) throw new Error("missing"); return stored; });
  await assert.rejects(secret(), /missing/);
  stored = "old";
  assert.equal(await secret(), "old");
  stored = "new";
  assert.equal(await secret(), "old");
  mock.timers.enable({ apis: ["Date"], now: Date.now() + 5 * 60_000 + 1000 });
  try {
    assert.equal(await secret(), "new");
  } finally {
    mock.timers.reset();
  }
});
