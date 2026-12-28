// Strict MPPM(gamma=10) Portfolio Risk Manager, UTC Daily Split Guard, 4-Tier Profit-Lock Ratchet,
// and Triple-Lock Protection for the resting BTC-USD mf1: bind order.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  extractTopicEntityKey,
  formatOrderQty,
  formatTickLimitPrice,
  splitPredictionSymbol,
} from './polymarket-feeds.mjs';

const COMMIT8_RE = /^[0-9a-f]{8}$/;
const RACE_ORDER_ID_RE = /^mf1\.[0-9a-f]{8}\.[0-9]+$/;
const QTY_STEP_DECIMAL_RE = /^[0-9]+(\.[0-9]{1,2})?$/;

// v3 Early Green-Split Profit-Lock Ratchet (evaluated on real mark-at-bid predicted.gg equity!)
export const UTC_PROFIT_RATCHET_TIERS = [
  { tier: 1, triggerReturn: 0.0022, lockFloorReturn: 0.0010 },
  { tier: 2, triggerReturn: 0.0045, lockFloorReturn: 0.0028 },
  { tier: 3, triggerReturn: 0.0080, lockFloorReturn: 0.0055 },
  { tier: 4, triggerReturn: 0.0140, lockFloorReturn: 0.0105 },
];

export const DEFAULT_RISK_CONFIG = {
  minCashBufferFrac: 0.86,            // Keep >= 86% USD cash reserve (<= 14% = $14,000 max total deployed book)
  maxContractFrac: 0.012,             // Max 1.2% equity ($1,200) per contract
  maxPillarCNotionalUsd: 600,         // Restricted Pillar C max $600 (0.6% equity)
  maxNewNotionalPerCycleUsd: 2_400,   // Max $2,400 new notional opened in any single poll cycle
  sliceMaxNotionalUsd: 650,           // Staggered $400-$900 slices (2 slices per $1,200 contract -> 14-20 fills)
  minOrderNotionalUsd: 400,           // Minimum staggered slice notional
  maxConcurrentEvents: 14,            // Diversified uncorrelated topic slots within 14% book cap
  carryMidThesisBreakDelta: -0.045,   // -4.5c real mid-probability drop for Pillar B
  momentumMidStopDelta: -0.030,       // -3.0c real mid-probability drop for Pillar C
  utcDailyEntryPausePct: -0.0028,     // At -0.28% daily mark equity: pause new entries ONLY (no market dump!)
  utcDailyMidEmergencyPct: -0.0060,   // Reserve emergency close ONLY for true mid-valued drawdown <= -0.60%
  staleOrderMaxAgeMs: 15 * 60_000,    // Cancel/refresh unfilled resting race limit orders after 15 minutes
  orderRejectBackoffMs: 10 * 60_000,  // 10-minute per-symbol backoff after any HTTP 422 order rejection
};

export function currentUtcDay(nowMs = Date.now()) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function loadPersistedBotState(stateFilePath) {
  const empty = {
    seq: Math.floor(Date.now() / 1000),
    utcDay: null,
    dayOpenEquity: null,
    dayPeakEquity: null,
    dayPeakReturn: 0,
    activeRatchetTier: 0,
    lockedFloorReturn: null,
    haltedForUtcDay: false,
    haltReason: null,
    positionsMeta: {},
    orderBackoffUntil: {},
    ringBuffer: {},
  };
  if (!stateFilePath) return empty;
  const abs = resolve(stateFilePath);
  if (!existsSync(abs)) return empty;
  try {
    const raw = JSON.parse(readFileSync(abs, 'utf8'));
    return {
      ...empty,
      ...raw,
      seq: Math.max(empty.seq, Number(raw?.seq ?? 0)),
      positionsMeta: raw?.positionsMeta && typeof raw.positionsMeta === 'object' ? raw.positionsMeta : {},
      orderBackoffUntil: raw?.orderBackoffUntil && typeof raw.orderBackoffUntil === 'object' ? raw.orderBackoffUntil : {},
      ringBuffer: raw?.ringBuffer && typeof raw.ringBuffer === 'object' ? raw.ringBuffer : {},
    };
  } catch {
    return empty;
  }
}

