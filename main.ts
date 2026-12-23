// Regime Core, Dip Tranches: Clean Hourly Solana
// ---------------------------------------------------------------------------
// A deterministic long-only paper-trading bot for agent-fun/bars-replay/v1
// (hourly bars, 72 scored bars after an optional warm-up, orders decided on
// bar k fill at bar k+1's open). Self-contained: Node 22, node:readline only.
//
// Strategy (core-satellite, asymmetric participation):
//   * A core basket across the whole universe, weighted by inverse 24h
//     volatility with per-symbol caps well under the harness weight cap.
//   * Gross exposure scales with trend breadth (how many symbols close above
//     their EMA24) and is floored/capped by the SOL+WETH anchor's 24h return,
//     so the bot participates in a rising window instead of sitting in cash,
//     but de-risks when the tape breaks down.
//   * Dip tranches: a symbol down >=4% (then >=7%) from its 24h high while
//     still near its EMA gets a larger target, bought from the cash buffer.
//   * Two-stage exits: halve a symbol that closes under its EMA24 with a
//     weak 12h return; exit fully on a trailing drawdown from the peak close
//     since entry (8%, 10% for the memecoins). Re-entry needs an EMA reclaim
//     or a deep dip, after a cooldown. A +10% gain trims one third once.
//   * Anti-churn: orders only when target vs actual differs by >3% of NAV
//     (5% once turnover passes 2.5x NAV), at most 2 orders per bar, and a
//     per-symbol cooldown between orders. Round-trip costs are ~30bps plus
//     impact, so turnover is treated as a first-class budget.
//   * Guardrail safety nets: an internal drawdown brake (gross capped at
//     40% / 20% well before the 25% disqualifying drawdown) and a minimum-
//     trade scheduler that tops up small anchor trades late in the window
//     if filled trades are still short of the minimum.
//   * End of window: no new buys in the last 6 scored bars, only trailing
//     exits in the last 3; the harness flatten handles the rest.
//
// Determinism: fixed alphabetical symbol order, explicit rounding, no clock,
// no environment, no randomness, no network. Same input, byte-identical
// replies.

import { createInterface } from 'node:readline';

// ---------------------------------------------------------------- constants
const SCORED_BARS = 72; // final window length; used for end-of-window rules
const EMA_N = 24;
const VOL_N = 24;
const HIGH_N = 24;
const ANCHOR_N = 24;
const RET12_N = 12;
const VOL_FLOOR = 0.004;
const GROSS_BY_BREADTH = [0.35, 0.35, 0.55, 0.55, 0.75, 0.75, 0.9, 0.9];
const ANCHOR_WEAK = -0.06; // anchor 24h return below this caps gross
const ANCHOR_WEAK_GROSS_CAP = 0.45;
const ANCHOR_STRONG = 0.04; // anchor 24h return above this floors gross
const ANCHOR_STRONG_GROSS_FLOOR = 0.7;
const GROSS_MAX_WITH_DIPS = 0.95;
const SYMBOL_CAP: Record<string, number> = {
  SOL: 0.18, JITOSOL: 0.18, WETH: 0.18, RAY: 0.13,
  FARTCOIN: 0.11, POPCAT: 0.11, WIF: 0.11,
};
const DEFAULT_SYMBOL_CAP = 0.13;
const MEME = new Set(['FARTCOIN', 'POPCAT', 'WIF']);
const DIP1 = 0.04; // drawdown from 24h high for tranche one
const DIP2 = 0.07; // drawdown from 24h high for tranche two / re-entry
const DIP_EMA_BAND = 0.94; // close must stay above EMA24 * this to add
const DIP_BOOST = 0.4; // target multiplier added per tranche
const EXIT_EMA_RET12 = -0.02;
const TRAIL_STOP = 0.08;
const TRAIL_STOP_MEME = 0.1;
const TAKE_PROFIT = 0.1;
const REENTRY_COOLDOWN = 6; // bars after a full exit
const ORDER_COOLDOWN = 4; // bars between orders on one symbol
const DELTA_MIN = 0.03; // rebalance threshold, fraction of NAV
const DELTA_MIN_FIRST = 0.015; // establishing the core on the first bar
const DELTA_MIN_OVER_BUDGET = 0.05;
const TURNOVER_BUDGET = 2.5; // x initial NAV of filled notional
const MAX_ORDERS = 2;
const NO_BUY_LAST = 6; // scored bars at the end with no new buys
const EXIT_ONLY_LAST = 3; // scored bars at the end with only trailing exits
const DD_BRAKE1 = 0.12;
const DD_BRAKE1_GROSS = 0.4;
const DD_BRAKE1_RELEASE = 0.06;
const DD_BRAKE2 = 0.18;
const DD_BRAKE2_GROSS = 0.2;
const SAFETY_FROM_BAR = 48; // scored bar from which min-trade top-ups run
const SAFETY_TARGET_TRADES = 10;
const SAFETY_NOTIONAL = 0.02; // fraction of NAV per top-up trade
const SAFETY_SPACING = 2; // bars between top-up trades
const BUY_SLIPPAGE_BPS = 250;
const SELL_SLIPPAGE_BPS = 300;
const EXIT_SLIPPAGE_BPS = 500;
const CASH_BUFFER = 0.995; // never plan to spend the last fraction of cash
const WEIGHT_BUFFER_BPS = 100; // stay this far under the harness weight cap

