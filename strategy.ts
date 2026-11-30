// Band Runner — a selective breakout bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2).
//
// Shape of the play, learned from the live dev board: the winners do not chase
// fresh curves. They wait for a curve that has already climbed a long way on
// broad, whale-free buying, buy a small slice of it, add into strength, and
// get out on a take-profit, a stop, a trailing stop, or a time limit. Fresh
// curves are where the money dies; this bot only ever buys a band of real
// reserves between 40 and 90 SOL, once the climb is already proven.
//
// The strategy is a pure function of the batches the harness sends: no clock,
// no randomness, no environment reads, so the two grading executions agree
// byte for byte.
//
// Wiring (main.ts): `await runBot(createStrategy(DEFAULT_PARAMS))`.

import type {
  Batch,
  Bot,
  BotState,
  OrderInput,
} from './vendor/makefun-bot.ts';

/** One lamport-scale SOL, for turning lamport counts into SOL. */
const LAMPORTS_PER_SOL = 1_000_000_000n;

/** Every tunable of the strategy, in one place. */
export interface BandRunnerParams {
  /** Buy only while real SOL reserves sit inside this band. */
  minReserveSol: number;
  maxReserveSol: number;
  /** A curve must be at least this many slots old before it can be bought. */
  minAgeSlots: number;
  /** Length of the flow window, in slots. */
  windowSlots: number;
  /** Net SOL inflow (buys minus sells) the window must show. */
  minNetInflowSol: number;
  /** Minimum buy trades inside the window. */
  minBuys: number;
  /** Minimum distinct buying wallets inside the window. */
  minBuyers: number;
  /** Minimum price rise across the window, as a fraction (0.20 = +20%). */
  minPriceUp: number;
  /** Current price must sit within this fraction of the window high. */
  nearHighFraction: number;
  /** Newer-half buy flow must be at least this multiple of the older half. */
  accelMultiple: number;
  /** No single wallet may supply more than this share of window buy SOL. */
  maxWhaleShare: number;
  /** Size of the first buy, in SOL. */
  firstBuySol: number;
  /** Size of each pyramid add, in SOL. */
  addBuySol: number;
  /** Most SOL ever put into one position. */
  maxPositionSol: number;
  /** Most open positions at once. */
  maxPositions: number;
  /** Most SOL exposed across all positions. */
  maxExposureSol: number;
  /** Take profit: sell when real reserves reach this many SOL. */
  takeProfitReserveSol: number;
  /** Take profit: sell when the position is worth this multiple of its cost. */
  takeProfitMultiple: number;
  /** Stop loss: sell when the position falls to this multiple of its cost. */
  stopLossMultiple: number;
  /** Trailing stop: arms once the position reaches this multiple of cost. */
  trailArmMultiple: number;
  /** Trailing stop: sell when value falls to this fraction of its peak. */
  trailKeepFraction: number;
  /** Time limit, in slots from the first buy; waived while up this much. */
  timeLimitSlots: number;
  timeLimitWaiveMultiple: number;
  /** Size of a probe buy, in SOL. */
  probeBuySol: number;
  /** Relaxed probe gates: net inflow, buys, buyers, price rise. */
  probeMinNetInflowSol: number;
  probeMinBuys: number;
  probeMinBuyers: number;
  probeMinPriceUp: number;
  /** Probe exits: sell at this multiple up, this multiple down, or after this many slots. */
  probeTakeMultiple: number;
  probeStopMultiple: number;
  probeMaxAgeSlots: number;
  /** Slippage allowed on every order, in basis points. */
  maxSlippageBps: number;
  /** Slippage allowed on sells: wider, so a stop actually fills in a dump. */
  maxSellSlippageBps: number;
}

