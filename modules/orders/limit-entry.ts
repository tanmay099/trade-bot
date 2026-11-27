/**
 * Limit Entry Module
 * Places the entry BUY below the signal price and waits for it to fill.
 * The pending order is persisted so a restart can cancel/reconcile it.
 */

import { readFileSync, writeFileSync, existsSync, unlinkSync } from 'fs';
import { resolve } from 'path';
import { TickerManager, TickData } from '../../ticker-manager';
import { TradeReason } from '../trades/persistence';
import { isPaperTradeMode, getOrderStatus, cancelOrder } from './executor';

export interface PendingEntry {
  date: string;              // YYYY-MM-DD
  orderId: string;
  signal: string;
  tradingsymbol: string;
  instrumentToken: number;
  strike: number;
  optionType: string;
  quantity: number;
  limitPrice: number;
  cancelAbove: number;       // Cancel if LTP reaches this before filling (signal close + 20)
  paperTrade: boolean;
  tradeReason?: TradeReason | undefined;
}

export interface EntryFill {
  quantity: number;
  price: number;
}

export interface WaitOptions {
  variety: string;
  isMarketClosed: () => boolean;
  shouldAbort: () => boolean;   // e.g. engine stopped
  pollMs?: number;
}

// Order states after which nothing more can fill
const FINAL_STATUSES = new Set(['COMPLETE', 'CANCELLED', 'REJECTED']);

export function savePendingEntry(filePath: string, entry: PendingEntry): void {
  writeFileSync(resolve(filePath), JSON.stringify(entry, null, 2), 'utf8');
}

export function loadPendingEntry(filePath: string): PendingEntry | null {
  const p = resolve(filePath);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as PendingEntry;
  } catch (e: any) {
    console.warn(`⚠️ Could not read ${filePath}: ${e?.message ?? e}`);
    return null;
  }
}

export function clearPendingEntry(filePath: string): void {
  const p = resolve(filePath);
  if (existsSync(p)) unlinkSync(p);
}

/**
 * Cancels a live order and returns whatever quantity filled before the cancel
 * went through (null if nothing filled).
 */
export async function cancelAndGetFill(
  kite: any,
  variety: string,
  orderId: string
): Promise<EntryFill | null> {
  await cancelOrder(kite, variety, orderId);
  const status = await getOrderStatus(kite, orderId);
  if (status && status.filledQuantity > 0) {
    return { quantity: status.filledQuantity, price: status.averagePrice };
  }
  return null;
}

/**
 * Waits for the entry order to fill. Resolves with the fill, or null if the
 * order was cancelled/rejected without any fill.
 *
 * Cancels the order when the option LTP reaches `cancelAbove` (the move
 * ran away without a pullback), at market close, or when `shouldAbort()` is true.
 * In paper mode a fill is simulated when LTP trades at or below the limit.
 */
export function waitForEntryFill(
  kite: any,
  tickerManager: TickerManager,
  entry: PendingEntry,
  opts: WaitOptions
): Promise<EntryFill | null> {
  const paper = isPaperTradeMode();
  const pollMs = opts.pollMs ?? 1000;

  return new Promise<EntryFill | null>((resolvePromise) => {
    let done = false;
    let busy = false;
    let lastLtp: number | null = null;
    let timer: NodeJS.Timeout | null = null;

    const finish = (fill: EntryFill | null) => {
      if (done) return;
      done = true;
      if (timer) clearInterval(timer);
      tickerManager.unsubscribe([entry.instrumentToken], onTick);
      resolvePromise(fill);
    };

    const cancelReason = (): string | null => {
      if (lastLtp !== null && lastLtp >= entry.cancelAbove) {
        return `LTP ₹${lastLtp.toFixed(2)} reached cancel level ₹${entry.cancelAbove.toFixed(2)} without filling`;
      }
      if (opts.isMarketClosed()) return 'market close reached';
      if (opts.shouldAbort()) return 'engine stopped';
      return null;
    };

    const onTick = (tick: TickData) => {
      lastLtp = tick.last_price;
      if (paper && !done && lastLtp <= entry.limitPrice) {
        console.info(`📝 PAPER fill: LTP ₹${lastLtp.toFixed(2)} <= limit ₹${entry.limitPrice.toFixed(2)}`);
        finish({ quantity: entry.quantity, price: entry.limitPrice });
      }
    };

    const check = async () => {
      if (done || busy) return;
      busy = true;
      try {
        if (!paper) {
          const status = await getOrderStatus(kite, entry.orderId);
          if (status?.status === 'COMPLETE') {
            finish({ quantity: status.filledQuantity, price: status.averagePrice });
            return;
          }
          if (status && FINAL_STATUSES.has(status.status)) {
            console.warn(`⚠️ Entry order ${entry.orderId} ${status.status}: ${status.statusMessage}`);
            finish(status.filledQuantity > 0
              ? { quantity: status.filledQuantity, price: status.averagePrice }
              : null);
            return;
          }
        }

        const reason = cancelReason();
        if (reason) {
          console.info(`🚫 Cancelling entry order ${entry.orderId}: ${reason}`);
          finish(paper ? null : await cancelAndGetFill(kite, opts.variety, entry.orderId));
        }
      } catch (e: any) {
        console.warn(`⚠️ Entry order check failed: ${e?.message ?? e}`);
      } finally {
        busy = false;
      }
    };

    tickerManager.subscribeBySymbol(entry.tradingsymbol, entry.instrumentToken, 'full', onTick);
    timer = setInterval(check, pollMs);
  });
}