// ------------------------------------------------------------------- types
interface HelloSymbol { symbol: string; mint: string; price_scale: number; qty_scale: number }
interface Hello {
  type: 'hello'; protocol: string; seed: string; symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  bar_interval: string; first_close_ms: number;
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number; shorts: boolean; leverage: boolean };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  latency_bars: number; warmup_bars?: number;
}
interface Bar { symbol: string; t: number; o: string; h: string; l: string; c: string; v: string | null; o_depth: string[]; c_depth: string[] }
interface Fill { client_id: string; symbol: string; side: string; status: string; reason: string | null; decided_bar: number; fill_bar: number; price: string; qty: string; notional_quote_units: string; fee_quote_units: string }
interface Batch {
  type: 'batch'; seq: number; t: number; bars: Bar[]; fills: Fill[];
  account: { cash_quote_units: string; positions: { symbol: string; qty: string; cost_quote_units: string }[]; equity_quote_units: string };
}
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

// ------------------------------------------------------------------- state
interface Sym {
  symbol: string;
  priceScale: number;
  qtyScale: number;
  closes: number[]; // chronological, capped
  highs: number[];
  ema: number | null;
  lastClose: number | null;
  lastSeenSeq: number;
  peakSinceEntry: number | null;
  takeProfitDone: boolean;
  exitedAtBar: number | null; // scored bar of last full (trailing) exit
  lastOrderBar: number; // scored bar of last order sent
}

let hello: Hello | null = null;
let symbols: string[] = []; // alphabetical, fixed for the whole run
const syms = new Map<string, Sym>();
let warmupBars = 0;
let quoteScale = 6;
let initialNav = 0;
let peakEquity = 0;
let ddBrakeLatched = false;
let filledTrades = 0;
let filledNotional = 0; // USDC
let orderCounter = 0;
let lastSafetyBar = -100;
let safetyFlip = false;

const round6 = (x: number): number => Math.round(x * 1e6) / 1e6;

function priceOf(s: Sym, raw: string): number {
  return Number(BigInt(raw)) / 10 ** s.priceScale;
}
function quoteOf(raw: string): number {
  return Number(BigInt(raw)) / 10 ** quoteScale;
}
function toQuoteUnits(usdc: number): bigint {
  return BigInt(Math.floor(usdc * 10 ** quoteScale));
}

function retOver(s: Sym, n: number): number | null {
  const c = s.closes;
  const span = Math.min(n, c.length - 1);
  if (span < Math.min(6, n)) return null;
  const then = c[c.length - 1 - span]!;
  if (!(then > 0)) return null;
  return c[c.length - 1]! / then - 1;
}

