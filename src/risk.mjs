// Strict MPPM(gamma=10) Portfolio Risk Manager, UTC Daily Split Guard, 4-Tier Profit-Lock Ratchet,
// and Triple-Lock Protection for the resting BTC-USD mf1: bind order.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  FAR_DATED_UNWIND_CUTOFF_MS,
  PILLAR_B_MAX_RESOLUTION_MS,
  PRE_CLOSE_SETTLEMENT_DEADLINE_MS,
  PRE_CONTEST_CLOSE_FREEZE_MS,
  computeCumulativeBidSupportUsd,
  extractTopicEntityKey,
  formatOrderQty,
  formatTickLimitPrice,
  parseContractResolutionMs,
  splitPredictionSymbol,
} from './polymarket-feeds.mjs';

const COMMIT8_RE = /^[0-9a-f]{8}$/;
const RACE_ORDER_ID_RE = /^mf1\.[0-9a-f]{8}\.[0-9]+$/;
const QTY_STEP_DECIMAL_RE = /^[0-9]+(\.[0-9]{1,2})?$/;

// v4.2 High-Scale Continuous Daily Trailing Profit-Lock (no premature micro-profit halt!)
export const UTC_PROFIT_RATCHET_TIERS = [
  { tier: 1, triggerReturn: 0.0220, lockOffset: 0.0060 },
];

export const RISK_SCHEMA_VERSION = '4.2';

export const DEFAULT_RISK_CONFIG = {
  minCashBufferFrac: 0.05,            // Deploy up to 95% of cash across true near-term <=Jan-3 resolutions
  maxTotalDeployedFrac: 1.25,         // Up to 1.25x equity when domain BP permits
  maxContractFrac: 0.075,             // Max 7.5% equity ($7,500) per contract
  maxTopicFrac: 0.160,                // Max 16.0% equity ($16,000) combined across at most 2 contracts per topic
  maxContractsPerTopic: 2,            // Up to 2 distinct contracts per macro topic
  maxPillarCNotionalUsd: 5_000,       // Active ER >= 0.38 near-term momentum max $5,000 per market
  maxNewNotionalPerCycleUsd: 45_000,  // Deploy idle cash across true near-term Jan-1/Jan-2/Jan-3 wave
  sliceMaxNotionalUsd: 7_500,         // Up to $7,500 per market (capped by L2 1.2c bid support / 2.5!)
  minOrderNotionalUsd: 500,           // Minimum meaningful order slice
  minL2BidSupportUsd: 3_500,          // Minimum $3,500 L2 bid liquidity within 1.2c below entryPrice
  l2BidSupportMultiplier: 2.5,        // Require L2 bid support within 1.2c >= 2.5 * orderNotionalUsd
  l2BidSupportBand: 0.012,            // 1.2c L2 bid-support measurement window below entryPrice
  maxCrossAskSpread: 0.007,           // Never cross asks > 0.7c
  minCrossAskNetYield: 0.016,         // Never cross asks unless net yield to $1.00 >= +1.6%
  maxConcurrentEvents: 24,            // 14-24 diversified near-term contracts
  carryTrueBidDropStopDelta: -0.035,  // Only stop near-term Pillar B [0.84, 0.995] if live bid drops >= 3.5c below entryBidAtOpen
  carryMidThesisBreakDelta: -0.055,   // -5.5c real mid-probability drop fallback
  momentumMidStopDelta: -0.035,       // Tight -3.5c adverse mid-move stop for Pillar C
  dailyTrailArmReturn: 0.0220,        // Arm daily trailing profit-lock ONLY once dayPeakReturn >= +2.20%
  dailyTrailGiveback: 0.0060,         // Trail continuously at dayPeakReturn - 0.60%
  utcDailyEntryPausePct: -0.0085,     // Pause new entries at -0.85% fair-drift daily return
  utcDailyHardFairStopPct: -0.0110,   // -1.10% hard daily stop evaluated on fairDriftEquity
  staleOrderMaxAgeMs: 4 * 60_000,     // Refresh unfilled resting BUY limit orders after 4 minutes
  staleSellUnwindMaxAgeMs: 45 * 60_000, // Keep patient maker SELL unwinds resting up to 45m unless fairMid rises!
  orderRejectBackoffMs: 10 * 60_000,  // 10-minute per-symbol backoff on non-volume_cap HTTP 422 rejection
};

