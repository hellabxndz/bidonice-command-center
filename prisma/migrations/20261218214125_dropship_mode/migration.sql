-- CreateEnum
CREATE TYPE "FulfillmentType" AS ENUM ('OWNED', 'DROPSHIP');

-- AlterTable
ALTER TABLE "ProductVariant" ADD COLUMN     "dropshipWarehouseId" TEXT,
ADD COLUMN     "fulfillmentType" "FulfillmentType" NOT NULL DEFAULT 'OWNED';

-- AlterTable
ALTER TABLE "SupplierCatalogItem" ADD COLUMN     "stockUpdatedAt" TIMESTAMP(3);

-- AddForeignKey
ALTER TABLE "ProductVariant" ADD CONSTRAINT "ProductVariant_dropshipWarehouseId_fkey" FOREIGN KEY ("dropshipWarehouseId") REFERENCES "Warehouse"("id") ON DELETE SET NULL ON UPDATE CASCADE;
