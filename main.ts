// Kestrel hourly rotation bot.
//
// Idea, in one breath: every eight hours rank the seven Solana assets by a
// blend of one-day and two-day momentum, a smaller six-hour kick, and a
// bonus for sitting below the two-day high (the dip-rotation lesson: buy
// relative weakness inside an intact tape, not confirmed strength late).
// Hold the best four, sized inversely to their hourly volatility, and let
// total exposure follow market breadth: mostly cash when almost nothing
// rose over the last day, nearly fully invested when everything did. That
// breadth dial is what should beat an equal buy-and-hold basket in both
// directions -- less of the fall, concentrated in the leaders on the rise.
//
// Protocol notes that shape the code: orders decided on a bar fill at the
// next bar's open, sell proceeds cannot fund a buy in the same reply, and
// warm-up bars only build history. So a rotation is two steps: trim or
// exit first, then top up the targets on the following bar.

type Bar = { symbol: string; c: string };
type Position = { symbol: string; qty: string; cost_quote_units: string };
type Order =
  | { side: "buy"; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const REBALANCE_EVERY = 8; // hours between full re-ranks
const HOLD_COUNT = 4; // names held at once (weight cap is 25% each)
const WEIGHT_CAP = 0.245; // stay a hair under the 2500 bps cap
const CHURN_FLOOR = 0.2; // ignore rebalances that barely move weights
const SMALLEST_TRADE_USD = 25;
const STOP_LOSS = 0.08; // exit a name 8% under its cost basis
const FIRST_RERANK_HOUR = 16; // let a day-ish of bars accumulate first
const SLIPPAGE_BPS = 150;

let warmupBars = 0;
let priceScale = new Map<string, number>();
let qtyScale = new Map<string, number>();
let closes = new Map<string, number[]>();
let orderCounter = 0;
let filledCount = 0;
let queuedTargets: Map<string, number> | null = null;
let queuedAtSeq = -1;

function nextId(tag: string): string {
  orderCounter += 1;
  return `${tag}-${orderCounter}`;
}

function scaled(raw: string, scale: number): number {
  return Number(raw) / 10 ** scale;
}

function remember(bar: Bar): void {
  const list = closes.get(bar.symbol) ?? [];
  list.push(scaled(bar.c, priceScale.get(bar.symbol) ?? 0));
  if (list.length > 220) list.splice(0, list.length - 220);
  closes.set(bar.symbol, list);
}

function lookbackReturn(series: number[], hours: number): number {
  // The scored window may start with no warm-up at all, so early on a
  // "24h move" is really the move since the first bar we were shown.
  const span = Math.min(hours, series.length - 1);
  if (span <= 0) return 0;
  const then = series[series.length - 1 - span];
  return then > 0 ? series[series.length - 1] / then - 1 : 0;
}

function hourlyVolatility(series: number[]): number {
  const window = series.slice(-25);
  if (window.length < 4) return 0.01;
  const moves: number[] = [];
  for (let i = 1; i < window.length; i++) moves.push(window[i] / window[i - 1] - 1);
  const mean = moves.reduce((a, b) => a + b, 0) / moves.length;
  const variance = moves.reduce((a, b) => a + (b - mean) ** 2, 0) / moves.length;
  return Math.max(Math.sqrt(variance), 0.002);
}

function dipDepth(series: number[]): number {
  const window = series.slice(-48);
  const high = Math.max(...window);
  return high > 0 ? 1 - series[series.length - 1] / high : 0;
}

type Ranked = { symbol: string; score: number; vol: number; dayMove: number };

function rankAssets(): Ranked[] {
  const ranked: Ranked[] = [];
  for (const [symbol, series] of closes) {
    if (series.length < 5) continue;
    const dayMove = lookbackReturn(series, 24);
    const twoDayMove = lookbackReturn(series, 48);
    const kick = lookbackReturn(series, 6);
    const vol = hourlyVolatility(series);
    const score = dayMove + 0.5 * twoDayMove + 0.35 * kick + 0.3 * dipDepth(series) - 0.5 * vol;
    ranked.push({ symbol, score, vol, dayMove });
  }
  ranked.sort((a, b) => b.score - a.score);
  return ranked;
}

function exposureFor(ranked: Ranked[]): number {
  if (ranked.length === 0) return 0;
  const rising = ranked.filter((r) => r.dayMove > 0).length;
  const breadth = rising / ranked.length;
  let exposure = 0.08 + 0.88 * breadth ** 1.2;
  const sortedMoves = ranked.map((r) => r.dayMove).sort((a, b) => a - b);
  const medianMove = sortedMoves[Math.floor(sortedMoves.length / 2)];
  if (medianMove > 0.03) exposure = Math.min(0.96, exposure + 0.15);
  if (medianMove < -0.04) exposure = Math.max(0.08, exposure * 0.6);
  return exposure;
}

function targetWeights(): Map<string, number> {
  const ranked = rankAssets();
  const picks = ranked.slice(0, HOLD_COUNT);
  const exposure = exposureFor(ranked);
  const targets = new Map<string, number>();
  for (const r of ranked) targets.set(r.symbol, 0);
  if (picks.length === 0) return targets;
  const inverseVol = picks.map((p) => 1 / p.vol);
  const totalInverse = inverseVol.reduce((a, b) => a + b, 0);
  picks.forEach((pick, i) => {
    targets.set(pick.symbol, Math.min(WEIGHT_CAP, (exposure * inverseVol[i]) / totalInverse));
  });
  return targets;
}

type AccountView = {
  cashUsd: number;
  equityUsd: number;
  heldUsd: Map<string, number>;
  heldQtyRaw: Map<string, bigint>;
  costUsd: Map<string, number>;
};

function viewAccount(account: {
  cash_quote_units: string;
  equity_quote_units: string;
  positions: Position[];
}): AccountView {
  const heldUsd = new Map<string, number>();
  const heldQtyRaw = new Map<string, bigint>();
  const costUsd = new Map<string, number>();
  for (const pos of account.positions) {
    const series = closes.get(pos.symbol) ?? [];
    const lastClose = series[series.length - 1] ?? 0;
    const qty = scaled(pos.qty, qtyScale.get(pos.symbol) ?? 0);
    heldUsd.set(pos.symbol, qty * lastClose);
    heldQtyRaw.set(pos.symbol, BigInt(pos.qty));
    costUsd.set(pos.symbol, Number(pos.cost_quote_units) / 1e6);
  }
  return {
    cashUsd: Number(account.cash_quote_units) / 1e6,
    equityUsd: Number(account.equity_quote_units) / 1e6,
    heldUsd,
    heldQtyRaw,
    costUsd,
  };
}

function sellOrder(symbol: string, fraction: number, view: AccountView): Order | null {
  const rawQty = view.heldQtyRaw.get(symbol);
  if (rawQty === undefined || rawQty <= 0n) return null;
  const permyriad = BigInt(Math.max(0, Math.min(10000, Math.round(fraction * 10000))));
  const sellQty = (rawQty * permyriad) / 10000n;
  if (sellQty <= 0n) return null;
  return { side: "sell", client_id: nextId("trim"), symbol, qty: sellQty.toString(), max_slippage_bps: SLIPPAGE_BPS };
}

function buyOrders(targets: Map<string, number>, view: AccountView): Order[] {
  const orders: Order[] = [];
  let spendable = view.cashUsd * 0.995;
  const rankedTargets = [...targets.entries()].sort((a, b) => b[1] - a[1]);
  for (const [symbol, weight] of rankedTargets) {
    if (weight <= 0) continue;
    const held = view.heldUsd.get(symbol) ?? 0;
    const room = WEIGHT_CAP * view.equityUsd - held;
    const wanted = weight * view.equityUsd - held;
    const notional = Math.min(wanted, room, spendable);
    if (notional < SMALLEST_TRADE_USD) continue;
    spendable -= notional;
    orders.push({
      side: "buy",
      client_id: nextId("add"),
      symbol,
      notional_quote_units: String(Math.floor(notional * 1e6)),
      max_slippage_bps: SLIPPAGE_BPS,
    });
  }
  return orders;
}

function decide(seq: number, view: AccountView): Order[] {
  const elapsed = seq - warmupBars;
  if (elapsed < 0 || view.equityUsd <= 0) return [];

  // No history yet on the first tradable bar: seed a defensive basket
  // (the two majors, the liquid-staking token, one mid-cap) at 10% each
  // rather than sitting in cash while a rising window runs away. The
  // eight-hour re-rank takes over as soon as real bars accumulate.
  if (elapsed === 0 && view.heldUsd.size === 0) {
    const preferred = ["WETH", "SOL", "JITOSOL", "RAY"];
    const seed = new Map<string, number>();
    for (const symbol of preferred) {
      if (closes.has(symbol)) seed.set(symbol, 0.1);
    }
    if (seed.size === 0) {
      for (const symbol of [...closes.keys()].slice(0, HOLD_COUNT)) seed.set(symbol, 0.1);
    }
    return buyOrders(seed, view);
  }

  // Step two of a rotation: yesterday's trims have settled into cash, so
  // now the buys toward the queued targets can actually be funded.
  if (queuedTargets !== null && seq > queuedAtSeq) {
    const targets = queuedTargets;
    queuedTargets = null;
    return buyOrders(targets, view);
  }

  // Hard stop, checked hourly: a name 8% under cost leaves immediately,
  // and the next bar re-ranks into whatever replaced it.
  const stopped: Order[] = [];
  for (const [symbol, held] of view.heldUsd) {
    const cost = view.costUsd.get(symbol) ?? 0;
    if (cost > 0 && held < cost * (1 - STOP_LOSS)) {
      const order = sellOrder(symbol, 1, view);
      if (order) stopped.push(order);
    }
  }
  if (stopped.length > 0) {
    queuedTargets = targetWeights();
    queuedAtSeq = seq;
    return stopped;
  }

  const forcedLateRotation = elapsed >= 56 && filledCount < 12;
  if ((elapsed < FIRST_RERANK_HOUR || elapsed % REBALANCE_EVERY !== 0) && !forcedLateRotation) return [];

  const targets = targetWeights();
  let totalDrift = 0;
  for (const [symbol, weight] of targets) {
    const current = (view.heldUsd.get(symbol) ?? 0) / view.equityUsd;
    totalDrift += Math.abs(weight - current);
  }
  const firstInvestment = view.heldUsd.size === 0;
  if (totalDrift < CHURN_FLOOR && !firstInvestment && !forcedLateRotation) return [];

  const trims: Order[] = [];
  for (const [symbol, held] of view.heldUsd) {
    const targetUsd = (targets.get(symbol) ?? 0) * view.equityUsd;
    if (held - targetUsd >= SMALLEST_TRADE_USD) {
      const order = sellOrder(symbol, Math.min(1, (held - targetUsd) / held), view);
      if (order) trims.push(order);
    }
  }
  if (trims.length > 0) {
    queuedTargets = targets;
    queuedAtSeq = seq;
    return trims;
  }
  return buyOrders(targets, view);
}

function handleLine(line: string): void {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (message.type === "hello") {
    warmupBars = message.warmup_bars ?? 0;
    for (const entry of message.symbols) {
      priceScale.set(entry.symbol, entry.price_scale);
      qtyScale.set(entry.symbol, entry.qty_scale);
    }
    return;
  }
  if (message.type !== "batch") return;
  for (const bar of message.bars as Bar[]) remember(bar);
  for (const fill of message.fills ?? []) {
    if (fill.status === "filled") filledCount += 1;
  }
  const orders = decide(message.seq, viewAccount(message.account));
  process.stdout.write(JSON.stringify({ type: "reply", seq: message.seq, orders }) + "\n");
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let newline = buffer.indexOf("\n");
  while (newline >= 0) {
    handleLine(buffer.slice(0, newline));
    buffer = buffer.slice(newline + 1);
    newline = buffer.indexOf("\n");
  }
});
process.stdin.on("end", () => {
  if (buffer.trim()) handleLine(buffer);
});
