// Pump Sprint 541 — late-stage momentum core, minimum-size filler for breadth.
//
// Paper only, deterministic: no wall clock, no randomness, no network. Every
// decision is a pure function of the batches the harness delivers.
//
// What the dev window taught (and what generalises): buying fresh-curve
// momentum broadly loses — most curves die, and ~1.25% curve fees a side
// plus tx fees tax every round trip. The one segment that stayed positive
// across both halves of the dev window, neighbouring thresholds, and flow
// windows was late-stage strength: a curve already holding >= 40 SOL of
// real reserve (more than halfway to migration), price near its peak, and
// recent buy flow at least 3.5x sell flow, with the creator not having
// sold. Those coins are rare (a handful in six hours), so they get real
// size (the 1%-of-reserve order cap, up to 0.5 SOL, pyramiding to 0.75 SOL
// only while already in profit) and medium exits: dumps gap through stops,
// so strength is banked early rather than held for a full migration run.
// The guardrail still asks for round trips on >= 20 coins, so a separate
// filler sleeve buys young curves at the 0.015 SOL minimum scale with fast
// exits, capped in count and in open slots so it can never crowd out a
// late-stage entry; its expected cost is a few hundredths of a SOL.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- late-stage core ------------------------------------------------------
const CORE_MIN_REAL_SOL = 40;
const CORE_MAX_REAL_SOL = 82;
const CORE_FLOW_WINDOW = 600; // slots
const CORE_MIN_FLOW_BUY_SOL = 2.5;
const CORE_MIN_FLOW_RATIO = 3.5;
const CORE_MAX_DD_FROM_PEAK = 0.1;
const CORE_MAX_AGE_SLOTS = 25_000; // when the create slot is known
const CORE_MAX_CREATOR_SOLD_SOL = 0.1;
const CORE_STAKE_SOL = 0.5;
const CORE_MAX_COST_SOL = 0.75;
const ADD_COOLDOWN_SLOTS = 300;

// ---- filler sleeve ---------------------------------------------------------
const FILLER_MIN_REAL_SOL = 1.0;
const FILLER_MAX_REAL_SOL = 3.0;
const FILLER_MAX_AGE_SLOTS = 1_500;
const FILLER_MIN_BUYERS = 4;
const FILLER_STAKE_SOL = 0.015; // above the 0.01 SOL round-trip bar
const FILLER_MAX_ENTRIES = 30;
const FILLER_MAX_COMMITTED = 3; // enter only while total committed < 3

const BUY_SLIPPAGE_BPS = 900;
const SELL_SLIPPAGE_BPS = 1_500;

interface Flow {
  slot: number;
  buySol: number;
  sellSol: number;
}

type Tier = 'core' | 'filler';

interface Coin {
  firstSlot: number;
  peakPrice: number;
  buyers: Set<string>;
  creator: string | null;
  creatorSoldSol: number;
  flow: Flow[];
  lastTradeSlot: number;
  tier: Tier | null; // set once we enter
  entrySlot: number;
  peakValueRatio: number;
  lastAddSlot: number;
}

const coins = new Map<string, Coin>();
let fillerEntries = 0;

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

/** Estimated SOL received for selling `tokens` into the curve, fees included. */
function sellValueSol(state: BotState, mint: string, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (!c || tokens === 0n) return 0;
  const vq = Number(c.virtual_quote_reserves);
  const vt = Number(c.virtual_token_reserves);
  const t = Number(tokens);
  if (vq <= 0 || vt <= 0) return 0;
  const gross = vq - (vq * vt) / (vt + t);
  const feeBps =
    state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback;
  const net = gross * (1 - feeBps / 10_000);
  return Math.max(0, net - Number(state.txFeeLamports())) / SOL;
}

function recentFlow(coin: Coin, slot: number, window: number): { buy: number; sell: number } {
  let buy = 0;
  let sell = 0;
  for (let i = coin.flow.length - 1; i >= 0; i--) {
    const f = coin.flow[i];
    if (slot - f.slot > window) break;
    buy += f.buySol;
    sell += f.sellSol;
  }
  return { buy, sell };
}

