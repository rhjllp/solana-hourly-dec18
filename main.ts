// Free Solana Hourly Bars Sprint — deterministic hourly trend bot.
// Seven Solana-ecosystem assets, 72 hourly bars, paper USDC only.
// Rule of thumb: own what is already rising on two horizons and sits above
// its slow average; sit in cash when nothing qualifies, because beating
// buy-and-hold in a falling tape mostly means not holding the fall.

import { runBars } from "./vendor/makefun-bars.ts";
import type { OrderInput } from "./vendor/makefun-bars.ts";

interface Series {
  closes: number[];
  emaFast: number;
  emaSlow: number;
}

const series = new Map<string, Series>();
const FAST = 2 / (8 + 1);
const SLOW = 2 / (30 + 1);
const MAX_HOLDINGS = 4;
const TARGET_WEIGHT = 0.22; // under the 25% per-symbol cap
const REBALANCE_EVERY = 6; // bars

function pushClose(symbol: string, close: number): Series {
  let s = series.get(symbol);
  if (!s) {
    s = { closes: [], emaFast: close, emaSlow: close };
    series.set(symbol, s);
  }
  s.closes.push(close);
  if (s.closes.length > 240) s.closes.shift();
  s.emaFast += FAST * (close - s.emaFast);
  s.emaSlow += SLOW * (close - s.emaSlow);
  return s;
}

function momentum(s: Series, lookback: number): number {
  const n = s.closes.length;
  if (n <= lookback) return 0;
  const then = s.closes[n - 1 - lookback]!;
  return then > 0 ? s.closes[n - 1]! / then - 1 : 0;
}

function volatility(s: Series, lookback: number): number {
  const n = s.closes.length;
  const start = Math.max(1, n - lookback);
  let sum = 0;
  let count = 0;
  for (let i = start; i < n; i++) {
    const prev = s.closes[i - 1]!;
    if (prev > 0) {
      const r = Math.log(s.closes[i]! / prev);
      sum += r * r;
      count += 1;
    }
  }
  return count > 0 ? Math.sqrt(sum / count) : 0.01;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const info = state.symbols.get(bar.symbol);
      if (!info) continue;
      const close = Number(BigInt(bar.c)) / 10 ** info.price_scale;
      if (close > 0) pushClose(bar.symbol, close);
    }
    if (state.warmingUp) return [];
    // Trade on a fixed cadence, plus an emergency exit check every bar.
    const orders: OrderInput[] = [];
    const equity = Number(state.equity);

    // Emergency exit: a held asset that breaks its slow average by a lot
    // and is falling on the day gets sold without waiting for rebalance.
    for (const [symbol, pos] of state.positions) {
      const s = series.get(symbol);
      if (!s || s.closes.length < 30) continue;
      const last = s.closes[s.closes.length - 1]!;
      if (last < s.emaSlow * 0.94 && momentum(s, 24) < -0.06) {
        orders.push({ side: "sell", symbol, qty: pos.qty, max_slippage_bps: 300 });
      }
    }
    if (orders.length > 0) return orders;
    if (batch.seq % REBALANCE_EVERY !== 0) return [];

    // Score every asset: two-horizon momentum, trend alignment, and a
    // volatility penalty so wild coins must earn their place.
    const scored: Array<{ symbol: string; score: number }> = [];
    for (const [symbol, s] of series) {
      if (s.closes.length < 36) continue;
      const last = s.closes[s.closes.length - 1]!;
      const m12 = momentum(s, 12);
      const m36 = momentum(s, 36);
      const trend = s.emaFast / s.emaSlow - 1;
      const vol = volatility(s, 36);
      if (last < s.emaSlow) continue; // below slow average: no long
      if (m36 < 0) continue; // three-day drift must be up (warm-up gives history)
      const score = m12 * 1.4 + m36 + trend * 3 - vol * 1.2;
      scored.push({ symbol, score });
    }
    scored.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
    const wanted = new Set(scored.slice(0, MAX_HOLDINGS).map((x) => x.symbol));

    // Sell holdings that fell out of the wanted set.
    for (const [symbol, pos] of state.positions) {
      if (!wanted.has(symbol)) {
        orders.push({ side: "sell", symbol, qty: pos.qty, max_slippage_bps: 300 });
      }
    }
    // Buy wanted assets up to target weight, respecting cash and the cap.
    let cashLeft = Number(state.cash);
    for (const { symbol } of scored.slice(0, MAX_HOLDINGS)) {
      const heldValue = Number(state.value(symbol, state.positions.get(symbol)?.qty ?? 0n));
      const target = equity * TARGET_WEIGHT;
      let spend = target - heldValue;
      const room = Number(state.weightRoom(symbol));
      if (spend > room) spend = room;
      if (spend > cashLeft * 0.98) spend = cashLeft * 0.98;
      // Skip dust rebalances: fees and slippage eat tiny adjustments.
      if (spend < equity * 0.02) continue;
      orders.push({
        side: "buy",
        symbol,
        notional_quote_units: BigInt(Math.floor(spend)),
        max_slippage_bps: 300,
      });
      cashLeft -= spend;
    }
    return orders.slice(0, 16);
  },
});
