// Three-Pillar Bayesian Prediction Market Full-Capital Resolution & Catalyst Engine v4.0 (MPPM >= 4.0+ Target).
// Pillar A: Binary Complement & Multi-Outcome Sum Dislocation Arbitrage (YES + NO < 0.992 / neg-risk sum < 0.988)
// Pillar B: Imminent <=72h Dec-31/Jan-1/Jan-2 High-Certainty Convergence ([0.82, 0.988], spread <= 2.5c, +1.5%..+21% yield)
//           + Liquid Near-Term Catalyst Convergence ([0.88, 0.986], spread <= 1.0c)
// Pillar C: Active Microstructure Trend Breakouts (ER >= 0.38 on [0.55, 0.88]) & >= 0.994 Converged Capital Recycling

import {
  RACE_IN_WINDOW_RESOLUTION_CUTOFF_MS,
  computeInsideSpreadMakerBuy,
  computePassiveMakerGtcBuy,
  estimateSharesFill,
  extractTopicEntityKey,
  formatOrderQty,
  formatTickLimitPrice,
  maxBuyUsdWithinSlippage,
} from './polymarket-feeds.mjs';

const GAMMA_RISK_AVERSION = 10;

function clamp(val, lo, hi) {
  return Math.max(lo, Math.min(hi, val));
}

/**
 * Bayesian log-odds posterior probability update from multi-level CLOB microstructure & drift.
 * Shrinks evidence aggressively when bid-ask spread is wider to prevent false-positive entries.
 */
export function computeBayesianPosterior(contract) {
  const { book, drift } = contract;
  const pPrior = clamp(book.mid, 0.01, 0.99);
  const priorLogOdds = Math.log(pPrior / (1 - pPrior));

  const spreadPenalty = 1 / (1 + (book.spread / 0.015) ** 2);
  const logDepthRatio = Math.log(clamp(book.depthRatio, 0.25, 6.0));
  const microSignal = (book.microprice - book.mid) / Math.max(0.001, book.spread);
  const driftSignal = clamp((drift?.shortDrift ?? 0) * 18 + (drift?.hourlyDrift ?? 0) * 8, -0.50, 0.50);

  const logLikelihoodRatio = spreadPenalty * (
    0.24 * logDepthRatio +
    0.18 * clamp(microSignal, -1, 1) +
    0.38 * driftSignal
  );

  const postLogOdds = priorLogOdds + logLikelihoodRatio;
  const posteriorProb = 1 / (1 + Math.exp(-postLogOdds));
  const bernoulliVar = Math.max(0.012, posteriorProb * (1 - posteriorProb));
  const expectedEdge = posteriorProb - book.bestAsk;

  // Certainty-equivalent MPPM(gamma=10) utility score: E[r] - 0.5 * gamma * sigma^2
  const returnMean = expectedEdge / book.bestAsk;
  const horizonSigma = Math.sqrt(bernoulliVar) * 0.11;
  const mppmUtility = returnMean - 0.5 * GAMMA_RISK_AVERSION * (horizonSigma ** 2);

  return {
    priorProb: pPrior,
    posteriorProb,
    bernoulliVar,
    expectedEdge,
    mppmUtility,
  };
}

/**
 * Pillar A — Binary Complement Arbitrage:
 * Whenever ask(YES) + ask(NO) <= 0.990 with executable depth on both legs, buy equal share quantities Q
 * of YES and NO to lock a deterministic $1.00 settlement payout (zero directional variance).
 */
