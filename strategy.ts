// Concentrated breakout / shallow-dip paper trader for make.fun's
// pumpfun-replay template (agent-fun/replay/v2, 10 SOL paper capital,
// ranked by net PnL, prize only above 0 SOL).
//
// Why this shape: on pump.fun curves the average coin decays, and
// round-trip curve fees (~1.25% each way) plus per-order tx fees make
// churn a guaranteed bleed -- a many-small-trades bot pays its edge
// away in fees.  So this bot trades rarely and sizes up instead:
// a handful of high-conviction positions, each big enough that tx
// fees are noise, with exits that let the right tail pay for the
// stop-outs.  With a prize only for finishing above zero, variance
// from a few large, well-filtered trades beats a slow fee grind.
//
// Two entry sleeves, both demanding a deep real SOL reserve (exit
// liquidity is real, not virtual), broad recent buying (several
// distinct wallets, net inflow, contained sell pressure) and no
// recent creator dump:
//   * Breakout: price near its recent high after a strong ~1 minute
//     advance -- continuation on a curve already holding serious SOL.
//   * Shallow dip: 15-32% below the recent high while the ~1 minute
//     trend is already turning back up on heavy inflow.  Deeper
//     drawdowns are collapses and are refused.
// Everything else -- young illiquid curves, vertical candles on thin
// reserves, one-wallet pumps, creator-dumped coins -- is skipped.
//
// Exits are mechanical: a tight stop-loss on liquidation value, a
// trailing stop once a trade is well in profit, a hard take-profit,
// a creator-sell / heavy-outflow fade exit, and a time stop.  One
// entry per coin, ever: no revenge re-entries.  A mild portfolio
// brake pauses new entries after a real drawdown.  If main entries
// run behind the pace needed for the 20-coin round-trip guardrail,
// a relaxed sleeve (still deep-reserve only) and finally tiny probes
// on the deepest curves fill the gap; all positions are flattened
// near the window's end so round trips actually close.
//
// Deterministic: no clock, no randomness, no I/O beyond SDK state.
// Entry signals are evaluated only on coins that traded in the
// current batch, keeping per-batch work small and decisions fresh.

import { LAMPORTS_PER_SOL, type Bot, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
// Liquidation-value haircut approximating sell-side curve fees.
const SELL_FEE_HAIRCUT = 0.9875;
// A buy counts toward the round-trip guardrail at >= 0.01 SOL.
const MIN_COUNTING_BUY = 10_000_000n;
const WINDOW_SECONDS = 6 * 3600;

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}
interface Coin {
  creator: string | null;
  devSellSlot: number;
  tape: Tick[];
  lastSlot: number;
}
interface Position {
  entrySlot: number;
  entryPrice: number;
  targetSol: number;
  spentSol: number;
  lastBuySlot: number;
  peakValueSol: number;
  probe: boolean;
}
interface Flow {
  net: number;
  buySol: number;
  sellSol: number;
  buyers: number;
  lastBuy: boolean;
}

const CFG = {
  // shared entry filters
  flowSlots: 45, // ~18s of tape for inflow confirmation
  momSlots: 150, // ~1min trend
  highSlots: 2200, // ~15min reference high
  minBuyers: 4,
  maxSellRatio: 0.6,
  devSellBlockSlots: 300,
  buySlippageBps: 600,
  // breakout sleeve
  boRealMin: 25,
  boRealMax: 72, // above this, graduation risk dominates
  boAgeMin: 40,
  boDdMax: 0.15,
  boMomMin: 0.25,
  boMomMax: 1.6,
  boNetMin: 4,
  boSizeSol: 0.35,
  // shallow-dip sleeve
  dipRealMin: 15,
  dipAgeMin: 150,
  dipDdMin: 0.15,
  dipDdMax: 0.32,
  dipNetMin: 4,
  dipSizeSol: 0.22,
  // relaxed pacing sleeve (guardrail insurance, deep curves only)
  paceRealMin: 20,
  paceNetMin: 2,
  paceDdMax: 0.35,
  paceSizeSol: 0.05,
  probeSizeSol: 0.012,
  probeRealMin: 10,
  targetRoundTrips: 23,
  // position management
  maxMainPositions: 4,
  addBand: 0.06, // top up toward target only near entry price
  addGapSlots: 20,
  stopLoss: 0.09,
  trailArm: 0.22,
  trailDrop: 0.1,
  takeProfit: 0.55,
  fadeNetSol: -6,
  maxHoldSlots: 1600,
  equityFloorSol: 9.3,
  peakGivebackHalt: 0.07,
};

