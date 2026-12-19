"use server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { clock } from "@/lib/clock";
import { audit } from "@/lib/audit";
import { formAction, zCents, zId, zInt } from "@/lib/actions";
import { auctionBlockReason } from "@/server/products/auction-policy";
import { setDropship, setOfferStatus, setOwned, switchToOffer, upsertOffer } from "@/server/inventory/dropship";

const CATEGORIES = ["TENNIS_BRACELET", "TENNIS_CHAIN", "CUBAN_CHAIN", "PENDANT", "RING", "EARRINGS", "OTHER"] as const;

export const createProduct = formAction("products.manage", z.object({
  name: z.string().min(2).max(120),
  category: z.enum(CATEGORIES),
  stoneType: z.string().max(40).optional(),
  material: z.string().max(60).optional(),
  description: z.string().max(2000).optional(),
  sellingInstructions: z.string().max(2000).optional(),
  imageUrl: z.string().url().max(500).optional().or(z.literal("")),
}), async (i, user) => {
  const p = await prisma.product.create({ data: { ...i, imageUrl: i.imageUrl || null, stoneType: i.stoneType?.toUpperCase().replace(/[\s-]/g, "_") || null } });
  // Simulant stones are recorded as NOT_ELIGIBLE immediately.
  if (auctionBlockReason(p)) await prisma.product.update({ where: { id: p.id }, data: { auctionEligibility: "NOT_ELIGIBLE", auctionEligibilityNote: auctionBlockReason(p) } });
  await audit({ actorUserId: user.id, action: "product.created", entityType: "Product", entityId: p.id });
  return `Created ${p.name}.`;
}, { path: "/products" });

export const createVariant = formAction("products.manage", z.object({
  productId: zId,
  sku: z.string().min(2).max(64).regex(/^[A-Z0-9-]+$/i),
  title: z.string().min(2).max(160),
  widthMm: z.string().max(6).optional(),
  lengthIn: z.string().max(6).optional(),
  finish: z.string().max(30).optional(),
  stoneType: z.string().max(40).optional(),
  wholesale: zCents.optional(),
  importCost: zCents.optional(),
  packaging: zCents.optional(),
  minSell: zCents.optional(),
  listPrice: zCents.optional(),
  weightGrams: zInt.pipe(z.number().min(1).max(5000)),
  defaultSupplierId: z.string().max(64).optional(),
  tiktokSkuId: z.string().max(64).optional(),
}), async (i, user) => {
  const ownerFields = user.role === "OWNER";
  const v = await prisma.productVariant.create({
    data: {
      productId: i.productId,
      sku: i.sku.toUpperCase(),
      title: i.title,
      widthMm: i.widthMm ? Number(i.widthMm) : null,
      lengthIn: i.lengthIn ? Number(i.lengthIn) : null,
      finish: i.finish || null,
      stoneType: i.stoneType?.toUpperCase() || null,
      // Only the owner may set costs (managers cannot see or set wholesale data).
      wholesaleCostCents: ownerFields ? i.wholesale ?? 0 : 0,
      importCostCents: ownerFields ? i.importCost ?? 0 : 0,
      packagingCostCents: ownerFields ? i.packaging ?? 0 : 0,
      minSellPriceCents: i.minSell ?? 0,
      listPriceCents: i.listPrice ?? 0,
      weightGrams: i.weightGrams,
      defaultSupplierId: i.defaultSupplierId || null,
      tiktokSkuId: i.tiktokSkuId || null,
    },
  });
  const product = await prisma.product.findUniqueOrThrow({ where: { id: i.productId }, include: { variants: true } });
  const block = auctionBlockReason(product);
  if (block) await prisma.product.update({ where: { id: product.id }, data: { auctionEligibility: "NOT_ELIGIBLE", auctionEligibilityNote: block } });
  await audit({ actorUserId: user.id, action: "variant.created", entityType: "ProductVariant", entityId: v.id });
  return `Added SKU ${v.sku}.`;
}, { path: "/products" });