export function evaluateComplementArb(pair, equity, config = {}) {
  const maxCombinedAsk = config.arbMaxCombinedAsk ?? 0.992;
  const maxCombinedVwap = config.arbMaxCombinedVwap ?? 0.994;
  const maxLegSpread = config.arbMaxLegSpread ?? 0.020;
  const maxLegFrac = config.maxContractFrac ?? 0.075;
  const sliceMaxUsd = config.sliceMaxNotionalUsd ?? 5_000;

  const { yes, no } = pair;
  if (!yes || !no) return null;
  if (yes.book.spread > maxLegSpread || no.book.spread > maxLegSpread) return null;

  const combinedAsk = yes.book.bestAsk + no.book.bestAsk;
  if (combinedAsk > maxCombinedAsk) return null;

  const maxLegUsd = Math.min(equity * maxLegFrac, sliceMaxUsd);
  const maxSharesByEquity = Math.min(
    maxLegUsd / yes.book.bestAsk,
    maxLegUsd / no.book.bestAsk,
  );
  const maxSharesByDepth = Math.min(
    yes.book.askDepthNearShares * 0.65,
    no.book.askDepthNearShares * 0.65,
  );
  const step = Math.max(yes.qtyIncrement, no.qtyIncrement, 0.01);
  const minShares = Math.max(yes.minQty, no.minQty, 5);
  const formattedQty = formatOrderQty(Math.min(maxSharesByEquity, maxSharesByDepth), step, minShares);
  if (!formattedQty) return null;
  const targetShares = formattedQty.qty;

  const yesFill = estimateSharesFill(yes.book.asks, targetShares);
  const noFill = estimateSharesFill(no.book.asks, targetShares);
  if (!yesFill.fullFill || !noFill.fullFill) return null;

  const combinedVwap = yesFill.vwapPrice + noFill.vwapPrice;
  if (combinedVwap > maxCombinedVwap) return null;

  const lockedEdgePerShare = 1.0 - combinedVwap;
  const totalCostUsd = yesFill.filledUsd + noFill.filledUsd;
  if (totalCostUsd < 50) return null;

  const lockedReturnPct = lockedEdgePerShare / combinedVwap;
  const yesLimit = formatTickLimitPrice(yesFill.worstPrice, yes.priceIncrement, 'ceil');
  const noLimit = formatTickLimitPrice(noFill.worstPrice, no.priceIncrement, 'ceil');
  if (yesLimit.price + noLimit.price > maxCombinedVwap + 1e-6) return null;

  return {
    pillar: 'A_COMPLEMENT_ARB',
    executionStyle: 'CROSS_ASK_LIMIT',
    marketKey: pair.marketKey,
    eventId: pair.eventId,
    correlationGroupId: pair.correlationGroupId,
    topicKey: pair.topicKey || yes.topicKey || extractTopicEntityKey(yes.symbol, yes.name, yes.marketSlug),
    shares: formattedQty.qty,
    sharesText: formattedQty.qtyText,
    yesSymbol: yes.symbol,
    noSymbol: no.symbol,
    yesLimitPriceText: yesLimit.priceText,
    noLimitPriceText: noLimit.priceText,
    yesCostUsd: yesFill.filledUsd,
    noCostUsd: noFill.filledUsd,
    totalCostUsd,
    combinedAsk,
    combinedVwap,
    lockedReturnPct,
    score: 12 + lockedReturnPct * 100,
    rationale: `arb askSum=${combinedAsk.toFixed(4)} vwapSum=${combinedVwap.toFixed(4)} locked=+${(lockedReturnPct * 100).toFixed(2)}%`,
  };
}

/**
 * Pillar B — High-Probability Near-Term Convergence Carry:
 * Scans BOTH YES and NO contracts in [0.87, 0.975] with tight spread (<= 0.015),
 * positive CLOB bid-depth support, non-negative drift, and low Bernoulli tail variance.
 */
/**
 * Pillar A2 — Multi-Outcome Neg-Risk Event Sum Dislocation Arbitrage:
 * When >= 3 active YES outcomes in the same neg_risk_group_id sum to < 0.988 across executable asks,
 * buying equal shares across all outcomes locks a $1.00 exhaustive group payout.
 */