function observe(state: BotState, events: readonly unknown[], slot: number): void {
  for (const raw of events) {
    const e = raw as {
      event: string;
      mint: string;
      is_buy?: boolean;
      user?: string;
      creator?: string;
      quote_amount?: string;
      sol_amount?: string;
    };
    const curve = state.curves.get(e.mint);
    if (!curve) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    let coin = coins.get(e.mint);
    if (!coin) {
      coin = {
        firstSlot: slot,
        peakPrice: price,
        buyers: new Set<string>(),
        creator: null,
        creatorSoldSol: 0,
        flow: [],
        lastTradeSlot: slot,
        tier: null,
        entrySlot: -1,
        peakValueRatio: 0,
        lastAddSlot: -100_000,
      };
      coins.set(e.mint, coin);
    }
    if (price > coin.peakPrice) coin.peakPrice = price;
    if (e.event === 'CreateEvent') {
      coin.creator = e.creator ?? e.user ?? null;
    } else if (e.event === 'TradeEvent') {
      coin.lastTradeSlot = slot;
      const amt = Number(BigInt(e.quote_amount ?? e.sol_amount ?? '0')) / SOL;
      if (e.is_buy) {
        if (e.user) coin.buyers.add(e.user);
        coin.flow.push({ slot, buySol: amt, sellSol: 0 });
      } else {
        if (coin.creator !== null && e.user === coin.creator) coin.creatorSoldSol += amt;
        coin.flow.push({ slot, buySol: 0, sellSol: amt });
      }
      while (coin.flow.length > 0 && slot - coin.flow[0].slot > CORE_FLOW_WINDOW * 2) {
        coin.flow.shift();
      }
    }
  }
}

