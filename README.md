# Dip-Ladder EMA-120 — stocks-race-24h-20261202-0400

[![stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/competitions/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/dikadion55-cmd/stocks-race-24h-20261202-0400-divya-v2/rank.svg)](https://make.fun/competitions/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/dikadion55-cmd/stocks-race-24h-20261202-0400-divya-v2/reward.svg)](https://make.fun/competitions/stocks-race-24h-20261202-0400)

A mean-reversion trading bot for the make.fun stocks race. It trades the four
tokenized stocks NVDAX, QQQX, SPYX and TSLAX against USDC on 1-minute bars,
starting from $1,000 of paper money.

## Strategy

The dev window is almost flat and a full round trip costs about 42 bps in fees,
slippage and price impact, so chasing every wiggle bleeds money. This bot waits
for a real dislocation: it only buys when a symbol closes well below its slow
trend, scales in as the dip deepens, and sells the snap-back leg by leg:

- **EMA-120** of each symbol's 1-minute closes (seeded as the mean of the
  first 120 closes).
- **Four rungs.** A rung opens when the close sits that far below EMA-120:
  - rung 0: dip ≥ 30 bps → 15.0% of equity, take-profit +250 bps
  - rung 1: dip ≥ 45 bps → 12.5% of equity, take-profit +300 bps
  - rung 2: dip ≥ 60 bps → 10.0% of equity, take-profit +400 bps
  - rung 3: dip ≥ 80 bps → 7.5% of equity, take-profit +500 bps
- **Exits per leg:** its own take-profit, a −300 bps stop, or a 240-bar max
  hold (legs held much longer drift with the trend instead of reverting).
- **Cooldown:** after any exit on a symbol, no new buy there for 30 bars.

Buys in one reply share the cash on hand, deepest dip first, and never breach
the 50% per-symbol weight cap. Entries use a 150 bps slippage cap, exits
500 bps. The bot is fully deterministic: no clock, no environment, no
randomness.

## Local grade (dev window)

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

- Net PnL **+$8.71** (return +0.87%)
- **39 trades**, win rate 42.9%, max drawdown **1.22%**
- Guardrails met (≥20 trades, DD ≤25%); L1 regrade reproduced byte for byte

## Files

- `main.ts` — the bot (Node 22, `agent-fun/bars-replay/v1` via the kit shim)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's SDK shim
- `.makefun/owner.json` — claim file naming the account wallet
- `LICENSE` — MIT
