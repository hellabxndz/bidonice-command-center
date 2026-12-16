import { describe, expect, it } from "vitest";
import { allocate, applyBps, parseMoneyToCents, sumCents } from "@/lib/money";
import { signRequest } from "@/server/tiktok/signing";
import { verifyTikTokWebhook } from "@/server/tiktok/webhook";
import { hmacSha256Hex, encrypt, decrypt } from "@/lib/crypto";
import { can, PERMISSIONS } from "@/lib/auth/rbac";
import { auctionBlockReason, canAuction } from "@/server/products/auction-policy";
import { normalizeTrackingEvent } from "@/server/fulfillment/tracking";
import { backoffMs } from "@/server/jobs/queue";
import { redact } from "@/lib/redact";
import { createHmac } from "node:crypto";

describe("money", () => {
  it("parses decimal strings exactly without floating point", () => {
    expect(parseMoneyToCents("12.10")).toBe(1210);
    expect(parseMoneyToCents("0.07")).toBe(7);
    expect(parseMoneyToCents("19.999")).toBe(2000);
    expect(parseMoneyToCents("-3.5")).toBe(-350);
    expect(parseMoneyToCents("")).toBe(0);
    expect(parseMoneyToCents(0.1 + 0.2)).toBe(30);
    expect(() => parseMoneyToCents("12,10")).toThrow();
    expect(() => parseMoneyToCents("1e5")).toThrow();
  });
  it("applies basis points with half-up rounding", () => {
    expect(applyBps(1200, 600)).toBe(72);
    expect(applyBps(1234, 600)).toBe(74); // 74.04
    expect(applyBps(1258, 600)).toBe(75); // 75.48
    expect(applyBps(1259, 600)).toBe(76); // 75.54
  });
  it("allocates so parts always sum to the total", () => {
    expect(allocate(100, [1, 1, 1])).toEqual([34, 33, 33]);
    expect(sumCents(allocate(997, [3, 1, 2, 5]))).toBe(997);
    expect(allocate(0, [1, 2])).toEqual([0, 0]);
  });
  it("rejects non-integer cents in sums", () => {
    expect(() => sumCents([1, 2.5])).toThrow();
  });
});

describe("TikTok request signing", () => {
  it("builds the signature from sorted params, path, body, wrapped in secret", () => {
    const secret = "s3cr3t";
    const sig = signRequest({ appSecret: secret, path: "/order/202309/orders", query: { timestamp: 1700000000, app_key: "k", shop_cipher: "C", sign: "ignored", access_token: "ignored" }, body: '{"a":1}' });
    const expected = createHmac("sha256", secret).update(`${secret}/order/202309/ordersapp_keykshop_cipherCtimestamp1700000000{"a":1}${secret}`).digest("hex");
    expect(sig).toBe(expected);
  });
  it("excludes the body for multipart requests", () => {
    const a = signRequest({ appSecret: "x", path: "/p", query: { a: 1 }, body: "BODY", multipart: true });
    const b = signRequest({ appSecret: "x", path: "/p", query: { a: 1 } });
    expect(a).toBe(b);
  });
});

describe("webhook signature verification", () => {
  const body = '{"type":1,"data":{"order_id":"1"}}';
  const good = hmacSha256Hex("secret", "key" + body);
  it("accepts a valid signature", () => expect(verifyTikTokWebhook(body, good, "key", "secret")).toBe(true));
  it("rejects a tampered body", () => expect(verifyTikTokWebhook(body.replace("1", "2"), good, "key", "secret")).toBe(false));
  it("rejects missing or wrong signatures", () => {
    expect(verifyTikTokWebhook(body, null, "key", "secret")).toBe(false);
    expect(verifyTikTokWebhook(body, "00".repeat(32), "key", "secret")).toBe(false);
    expect(verifyTikTokWebhook(body, good, "key", "")).toBe(false);
  });
});

describe("encryption", () => {
  it("round-trips and detects tampering", () => {
    const c = encrypt("access-token-value");
    expect(c.startsWith("v1:")).toBe(true);
    expect(decrypt(c)).toBe("access-token-value");
    const parts = c.split(":");
    parts[3] = Buffer.from("tampered").toString("base64");
    expect(() => decrypt(parts.join(":"))).toThrow();
  });
});

