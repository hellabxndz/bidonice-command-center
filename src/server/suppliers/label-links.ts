import { createHmac } from "node:crypto";
import { safeEqualHex } from "@/lib/crypto";
import { clock, HOUR } from "@/lib/clock";

/** Short-lived signed label URLs for API/webhook suppliers that have no portal login. */
export function signedLabelUrl(appUrl: string, assignmentId: string, ttlMs = 72 * HOUR) {
  const exp = Math.floor((clock.ms() + ttlMs) / 1000);
  const sig = labelSig(assignmentId, exp);
  return { url: `${appUrl}/api/labels/signed/${assignmentId}?exp=${exp}&sig=${sig}`, expiresAt: new Date(exp * 1000) };
}

function labelSig(assignmentId: string, exp: number) {
  return createHmac("sha256", process.env.HASH_SECRET ?? "").update(`label:${assignmentId}:${exp}`).digest("hex");
}

export function verifyLabelSig(assignmentId: string, exp: number, sig: string) {
  if (!Number.isFinite(exp) || exp * 1000 < clock.ms()) return false;
  return safeEqualHex(labelSig(assignmentId, exp), sig);
}