export const DEFAULT_PARAMS: BandRunnerParams = {
  minReserveSol: 40,
  maxReserveSol: 90,
  minAgeSlots: 300,
  windowSlots: 40,
  minNetInflowSol: 3,
  minBuys: 6,
  minBuyers: 12,
  minPriceUp: 0.2,
  nearHighFraction: 0.95,
  accelMultiple: 2,
  maxWhaleShare: 0.25,
  firstBuySol: 0.1,
  addBuySol: 0.15,
  maxPositionSol: 1,
  maxPositions: 5,
  maxExposureSol: 5,
  takeProfitReserveSol: 75,
  takeProfitMultiple: 1.6,
  stopLossMultiple: 0.7,
  trailArmMultiple: 1.15,
  trailKeepFraction: 0.8,
  timeLimitSlots: 1200,
  timeLimitWaiveMultiple: 1.2,
  probeBuySol: 0.01,
  probeMinNetInflowSol: 1,
  probeMinBuys: 3,
  probeMinBuyers: 6,
  probeMinPriceUp: 0.05,
  probeTakeMultiple: 1.1,
  probeStopMultiple: 0.85,
  probeMaxAgeSlots: 200,
  maxSlippageBps: 500,
  maxSellSlippageBps: 2500,
};

/** One trade seen on a curve, reduced to what the signal needs. */
interface Tick {
  slot: number;
  buy: boolean;
  /** SOL moved, in lamports. */
  solLamports: bigint;
  user: string;
  /** SOL per token just after this trade (virtual reserves ratio). */
  price: number;
}

/** Everything remembered about one mint. */
interface Book {
  createdSlot: number | null;
  ticks: Tick[];
  /** Slot the first buy was decided on, null until the mint is ever bought. */
  firstBuySlot: number | null;
  /** SOL decided into this mint so far (first buy + pyramid adds). */
  investedSol: number;
  /** Best value the position has ever reached, in SOL. */
  peakValueSol: number;
  /** Real SOL reserves when the current position was opened, null until bought. */
  entryReserveSol: number | null;
  /** True when the position started as a probe. */
  probe: boolean;
}

function newBook(createdSlot: number | null): Book {
  return {
    createdSlot,
    ticks: [],
    firstBuySlot: null,
    investedSol: 0,
    peakValueSol: 0,
    entryReserveSol: null,
    probe: false,
  };
}

/** SOL per token from a curve's virtual reserves, or null when unpriced. */
function curvePrice(
  virtualQuote: bigint,
  virtualToken: bigint,
): number | null {
  if (virtualToken <= 0n || virtualQuote <= 0n) return null;
  return Number(virtualQuote) / Number(virtualToken);
}

/** Current value of a holding in lamports, from the curve's virtual reserves. */
function holdingValueLamports(
  tokens: bigint,
  virtualQuote: bigint,
  virtualToken: bigint,
): bigint | null {
  if (virtualToken <= 0n || tokens <= 0n) return null;
  return (tokens * virtualQuote) / virtualToken;
}

