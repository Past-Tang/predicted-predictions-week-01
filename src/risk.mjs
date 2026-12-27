// Strict MPPM(gamma=10) Portfolio Risk Manager, UTC Daily Split Guard, 4-Tier Profit-Lock Ratchet,
// and Triple-Lock Protection for the resting BTC-USD mf1: bind order.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { splitPredictionSymbol } from './polymarket-feeds.mjs';

const COMMIT8_RE = /^[0-9a-f]{8}$/;
const RACE_ORDER_ID_RE = /^mf1\.[0-9a-f]{8}\.[0-9]+$/;

// 4-Tier UTC Daily Profit-Lock Ratchet: once daily peak return crosses trigger, lock floor for the UTC split
export const UTC_PROFIT_RATCHET_TIERS = [
  { tier: 1, triggerReturn: 0.0075, lockFloorReturn: 0.0040 },
  { tier: 2, triggerReturn: 0.0145, lockFloorReturn: 0.0095 },
  { tier: 3, triggerReturn: 0.0235, lockFloorReturn: 0.0170 },
  { tier: 4, triggerReturn: 0.0350, lockFloorReturn: 0.0270 },
];

export const DEFAULT_RISK_CONFIG = {
  minCashBufferFrac: 0.25,       // Keep >= 25% USD cash buffer (0 leverage)
  maxContractFrac: 0.08,         // Max 8% equity per contract (well below 25% order cap)
  maxConcurrentEvents: 10,       // Max 10 uncorrelated events concurrently
  positionStopLossPct: -0.08,    // -8% contract move -> max ~ -0.64% portfolio impact
  utcDailyHardStopPct: -0.0070,  // -0.70% UTC calendar-day split hard stop from dayOpenEquity
  minOrderNotionalUsd: 25,       // Skip tiny dust adjustments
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
  return true;
}

/**
 * Evaluates and updates the UTC calendar-day split hard stop (-0.70%) and 4-tier profit-lock ratchet.
 */
