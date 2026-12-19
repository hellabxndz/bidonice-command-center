# SIMULATED LIVE session report

> **Simulation only.** Sandbox TikTok gateway, simulated suppliers and carrier scans. No real API calls, labels, purchases or shipments. This is not a live production test.

Seed 24012 · 1000 sales · 707 orders · 234 buyers · 2 suppliers (owned + dropship) · runtime 223.0 s
Virtual timeline: LIVE 2026-12-05T00:00:00.000Z → 2026-12-05T12:00:00.000Z, settled by 2026-12-12T08:00:00.000Z

## Injected faults
- duplicateWebhooks: 101
- staleSnapshots: 45
- outageMinutes: 30
- rateLimitRatePct: 3
- labelTimeoutRatePct: 5
- supplierErrorRatePct: 10
- stalledShipments: 27
- neverPickedUp: 7
- OK: 579
- HOLD_THEN_OK: 45
- UNPAID_NEVER_PAID: 47
- BUYER_CANCEL: 26
- CANCEL_AFTER_LABEL: 10
- labelTimeoutsObserved: 22

## Outcomes
- CANCELLED: 83
- IN_FULFILLMENT: 67
- DELIVERED: 422
- NEEDS_ATTENTION: 91
- SHIPPED: 44
- package:EXCEPTION: 11
- package:DELAYED: 54
- package:DELIVERED: 354
- consolidatedMultiItemPackages: 156
- labelsPurchased: 419

## Money (independently recomputed vs. reported)
- grossProductSales: $13175.50
- netRevenue: $14205.67
- taxExcluded: $1087.08
- productCost: $1541.85
- labelCost: $2024.14
- estPlatformFees: $852.45
- estimatedProfit: $9107.89
- realizedProfit: $7298.18
- settledOrders: 422
- laborCost: $300.00

## Invariant checks
| Check | Result | Detail |
|---|---|---|
| All orders ingested after outages | PASS | 707/707 orders in database |
| No duplicate shipments | PASS | 744 labeled lines, 744 unique |
| No duplicate shipping label charges | PASS | sandbox charged 419 labels; 419 packages labeled; 419 successful attempts; 10 recovered after timeout |
| Every label reaches its supplier | PASS | 419/419 labelled packages have their TikTok package and a stored label document |
| No oversold inventory | PASS | constraints hold; units conserved (onHand + sold = purchased) for all 6 SKUs; limited SKU: 12 committed of 12 |
| No cancelled or unpaid order fulfilled | PASS | 0 cancelled orders shipped; 0 unpaid/on-hold orders holding stock |
| Cancel-after-label packages stopped | PASS | 11 package(s) held in EXCEPTION for TikTok void process |
| Failed orders clearly visible | PASS | 91 order(s) NEEDS_ATTENTION with reason + critical alert (oversell prevented on limited SKU) |
| Accurate sales totals | PASS | revenue 1420567 vs TikTok 1420567 cents; units 731 vs 731; tax excluded 108708 vs 108708 |
| Accurate estimated profit | PASS | report 910789 vs independent 910789 cents |
| Accurate settled (realized) profit | PASS | report 729818 vs independent 729818 cents over 422 settled orders |
| Reliable recovery after temporary outages | PASS | 0 jobs stuck running, 0 dead-lettered |
| Shipment status only from carrier scans | PASS | 354 packages in transit/delivered; 377 have carrier scans; 54 flagged delayed/lost |

**Overall: ALL CHECKS PASSED (simulation)**
