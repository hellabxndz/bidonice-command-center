"use server";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { requirePermission } from "@/lib/auth/server";
import { emergencyPause, resumeAutomation } from "@/server/automation/control";

export async function pauseAction(formData: FormData) {
  const user = await requirePermission("emergency.pause");
  await emergencyPause(user.id, String(formData.get("reason") ?? "Emergency pause from dashboard").slice(0, 300));
  revalidatePath("/", "layout");
  redirect(String(formData.get("back") ?? "/") + "?ok=Automation%20paused");
}

export async function resumeAction() {
  const user = await requirePermission("emergency.resume");
  await resumeAutomation(user.id);
  revalidatePath("/", "layout");
  redirect("/settings?ok=Automation%20resumed");
}
