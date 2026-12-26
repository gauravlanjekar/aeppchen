import { DeleteObjectsCommand, GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { CloudFrontKeyValueStoreClient, DescribeKeyValueStoreCommand, GetKeyCommand, paginateListKeys, PutKeyCommand } from "@aws-sdk/client-cloudfront-keyvaluestore";
import { DecryptCommand, GenerateDataKeyCommand, KMSClient } from "@aws-sdk/client-kms";
import { GetParameterCommand, PutParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import "@aws-sdk/signature-v4a"; // KeyValueStore requests must use SigV4A
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { Edge, Files } from "./apps.ts";
import type { Vault } from "./grants.ts";
import type { SecretStore } from "./secrets.ts";

const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8", mjs: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8", json: "application/json", svg: "image/svg+xml", png: "image/png", gif: "image/gif",
  jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", ico: "image/x-icon", woff2: "font/woff2",
  zip: "application/zip", txt: "text/plain; charset=utf-8", csv: "text/csv; charset=utf-8", md: "text/plain; charset=utf-8",
};
export const contentType = (path: string) => {
  const ending = path.split(".").pop()!.toLowerCase();
  return Object.hasOwn(TYPES, ending) ? TYPES[ending]! : "application/octet-stream";
};
export const isText = (path: string) => /^text\/|json|svg/.test(contentType(path));

export function s3Files(bucket: string): Files {
  const s3 = new S3Client({});
  return {
    async put(key, body) {
      await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType(key) }));
    },
    async get(key) {
      const { Body } = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      return Body!.transformToByteArray();
    },
    async list(prefix) {
      const { Contents } = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix })); // at most 300 files
      return (Contents ?? []).map((o) => ({ key: o.Key!, bytes: o.Size! }));
    },
    link(key, fileName) {
      return getSignedUrl(s3, new GetObjectCommand({ Bucket: bucket, Key: key, ResponseContentDisposition: `attachment; filename="${fileName}"` }), { expiresIn: 300 });
    },
    async erase(prefix) {
      for (;;) {
        const { Contents } = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix })); // at most 1000 at a time
        if (!Contents?.length) return;
        const { Errors } = await s3.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: Contents.map((o) => ({ Key: o.Key! })), Quiet: true } }));
        if (Errors?.length) throw new Error(`Could not erase ${Errors.length} files under ${prefix}: ${Errors[0]!.Code}`);
      }
    },
  };
}

const SECRET_KEY = "session_secret";

export function kvsEdge(arn: string): Edge & { setSecret(value: string): Promise<void> } {
  const kvs = new CloudFrontKeyValueStoreClient({ region: "us-east-1" });
  /** Takes the ETag before reading, so a write in between makes this one fail and start over. */
  const put = async (key: string, read: () => Promise<string>) => {
    for (let attempt = 1; ; attempt++) {
      const { ETag } = await kvs.send(new DescribeKeyValueStoreCommand({ KvsARN: arn }));
      const value = await read();
      try {
        await kvs.send(new PutKeyCommand({ KvsARN: arn, Key: key, Value: value, IfMatch: ETag }));
        return;
      } catch (err) {
        if ((err as Error).name !== "ConflictException" || attempt === 6) throw err;
        await new Promise((done) => setTimeout(done, 50 * attempt * (1 + Math.random())));
      }
    }
  };
  return {
    async all() {
      const found = new Map<string, string>();
      for await (const page of paginateListKeys({ client: kvs }, { KvsARN: arn })) {
        for (const { Key, Value } of page.Items ?? []) if (Key!.startsWith("app:")) found.set(Key!.slice(4), Value!);
      }
      return found;
    },
    update: (app, read) => put(`app:${app}`, read),
    /** Gives the edge function the secret it checks sessions with. */
    async setSecret(value) {
      const stored = await kvs.send(new GetKeyCommand({ KvsARN: arn, Key: SECRET_KEY })).catch((err: Error) => {
        if (err.name !== "ResourceNotFoundException") throw err;
      });
      if (stored?.Value !== value) await put(SECRET_KEY, async () => value);
    },
  };
}

export function ssmSecrets(prefix: string, kmsKey: string): SecretStore {
  const ssm = new SSMClient({});
  return {
    async get(name) {
      try {
        return (await ssm.send(new GetParameterCommand({ Name: `${prefix}/${name}`, WithDecryption: true }))).Parameter!.Value;
      } catch (err) {
        if ((err as Error).name === "ParameterNotFound") return undefined;
        throw err;
      }
    },
    async create(name, value) {
      try {
        await ssm.send(new PutParameterCommand({ Name: `${prefix}/${name}`, Value: value, Type: "SecureString", KeyId: kmsKey, Overwrite: false }));
        return true;
      } catch (err) {
        if ((err as Error).name === "ParameterAlreadyExists") return false;
        throw err;
      }
    },
  };
}

/** Encrypts with a fresh data key per value, because login providers' tokens can exceed what KMS encrypts directly. */
export function kmsVault(keyId: string, kms: Pick<KMSClient, "send"> = new KMSClient({})): Vault {
  return {
    async lock(text, context) {
      const { Plaintext, CiphertextBlob } = await kms.send(new GenerateDataKeyCommand({ KeyId: keyId, KeySpec: "AES_256", EncryptionContext: context }));
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", Plaintext!, iv);
      const body = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
      return [CiphertextBlob!, iv, cipher.getAuthTag(), body].map((b) => Buffer.from(b).toString("base64url")).join(".");
    },
    async unlock(locked, context) {
      const [key, iv, tag, body] = locked.split(".").map((p) => Buffer.from(p, "base64url"));
      const { Plaintext } = await kms.send(new DecryptCommand({ KeyId: keyId, CiphertextBlob: key, EncryptionContext: context }));
      const decipher = createDecipheriv("aes-256-gcm", Plaintext!, iv!, { authTagLength: 16 });
      decipher.setAuthTag(tag!);
      return Buffer.concat([decipher.update(body!), decipher.final()]).toString("utf8");
    },
  };
}
