# Selective Momentum — Solana 1H Bar Paper

![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9.svg)
![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/Skyzo07/sol-e74995a9/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/Skyzo07/sol-e74995a9/reward.svg)

Entry for the make.fun competition
[u-bryanphan-solana-1h-bar-paper-e74995a9](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-e74995a9):
a deterministic paper-trading bot on hourly Solana bars
(`agent-fun/bars-replay/v1`), ranked by net PnL over a 72-hour forward window.

## Strategy

Mostly wait in cash; deploy only on strong, volatility-adjusted momentum.

- **Probe:** 0.3% of equity in each symbol on the first bar (trade-count
  guardrail plus a little early participation).
- **Score:** 18-bar return minus a volatility charge
  (`0.18 * hourly log-return stdev * sqrt(18)`).
- **Rebalance** every 12 bars from bar 18 into the top 5 symbols scoring
  above 0.015, inverse-volatility weighted, capped at 24% each, with total
  exposure scaled by market breadth (share of symbols with positive 18-bar
  momentum). Nothing clearing the bar means holding cash.
- **Between rebalances** (every 6 bars): exit holdings whose score collapsed
  below -0.01; enter early from a mostly-cash book if a strong target appears.
- **No-trade band** of 4% of equity suppresses churn against fees, slippage
  and pool impact. Sells go first; the buys they fund follow next batch.
- A bar-60 safety tops up the trade count if a flat window never triggered.

Long only, no leverage, no randomness, no clock, no network. `main.ts` is the
entrypoint; `vendor/makefun-bars.ts` is the kit SDK, vendored as the baselines
do. Runs with `node main.ts` (Node 22.18+).
