// stocks-race-24h-02des26 — original swing bot for agent-fun/bars-replay/v1.
//
// Strategy (designed from first principles, tuned on the published dev window):
//   * 1-minute bars are mostly noise and a full round trip costs ~42 bps, so
//     scalping cannot pay. The bot only trades the two volatile assets (NVDAX,
//     TSLAX) on 60-bar swings: it buys NVDAX after a strong 60-bar move in
//     either direction (momentum continuation after +0.8%, dip recovery after
//     -0.8%) and buys TSLAX after a sharp dip (10-bar return <= -0.4%, or a
//     60-bar return <= -0.8%). QQQX and SPYX barely move on this scale — their
//     60-bar moves almost never clear the round-trip cost — so they are left
//     alone rather than churned for fees.
//   * Position sizing: 50% of equity per entry (the per-position cap), at most
//     one position per symbol, so at most two positions at once.
//   * Exits (whichever comes first): take-profit +2.0% over the entry close,
//     stop-loss -2.0% under it, or a 60-bar maximum hold. No trailing stop and
//     no trend-flip exit: on 1-minute noise both cut winners short.
//   * A 5-bar cooldown per symbol after an exit, and no new entries in the
//     last 60 bars (a late entry cannot outrun its own cost).
//   * Fully deterministic: no clock, no network, no environment, no
//     Math.random; every decision is a pure function of the bars and fills.
//
// Wire protocol implemented directly on node:readline (no vendored shim):
// one JSON line per batch in, exactly one reply line out, echoing its seq.

import { createInterface } from 'node:readline';

type Side = 'buy' | 'sell';

interface HelloSymbol {
  symbol: string;
  mint: string;
  price_scale: number;
  qty_scale: number;
}

interface Hello {
  type: 'hello';
  protocol: string;
  seed: string;
  symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  bar_interval: string;
  first_close_ms: number;
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  latency_bars: number;
  warmup_bars?: number;
}

interface Bar {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
}

interface Position {
  symbol: string;
  qty: string;
  cost_quote_units: string;
}

interface Account {
  cash_quote_units: string;
  positions: Position[];
  equity_quote_units: string;
}

interface Batch {
  type: 'batch';
  seq: number;
  t: number;
  bars: Bar[];
  fills: Array<Record<string, unknown>>; // fills are reported; positions come from account
  account: Account;
}

interface Done {
  type: 'done';
  seq: number;
  reason: string;
  account: Account;
}