export const mapTikTokSku = formAction("products.manage", z.object({ variantId: zId, tiktokSkuId: z.string().max(64) }), async (i, user) => {
  await prisma.productVariant.update({ where: { id: i.variantId }, data: { tiktokSkuId: i.tiktokSkuId || null } });
  await audit({ actorUserId: user.id, action: "variant.tiktok_mapped", entityType: "ProductVariant", entityId: i.variantId, metadata: { tiktokSkuId: i.tiktokSkuId } });
  return "TikTok SKU mapping saved.";
}, { path: "/products" });

export const setAuctionEligibility = formAction("auction.confirm", z.object({
  productId: zId,
  decision: z.enum(["CONFIRMED_ELIGIBLE", "NOT_ELIGIBLE", "UNVERIFIED"]),
  evidence: z.string().max(1000).optional(),
}), async (i, user) => {
  const p = await prisma.product.findUniqueOrThrow({ where: { id: i.productId }, include: { variants: true } });
  const block = auctionBlockReason(p);
  if (i.decision === "CONFIRMED_ELIGIBLE") {
    if (block) throw new Error(block);
    if (!i.evidence || i.evidence.trim().length < 20) throw new Error("Record the evidence for eligibility (e.g. TikTok category approval / Live AM confirmation, date).");
  }
  await prisma.product.update({ where: { id: p.id }, data: { auctionEligibility: i.decision, auctionEligibilityNote: i.evidence ?? null, auctionConfirmedById: user.id, auctionConfirmedAt: clock.now() } });
  await audit({ actorUserId: user.id, action: "product.auction_eligibility", entityType: "Product", entityId: p.id, metadata: { decision: i.decision, evidence: i.evidence } });
  return "Auction eligibility updated.";
}, { path: "/products" });

// ── Dropship mode (owner): sell a SKU from a supplier's stock instead of owned stock ──
export const setDropshipAction = formAction("suppliers.manage", z.object({ variantId: zId, link: z.string().regex(/^[a-zA-Z0-9_-]+:[a-zA-Z0-9_-]+$/, "Choose a supplier item and warehouse") }), async (i, user) => {
  const [catalogItemId, warehouseId] = i.link.split(":");
  await setDropship(user.id, { variantId: i.variantId, catalogItemId, warehouseId });
  return "SKU now sells from the supplier's stock (dropship). Keep the supplier's stock count current.";
}, { path: "/products" });

export const setOwnedAction = formAction("suppliers.manage", z.object({ variantId: zId }), async (i, user) => {
  await setOwned(user.id, i.variantId);
  return "SKU switched to owned inventory. Receive stock through a purchase order before selling it.";
}, { path: "/products" });

// ── Supplier sources (multi-supplier, owner) ──
export const addSourceAction = formAction("suppliers.manage", z.object({ variantId: zId, link: z.string().regex(/^[a-zA-Z0-9_-]+:[a-zA-Z0-9_-]+$/, "Choose a supplier item and warehouse"), status: z.enum(["STANDBY", "ACTIVE"]), priority: zInt.pipe(z.number().min(1).max(1000)).optional() }), async (i, user) => {
  const [catalogItemId, warehouseId] = i.link.split(":");
  await upsertOffer(user.id, { variantId: i.variantId, catalogItemId, warehouseId, status: i.status, priority: i.priority });
  return i.status === "ACTIVE" ? "Supplier source added and selling." : "Supplier source added as standby (compared, not selling).";
}, { path: "/products" });

export const switchSourceAction = formAction("suppliers.manage", z.object({ offerId: zId }), async (i, user) => {
  await switchToOffer(user.id, i.offerId);
  return "Switched: this supplier now sells the SKU. Orders already placed stay with their original supplier.";
}, { path: "/products" });

export const sourceStatusAction = formAction("suppliers.manage", z.object({ offerId: zId, status: z.enum(["ACTIVE", "STANDBY", "DISABLED"]) }), async (i, user) => {
  await setOfferStatus(user.id, i.offerId, i.status);
  return `Source set to ${i.status.toLowerCase()}. Units already sold keep shipping from it.`;
}, { path: "/products" });