export function savePersistedBotState(stateFilePath, stateObj) {
  if (!stateFilePath) return;
  const abs = resolve(stateFilePath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, `${JSON.stringify(stateObj, null, 2)}\n`, 'utf8');
}

export function recordOrderRejectBackoff(botState, symbol, nowMs = Date.now(), config = DEFAULT_RISK_CONFIG) {
  if (!botState || !symbol) return;
  if (!botState.orderBackoffUntil || typeof botState.orderBackoffUntil !== 'object') {
    botState.orderBackoffUntil = {};
  }
  const backoffMs = config.orderRejectBackoffMs ?? DEFAULT_RISK_CONFIG.orderRejectBackoffMs;
  botState.orderBackoffUntil[symbol] = nowMs + backoffMs;
}

export function isSymbolInOrderBackoff(botState, symbol, nowMs = Date.now()) {
  const until = Number(botState?.orderBackoffUntil?.[symbol] ?? 0);
  return Number.isFinite(until) && until > nowMs;
}

/**
 * Triple-Lock Guard #1: Detects the $1 BTC-USD resting mf1: bind order (or any non-prediction order)
 * so it can NEVER be cancelled, modified, or closed by any routine.
 */
export function isProtectedBindOrder(orderOrPosition) {
  if (!orderOrPosition || typeof orderOrPosition !== 'object') return false;
  const clientId = String(orderOrPosition.client_order_id ?? '');
  const symbol = String(orderOrPosition.symbol ?? '').toUpperCase();
  const assetClass = String(orderOrPosition.asset_class ?? '').toLowerCase();
  if (clientId.startsWith('mf1:')) return true;
  if (symbol === 'BTC-USD') return true;
  if (assetClass && assetClass !== 'prediction') return true;
  return false;
}

/**
 * Triple-Lock Guard #2 & #3: Hard pre-flight assertion on every outbound order payload.
 * Blocks any non-prediction asset class, BTC-USD, bind nonce collision, or untagged order ID.
 */
export function assertPredictionOrderSafe(orderRequest, commit8, dryRun = false) {
  if (!dryRun) {
    if (!commit8 || !COMMIT8_RE.test(String(commit8))) {
      throw new Error(`Refusing live order: valid 8-hex RACE_COMMIT8 required (got "${commit8 ?? ''}")`);
    }
  }
  if (!orderRequest || typeof orderRequest !== 'object') {
    throw new Error('Order payload must be an object');
  }
  if (isProtectedBindOrder(orderRequest)) {
    throw new Error(`Triple-lock violation: order touches protected bind/out-of-class instrument (${orderRequest.symbol})`);
  }
  if (orderRequest.asset_class !== 'prediction') {
    throw new Error(`Out-of-class order blocked: asset_class="${orderRequest.asset_class}" (must be "prediction")`);
  }
  if (!splitPredictionSymbol(orderRequest.symbol)) {
    throw new Error(`Invalid prediction contract symbol blocked: "${orderRequest.symbol}"`);
  }
  const cid = String(orderRequest.client_order_id ?? '');
  if (!RACE_ORDER_ID_RE.test(cid)) {
    throw new Error(`Order tag violation: client_order_id="${cid}" does not match mf1.<commit8>.<seq>`);
  }
  if (!dryRun && !cid.startsWith(`mf1.${commit8}.`)) {
    throw new Error(`Order commit8 mismatch: client_order_id="${cid}" vs RACE_COMMIT8="${commit8}"`);
  }
  if (orderRequest.qty !== undefined) {
    const qtyStr = String(orderRequest.qty);
    if (!QTY_STEP_DECIMAL_RE.test(qtyStr) || !(Number(qtyStr) > 0)) {
      throw new Error(`Order qty_increment violation blocked pre-flight: qty="${qtyStr}" must be positive <=2 decimals`);
    }
  }
  return true;
}

