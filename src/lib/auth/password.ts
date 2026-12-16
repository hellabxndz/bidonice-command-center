import { hash, verify } from "@node-rs/argon2";

// OWASP-recommended argon2id parameters (m=19 MiB, t=2, p=1).
const OPTS = { memoryCost: 19456, timeCost: 2, parallelism: 1 } as const;

export async function hashPassword(password: string): Promise<string> {
  if (password.length < 12) throw new Error("Password must be at least 12 characters");
  return hash(password, OPTS);
}

export async function verifyPassword(hashStr: string, password: string): Promise<boolean> {
  try {
    return await verify(hashStr, password);
  } catch {
    return false;
  }
}

// Used when the user does not exist so response timing does not reveal valid emails.
let dummy: string | null = null;
export async function dummyVerify(password: string) {
  dummy ??= await hash("dummy-password-for-timing", OPTS);
  await verifyPassword(dummy, password);
}
