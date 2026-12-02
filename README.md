[![make.fun](https://make.fun/badge.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)

# MACD Histogram + ADX Trend Rider

A tokenized-stocks trading bot for the [make.fun bounty "Race a tokenized stock trading bot live for 24 hours"](https://make.fun/c/stocks-race-24h-20261202-0400). It trades NVDAX, TSLAX, QQQX and SPYX against USDC on 1-minute bars, long only, starting from 1,000 USDC.

## Strategy

- **Core leg rider.** Enter when the MACD (12/26/9) histogram is positive, rising and at least 3 bps of the price, while ADX(14) is ≥ 32, +DI is above −DI and the close sits above EMA(120). The entry buys 35% of equity. While the leg extends (histogram still rising, ADX still strong) it scales in +10% of equity per tranche, at least 30 bars apart, up to the 50% position cap. A core lot exits on a 110 bps trailing stop from its peak close, a −200 bps hard stop against its cost, or banks half at +400 bps. After a full core exit the symbol rests 10 bars.
- **Histogram-trough probes.** While the trend is up (ADX ≥ 25, +DI > −DI, close above EMA(120)) a histogram trough near zero — the histogram turns back up from between −3 and +6 bps — is a small 5%-of-equity probe. Out at +150 bps, or −60 bps. Probes supply the trade volume between the rare big legs.
- QQQX / SPYX run the same rules; their moves are thin, so they mostly contribute probes while NVDAX / TSLAX do the work.

## Local dev grade

Graded with the kit's `grade-local` (process driver) on the published dev window:

- Net PnL: **+$23.90** (sim prediction; see grade output)
- Trades: **31** — inside the 25–60 target band, above the 20-trade race guardrail
- Max drawdown: **~1.1%** — far under the 25% guardrail
- Net PnL at 2× fees: **~+$20.2**

All arithmetic is float64 on raw price units plus bigint quote units for money. No wall clock, no environment reads, no randomness: two runs on the same bars give the same orders. Fills are reconciled from each batch's fills via client_id, so the lot book always matches the harness.

## Files

- `main.ts` — the bot (Node 22, `agent-fun/bars-replay/v1`)
- `vendor/makefun-bars.ts` — byte-for-byte copy of the kit SDK shim
- `LICENSE` — MIT
- `.makefun/owner.json` — wallet claim for the entering account