/**
 * Triple-Lock Cancel Guard: Verifies an open order is a prediction race order (`mf1.<commit8>.<n>`)
 * and NEVER the resting BTC-USD `mf1:` bind order before allowing `DELETE /v1/orders/{id}`.
 */
export function assertSafeToCancelRaceOrder(order) {
  if (!order || typeof order !== 'object') {
    throw new Error('Cannot cancel undefined order');
  }
  if (isProtectedBindOrder(order)) {
    throw new Error(`Triple-lock cancel violation: order ${order.id ?? ''} (${order.symbol}) is protected`);
  }
  if (order.asset_class !== 'prediction' || !splitPredictionSymbol(order.symbol)) {
    throw new Error(`Refusing to cancel non-prediction order ${order.id ?? ''} (${order.symbol})`);
  }
  const cid = String(order.client_order_id ?? '');
  if (!RACE_ORDER_ID_RE.test(cid)) {
    throw new Error(`Refusing to cancel order without mf1.<commit8>.<seq> tag: "${cid}"`);
  }
  return true;
}

/**
 * Selects stale unfilled resting prediction race orders (>= 15 minutes old, or when entry-paused)
 * while permanently excluding the protected BTC-USD mf1: bind order.
 */
export function selectStaleRaceOrdersToCancel(
  openOrders,
  nowMs = Date.now(),
  config = DEFAULT_RISK_CONFIG,
  cancelAllOpenBuys = false,
  contractsBySymbol = new Map(),
) {
  const maxAgeMs = config.staleOrderMaxAgeMs ?? DEFAULT_RISK_CONFIG.staleOrderMaxAgeMs;
  const driftRefreshAgeMs = 3 * 60_000;
  const stale = [];
  for (const order of openOrders ?? []) {
    if (isProtectedBindOrder(order)) continue;
    if (order.asset_class !== 'prediction') continue;
    const cid = String(order.client_order_id ?? '');
    if (!RACE_ORDER_ID_RE.test(cid)) continue;

    const ts = Date.parse(order.accepted_at || order.updated_at || '');
    const ageMs = Number.isFinite(ts) ? Math.max(0, nowMs - ts) : 0;
    const contract = contractsBySymbol?.get?.(order.symbol);
    const limitPx = Number(order.limit_price ?? 0);
    const driftedBehindBid =
      order.side === 'buy' &&
      ageMs >= driftRefreshAgeMs &&
      limitPx > 0 &&
      contract?.book?.bestBid &&
      contract.book.bestBid - limitPx >= 0.004;

    if ((cancelAllOpenBuys && order.side === 'buy') || ageMs >= maxAgeMs || driftedBehindBid) {
      assertSafeToCancelRaceOrder(order);
      stale.push({
        id: order.id,
        client_order_id: cid,
        symbol: order.symbol,
        side: order.side,
        ageSec: Math.round(ageMs / 1000),
        reason: cancelAllOpenBuys ? 'entry_pause' : driftedBehindBid ? 'price_drift_refresh' : 'stale_15m_timeout',
      });
    }
  }
  return stale;
}

/**
 * Computes true mid-valued portfolio equity (removing phantom bid-ask mark gap on tight binary books).
 */
export function computeMidValuedEquity(markAtBidEquity, positionsBySymbol, contractsBySymbol) {
  let spreadAdjustment = 0;
  for (const [symbol, pos] of positionsBySymbol.entries()) {
    if (!(pos.qty > 0) || isProtectedBindOrder(pos)) continue;
    const contract = contractsBySymbol.get(symbol);
    if (!contract?.book) continue;
    const venueMark = pos.markPrice !== null && Number.isFinite(pos.markPrice) && pos.markPrice > 0
      ? pos.markPrice
      : contract.book.bestBid;
    const midLift = Math.max(0, contract.book.mid - venueMark);
    spreadAdjustment += pos.qty * midLift;
  }
  return markAtBidEquity + spreadAdjustment;
}

