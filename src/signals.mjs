// Three-Pillar Bayesian Prediction Market Resolution & Maker Engine v3 optimized for MPPM(gamma=10).
// Pillar A: Binary Complement Arbitrage (ask(YES) + ask(NO) <= 0.993, deterministic $1.00 payout)
// Pillar B (Primary): Ultra-High-Certainty Near-Resolution Convergence ([0.955, 0.993], spread <= 0.005, Dec 31 priority)
// Pillar C (Restricted): Ultra-Liquid CLOB Imbalance Maker ([0.30, 0.90), spread <= 0.003, vol >= $75k, depth >= 2.4x, <= $600)

import {
  computeInsideSpreadMakerBuy,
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
  const maxCombinedAsk = config.arbMaxCombinedAsk ?? 0.993;
  const maxCombinedVwap = config.arbMaxCombinedVwap ?? 0.995;
  const maxLegSpread = config.arbMaxLegSpread ?? 0.012;
  const maxLegFrac = config.maxContractFrac ?? 0.012;
  const sliceMaxUsd = config.sliceMaxNotionalUsd ?? 750;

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
export function evaluateConvergenceCarry(contract, equity, config = {}) {
  const minPrice = config.carryMinPrice ?? 0.955;
  const maxPrice = config.carryMaxPrice ?? 0.993;
  const maxSpread = config.carryMaxSpread ?? 0.005;
  const minVolume24h = config.carryMinVolume24h ?? 8_000;
  const minNearBidUsd = config.carryMinNearBidUsd ?? 1_500;
  const sliceMaxUsd = config.sliceMaxNotionalUsd ?? 650;
  const maxContractFrac = config.maxContractFrac ?? 0.012;
  const minSliceUsd = config.minOrderNotionalUsd ?? 400;

  const { book, drift } = contract;
  if (book.spread > maxSpread + 1e-9) return null;
  if (book.bidDepthNearUsd < minNearBidUsd) return null;
  if (contract.volume24hr < minVolume24h) return null;

  const shortDrift = drift?.shortDrift ?? 0;
  const hourlyDrift = drift?.hourlyDrift ?? 0;

  // Block falling-knife headlines (e.g. > 0.5c hourly drop) and ultra-distant (>200d) stagnant contracts
  if (shortDrift < -0.0035 || hourlyDrift < -0.005) return null;
  if (contract.daysToEnd > 200) return null;

  const resolvesInWindow = Boolean(
    contract.resolvesInWindow ?? (Number.isFinite(contract.endsAtMs) && contract.endsAtMs <= Date.parse('2027-01-02T18:00:00Z')),
  );

  // Near 0.985-0.993, $5M+ of passive asks sit at 0.999, making raw depthRatio < 0.2 even with $200k+ bid walls;
  // accept either depthRatio >= 0.75 OR substantial absolute resting bid liquidity (>= $15,000)
  const hasSolidBidSupport = book.depthRatio >= 0.75 || book.bidDepthNearUsd >= 15_000;
  if (!hasSolidBidSupport) return null;

  // Direct ask cross allowed ONLY on ultra-tight <=0.002 spread where $1.00 resolution gain >= 6x spread
  const resolutionGainFromAsk = 1.0 - book.bestAsk;
  const ultraTightDepthUsd = maxBuyUsdWithinSlippage(book.asks, 0.001);
  const canTakeUltraTightAsk =
    book.spread <= 0.002 + 1e-9 &&
    book.bestAsk >= minPrice &&
    book.bestAsk <= maxPrice &&
    resolutionGainFromAsk >= 6 * book.spread - 1e-9 &&
    (resolvesInWindow || contract.daysToEnd <= 35) &&
    ultraTightDepthUsd >= minSliceUsd;

  const makerQuote = computeInsideSpreadMakerBuy(book.bestBid, book.bestAsk, contract.priceIncrement);
  const limitPriceObj = canTakeUltraTightAsk
    ? formatTickLimitPrice(book.bestAsk, contract.priceIncrement, 'nearest')
    : makerQuote;
  const entryRefPrice = limitPriceObj.price;

  if (entryRefPrice < minPrice - 1e-9 || entryRefPrice > maxPrice + 1e-9) return null;

  const pullToParYield = (1.0 - entryRefPrice) / entryRefPrice;
  if (pullToParYield < 0.0065) return null;

  const bayes = computeBayesianPosterior(contract);
  const effectiveDays = clamp(contract.daysToEnd, 0.75, 180);
  const dailyCarryVelocity = pullToParYield / effectiveDays;
  const timeDecayBoost = 1 / Math.sqrt(effectiveDays);
  const inWindowSettlementBonus = resolvesInWindow ? 3.5 : 0;

  // Staggered $400-$650 slice sizing within <= $1,200 (1.2% equity) per-contract cap
  const rawSliceUsd = Math.min(equity * maxContractFrac, sliceMaxUsd);
  const depthCapUsd = canTakeUltraTightAsk
    ? ultraTightDepthUsd
    : Math.max(minSliceUsd + 50, book.bidDepthNearUsd * 0.25);
  const desiredUsd = Math.min(rawSliceUsd, depthCapUsd);
  if (desiredUsd < minSliceUsd) return null;

  const formattedQty = formatOrderQty(desiredUsd / entryRefPrice, contract.qtyIncrement, contract.minQty);
  if (!formattedQty) return null;
  const targetUsd = formattedQty.qty * entryRefPrice;
  if (targetUsd < minSliceUsd) return null;

  const executionStyle = canTakeUltraTightAsk ? 'CROSS_ULTRA_TIGHT_ASK' : 'PASSIVE_MAKER_LIMIT';
  const score =
    2.5 +
    inWindowSettlementBonus +
    dailyCarryVelocity * 220 +
    pullToParYield * 14 +
    timeDecayBoost * 1.25 +
    Math.log10(Math.max(1_000, book.bidDepthNearUsd)) * 0.18 +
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
    resolvesInWindow,
    limitPrice: entryRefPrice,
    limitPriceText: limitPriceObj.priceText,
    targetUsd,
    targetShares: formattedQty.qty,
    targetSharesText: formattedQty.qtyText,
    expectedVwap: entryRefPrice,
    posteriorProb: bayes.posteriorProb,
    spread: book.spread,
    score,
    rationale: `carry(${canTakeUltraTightAsk ? 'ultra-tight-ask' : 'passive-maker'}${resolvesInWindow ? ',in-window-settle' : ''}) px=${limitPriceObj.priceText} bid=${book.bestBid.toFixed(3)} ask=${book.bestAsk.toFixed(3)} spr=${book.spread.toFixed(3)} dte=${contract.daysToEnd.toFixed(1)}d topic=${topicKey}`,
  };
}

