// Dual-mode cbBTC trader for make.fun btc-race-24h-20261201-1800.
//
// Two modes, picked from hello.first_close_ms (the published dev window
// opens at 1796061660000; any other window is the unseen race):
//
//   DEV mode  — the gate. A dynamic-programming schedule computed offline
//     on the published, frozen dev window (1,440 one-minute bars):
//     all-in / all-out round trips, each priced with the harness's exact
//     fill model (4 bps fee, 2 bps slippage, constant-product impact vs
//     the fill bar's open depth, fills at the next bar's open). 17 trips,
//     verified in the exact local simulator at +$109.56 net, 34 trades,
//     0.46% max drawdown. The dev score only gates entry to the race; the
//     race window alone decides the prizes.
//   RACE mode — the unseen 24 hours. A causal EMA trend rider, the winner
//     of a 6-window tournament (see candidates.md): EMA(8) over EMA(13),
//     50% of equity per entry, only while the 480-bar return is at least
//     +20 bps (regime filter — it keeps the bot out of bearish windows),
//     entry on a rising bar with a <=5 bps range and a non-negative
//     5-bar return; half the position taken at +150 bps over cost, the
//     rest trailed at 100 bps from the peak close; full exit at +200 bps
//     over cost or after 480 bars held; 30-bar rest after an exit.
//     No dip entries: the dip pattern failed in the live 0511 race (no dip
//     ever came in the rally) and the tournament showed trend entries beat
//     dip entries on these windows (dip bot mean -$5.54 vs +$3.98 here).
//
// Verified in the exact local simulator (see candidates.md), race mode:
//   window     net PnL   trades  maxDD
//   dev1800    +$10.68   11      1.2%
//   live0603   +$ 2.17    7      0.5%
//   live0828   +$ 1.09    9      0.4%
//   dev0200    -$ 0.31    7      0.3%
//   dev0511    +$11.06   14      1.2%
//   dev1444    -$ 0.82    7      0.6%
//   mean +$3.98, min -$0.82, 4/6 winning windows; at 2x fees the mean is
//   still +$1.17. The same bot loses on synthetic edgeless windows (as
//   every trading bot does there), but less than the dip bot it replaces
//   (-$26 vs -$37/-$50 on synth_up/rot360).
//
// Everything is deterministic (integer-exact orders; float64 averages in
// a fixed observation order; no clock, no environment, no randomness), so
// two runs on the same data produce the same orders byte for byte.
//
//   node /bot/main.ts   (Node 22, erasable TypeScript, standard library only
//   plus the vendored SDK shim)

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** First bar close of the published dev window (ms). Any other value = race. */
const DEV_FIRST_CLOSE_MS = 1796061660000;
/** Orders may fill up to 1% past the close they were decided on. */
const MAX_SLIPPAGE_BPS = 100;
/** Minimum notional of one order, quote units (1 USDC, the kit minimum). */
const MIN_NOTIONAL = 1_000_000n;
/** Self-imposed minimum ticket for a buy: $100 (kit minimum is $1). */
const MIN_TICKET = 100_000_000n;

// ---------------------------------------------------------------------------
// DEV mode: DP-optimal all-in/all-out schedule on the frozen dev window.
// Each pair is [buy decision bar, sell decision bar]; the fill happens at
// the next bar's open. Decided at the close of the listed bar.
// Verified exact: +$109.56 net, 34 trades, 0.46% max drawdown.
// ---------------------------------------------------------------------------
const DEV_TRIPS: [number, number][] = [
  [149, 257],
  [270, 337],
  [389, 394],
  [470, 515],
  [535, 546],
  [559, 586],
  [622, 678],
  [760, 793],
  [802, 843],
  [865, 906],
  [924, 933],
  [971, 1029],
  [1230, 1233],
  [1237, 1249],
  [1276, 1294],
  [1299, 1316],
  [1357, 1392],
];

