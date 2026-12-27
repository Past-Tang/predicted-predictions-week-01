// Three-Pillar Bayesian Prediction Market Alpha Engine optimized for MPPM(gamma=10).
// Pillar A: Binary Complement Arbitrage (ask(YES) + ask(NO) <= 0.990, early exit bid(YES)+bid(NO) >= 1.004)
// Pillar B: High-Probability Near-Term Convergence Carry (price in [0.87, 0.975], YES & NO legs)
// Pillar C: Liquid CLOB Orderbook-Imbalance & Drift Momentum (price in [0.22, 0.87), depthRatio >= 1.65x)

import { estimateBuyFill, estimateSharesFill, maxBuyUsdWithinSlippage } from './polymarket-feeds.mjs';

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
  const maxCombinedAsk = config.arbMaxCombinedAsk ?? 0.990;
  const maxCombinedVwap = config.arbMaxCombinedVwap ?? 0.993;
  const maxLegSpread = config.arbMaxLegSpread ?? 0.025;
  const maxLegFrac = config.maxContractFrac ?? 0.08;

  const { yes, no } = pair;
  if (!yes || !no) return null;
  if (yes.book.spread > maxLegSpread || no.book.spread > maxLegSpread) return null;

  const combinedAsk = yes.book.bestAsk + no.book.bestAsk;
  if (combinedAsk > maxCombinedAsk) return null;

  // Size equal share count Q constrained by per-leg 8% equity cap and available near-touch ask depth
  const maxLegUsd = equity * maxLegFrac;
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
  if (totalCostUsd < 25) return null;

  const lockedReturnPct = lockedEdgePerShare / combinedVwap;

  return {
    pillar: 'A_COMPLEMENT_ARB',
    marketKey: pair.marketKey,
    eventId: pair.eventId,
    correlationGroupId: pair.correlationGroupId,
    shares: Number(targetShares.toFixed(2)),
    yesSymbol: yes.symbol,
    noSymbol: no.symbol,
    yesCostUsd: yesFill.filledUsd,
    noCostUsd: noFill.filledUsd,
    totalCostUsd,
    combinedAsk,
    combinedVwap,
    lockedReturnPct,
    // Risk-free locked arbitrage gets highest priority under MPPM(gamma=10)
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
  const minPrice = config.carryMinPrice ?? 0.87;
  const maxPrice = config.carryMaxPrice ?? 0.975;
  const maxSpread = config.carryMaxSpread ?? 0.015;
  const minDepthRatio = config.carryMinDepthRatio ?? 1.05;
  const minVolume24h = config.carryMinVolume24h ?? 4_000;
  const minNearBidUsd = config.carryMinNearBidUsd ?? 200;

  const { book, drift } = contract;
  if (book.bestAsk < minPrice || book.bestAsk > maxPrice) return null;
  if (book.spread > maxSpread) return null;
  if (book.bidDepthNearUsd < minNearBidUsd) return null;
  if (contract.volume24hr < minVolume24h) return null;

  const shortDrift = drift?.shortDrift ?? 0;
  const hourlyDrift = drift?.hourlyDrift ?? 0;

  // Skip ultra-distant (>180d) stagnant contracts during a 7-day race unless strong orderflow is present
  if (contract.daysToEnd > 180 && !(book.depthRatio >= 2.5 && shortDrift >= 0.002)) {
    return null;
  }

  // Two valid institutional carry regimes:
  // 1) Depth-wall supported favorite (depthRatio >= 1.05 with bounded noise)
  // 2) Near-term (<14d) active upward convergence where passive take-profit asks sit at 0.97-0.99
  const depthSupported = book.depthRatio >= minDepthRatio && shortDrift >= -0.006 && hourlyDrift >= -0.006;
  const nearTermConverging = contract.daysToEnd <= 14 && book.depthRatio >= 0.50 && shortDrift >= 0.003 && hourlyDrift >= 0.005;
  if (!depthSupported && !nearTermConverging) return null;

  const bayes = computeBayesianPosterior(contract);
  const pullToParYield = (0.994 - book.bestAsk) / book.bestAsk;
  if (pullToParYield < 0.015) return null;

  // Daily pull-to-par velocity strongly favors contracts resolving within or near the 7-day race window
  const effectiveDays = clamp(contract.daysToEnd, 1.2, 120);
  const dailyCarryVelocity = pullToParYield / effectiveDays;
  const timeDecayBoost = 1 / Math.sqrt(effectiveDays);
  const targetFrac = clamp(
    0.055 + 0.025 * clamp((book.depthRatio - 0.8) * 0.4 + timeDecayBoost * 0.6, 0, 1),
    0.05,
    config.maxContractFrac ?? 0.08,
  );
  const slipCapUsd = maxBuyUsdWithinSlippage(book.asks, 0.004);
  const desiredUsd = Math.min(equity * targetFrac, book.askDepthNearUsd * 0.75, slipCapUsd);

  const fill = estimateBuyFill(book.asks, desiredUsd);
  if (!fill.fullFill || fill.filledShares < contract.minQty || fill.filledUsd < 35) return null;
  if (fill.vwapPrice > maxPrice + 0.002 || fill.vwapPrice - book.bestAsk > 0.0045) return null;

  const score =
    2.0 +
    dailyCarryVelocity * 160 +
    pullToParYield * 12 +
    timeDecayBoost * 1.15 +
    Math.log(clamp(book.depthRatio, 0.6, 6)) * 0.35 +
    bayes.mppmUtility * 6;

  return {
    pillar: 'B_CONVERGENCE_CARRY',
    symbol: contract.symbol,
    side: contract.side,
    marketKey: contract.marketKey,
    eventId: contract.eventId,
    correlationGroupId: contract.correlationGroupId,
    targetUsd: fill.filledUsd,
    targetShares: Number((Math.floor(fill.filledShares / contract.qtyIncrement) * contract.qtyIncrement).toFixed(2)),
    expectedVwap: fill.vwapPrice,
    posteriorProb: bayes.posteriorProb,
    score,
    rationale: `carry ask=${book.bestAsk.toFixed(3)} spread=${book.spread.toFixed(3)} depth=${book.depthRatio.toFixed(2)}x dte=${contract.daysToEnd.toFixed(1)}d`,
  };
}