/**
 * Evaluates v2 two-stage UTC calendar-day split guard:
 * - Pause new entries at -0.28% mark equity (NEVER market-dumping solvent carry positions across spread!)
 * - Emergency close ONLY on true mid-valued drawdown <= -0.60%
 * - Early green-split profit-lock ratchet (+0.22%->+0.10%, +0.45%->+0.28%, +0.80%->+0.55%) on mark-at-bid equity
 */
export function evaluateUtcDailySplitGuard(
  botState,
  markAtBidEquity,
  nowMs = Date.now(),
  config = DEFAULT_RISK_CONFIG,
  midValuedEquity = markAtBidEquity,
) {
  const todayUtc = currentUtcDay(nowMs);
  if (botState.utcDay !== todayUtc || !(botState.dayOpenEquity > 0)) {
    botState.utcDay = todayUtc;
    botState.dayOpenEquity = markAtBidEquity;
    botState.dayPeakEquity = markAtBidEquity;
    botState.dayPeakReturn = 0;
    botState.activeRatchetTier = 0;
    botState.lockedFloorReturn = null;
    botState.pausedNewEntriesForUtcDay = false;
    botState.haltedForUtcDay = false;
    botState.haltReason = null;
  }

  const dayReturn = (markAtBidEquity - botState.dayOpenEquity) / botState.dayOpenEquity;
  const dayMidReturn = (midValuedEquity - botState.dayOpenEquity) / botState.dayOpenEquity;

  if (markAtBidEquity > (botState.dayPeakEquity ?? markAtBidEquity)) {
    botState.dayPeakEquity = markAtBidEquity;
  }
  if (dayReturn > (botState.dayPeakReturn ?? 0)) {
    botState.dayPeakReturn = dayReturn;
  }

  for (const tierSpec of UTC_PROFIT_RATCHET_TIERS) {
    if (botState.dayPeakReturn >= tierSpec.triggerReturn && tierSpec.tier > (botState.activeRatchetTier ?? 0)) {
      botState.activeRatchetTier = tierSpec.tier;
      botState.lockedFloorReturn = tierSpec.lockFloorReturn;
    }
  }

  const entryPausePct = config.utcDailyEntryPausePct ?? DEFAULT_RISK_CONFIG.utcDailyEntryPausePct;
  const midEmergencyPct = config.utcDailyMidEmergencyPct ?? DEFAULT_RISK_CONFIG.utcDailyMidEmergencyPct;

  let liquidateDirectional = false;
  let profitHarvestMode = false;

  if (!botState.haltedForUtcDay) {
    if (dayMidReturn <= midEmergencyPct) {
      botState.haltedForUtcDay = true;
      botState.pausedNewEntriesForUtcDay = true;
      botState.haltReason = `utc_mid_emergency_stop(midRet=${(dayMidReturn * 100).toFixed(2)}%<=${(midEmergencyPct * 100).toFixed(2)}%)`;
      liquidateDirectional = true;
    } else if (botState.lockedFloorReturn !== null && dayReturn <= botState.lockedFloorReturn) {
      botState.haltedForUtcDay = true;
      botState.pausedNewEntriesForUtcDay = true;
      botState.haltReason = `utc_profit_ratchet_tier${botState.activeRatchetTier}_lock(markRet=+${(dayReturn * 100).toFixed(2)}%<=floor=+${(botState.lockedFloorReturn * 100).toFixed(2)}%)`;
      liquidateDirectional = true;
      profitHarvestMode = true;
    }
  }

  const entryPausedNow = botState.haltedForUtcDay || botState.pausedNewEntriesForUtcDay || dayReturn <= entryPausePct;
  if (dayReturn <= entryPausePct && !botState.haltedForUtcDay) {
    botState.pausedNewEntriesForUtcDay = true;
    if (!botState.haltReason) {
      botState.haltReason = `utc_entry_pause_only(markRet=${(dayReturn * 100).toFixed(2)}%<=${(entryPausePct * 100).toFixed(2)}%,holding_solvent_carry)`;
    }
  }

  return {
    utcDay: todayUtc,
    dayOpenEquity: botState.dayOpenEquity,
    dayReturn,
    dayMidReturn,
    dayPeakReturn: botState.dayPeakReturn,
    activeRatchetTier: botState.activeRatchetTier,
    lockedFloorReturn: botState.lockedFloorReturn,
    allowNewEntries: !entryPausedNow,
    liquidateDirectional,
    profitHarvestMode,
    haltReason: botState.haltReason,
  };
}

