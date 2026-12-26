import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

export interface SecretStore {
  get(name: string): Promise<string | undefined>;
  /** Returns false if the secret exists already. */
  create(name: string, value: string): Promise<boolean>;
}

/** How long a running Lambda keeps using a secret after an admin replaced or deleted it. */
const MAX_AGE_MS = 5 * 60_000;

/** Loads a value on first use and again after 5 minutes, so that replacing a secret takes effect without a restart. */
export function refreshed<T>(load: () => Promise<T>): () => Promise<T> {
  let cached: { value: Promise<T>; at: number } | undefined;
  return () => {
    if (!cached || Date.now() - cached.at > MAX_AGE_MS) {
      const entry = { value: load(), at: Date.now() };
      entry.value.catch(() => { if (cached === entry) cached = undefined; });
      cached = entry;
    }
    return cached.value;
  };
}

/**
 * A random secret that is made on first use, so that no person or file ever handles it. Deleting it from the store
 * replaces it. `onLoad` runs before the value is used.
 */
export function selfMadeSecret(store: SecretStore, name: string, onLoad?: (value: string) => Promise<void>) {
  const load = async (): Promise<string> => {
    for (let attempt = 1; ; attempt++) {
      let value = await store.get(name);
      if (!value) {
        const fresh = randomBytes(32).toString("base64url");
        if (await store.create(name, fresh)) value = fresh;
      }
      if (value) {
        await onLoad?.(value);
        return value;
      }
      // Another instance made it a moment ago, but reads do not show it yet.
      if (attempt === 6) throw new Error(`Cannot read the secret ${name}`);
      await sleep(100 * attempt);
    }
  };
  return refreshed(load);
}