export function evaluateMultiOutcomeDislocations(contracts, equity, config = {}) {
  const groups = new Map();
  for (const c of contracts) {
    if (c.side !== 'YES' || !c.correlationGroupId || !String(c.correlationGroupId).startsWith('0x')) continue;
    const list = groups.get(c.correlationGroupId) ?? [];
    list.push(c);
    groups.set(c.correlationGroupId, list);
  }
  const arbs = [];
  const maxLegUsd = Math.min(equity * (config.maxContractFrac ?? 0.075), 3_500);
  for (const [groupId, legs] of groups.entries()) {
    if (legs.length < 3) continue;
    const askSum = legs.reduce((s, l) => s + l.book.bestAsk, 0);
    if (askSum >= 0.988 || askSum < 0.75) continue;
    const minShares = Math.max(...legs.map((l) => l.minQty), 5);
    const maxByDepth = Math.min(...legs.map((l) => l.book.askDepthNearShares * 0.5));
    const maxByBudget = maxLegUsd / Math.max(...legs.map((l) => l.book.bestAsk));
    const step = Math.max(...legs.map((l) => l.qtyIncrement), 0.01);
    const fmt = formatOrderQty(Math.min(maxByDepth, maxByBudget), step, minShares);
    if (!fmt) continue;
    arbs.push({
      pillar: 'A_MULTI_OUTCOME_ARB',
      correlationGroupId: groupId,
      legs,
      shares: fmt.qty,
      sharesText: fmt.qtyText,
      askSum,
      lockedReturnPct: (1.0 - askSum) / askSum,
    });
  }
  return arbs;
}