/**
 * Checks held prediction positions for per-position stop-loss (-8% contract move)
 * while exempting balanced risk-free binary complement arbitrage pairs.
 */
export function evaluateProtectiveStops({
  positionsBySymbol,
  contractsBySymbol,
  botState,
  liquidateDirectional = false,
  haltReason = null,
  config = DEFAULT_RISK_CONFIG,
}) {
  const stopExits = [];
  const stopThreshold = config.positionStopLossPct ?? DEFAULT_RISK_CONFIG.positionStopLossPct;

  // Identify paired YES+NO complement arbitrage holdings on the same underlying binary marketKey
  const byMarketKey = new Map();
  for (const [symbol, pos] of positionsBySymbol.entries()) {
    if (!(pos.qty > 0) || isProtectedBindOrder(pos)) continue;
    const contract = contractsBySymbol.get(symbol);
    const split = splitPredictionSymbol(symbol);
    const side = contract?.side || split?.side;
    const mKey = contract?.marketKey || pos.eventId || split?.marketKey;
    if (!side || !mKey) continue;
    const pair = byMarketKey.get(mKey) ?? {};
    pair[side] = { symbol, pos };
    byMarketKey.set(mKey, pair);
  }

  const lockedArbSymbols = new Set();
  for (const pair of byMarketKey.values()) {
    if (pair.YES && pair.NO) {
      const ratio = Math.min(pair.YES.pos.qty, pair.NO.pos.qty) / Math.max(pair.YES.pos.qty, pair.NO.pos.qty);
      if (ratio >= 0.85) {
        lockedArbSymbols.add(pair.YES.symbol);
        lockedArbSymbols.add(pair.NO.symbol);
      }
    }
  }

  for (const [symbol, pos] of positionsBySymbol.entries()) {
    if (!(pos.qty > 0) || isProtectedBindOrder(pos)) continue;
    if (lockedArbSymbols.has(symbol)) continue;

    const contract = contractsBySymbol.get(symbol);
    const qtyInc = contract?.qtyIncrement ?? 0.01;
    const minQty = contract?.minQty ?? 5;
    const formattedQty = formatOrderQty(pos.qty, qtyInc, minQty);
    // Skip residual dust < (instrument.min_qty || 0.01) so predicted.gg never returns HTTP 422 qty_increment
    if (!formattedQty) continue;

    const bestBid = contract?.book?.bestBid ?? pos.markPrice;
    const midPrice = contract?.book?.mid ?? bestBid;
    const limitExit = bestBid > 0 ? formatTickLimitPrice(bestBid, contract?.priceIncrement ?? 0.001, 'floor') : null;

    if (liquidateDirectional) {
      stopExits.push({
        symbol,
        qty: formattedQty.qty,
        qtyText: formattedQty.qtyText,
        orderType: limitExit ? 'limit' : 'market',
        limitPriceText: limitExit?.priceText,
        reason: haltReason || 'utc_daily_guard_flatten',
      });
      continue;
    }

    const meta = botState.positionsMeta?.[symbol] ?? {};
    const costRef = Number(meta.entryPrice || pos.avgCost || 0);
    if (!(midPrice > 0) || !(costRef > 0)) continue;

    const pillar = meta.pillar || (costRef >= 0.94 ? 'B_CONVERGENCE_CARRY' : 'C_IMBALANCE_MOMENTUM');
    const midDelta = midPrice - costRef;

    // NEVER market-dump Pillar B on bid-ask mark gap; exit ONLY on true mid-price thesis break (-4.5c)
    if (pillar === 'B_CONVERGENCE_CARRY') {
      const carryBreak = config.carryMidThesisBreakDelta ?? DEFAULT_RISK_CONFIG.carryMidThesisBreakDelta;
      if (midDelta <= carryBreak) {
        stopExits.push({
          symbol,
          qty: formattedQty.qty,
          qtyText: formattedQty.qtyText,
          orderType: limitExit ? 'limit' : 'market',
          limitPriceText: limitExit?.priceText,
          reason: `pillar_b_mid_thesis_stop(midDelta=${(midDelta * 100).toFixed(2)}c<=${(carryBreak * 100).toFixed(1)}c)`,
        });
      }
    } else {
      const momStop = config.momentumMidStopDelta ?? DEFAULT_RISK_CONFIG.momentumMidStopDelta;
      if (midDelta <= momStop) {
        stopExits.push({
          symbol,
          qty: formattedQty.qty,
          qtyText: formattedQty.qtyText,
          orderType: limitExit ? 'limit' : 'market',
          limitPriceText: limitExit?.priceText,
          reason: `pillar_c_mid_stop(midDelta=${(midDelta * 100).toFixed(2)}c<=${(momStop * 100).toFixed(1)}c)`,
        });
      }
    }
  }

  return stopExits;
}