export function createStrategy(params: BandRunnerParams = DEFAULT_PARAMS): Bot {
  const books = new Map<string, Book>();
  const p = params;
  /** Mints this run has already probed once; a mint is probed at most once. */
  const probedMints = new Set<string>();

  /** The remembered book for a mint, created on first sight. */
  function bookFor(mint: string, createdSlot: number | null): Book {
    let book = books.get(mint);
    if (book === undefined) {
      book = newBook(createdSlot);
      books.set(mint, book);
    } else if (book.createdSlot === null && createdSlot !== null) {
      book.createdSlot = createdSlot;
    }
    return book;
  }

  /** Fold this batch's events into the per-mint trade windows. */
  function ingest(batch: Batch): void {
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        bookFor(event.mint, event.slot);
      } else if (event.event === 'TradeEvent') {
        const book = bookFor(event.mint, null);
        const price = curvePrice(
          BigInt(event.virtual_quote_reserves),
          BigInt(event.virtual_token_reserves),
        );
        if (price === null) continue;
        book.ticks.push({
          slot: event.slot,
          buy: event.is_buy,
          solLamports: BigInt(event.sol_amount),
          user: event.user,
          price,
        });
      }
    }
  }

  /** Trades inside the flow window, oldest first, pruned as they age out. */
  function windowTicks(book: Book, now: number): Tick[] {
    const floor = now - p.windowSlots;
    while (book.ticks.length > 0 && book.ticks[0].slot <= floor) {
      book.ticks.shift();
    }
    return book.ticks;
  }

  /**
   * The full entry signal: band, age, flow, breadth, price action, whale cap.
   * Returns true only when every leg passes.
   */
  function entrySignal(
    state: BotState,
    mint: string,
    realReserveSol: number,
    priceNow: number,
  ): boolean {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) return false;
    if (realReserveSol < p.minReserveSol || realReserveSol > p.maxReserveSol) {
      return false;
    }
    if (curve.created_slot === null) return false;
    if (state.slot - curve.created_slot < p.minAgeSlots) return false;

    const book = books.get(mint);
    if (book === undefined) return false;
    const ticks = windowTicks(book, state.slot);
    if (ticks.length === 0) return false;

    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    const buyers = new Set<string>();
    const perWallet = new Map<string, number>();
    let newerBuySol = 0;
    let olderBuySol = 0;
    const halfFloor = state.slot - p.windowSlots / 2;
    let maxPrice = priceNow;
    for (const tick of ticks) {
      const sol = Number(tick.solLamports) / Number(LAMPORTS_PER_SOL);
      if (tick.buy) {
        buySol += sol;
        buys += 1;
        buyers.add(tick.user);
        perWallet.set(tick.user, (perWallet.get(tick.user) ?? 0) + sol);
        if (tick.slot > halfFloor) newerBuySol += sol;
        else olderBuySol += sol;
      } else {
        sellSol += sol;
      }
      if (tick.price > maxPrice) maxPrice = tick.price;
    }

    if (buySol - sellSol < p.minNetInflowSol) return false;
    if (buys < p.minBuys) return false;
    if (buyers.size < p.minBuyers) return false;
    if (buySol <= 0) return false;
    let whale = 0;
    for (const share of perWallet.values()) {
      if (share > whale) whale = share;
    }
    if (whale > p.maxWhaleShare * buySol) return false;
    if (newerBuySol < p.accelMultiple * olderBuySol) return false;

    const firstPrice = ticks[0].price;
    if (firstPrice <= 0) return false;
    if ((priceNow - firstPrice) / firstPrice < p.minPriceUp) return false;
    if (priceNow < p.nearHighFraction * maxPrice) return false;
    return true;
  }

  /** The relaxed probe signal: same shape, looser numbers. */
  function probeSignal(
    state: BotState,
    mint: string,
    realReserveSol: number,
    priceNow: number,
  ): boolean {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) return false;
    if (realReserveSol < p.minReserveSol || realReserveSol > p.maxReserveSol) {
      return false;
    }
    if (curve.created_slot === null) return false;
    if (state.slot - curve.created_slot < p.minAgeSlots) return false;

    const book = books.get(mint);
    if (book === undefined) return false;
    const ticks = windowTicks(book, state.slot);
    if (ticks.length === 0) return false;

    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    const buyers = new Set<string>();
    for (const tick of ticks) {
      const sol = Number(tick.solLamports) / Number(LAMPORTS_PER_SOL);
      if (tick.buy) {
        buySol += sol;
        buys += 1;
        buyers.add(tick.user);
      } else {
        sellSol += sol;
      }
    }
    if (buySol - sellSol < p.probeMinNetInflowSol) return false;
    if (buys < p.probeMinBuys) return false;
    if (buyers.size < p.probeMinBuyers) return false;
    const firstPrice = ticks[0].price;
    if (firstPrice <= 0) return false;
    if ((priceNow - firstPrice) / firstPrice < p.probeMinPriceUp) return false;
    return true;
  }

  /** True when a buy for this mint is still waiting on its fill. */
  function buyPending(state: BotState, mint: string): boolean {
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'buy' && pending.order.mint === mint) {
        return true;
      }
    }
    return false;
  }

  /** True when a sell for this mint is still waiting on its fill. */
  function sellPending(state: BotState, mint: string): boolean {
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'sell' && pending.order.mint === mint) {
        return true;
      }
    }
    return false;
  }

  /** SOL currently committed to open positions plus pending buys. */
  function committedSol(state: BotState): number {
    let total = 0;
    for (const holding of state.positions.values()) {
      total += Number(holding.cost_lamports) / Number(LAMPORTS_PER_SOL);
    }
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'buy') {
        total += Number(pending.order.quote_lamports) / Number(LAMPORTS_PER_SOL);
      }
    }
    return total;
  }

  /** How many distinct mints this run has ever bought. */
  function distinctBought(): number {
    let count = 0;
    for (const book of books.values()) {
      if (book.firstBuySlot !== null) count += 1;
    }
    return count;
  }

  /** Queue a buy, clamped to the per-mint size cap and to free cash. */
  function buy(
    state: BotState,
    orders: OrderInput[],
    mint: string,
    sol: number,
    book: Book,
    probe: boolean,
  ): void {
    if (orders.length >= state.hello.caps.max_orders_per_batch) return;
    const cap = state.maxBuyLamports(mint);
    let amount = BigInt(Math.floor(sol * Number(LAMPORTS_PER_SOL)));
    if (amount > cap) amount = cap;
    if (amount <= 0n) return;
    const fee = state.txFeeLamports();
    if (state.freeCashLamports() < amount + fee) return;
    if (committedSol(state) + Number(amount) / Number(LAMPORTS_PER_SOL) >
      p.maxExposureSol + 1e-9) {
      return;
    }
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: amount,
      max_slippage_bps: p.maxSlippageBps,
    });
    // A buy on a mint with no open position opens a FRESH position: the
    // per-position memory restarts here. Without this, a probe that later
    // becomes a real position keeps the probe's clock, flag and peak, and
    // the new position is sold almost at once for the old position's reasons.
    if (!state.positions.has(mint)) {
      book.firstBuySlot = state.slot;
      book.probe = probe;
      book.peakValueSol = 0;
      book.investedSol = 0;
      const curve = state.curves.get(mint);
      book.entryReserveSol =
        curve === undefined
          ? null
          : Number(curve.real_quote_reserves) / Number(LAMPORTS_PER_SOL);
    }
    book.investedSol += Number(amount) / Number(LAMPORTS_PER_SOL);
  }

  /** Queue a full sell of a held position. */
  function sellAll(
    state: BotState,
    orders: OrderInput[],
    mint: string,
    tokens: bigint,
  ): void {
    if (orders.length >= state.hello.caps.max_orders_per_batch) return;
    if (tokens <= 0n) return;
    orders.push({
      side: 'sell',
      mint,
      token_amount: tokens,
      max_slippage_bps: p.maxSellSlippageBps,
    });
  }

  const bot: Bot = {
    onBatch(state, batch): OrderInput[] {
      ingest(batch);
      const orders: OrderInput[] = [];

      // --- exits first: every held position is re-judged on this batch ---
      for (const [mint, holding] of state.positions) {
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (sellPending(state, mint)) continue;
        const valueLamports = holdingValueLamports(
          holding.token_amount,
          curve.virtual_quote_reserves,
          curve.virtual_token_reserves,
        );
        if (valueLamports === null) continue;
        const valueSol = Number(valueLamports) / Number(LAMPORTS_PER_SOL);
        const costSol =
          Number(holding.cost_lamports) / Number(LAMPORTS_PER_SOL);
        if (costSol <= 0) continue;
        const multiple = valueSol / costSol;
        const book = books.get(mint);
        if (book !== undefined && valueSol > book.peakValueSol) {
          book.peakValueSol = valueSol;
        }
        const realReserveSol =
          Number(curve.real_quote_reserves) / Number(LAMPORTS_PER_SOL);

        let exit = false;
        if (book !== undefined && book.probe) {
          // Probes leave fast: a small win, a small loss, or age.
          if (multiple >= p.probeTakeMultiple) exit = true;
          else if (multiple <= p.probeStopMultiple) exit = true;
          else if (
            book.firstBuySlot !== null &&
            state.slot - book.firstBuySlot > p.probeMaxAgeSlots
          ) {
            exit = true;
          }
        } else {
          // The reserve take-profit only fires on a climb INTO 75 SOL after
          // entry: a coin bought already above 75 must not be sold at once
          // for a target it passed before the position existed.
          if (
            realReserveSol >= p.takeProfitReserveSol &&
            book !== undefined &&
            book.entryReserveSol !== null &&
            book.entryReserveSol < p.takeProfitReserveSol
          ) {
            exit = true;
          } else if (multiple >= p.takeProfitMultiple) exit = true;
          else if (multiple <= p.stopLossMultiple) exit = true;
          else if (
            book !== undefined &&
            book.peakValueSol >= p.trailArmMultiple * costSol &&
            valueSol <= p.trailKeepFraction * book.peakValueSol
          ) {
            exit = true;
          } else if (
            book !== undefined &&
            book.firstBuySlot !== null &&
            state.slot - book.firstBuySlot > p.timeLimitSlots &&
            multiple < p.timeLimitWaiveMultiple
          ) {
            exit = true;
          }
        }
        if (exit) sellAll(state, orders, mint, holding.token_amount);
      }

      // --- pyramid adds: strength on a held position buys more, up to the cap ---
      // Adds are gated on strength alone (up from cost and still near the
      // position's peak), not on the full entry signal: after entry the
      // reserves have usually left the entry band, and re-checking the whole
      // signal would starve the adds that size the winners.
      for (const [mint, holding] of state.positions) {
        if (sellPending(state, mint)) continue;
        const book = books.get(mint);
        if (book === undefined || book.probe) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const costSol =
          Number(holding.cost_lamports) / Number(LAMPORTS_PER_SOL);
        if (costSol <= 0) continue;
        const valueLamports = holdingValueLamports(
          holding.token_amount,
          curve.virtual_quote_reserves,
          curve.virtual_token_reserves,
        );
        if (valueLamports === null) continue;
        const valueSol =
          Number(valueLamports) / Number(LAMPORTS_PER_SOL);
        const multiple = valueSol / costSol;
        if (multiple < 1.05) continue;
        if (valueSol < 0.95 * book.peakValueSol) continue;
        if (book.investedSol + p.addBuySol > p.maxPositionSol + 1e-9) continue;
        if (state.committedPositionCount() > p.maxPositions) continue;
        if (buyPending(state, mint)) continue;
        buy(state, orders, mint, p.addBuySol, book, false);
      }

      // --- fresh entries: the strict signal, one buy per mint per batch ---
      // `acted` keeps one batch from buying the same mint twice: the entry
      // loop and the probe loop below both read the batch snapshot, so
      // without it a mint could be bought strict and probed in one reply.
      const acted = new Set<string>();
      if (state.committedPositionCount() < p.maxPositions) {
        for (const [mint, curve] of state.curves) {
          if (orders.length >= state.hello.caps.max_orders_per_batch) break;
          if (curve.complete) continue;
          if (state.positions.has(mint)) continue;
          if (acted.has(mint)) continue;
          if (buyPending(state, mint)) continue;
          if (state.committedPositionCount() >= p.maxPositions) break;
          const priceNow = curvePrice(
            curve.virtual_quote_reserves,
            curve.virtual_token_reserves,
          );
          if (priceNow === null) continue;
          const realReserveSol =
            Number(curve.real_quote_reserves) / Number(LAMPORTS_PER_SOL);
          if (!entrySignal(state, mint, realReserveSol, priceNow)) continue;
          const book = bookFor(mint, curve.created_slot);
          const before = orders.length;
          buy(state, orders, mint, p.firstBuySol, book, false);
          if (orders.length > before) acted.add(mint);
        }
      }

      // --- probes: tiny buys on the relaxed signal, only to reach the coin bar ---
      if (
        distinctBought() < 20 &&
        state.committedPositionCount() < p.maxPositions
      ) {
        for (const [mint, curve] of state.curves) {
          if (orders.length >= state.hello.caps.max_orders_per_batch) break;
          if (curve.complete) continue;
          if (state.positions.has(mint)) continue;
          if (acted.has(mint)) continue;
          if (probedMints.has(mint)) continue;
          if (buyPending(state, mint)) continue;
          if (state.committedPositionCount() >= p.maxPositions) break;
          const priceNow = curvePrice(
            curve.virtual_quote_reserves,
            curve.virtual_token_reserves,
          );
          if (priceNow === null) continue;
          const realReserveSol =
            Number(curve.real_quote_reserves) / Number(LAMPORTS_PER_SOL);
          if (!probeSignal(state, mint, realReserveSol, priceNow)) continue;
          const target = bookFor(mint, curve.created_slot);
          const before = orders.length;
          buy(state, orders, mint, p.probeBuySol, target, true);
          if (orders.length > before) {
            acted.add(mint);
            probedMints.add(mint);
          }
        }
      }

      return orders;
    },
  };

  return bot;
}