export function evaluateConvergenceCarry(contract, equity, config = {}) {
  const resolvesInWindow = Boolean(
    contract.resolvesInWindow ??
      (Number.isFinite(contract.endsAtMs) && contract.endsAtMs <= RACE_IN_WINDOW_RESOLUTION_CUTOFF_MS) ??
      contract.daysToEnd <= 3.25,
  );
  const imminent72h = resolvesInWindow || contract.daysToEnd <= 3.25;

  const minPrice = imminent72h ? (config.carryImminentMinPrice ?? 0.82) : (config.carrySecondaryMinPrice ?? 0.84);
  const maxPrice = imminent72h ? (config.carryImminentMaxPrice ?? 0.994) : (config.carryMaxPrice ?? 0.986);
  const maxSpread = imminent72h ? (config.carryMaxSpread ?? 0.030) : (config.carrySecondaryMaxSpread ?? 0.030);
  const maxCrossAskSpread = config.maxCrossAskSpread ?? 0.007;
  const minCrossAskNetYield = config.minCrossAskNetYield ?? 0.016;
  const minVolume24h = config.carryMinVolume24h ?? 10_000;
  const minNearBidUsd = config.carryMinNearBidUsd ?? 1_500;
  const sliceMaxUsd = config.sliceMaxNotionalUsd ?? 7_500;
  const maxContractFrac = config.maxContractFrac ?? 0.075;
  const minSliceUsd = config.minOrderNotionalUsd ?? 500;

  const { book, drift } = contract;
  if (book.bestBid < minPrice - 0.005) return null;
  if (book.spread > maxSpread + 1e-9) return null;
  if (book.bidDepthNearUsd < minNearBidUsd) return null;
  if (contract.volume24hr < minVolume24h) return null;

  const shortDrift = drift?.shortDrift ?? 0;
  const hourlyDrift = drift?.hourlyDrift ?? 0;
  const dailyDrift = drift?.dailyDrift ?? 0;

  // Require zero/bounded adverse momentum; allow 45d..115d ONLY on active upward catalyst or ultra-tight <=0.3c passive maker
  if (shortDrift < -0.0045 || hourlyDrift < -0.006) return null;
  if (!imminent72h) {
    if (contract.daysToEnd > 115) return null;
    if (contract.daysToEnd > 45 && !(hourlyDrift >= 0.002 || book.spread <= 0.003)) return null;
  }
  if (book.bestBid < 0.89 && (hourlyDrift < 0 || dailyDrift < -0.020)) return null;

  const hasSolidBidSupport =
    book.depthRatio >= 0.45 ||
    book.bidDepthNearUsd >= (imminent72h ? 2_500 : 8_000);
  if (!hasSolidBidSupport) return null;

  // v4.1 Iron Rule: ONLY cross the ask immediately when spread <= 0.007 (0.7c) AND net yield to $1.00 >= +1.6%!
  // Whenever 0.007 < spread <= 0.030 (or tight low-yield >0.984 books), post passive maker GTC buy at bid + 0.001 (<= 0.1c mark shock!)
  const netYieldFromAsk = (1.0 - book.bestAsk) / book.bestAsk;
  const tightSlipUsd = maxBuyUsdWithinSlippage(book.asks, 0.002);
  const canTakeTightHighYieldAsk =
    book.spread <= maxCrossAskSpread + 1e-9 &&
    netYieldFromAsk >= minCrossAskNetYield - 1e-9 &&
    book.bestAsk >= minPrice &&
    book.bestAsk <= maxPrice &&
    tightSlipUsd >= minSliceUsd &&
    (imminent72h || book.spread <= 0.003 + 1e-9);

  const quoteObj = canTakeTightHighYieldAsk
    ? formatTickLimitPrice(book.bestAsk, contract.priceIncrement, 'nearest')
    : computePassiveMakerGtcBuy(book.bestBid, book.bestAsk, contract.priceIncrement);

  const entryRefPrice = quoteObj.price;
  if (entryRefPrice < minPrice - 1e-9 || entryRefPrice > maxPrice + 1e-9) return null;

  const pullToParYield = (1.0 - entryRefPrice) / entryRefPrice;
  const minYield = imminent72h ? 0.008 : 0.014;
  if (pullToParYield < minYield) return null;

  const bayes = computeBayesianPosterior(contract);
  const effectiveDays = clamp(contract.daysToEnd, 0.5, 45);
  const dailyCarryVelocity = pullToParYield / effectiveDays;
  const timeDecayBoost = 1 / Math.sqrt(effectiveDays);
  const inWindowSettlementBonus = imminent72h ? 6.0 : 0;

  const convictionScale = imminent72h ? 1.0 : 0.80;
  const rawSliceUsd = Math.min(equity * maxContractFrac * convictionScale, sliceMaxUsd);
  const depthCapUsd = canTakeTightHighYieldAsk
    ? Math.min(rawSliceUsd, Math.max(tightSlipUsd, book.askDepthNearUsd * 0.55))
    : Math.max(minSliceUsd + 250, book.bidDepthNearUsd * 0.85);
  const desiredUsd = Math.min(rawSliceUsd, depthCapUsd);
  if (desiredUsd < minSliceUsd) return null;

  const formattedQty = formatOrderQty(desiredUsd / entryRefPrice, contract.qtyIncrement, contract.minQty);
  if (!formattedQty) return null;
  const targetUsd = formattedQty.qty * entryRefPrice;
  if (targetUsd < minSliceUsd) return null;

  const executionStyle = canTakeTightHighYieldAsk ? 'CROSS_TIGHT_HIGH_YIELD_ASK' : 'PASSIVE_MAKER_LIMIT';
  const score =
    2.5 +
    inWindowSettlementBonus +
    dailyCarryVelocity * 180 +
    pullToParYield * 20 +
    timeDecayBoost * 1.4 +
    Math.log10(Math.max(1_000, book.bidDepthNearUsd)) * 0.22 +
    bayes.mppmUtility * 3;

  const topicKey = contract.topicKey || extractTopicEntityKey(contract.symbol, contract.name, contract.marketSlug);

  return {
    pillar: 'B_CONVERGENCE_CARRY',
    executionStyle,
    symbol: contract.symbol,
    side: contract.side,
    marketKey: contract.marketKey,
    eventId: contract.eventId,
    correlationGroupId: contract.correlationGroupId,
    topicKey,
    resolvesInWindow: imminent72h,
    limitPrice: entryRefPrice,
    limitPriceText: quoteObj.priceText,
    entryBidAtOpen: book.bestBid,
    entryAskAtOpen: book.bestAsk,
    entrySpreadAtOpen: book.spread,
    targetUsd,
    targetShares: formattedQty.qty,
    targetSharesText: formattedQty.qtyText,
    expectedVwap: entryRefPrice,
    posteriorProb: bayes.posteriorProb,
    spread: book.spread,
    score,
    rationale: `carry(${canTakeTightHighYieldAsk ? 'tight-ask<=0.7c' : 'passive-maker<=0.1c-shock'}${imminent72h ? ',<=72h-settle' : ''}) px=${quoteObj.priceText} bid=${book.bestBid.toFixed(3)} ask=${book.bestAsk.toFixed(3)} yield=+${(pullToParYield * 100).toFixed(2)}% spr=${book.spread.toFixed(3)} dte=${contract.daysToEnd.toFixed(1)}d topic=${topicKey}`,
  };
}