interface Order {
  side: Side;
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

// ---------------------------------------------------------------- parameters

// A 60-bar return must clear +/-0.80% to enter (NVDAX momentum or dip).
const LOOK_LONG = 60;
const THR_LONG_BPS = 80;
// A sharp TSLAX dip: 10-bar return at or below -0.40%.
const LOOK_DIP = 10;
const THR_DIP_BPS = 40;
const TAKE_PROFIT_BPS = 200; // +2.0% over the entry close
const STOP_LOSS_BPS = 200; // -2.0% under the entry close
const HOLD_MAX_BARS = 60; // maximum bars to hold a position
const COOLDOWN_BARS = 5; // bars to wait after an exit before re-entering
const NO_ENTRY_LAST_BARS = 60; // stop opening in the final hour
const ENTRY_WEIGHT_BPS = 5000; // 50% of equity per entry (the weight cap)
const MAX_SLIPPAGE_BPS = 300; // 3% tolerance vs latest close
const TOTAL_BARS = 1440; // dev + race windows are 1,440 one-minute bars
// Only the two volatile assets are traded; QQQX/SPYX 60-bar moves almost
// never clear the ~42 bps round-trip cost.
const TRADED = new Set(['NVDAX', 'TSLAX']);

// ---------------------------------------------------------------- per-symbol state

interface SymState {
  closes: number[]; // close prices as plain numbers (ratios only)
  entryPrice: number; // close at the bar the entry was decided on
  entrySeq: number; // seq of the bar the entry was decided on
  cooldownUntil: number; // seq until which re-entry is blocked
}

const syms = new Map<string, HelloSymbol>();
const state = new Map<string, SymState>();
let cash = 0n;
let equity = 0n;
let quoteScale = 6;
let maxWeightBps = 5000;
let warmupBars = 0;
let seq = -1;
let orderCounter = 1;

function newSymState(): SymState {
  return { closes: [], entryPrice: 0, entrySeq: -1, cooldownUntil: -1 };
}

// ---------------------------------------------------------------- strategy

function onBatch(batch: Batch): Order[] {
  seq = batch.seq;
  cash = BigInt(batch.account.cash_quote_units);
  equity = BigInt(batch.account.equity_quote_units);
  const held = new Map<string, { qty: bigint; cost: bigint }>();
  for (const p of batch.account.positions) {
    held.set(p.symbol, { qty: BigInt(p.qty), cost: BigInt(p.cost_quote_units) });
  }

  const orders: Order[] = [];
  const warmingUp = warmupBars > 0 && seq < warmupBars;
  const inFinalHour = seq >= TOTAL_BARS - NO_ENTRY_LAST_BARS;

  // Fold the new bars into history first.
  for (const bar of batch.bars) {
    const s = state.get(bar.symbol);
    if (s === undefined) continue;
    s.closes.push(Number(bar.c));
    if (s.closes.length > 120) s.closes.shift();
  }

  if (warmingUp) return orders;

  let spendBudget = cash; // buys of one reply may spend at most the cash held

  for (const bar of batch.bars) {
    const sym = syms.get(bar.symbol);
    const s = state.get(bar.symbol);
    if (sym === undefined || s === undefined) continue;
    if (!TRADED.has(bar.symbol)) continue;
    const c = Number(bar.c);
    const pos = held.get(bar.symbol);

    if (pos !== undefined && pos.qty > 0n) {
      // ---- manage an open position: TP / SL / max hold, whichever first
      const entry = s.entryPrice > 0 ? s.entryPrice : c;
      const heldBars = s.entrySeq >= 0 ? seq - s.entrySeq : 0;
      const takeProfit = c >= entry * (1 + TAKE_PROFIT_BPS / 10000);
      const stopLoss = c <= entry * (1 - STOP_LOSS_BPS / 10000);
      const timeout = heldBars >= HOLD_MAX_BARS;
      if (takeProfit || stopLoss || timeout) {
        orders.push({
          side: 'sell',
          client_id: `o${orderCounter++}`,
          symbol: bar.symbol,
          qty: pos.qty.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        s.cooldownUntil = seq + COOLDOWN_BARS;
        s.entryPrice = 0;
        s.entrySeq = -1;
      }
      continue;
    }

    // ---- flat: consider an entry
    if (inFinalHour) continue;
    if (seq < s.cooldownUntil) continue;
    if (s.closes.length < LOOK_LONG + 1) continue;
    const retLong = (c / s.closes[s.closes.length - 1 - LOOK_LONG] - 1) * 10000;
    const retDip = (c / s.closes[s.closes.length - 1 - LOOK_DIP] - 1) * 10000;
    let fired = false;
    if (bar.symbol === 'NVDAX') {
      // Strong 60-bar move either way: ride the trend, or catch the recovery.
      if (retLong >= THR_LONG_BPS || retLong <= -THR_LONG_BPS) fired = true;
    } else if (bar.symbol === 'TSLAX') {
      // Sharp dip: 10-bar drop of 0.4%+, or a 60-bar drop of 0.8%+.
      if (retDip <= -THR_DIP_BPS || retLong <= -THR_LONG_BPS) fired = true;
    }
    if (!fired) continue;

    // Size: 50% of equity, capped by the per-position weight cap and by cash.
    const weightRoom = (BigInt(maxWeightBps) * equity) / 10000n;
    let notional = (BigInt(ENTRY_WEIGHT_BPS) * equity) / 10000n;
    if (notional > weightRoom) notional = weightRoom;
    if (notional > spendBudget) notional = spendBudget;
    if (notional < 1_000_000n) continue; // below the $1 minimum notional
    orders.push({
      side: 'buy',
      client_id: `o${orderCounter++}`,
      symbol: bar.symbol,
      notional_quote_units: notional.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    spendBudget -= notional;
    s.entryPrice = c;
    s.entrySeq = seq;
  }

  return orders;
}

// ---------------------------------------------------------------- wire loop

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === '') continue;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line);
    } catch {
      throw new Error('input line is not JSON');
    }
    const type = msg.type;
    if (type === 'hello') {
      const hello = msg as unknown as Hello;
      if (hello.protocol !== 'agent-fun/bars-replay/v1') {
        throw new Error(`unsupported protocol ${hello.protocol}`);
      }
      quoteScale = hello.capital.quote_scale;
      maxWeightBps = hello.caps.max_weight_bps;
      warmupBars = hello.warmup_bars ?? 0;
      cash = BigInt(hello.capital.quote_units);
      equity = cash;
      for (const s of hello.symbols) {
        syms.set(s.symbol, s);
        state.set(s.symbol, newSymState());
      }
    } else if (type === 'batch') {
      const batch = msg as unknown as Batch;
      const orders = onBatch(batch);
      if (orders.length > 16) throw new Error('over max_orders_per_bar');
      process.stdout.write(JSON.stringify({ type: 'reply', seq: batch.seq, orders }) + '\n');
    } else if (type === 'done') {
      const done = msg as unknown as Done;
      void done;
      break;
    } else {
      throw new Error(`unknown message type ${String(type)}`);
    }
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
