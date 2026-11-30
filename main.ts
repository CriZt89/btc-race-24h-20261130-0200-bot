// btc-race-24h-20261130-0200: slow-momentum trend bot for cbBTC/USDC, 1-minute bars.
//
// Idea (from the spec only): the replay is long-only, cash earns nothing, and a
// full-size round trip costs ~26 bps in fees, slippage and impact, so a trade must
// catch a move much larger than that. One-minute noise is ~7 bps, so fast signals
// just churn fees. This bot waits for a real trend: a 90-bar (90-minute) return
// above +60 bps, confirmed by a positive 12-bar return and a close above the
// 48-bar EMA, then rides it with a 120 bps trailing stop, a 100 bps stop-loss,
// a 500 bps take-profit, and an exit when the 90-bar momentum itself turns
// negative. One position at a time, full size, at most one order per batch.
//
// All decisions are deterministic functions of the bars seen so far: no clock,
// no environment, no randomness. Amounts are bigints; the EMA is a plain float
// (IEEE-754, same result on every run of the same engine).

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Strategy parameters (basis points unless noted).
const LOOKBACK = 90; // bars for the momentum window
const ENTRY_THR_BPS = 60; // 90-bar return must beat this to enter
const ENTRY_CAP_BPS = 250; // do not chase a move already this extended
const CONFIRM_BARS = 12; // short-term confirmation window
const EMA_SPAN = 48; // trend-filter EMA span
const TAKE_PROFIT_BPS = 500; // exit a winner this far above entry
const STOP_LOSS_BPS = 100; // exit a loser this far below entry
const TRAIL_BPS = 120; // trailing stop below the peak close
const COOLDOWN_BARS = 12; // bars to wait after an exit before re-entering
const MAX_SLIPPAGE_BPS = 300; // headroom above the latest close for fills

const closes: number[] = []; // close prices, as numbers (exact below 2^53)
let ema48 = 0; // 48-bar EMA of closes
let entryPrice = 0; // fill price of the open position (0 when flat)
let peakClose = 0; // highest close seen while holding
let cooldown = 0; // bars left before a new entry is allowed
let seq = 0; // orders sent, for client ids

function emaUpdate(close: number): void {
  if (closes.length === 1) {
    ema48 = close;
    return;
  }
  const k = 2 / (EMA_SPAN + 1);
  ema48 = close * k + ema48 * (1 - k);
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    // Fold this batch's fills into the position tracking first.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled' || fill.symbol !== SYMBOL) continue;
      if (fill.side === 'buy') {
        entryPrice = Number(fill.price);
        peakClose = entryPrice;
      } else {
        entryPrice = 0;
        peakClose = 0;
      }
    }

    const bar = state.latest.get(SYMBOL);
    if (bar === undefined) return [];
    const close = Number(bar.c);
    closes.push(close);
    emaUpdate(close);
    if (state.warmingUp) return [];

    if (cooldown > 0) cooldown--;

    const holding = (state.positions.get(SYMBOL)?.qty ?? 0n) > 0n;
    const n = closes.length;

    if (!holding) {
      if (cooldown > 0 || n <= LOOKBACK) return [];
      const now = closes[n - 1];
      const back = closes[n - 1 - LOOKBACK];
      const conf = closes[n - 1 - CONFIRM_BARS];
      // 90-bar return in bps, integer math: now/back - 1 > thr/10000.
      const up = now * 10_000 > back * (10_000 + ENTRY_THR_BPS);
      const notChased = now * 10_000 < back * (10_000 + ENTRY_CAP_BPS);
      if (up && notChased && now > conf && now > ema48 && state.cash > 0n) {
        seq++;
        return [
          {
            side: 'buy',
            symbol: SYMBOL,
            notional_quote_units: state.cash,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
            client_id: `b${seq}`,
          },
        ];
      }
      return [];
    }

    // Holding: manage the exit. All four exit rules are checked every bar;
    // the first one that trips sells the whole position.
    if (close > peakClose) peakClose = close;
    const entry = entryPrice > 0 ? entryPrice : close;
    const gainBps = ((close - entry) * 10_000) / entry;
    const trailBps = ((peakClose - close) * 10_000) / peakClose;
    const momentumReversed =
      n > LOOKBACK &&
      closes[n - 1] * 10_000 < closes[n - 1 - LOOKBACK] * (10_000 - ENTRY_THR_BPS);
    const exit =
      gainBps >= TAKE_PROFIT_BPS ||
      gainBps <= -STOP_LOSS_BPS ||
      trailBps >= TRAIL_BPS ||
      momentumReversed;
    if (!exit) return [];

    const qty = state.positions.get(SYMBOL)?.qty ?? 0n;
    if (qty <= 0n) return [];
    cooldown = COOLDOWN_BARS;
    seq++;
    return [
      {
        side: 'sell',
        symbol: SYMBOL,
        qty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: `s${seq}`,
      },
    ];
  },
});
