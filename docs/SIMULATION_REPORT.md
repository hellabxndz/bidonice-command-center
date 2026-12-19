# SIMULATED LIVE session report

> **Simulation only.** Sandbox TikTok gateway, simulated suppliers and carrier scans. No real API calls, labels, purchases or shipments. This is not a live production test.

Seed 24012 · 240 sales · 166 orders · 59 buyers · 1 supplier (owned stock) · runtime 40.7 s
Virtual timeline: LIVE 2026-12-05T00:00:00.000Z → 2026-12-05T12:00:00.000Z, settled by 2026-12-12T08:00:00.000Z

## Injected faults
- duplicateWebhooks: 13
- staleSnapshots: 11
- outageMinutes: 30
- rateLimitRatePct: 3
- labelTimeoutRatePct: 5
- supplierErrorRatePct: 10
- stalledShipments: 2
- neverPickedUp: 2
- OK: 132
- UNPAID_NEVER_PAID: 14
- HOLD_THEN_OK: 11
- CANCEL_AFTER_LABEL: 1
- BUYER_CANCEL: 8
- labelTimeoutsObserved: 3

## Outcomes
- CANCELLED: 23
- SHIPPED: 3
- DELIVERED: 111
- IN_FULFILLMENT: 13
- NEEDS_ATTENTION: 16
- package:EXCEPTION: 1
- package:DELAYED: 9
- package:DELIVERED: 43
- consolidatedMultiItemPackages: 34
- labelsPurchased: 53

## Money (independently recomputed vs. reported)
- grossProductSales: $3222.75
- netRevenue: $3433.15
- taxExcluded: $265.87
- productCost: $372.15
- labelCost: $270.72
- estPlatformFees: $206.03
- estimatedProfit: $2487.73
- realizedProfit: $2274.54
- settledOrders: 111
- laborCost: $300.00

## Invariant checks
| Check | Result | Detail |
|---|---|---|
| All orders ingested after outages | PASS | 166/166 orders in database |
| No duplicate shipments | PASS | 177 labeled lines, 177 unique |
| No duplicate shipping label charges | PASS | sandbox charged 53 labels; 53 packages labeled; 53 successful attempts; 1 recovered after timeout |
| Every label reaches its supplier | PASS | 53/53 labelled packages have their TikTok package and a stored label document |
| No oversold inventory | PASS | constraints hold; units conserved (onHand + sold = purchased) for all 6 SKUs; limited SKU: 12 committed of 12 |
| No cancelled or unpaid order fulfilled | PASS | 0 cancelled orders shipped; 0 unpaid/on-hold orders holding stock |
| Cancel-after-label packages stopped | PASS | 1 package(s) held in EXCEPTION for TikTok void process |
| Failed orders clearly visible | PASS | 16 order(s) NEEDS_ATTENTION with reason + critical alert (oversell prevented on limited SKU) |
| Accurate sales totals | PASS | revenue 343315 vs TikTok 343315 cents; units 176 vs 176; tax excluded 26587 vs 26587 |
| Accurate estimated profit | PASS | report 248773 vs independent 248773 cents |
| Accurate settled (realized) profit | PASS | report 227454 vs independent 227454 cents over 111 settled orders |
| Reliable recovery after temporary outages | PASS | 0 jobs stuck running, 0 dead-lettered |
| Shipment status only from carrier scans | PASS | 43 packages in transit/delivered; 45 have carrier scans; 9 flagged delayed/lost |

**Overall: ALL CHECKS PASSED (simulation)**
