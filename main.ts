// Selective risk-adjusted momentum on 1h bars (agent-fun/bars-replay/v1).
//
// Idea: on a 72-bar forward window with no history at the start, the expensive
// mistake is being fully invested through a downtrend or churning on weak
// signals (each round trip pays fee + slippage + pool impact). So this bot
// mostly waits in cash and only deploys when momentum is strong enough to
// clear a volatility penalty:
//
//   - Bar 0: a tiny probe (0.3% of equity in each symbol). It guarantees the
//     minimum-trades guardrail and a little early participation, nothing more.
//   - Score per symbol, once 18 bars of closes exist:
//       score = return over the last 18 bars
//               - 0.18 * (hourly log-return stdev over 18 bars) * sqrt(18)
//     i.e. 18-bar momentum minus a volatility charge.
//   - Every 12 bars from bar 18: full rebalance to the target portfolio —
//     the top 5 symbols scoring above 0.015, inverse-volatility weighted,
//     each capped at 24% of equity, with total exposure scaled by breadth
//     (fraction of symbols with positive 18-bar momentum, to the 0.7 power,
//     times 0.98). No symbol clearing the bar means target = cash.
//   - Every 6 bars between rebalances: exit any holding whose score has
//     collapsed below -0.01, and (only from a mostly-cash book) enter early
//     if a strong target portfolio has appeared.
//   - A no-trade band (4% of equity) suppresses churn: positions are only
//     trimmed when they exceed target by more than the band, and buys only
//     top up deficits larger than half the band. Sells fill at the next open;
//     the buys they fund go out on the following batch, since a sell's
//     proceeds never fund a buy in the same reply.
//   - Safety: if fewer than 9 fills have landed by bar 60 (a dead-flat
//     window where nothing ever triggered), three small buys top the trade
//     count up over the guardrail.
//
// Deterministic: no clock, no randomness, no network, no environment reads.
// Long only, no leverage, at most 7 orders in any reply.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const PROBE_TOTAL = 0.021; // 0.3% per symbol on bar 0
const LOOKBACK = 18; // bars for momentum and volatility
const TOP_K = 5;
const SCORE_THRESHOLD = 0.015;
const VOL_PENALTY = 0.18;
const MAX_EXPOSURE = 0.98;
const BREADTH_POWER = 0.7;
const WEIGHT_CAP = 0.24; // target cap per symbol (harness cap is 25%)
const BUY_CAP = 0.235; // never buy a position past this share of equity
const BAND = 0.04; // no-trade band, share of equity
const CHECK_EVERY = 6; // entry/exit checks between rebalances
const FIRST_CHECK = 12;
const REBALANCE_FIRST = 18;
const REBALANCE_EVERY = 12;
const EXIT_SCORE = -0.01;
const MAX_SLIPPAGE_BPS = 10_000;

/** Close history per symbol, as plain numbers (raw scaled integers). */
const closes = new Map<string, number[]>();
/** Target weights whose buys go out on the next batch (after sells fill). */
let pending: Map<string, number> | null = null;
/** Fills seen so far, for the minimum-trades safety. */
let fillsSeen = 0;

interface Score {
  score: number;
  vol: number;
  momentum: number;
}

function scores(state: BarsState): Map<string, Score> {
  const out = new Map<string, Score>();
  for (const { symbol } of state.hello.symbols) {
    const c = closes.get(symbol) ?? [];
    if (c.length <= LOOKBACK) {
      out.set(symbol, { score: -9, vol: 0.01, momentum: -9 });
      continue;
    }
    const momentum = c[c.length - 1]! / c[c.length - 1 - LOOKBACK]! - 1;
    const rets: number[] = [];
    for (let j = c.length - LOOKBACK; j < c.length; j++) {
      rets.push(Math.log(c[j]! / c[j - 1]!));
    }
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const vol = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length);
    out.set(symbol, {
      score: momentum - VOL_PENALTY * vol * Math.sqrt(LOOKBACK),
      vol,
      momentum,
    });
  }
  return out;
}

/** The target portfolio: top-K strong scorers, inverse-vol weighted, breadth-scaled. */
function targetWeights(state: BarsState, sc: Map<string, Score>): Map<string, number> {
  const symbols = state.hello.symbols.map((s) => s.symbol);
  const ranked = [...symbols].sort((a, b) => sc.get(b)!.score - sc.get(a)!.score);
  const chosen = ranked.filter((s) => sc.get(s)!.score > SCORE_THRESHOLD).slice(0, TOP_K);
  const breadth = symbols.filter((s) => sc.get(s)!.momentum > 0).length / symbols.length;
  const exposure = MAX_EXPOSURE * breadth ** BREADTH_POWER;
  const out = new Map<string, number>();
  if (chosen.length === 0) return out;
  const invVol = new Map(chosen.map((s) => [s, 1 / Math.max(sc.get(s)!.vol, 0.002)]));
  const total = [...invVol.values()].reduce((a, b) => a + b, 0);
  for (const s of chosen) {
    out.set(s, Math.min((exposure * invVol.get(s)!) / total, WEIGHT_CAP));
  }
  return out;
}