describe("RBAC", () => {
  it("restricts financials and supplier costs to the owner", () => {
    for (const r of ["MANAGER", "LIVE_HOST", "FULFILLMENT_PARTNER"] as const) {
      expect(can(r, "finance.view")).toBe(false);
      expect(can(r, "costs.view")).toBe(false);
      expect(can(r, "integrations.manage")).toBe(false);
      expect(can(r, "approvals.decide")).toBe(false);
      expect(can(r, "aftersales.decide")).toBe(false);
    }
    expect(can("OWNER", "finance.view")).toBe(true);
  });
  it("fulfillment partners can only use the portal and labels", () => {
    const allowed = Object.entries(PERMISSIONS).filter(([, roles]) => (roles as readonly string[]).includes("FULFILLMENT_PARTNER")).map(([k]) => k).sort();
    expect(allowed).toEqual(["labels.download", "portal.access"]);
  });
  it("managers can pause but only the owner can resume", () => {
    expect(can("MANAGER", "emergency.pause")).toBe(true);
    expect(can("MANAGER", "emergency.resume")).toBe(false);
    expect(can("LIVE_HOST", "emergency.pause")).toBe(false);
  });
  it("denies a missing role", () => expect(can(null, "overview.view")).toBe(false));
});

describe("auction policy", () => {
  const settings = { auctionsEnabled: true, auctionAccountEligibilityConfirmedAt: new Date() };
  it("blocks diamond simulants (CZ, moissanite, rhinestone) regardless of confirmation", () => {
    for (const s of ["CZ", "cubic zirconia", "Moissanite", "RHINESTONE"]) {
      expect(auctionBlockReason({ stoneType: s })).not.toBeNull();
      expect(canAuction({ auctionEligibility: "CONFIRMED_ELIGIBLE", stoneType: s }, settings).allowed).toBe(false);
    }
  });
  it("blocks when any variant is a simulant", () => {
    expect(canAuction({ auctionEligibility: "CONFIRMED_ELIGIBLE", stoneType: "NONE", variants: [{ stoneType: "CZ" }] }, settings).allowed).toBe(false);
  });
  it("requires explicit confirmation for everything else", () => {
    expect(canAuction({ auctionEligibility: "UNVERIFIED", stoneType: "NONE" }, settings).allowed).toBe(false);
    expect(canAuction({ auctionEligibility: "CONFIRMED_ELIGIBLE", stoneType: "NONE" }, { auctionsEnabled: false, auctionAccountEligibilityConfirmedAt: null }).allowed).toBe(false);
    expect(canAuction({ auctionEligibility: "CONFIRMED_ELIGIBLE", stoneType: "NONE" }, settings).allowed).toBe(true);
  });
});

describe("tracking normalization", () => {
  it("never treats label creation as a carrier scan", () => {
    expect(normalizeTrackingEvent({ occurred_at: 1, description: "Shipping label created, USPS awaiting item" })).toBe("LABEL_CREATED");
    expect(normalizeTrackingEvent({ occurred_at: 1, description: "Accepted at USPS Origin Facility" })).toBe("PICKED_UP");
    expect(normalizeTrackingEvent({ occurred_at: 1, description: "Delivered, In/At Mailbox" })).toBe("DELIVERED");
    expect(normalizeTrackingEvent({ occurred_at: 1, description: "Undeliverable as addressed" })).toBe("EXCEPTION");
    expect(normalizeTrackingEvent({ occurred_at: 1, description: "Return to sender processed" })).toBe("RETURNED");
    expect(normalizeTrackingEvent({ occurred_at: 1, description: "Out for Delivery" })).toBe("OUT_FOR_DELIVERY");
  });
});

describe("retry backoff", () => {
  it("grows exponentially and is capped at one hour", () => {
    expect(backoffMs(1, () => 1)).toBe(30_000);
    expect(backoffMs(3, () => 1)).toBe(120_000);
    expect(backoffMs(20, () => 1)).toBe(3_600_000);
    expect(backoffMs(2, () => 0)).toBe(30_000);
  });
});

describe("log redaction", () => {
  it("removes tokens, addresses and labels", () => {
    const r = redact({ access_token: "x", recipient_address: { name: "A" }, nested: { phone_number: "1", doc_url: "u", order_id: "123" } });
    expect(r).toEqual({ access_token: "[redacted]", recipient_address: "[redacted]", nested: { phone_number: "[redacted]", doc_url: "[redacted]", order_id: "123" } });
  });
});
