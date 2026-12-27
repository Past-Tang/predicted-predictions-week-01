// Three-Pillar Bayesian Prediction Market Maker & Convergence Engine v2 optimized for MPPM(gamma=10).
// Pillar A: Binary Complement Arbitrage (ask(YES) + ask(NO) <= 0.992, early exit bid(YES)+bid(NO) >= 1.004)
// Pillar B: Tight-Spread High-Probability Convergence Carry ([0.90, 0.988], spread <= 0.008, passive maker or <=0.2c ultra-tight take)
// Pillar C: Passive Inside-Spread CLOB Orderbook-Imbalance Maker ([0.30, 0.90), spread <= 0.006, depthRatio >= 1.75x)

import {
  computeInsideSpreadMakerBuy,
  estimateBuyFill,
  estimateSharesFill,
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
  const maxLegSpread = config.arbMaxLegSpread ?? 0.015;
  const maxLegFrac = config.maxContractFrac ?? 0.025;
  const sliceMaxUsd = config.sliceMaxNotionalUsd ?? 1_500;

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
  const targetShares = Math.floor(Math.min(maxSharesByEquity, maxSharesByDepth) / step) * step;

  if (!(targetShares >= minShares)) return null;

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
    shares: Number(targetShares.toFixed(2)),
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
    score: 10 + lockedReturnPct * 100,
    rationale: `arb askSum=${combinedAsk.toFixed(4)} vwapSum=${combinedVwap.toFixed(4)} locked=+${(lockedReturnPct * 100).toFixed(2)}%`,
  };
}

/**
 * Pillar B — High-Probability Near-Term Convergence Carry:
 * Scans BOTH YES and NO contracts in [0.87, 0.975] with tight spread (<= 0.015),
 * positive CLOB bid-depth support, non-negative drift, and low Bernoulli tail variance.
 */