/** Current position value per symbol, as a share of equity. */
function currentWeights(state: BarsState): Map<string, number> {
  const equity = Number(state.equity);
  const out = new Map<string, number>();
  for (const { symbol } of state.hello.symbols) {
    const pos = state.positions.get(symbol);
    out.set(symbol, pos && equity > 0 ? Number(state.value(symbol, pos.qty)) / equity : 0);
  }
  return out;
}

/** Buy orders topping positions up toward the target, band- and cap-limited. */
function buysToward(state: BarsState, target: Map<string, number>): OrderInput[] {
  const equity = Number(state.equity);
  const have = currentWeights(state);
  const minNotional = Number(state.hello.fees.min_notional_quote_units);
  const orders: { symbol: string; notional: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const deficit = ((target.get(symbol) ?? 0) - (have.get(symbol) ?? 0)) * equity;
    if (deficit > Math.max(25_000_000, (BAND * equity) / 2)) {
      const room = Math.max(0, BUY_CAP * equity - (have.get(symbol) ?? 0) * equity);
      orders.push({ symbol, notional: Math.min(deficit, room) });
    }
  }
  const total = orders.reduce((a, o) => a + o.notional, 0);
  const cash = Number(state.cash);
  const scale = total > cash && total > 0 ? cash / total : 1;
  return orders
    .map((o) => ({ symbol: o.symbol, notional: Math.floor(o.notional * scale) }))
    .filter((o) => o.notional >= minNotional)
    .map((o) => ({
      side: 'buy' as const,
      symbol: o.symbol,
      notional_quote_units: BigInt(o.notional),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    }));
}

/**
 * Move toward a target: sell overweight positions now (beyond the band) and
 * queue the buys for the next batch; with nothing to sell, buy immediately.
 */
function moveToward(state: BarsState, target: Map<string, number>): OrderInput[] {
  const have = currentWeights(state);
  const sells: OrderInput[] = [];
  for (const { symbol } of state.hello.symbols) {
    const want = target.get(symbol) ?? 0;
    const held = have.get(symbol) ?? 0;
    const pos = state.positions.get(symbol);
    if (pos && held - want > BAND) {
      const qty =
        want <= 0.001
          ? pos.qty
          : (pos.qty * BigInt(Math.round(((held - want) / held) * 1_000_000))) / 1_000_000n;
      if (qty > 0n) {
        sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
  }
  if (sells.length > 0) {
    pending = target;
    return sells;
  }
  return buysToward(state, target);
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const c = closes.get(symbol) ?? [];
      const close = state.close(symbol);
      if (close !== null) c.push(Number(close));
      closes.set(symbol, c);
    }
    fillsSeen += batch.fills.filter((f) => f.status === 'filled').length;
    if (state.warmingUp) return [];

    // Bar index within the scored window (0 = first tradable bar).
    const i = batch.seq - state.warmupBars;

    if (pending !== null) {
      const orders = buysToward(state, pending);
      pending = null;
      return orders;
    }

    if (i === 0) {
      const symbols = state.hello.symbols
        .map((s) => s.symbol)
        .filter((s) => state.close(s) !== null);
      const each = BigInt(Math.floor((Number(state.equity) * PROBE_TOTAL) / symbols.length));
      return symbols.map((symbol) => ({
        side: 'buy' as const,
        symbol,
        notional_quote_units: each,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      }));
    }

    // Minimum-trades safety for a window where nothing ever triggered.
    if (i === 60 && fillsSeen < 9) {
      const sc = scores(state);
      const ranked = state.hello.symbols
        .map((s) => s.symbol)
        .sort((a, b) => sc.get(b)!.score - sc.get(a)!.score)
        .slice(0, 3);
      const each = BigInt(Math.floor(Number(state.equity) * 0.004));
      return ranked.map((symbol) => ({
        side: 'buy' as const,
        symbol,
        notional_quote_units: each,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      }));
    }

    if (i < FIRST_CHECK) return [];
    const isRebalance = i >= REBALANCE_FIRST && (i - REBALANCE_FIRST) % REBALANCE_EVERY === 0;
    const isCheck = i % CHECK_EVERY === 0;
    if (!isRebalance && !isCheck) return [];

    const sc = scores(state);
    if (isRebalance) return moveToward(state, targetWeights(state, sc));

    const have = currentWeights(state);
    const exposure = [...have.values()].reduce((a, b) => a + b, 0);
    const collapsed = state.hello.symbols
      .map((s) => s.symbol)
      .filter((s) => (have.get(s) ?? 0) > 0.01 && sc.get(s)!.score < EXIT_SCORE);
    if (collapsed.length > 0 && exposure > 0.1) {
      const target = new Map(have);
      for (const s of collapsed) target.set(s, 0);
      return moveToward(state, target);
    }
    if (exposure < 0.2) {
      const target = targetWeights(state, sc);
      const total = [...target.values()].reduce((a, b) => a + b, 0);
      if (total > 0.15) return moveToward(state, target);
    }
    return [];
  },
});
