import Link from "next/link";
import { prisma } from "@/lib/db";
import { requirePage } from "@/lib/auth/server";
import { can } from "@/lib/auth/rbac";
import { Card, PageHeader, StatusBadge, Table, Td, Flash, Input, Button, Badge } from "@/components/ui";
import { createSupplier } from "./actions";

export const dynamic = "force-dynamic";

export default async function SuppliersPage({ searchParams }: { searchParams: Promise<{ ok?: string; error?: string }> }) {
  const user = await requirePage("suppliers.view");
  const sp = await searchParams;
  const suppliers = await prisma.supplier.findMany({ include: { warehouses: true, _count: { select: { assignments: true, catalog: true } } }, orderBy: { name: "asc" } });
  const open = await prisma.fulfillmentAssignment.groupBy({ by: ["supplierId"], where: { status: { in: ["SENT", "ACKNOWLEDGED", "PACKING", "PACKED"] } }, _count: true });
  return (
    <>
      <PageHeader title="Suppliers" subtitle="Supplier profiles are configurable records. A profile is not a partnership until the owner records the supplier's authorization." />
      <Flash params={sp} />
      <Card>
        <Table head={["Supplier", "Partnership", "Integration", "Status", "Warehouses", "Open assignments", "Catalog"]}>
          {suppliers.map((s) => (
            <tr key={s.id}>
              <Td><Link href={`/suppliers/${s.id}`} className="underline">{s.name}</Link></Td>
              <Td>{s.partnershipConfirmed ? <Badge tone="ok">Confirmed</Badge> : <Badge tone="mute">Not confirmed</Badge>}</Td>
              <Td className="text-xs">{s.integrationMethod}</Td>
              <Td><StatusBadge status={s.integrationStatus} /></Td>
              <Td className="text-xs">{s.warehouses.map((w) => `${w.city}, ${w.state}${w.isApprovedShipFrom ? " ✓" : ""}`).join("; ") || "—"}</Td>
              <Td>{open.find((o) => o.supplierId === s.id)?._count ?? 0}</Td>
              <Td>{s._count.catalog}</Td>
            </tr>
          ))}
        </Table>
      </Card>
      {can(user.role, "suppliers.manage") ? (
        <Card title="Add supplier profile" className="mt-6">
          <form action={createSupplier} className="grid gap-2 sm:grid-cols-5 sm:items-end">
            <Input name="name" label="Company name" required />
            <Input name="contactName" label="Contact" />
            <Input name="email" label="Email" type="email" />
            <Input name="phone" label="Phone" />
            <Button>Add</Button>
          </form>
        </Card>
      ) : null}
    </>
  );
}