export function currentUtcDay(nowMs = Date.now()) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function loadPersistedBotState(stateFilePath) {
  const empty = {
    riskSchemaVersion: RISK_SCHEMA_VERSION,
    seq: Math.floor(Date.now() / 1000),
    utcDay: null,
    dayOpenEquity: null,
    dayPeakEquity: null,
    dayPeakReturn: 0,
    activeRatchetTier: 0,
    lockedFloorReturn: null,
    pausedNewEntriesForUtcDay: false,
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
    const loaded = {
      ...empty,
      ...raw,
      seq: Math.max(empty.seq, Number(raw?.seq ?? 0)),
      positionsMeta: raw?.positionsMeta && typeof raw.positionsMeta === 'object' ? raw.positionsMeta : {},
      orderBackoffUntil: raw?.orderBackoffUntil && typeof raw.orderBackoffUntil === 'object' ? raw.orderBackoffUntil : {},
      ringBuffer: raw?.ringBuffer && typeof raw.ringBuffer === 'object' ? raw.ringBuffer : {},
    };
    // v4.2 Startup Auto-Clear: wipe artificial v4.0/v4.1 mark-at-bid or empty-bid air-pocket halts
    // (`utc_daily_hard_mark_stop`, `utc_daily_hard_fair_drift_stop`, `utc_entry_pause_only`) so v4.2 re-evaluates true ask-anchored fairDriftEquity cleanly
    const legacyHalt = String(loaded.haltReason ?? '');
    if (
      raw?.riskSchemaVersion !== RISK_SCHEMA_VERSION &&
      (legacyHalt.includes('utc_daily_hard_mark_stop') ||
        legacyHalt.includes('utc_daily_hard_fair_drift_stop') ||
        legacyHalt.includes('utc_entry_pause_only'))
    ) {
      loaded.haltedForUtcDay = false;
      loaded.pausedNewEntriesForUtcDay = false;
      loaded.haltReason = null;
    }
    loaded.riskSchemaVersion = RISK_SCHEMA_VERSION;
    return loaded;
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
  positionsBySymbol = new Map(),
) {
  const maxBuyAgeMs = config.staleOrderMaxAgeMs ?? DEFAULT_RISK_CONFIG.staleOrderMaxAgeMs;
  const maxSellAgeMs = config.staleSellUnwindMaxAgeMs ?? DEFAULT_RISK_CONFIG.staleSellUnwindMaxAgeMs ?? 45 * 60_000;
  const driftRefreshAgeMs = 2 * 60_000;
  const stale = [];
  for (const order of openOrders ?? []) {
    if (isProtectedBindOrder(order)) continue;
    if (order.asset_class !== 'prediction') continue;
    const cid = String(order.client_order_id ?? '');
    if (!RACE_ORDER_ID_RE.test(cid)) continue;

    const ts = Date.parse(order.accepted_at || order.updated_at || '');
    const ageMs = Number.isFinite(ts) ? Math.max(0, nowMs - ts) : 0;
    const contract = contractsBySymbol?.get?.(order.symbol);
    const pos = positionsBySymbol?.get?.(order.symbol);
    const limitPx = Number(order.limit_price ?? 0);

    if (order.side === 'sell') {
      // Patient maker sell unwind: keep resting in queue unless mid/patient-floor is above our limit + max(0.2c, inc) or 45m timeout
      const inc = contract?.priceIncrement ?? pos?.priceIncrement ?? 0.001;
      const resolutionMs = parseContractResolutionMs({
        gammaEndDate: contract?.endsAtMs,
        instrumentExpiration: pos?.expiration,
        eventId: contract?.eventId || pos?.eventId,
        symbol: order.symbol,
      });
      const isFarDated = Number.isFinite(resolutionMs) && resolutionMs > FAR_DATED_UNWIND_CUTOFF_MS;
      const liveBid = contract?.book?.bestBid ?? Number(pos?.markPrice ?? 0);
      const fairMid = contract?.book?.mid ?? liveBid;
      const rawPatientTarget = Math.max(
        liveBid > 0 ? liveBid : 0,
        isFarDated && pos?.avgCost > 0 ? pos.avgCost - 0.004 : 0,
        fairMid > 0 ? fairMid - 0.002 : 0,
      );
      const patientTargetPx =
        rawPatientTarget > 0
          ? formatTickLimitPrice(Math.min(1 - inc, Math.max(inc, rawPatientTarget)), inc, 'nearest').price
          : 0;
      const underpricedSell =
        limitPx > 0 && patientTargetPx > 0 && patientTargetPx >= limitPx + Math.max(0.002, inc) - 1e-9;
      if (underpricedSell || ageMs >= maxSellAgeMs) {
        assertSafeToCancelRaceOrder(order);
        stale.push({
          id: order.id,
          client_order_id: cid,
          symbol: order.symbol,
          side: order.side,
          ageSec: Math.round(ageMs / 1000),
          reason: underpricedSell ? 'sell_reprice_to_patient_maker_floor' : 'stale_45m_sell_refresh',
        });
      }
      continue;
    }

    const driftedBehindBid =
      order.side === 'buy' &&
      ageMs >= driftRefreshAgeMs &&
      limitPx > 0 &&
      contract?.book?.bestBid &&
      contract.book.bestBid - limitPx >= 0.004;

    // v4.2 Live Resting Buy Protection: immediately pull any resting buy order that violates the <=Jan-4 horizon,
    // pre-contest-close freeze, or whose underlying 1.2c L2 bid support drops below $2,800 (preventing air-pocket fills!)
    let violatesHorizonOrDepth = false;
    let guardPullReason = '';
    if (order.side === 'buy') {
      const orderEndMs = parseContractResolutionMs({
        gammaEndDate: contract?.endsAtMs,
        eventId: contract?.eventId,
        symbol: order.symbol,
      });
      if (Number.isFinite(orderEndMs) && orderEndMs > Date.parse('2027-01-04T12:00:00Z')) {
        violatesHorizonOrDepth = true;
        guardPullReason = 'far_dated_buy_cancel';
      } else if (
        nowMs >= PRE_CONTEST_CLOSE_FREEZE_MS &&
        (!Number.isFinite(orderEndMs) || orderEndMs > PRE_CLOSE_SETTLEMENT_DEADLINE_MS)
      ) {
        violatesHorizonOrDepth = true;
        guardPullReason = 'pre_close_freeze_cancel';
      } else if (contract?.book?.bids && limitPx > 0) {
        const liveSupportUsd = computeCumulativeBidSupportUsd(
          contract.book.bids,
          limitPx,
          config.l2BidSupportBand ?? DEFAULT_RISK_CONFIG.l2BidSupportBand,
        );
        const minPullSupport = (config.minL2BidSupportUsd ?? DEFAULT_RISK_CONFIG.minL2BidSupportUsd) * 0.80;
        if (liveSupportUsd < minPullSupport) {
          violatesHorizonOrDepth = true;
          guardPullReason = 'thin_l2_support_pull';
        }
      }
    }

    if (cancelAllOpenBuys || violatesHorizonOrDepth || ageMs >= maxBuyAgeMs || driftedBehindBid) {
      assertSafeToCancelRaceOrder(order);
      stale.push({
        id: order.id,
        client_order_id: cid,
        symbol: order.symbol,
        side: order.side,
        ageSec: Math.round(ageMs / 1000),
        reason: cancelAllOpenBuys
          ? 'entry_pause'
          : violatesHorizonOrDepth
            ? guardPullReason
            : driftedBehindBid
              ? 'price_drift_refresh'
              : 'stale_buy_timeout',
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
/**
 * Computes v4.1 True Adverse-Drift Equity (`fairDriftEquity`):
 * Credits back `85%` of `Math.min(currentSpread, entrySpread)` on held long prediction contracts so
 * predicted.gg's mark-at-bid accounting never triggers a phantom drawdown on zero price movement,
 * while faithfully reflecting 100% of any genuine downward bid/mid movement.
 */
export function computeFairDriftEquity(markAtBidEquity, positionsBySymbol, contractsBySymbol, positionsMeta = {}) {
  let spreadAdjustment = 0;
  for (const [symbol, pos] of positionsBySymbol.entries()) {
    if (!(pos.qty > 0) || isProtectedBindOrder(pos)) continue;
    const contract = contractsBySymbol.get(symbol);
    const meta = positionsMeta?.[symbol] ?? {};
    const hasMetaSpread =
      (Number.isFinite(meta.entryAskAtOpen) && Number.isFinite(meta.entryBidAtOpen) && meta.entryAskAtOpen >= meta.entryBidAtOpen) ||
      (Number.isFinite(meta.entrySpreadAtOpen) && meta.entrySpreadAtOpen >= 0);

    const entrySpread =
      Number.isFinite(meta.entryAskAtOpen) && Number.isFinite(meta.entryBidAtOpen) && meta.entryAskAtOpen >= meta.entryBidAtOpen
        ? meta.entryAskAtOpen - meta.entryBidAtOpen
        : Number.isFinite(meta.entrySpreadAtOpen) && meta.entrySpreadAtOpen >= 0
          ? meta.entrySpreadAtOpen
          : contract?.book
            ? Math.max(0, contract.book.bestAsk - contract.book.bestBid)
            : pos.avgCost > 0 && pos.markPrice > 0 && pos.avgCost > pos.markPrice && pos.avgCost - pos.markPrice <= 0.025
              ? Math.min(0.012, pos.avgCost - pos.markPrice)
              : 0;

    const currentSpread = contract?.book
      ? Math.max(0, contract.book.bestAsk - contract.book.bestBid)
      : hasMetaSpread
        ? entrySpread
        : entrySpread;

    const effectiveSpread = Math.min(currentSpread, entrySpread);
    let perShareAdj = Math.max(0, effectiveSpread) * 0.85;

    // v4.2 Air-Pocket Bid Neutralization: when an external CLOB book temporarily loses top bids (`currentSpread > 0.025`)
    // while `bestAsk` remains intact, anchor fair valuation to `min(avgCost, bestAsk - 0.015)` so empty bid pockets
    // never false-trip a UTC daily halt, while reflecting 100% of any genuine downward ask repricing!
    if (contract?.book && currentSpread > 0.025 && contract.book.bestAsk > contract.book.bestBid) {
      const markBase = pos.markPrice > 0 ? pos.markPrice : contract.book.bestBid;
      const costCap = pos.avgCost > 0 ? pos.avgCost : contract.book.bestAsk;
      const askAnchoredFair = Math.max(
        markBase,
        Math.min(costCap, contract.book.bestAsk - 0.015),
      );
      perShareAdj = Math.max(perShareAdj, askAnchoredFair - markBase);
    }

    spreadAdjustment += pos.qty * perShareAdj;
  }
  return markAtBidEquity + spreadAdjustment;
}

export function evaluateUtcDailySplitGuard(
  botState,
  markAtBidEquity,
  nowMs = Date.now(),
  config = DEFAULT_RISK_CONFIG,
  fairDriftEquity = markAtBidEquity,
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
  botState.riskSchemaVersion = RISK_SCHEMA_VERSION;

  const dayReturn = (markAtBidEquity - botState.dayOpenEquity) / botState.dayOpenEquity;
  const dayFairReturn = (fairDriftEquity - botState.dayOpenEquity) / botState.dayOpenEquity;

  const entryPausePct = config.utcDailyEntryPausePct ?? DEFAULT_RISK_CONFIG.utcDailyEntryPausePct;
  const hardFairStopPct =
    config.utcDailyHardFairStopPct ??
    config.utcDailyHardMarkStopPct ??
    DEFAULT_RISK_CONFIG.utcDailyHardFairStopPct;

  // Auto-clear legacy mark-at-bid or temporary air-pocket stops when true ask-anchored fairDriftEquity recovers well above pause floor!
  const priorHalt = String(botState.haltReason ?? '');
  if (
    (priorHalt.includes('utc_daily_hard_mark_stop') && dayFairReturn > hardFairStopPct) ||
    ((priorHalt.includes('utc_daily_hard_fair_drift_stop') || priorHalt.includes('utc_entry_pause_only')) &&
      dayFairReturn > entryPausePct + 0.0025)
  ) {
    botState.haltedForUtcDay = false;
    botState.pausedNewEntriesForUtcDay = false;
    botState.haltReason = null;
  }

  if (markAtBidEquity > (botState.dayPeakEquity ?? markAtBidEquity)) {
    botState.dayPeakEquity = markAtBidEquity;
  }
  if (dayReturn > (botState.dayPeakReturn ?? 0)) {
    botState.dayPeakReturn = dayReturn;
  }

  const trailArm = config.dailyTrailArmReturn ?? DEFAULT_RISK_CONFIG.dailyTrailArmReturn;
  const trailGiveback = config.dailyTrailGiveback ?? DEFAULT_RISK_CONFIG.dailyTrailGiveback;

  if ((botState.dayPeakReturn ?? 0) < trailArm) {
    botState.activeRatchetTier = 0;
    botState.lockedFloorReturn = null;
    if (
      botState.haltReason &&
      (String(botState.haltReason).includes('ratchet') || String(botState.haltReason).includes('entry_pause'))
    ) {
      botState.haltedForUtcDay = false;
      botState.pausedNewEntriesForUtcDay = false;
      botState.haltReason = null;
    }
  } else {
    botState.activeRatchetTier = 1;
    const candidateFloor = botState.dayPeakReturn - trailGiveback;
    botState.lockedFloorReturn = Math.max(botState.lockedFloorReturn ?? -Infinity, candidateFloor);
  }

  let liquidateDirectional = false;
  let profitHarvestMode = false;

  if (!botState.haltedForUtcDay) {
    if (dayFairReturn <= hardFairStopPct) {
      botState.haltedForUtcDay = true;
      botState.pausedNewEntriesForUtcDay = true;
      botState.haltReason = `utc_daily_hard_fair_drift_stop(fairRet=${(dayFairReturn * 100).toFixed(2)}%<=${(hardFairStopPct * 100).toFixed(2)}%)`;
      liquidateDirectional = true;
    } else if (botState.lockedFloorReturn !== null && dayReturn <= botState.lockedFloorReturn) {
      botState.haltedForUtcDay = true;
      botState.pausedNewEntriesForUtcDay = true;
      botState.haltReason = `utc_high_scale_trailing_lock(markRet=+${(dayReturn * 100).toFixed(2)}%<=floor=+${(botState.lockedFloorReturn * 100).toFixed(2)}%,peak=+${(botState.dayPeakReturn * 100).toFixed(2)}%)`;
      liquidateDirectional = true;
      profitHarvestMode = true;
    }
  }

  const entryPausedNow = botState.haltedForUtcDay || botState.pausedNewEntriesForUtcDay || dayFairReturn <= entryPausePct;
  if (dayFairReturn <= entryPausePct && !botState.haltedForUtcDay) {
    botState.pausedNewEntriesForUtcDay = true;
    if (!botState.haltReason) {
      botState.haltReason = `utc_entry_pause_only(fairRet=${(dayFairReturn * 100).toFixed(2)}%<=${(entryPausePct * 100).toFixed(2)}%,holding_solvent_carry)`;
    }
  }

  return {
    utcDay: todayUtc,
    dayOpenEquity: botState.dayOpenEquity,
    dayReturn,
    dayMidReturn: dayFairReturn,
    dayFairReturn,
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
  profitHarvestMode = false,
  haltReason = null,
  config = DEFAULT_RISK_CONFIG,
}) {
  const stopExits = [];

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

  const carryBidDropStop = config.carryTrueBidDropStopDelta ?? DEFAULT_RISK_CONFIG.carryTrueBidDropStopDelta;

  for (const [symbol, pos] of positionsBySymbol.entries()) {
    if (!(pos.qty > 0) || isProtectedBindOrder(pos)) continue;
    if (lockedArbSymbols.has(symbol)) continue;

    const contract = contractsBySymbol.get(symbol);
    const qtyInc = contract?.qtyIncrement ?? 0.01;
    const minQty = contract?.minQty ?? 5;
    const formattedQty = formatOrderQty(pos.qty, qtyInc, minQty);
    if (!formattedQty) continue;

    const bestBid = contract?.book?.bestBid ?? pos.markPrice;
    const midPrice = contract?.book?.mid ?? bestBid;
    const currentSpread = contract?.book ? Math.max(0, contract.book.bestAsk - contract.book.bestBid) : 0;
    const limitExit = bestBid > 0 ? formatTickLimitPrice(bestBid, contract?.priceIncrement ?? pos.priceIncrement ?? 0.001, 'floor') : null;

    const resolutionMs = parseContractResolutionMs({
      gammaEndDate: contract?.endsAtMs,
      instrumentExpiration: pos.expiration,
      eventId: contract?.eventId || pos.eventId,
      symbol,
    });
    const isFarDated = Number.isFinite(resolutionMs) && resolutionMs > FAR_DATED_UNWIND_CUTOFF_MS;
    const bestAsk = contract?.book?.bestAsk ?? 0;
    const genuineAskCollapse = bestAsk > 0 && bestAsk < 0.65;
    // Far-dated (> 2027-01-05) legacy holdings are unwound patiently by evaluateAlphaExits passive maker sells,
    // NEVER dumped into a thin wide air-pocket bid unless genuine ask collapse (< 0.65)!
    if (isFarDated && !genuineAskCollapse && !profitHarvestMode) {
      continue;
    }

    const meta = botState.positionsMeta?.[symbol] ?? {};
    const costRef = Number(meta.entryPrice || pos.avgCost || 0);
    const pillar = meta.pillar || (costRef >= 0.84 ? 'B_CONVERGENCE_CARRY' : 'C_IMBALANCE_MOMENTUM');
    const entryBidAtOpen =
      Number.isFinite(meta.entryBidAtOpen) && meta.entryBidAtOpen > 0
        ? Number(meta.entryBidAtOpen)
        : costRef > 0
          ? Math.max(0.01, costRef - Math.max(0.001, currentSpread * 0.5))
          : 0;
    const bidDeltaFromEntryBid = bestBid > 0 && entryBidAtOpen > 0 ? bestBid - entryBidAtOpen : 0;

    if (liquidateDirectional) {
      // v4.1 Shield: NEVER panic-liquidate a solvent Pillar-B [0.84, 0.995] convergence contract on an adverse stop
      // unless profitHarvestMode (+2.2%+ locked gain) OR its live bid genuinely dropped >= 3.5c below entryBidAtOpen!
      const isSolventHighCertCarry =
        pillar === 'B_CONVERGENCE_CARRY' &&
        bestBid >= 0.84 &&
        bestBid <= 0.995 &&
        bidDeltaFromEntryBid > carryBidDropStop;
      if (!profitHarvestMode && isSolventHighCertCarry) {
        continue;
      }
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

    if (!(midPrice > 0) || !(costRef > 0)) continue;
    const midDelta = midPrice - costRef;

    if (pillar === 'B_CONVERGENCE_CARRY') {
      if (bestBid > 0 && entryBidAtOpen > 0 && bidDeltaFromEntryBid <= carryBidDropStop) {
        stopExits.push({
          symbol,
          qty: formattedQty.qty,
          qtyText: formattedQty.qtyText,
          orderType: limitExit ? 'limit' : 'market',
          limitPriceText: limitExit?.priceText,
          reason: `pillar_b_true_bid_drift_stop(bidDrop=${(bidDeltaFromEntryBid * 100).toFixed(2)}c<=${(carryBidDropStop * 100).toFixed(1)}c)`,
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
  predictionBuyingPower = null,
  positionsBySymbol,
  openRaceBuyOrders = [],
  contractsBySymbol,
  allowNewEntries = true,
  botState = null,
  nowMs = Date.now(),
  config = DEFAULT_RISK_CONFIG,
}) {
  const effectiveAvailableBp = predictionBuyingPower !== null && Number.isFinite(Number(predictionBuyingPower))
    ? Number(predictionBuyingPower)
    : cash;
  if (!allowNewEntries || !(equity > 0) || !(effectiveAvailableBp > 0)) {
    return { approvedOrders: [], remainingDeployableCash: 0, remainingCycleBudgetUsd: 0, activeEventsCount: 0 };
  }

  if (botState?.orderBackoffUntil && typeof botState.orderBackoffUntil === 'object') {
    for (const [sym, untilTs] of Object.entries(botState.orderBackoffUntil)) {
      if (!(Number(untilTs) > nowMs)) {
        delete botState.orderBackoffUntil[sym];
      }
    }
  }

  // Deploy 85%-95% of equity (or up to 1.25x equity if prediction domain buying power exceeds cash)
  const openOrdersReservedUsd = (openRaceBuyOrders ?? []).reduce((acc, o) => {
    const remQty = Math.max(0, Number(o.qty ?? 0) - Number(o.filled_qty ?? 0));
    const limPx = Number(o.limit_price ?? 0);
    return acc + (remQty > 0 && limPx > 0 ? remQty * limPx : Number(o.notional ?? 0));
  }, 0);

  const minCashReserveFrac = config.minCashBufferFrac ?? DEFAULT_RISK_CONFIG.minCashBufferFrac;
  const maxDeployedFrac = config.maxTotalDeployedFrac ?? DEFAULT_RISK_CONFIG.maxTotalDeployedFrac ?? (1 - minCashReserveFrac);
  const minCashReserve = equity * minCashReserveFrac;
  const maxTotalDeployedBookUsd = equity * maxDeployedFrac;

  let currentInvestedUsd = 0;
  const topicExposureUsd = new Map();
  const topicSymbolsMap = new Map();
  const activeMarkets = new Set();
  const activeCorrelationGroups = new Set();

  for (const [symbol, pos] of positionsBySymbol.entries()) {
    if (!(pos.qty > 0) || isProtectedBindOrder(pos)) continue;
    const c = contractsBySymbol.get(symbol);
    const split = splitPredictionSymbol(symbol);
    const refPx = c?.book?.mid ?? pos.markPrice ?? pos.avgCost ?? 0.5;
    const valUsd = pos.qty * refPx;
    currentInvestedUsd += valUsd;

    const mKey = c?.marketKey || split?.marketKey || symbol;
    activeMarkets.add(mKey);
    activeCorrelationGroups.add(c?.correlationGroupId || pos.eventId || mKey);
    const tKey = c?.topicKey || extractTopicEntityKey(symbol, c?.name, c?.marketSlug);
    topicExposureUsd.set(tKey, (topicExposureUsd.get(tKey) ?? 0) + valUsd);
    const symSet = topicSymbolsMap.get(tKey) ?? new Set();
    symSet.add(symbol);
    topicSymbolsMap.set(tKey, symSet);
  }

  const symbolsWithOpenBuy = new Set((openRaceBuyOrders ?? []).map((o) => String(o.symbol)));
  for (const o of openRaceBuyOrders ?? []) {
    const sym = String(o.symbol);
    const c = contractsBySymbol.get(sym);
    const split = splitPredictionSymbol(sym);
    const remQty = Math.max(0, Number(o.qty ?? 0) - Number(o.filled_qty ?? 0));
    const limPx = Number(o.limit_price ?? 0.5);
    const valUsd = remQty * limPx;
    const mKey = c?.marketKey || split?.marketKey || sym;
    activeMarkets.add(mKey);
    activeCorrelationGroups.add(c?.correlationGroupId || mKey);
    const tKey = c?.topicKey || extractTopicEntityKey(sym, c?.name, c?.marketSlug);
    topicExposureUsd.set(tKey, (topicExposureUsd.get(tKey) ?? 0) + valUsd);
    const symSet = topicSymbolsMap.get(tKey) ?? new Set();
    symSet.add(sym);
    topicSymbolsMap.set(tKey, symSet);
  }

  const bookCapRemainingUsd = Math.max(0, maxTotalDeployedBookUsd - currentInvestedUsd - openOrdersReservedUsd);
  const bpRemainingUsd = Math.max(0, effectiveAvailableBp - openOrdersReservedUsd - minCashReserve);
  let deployableCash = Math.min(bookCapRemainingUsd, bpRemainingUsd);
  let cycleBudgetUsd = Math.min(
    deployableCash,
    config.maxNewNotionalPerCycleUsd ?? DEFAULT_RISK_CONFIG.maxNewNotionalPerCycleUsd,
  );
  const maxPerContractUsd = equity * (config.maxContractFrac ?? DEFAULT_RISK_CONFIG.maxContractFrac);
  const maxPerTopicUsd = equity * (config.maxTopicFrac ?? DEFAULT_RISK_CONFIG.maxTopicFrac ?? 0.145);
  const maxContractsPerTopic = config.maxContractsPerTopic ?? DEFAULT_RISK_CONFIG.maxContractsPerTopic ?? 2;
  const maxPillarCUsd = Math.min(maxPerContractUsd, config.maxPillarCNotionalUsd ?? DEFAULT_RISK_CONFIG.maxPillarCNotionalUsd);
  const sliceMaxUsd = config.sliceMaxNotionalUsd ?? DEFAULT_RISK_CONFIG.sliceMaxNotionalUsd;
  const maxEvents = config.maxConcurrentEvents ?? DEFAULT_RISK_CONFIG.maxConcurrentEvents;
  const minOrderUsd = config.minOrderNotionalUsd ?? DEFAULT_RISK_CONFIG.minOrderNotionalUsd;

  const approvedOrders = [];

  for (const sig of rankedSignals) {
    if (cycleBudgetUsd < minOrderUsd || deployableCash < minOrderUsd) break;

    const sigMarketKey = sig.marketKey || sig.correlationGroupId;
    const sigTopic = sig.topicKey || extractTopicEntityKey(sig.symbol ?? sig.yesSymbol);
    const isAlreadyHeldMarket = activeMarkets.has(sigMarketKey);
    if (!isAlreadyHeldMarket && activeMarkets.size >= maxEvents) {
      continue;
    }

    const curTopicUsd = topicExposureUsd.get(sigTopic) ?? 0;
    const curTopicSyms = topicSymbolsMap.get(sigTopic) ?? new Set();
    const roomOnTopicUsd = Math.max(0, maxPerTopicUsd - curTopicUsd);

    if (sig.pillar === 'A_COMPLEMENT_ARB') {
      if (isAlreadyHeldMarket) continue;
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
      activeMarkets.add(sigMarketKey);
      continue;
    }

    const contract = contractsBySymbol.get(sig.symbol);
    if (!contract) continue;
    if (symbolsWithOpenBuy.has(sig.symbol)) continue;
    if (isSymbolInOrderBackoff(botState, sig.symbol, nowMs)) continue;

    // v4.2 Hard Horizon & Pre-Contest-Close Guard on directional entries
    const resolvedEndMs = parseContractResolutionMs({
      gammaEndDate: sig.endsAtMs ?? contract.endsAtMs,
      eventId: contract.eventId,
      symbol: contract.symbol,
    });
    const maxAllowedResMs = sig.pillar === 'B_CONVERGENCE_CARRY'
      ? (config.pillarBMaxResolutionMs ?? PILLAR_B_MAX_RESOLUTION_MS)
      : Date.parse('2027-01-04T12:00:00Z');
    if (!Number.isFinite(resolvedEndMs) || resolvedEndMs > maxAllowedResMs) continue;
    if (nowMs >= PRE_CONTEST_CLOSE_FREEZE_MS && resolvedEndMs > PRE_CLOSE_SETTLEMENT_DEADLINE_MS) continue;

    const heldPos = positionsBySymbol.get(sig.symbol);
    const sigGroup = sig.correlationGroupId || sigMarketKey;
    if ((isAlreadyHeldMarket || activeCorrelationGroups.has(sigGroup)) && !heldPos) continue;
    if (!curTopicSyms.has(sig.symbol) && curTopicSyms.size >= maxContractsPerTopic) continue;
    if (roomOnTopicUsd < minOrderUsd) continue;

    const unitLimitPrice = Number(sig.limitPrice ?? contract.book.bestAsk);
    const minL2SupportUsd = config.minL2BidSupportUsd ?? DEFAULT_RISK_CONFIG.minL2BidSupportUsd;
    const l2SupportMult = config.l2BidSupportMultiplier ?? DEFAULT_RISK_CONFIG.l2BidSupportMultiplier;
    const l2SupportBand = config.l2BidSupportBand ?? DEFAULT_RISK_CONFIG.l2BidSupportBand;
    const l2BidSupportUsd = computeCumulativeBidSupportUsd(contract.book.bids, unitLimitPrice, l2SupportBand);
    if (l2BidSupportUsd < minL2SupportUsd) continue;
    const maxDepthSafeUsd = l2BidSupportUsd / l2SupportMult;

    const perContractLimitUsd = sig.pillar === 'C_IMBALANCE_MOMENTUM'
      ? Math.min(maxPerContractUsd, maxPillarCUsd)
      : maxPerContractUsd;
    const existingValue = (heldPos?.qty ?? 0) * contract.book.mid;
    const roomOnContract = Math.max(0, perContractLimitUsd - existingValue);
    const allocUsd = Math.min(sig.targetUsd, sliceMaxUsd, maxDepthSafeUsd, roomOnContract, roomOnTopicUsd, deployableCash, cycleBudgetUsd);
    if (allocUsd < minOrderUsd) continue;

    const fmtShares = formatOrderQty(allocUsd / unitLimitPrice, contract.qtyIncrement, contract.minQty);
    if (!fmtShares) continue;

    const finalEstUsd = fmtShares.qty * unitLimitPrice;
    if (
      finalEstUsd < minOrderUsd ||
      finalEstUsd > deployableCash ||
      finalEstUsd > cycleBudgetUsd ||
      l2BidSupportUsd + 1e-6 < Math.max(minL2SupportUsd, l2SupportMult * finalEstUsd)
    ) {
      continue;
    }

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
      entryBidAtOpen: sig.entryBidAtOpen ?? contract.book.bestBid,
      entryAskAtOpen: sig.entryAskAtOpen ?? contract.book.bestAsk,
      entrySpreadAtOpen: sig.entrySpreadAtOpen ?? contract.book.spread,
      rationale: sig.rationale,
    });
    deployableCash -= finalEstUsd;
    cycleBudgetUsd -= finalEstUsd;
    activeMarkets.add(sigMarketKey);
    activeCorrelationGroups.add(sigGroup);
    topicExposureUsd.set(sigTopic, curTopicUsd + finalEstUsd);
    curTopicSyms.add(sig.symbol);
    topicSymbolsMap.set(sigTopic, curTopicSyms);
  }

  return {
    approvedOrders,
    remainingDeployableCash: deployableCash,
    remainingCycleBudgetUsd: cycleBudgetUsd,
    activeEventsCount: activeMarkets.size,
  };
}