export function evaluateConvergenceCarry(contract, equity, config = {}) {
  const minPrice = config.carryMinPrice ?? 0.90;
  const maxMakerPrice = config.carryMaxPrice ?? 0.986;
  const maxUltraTightAsk = config.carryUltraTightMaxAsk ?? 0.988;
  const maxSpread = config.carryMaxSpread ?? 0.008;
  const minDepthRatio = config.carryMinDepthRatio ?? 0.85;
  const minVolume24h = config.carryMinVolume24h ?? 5_000;
  const minNearBidUsd = config.carryMinNearBidUsd ?? 250;
  const sliceMaxUsd = config.sliceMaxNotionalUsd ?? 1_500;
  const maxContractFrac = config.maxContractFrac ?? 0.025;

  const { book, drift } = contract;
  if (book.spread > maxSpread) return null;
  if (book.bidDepthNearUsd < minNearBidUsd) return null;
  if (contract.volume24hr < minVolume24h) return null;

  const shortDrift = drift?.shortDrift ?? 0;
  const hourlyDrift = drift?.hourlyDrift ?? 0;

  if (contract.daysToEnd > 150 && !(book.depthRatio >= 2.2 && shortDrift >= 0.001)) {
    return null;
  }

  // Determine whether ultra-tight direct ask execution (spread <= 0.002, ask in [0.93, 0.988], gain >= 6x spread) applies
  const resolutionGainFromAsk = 1.0 - book.bestAsk;
  const ultraTightDepthUsd = maxBuyUsdWithinSlippage(book.asks, 0.0012);
  const minSliceUsd = config.minOrderNotionalUsd ?? 400;
  const canTakeUltraTightAsk =
    book.spread <= 0.002 + 1e-9 &&
    book.bestAsk >= 0.93 &&
    book.bestAsk <= maxUltraTightAsk &&
    resolutionGainFromAsk >= 6 * book.spread - 1e-9 &&
    contract.daysToEnd <= 35 &&
    ultraTightDepthUsd >= minSliceUsd;

  const makerQuote = computeInsideSpreadMakerBuy(book.bestBid, book.bestAsk, contract.priceIncrement);
  const entryRefPrice = canTakeUltraTightAsk ? book.bestAsk : makerQuote.price;
  const limitPriceObj = canTakeUltraTightAsk
    ? formatTickLimitPrice(book.bestAsk, contract.priceIncrement, 'nearest')
    : makerQuote;

  if (entryRefPrice < minPrice) return null;
  if (!canTakeUltraTightAsk && entryRefPrice > maxMakerPrice) return null;

  const depthSupported = book.depthRatio >= minDepthRatio && shortDrift >= -0.005 && hourlyDrift >= -0.005;
  const nearTermConverging = contract.daysToEnd <= 14 && book.depthRatio >= 0.40 && shortDrift >= -0.0005 && hourlyDrift >= -0.001;
  if (!depthSupported && !nearTermConverging) return null;

  const bayes = computeBayesianPosterior(contract);
  const pullToParYield = (1.0 - entryRefPrice) / entryRefPrice;
  if (pullToParYield < 0.011) return null;

  const effectiveDays = clamp(contract.daysToEnd, 1.0, 120);
  const dailyCarryVelocity = pullToParYield / effectiveDays;
  const timeDecayBoost = 1 / Math.sqrt(effectiveDays);

  // Staggered $400-$1,500 slice sizing within 2.5% per-contract cap
  const rawSliceUsd = Math.min(equity * maxContractFrac, sliceMaxUsd);
  const depthCapUsd = canTakeUltraTightAsk
    ? ultraTightDepthUsd
    : Math.max(450, book.bidDepthNearUsd * 0.35);
  const desiredUsd = Math.min(rawSliceUsd, depthCapUsd);
  if (desiredUsd < minSliceUsd) return null;

  const rawShares = desiredUsd / limitPriceObj.price;
  const targetShares = Number((Math.floor(rawShares / contract.qtyIncrement) * contract.qtyIncrement).toFixed(2));
  if (targetShares < contract.minQty) return null;
  const targetUsd = targetShares * limitPriceObj.price;

  const executionStyle = canTakeUltraTightAsk ? 'CROSS_ULTRA_TIGHT_ASK' : 'PASSIVE_MAKER_LIMIT';
  const spreadSavingsBonus = canTakeUltraTightAsk ? 0.35 : 0.25;
  const score =
    2.2 +
    dailyCarryVelocity * 180 +
    pullToParYield * 10 +
    timeDecayBoost * 1.2 +
    spreadSavingsBonus +
    Math.log(clamp(book.depthRatio, 0.5, 6)) * 0.3 +
    bayes.mppmUtility * 4;

  return {
    pillar: 'B_CONVERGENCE_CARRY',
    executionStyle,
    symbol: contract.symbol,
    side: contract.side,
    marketKey: contract.marketKey,
    eventId: contract.eventId,
    correlationGroupId: contract.correlationGroupId,
    limitPrice: limitPriceObj.price,
    limitPriceText: limitPriceObj.priceText,
    targetUsd,
    targetShares,
    expectedVwap: limitPriceObj.price,
    posteriorProb: bayes.posteriorProb,
    spread: book.spread,
    score,
    rationale: `carry(${canTakeUltraTightAsk ? 'ultra-tight-ask' : 'passive-maker'}) px=${limitPriceObj.priceText} bid=${book.bestBid.toFixed(3)} ask=${book.bestAsk.toFixed(3)} spr=${book.spread.toFixed(3)} dte=${contract.daysToEnd.toFixed(1)}d`,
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
  const maxSpread = config.momMaxSpread ?? 0.006;
  const minDepthRatio = config.momMinDepthRatio ?? 1.75;
  const minVolume24h = config.momMinVolume24h ?? 20_000;
  const minNearBidUsd = config.momMinNearBidUsd ?? 500;
  const sliceMaxUsd = config.sliceMaxNotionalUsd ?? 1_200;
  const maxContractFrac = config.maxContractFrac ?? 0.025;

  const { book, drift } = contract;
  if (book.bestAsk < minPrice || book.bestAsk >= maxPrice) return null;
  if (book.spread > maxSpread) return null;
  if (book.depthRatio < minDepthRatio) return null;
  if (book.bidDepthNearUsd < minNearBidUsd) return null;
  if (contract.volume24hr < minVolume24h) return null;

  const shortDrift = drift?.shortDrift ?? 0;
  const hourlyDrift = drift?.hourlyDrift ?? 0;
  const microEdge = drift?.microEdge ?? (book.microprice - book.mid);

  const driftAligned =
    (shortDrift >= 0.0015 && hourlyDrift >= 0) ||
    (shortDrift >= 0.0008 && hourlyDrift >= 0.004 && microEdge >= 0.0005);
  const bidWallAccumulation =
    book.depthRatio >= 2.50 && book.spread <= 0.004 && microEdge >= 0 && shortDrift >= -0.0002 && hourlyDrift >= -0.001;
  if (!driftAligned && !bidWallAccumulation) return null;

  // Always execute Pillar C via passive inside-spread GTC limit buy (never cross the ask!)
  const makerQuote = computeInsideSpreadMakerBuy(book.bestBid, book.bestAsk, contract.priceIncrement);
  const bayes = computeBayesianPosterior(contract);
  if (bayes.posteriorProb - makerQuote.price < 0.002) return null;

  const desiredUsd = Math.min(equity * Math.min(0.02, maxContractFrac), sliceMaxUsd, Math.max(400, book.bidDepthNearUsd * 0.25));
  if (desiredUsd < (config.minOrderNotionalUsd ?? 400)) return null;

  const rawShares = desiredUsd / makerQuote.price;
  const targetShares = Number((Math.floor(rawShares / contract.qtyIncrement) * contract.qtyIncrement).toFixed(2));
  if (targetShares < contract.minQty) return null;
  const targetUsd = targetShares * makerQuote.price;

  const score =
    1.0 +
    ((bayes.posteriorProb - makerQuote.price) / makerQuote.price) * 18 +
    Math.log(clamp(book.depthRatio, 1.75, 6)) * 0.45 +
    Math.log10(Math.max(10_000, contract.volume24hr)) * 0.1;

  return {
    pillar: 'C_IMBALANCE_MOMENTUM',
    executionStyle: 'PASSIVE_MAKER_LIMIT',
    symbol: contract.symbol,
    side: contract.side,
    marketKey: contract.marketKey,
    eventId: contract.eventId,
    correlationGroupId: contract.correlationGroupId,
    limitPrice: makerQuote.price,
    limitPriceText: makerQuote.priceText,
    targetUsd,
    targetShares,
    expectedVwap: makerQuote.price,
    posteriorProb: bayes.posteriorProb,
    spread: book.spread,
    score,
    rationale: `mom(passive-maker) px=${makerQuote.priceText} bid=${book.bestBid.toFixed(3)} ask=${book.bestAsk.toFixed(3)} depth=${book.depthRatio.toFixed(2)}x`,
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
        if (yesLim.price + noLim.price >= 1.004 - 1e-9) {
          exits.push({
            symbol: pair.yes.symbol,
            qtyText: yesPos.qtyText,
            qty: yesPos.qty,
            orderType: 'limit',
            limitPriceText: yesLim.priceText,
            reason: `pillar_a_early_arb_harvest(bidSum=${combinedBid.toFixed(4)}>=1.004)`,
          });
          exits.push({
            symbol: pair.no.symbol,
            qtyText: noPos.qtyText,
            qty: noPos.qty,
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

    const meta = positionMeta[symbol] ?? {};
    const entryPrice = Number(meta.entryPrice || pos.avgCost || 0);
    const pillar = meta.pillar || (entryPrice >= 0.895 ? 'B_CONVERGENCE_CARRY' : 'C_IMBALANCE_MOMENTUM');
    const bid = contract.book.bestBid;
    const mid = contract.book.mid;
    const harvestLimit = formatTickLimitPrice(bid, contract.priceIncrement, 'floor');

    if (pillar === 'B_CONVERGENCE_CARRY') {
      // Exit Pillar B ONLY on: (1) profit-take when bid >= entryPrice + 0.012 or bid >= 0.994,
      // or (2) genuine thesis break when mid <= entryPrice - 0.045 (4.5c real probability drop)
      if (bid >= 0.994 || (entryPrice > 0 && bid >= entryPrice + 0.012)) {
        exits.push({
          symbol,
          qtyText: pos.qtyText,
          qty: pos.qty,
          orderType: 'limit',
          limitPriceText: harvestLimit.priceText,
          reason: `pillar_b_bid_profit_harvest(bid=${bid.toFixed(3)},entry=${entryPrice.toFixed(3)})`,
        });
      } else if (entryPrice > 0 && mid <= entryPrice - 0.045) {
        exits.push({
          symbol,
          qtyText: pos.qtyText,
          qty: pos.qty,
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
          qtyText: pos.qtyText,
          qty: pos.qty,
          orderType: 'limit',
          limitPriceText: harvestLimit.priceText,
          reason: `pillar_c_bid_take_profit(bid=${bid.toFixed(3)},gain=+${(gainPct * 100).toFixed(2)}%)`,
        });
      } else if (contract.book.depthRatio <= 0.55 && (contract.drift?.shortDrift ?? 0) < -0.006 && gainAbs >= 0.004) {
        exits.push({
          symbol,
          qtyText: pos.qtyText,
          qty: pos.qty,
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

  // Deduplicate by correlationGroupId (keeping highest-scoring opportunity per underlying event)
  const seenGroups = new Set();
  const ranked = [];
  for (const sig of merged) {
    if (seenGroups.has(sig.correlationGroupId)) continue;
    seenGroups.add(sig.correlationGroupId);
    ranked.push(sig);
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
