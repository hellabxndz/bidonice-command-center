import "server-only";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requirePermission } from "./auth/server";
import type { Permission } from "./auth/rbac";
import type { SessionUser } from "./auth/session-core";
import { ForbiddenError } from "./errors";
import { log } from "./redact";

/**
 * Wraps a server action: authorization → zod validation → handler → revalidate → redirect with
 * a flash message. Errors never leak stack traces to the browser.
 */
export function formAction<S extends z.ZodTypeAny>(
  permission: Permission,
  schema: S,
  handler: (input: z.infer<S>, user: SessionUser) => Promise<string | void>,
  opts: { path: string | ((input: z.infer<S>) => string) },
) {
  // Not an inline "use server" closure: callers export the returned function from a
  // "use server" module, which registers it as a server action by reference.
  return async (formData: FormData) => {
    let target = typeof opts.path === "string" ? opts.path : "/";
    let message: { ok?: string; error?: string };
    try {
      const user = await requirePermission(permission);
      const raw = Object.fromEntries([...formData.entries()].filter(([k]) => !k.startsWith("$ACTION")));
      const parsed = schema.safeParse(raw);
      if (!parsed.success) throw new Error(`Invalid input: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
      target = typeof opts.path === "string" ? opts.path : opts.path(parsed.data);
      const ok = await handler(parsed.data, user);
      message = { ok: ok ?? "Saved." };
    } catch (e) {
      if (e && typeof e === "object" && "digest" in e && String((e as { digest: unknown }).digest).startsWith("NEXT_REDIRECT")) throw e;
      const msg = e instanceof ForbiddenError ? "You do not have permission to do that." : e instanceof Error ? e.message.slice(0, 300) : "Something went wrong.";
      log.warn("action.failed", { permission, error: msg });
      message = { error: msg };
    }
    revalidatePath(target.split("?")[0]);
    const sep = target.includes("?") ? "&" : "?";
    redirect(`${target}${sep}${message.error ? `error=${encodeURIComponent(message.error)}` : `ok=${encodeURIComponent(message.ok!)}`}`);
  };
}

export const zCents = z.preprocess((v) => {
  if (typeof v !== "string" || v.trim() === "") return 0;
  const m = /^\$?\s*(\d+)(?:\.(\d{1,2}))?$/.exec(v.trim());
  if (!m) return NaN;
  return Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0"));
}, z.number().int().nonnegative().max(100_000_000));
export const zInt = z.coerce.number().int();
export const zBool = z.preprocess((v) => v === "on" || v === "true" || v === "1", z.boolean());
export const zId = z.string().min(1).max(64).regex(/^[a-zA-Z0-9_-]+$/);
