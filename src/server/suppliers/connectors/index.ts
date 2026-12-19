import { prisma } from "@/lib/db";
import { decryptJson, encryptJson } from "@/lib/crypto";
import type { Supplier } from "@/generated/prisma/client";
import { genericConnector } from "./generic";
import { cjConnector } from "./cjdropshipping";
import type { ConnectorContext, SupplierConnector } from "./types";

/** All available connectors. A new supplier system is added here once; suppliers then pick it by key. */
export const CONNECTORS: Record<string, SupplierConnector> = {
  [genericConnector.key]: genericConnector,
  [cjConnector.key]: cjConnector,
};

export function connectorFor(supplier: Pick<Supplier, "connectorKey">): SupplierConnector {
  return CONNECTORS[supplier.connectorKey] ?? genericConnector;
}

export function connectorContext(supplier: Supplier): ConnectorContext {
  return {
    supplier,
    config: decryptJson<Record<string, string>>(supplier.connectorConfigEnc) ?? {},
    state: decryptJson<Record<string, unknown>>(supplier.connectorStateEnc) ?? {},
    saveState: async (state) => {
      await prisma.supplier.update({ where: { id: supplier.id }, data: { connectorStateEnc: encryptJson(state) } });
    },
  };
}

/** Never "connected" unless every capability in use is verified; untested capabilities say so. */
export function connectorReadiness(supplier: Supplier) {
  const caps = connectorFor(supplier).capabilities(supplier);
  const untested = Object.entries(caps).filter(([, v]) => v === "documented_untested").map(([k]) => k);
  return { caps, untested, verified: untested.length === 0 };
}

export type { SupplierConnector } from "./types";