export function evaluateUtcDailySplitGuard(botState, equity, nowMs = Date.now(), config = DEFAULT_RISK_CONFIG) {
  const todayUtc = currentUtcDay(nowMs);
  if (botState.utcDay !== todayUtc || !(botState.dayOpenEquity > 0)) {
    botState.utcDay = todayUtc;
    botState.dayOpenEquity = equity;
    botState.dayPeakEquity = equity;
    botState.dayPeakReturn = 0;
    botState.activeRatchetTier = 0;
    botState.lockedFloorReturn = null;
    botState.haltedForUtcDay = false;
    botState.haltReason = null;
  }

  const dayReturn = (equity - botState.dayOpenEquity) / botState.dayOpenEquity;
  if (equity > (botState.dayPeakEquity ?? equity)) {
    botState.dayPeakEquity = equity;
  }
  if (dayReturn > (botState.dayPeakReturn ?? 0)) {
    botState.dayPeakReturn = dayReturn;
  }

  // Upgrade profit-lock ratchet tier whenever peak daily return crosses higher thresholds
  for (const tierSpec of UTC_PROFIT_RATCHET_TIERS) {
    if (botState.dayPeakReturn >= tierSpec.triggerReturn && tierSpec.tier > (botState.activeRatchetTier ?? 0)) {
      botState.activeRatchetTier = tierSpec.tier;
      botState.lockedFloorReturn = tierSpec.lockFloorReturn;
    }
  }

  let liquidateDirectional = false;
  if (!botState.haltedForUtcDay) {
    if (dayReturn <= (config.utcDailyHardStopPct ?? DEFAULT_RISK_CONFIG.utcDailyHardStopPct)) {
      botState.haltedForUtcDay = true;
      botState.haltReason = `utc_daily_hard_stop(return=${(dayReturn * 100).toFixed(2)}%<=${((config.utcDailyHardStopPct ?? -0.007) * 100).toFixed(2)}%)`;
      liquidateDirectional = true;
    } else if (botState.lockedFloorReturn !== null && dayReturn <= botState.lockedFloorReturn) {
      botState.haltedForUtcDay = true;
      botState.haltReason = `utc_profit_ratchet_tier${botState.activeRatchetTier}_lock(return=${(dayReturn * 100).toFixed(2)}%<=floor=${(botState.lockedFloorReturn * 100).toFixed(2)}%)`;
      liquidateDirectional = true;
    }
  }

  return {
    utcDay: todayUtc,
    dayOpenEquity: botState.dayOpenEquity,
    dayReturn,
    dayPeakReturn: botState.dayPeakReturn,
    activeRatchetTier: botState.activeRatchetTier,
    lockedFloorReturn: botState.lockedFloorReturn,
    allowNewEntries: !botState.haltedForUtcDay,
    liquidateDirectional,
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

    if (liquidateDirectional) {
      stopExits.push({
        symbol,
        qty: pos.qty,
        qtyText: pos.qtyText,
        reason: haltReason || 'utc_daily_guard_flatten',
      });
      continue;
    }

    const contract = contractsBySymbol.get(symbol);
    const currentMark = contract?.book?.bestBid ?? pos.markPrice;
    const meta = botState.positionsMeta?.[symbol] ?? {};
    const costRef = Number(meta.entryPrice || pos.avgCost || 0);
    if (!(currentMark > 0) || !(costRef > 0)) continue;

    // Update trailing high-water mark bid for directional profit protection
    const prevPeak = Number(meta.peakBid || costRef);
    const peakBid = Math.max(prevPeak, currentMark);
    if (botState.positionsMeta && botState.positionsMeta[symbol]) {
      botState.positionsMeta[symbol].peakBid = peakBid;
    }

    const movePct = (currentMark - costRef) / costRef;
    const peakGainPct = (peakBid - costRef) / costRef;
    const drawdownFromPeak = peakBid > 0 ? (currentMark - peakBid) / peakBid : 0;

    if (movePct <= stopThreshold) {
      stopExits.push({
        symbol,
        qty: pos.qty,
        qtyText: pos.qtyText,
        reason: `position_stop_loss(move=${(movePct * 100).toFixed(2)}%<=${(stopThreshold * 100).toFixed(1)}%)`,
      });
    } else if (peakGainPct >= 0.055 && drawdownFromPeak <= -0.032) {
      stopExits.push({
        symbol,
        qty: pos.qty,
        qtyText: pos.qtyText,
        reason: `position_trailing_profit_stop(peak=+${(peakGainPct * 100).toFixed(2)}%,retrace=${(drawdownFromPeak * 100).toFixed(2)}%)`,
      });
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
  contractsBySymbol,
  allowNewEntries = true,
  config = DEFAULT_RISK_CONFIG,
}) {
  if (!allowNewEntries || !(equity > 0) || !(cash > 0)) {
    return { approvedOrders: [], remainingDeployableCash: 0, activeEventsCount: 0 };
  }

  const minCashReserve = equity * (config.minCashBufferFrac ?? DEFAULT_RISK_CONFIG.minCashBufferFrac);
  let deployableCash = Math.max(0, cash - minCashReserve);
  const maxPerContractUsd = equity * (config.maxContractFrac ?? DEFAULT_RISK_CONFIG.maxContractFrac);
  const maxEvents = config.maxConcurrentEvents ?? DEFAULT_RISK_CONFIG.maxConcurrentEvents;
  const minOrderUsd = config.minOrderNotionalUsd ?? DEFAULT_RISK_CONFIG.minOrderNotionalUsd;

  // Count currently held uncorrelated events
  const activeCorrelationGroups = new Set();
  for (const [symbol, pos] of positionsBySymbol.entries()) {
    if (!(pos.qty > 0) || isProtectedBindOrder(pos)) continue;
    const c = contractsBySymbol.get(symbol);
    const split = splitPredictionSymbol(symbol);
    activeCorrelationGroups.add(c?.correlationGroupId || pos.eventId || split?.marketKey || symbol);
  }

  const approvedOrders = [];

  for (const sig of rankedSignals) {
    const isAlreadyHeldGroup = activeCorrelationGroups.has(sig.correlationGroupId);
    if (!isAlreadyHeldGroup && activeCorrelationGroups.size >= maxEvents) {
      continue;
    }

    if (sig.pillar === 'A_COMPLEMENT_ARB') {
      if (isAlreadyHeldGroup) continue;
      if (sig.totalCostUsd > deployableCash) {
        const scale = deployableCash / sig.totalCostUsd;
        const yesC = contractsBySymbol.get(sig.yesSymbol);
        const noC = contractsBySymbol.get(sig.noSymbol);
        const step = Math.max(yesC?.qtyIncrement ?? 0.01, noC?.qtyIncrement ?? 0.01);
        const minQty = Math.max(yesC?.minQty ?? 5, noC?.minQty ?? 5);
        const scaledShares = Math.floor((sig.shares * scale * 0.98) / step) * step;
        const scaledCost = scaledShares * sig.combinedVwap;
        if (!(scaledShares >= minQty) || scaledCost < minOrderUsd || scaledCost > deployableCash) {
          continue;
        }
        approvedOrders.push(
          {
            pillar: sig.pillar,
            symbol: sig.yesSymbol,
            side: 'buy',
            qty: scaledShares.toFixed(2),
            estimatedUsd: scaledShares * (yesC?.book?.bestAsk ?? 0.5),
            entryPriceRef: yesC?.book?.bestAsk ?? 0.5,
            rationale: sig.rationale,
          },
          {
            pillar: sig.pillar,
            symbol: sig.noSymbol,
            side: 'buy',
            qty: scaledShares.toFixed(2),
            estimatedUsd: scaledShares * (noC?.book?.bestAsk ?? 0.5),
            entryPriceRef: noC?.book?.bestAsk ?? 0.5,
            rationale: sig.rationale,
          },
        );
        deployableCash -= scaledCost;
        activeCorrelationGroups.add(sig.correlationGroupId);
      } else {
        const yesC = contractsBySymbol.get(sig.yesSymbol);
        const noC = contractsBySymbol.get(sig.noSymbol);
        approvedOrders.push(
          {
            pillar: sig.pillar,
            symbol: sig.yesSymbol,
            side: 'buy',
            qty: sig.shares.toFixed(2),
            estimatedUsd: sig.yesCostUsd,
            entryPriceRef: yesC?.book?.bestAsk ?? 0.5,
            rationale: sig.rationale,
          },
          {
            pillar: sig.pillar,
            symbol: sig.noSymbol,
            side: 'buy',
            qty: sig.shares.toFixed(2),
            estimatedUsd: sig.noCostUsd,
            entryPriceRef: noC?.book?.bestAsk ?? 0.5,
            rationale: sig.rationale,
          },
        );
        deployableCash -= sig.totalCostUsd;
        activeCorrelationGroups.add(sig.correlationGroupId);
      }
      continue;
    }

    // Directional Pillar B or Pillar C entry
    const contract = contractsBySymbol.get(sig.symbol);
    if (!contract) continue;
    const heldPos = positionsBySymbol.get(sig.symbol);
    if (isAlreadyHeldGroup && !heldPos) {
      // Another leg in the same correlation group is already open; skip correlated stacking
      continue;
    }

    const existingValue = (heldPos?.qty ?? 0) * contract.book.mid;
    const roomOnContract = Math.max(0, maxPerContractUsd - existingValue);
    const allocUsd = Math.min(sig.targetUsd, roomOnContract, deployableCash);
    if (allocUsd < minOrderUsd) continue;

    const rawShares = allocUsd / contract.book.bestAsk;
    const roundedShares = Math.floor(rawShares / contract.qtyIncrement) * contract.qtyIncrement;
    if (!(roundedShares >= contract.minQty)) continue;

    const finalEstUsd = roundedShares * contract.book.bestAsk;
    if (finalEstUsd < minOrderUsd || finalEstUsd > deployableCash) continue;

    approvedOrders.push({
      pillar: sig.pillar,
      symbol: sig.symbol,
      side: 'buy',
      qty: roundedShares.toFixed(2),
      estimatedUsd: finalEstUsd,
      entryPriceRef: sig.expectedVwap,
      rationale: sig.rationale,
    });
    deployableCash -= finalEstUsd;
    activeCorrelationGroups.add(sig.correlationGroupId);
  }

  return {
    approvedOrders,
    remainingDeployableCash: deployableCash,
    activeEventsCount: activeCorrelationGroups.size,
  };
}
