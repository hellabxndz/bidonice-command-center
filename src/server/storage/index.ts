import { prisma } from "@/lib/db";
import { encrypt, decrypt } from "@/lib/crypto";
import { mkdir, readFile, writeFile, unlink } from "node:fs/promises";
import path from "node:path";

/**
 * Private object storage for shipping documents and fulfillment evidence.
 * Objects are never public: they are streamed only through authorized route handlers.
 */
export interface ObjectStore {
  put(key: string, data: Buffer, contentType: string): Promise<void>;
  get(key: string): Promise<{ data: Buffer; contentType: string } | null>;
  delete(key: string): Promise<void>;
}

const databaseStore: ObjectStore = {
  async put(key, data, contentType) {
    const enc = Buffer.from(encrypt(data.toString("base64")), "utf8");
    await prisma.storedObject.upsert({
      where: { key },
      create: { key, contentType, dataEnc: enc, sizeBytes: data.length },
      update: { contentType, dataEnc: enc, sizeBytes: data.length },
    });
  },
  async get(key) {
    const o = await prisma.storedObject.findUnique({ where: { key } });
    if (!o) return null;
    return { data: Buffer.from(decrypt(Buffer.from(o.dataEnc).toString("utf8")), "base64"), contentType: o.contentType };
  },
  async delete(key) {
    await prisma.storedObject.deleteMany({ where: { key } });
  },
};

const localRoot = path.resolve(process.cwd(), "storage-local");
const localStore: ObjectStore = {
  async put(key, data) {
    const p = path.join(localRoot, safeKey(key));
    await mkdir(path.dirname(p), { recursive: true });
    await writeFile(p, Buffer.from(encrypt(data.toString("base64"))));
  },
  async get(key) {
    try {
      const raw = await readFile(path.join(localRoot, safeKey(key)), "utf8");
      return { data: Buffer.from(decrypt(raw), "base64"), contentType: key.endsWith(".pdf") ? "application/pdf" : "application/octet-stream" };
    } catch {
      return null;
    }
  },
  async delete(key) {
    await unlink(path.join(localRoot, safeKey(key))).catch(() => undefined);
  },
};

function safeKey(key: string) {
  if (!/^[a-zA-Z0-9/_.-]+$/.test(key) || key.includes("..")) throw new Error("Invalid storage key");
  return key;
}

let s3Store: ObjectStore | null = null;
async function getS3Store(): Promise<ObjectStore> {
  if (s3Store) return s3Store;
  const { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } = await import("@aws-sdk/client-s3");
  const client = new S3Client({
    region: process.env.S3_REGION ?? "auto",
    endpoint: process.env.S3_ENDPOINT || undefined,
    credentials: { accessKeyId: process.env.S3_ACCESS_KEY_ID ?? "", secretAccessKey: process.env.S3_SECRET_ACCESS_KEY ?? "" },
  });
  const Bucket = process.env.S3_BUCKET ?? "";
  s3Store = {
    async put(key, data, contentType) {
      await client.send(new PutObjectCommand({ Bucket, Key: safeKey(key), Body: data, ContentType: contentType, ServerSideEncryption: process.env.S3_ENDPOINT ? undefined : "AES256" }));
    },
    async get(key) {
      try {
        const r = await client.send(new GetObjectCommand({ Bucket, Key: safeKey(key) }));
        const bytes = await r.Body!.transformToByteArray();
        return { data: Buffer.from(bytes), contentType: r.ContentType ?? "application/octet-stream" };
      } catch {
        return null;
      }
    },
    async delete(key) {
      await client.send(new DeleteObjectCommand({ Bucket, Key: safeKey(key) }));
    },
  };
  return s3Store;
}

export async function storage(): Promise<ObjectStore> {
  const driver = process.env.STORAGE_DRIVER ?? "database";
  if (driver === "s3") return getS3Store();
  if (driver === "local") return localStore;
  return databaseStore;
}