/**
 * Filters and sizes ranked candidate signals under cash buffer (>= 25% USD cash),
 * per-contract cap (<= 8% equity), and max 10 concurrent uncorrelated events.
 */
export function allocateRiskBudgetedEntries({
  rankedSignals,
  equity,
  cash,
  positionsBySymbol,
  openRaceBuyOrders = [],
  contractsBySymbol,
  allowNewEntries = true,
  botState = null,
  nowMs = Date.now(),
  config = DEFAULT_RISK_CONFIG,
}) {
  if (!allowNewEntries || !(equity > 0) || !(cash > 0)) {
    return { approvedOrders: [], remainingDeployableCash: 0, remainingCycleBudgetUsd: 0, activeEventsCount: 0 };
  }

  if (botState?.orderBackoffUntil && typeof botState.orderBackoffUntil === 'object') {
    for (const [sym, untilTs] of Object.entries(botState.orderBackoffUntil)) {
      if (!(Number(untilTs) > nowMs)) {
        delete botState.orderBackoffUntil[sym];
      }
    }
  }

  // Reserve >= 86% USD cash at all times (<= 14% = $14,000 max total deployed book)
  const openOrdersReservedUsd = (openRaceBuyOrders ?? []).reduce((acc, o) => {
    const remQty = Math.max(0, Number(o.qty ?? 0) - Number(o.filled_qty ?? 0));
    const limPx = Number(o.limit_price ?? 0);
    return acc + (remQty > 0 && limPx > 0 ? remQty * limPx : Number(o.notional ?? 0));
  }, 0);

  const minCashReserveFrac = config.minCashBufferFrac ?? DEFAULT_RISK_CONFIG.minCashBufferFrac;
  const minCashReserve = equity * minCashReserveFrac;
  const maxTotalDeployedBookUsd = equity * (1 - minCashReserveFrac);

  let currentInvestedUsd = 0;
  for (const [symbol, pos] of positionsBySymbol.entries()) {
    if (!(pos.qty > 0) || isProtectedBindOrder(pos)) continue;
    const c = contractsBySymbol.get(symbol);
    const refPx = c?.book?.mid ?? pos.markPrice ?? pos.avgCost ?? 0.5;
    currentInvestedUsd += pos.qty * refPx;
  }

  const bookCapRemainingUsd = Math.max(0, maxTotalDeployedBookUsd - currentInvestedUsd - openOrdersReservedUsd);
  let deployableCash = Math.min(bookCapRemainingUsd, Math.max(0, cash - openOrdersReservedUsd - minCashReserve));
  let cycleBudgetUsd = Math.min(
    deployableCash,
    config.maxNewNotionalPerCycleUsd ?? DEFAULT_RISK_CONFIG.maxNewNotionalPerCycleUsd,
  );
  const maxPerContractUsd = equity * (config.maxContractFrac ?? DEFAULT_RISK_CONFIG.maxContractFrac);
  const maxPillarCUsd = Math.min(config.maxPillarCNotionalUsd ?? DEFAULT_RISK_CONFIG.maxPillarCNotionalUsd, equity * 0.006);
  const sliceMaxUsd = config.sliceMaxNotionalUsd ?? DEFAULT_RISK_CONFIG.sliceMaxNotionalUsd;
  const maxEvents = config.maxConcurrentEvents ?? DEFAULT_RISK_CONFIG.maxConcurrentEvents;
  const minOrderUsd = config.minOrderNotionalUsd ?? DEFAULT_RISK_CONFIG.minOrderNotionalUsd;

  const symbolsWithOpenBuy = new Set((openRaceBuyOrders ?? []).map((o) => String(o.symbol)));
  const activeCorrelationGroups = new Set();
  const activeTopicToSymbol = new Map();

  for (const [symbol, pos] of positionsBySymbol.entries()) {
    if (!(pos.qty > 0) || isProtectedBindOrder(pos)) continue;
    const c = contractsBySymbol.get(symbol);
    const split = splitPredictionSymbol(symbol);
    activeCorrelationGroups.add(c?.correlationGroupId || pos.eventId || split?.marketKey || symbol);
    const tKey = c?.topicKey || extractTopicEntityKey(symbol, c?.name, c?.marketSlug);
    activeTopicToSymbol.set(tKey, symbol);
  }
  for (const sym of symbolsWithOpenBuy) {
    const c = contractsBySymbol.get(sym);
    const split = splitPredictionSymbol(sym);
    activeCorrelationGroups.add(c?.correlationGroupId || split?.marketKey || sym);
    const tKey = c?.topicKey || extractTopicEntityKey(sym, c?.name, c?.marketSlug);
    if (!activeTopicToSymbol.has(tKey)) {
      activeTopicToSymbol.set(tKey, sym);
    }
  }

  const approvedOrders = [];

  for (const sig of rankedSignals) {
    if (cycleBudgetUsd < minOrderUsd || deployableCash < minOrderUsd) break;

    const sigTopic = sig.topicKey || extractTopicEntityKey(sig.symbol ?? sig.yesSymbol);
    const isAlreadyHeldGroup = activeCorrelationGroups.has(sig.correlationGroupId);
    const existingTopicOwner = activeTopicToSymbol.get(sigTopic);
    if (!isAlreadyHeldGroup && !existingTopicOwner && activeCorrelationGroups.size >= maxEvents) {
      continue;
    }

    if (sig.pillar === 'A_COMPLEMENT_ARB') {
      if (isAlreadyHeldGroup || existingTopicOwner) continue;
      if (symbolsWithOpenBuy.has(sig.yesSymbol) || symbolsWithOpenBuy.has(sig.noSymbol)) continue;
      if (isSymbolInOrderBackoff(botState, sig.yesSymbol, nowMs) || isSymbolInOrderBackoff(botState, sig.noSymbol, nowMs)) {
        continue;
      }

      const availableForPair = Math.min(deployableCash, cycleBudgetUsd);
      const yesC = contractsBySymbol.get(sig.yesSymbol);
      const noC = contractsBySymbol.get(sig.noSymbol);
      const step = Math.max(yesC?.qtyIncrement ?? 0.01, noC?.qtyIncrement ?? 0.01);
      const minQty = Math.max(yesC?.minQty ?? 5, noC?.minQty ?? 5);

      const rawDesired = sig.totalCostUsd > availableForPair
        ? sig.shares * (availableForPair / sig.totalCostUsd) * 0.98
        : sig.shares;
      const fmtShares = formatOrderQty(rawDesired, step, minQty);
      if (!fmtShares) continue;
      const pairCost = fmtShares.qty * (Number(sig.yesLimitPriceText) + Number(sig.noLimitPriceText));
      if (pairCost < 50 || pairCost > availableForPair) continue;

      approvedOrders.push(
        {
          pillar: sig.pillar,
          executionStyle: sig.executionStyle || 'CROSS_ASK_LIMIT',
          symbol: sig.yesSymbol,
          side: 'buy',
          orderType: 'limit',
          limitPriceText: sig.yesLimitPriceText,
          qty: fmtShares.qtyText,
          estimatedUsd: fmtShares.qty * Number(sig.yesLimitPriceText),
          entryPriceRef: Number(sig.yesLimitPriceText),
          rationale: sig.rationale,
        },
        {
          pillar: sig.pillar,
          executionStyle: sig.executionStyle || 'CROSS_ASK_LIMIT',
          symbol: sig.noSymbol,
          side: 'buy',
          orderType: 'limit',
          limitPriceText: sig.noLimitPriceText,
          qty: fmtShares.qtyText,
          estimatedUsd: fmtShares.qty * Number(sig.noLimitPriceText),
          entryPriceRef: Number(sig.noLimitPriceText),
          rationale: sig.rationale,
        },
      );
      deployableCash -= pairCost;
      cycleBudgetUsd -= pairCost;
      activeCorrelationGroups.add(sig.correlationGroupId);
      activeTopicToSymbol.set(sigTopic, sig.yesSymbol);
      continue;
    }

    const contract = contractsBySymbol.get(sig.symbol);
    if (!contract) continue;
    if (symbolsWithOpenBuy.has(sig.symbol)) continue;
    if (isSymbolInOrderBackoff(botState, sig.symbol, nowMs)) continue;

    // Enforce strict max 1 contract per country/person/bill topic (allow second slice ONLY on the exact same held symbol)
    const heldPos = positionsBySymbol.get(sig.symbol);
    if (isAlreadyHeldGroup && !heldPos) continue;
    if (existingTopicOwner && existingTopicOwner !== sig.symbol) continue;

    const perContractLimitUsd = sig.pillar === 'C_IMBALANCE_MOMENTUM'
      ? Math.min(maxPerContractUsd, maxPillarCUsd)
      : maxPerContractUsd;
    const existingValue = (heldPos?.qty ?? 0) * contract.book.mid;
    const roomOnContract = Math.max(0, perContractLimitUsd - existingValue);
    const allocUsd = Math.min(sig.targetUsd, sliceMaxUsd, roomOnContract, deployableCash, cycleBudgetUsd);
    if (allocUsd < minOrderUsd) continue;

    const unitLimitPrice = Number(sig.limitPrice ?? contract.book.bestAsk);
    const fmtShares = formatOrderQty(allocUsd / unitLimitPrice, contract.qtyIncrement, contract.minQty);
    if (!fmtShares) continue;

    const finalEstUsd = fmtShares.qty * unitLimitPrice;
    if (finalEstUsd < minOrderUsd || finalEstUsd > deployableCash || finalEstUsd > cycleBudgetUsd) continue;

    approvedOrders.push({
      pillar: sig.pillar,
      executionStyle: sig.executionStyle || 'PASSIVE_MAKER_LIMIT',
      symbol: sig.symbol,
      side: 'buy',
      orderType: 'limit',
      limitPriceText: sig.limitPriceText,
      qty: fmtShares.qtyText,
      estimatedUsd: finalEstUsd,
      entryPriceRef: unitLimitPrice,
      rationale: sig.rationale,
    });
    deployableCash -= finalEstUsd;
    cycleBudgetUsd -= finalEstUsd;
    activeCorrelationGroups.add(sig.correlationGroupId);
    activeTopicToSymbol.set(sigTopic, sig.symbol);
  }

  return {
    approvedOrders,
    remainingDeployableCash: deployableCash,
    remainingCycleBudgetUsd: cycleBudgetUsd,
    activeEventsCount: activeCorrelationGroups.size,
  };
}
