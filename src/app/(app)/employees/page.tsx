import { prisma } from "@/lib/db";
import { clock, DAY } from "@/lib/clock";
import { requirePage } from "@/lib/auth/server";
import { can } from "@/lib/auth/rbac";
import { formatCents, sumCents } from "@/lib/money";
import { Card, PageHeader, Table, Td, Flash, Input, Select, Button, Badge, StatusBadge, fmtDate } from "@/components/ui";
import { TimeClock } from "@/components/time-clock";
import { createShiftAction, createUserAction, resetPasswordAction, updateUserAction } from "./actions";

export const dynamic = "force-dynamic";

export default async function EmployeesPage({ searchParams }: { searchParams: Promise<{ ok?: string; error?: string }> }) {
  const user = await requirePage("employees.view");
  const sp = await searchParams;
  const owner = can(user.role, "employees.manage");
  const since = new Date(clock.ms() - 30 * DAY);
  const [users, entries, shifts, sessions, auditLog] = await Promise.all([
    prisma.user.findMany({ orderBy: [{ role: "asc" }, { name: "asc" }], include: { supplier: { select: { name: true } } } }),
    prisma.timeEntry.findMany({ where: { clockIn: { gte: since } } }),
    prisma.shift.findMany({ where: { endsAt: { gte: clock.now() } }, orderBy: { startsAt: "asc" }, take: 50 }),
    prisma.liveSession.findMany({ where: { startedAt: { gte: since } }, include: { orders: { where: { internalStatus: { notIn: ["CANCELLED", "AWAITING_PAYMENT"] } }, select: { originalProductCents: true, sellerDiscountCents: true } } } }),
    can(user.role, "audit.view") ? prisma.auditLog.findMany({ orderBy: { createdAt: "desc" }, take: 60, include: { actor: { select: { name: true } } } }) : Promise.resolve([]),
  ]);
  const staff = users.filter((u) => u.role !== "FULFILLMENT_PARTNER");
  const nameOf = new Map(users.map((u) => [u.id, u.name]));
  const perf = staff.map((u) => {
    const mine = entries.filter((e) => e.userId === u.id);
    const hours = mine.reduce((a, e) => a + ((e.clockOut ?? clock.now()).getTime() - e.clockIn.getTime()) / 3_600_000, 0);
    const pay = sumCents(mine.filter((e) => e.clockOut).map((e) => Math.round(((e.clockOut!.getTime() - e.clockIn.getTime()) / 3_600_000) * e.hourlyRateCents)));
    const hosted = sessions.filter((s) => s.hostUserId === u.id);
    const sales = sumCents(hosted.flatMap((s) => s.orders.map((o) => o.originalProductCents - o.sellerDiscountCents)));
    return { u, hours, pay, hosted: hosted.length, orders: hosted.reduce((a, s) => a + s.orders.length, 0), sales, clockedIn: mine.some((e) => !e.clockOut) };
  });

  return (
    <>
      <PageHeader title="Employees" subtitle="Roles, hours and LIVE performance for the last 30 days." actions={can(user.role, "time.clock") ? <TimeClock userId={user.id} back="/employees" /> : null} />
      <Flash params={sp} />
      <Card title="Performance (30 days)">
        <Table head={["Name", "Role", "Hours", ...(owner ? ["Labor cost"] : []), "Sessions hosted", "Orders", "Sales", "Sales / hour", "Status"]}>
          {perf.map((p) => (
            <tr key={p.u.id}>
              <Td>{p.u.name}</Td>
              <Td><StatusBadge status={p.u.role} /></Td>
              <Td className="num">{p.hours.toFixed(1)}</Td>
              {owner ? <Td className="num">{formatCents(p.pay)}</Td> : null}
              <Td>{p.hosted}</Td>
              <Td>{p.orders}</Td>
              <Td className="num">{formatCents(p.sales)}</Td>
              <Td className="num">{p.hours > 0 ? formatCents(Math.round(p.sales / p.hours)) : "—"}</Td>
              <Td>{p.clockedIn ? <Badge tone="ok">On the clock</Badge> : !p.u.active ? <Badge tone="mute">Inactive</Badge> : null}</Td>
            </tr>
          ))}
        </Table>
      </Card>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <Card title="Upcoming shifts">
          <Table head={["User", "Role", "Starts", "Ends", "Note"]} empty="No upcoming shifts.">
            {shifts.map((s) => <tr key={s.id}><Td>{nameOf.get(s.userId) ?? "—"}</Td><Td className="text-xs">{s.role}</Td><Td className="text-xs">{fmtDate(s.startsAt)}</Td><Td className="text-xs">{fmtDate(s.endsAt)}</Td><Td className="text-xs">{s.note}</Td></tr>)}
          </Table>
          {can(user.role, "shifts.assign") ? (
            <form action={createShiftAction} className="mt-3 grid gap-2 sm:grid-cols-2">
              <Select name="userId" label="Employee" options={staff.filter((u) => u.active).map((u) => ({ value: u.id, label: u.name }))} />
              <Input name="role" label="Shift role" defaultValue="LIVE host" required />
              <Input name="startsAt" label="Starts" type="datetime-local" required />
              <Input name="endsAt" label="Ends" type="datetime-local" required />
              <Input name="note" label="Note" />
              <div className="self-end"><Button variant="ghost">Schedule shift</Button></div>
            </form>
          ) : null}
        </Card>
        <Card title="Accounts">
          <Table head={["Name", "Email", "Role", "Last login", ...(owner ? ["Manage"] : [])]}>
            {users.map((u) => (
              <tr key={u.id}>
                <Td>{u.name}{u.supplier ? <div className="text-[11px] text-mute">{u.supplier.name}</div> : null}</Td>
                <Td className="text-xs">{u.email}</Td>
                <Td><StatusBadge status={u.role} />{!u.active ? <Badge tone="mute">inactive</Badge> : null}</Td>
                <Td className="text-xs">{fmtDate(u.lastLoginAt)}</Td>
                {owner ? (
                  <Td>
                    <details className="text-xs">
                      <summary className="cursor-pointer underline">Edit</summary>
                      <form action={updateUserAction} className="mt-2 space-y-1">
                        <input type="hidden" name="id" value={u.id} />
                        <select name="role" defaultValue={u.role} className="w-full rounded border hairline bg-ink px-2 py-1">{["OWNER", "MANAGER", "LIVE_HOST", "FULFILLMENT_PARTNER"].map((r) => <option key={r}>{r}</option>)}</select>
                        <input name="hourlyRate" defaultValue={(u.hourlyRateCents / 100).toFixed(2)} className="w-full rounded border hairline bg-ink px-2 py-1" aria-label="Hourly rate" />
                        <label className="flex items-center gap-1"><input type="checkbox" name="active" defaultChecked={u.active} /> active</label>
                        <button className="underline">Save</button>
                      </form>
                      <form action={resetPasswordAction} className="mt-2 flex gap-1">
                        <input type="hidden" name="id" value={u.id} />
                        <input name="password" type="password" minLength={12} required placeholder="new password" className="w-32 rounded border hairline bg-ink px-2 py-1" />
                        <button className="underline">Reset</button>
                      </form>
                    </details>
                  </Td>
                ) : null}
              </tr>
            ))}
          </Table>
          {owner ? (
            <form action={createUserAction} className="mt-3 grid gap-2 sm:grid-cols-2">
              <Input name="name" label="Name" required />
              <Input name="email" label="Email" type="email" required />
              <Select name="role" label="Role" options={[{ value: "LIVE_HOST", label: "LIVE host" }, { value: "MANAGER", label: "Manager" }, { value: "OWNER", label: "Owner" }]} />
              <Input name="hourlyRate" label="Hourly rate $" defaultValue="0" />
              <Input name="password" label="Temporary password (12+)" type="password" minLength={12} required />
              <div className="self-end"><Button>Create account</Button></div>
            </form>
          ) : null}
        </Card>
      </div>

      {can(user.role, "audit.view") ? (
        <Card title="Audit log (latest 60)" className="mt-4">
          <Table head={["Time", "Actor", "Action", "Entity"]}>
            {auditLog.map((a) => <tr key={a.id}><Td className="text-xs">{fmtDate(a.createdAt)}</Td><Td className="text-xs">{a.actor?.name ?? a.actorType}</Td><Td className="font-mono text-xs">{a.action}</Td><Td className="font-mono text-[11px] text-mute">{a.entityType ? `${a.entityType}:${a.entityId?.slice(-8)}` : ""}</Td></tr>)}
          </Table>
        </Card>
      ) : null}
    </>
  );
}
