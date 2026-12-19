# SIMULATED LIVE session report

> **Simulation only.** Sandbox TikTok gateway, simulated suppliers and carrier scans. No real API calls, labels, purchases or shipments. This is not a live production test.

Seed 24012 · 200 sales · 136 orders · 55 buyers · 2 suppliers (owned + dropship) · runtime 42.4 s
Virtual timeline: LIVE 2026-12-05T00:00:00.000Z → 2026-12-05T12:00:00.000Z, settled by 2026-12-12T08:00:00.000Z

## Injected faults
- duplicateWebhooks: 10
- staleSnapshots: 7
- outageMinutes: 30
- rateLimitRatePct: 3
- labelTimeoutRatePct: 5
- supplierErrorRatePct: 10
- stalledShipments: 2
- neverPickedUp: 2
- OK: 109
- UNPAID_NEVER_PAID: 12
- HOLD_THEN_OK: 7
- CANCEL_AFTER_LABEL: 1
- BUYER_CANCEL: 7
- labelTimeoutsObserved: 1

## Outcomes
- DELIVERED: 95
- IN_FULFILLMENT: 9
- CANCELLED: 20
- SHIPPED: 2
- NEEDS_ATTENTION: 10
- package:EXCEPTION: 1
- package:DELAYED: 8
- package:DELIVERED: 78
- consolidatedMultiItemPackages: 31
- labelsPurchased: 87

## Money (independently recomputed vs. reported)
- grossProductSales: $2692.50
- netRevenue: $2869.99
- taxExcluded: $222.13
- productCost: $309.00
- labelCost: $426.52
- estPlatformFees: $172.20
- estimatedProfit: $1819.75
- realizedProfit: $1676.56
- settledOrders: 95
- laborCost: $300.00

## Invariant checks
| Check | Result | Detail |
|---|---|---|
| All orders ingested after outages | PASS | 136/136 orders in database |
| No duplicate shipments | PASS | 149 labeled lines, 149 unique |
| No duplicate shipping label charges | PASS | sandbox charged 87 labels; 87 packages labeled; 87 successful attempts; 1 recovered after timeout |
| Every label reaches its supplier | PASS | 87/87 labelled packages have their TikTok package and a stored label document |
| No oversold inventory | PASS | constraints hold; units conserved (onHand + sold = purchased) for all 6 SKUs; limited SKU: 12 committed of 12 |
| No cancelled or unpaid order fulfilled | PASS | 0 cancelled orders shipped; 0 unpaid/on-hold orders holding stock |
| Cancel-after-label packages stopped | PASS | 1 package(s) held in EXCEPTION for TikTok void process |
| Failed orders clearly visible | PASS | 10 order(s) NEEDS_ATTENTION with reason + critical alert (oversell prevented on limited SKU) |
| Accurate sales totals | PASS | revenue 286999 vs TikTok 286999 cents; units 148 vs 148; tax excluded 22213 vs 22213 |
| Accurate estimated profit | PASS | report 181975 vs independent 181975 cents |
| Accurate settled (realized) profit | PASS | report 167656 vs independent 167656 cents over 95 settled orders |
| Reliable recovery after temporary outages | PASS | 0 jobs stuck running, 0 dead-lettered |
| Shipment status only from carrier scans | PASS | 78 packages in transit/delivered; 80 have carrier scans; 8 flagged delayed/lost |

**Overall: ALL CHECKS PASSED (simulation)**
