/**
 * LIVE auction eligibility policy.
 *
 * Source: TikTok Shop US Seller University, "LIVE Auction Requirements & Guidelines"
 * (knowledge_id=6110392477746958, page updated 2026-12-10, read 2026-12-16):
 *   - "Moissanite or other diamond simulants and materials" are NOT allowed in any auction format.
 *   - Seller account requires Account Health Rating > 150, good standing, no recent serious violations.
 *   - Temporary listings via API are allowlist-only (knowledge_id=5029328230074133).
 *
 * CZ, rhinestone, crystal and lab "simulant" stones imitate diamonds, so they are blocked here and
 * cannot be overridden in the app. Every other product requires explicit owner confirmation of
 * category eligibility (with evidence). Never re-categorize a product to get around this.
 * Update this file when TikTok changes the policy (record the date and source).
 */
export const AUCTION_POLICY_SOURCE = "https://seller-us.tiktok.com/university/essay?knowledge_id=6110392477746958 (updated 2026-12-10)";

export const BLOCKED_STONE_TYPES = ["CZ", "CUBIC_ZIRCONIA", "MOISSANITE", "RHINESTONE", "CRYSTAL", "SIMULANT", "LAB_SIMULANT", "GLASS"];

export function auctionBlockReason(p: { stoneType?: string | null; variants?: Array<{ stoneType?: string | null }> }): string | null {
  const stones = [p.stoneType, ...(p.variants ?? []).map((v) => v.stoneType)].filter(Boolean).map((s) => s!.toUpperCase().replace(/[\s-]/g, "_"));
  const hit = stones.find((s) => BLOCKED_STONE_TYPES.includes(s));
  return hit ? `${hit} is a diamond simulant. TikTok does not allow moissanite or other diamond simulants in LIVE auctions (${AUCTION_POLICY_SOURCE}). Sell via fixed-price LIVE instead.` : null;
}

export type AuctionGate = { allowed: boolean; reasons: string[] };

export function canAuction(
  product: { auctionEligibility: string; stoneType?: string | null; variants?: Array<{ stoneType?: string | null }> },
  settings: { auctionsEnabled: boolean; auctionAccountEligibilityConfirmedAt: Date | null },
): AuctionGate {
  const reasons: string[] = [];
  const block = auctionBlockReason(product);
  if (block) reasons.push(block);
  if (!settings.auctionsEnabled) reasons.push("Auctions are disabled in Settings.");
  if (!settings.auctionAccountEligibilityConfirmedAt) reasons.push("Owner has not confirmed account auction eligibility (AHR > 150, good standing).");
  if (product.auctionEligibility !== "CONFIRMED_ELIGIBLE") reasons.push("Category eligibility has not been explicitly confirmed by the owner.");
  return { allowed: reasons.length === 0, reasons };
}
