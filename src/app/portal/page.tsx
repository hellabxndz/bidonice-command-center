import Link from "next/link";
import { prisma } from "@/lib/db";
import { requirePage } from "@/lib/auth/server";
import type { AssignmentStatus } from "@/generated/prisma/enums";
import { PageHeader, Card, Table, Td, StatusBadge, SimBadge, fmtDate, Badge } from "@/components/ui";

export const dynamic = "force-dynamic";
const OPEN: AssignmentStatus[] = ["SENT", "ACKNOWLEDGED", "PACKING", "PACKED"];

export default async function PortalHome({ searchParams }: { searchParams: Promise<{ view?: string }> }) {
  const user = await requirePage("portal.access");
  if (!user.supplierId) return <p className="text-sm text-bad">This account is not linked to a supplier. Contact BidOnIce.</p>;
  const sp = await searchParams;
  const view = sp.view === "done" ? "done" : "open";
  const assignments = await prisma.fulfillmentAssignment.findMany({
    where: { supplierId: user.supplierId, status: view === "open" ? { in: OPEN } : { in: ["HANDED_OFF", "REJECTED", "CANCELLED"] } },
    include: { package: { select: { shipByDeadline: true, isSimulated: true, trackingNumber: true, _count: { select: { lines: { where: { status: "ACTIVE" } } } } } } },
    orderBy: { createdAt: view === "open" ? "asc" : "desc" },
    take: 200,
  });
  const now = new Date();
  return (
    <>
      <PageHeader title="Assignments" subtitle="Pack exactly what is listed, attach the provided label, and confirm each step. Shipment is confirmed by the carrier's scan." />
      <div className="mb-3 flex gap-2 text-xs">
        <Link href="/portal" className={`rounded px-2 py-1 ${view === "open" ? "bg-paper text-ink" : "border hairline"}`}>To do</Link>
        <Link href="/portal?view=done" className={`rounded px-2 py-1 ${view === "done" ? "bg-paper text-ink" : "border hairline"}`}>Completed</Link>
        <a href={`/api/exports/supplier/${user.supplierId}`} className="ml-auto underline">Download open assignments (CSV)</a>
      </div>
      <Card>
        <Table head={["Assignment", "Status", "Items", "Ship by", "Tracking"]} empty="Nothing here.">
          {assignments.map((a) => (
            <tr key={a.id}>
              <Td><Link href={`/portal/assignments/${a.id}`} className="font-mono text-xs underline">{a.id.slice(-8).toUpperCase()}</Link> <SimBadge show={a.package.isSimulated} /></Td>
              <Td><StatusBadge status={a.status} /></Td>
              <Td>{a.package._count.lines}</Td>
              <Td className="text-xs">{fmtDate(a.package.shipByDeadline)}{a.package.shipByDeadline && a.package.shipByDeadline < now && OPEN.includes(a.status) ? <> <Badge tone="bad">Late</Badge></> : null}</Td>
              <Td className="font-mono text-xs">{a.package.trackingNumber ?? "—"}</Td>
            </tr>
          ))}
        </Table>
      </Card>
    </>
  );
}