/**
 * Pillar C — Liquid CLOB Orderbook-Imbalance & Drift Momentum:
 * Enters ultra-liquid contracts in [0.22, 0.87) with spread <= 0.012, 24h volume >= $20k,
 * multi-level CLOB bid/ask depth ratio >= 1.65x, and positive probability repricing drift.
 */
export function evaluateImbalanceMomentum(contract, equity, config = {}) {
  const minPrice = config.momMinPrice ?? 0.30;
  const maxPrice = config.momMaxPrice ?? 0.90;
  const maxSpread = config.momMaxSpread ?? 0.003;
  const minDepthRatio = config.momMinDepthRatio ?? 2.40;
  const minVolume24h = config.momMinVolume24h ?? 75_000;
  const minNearBidUsd = config.momMinNearBidUsd ?? 1_500;
  const maxPillarCUsd = Math.min(config.maxPillarCNotionalUsd ?? 600, equity * 0.006);
  const minSliceUsd = Math.min(config.minOrderNotionalUsd ?? 400, maxPillarCUsd);

  const { book, drift } = contract;
  if (book.bestAsk < minPrice || book.bestAsk >= maxPrice) return null;
  if (book.spread > maxSpread + 1e-9) return null;
  if (book.depthRatio < minDepthRatio) return null;
  if (book.bidDepthNearUsd < minNearBidUsd) return null;
  if (contract.volume24hr < minVolume24h) return null;

  const shortDrift = drift?.shortDrift ?? 0;
  const hourlyDrift = drift?.hourlyDrift ?? 0;
  const microEdge = drift?.microEdge ?? (book.microprice - book.mid);

  if (!(shortDrift >= 0 && hourlyDrift >= -0.0005 && microEdge >= 0)) return null;

  const makerQuote = computeInsideSpreadMakerBuy(book.bestBid, book.bestAsk, contract.priceIncrement);
  const bayes = computeBayesianPosterior(contract);
  if (bayes.posteriorProb - makerQuote.price < 0.002) return null;

  const desiredUsd = Math.min(maxPillarCUsd, book.bidDepthNearUsd * 0.20);
  if (desiredUsd < minSliceUsd) return null;

  const formattedQty = formatOrderQty(desiredUsd / makerQuote.price, contract.qtyIncrement, contract.minQty);
  if (!formattedQty) return null;
  const targetUsd = formattedQty.qty * makerQuote.price;
  if (targetUsd > maxPillarCUsd + 1e-6 || targetUsd < minSliceUsd) return null;

  const topicKey = contract.topicKey || extractTopicEntityKey(contract.symbol, contract.name, contract.marketSlug);
  const score =
    0.9 +
    ((bayes.posteriorProb - makerQuote.price) / makerQuote.price) * 14 +
    Math.log(clamp(book.depthRatio, 2.4, 8)) * 0.4 +
    Math.log10(Math.max(75_000, contract.volume24hr)) * 0.08;

  return {
    pillar: 'C_IMBALANCE_MOMENTUM',
    executionStyle: 'PASSIVE_MAKER_LIMIT',
    symbol: contract.symbol,
    side: contract.side,
    marketKey: contract.marketKey,
    eventId: contract.eventId,
    correlationGroupId: contract.correlationGroupId,
    topicKey,
    limitPrice: makerQuote.price,
    limitPriceText: makerQuote.priceText,
    targetUsd,
    targetShares: formattedQty.qty,
    targetSharesText: formattedQty.qtyText,
    expectedVwap: makerQuote.price,
    posteriorProb: bayes.posteriorProb,
    spread: book.spread,
    score,
    rationale: `mom(restricted-maker) px=${makerQuote.priceText} bid=${book.bestBid.toFixed(3)} ask=${book.bestAsk.toFixed(3)} depth=${book.depthRatio.toFixed(2)}x vol=$${Math.round(contract.volume24hr)} topic=${topicKey}`,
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

  // 2) Check directional Pillar B / Pillar C positions for disciplined bid/limit harvest (NO hair-trigger market dumps!)
  for (const [symbol, pos] of positionsBySymbol.entries()) {
    if (!(pos.qty > 0) || handledSymbols.has(symbol)) continue;
    const contract = contractsBySymbol.get(symbol);
    if (!contract) continue;
    const exitQtyFmt = formatOrderQty(pos.qty, contract.qtyIncrement, contract.minQty);
    if (!exitQtyFmt) continue;

    const meta = positionMeta[symbol] ?? {};
    const entryPrice = Number(meta.entryPrice || pos.avgCost || 0);
    const pillar = meta.pillar || (entryPrice >= 0.94 ? 'B_CONVERGENCE_CARRY' : 'C_IMBALANCE_MOMENTUM');
    const bid = contract.book.bestBid;
    const mid = contract.book.mid;
    const harvestLimit = formatTickLimitPrice(bid, contract.priceIncrement, 'floor');

    if (pillar === 'B_CONVERGENCE_CARRY') {
      // Hold in-window Dec 31 contracts to $1.00 cash settlement (or harvest early at >=0.998);
      // harvest longer-dated carry at bid >= entryPrice + 0.012 or bid >= 0.995; exit on real -4.5c mid break
      const profitTargetBid = contract.resolvesInWindow
        ? 0.998
        : Math.min(0.995, entryPrice > 0 ? entryPrice + 0.012 : 0.995);
      if (bid >= profitTargetBid) {
        exits.push({
          symbol,
          qtyText: exitQtyFmt.qtyText,
          qty: exitQtyFmt.qty,
          orderType: 'limit',
          limitPriceText: harvestLimit.priceText,
          reason: `pillar_b_bid_profit_harvest(bid=${bid.toFixed(3)}>=target=${profitTargetBid.toFixed(3)})`,
        });
      } else if (entryPrice > 0 && mid <= entryPrice - 0.045) {
        exits.push({
          symbol,
          qtyText: exitQtyFmt.qtyText,
          qty: exitQtyFmt.qty,
          orderType: 'limit',
          limitPriceText: harvestLimit.priceText,
          reason: `pillar_b_mid_thesis_break(mid=${mid.toFixed(3)}<=entry-0.045)`,
        });
      }
    } else {
      const gainAbs = entryPrice > 0 ? bid - entryPrice : 0;
      const gainPct = entryPrice > 0 ? gainAbs / entryPrice : 0;
      if (gainAbs >= 0.015 || gainPct >= 0.028) {
        exits.push({
          symbol,
          qtyText: exitQtyFmt.qtyText,
          qty: exitQtyFmt.qty,
          orderType: 'limit',
          limitPriceText: harvestLimit.priceText,
          reason: `pillar_c_bid_take_profit(bid=${bid.toFixed(3)},gain=+${(gainPct * 100).toFixed(2)}%)`,
        });
      } else if (contract.book.depthRatio <= 0.55 && (contract.drift?.shortDrift ?? 0) < -0.006 && gainAbs >= 0.004) {
        exits.push({
          symbol,
          qtyText: exitQtyFmt.qtyText,
          qty: exitQtyFmt.qty,
          orderType: 'limit',
          limitPriceText: harvestLimit.priceText,
          reason: `pillar_c_green_flow_reversal(depth=${contract.book.depthRatio.toFixed(2)}x)`,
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

  // Cap Pillar B carry to 8 uncorrelated picks so portfolio keeps diversity headroom
  const merged = [
    ...arbSignals,
    ...carrySignals.slice(0, config.maxCarryEvents ?? 8),
    ...momentumSignals,
  ].sort((a, b) => b.score - a.score);

  // Deduplicate strictly by BOTH correlationGroupId AND topicKey (max 1 contract per country/person/bill topic!)
  const seenGroups = new Set();
  const seenTopics = new Set();
  const ranked = [];
  for (const sig of merged) {
    const tKey = sig.topicKey || extractTopicEntityKey(sig.symbol ?? sig.yesSymbol);
    if (seenGroups.has(sig.correlationGroupId) || seenTopics.has(tKey)) continue;
    seenGroups.add(sig.correlationGroupId);
    seenTopics.add(tKey);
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