/**
 * Pillar C — Liquid CLOB Orderbook-Imbalance & Drift Momentum:
 * Enters ultra-liquid contracts in [0.22, 0.87) with spread <= 0.012, 24h volume >= $20k,
 * multi-level CLOB bid/ask depth ratio >= 1.65x, and positive probability repricing drift.
 */
export function evaluateImbalanceMomentum(contract, equity, config = {}) {
  const minPrice = config.momMinPrice ?? 0.55;
  const maxPrice = config.momMaxPrice ?? 0.88;
  const maxSpread = config.momMaxSpread ?? 0.025;
  const maxCrossAskSpread = config.maxCrossAskSpread ?? 0.007;
  const minEfficiencyRatio = config.momMinEfficiencyRatio ?? 0.38;
  const minVolume24h = config.momMinVolume24h ?? 30_000;
  const minNearBidUsd = config.momMinNearBidUsd ?? 1_500;
  const maxPillarCUsd = Math.min(config.maxPillarCNotionalUsd ?? 5_000, equity * (config.maxContractFrac ?? 0.075));
  const minSliceUsd = Math.min(config.minOrderNotionalUsd ?? 500, maxPillarCUsd);

  const { book, drift } = contract;
  if (book.bestAsk < minPrice || book.bestAsk > maxPrice) return null;
  if (book.spread > maxSpread + 1e-9) return null;
  if (book.bidDepthNearUsd < minNearBidUsd) return null;
  if (contract.volume24hr < minVolume24h) return null;
  if (contract.daysToEnd > 60) return null;

  const shortDrift = drift?.shortDrift ?? 0;
  const hourlyDrift = drift?.hourlyDrift ?? 0;
  const dailyDrift = drift?.dailyDrift ?? 0;
  const er = drift?.efficiencyRatio ?? (Math.abs(hourlyDrift) >= 0.008 ? 0.45 : 0);

  if (er < minEfficiencyRatio) return null;
  const positiveBreakout =
    (shortDrift >= 0.002 && hourlyDrift >= 0.004) ||
    (hourlyDrift >= 0.008 && shortDrift >= 0) ||
    (book.depthRatio >= 1.65 && shortDrift >= 0.001 && hourlyDrift >= 0);
  if (!positiveBreakout) return null;
  if (book.depthRatio < 0.35 && book.bidDepthNearUsd < 8_000) return null;

  const bayes = computeBayesianPosterior(contract);
  const netYieldToPar = (1.0 - book.bestAsk) / book.bestAsk;
  const canTakeTightBreakout =
    book.spread <= maxCrossAskSpread + 1e-9 &&
    netYieldToPar >= 0.016 &&
    hourlyDrift >= 0.010 &&
    (bayes.posteriorProb - book.bestAsk) / book.bestAsk >= 0.016;

  const quoteObj = canTakeTightBreakout
    ? formatTickLimitPrice(book.bestAsk, contract.priceIncrement, 'nearest')
    : computePassiveMakerGtcBuy(book.bestBid, book.bestAsk, contract.priceIncrement);

  const desiredUsd = Math.min(maxPillarCUsd, Math.max(minSliceUsd + 100, book.bidDepthNearUsd * 0.45));
  if (desiredUsd < minSliceUsd) return null;

  const formattedQty = formatOrderQty(desiredUsd / quoteObj.price, contract.qtyIncrement, contract.minQty);
  if (!formattedQty) return null;
  const targetUsd = formattedQty.qty * quoteObj.price;
  if (targetUsd > maxPillarCUsd + 1e-6 || targetUsd < minSliceUsd) return null;

  const topicKey = contract.topicKey || extractTopicEntityKey(contract.symbol, contract.name, contract.marketSlug);
  const timeBoost = contract.daysToEnd <= 7 ? 1.5 : 0.4;
  const score =
    1.4 +
    timeBoost +
    er * 1.8 +
    Math.max(0, hourlyDrift * 40 + dailyDrift * 12) +
    Math.log(clamp(book.depthRatio, 0.5, 6)) * 0.35 +
    bayes.mppmUtility * 4;

  return {
    pillar: 'C_IMBALANCE_MOMENTUM',
    executionStyle: canTakeTightBreakout ? 'CROSS_TIGHT_BREAKOUT' : 'PASSIVE_MAKER_LIMIT',
    symbol: contract.symbol,
    side: contract.side,
    marketKey: contract.marketKey,
    eventId: contract.eventId,
    correlationGroupId: contract.correlationGroupId,
    topicKey,
    limitPrice: quoteObj.price,
    limitPriceText: quoteObj.priceText,
    entryBidAtOpen: book.bestBid,
    entryAskAtOpen: book.bestAsk,
    entrySpreadAtOpen: book.spread,
    targetUsd,
    targetShares: formattedQty.qty,
    targetSharesText: formattedQty.qtyText,
    expectedVwap: quoteObj.price,
    posteriorProb: bayes.posteriorProb,
    efficiencyRatio: er,
    spread: book.spread,
    score,
    rationale: `mom(ER=${er.toFixed(2)},${canTakeTightBreakout ? 'tight-ask<=0.7c' : 'passive-maker'}) px=${quoteObj.priceText} bid=${book.bestBid.toFixed(3)} ask=${book.bestAsk.toFixed(3)} h1=+${(hourlyDrift * 100).toFixed(2)}c dte=${contract.daysToEnd.toFixed(1)}d topic=${topicKey}`,
  };
}

