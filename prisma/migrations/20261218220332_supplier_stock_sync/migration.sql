-- AlterTable
ALTER TABLE "AutomationSettings" ADD COLUMN     "dropshipMaxStockAgeHours" INTEGER NOT NULL DEFAULT 24;

-- AlterTable
ALTER TABLE "Supplier" ADD COLUMN     "lastStockSyncAt" TIMESTAMP(3),
ADD COLUMN     "lastStockSyncMessage" TEXT,
ADD COLUMN     "lastStockSyncOk" BOOLEAN,
ADD COLUMN     "stockBufferUnits" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "stockFeedConfigEnc" TEXT,
ADD COLUMN     "stockFeedIntervalMinutes" INTEGER NOT NULL DEFAULT 15,
ADD COLUMN     "stockFeedType" TEXT,
ADD COLUMN     "stockSyncFailures" INTEGER NOT NULL DEFAULT 0;