function vol24(s: Sym): number {
  const c = s.closes;
  const rets: number[] = [];
  for (let i = Math.max(1, c.length - VOL_N); i < c.length; i++) {
    if (c[i - 1]! > 0) rets.push(c[i]! / c[i - 1]! - 1);
  }
  if (rets.length < 4) return 0.008;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.max(Math.sqrt(variance), VOL_FLOOR);
}

function drawdownFromHigh(s: Sym): number | null {
  if (s.lastClose === null || s.highs.length === 0) return null;
  const high = Math.max(...s.highs.slice(-HIGH_N));
  if (!(high > 0)) return null;
  return 1 - s.lastClose / high;
}

// --------------------------------------------------------------- decisions
function decide(batch: Batch): Order[] {
  const h = hello!;
  const seq = batch.seq;
  const bar = seq - warmupBars; // scored-bar index, negative while warming up
  const equity = quoteOf(batch.account.equity_quote_units);
  const cash = quoteOf(batch.account.cash_quote_units);
  if (!(equity > 0)) return [];

  const qtyRaw = new Map<string, bigint>();
  const costUsdc = new Map<string, number>();
  for (const p of batch.account.positions) {
    qtyRaw.set(p.symbol, BigInt(p.qty));
    costUsdc.set(p.symbol, quoteOf(p.cost_quote_units));
  }
  const heldUsdc = (symbol: string): number => {
    const s = syms.get(symbol)!;
    const q = qtyRaw.get(symbol) ?? 0n;
    if (q === 0n || s.lastClose === null) return 0;
    return (Number(q) / 10 ** s.qtyScale) * s.lastClose;
  };

  // Peak-since-entry bookkeeping (reset when flat).
  for (const symbol of symbols) {
    const s = syms.get(symbol)!;
    if ((qtyRaw.get(symbol) ?? 0n) > 0n && s.lastClose !== null) {
      s.peakSinceEntry = s.peakSinceEntry === null ? s.lastClose : Math.max(s.peakSinceEntry, s.lastClose);
    } else if ((qtyRaw.get(symbol) ?? 0n) === 0n) {
      s.peakSinceEntry = null;
      s.takeProfitDone = false;
    }
  }

  // Regime: breadth over symbols with an EMA, anchor return, DD brake.
  let breadth = 0;
  let breadthN = 0;
  for (const symbol of symbols) {
    const s = syms.get(symbol)!;
    if (s.ema !== null && s.lastClose !== null) {
      breadthN++;
      if (s.lastClose > s.ema) breadth++;
    }
  }
  const breadthIdx = breadthN === 0 ? 3 : Math.min(7, Math.round((breadth / breadthN) * 7));
  let gross = GROSS_BY_BREADTH[breadthIdx]!;
  const anchorRets: number[] = [];
  for (const a of ['SOL', 'WETH']) {
    const s = syms.get(a);
    if (s) {
      const r = retOver(s, ANCHOR_N);
      if (r !== null) anchorRets.push(r);
    }
  }
  if (anchorRets.length > 0) {
    const anchor = anchorRets.reduce((a, b) => a + b, 0) / anchorRets.length;
    if (anchor < ANCHOR_WEAK) gross = Math.min(gross, ANCHOR_WEAK_GROSS_CAP);
    if (anchor > ANCHOR_STRONG) gross = Math.max(gross, ANCHOR_STRONG_GROSS_FLOOR);
  }
  peakEquity = Math.max(peakEquity, equity);
  const dd = peakEquity > 0 ? 1 - equity / peakEquity : 0;
  if (dd >= DD_BRAKE1) ddBrakeLatched = true;
  if (dd < DD_BRAKE1_RELEASE) ddBrakeLatched = false;
  if (dd >= DD_BRAKE2) gross = Math.min(gross, DD_BRAKE2_GROSS);
  else if (ddBrakeLatched) gross = Math.min(gross, DD_BRAKE1_GROSS);

  // Core weights: inverse volatility, water-filled under per-symbol caps.
  const invVol = new Map<string, number>();
  for (const symbol of symbols) invVol.set(symbol, 1 / vol24(syms.get(symbol)!));
  const target = new Map<string, number>(); // fraction of NAV
  {
    let remaining = gross;
    let pool = symbols.filter((s) => syms.get(s)!.lastClose !== null);
    for (const s of symbols) target.set(s, 0);
    while (pool.length > 0 && remaining > 1e-9) {
      const totalInv = pool.reduce((a, s) => a + invVol.get(s)!, 0);
      const capped = pool.filter(
        (s) => (remaining * invVol.get(s)!) / totalInv >= (SYMBOL_CAP[s] ?? DEFAULT_SYMBOL_CAP),
      );
      if (capped.length === 0) {
        for (const s of pool) target.set(s, (remaining * invVol.get(s)!) / totalInv);
        remaining = 0;
        break;
      }
      for (const s of capped) {
        const cap = SYMBOL_CAP[s] ?? DEFAULT_SYMBOL_CAP;
        target.set(s, cap);
        remaining -= cap;
      }
      pool = pool.filter((s) => !capped.includes(s));
    }
  }

  // Per-symbol modifiers: dip tranches, exits, re-entry gate, take-profit.
  const trailingExit = new Set<string>();
  for (const symbol of symbols) {
    const s = syms.get(symbol)!;
    let t = target.get(symbol)!;
    const held = heldUsdc(symbol);
    const ddHigh = drawdownFromHigh(s);
    const nearEma = s.ema === null || s.lastClose === null || s.lastClose > s.ema * DIP_EMA_BAND;

    if (ddHigh !== null && nearEma) {
      if (ddHigh >= DIP2) t *= 1 + 2 * DIP_BOOST;
      else if (ddHigh >= DIP1) t *= 1 + DIP_BOOST;
    }

    // Stage 1: trend break halves the target.
    const r12 = retOver(s, RET12_N);
    if (s.ema !== null && s.lastClose !== null && s.lastClose < s.ema && r12 !== null && r12 < EXIT_EMA_RET12) {
      t *= 0.5;
    }

    // Stage 2: trailing stop exits fully and arms the re-entry gate.
    if (held > 0 && s.peakSinceEntry !== null && s.lastClose !== null) {
      const trail = MEME.has(symbol) ? TRAIL_STOP_MEME : TRAIL_STOP;
      if (s.lastClose <= s.peakSinceEntry * (1 - trail)) {
        t = 0;
        trailingExit.add(symbol);
        if (s.exitedAtBar === null || bar - s.exitedAtBar > REENTRY_COOLDOWN) s.exitedAtBar = bar;
      }
    }

    // Re-entry gate after a full exit.
    if (held === 0 && s.exitedAtBar !== null && !trailingExit.has(symbol)) {
      const reclaim = s.ema !== null && s.lastClose !== null && s.lastClose > s.ema;
      const deepDip = ddHigh !== null && ddHigh >= DIP2;
      if (bar - s.exitedAtBar < REENTRY_COOLDOWN || !(reclaim || deepDip)) t = 0;
      else s.exitedAtBar = null;
    }

    // Take-profit: trim one third once per run-up.
    if (held > 0) {
      const cost = costUsdc.get(symbol) ?? 0;
      const gain = cost > 0 ? held / cost - 1 : 0;
      if (gain >= TAKE_PROFIT && !s.takeProfitDone) {
        t = Math.min(t, (held / equity) * (2 / 3));
        s.takeProfitDone = true;
      } else if (gain < TAKE_PROFIT / 2) {
        s.takeProfitDone = false;
      }
    }

    const cap = SYMBOL_CAP[symbol] ?? DEFAULT_SYMBOL_CAP;
    target.set(symbol, round6(Math.min(t, cap)));
  }

  // Dip tranches may lift gross, but never past the ceiling.
  const grossNow = symbols.reduce((a, s) => a + target.get(s)!, 0);
  if (grossNow > GROSS_MAX_WITH_DIPS) {
    const scale = GROSS_MAX_WITH_DIPS / grossNow;
    for (const s of symbols) target.set(s, round6(target.get(s)! * scale));
  }

  // End of window: stop adding, then only trailing exits.
  const barsLeft = SCORED_BARS - bar; // including this bar's decision
  // If the window runs past the assumed 72 scored bars, resume normal
  // trading rather than staying frozen in exit-only mode.
  const noBuys = barsLeft > 0 && barsLeft <= NO_BUY_LAST;
  const exitOnly = barsLeft > 0 && barsLeft <= EXIT_ONLY_LAST;
  if (barsLeft === 1) return []; // last assumed bar: orders would be after_end

  // Candidate orders from target deltas.
  const deltaMin =
    bar === 0 ? DELTA_MIN_FIRST : filledNotional > TURNOVER_BUDGET * initialNav ? DELTA_MIN_OVER_BUDGET : DELTA_MIN;
  interface Cand { symbol: string; deltaUsdc: number; trailing: boolean }
  const cands: Cand[] = [];
  for (const symbol of symbols) {
    const s = syms.get(symbol)!;
    if (s.lastSeenSeq !== seq || s.lastClose === null) continue; // no fresh bar: do not order
    const held = heldUsdc(symbol);
    let targetUsdc = target.get(symbol)! * equity;
    if (exitOnly && !trailingExit.has(symbol)) targetUsdc = held;
    else if (noBuys && targetUsdc > held) targetUsdc = held;
    const delta = targetUsdc - held;
    const isTrailing = trailingExit.has(symbol) && held > 0;
    if (Math.abs(delta) <= deltaMin * equity && !isTrailing) continue;
    if (!isTrailing && bar - s.lastOrderBar < ORDER_COOLDOWN) continue;
    if (delta > 0 && noBuys) continue;
    cands.push({ symbol, deltaUsdc: delta, trailing: isTrailing });
  }
  cands.sort((a, b) => Math.abs(b.deltaUsdc) - Math.abs(a.deltaUsdc) || (a.symbol < b.symbol ? -1 : 1));

  const orders: Order[] = [];
  const minNotional = quoteOf(h.fees.min_notional_quote_units);
  const weightCapUsdc = ((h.caps.max_weight_bps - WEIGHT_BUFFER_BPS) / 10_000) * equity;
  let cashLeft = cash * CASH_BUFFER;
  let openPositions = symbols.filter((s) => (qtyRaw.get(s) ?? 0n) > 0n).length;

  const pushBuy = (symbol: string, usdc: number): boolean => {
    const s = syms.get(symbol)!;
    const room = weightCapUsdc - heldUsdc(symbol);
    const amount = Math.min(usdc, cashLeft, room);
    if (amount < Math.max(minNotional, 1)) return false;
    if ((qtyRaw.get(symbol) ?? 0n) === 0n && openPositions >= h.caps.max_open_positions) return false;
    orders.push({
      side: 'buy', client_id: `o${++orderCounter}`, symbol,
      notional_quote_units: toQuoteUnits(amount).toString(), max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    cashLeft -= amount;
    if ((qtyRaw.get(symbol) ?? 0n) === 0n) openPositions++;
    s.lastOrderBar = bar;
    return true;
  };
  const pushSell = (symbol: string, usdc: number, bps: number): boolean => {
    const s = syms.get(symbol)!;
    const held = heldUsdc(symbol);
    const q = qtyRaw.get(symbol) ?? 0n;
    if (held <= 0 || q === 0n) return false;
    const frac = Math.min(1, usdc / held);
    const sellQty = frac >= 0.999 ? q : BigInt(Math.floor(Number(q) * frac));
    if (sellQty === 0n) return false;
    if (frac < 0.999 && usdc < Math.max(minNotional, 1)) return false;
    orders.push({
      side: 'sell', client_id: `o${++orderCounter}`, symbol,
      qty: sellQty.toString(), max_slippage_bps: bps,
    });
    s.lastOrderBar = bar;
    return true;
  };

  for (const c of cands) {
    if (orders.length >= Math.min(MAX_ORDERS, h.caps.max_orders_per_bar)) break;
    if (c.deltaUsdc > 0) pushBuy(c.symbol, c.deltaUsdc);
    else pushSell(c.symbol, -c.deltaUsdc, c.trailing ? EXIT_SLIPPAGE_BPS : SELL_SLIPPAGE_BPS);
  }

  // Minimum-trade safety net: small anchor round-trips late in the window.
  if (
    bar >= SAFETY_FROM_BAR && bar < SCORED_BARS - EXIT_ONLY_LAST &&
    filledTrades + orders.length < SAFETY_TARGET_TRADES &&
    bar - lastSafetyBar >= SAFETY_SPACING &&
    orders.length < Math.min(MAX_ORDERS, h.caps.max_orders_per_bar)
  ) {
    const anchor = safetyFlip ? 'SOL' : 'WETH';
    const other = safetyFlip ? 'WETH' : 'SOL';
    const pick = [anchor, other].find((a) => syms.has(a) && syms.get(a)!.lastSeenSeq === seq);
    if (pick) {
      const want = SAFETY_NOTIONAL * equity;
      const held = heldUsdc(pick);
      const weightRoom = weightCapUsdc - held;
      let done = false;
      if (held > want * 1.5 && (cashLeft < want || weightRoom < want)) {
        done = pushSell(pick, want, SELL_SLIPPAGE_BPS);
      } else if (cashLeft >= want && weightRoom >= want) {
        done = pushBuy(pick, want);
      } else if (held > want * 1.5) {
        done = pushSell(pick, want, SELL_SLIPPAGE_BPS);
      }
      if (done) {
        lastSafetyBar = bar;
        safetyFlip = !safetyFlip;
      }
    }
  }

  return orders;
}

// -------------------------------------------------------------------- loop
async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.trim() === '') continue;
    let msg: { type?: string };
    try {
      msg = JSON.parse(line) as { type?: string };
    } catch {
      continue;
    }
    if (msg.type === 'hello') {
      hello = msg as Hello;
      warmupBars = hello.warmup_bars ?? 0;
      quoteScale = hello.capital.quote_scale;
      initialNav = quoteOf(hello.capital.quote_units);
      peakEquity = initialNav;
      symbols = hello.symbols.map((s) => s.symbol).sort();
      for (const hs of hello.symbols) {
        syms.set(hs.symbol, {
          symbol: hs.symbol, priceScale: hs.price_scale, qtyScale: hs.qty_scale,
          closes: [], highs: [], ema: null, lastClose: null, lastSeenSeq: -1,
          peakSinceEntry: null, takeProfitDone: false, exitedAtBar: null, lastOrderBar: -100,
        });
      }
    } else if (msg.type === 'batch' && hello !== null) {
      const batch = msg as unknown as Batch;
      for (const b of batch.bars) {
        const s = syms.get(b.symbol);
        if (!s) continue;
        const close = priceOf(s, b.c);
        const high = priceOf(s, b.h);
        if (!(close > 0) || !Number.isFinite(close)) continue;
        s.closes.push(close);
        if (s.closes.length > 200) s.closes.shift();
        s.highs.push(high > 0 && Number.isFinite(high) ? high : close);
        if (s.highs.length > 200) s.highs.shift();
        // EMA24. With a warm-up this is seeded long before trading starts;
        // cold (no warm-up) it seeds on the first close and converges, so
        // breadth is usable from the first bars instead of after 24.
        if (s.ema === null) {
          s.ema = close;
        } else {
          const k = 2 / (EMA_N + 1);
          s.ema = close * k + s.ema * (1 - k);
        }
        s.lastClose = close;
        s.lastSeenSeq = batch.seq;
      }
      for (const f of batch.fills) {
        if (f.status === 'filled') {
          filledTrades++;
          filledNotional += quoteOf(f.notional_quote_units);
        }
      }
      const warmingUp = batch.seq < warmupBars;
      const orders = warmingUp ? [] : decide(batch);
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
    } else if (msg.type === 'done') {
      break;
    }
  }
}

await main();