/**
 * Evaluates alpha-driven exits (early arb harvest >= 1.004, carry convergence target >= 0.988,
 * momentum +2.5%..+5% take-profit or CLOB imbalance reversal).
 */
export function evaluateAlphaExits({ positionsBySymbol, contractsBySymbol, eventPairs, positionMeta = {} }) {
  const exits = [];
  const handledSymbols = new Set();

  // 1) Check paired binary complement arbitrage positions for early harvest (bid(YES) + bid(NO) >= 1.004)
  for (const pair of eventPairs) {
    const yesPos = positionsBySymbol.get(pair.yes.symbol);
    const noPos = positionsBySymbol.get(pair.no.symbol);
    if (yesPos?.qty > 0 && noPos?.qty > 0) {
      handledSymbols.add(pair.yes.symbol);
      handledSymbols.add(pair.no.symbol);
      const combinedBid = pair.yes.book.bestBid + pair.no.book.bestBid;
      if (combinedBid >= 1.004) {
        const yesLim = formatTickLimitPrice(pair.yes.book.bestBid, pair.yes.priceIncrement, 'floor');
        const noLim = formatTickLimitPrice(pair.no.book.bestBid, pair.no.priceIncrement, 'floor');
        const yesQtyFmt = formatOrderQty(yesPos.qty, pair.yes.qtyIncrement, pair.yes.minQty);
        const noQtyFmt = formatOrderQty(noPos.qty, pair.no.qtyIncrement, pair.no.minQty);
        if (yesLim.price + noLim.price >= 1.004 - 1e-9 && yesQtyFmt && noQtyFmt) {
          exits.push({
            symbol: pair.yes.symbol,
            qtyText: yesQtyFmt.qtyText,
            qty: yesQtyFmt.qty,
            orderType: 'limit',
            limitPriceText: yesLim.priceText,
            reason: `pillar_a_early_arb_harvest(bidSum=${combinedBid.toFixed(4)}>=1.004)`,
          });
          exits.push({
            symbol: pair.no.symbol,
            qtyText: noQtyFmt.qtyText,
            qty: noQtyFmt.qty,
            orderType: 'limit',
            limitPriceText: noLim.priceText,
            reason: `pillar_a_early_arb_harvest(bidSum=${combinedBid.toFixed(4)}>=1.004)`,
          });
        }
      }
    }
  }

  // 2) Check directional Pillar B / Pillar C positions (including close_only rotated-off holdings via venue markPrice)
  for (const [symbol, pos] of positionsBySymbol.entries()) {
    if (!(pos.qty > 0) || handledSymbols.has(symbol)) continue;
    const contract = contractsBySymbol.get(symbol);
    const meta = positionMeta[symbol] ?? {};
    const entryPrice = Number(meta.entryPrice || pos.avgCost || 0);

    if (!contract) {
      // Handle close_only / rotated-off holdings using live venue markPrice from /v1/positions
      const exitQtyFmt = formatOrderQty(pos.qty, 0.01, 5);
      const venueMark = Number(pos.markPrice ?? 0);
      const isYearEnd = symbol.includes('DECEMBER_31') || symbol.includes('_2026_');
      if (exitQtyFmt && venueMark > 0 && (venueMark >= 0.994 || (!isYearEnd && entryPrice > 0 && venueMark >= entryPrice + 0.018))) {
        exits.push({
          symbol,
          qtyText: exitQtyFmt.qtyText,
          qty: exitQtyFmt.qty,
          orderType: 'market',
          reason: `pillar_c_recycle_rotated_holding(mark=${venueMark.toFixed(3)},entry=${entryPrice.toFixed(3)})`,
        });
      }
      continue;
    }

    const exitQtyFmt = formatOrderQty(pos.qty, contract.qtyIncrement, contract.minQty);
    if (!exitQtyFmt) continue;

    const pillar = meta.pillar || (entryPrice >= 0.88 ? 'B_CONVERGENCE_CARRY' : 'C_IMBALANCE_MOMENTUM');
    const bid = contract.book.bestBid;
    const mid = contract.book.mid;
    const harvestLimit = formatTickLimitPrice(bid, contract.priceIncrement, 'floor');

    // Immediate >= 0.994 capital recycling (or >= 0.991 on >10d non-window holdings) so capital compounds into Dec-31/Jan-2 yields!
    if (bid >= 0.994 || (contract.daysToEnd > 10 && bid >= 0.991)) {
      exits.push({
        symbol,
        qtyText: exitQtyFmt.qtyText,
        qty: exitQtyFmt.qty,
        orderType: 'limit',
        limitPriceText: harvestLimit.priceText,
        reason: `pillar_c_capital_recycle_converged(bid=${bid.toFixed(3)},dte=${contract.daysToEnd.toFixed(1)}d)`,
      });
      continue;
    }

    // Recycle profitable long-dated (>45d) legacy positions (+1.8c gain) into high-velocity <=72h settlements
    if (contract.daysToEnd > 45 && entryPrice > 0 && bid >= entryPrice + 0.018) {
      exits.push({
        symbol,
        qtyText: exitQtyFmt.qtyText,
        qty: exitQtyFmt.qty,
        orderType: 'limit',
        limitPriceText: harvestLimit.priceText,
        reason: `pillar_c_recycle_long_dated_winner(dte=${contract.daysToEnd.toFixed(0)}d,bid=${bid.toFixed(3)},entry=${entryPrice.toFixed(3)})`,
      });
      continue;
    }

    if (pillar === 'B_CONVERGENCE_CARRY') {
      if (!contract.resolvesInWindow && entryPrice > 0 && bid >= entryPrice + 0.022) {
        exits.push({
          symbol,
          qtyText: exitQtyFmt.qtyText,
          qty: exitQtyFmt.qty,
          orderType: 'limit',
          limitPriceText: harvestLimit.priceText,
          reason: `pillar_b_bid_profit_harvest(bid=${bid.toFixed(3)},entry=${entryPrice.toFixed(3)})`,
        });
      } else if (entryPrice > 0 && mid <= entryPrice - 0.055) {
        exits.push({
          symbol,
          qtyText: exitQtyFmt.qtyText,
          qty: exitQtyFmt.qty,
          orderType: 'limit',
          limitPriceText: harvestLimit.priceText,
          reason: `pillar_b_mid_thesis_break(mid=${mid.toFixed(3)}<=entry-0.055)`,
        });
      }
    } else {
      const gainAbs = entryPrice > 0 ? bid - entryPrice : 0;
      if (gainAbs >= 0.032) {
        exits.push({
          symbol,
          qtyText: exitQtyFmt.qtyText,
          qty: exitQtyFmt.qty,
          orderType: 'limit',
          limitPriceText: harvestLimit.priceText,
          reason: `pillar_c_bid_take_profit(bid=${bid.toFixed(3)},gain=+${(gainAbs * 100).toFixed(2)}c)`,
        });
      } else if (entryPrice > 0 && mid <= entryPrice - 0.035) {
        exits.push({
          symbol,
          qtyText: exitQtyFmt.qtyText,
          qty: exitQtyFmt.qty,
          orderType: 'limit',
          limitPriceText: harvestLimit.priceText,
          reason: `pillar_c_adverse_move_stop(mid=${mid.toFixed(3)}<=entry-0.035)`,
        });
      }
    }
  }

  return exits;
}

