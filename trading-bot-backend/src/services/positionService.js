// ========================================
// POSITION SERVICE
// Shared logic for keeping the `positions` table accurate.
// Used by: dayTraderMode (after every BUY/SELL) and the
// 5-minute "position updater" cron job in server.js.
// ========================================

const { db } = require('../config/database');
const trading212 = require('./trading212Service');

/**
 * Record the effect of a trade on the positions table.
 * BUY: creates a new position, or averages into an existing one.
 * SELL: reduces an existing position, or deletes it if fully closed.
 *
 * @param {string} ticker
 * @param {'warren'|'daytrader'} mode
 * @param {'BUY'|'SELL'} action
 * @param {number} shares
 * @param {number} price
 */
async function recordTrade(ticker, mode, action, shares, price) {
  const upperTicker = ticker.toUpperCase();

  const existingStmt = db.prepare(`
    SELECT * FROM positions WHERE ticker = ? AND mode = ?
  `);
  const existing = existingStmt.get(upperTicker, mode);

  if (action === 'BUY') {
    if (existing) {
      // Average into the existing position
      const totalShares = existing.shares + shares;
      const totalInvested = existing.invested + (shares * price);
      const avgPrice = totalInvested / totalShares;
      const currentValue = totalShares * price;
      const profitLoss = currentValue - totalInvested;

      db.prepare(`
        UPDATE positions
        SET shares = ?, avg_price = ?, invested = ?,
            current_price = ?, current_value = ?, profit_loss = ?,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(totalShares, avgPrice, totalInvested, price, currentValue, profitLoss, existing.id);
    } else {
      // Open a brand new position
      const invested = shares * price;

      db.prepare(`
        INSERT INTO positions (ticker, mode, shares, avg_price, current_price, invested, current_value, profit_loss)
        VALUES (?, ?, ?, ?, ?, ?, ?, 0)
      `).run(upperTicker, mode, shares, price, price, invested, invested);
    }
    return;
  }

  if (action === 'SELL') {
    if (!existing) {
      // Selling something we have no record of - shouldn't normally happen,
      // but don't crash the trade over a bookkeeping mismatch
      console.warn(`⚠️  SELL recorded for ${upperTicker} (${mode}) but no matching position was found`);
      return;
    }

    const remainingShares = existing.shares - shares;

    if (remainingShares <= 0.0001) {
      // Position fully closed - remove it rather than leave a zero-share row
      db.prepare(`DELETE FROM positions WHERE id = ?`).run(existing.id);
    } else {
      // Partial sell - keep the same average cost basis, shrink the position
      const remainingInvested = existing.avg_price * remainingShares;
      const currentValue = remainingShares * price;
      const profitLoss = currentValue - remainingInvested;

      db.prepare(`
        UPDATE positions
        SET shares = ?, invested = ?, current_price = ?,
            current_value = ?, profit_loss = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(remainingShares, remainingInvested, price, currentValue, profitLoss, existing.id);
    }
  }
}

/**
 * Refresh current_price / current_value / profit_loss for every open
 * position, using live prices from Trading212. Called every 5 minutes
 * by the cron job in server.js, and also feeds Day Trader's exit-condition
 * checks (which read position.current_price).
 */
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// 'F_US_EQ' -> 'F', 'AAPL_US_EQ' -> 'AAPL'
function shortTicker(t) {
  return (t || '').toUpperCase().replace(/_.*$/, '');
}

/**
 * Reconcile local positions against what Trading212 ACTUALLY shows.
 *
 * Trading212 is the source of truth, with one deliberate exception:
 * money tied up in a PENDING (placed, not yet filled) buy order counts
 * as used. Local positions are written optimistically the moment an
 * order is placed, so:
 *   - holding on Trading212            -> sync to the real numbers
 *                                         (+ any still-pending quantity)
 *   - no holding, but a pending order  -> KEEP it (budget stays reserved)
 *   - no holding, no pending order     -> cancelled/never happened: DELETE
 *   - can't read open orders at all    -> KEEP and warn. Without that list
 *                                         we can't tell "pending" from
 *                                         "cancelled", and deleting wrongly
 *                                         would free budget that is still
 *                                         committed.
 *
 * NOK vs other currencies: on /equity/positions, per-share prices are in
 * the STOCK'S currency (USD etc). Only walletImpact is in NOK. So NOK
 * values come from walletImpact; per-share prices are derived from those
 * (NOK / shares), never copied from currentPrice.
 */
async function updateAllPositions() {
  const positions = db.prepare(`SELECT * FROM positions`).all();

  if (positions.length === 0) {
    console.log('   No open positions to reconcile.');
    return { unchanged: 0, corrected: 0, removed: 0, pending: 0, failed: 0 };
  }

  const fail = (n) => ({ unchanged: 0, corrected: 0, removed: 0, pending: 0, failed: n });

  // 1. What Trading212 says we really hold
  let holdings;
  let hasWalletImpact = true;
  try {
    holdings = await trading212.getPositions();
  } catch (error) {
    console.log('   ⚠️ /equity/positions failed, falling back to legacy portfolio endpoint.');
    console.log('      (NOK price values can\'t be verified from it - only share counts are synced.)');
    hasWalletImpact = false;
    try {
      await sleep(5100); // legacy endpoint is limited to 1 request / 5s
      holdings = await trading212.getPortfolio();
    } catch (error2) {
      console.error('   Failed to fetch Trading212 holdings - skipping reconciliation this cycle:', error2.message);
      return fail(positions.length);
    }
  }

  // 2. What's still pending. null means "couldn't find out".
  let openOrders = null;
  try {
    await sleep(1200); // stay clear of Trading212's per-endpoint rate limits
    openOrders = await trading212.getOpenOrders();
  } catch (error) {
    console.log('   ⚠️ Could not fetch open orders - will not delete anything this cycle.');
  }

  const result = { unchanged: 0, corrected: 0, removed: 0, pending: 0, failed: 0 };

  for (const position of positions) {
    try {
      const sym = position.ticker.toUpperCase();

      const holding = holdings.find(h => shortTicker(h.instrument?.ticker || h.ticker) === sym);
      const heldQty = holding ? (holding.quantity || 0) : 0;

      const pendingBuyQty = (openOrders || [])
        .filter(o => o.side === 'BUY' && shortTicker(o.ticker || o.instrument?.ticker) === sym)
        .reduce((sum, o) => sum + Math.max(0, (o.quantity || 0) - (o.filledQuantity || 0)), 0);

      // Case A: nothing held on Trading212
      if (heldQty <= 0) {
        if (pendingBuyQty > 0) {
          console.log(`   ⏳ ${position.ticker}: order pending (${pendingBuyQty} shares) - keeping reserved budget`);
          result.pending++;
          continue;
        }
        if (openOrders === null) {
          console.log(`   ⚠️ ${position.ticker}: not held, and pending orders unknown - leaving as is`);
          result.pending++;
          continue;
        }
        db.prepare('DELETE FROM positions WHERE id = ?').run(position.id);
        console.log(`   🗑️  Removed ${position.ticker} - not held and no pending order (cancelled / never filled)`);
        result.removed++;
        continue;
      }

      // Case B: held (possibly with more still pending)
      const estPerShareNOK = position.current_price || position.avg_price;
      let investedFilled, valueFilled;

      if (hasWalletImpact && holding.walletImpact &&
          holding.walletImpact.totalCost != null && holding.walletImpact.currentValue != null) {
        investedFilled = holding.walletImpact.totalCost;   // NOK
        valueFilled = holding.walletImpact.currentValue;   // NOK
      } else {
        // No verified NOK figures - keep our own NOK per-share numbers
        investedFilled = heldQty * position.avg_price;
        valueFilled = heldQty * estPerShareNOK;
      }

      const shares = heldQty + pendingBuyQty;
      const invested = investedFilled + pendingBuyQty * estPerShareNOK;
      const currentValue = valueFilled + pendingBuyQty * estPerShareNOK;
      const avgPrice = invested / shares;
      const currentPrice = currentValue / shares;
      const profitLoss = currentValue - invested;

      const changed = Math.abs(shares - position.shares) > 1e-9 ||
                      Math.abs(avgPrice - position.avg_price) / position.avg_price > 0.001;

      db.prepare(`
        UPDATE positions
        SET shares = ?, avg_price = ?, current_price = ?, invested = ?, current_value = ?, profit_loss = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(shares, avgPrice, currentPrice, invested, currentValue, profitLoss, position.id);

      if (changed) {
        console.log(`   🔄 Corrected ${position.ticker}: local had ${position.shares} shares @ ${position.avg_price.toFixed(2)} NOK, now ${shares} @ ${avgPrice.toFixed(2)} NOK${pendingBuyQty > 0 ? ` (incl. ${pendingBuyQty} pending)` : ''}`);
        result.corrected++;
      } else {
        result.unchanged++;
      }
    } catch (error) {
      console.error(`   Failed to reconcile ${position.ticker}:`, error.message);
      result.failed++;
    }
  }

  console.log(`   Reconciled: ${result.unchanged} unchanged, ${result.corrected} corrected, ${result.pending} pending, ${result.removed} removed${result.failed > 0 ? `, ${result.failed} failed` : ''}.`);
  return result;
}

module.exports = {
  recordTrade,
  updateAllPositions
};