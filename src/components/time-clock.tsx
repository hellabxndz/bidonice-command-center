import { prisma } from "@/lib/db";
import { clockInAction, clockOutAction } from "@/app/(app)/time-actions";
import { Button, fmtDate } from "./ui";

export async function TimeClock({ userId, back }: { userId: string; back: "/live" | "/employees" }) {
  const open = await prisma.timeEntry.findFirst({ where: { userId, clockOut: null } });
  return (
    <form action={open ? clockOutAction : clockInAction} className="flex items-center gap-3 text-sm">
      <input type="hidden" name="back" value={back} />
      <span className="text-silver-2">{open ? `Clocked in since ${fmtDate(open.clockIn)}` : "Not clocked in"}</span>
      <Button variant="ghost">{open ? "Clock out" : "Clock in"}</Button>
    </form>
  );
}
