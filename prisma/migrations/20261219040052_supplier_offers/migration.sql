-- CreateEnum
CREATE TYPE "OfferStatus" AS ENUM ('ACTIVE', 'STANDBY', 'DISABLED');

-- AlterTable
ALTER TABLE "AutomationSettings" ADD COLUMN     "estFixedFeePerOrderCents" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "estLabelCostCents" INTEGER NOT NULL DEFAULT 450,
ADD COLUMN     "minProfitPerOrderCents" INTEGER NOT NULL DEFAULT 300;

-- AlterTable
ALTER TABLE "Supplier" ADD COLUMN     "connectorConfigEnc" TEXT,
ADD COLUMN     "connectorKey" TEXT NOT NULL DEFAULT 'generic',
ADD COLUMN     "connectorStateEnc" TEXT,
ADD COLUMN     "country" TEXT NOT NULL DEFAULT 'US';

-- CreateTable
CREATE TABLE "SupplierOffer" (
    "id" TEXT NOT NULL,
    "variantId" TEXT NOT NULL,
    "catalogItemId" TEXT NOT NULL,
    "warehouseId" TEXT NOT NULL,
    "status" "OfferStatus" NOT NULL DEFAULT 'STANDBY',
    "priority" INTEGER NOT NULL DEFAULT 100,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SupplierOffer_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupplierPayment" (
    "id" TEXT NOT NULL,
    "supplierId" TEXT NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "paidAt" TIMESTAMP(3) NOT NULL,
    "reference" TEXT,
    "note" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupplierPayment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SupplierOffer_catalogItemId_status_idx" ON "SupplierOffer"("catalogItemId", "status");

-- CreateIndex
CREATE INDEX "SupplierOffer_variantId_status_idx" ON "SupplierOffer"("variantId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "SupplierOffer_variantId_catalogItemId_key" ON "SupplierOffer"("variantId", "catalogItemId");

-- CreateIndex
CREATE INDEX "SupplierPayment_supplierId_paidAt_idx" ON "SupplierPayment"("supplierId", "paidAt");

-- AddForeignKey
ALTER TABLE "SupplierOffer" ADD CONSTRAINT "SupplierOffer_variantId_fkey" FOREIGN KEY ("variantId") REFERENCES "ProductVariant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupplierOffer" ADD CONSTRAINT "SupplierOffer_catalogItemId_fkey" FOREIGN KEY ("catalogItemId") REFERENCES "SupplierCatalogItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupplierOffer" ADD CONSTRAINT "SupplierOffer_warehouseId_fkey" FOREIGN KEY ("warehouseId") REFERENCES "Warehouse"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupplierPayment" ADD CONSTRAINT "SupplierPayment_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "Supplier"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Backfill: every existing dropship link becomes an ACTIVE supplier offer (no data is removed).
INSERT INTO "SupplierOffer" ("id", "variantId", "catalogItemId", "warehouseId", "status", "priority", "createdAt", "updatedAt")
SELECT 'ofr_' || md5(v."id" || v."supplierCatalogItemId"), v."id", v."supplierCatalogItemId", v."dropshipWarehouseId", 'ACTIVE', 1, NOW(), NOW()
FROM "ProductVariant" v
WHERE v."fulfillmentType" = 'DROPSHIP' AND v."supplierCatalogItemId" IS NOT NULL AND v."dropshipWarehouseId" IS NOT NULL
ON CONFLICT DO NOTHING;
