-- AlterTable
ALTER TABLE "Product" ADD COLUMN     "isAuctionTempListing" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "TikTokWarehouse" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "type" TEXT,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "effectStatus" TEXT,
    "addressSummary" TEXT,
    "syncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TikTokWarehouse_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SandboxRecord" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "data" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SandboxRecord_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StoredObject" (
    "key" TEXT NOT NULL,
    "contentType" TEXT NOT NULL,
    "dataEnc" BYTEA NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StoredObject_pkey" PRIMARY KEY ("key")
);

-- CreateIndex
CREATE UNIQUE INDEX "SandboxRecord_kind_key_key" ON "SandboxRecord"("kind", "key");