/**
 * Pillar C — Liquid CLOB Orderbook-Imbalance & Drift Momentum:
 * Enters ultra-liquid contracts in [0.22, 0.87) with spread <= 0.012, 24h volume >= $20k,
 * multi-level CLOB bid/ask depth ratio >= 1.65x, and positive probability repricing drift.
 */
export function evaluateImbalanceMomentum(contract, equity, config = {}) {
  const minPrice = config.momMinPrice ?? 0.22;
  const maxPrice = config.momMaxPrice ?? 0.87;
  const maxSpread = config.momMaxSpread ?? 0.012;
  const minDepthRatio = config.momMinDepthRatio ?? 1.65;
  const minVolume24h = config.momMinVolume24h ?? 20_000;
  const minNearBidUsd = config.momMinNearBidUsd ?? 450;

  const { book, drift } = contract;
  if (book.bestAsk < minPrice || book.bestAsk >= maxPrice) return null;
  if (book.spread > maxSpread) return null;
  if (book.depthRatio < minDepthRatio) return null;
  if (book.bidDepthNearUsd < minNearBidUsd) return null;
  if (contract.volume24hr < minVolume24h) return null;

  const shortDrift = drift?.shortDrift ?? 0;
  const hourlyDrift = drift?.hourlyDrift ?? 0;
  const microEdge = drift?.microEdge ?? (book.microprice - book.mid);

  // Require positive short-horizon repricing momentum OR extreme multi-level bid-wall accumulation (>= 2.75x on <= 0.5c spread)
  const driftAligned =
    (shortDrift >= 0.002 && hourlyDrift >= 0) ||
    (shortDrift >= 0.001 && hourlyDrift >= 0.005 && microEdge >= 0.001);
  const bidWallAccumulation =
    book.depthRatio >= 2.75 && book.spread <= 0.005 && microEdge > 0 && shortDrift >= 0 && hourlyDrift >= -0.001;
  if (!driftAligned && !bidWallAccumulation) return null;

  const bayes = computeBayesianPosterior(contract);
  const slipCapUsd = maxBuyUsdWithinSlippage(book.asks, 0.0045);
  const desiredUsd = Math.min(
    equity * clamp(0.045 + 0.025 * clamp((book.depthRatio - 1.65) / 1.8, 0, 1), 0.04, Math.min(0.07, config.maxContractFrac ?? 0.08)),
    book.askDepthNearUsd * 0.70,
    slipCapUsd,
  );

  const fill = estimateBuyFill(book.asks, desiredUsd);
  if (!fill.fullFill || fill.filledShares < contract.minQty || fill.filledUsd < 35) return null;
  if (bayes.posteriorProb - fill.vwapPrice < 0.0025 || bayes.mppmUtility <= 0) return null;

  const score = 1.0 + bayes.mppmUtility * 22 + Math.log(clamp(book.depthRatio, 1.65, 5)) * 0.45 + Math.log10(Math.max(10_000, contract.volume24hr)) * 0.12;

  return {
    pillar: 'C_IMBALANCE_MOMENTUM',
    symbol: contract.symbol,
    side: contract.side,
    marketKey: contract.marketKey,
    eventId: contract.eventId,
    correlationGroupId: contract.correlationGroupId,
    targetUsd: fill.filledUsd,
    targetShares: Number((Math.floor(fill.filledShares / contract.qtyIncrement) * contract.qtyIncrement).toFixed(2)),
    expectedVwap: fill.vwapPrice,
    posteriorProb: bayes.posteriorProb,
    score,
    rationale: `mom ask=${book.bestAsk.toFixed(3)} spread=${book.spread.toFixed(3)} depth=${book.depthRatio.toFixed(2)}x drift=${(shortDrift * 100).toFixed(2)}c`,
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
        exits.push({
          symbol: pair.yes.symbol,
          qtyText: yesPos.qtyText,
          qty: yesPos.qty,
          reason: `pillar_a_early_arb_harvest(bidSum=${combinedBid.toFixed(4)}>=1.004)`,
        });
        exits.push({
          symbol: pair.no.symbol,
          qtyText: noPos.qtyText,
          qty: noPos.qty,
          reason: `pillar_a_early_arb_harvest(bidSum=${combinedBid.toFixed(4)}>=1.004)`,
        });
      }
    }
  }

  // 2) Check directional Pillar B / Pillar C positions for profit-taking or microstructure reversal
  for (const [symbol, pos] of positionsBySymbol.entries()) {
    if (!(pos.qty > 0) || handledSymbols.has(symbol)) continue;
    const contract = contractsBySymbol.get(symbol);
    if (!contract) continue;

    const meta = positionMeta[symbol] ?? {};
    const entryPrice = Number(meta.entryPrice || pos.avgCost || 0);
    const pillar = meta.pillar || (entryPrice >= 0.865 ? 'B_CONVERGENCE_CARRY' : 'C_IMBALANCE_MOMENTUM');
    const bid = contract.book.bestBid;
    const gainPct = entryPrice > 0 ? (bid - entryPrice) / entryPrice : 0;

    if (pillar === 'B_CONVERGENCE_CARRY') {
      if (bid >= 0.988) {
        exits.push({
          symbol,
          qtyText: pos.qtyText,
          qty: pos.qty,
          reason: `pillar_b_convergence_harvest(bid=${bid.toFixed(3)}>=0.988)`,
        });
      } else if (contract.book.depthRatio < 0.52 && (contract.drift?.shortDrift ?? 0) < -0.012) {
        exits.push({
          symbol,
          qtyText: pos.qtyText,
          qty: pos.qty,
          reason: `pillar_b_flow_reversal(depth=${contract.book.depthRatio.toFixed(2)}x)`,
        });
      }
    } else {
      // Pillar C momentum take-profit (+3.2% repricing, or +2.5% when bid depth cools below 1.25x) or imbalance flip
      if (gainPct >= 0.042 || (gainPct >= 0.025 && contract.book.depthRatio < 1.25)) {
        exits.push({
          symbol,
          qtyText: pos.qtyText,
          qty: pos.qty,
          reason: `pillar_c_take_profit(gain=+${(gainPct * 100).toFixed(2)}%)`,
        });
      } else if (contract.book.depthRatio <= 0.68 && (contract.drift?.shortDrift ?? 0) < -0.004) {
        exits.push({
          symbol,
          qtyText: pos.qtyText,
          qty: pos.qty,
          reason: `pillar_c_imbalance_reversal(depth=${contract.book.depthRatio.toFixed(2)}x)`,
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