function priceOf(vq: bigint, vt: bigint): number {
  return vt === 0n ? 0 : Number(vq) / Number(vt);
}

export function createStrategy(): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Position>();
  const everEntered = new Set<Pubkey>();
  const boughtCounting = new Set<Pubkey>();
  const roundTrips = new Set<Pubkey>();
  let firstTs: number | null = null;
  let lastTs = 0;
  let peakEquitySol = 10;

  return {
    onBatch(state, batch) {
      const slot = batch.slot;
      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;
      const tradedNow = new Set<Pubkey>();

      for (const e of batch.events) {
        const ts = Number(e.timestamp);
        if (ts > 0) {
          if (firstTs === null) firstTs = ts;
          if (ts > lastTs) lastTs = ts;
        }
        let coin = coins.get(e.mint);
        if (!coin) {
          coin = { creator: null, devSellSlot: -1e9, tape: [], lastSlot: slot };
          coins.set(e.mint, coin);
        }
        if (e.event === 'CreateEvent') coin.creator = e.creator;
        if (e.event === 'TradeEvent') {
          tradedNow.add(e.mint);
          coin.tape.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(BigInt(e.quote_amount)) / SOL,
            user: e.user,
            price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          });
          coin.lastSlot = e.slot;
          if (coin.creator !== null && e.user === coin.creator && !e.is_buy) {
            coin.devSellSlot = e.slot;
          }
          const cutoff = e.slot - CFG.highSlots - 100;
          if (coin.tape.length > 64 && coin.tape[0].slot < cutoff) {
            let drop = 0;
            while (drop < coin.tape.length && coin.tape[drop].slot < cutoff) drop++;
            coin.tape.splice(0, drop);
          }
        }
      }
      for (const f of batch.fills) {
        if (f.status !== 'filled') continue;
        if (f.side === 'buy' && BigInt(f.quote_lamports) >= MIN_COUNTING_BUY) {
          boughtCounting.add(f.mint);
        }
        if (f.side === 'sell' && boughtCounting.has(f.mint)) roundTrips.add(f.mint);
      }

      const pendingMints = new Set<Pubkey>();
      for (const p of state.pending.values()) pendingMints.add(p.order.mint);

      const valueSol = (mint: Pubkey): number => {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (!pos || !curve) return 0;
        const tok = Number(pos.token_amount);
        const vt = Number(curve.virtual_token_reserves);
        const vq = Number(curve.virtual_quote_reserves);
        if (tok <= 0 || vt <= 0) return 0;
        return ((vq * tok) / (vt + tok)) * SELL_FEE_HAIRCUT / SOL;
      };

      let equitySol = Number(state.cash) / SOL;
      for (const mint of state.positions.keys()) equitySol += valueSol(mint);
      if (equitySol > peakEquitySol) peakEquitySol = equitySol;
      const halted =
        equitySol <= CFG.equityFloorSol ||
        equitySol <= peakEquitySol * (1 - CFG.peakGivebackHalt);

      const elapsed = firstTs === null ? 0 : Math.max(0, lastTs - firstTs);
      const frac = Math.min(1, elapsed / WINDOW_SECONDS);
      const flattening = frac >= 0.965;

      const flowOf = (coin: Coin, fromSlot: number): Flow => {
        let net = 0;
        let buySol = 0;
        let sellSol = 0;
        let lastBuy = false;
        const buyers = new Set<string>();
        for (const t of coin.tape) {
          if (t.slot < fromSlot) continue;
          lastBuy = t.buy;
          if (t.buy) {
            buySol += t.sol;
            net += t.sol;
            buyers.add(t.user);
          } else {
            sellSol += t.sol;
            net -= t.sol;
          }
        }
        return { net, buySol, sellSol, buyers: buyers.size, lastBuy };
      };

      let free = state.freeCashLamports();
      const tx = state.txFeeLamports();
      const pushBuy = (mint: Pubkey, solAmount: number, slippageBps = CFG.buySlippageBps): number => {
        if (orders.length >= maxOrders) return 0;
        const cap = state.maxBuyLamports(mint);
        let lamports = BigInt(Math.floor(solAmount * SOL));
        if (lamports > cap) lamports = cap;
        if (lamports < MIN_COUNTING_BUY) return 0;
        if (free < lamports + tx) return 0;
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: slippageBps });
        free -= lamports + tx;
        return Number(lamports) / SOL;
      };
      const pushSellAll = (mint: Pubkey): boolean => {
        const pos = state.positions.get(mint);
        if (!pos || orders.length >= maxOrders || pendingMints.has(mint)) return false;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        return true;
      };

      // --- exits first ---------------------------------------------------
      for (const [mint, meta] of [...held]) {
        const pos = state.positions.get(mint);
        if (!pos) {
          if (!pendingMints.has(mint) && slot - meta.entrySlot > 30) held.delete(mint);
          continue;
        }
        if (meta.probe) {
          if (pushSellAll(mint)) held.delete(mint);
          continue;
        }
        const costSol = Number(pos.cost_lamports) / SOL;
        const value = valueSol(mint);
        if (value > meta.peakValueSol) meta.peakValueSol = value;
        const coin = coins.get(mint);
        const fade = coin ? flowOf(coin, slot - CFG.flowSlots) : null;
        const exit =
          flattening ||
          (costSol > 0 && value <= costSol * (1 - CFG.stopLoss)) ||
          (costSol > 0 && value >= costSol * (1 + CFG.takeProfit)) ||
          (costSol > 0 &&
            meta.peakValueSol >= costSol * (1 + CFG.trailArm) &&
            value <= meta.peakValueSol * (1 - CFG.trailDrop)) ||
          (coin !== undefined && coin.devSellSlot >= meta.entrySlot) ||
          (fade !== null && fade.net <= CFG.fadeNetSol && value < costSol) ||
          slot - meta.entrySlot >= CFG.maxHoldSlots;
        if (exit && pushSellAll(mint)) held.delete(mint);
      }

      const mainOpen = [...held.values()].filter((m) => !m.probe).length;
      let slotsFree =
        Math.min(CFG.maxMainPositions, state.hello.caps.max_open_positions - 1) - mainOpen;

      // --- top-ups toward target size while price is near entry ----------
      if (!halted && !flattening) {
        for (const [mint, meta] of held) {
          if (meta.probe || meta.spentSol >= meta.targetSol) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete || pendingMints.has(mint)) continue;
          if (!state.positions.has(mint)) continue;
          if (slot - meta.lastBuySlot < CFG.addGapSlots) continue;
          const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
          if (price > meta.entryPrice * (1 + CFG.addBand)) continue;
          const got = pushBuy(mint, meta.targetSol - meta.spentSol);
          if (got > 0) {
            meta.spentSol += got;
            meta.lastBuySlot = slot;
          }
        }
      }

      // --- entries ---------------------------------------------------------
      const paceTarget = Math.floor((CFG.targetRoundTrips * frac) / 0.8);
      const behindPace = roundTrips.size + mainOpen < paceTarget - 1;
      const latePace = frac >= 0.82 && roundTrips.size + held.size < CFG.targetRoundTrips;

      if (!halted && !flattening && frac < 0.93 && slotsFree > 0) {
        interface Cand {
          mint: Pubkey;
          score: number;
          price: number;
          sizeSol: number;
        }
        const cands: Cand[] = [];
        for (const mint of tradedNow) {
          const curve = state.curves.get(mint);
          const coin = coins.get(mint);
          if (!curve || !coin || curve.complete || curve.created_slot === null) continue;
          if (held.has(mint) || everEntered.has(mint) || pendingMints.has(mint)) continue;
          if (state.positions.has(mint)) continue;
          if (slot - coin.devSellSlot < CFG.devSellBlockSlots) continue;
          const realSol = Number(curve.real_quote_reserves) / SOL;
          const age = slot - curve.created_slot;
          const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
          if (price <= 0) continue;

          let high = 0;
          let momBase = 0;
          for (const t of coin.tape) {
            if (t.slot >= slot - CFG.highSlots && t.price > high) high = t.price;
            if (momBase === 0 && t.slot >= slot - CFG.momSlots) momBase = t.price;
          }
          if (high <= 0 || momBase <= 0) continue;
          const dd = 1 - price / high;
          const mom = price / momBase - 1;
          const f = flowOf(coin, slot - CFG.flowSlots);
          if (!f.lastBuy || f.buyers < CFG.minBuyers) continue;
          if (f.sellSol > f.buySol * CFG.maxSellRatio) continue;

          const breakout =
            realSol >= CFG.boRealMin &&
            realSol <= CFG.boRealMax &&
            age >= CFG.boAgeMin &&
            dd <= CFG.boDdMax &&
            mom >= CFG.boMomMin &&
            mom <= CFG.boMomMax &&
            f.net >= CFG.boNetMin;
          const dip =
            realSol >= CFG.dipRealMin &&
            age >= CFG.dipAgeMin &&
            dd >= CFG.dipDdMin &&
            dd <= CFG.dipDdMax &&
            mom >= 0 &&
            f.net >= CFG.dipNetMin;
          const pacing =
            (behindPace || latePace) &&
            realSol >= CFG.paceRealMin &&
            dd <= CFG.paceDdMax &&
            mom >= -0.1 &&
            f.net >= CFG.paceNetMin;

          if (breakout) {
            cands.push({
              mint,
              score: 100 + Math.min(realSol, 60) + Math.min(f.net, 20) * 2 + Math.min(mom, 1) * 20,
              price,
              sizeSol: CFG.boSizeSol,
            });
          } else if (dip) {
            cands.push({
              mint,
              score: 60 + Math.min(realSol, 60) + Math.min(f.net, 20) * 2,
              price,
              sizeSol: CFG.dipSizeSol,
            });
          } else if (pacing) {
            cands.push({
              mint,
              score: Math.min(realSol, 60) + Math.min(f.net, 20),
              price,
              sizeSol: CFG.paceSizeSol,
            });
          }
        }
        cands.sort((a, b) => b.score - a.score);
        for (const c of cands) {
          if (slotsFree <= 0 || orders.length >= maxOrders) break;
          const got = pushBuy(c.mint, c.sizeSol);
          if (got > 0) {
            held.set(c.mint, {
              entrySlot: slot,
              entryPrice: c.price,
              targetSol: c.sizeSol,
              spentSol: got,
              lastBuySlot: slot,
              peakValueSol: 0,
              probe: false,
            });
            everEntered.add(c.mint);
            slotsFree -= 1;
          }
        }
      }

      // --- guardrail probes: only when genuinely behind late -------------
      const committed = state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length;
      if (
        frac >= 0.55 &&
        roundTrips.size + held.size < CFG.targetRoundTrips &&
        (behindPace || latePace) &&
        ![...held.values()].some((m) => m.probe) &&
        committed < state.hello.caps.max_open_positions &&
        orders.length < maxOrders
      ) {
        let bestMint: Pubkey | null = null;
        let bestReal = CFG.probeRealMin;
        for (const [mint, curve] of state.curves) {
          if (curve.complete || held.has(mint) || everEntered.has(mint)) continue;
          if (state.positions.has(mint) || pendingMints.has(mint)) continue;
          if (roundTrips.has(mint)) continue;
          const realSol = Number(curve.real_quote_reserves) / SOL;
          if (realSol > bestReal) {
            bestReal = realSol;
            bestMint = mint;
          }
        }
        if (bestMint !== null) {
          const got = pushBuy(bestMint, CFG.probeSizeSol, 3000);
          if (got > 0) {
            held.set(bestMint, {
              entrySlot: slot,
              entryPrice: 0,
              targetSol: CFG.probeSizeSol,
              spentSol: got,
              lastBuySlot: slot,
              peakValueSol: 0,
              probe: true,
            });
            everEntered.add(bestMint);
          }
        }
      }

      if (coins.size > 4000) {
        for (const [mint, coin] of coins) {
          if (!held.has(mint) && !state.positions.has(mint) && slot - coin.lastSlot > 4000) {
            coins.delete(mint);
          }
        }
      }
      return orders;
    },
  };
}