/**
 * Generates ranked, uncorrelated entry opportunities across all 3 pillars.
 */
export function buildRankedSignals({ contracts, eventPairs, equity, config = {} }) {
  const arbSignals = [];
  for (const pair of eventPairs) {
    const arb = evaluateComplementArb(pair, equity, config);
    if (arb) arbSignals.push(arb);
  }
  arbSignals.sort((a, b) => b.score - a.score);

  const carrySignals = [];
  const momentumSignals = [];
  for (const contract of contracts) {
    const carry = evaluateConvergenceCarry(contract, equity, config);
    if (carry) {
      carrySignals.push(carry);
      continue;
    }
    const mom = evaluateImbalanceMomentum(contract, equity, config);
    if (mom) {
      momentumSignals.push(mom);
    }
  }

  carrySignals.sort((a, b) => b.score - a.score);
  momentumSignals.sort((a, b) => b.score - a.score);

  // Cap Pillar B carry to 24 picks across diversified topics (max 1 per binary marketKey, max 2 per topicKey)
  const maxContractsPerTopic = config.maxContractsPerTopic ?? 2;
  const merged = [
    ...arbSignals,
    ...carrySignals.slice(0, config.maxCarryEvents ?? 24),
    ...momentumSignals,
  ].sort((a, b) => b.score - a.score);

  const seenMarkets = new Set();
  const seenCorrelationGroups = new Set();
  const topicCounts = new Map();
  const ranked = [];
  for (const sig of merged) {
    const mKey = sig.marketKey || sig.correlationGroupId;
    const gKey = sig.correlationGroupId || mKey;
    const tKey = sig.topicKey || extractTopicEntityKey(sig.symbol ?? sig.yesSymbol);
    if (seenMarkets.has(mKey) || seenCorrelationGroups.has(gKey)) continue;
    const curTopicCount = topicCounts.get(tKey) ?? 0;
    if (curTopicCount >= maxContractsPerTopic) continue;
    seenMarkets.add(mKey);
    seenCorrelationGroups.add(gKey);
    topicCounts.set(tKey, curTopicCount + 1);
    ranked.push({ ...sig, topicKey: tKey });
  }

  return {
    ranked,
    counts: {
      pillarA: arbSignals.length,
      pillarB: carrySignals.length,
      pillarC: momentumSignals.length,
      uncorrelatedTotal: ranked.length,
    },
  };
}