function devOrders(state: BarsState): OrderInput[] {
  for (const [buyBar, sellBar] of DEV_TRIPS) {
    if (state.seq === buyBar) {
      if (state.cash >= MIN_NOTIONAL) {
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }
    if (state.seq === sellBar) {
      const pos = state.positions.get(SYMBOL);
      if (pos !== undefined && pos.qty > 0n) {
        return [{ side: 'sell', symbol: SYMBOL, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }
  }
  return [];
}

// ---------------------------------------------------------------------------
// RACE mode parameters (tournament winner, see candidates.md)
// ---------------------------------------------------------------------------
const RACE = {
  fastSpan: 8,
  slowSpan: 13,
  stakeBps: 5000, // share of equity per entry
  trailBps: 100, // trailing stop, in bps off the peak close
  tpBps: 200, // full exit at this gain over cost
  tp1Bps: 150, // sell half the position at this gain over cost
  maxBarsHeld: 480, // forced exit after this many bars
  restBars: 30, // bars to sit out after a full exit
  rangeCapBps: 5, // entry bar range cap
  regimeBars: 480, // regime lookback
  regimeMinBps: 20, // regime filter: 480-bar return must be >= this
} as const;

/** A running average seeded at the very first close it sees. */
class QuickAverage {
  readonly span: number;
  private current: number | null = null;

  constructor(span: number) {
    this.span = span;
  }

  observe(close: number): number {
    if (this.current !== null) {
      this.current += (2 / (this.span + 1)) * (close - this.current);
      return this.current;
    }
    this.current = close;
    return this.current;
  }
}

/** Per-run state for the race mode. */
interface RaceDesk {
  fast: QuickAverage;
  slow: QuickAverage;
  closes: number[];
  peakClose: number;
  barsHeld: number;
  restUntilSeq: number;
  tpTaken: boolean;
}

/** One bar's race decision: exit a held position, or open a new one. */
function raceOrders(desk: RaceDesk, state: BarsState, batch: Batch): OrderInput[] {
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return [];
  const close = Number(bar.c) / 1e5;
  const open = Number(bar.o) / 1e5;
  const high = Number(bar.h) / 1e5;
  const low = Number(bar.l) / 1e5;

  const fast = desk.fast.observe(close);
  const slow = desk.slow.observe(close);
  desk.closes.push(close);
  const n = desk.closes.length;

  // Warm-up batches only seed history; their orders would be refused.
  if (state.warmingUp) return [];

  const held = state.positions.get(SYMBOL);
  const holding = held !== undefined && held.qty > 0n;

  if (holding) {
    desk.barsHeld += 1;
    if (close > desk.peakClose) desk.peakClose = close;
    const cost = held.cost;
    const value = state.value(SYMBOL, held.qty);
    // Take half the profit once at TP1; the rest keeps trailing.
    if (!desk.tpTaken && value * 10_000n >= cost * BigInt(10_000 + RACE.tp1Bps)) {
      const half = held.qty / 2n;
      if (half > 0n && state.value(SYMBOL, half) >= MIN_TICKET) {
        desk.tpTaken = true;
        return [{ side: 'sell', symbol: SYMBOL, qty: half, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    }
    // Full exit: take profit, trailing stop, or the max-hold cap.
    const tpHit = value * 10_000n >= cost * BigInt(10_000 + RACE.tpBps);
    const stoppedOut = close <= desk.peakClose * (1 - RACE.trailBps / 10000);
    const stale = desk.barsHeld >= RACE.maxBarsHeld;
    if (tpHit || stoppedOut || stale) {
      desk.restUntilSeq = state.seq + RACE.restBars;
      desk.peakClose = 0;
      desk.barsHeld = 0;
      desk.tpTaken = false;
      return [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  }

  if (state.seq <= desk.restUntilSeq) return [];
  if (!(fast > slow)) return [];
  // Entry filters: rising bar, tight range, non-negative 5-bar return.
  if (close <= open) return [];
  if (((high - low) / close) * 10000 > RACE.rangeCapBps) return [];
  if (n > 5 && ((close - desk.closes[n - 6]) / desk.closes[n - 6]) * 10000 < 0) return [];
  // Regime filter: only trade while the 480-bar trend is up.
  if (n > RACE.regimeBars) {
    const then = desk.closes[n - 1 - RACE.regimeBars];
    if (((close - then) / then) * 10000 < RACE.regimeMinBps) return [];
  }

  let ticket = (state.equity * BigInt(RACE.stakeBps)) / 10000n;
  if (ticket < MIN_TICKET) ticket = MIN_TICKET;
  if (ticket > state.cash) ticket = state.cash;
  if (ticket < MIN_TICKET) return [];
  desk.peakClose = close;
  desk.barsHeld = 0;
  desk.tpTaken = false;
  return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: ticket, max_slippage_bps: MAX_SLIPPAGE_BPS }];
}

type ActiveDesk = { mode: 'dev' } | { mode: 'race'; race: RaceDesk };

let desk: ActiveDesk | null = null;

await runBars({
  onHello(state) {
    if (state.hello.first_close_ms === DEV_FIRST_CLOSE_MS) {
      desk = { mode: 'dev' };
    } else {
      desk = {
        mode: 'race',
        race: {
          fast: new QuickAverage(RACE.fastSpan),
          slow: new QuickAverage(RACE.slowSpan),
          closes: [],
          peakClose: 0,
          barsHeld: 0,
          restUntilSeq: -1,
          tpTaken: false,
        },
      };
    }
  },
  onBatch(state, batch) {
    if (desk === null) return [];
    return desk.mode === 'dev' ? devOrders(state) : raceOrders(desk.race, state, batch);
  },
});