/** Core strength test; returns the stake scale for the tier that matched. */
function coreStakeSol(state: BotState, mint: string, coin: Coin, slot: number): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.complete) return 0;
  const realSol = Number(curve.real_quote_reserves) / SOL;
  if (realSol < CORE_MIN_REAL_SOL || realSol > CORE_MAX_REAL_SOL) return 0;
  if (coin.creatorSoldSol > CORE_MAX_CREATOR_SOLD_SOL) return 0;
  if (curve.created_slot !== null && slot - curve.created_slot > CORE_MAX_AGE_SLOTS) return 0;
  const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  if (price <= 0 || coin.peakPrice <= 0) return 0;
  if (price < coin.peakPrice * (1 - CORE_MAX_DD_FROM_PEAK)) return 0;
  const { buy, sell } = recentFlow(coin, slot, CORE_FLOW_WINDOW);
  if (buy < CORE_MIN_FLOW_BUY_SOL) return 0;
  const ratio = buy / (sell + 0.05);
  if (ratio >= CORE_MIN_FLOW_RATIO) return CORE_STAKE_SOL;
  return 0;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    observe(state, batch.events, slot);
    // Entries are only judged on a coin's own trades: evaluating a quiet
    // coin on other coins' batches lets old sell flow age out of the flow
    // window and inflates the buy/sell ratio after momentum has faded.
    const tradedThisBatch = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'TradeEvent') tradedThisBatch.add(e.mint);
    }
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    let committed = state.committedPositionCount();

    const buy = (mint: string, amountSol: number): boolean => {
      if (orders.length >= caps.max_orders_per_batch) return false;
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      const sized = Math.min(amountSol, capSol);
      if (sized < 0.011) return false;
      const amount = BigInt(Math.floor(sized * SOL));
      if (free < amount + tx) return false;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      pendingMints.add(mint);
      free -= amount + tx;
      return true;
    };

    // ---- exits ------------------------------------------------------------
    for (const [mint, holding] of state.positions) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (pendingMints.has(mint)) continue;
      const coin = coins.get(mint);
      const curve = state.curves.get(mint);
      if (!coin || !curve || curve.complete) continue;
      const costSol = Number(holding.cost_lamports) / SOL;
      if (costSol <= 0) continue;
      const ratio = sellValueSol(state, mint, holding.token_amount) / costSol;
      if (ratio > coin.peakValueRatio) coin.peakValueRatio = ratio;
      const held = coin.entrySlot >= 0 ? slot - coin.entrySlot : 0;
      const gain = ratio - 1;
      let exit = false;
      if (coin.tier === 'core') {
        // Medium exits, judged on net sell value (fees/impact included):
        // dumps gap through stops, so bank strength early and leave on
        // flow reversal instead of waiting for a slow migration run.
        const flow300 = recentFlow(coin, slot, 300);
        if (gain >= 0.36) exit = true;
        else if (gain <= -0.24) exit = true;
        else if (coin.peakValueRatio - 1 >= 0.11 && ratio <= coin.peakValueRatio * 0.85)
          exit = true;
        else if (held >= 120 && flow300.sell > 1.0 && flow300.buy / (flow300.sell + 0.05) < 0.5)
          exit = true;
        else if (held >= 1_800) exit = true;
        else if (held >= 900 && slot - coin.lastTradeSlot > 900) exit = true;
      } else {
        // Filler: recycle the slot quickly either way.
        if (gain >= 0.25) exit = true;
        else if (gain <= -0.15) exit = true;
        else if (coin.peakValueRatio - 1 >= 0.1 && ratio <= coin.peakValueRatio * 0.9)
          exit = true;
        else if (held >= 600) exit = true;
      }
      if (exit) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        pendingMints.add(mint);
        free -= tx;
      }
    }

    // ---- pyramid core winners while strength persists ---------------------
    for (const [mint, holding] of state.positions) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (pendingMints.has(mint)) continue;
      const coin = coins.get(mint);
      if (!coin || coin.tier !== 'core' || !tradedThisBatch.has(mint)) continue;
      if (slot - coin.lastAddSlot < ADD_COOLDOWN_SLOTS) continue;
      const costSol = Number(holding.cost_lamports) / SOL;
      if (costSol >= CORE_MAX_COST_SOL) continue;
      // Only pyramid a position already in profit on net marks.
      if (costSol <= 0 || sellValueSol(state, mint, holding.token_amount) / costSol - 1 < 0.12)
        continue;
      if (coreStakeSol(state, mint, coin, slot) <= 0) continue;
      const room = CORE_MAX_COST_SOL - costSol;
      if (buy(mint, Math.min(room, 0.3))) coin.lastAddSlot = slot;
    }

    // ---- fresh core entries -------------------------------------------------
    if (committed < caps.max_open_positions) {
      const candidates: { mint: string; stake: number; realSol: number }[] = [];
      for (const [mint, coin] of coins) {
        if (coin.tier !== null || pendingMints.has(mint) || !tradedThisBatch.has(mint)) continue;
        const stake = coreStakeSol(state, mint, coin, slot);
        if (stake <= 0) continue;
        const curve = state.curves.get(mint);
        const realSol = curve ? Number(curve.real_quote_reserves) / SOL : 0;
        candidates.push({ mint, stake, realSol });
      }
      candidates.sort((a, b) => b.stake - a.stake || b.realSol - a.realSol || (a.mint < b.mint ? -1 : 1));
      for (const cand of candidates) {
        if (committed >= caps.max_open_positions) break;
        const coin = coins.get(cand.mint);
        if (!coin) continue;
        if (buy(cand.mint, cand.stake)) {
          coin.tier = 'core';
          coin.entrySlot = slot;
          coin.peakValueRatio = 0;
          coin.lastAddSlot = slot;
          committed += 1;
        }
      }
    }

    // ---- filler entries: breadth for the guardrail, never crowding core ---
    if (
      fillerEntries < FILLER_MAX_ENTRIES &&
      committed < FILLER_MAX_COMMITTED &&
      orders.length < caps.max_orders_per_batch
    ) {
      const candidates: { mint: string; buyers: number }[] = [];
      for (const [mint, coin] of coins) {
        if (coin.tier !== null || pendingMints.has(mint) || !tradedThisBatch.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < FILLER_MIN_REAL_SOL || realSol > FILLER_MAX_REAL_SOL) continue;
        const age =
          curve.created_slot !== null ? slot - curve.created_slot : slot - coin.firstSlot;
        if (age > FILLER_MAX_AGE_SLOTS) continue;
        if (coin.buyers.size < FILLER_MIN_BUYERS) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price <= 0 || coin.peakPrice <= 0 || price < coin.peakPrice * 0.9) continue;
        candidates.push({ mint, buyers: coin.buyers.size });
      }
      candidates.sort((a, b) => b.buyers - a.buyers || (a.mint < b.mint ? -1 : 1));
      for (const cand of candidates) {
        if (fillerEntries >= FILLER_MAX_ENTRIES || committed >= FILLER_MAX_COMMITTED) break;
        const coin = coins.get(cand.mint);
        if (!coin) continue;
        if (buy(cand.mint, FILLER_STAKE_SOL)) {
          coin.tier = 'filler';
          coin.entrySlot = slot;
          coin.peakValueRatio = 0;
          fillerEntries += 1;
          committed += 1;
        }
      }
    }

    if (coins.size > 4000) {
      for (const [mint, coin] of coins) {
        if (coin.tier === null && slot - coin.lastTradeSlot > CORE_MAX_AGE_SLOTS) {
          coins.delete(mint);
        }
      }
    }
    return orders;
  },
});
