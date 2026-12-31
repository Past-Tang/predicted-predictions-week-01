import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { renderBayesianCrestPng } from '../src/avatar.mjs';
import { computeBindNonce, validateBindDocument } from '../src/bind.mjs';
import { extractVolumeCapMaxQty } from '../src/bot.mjs';
import {
  computeInsideSpreadMakerBuy,
  computePassiveMakerGtcBuy,
  contractSymbol,
  extractTopicEntityKey,
  formatOrderQty,
  formatTickLimitPrice,
  isMarketTradableAndClean,
  maxBuyUsdWithinSlippage,
  parseClobOrderbook,
  splitPredictionSymbol,
  updateRingBufferAndDrift,
} from '../src/polymarket-feeds.mjs';
import {
  allocateRiskBudgetedEntries,
  assertPredictionOrderSafe,
  assertSafeToCancelRaceOrder,
  computeFairDriftEquity,
  computeMidValuedEquity,
  evaluateProtectiveStops,
  evaluateUtcDailySplitGuard,
  isProtectedBindOrder,
  isSymbolInOrderBackoff,
  loadPersistedBotState,
  recordOrderRejectBackoff,
  savePersistedBotState,
  selectStaleRaceOrdersToCancel,
} from '../src/risk.mjs';
import {
  buildRankedSignals,
  evaluateAlphaExits,
  evaluateComplementArb,
  evaluateConvergenceCarry,
  evaluateImbalanceMomentum,
} from '../src/signals.mjs';

function makeSyntheticContract({
  symbol = 'FED_CUT_JAN_YES.POLYMARKET',
  side = 'YES',
  marketKey = 'FED_CUT_JAN.POLYMARKET',
  eventId = 'evt_fed_cut_jan',
  bid = 0.91,
  ask = 0.92,
  bidSize = 2500,
  askSize = 1200,
  volume24hr = 85_000,
  daysToEnd = 5,
  shortDrift = 0.004,
  hourlyDrift = 0.005,
} = {}) {
  const book = parseClobOrderbook({
    asset_id: `tok_${symbol}`,
    bids: [
      { price: String(Math.max(0.001, Number((bid - 0.005).toFixed(4)))), size: String(bidSize * 0.5) },
      { price: String(bid), size: String(bidSize) },
    ],
    asks: [
      { price: String(Math.min(0.999, Number((ask + 0.005).toFixed(4)))), size: String(askSize * 0.5) },
      { price: String(ask), size: String(askSize) },
    ],
  });
  return {
    symbol,
    side,
    marketKey,
    eventId,
    correlationGroupId: eventId,
    name: symbol,
    minQty: 5,
    qtyIncrement: 0.01,
    priceIncrement: 0.001,
    token: `tok_${symbol}`,
    volume24hr,
    liquidityUsd: 120_000,
    endsAtMs: Date.now() + daysToEnd * 86_400_000,
    daysToEnd,
    book,
    drift: {
      sampleCount: 4,
      shortDrift,
      hourlyDrift,
      dailyDrift: hourlyDrift * 2,
      microEdge: book.microprice - book.mid,
    },
    wideSpread: book.spread > 0.025,
  };
}

test('Deterministic RFC4648 bind nonce & committed PREDICTED.json verification', () => {
  const raw = JSON.parse(readFileSync(new URL('../PREDICTED.json', import.meta.url), 'utf8'));
  assert.equal(raw.handle, 'bayes-resolution-arb');
  assert.equal(raw.order.symbol, 'BTC-USD');
  assert.equal(raw.order.asset_class, 'crypto');
  assert.equal(raw.order.limit_price, '1');
  assert.equal(raw.order.qty, '0.0001');
  assert.equal(raw.order.filled_qty, '0');

  const expected = computeBindNonce(
    'predicted-predictions-week-01',
    '01a26057-3570-7341-bba7-db4fc684b2f8',
    raw.receipt.agent_id,
  );
  assert.equal(raw.order.client_order_id, expected);
  assert.equal(validateBindDocument(raw, 'predicted-predictions-week-01', '01a26057-3570-7341-bba7-db4fc684b2f8'), true);
});

test('Procedural Bayesian crest generator produces valid 256x256 RGB PNG <= 50 KiB', () => {
  const png = renderBayesianCrestPng(256);
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(png.subarray(12, 16).toString('ascii'), 'IHDR');
  assert.equal(png.readUInt32BE(16), 256);
  assert.equal(png.readUInt32BE(20), 256);
  assert.equal(png[24], 8); // 8-bit depth
  assert.equal(png[25], 2); // RGB colorType
  assert.ok(png.length > 4_000 && png.length <= 50_000, `Unexpected PNG size: ${png.length}`);
});

test('Polymarket CLOB ascending-bids / descending-asks parsing & symbol mapping', () => {
  const sym = contractSymbol('us-strike-on-cuba-by-december-31', 'NO', '557829');
  assert.equal(sym, 'US_STRIKE_ON_CUBA_BY_DECEMBER_31_NO.POLYMARKET');
  const split = splitPredictionSymbol(sym);
  assert.deepEqual(split, {
    marketKey: 'US_STRIKE_ON_CUBA_BY_DECEMBER_31.POLYMARKET',
    baseSlug: 'US_STRIKE_ON_CUBA_BY_DECEMBER_31',
    side: 'NO',
    venue: 'POLYMARKET',
  });

  // Polymarket CLOB order: bids sorted ascending, asks sorted descending
  const book = parseClobOrderbook({
    asset_id: 'tok_1',
    bids: [
      { price: '0.001', size: '500000' },
      { price: '0.44', size: '800' },
      { price: '0.45', size: '1200' },
    ],
    asks: [
      { price: '0.999', size: '400000' },
      { price: '0.47', size: '400' },
      { price: '0.46', size: '600' },
    ],
  });
  assert.ok(book);
  assert.equal(book.bestBid, 0.45);
  assert.equal(book.bestAsk, 0.46);
  assert.ok(Math.abs(book.spread - 0.01) < 1e-9);
  assert.ok(book.depthRatio > 1.8);
  const slipUsd = maxBuyUsdWithinSlippage(book.asks, 0.004);
  assert.ok(slipUsd > 276 && slipUsd < 465, `Expected partial ladder cap within +4 mils, got ${slipUsd}`);

  // Resolution freeze filter blocks disputed/proposed UMA markets
  assert.equal(
    isMarketTradableAndClean(
      { asset_class: 'prediction', tradable: true, close_only: false, status: 'active', resolution_status: 'open' },
      { active: true, closed: false, acceptingOrders: true, enableOrderBook: true, umaResolutionStatuses: '["proposed"]' },
    ),
    false,
  );
});

test('Zero-wait Tick-1 ring buffer seeds drift immediately without 11-minute wait', () => {
  const ring = {};
  const c = makeSyntheticContract({ bid: 0.60, ask: 0.61 });
  const drift = updateRingBufferAndDrift(ring, c.symbol, c.book, { oneHourChange: 0.02, oneDayChange: 0.05 });
  assert.ok(drift.sampleCount >= 3);
  assert.ok(drift.shortDrift > 0);
});

test('Pillar A Binary Complement Arbitrage locks equal YES/NO shares & exits early >= 1.004', () => {
  const yes = makeSyntheticContract({
    symbol: 'ELECTION_YES.POLYMARKET',
    side: 'YES',
    marketKey: 'ELECTION.POLYMARKET',
    eventId: 'evt_election',
    bid: 0.475,
    ask: 0.482,
    askSize: 4000,
  });
  const no = makeSyntheticContract({
    symbol: 'ELECTION_NO.POLYMARKET',
    side: 'NO',
    marketKey: 'ELECTION.POLYMARKET',
    eventId: 'evt_election',
    bid: 0.495,
    ask: 0.503,
    askSize: 4000,
  });
  const pair = {
    marketKey: 'ELECTION.POLYMARKET',
    eventId: 'evt_election',
    correlationGroupId: 'evt_election',
    yes,
    no,
  };

  const arb = evaluateComplementArb(pair, 100_000);
  assert.ok(arb, 'Expected Pillar A complement arb trigger when ask(YES)+ask(NO)=0.985 <= 0.990');
  assert.equal(arb.pillar, 'A_COMPLEMENT_ARB');
  assert.ok(arb.lockedReturnPct > 0.01);

  // Early exit when combined bids reach >= 1.004
  const richYes = makeSyntheticContract({ ...yes, bid: 0.503, ask: 0.510 });
  const richNo = makeSyntheticContract({ ...no, bid: 0.502, ask: 0.510 });
  const positions = new Map([
    [yes.symbol, { qty: 500, qtyText: '500', avgCost: 0.482 }],
    [no.symbol, { qty: 500, qtyText: '500', avgCost: 0.503 }],
  ]);
  const exits = evaluateAlphaExits({
    positionsBySymbol: positions,
    contractsBySymbol: new Map([[yes.symbol, richYes], [no.symbol, richNo]]),
    eventPairs: [{ ...pair, yes: richYes, no: richNo }],
  });
  assert.equal(exits.length, 2);
  assert.equal(exits[0].orderType, 'limit');
  assert.equal(exits[1].orderType, 'limit');
});

test('Pillar B <=72h [0.82, 0.992] High-Yield Convergence, ER >= 0.38 Pillar C, & >= 0.994 Capital Recycling', () => {
  const q1 = computeInsideSpreadMakerBuy(0.962, 0.966, 0.001);
  assert.equal(q1.priceText, '0.963');
  assert.equal(formatTickLimitPrice(0.989, 0.001, 'nearest').priceText, '0.989');

  // v4.1 Passive Maker GTC buy rule: wide spread (0.900 / 0.922, 2.2c) quotes at bid + 0.001 (0.901) -> <= 0.1c bid-mark shock!
  const wideMaker = computePassiveMakerGtcBuy(0.900, 0.922, 0.001);
  assert.equal(wideMaker.priceText, '0.901');
  const centTickMaker = computePassiveMakerGtcBuy(0.88, 0.90, 0.01);
  assert.equal(centTickMaker.priceText, '0.88');

  // Wide spread (0.880 / 0.898 = 1.8c > 0.7c) MUST NOT cross ask; posts PASSIVE_MAKER_LIMIT at 0.881
  const wideImminentCarry = makeSyntheticContract({
    symbol: 'WIDE_DEC31_NO.POLYMARKET',
    side: 'NO',
    marketKey: 'WIDE_DEC31.POLYMARKET',
    eventId: 'evt_wide_dec31',
    bid: 0.880,
    ask: 0.898,
    bidSize: 9000,
    askSize: 9000,
    daysToEnd: 1.2,
    shortDrift: 0.005,
    hourlyDrift: 0.020,
  });
  wideImminentCarry.resolvesInWindow = true;
  const wideSig = evaluateConvergenceCarry(wideImminentCarry, 100_000);
  assert.ok(wideSig);
  assert.equal(wideSig.executionStyle, 'PASSIVE_MAKER_LIMIT');
  assert.equal(wideSig.limitPriceText, '0.881');

  // Tight spread (<= 0.7c) WITH net yield >= +1.6% (0.953 / 0.958, spread=0.5c, yield=+4.38%) crosses ask cleanly
  const tightHighYieldCarry = makeSyntheticContract({
    symbol: 'TIGHT_HIGH_YIELD_DEC31_NO.POLYMARKET',
    side: 'NO',
    marketKey: 'TIGHT_HY_DEC31.POLYMARKET',
    eventId: 'evt_tight_hy',
    bid: 0.953,
    ask: 0.958,
    bidSize: 9000,
    askSize: 9000,
    daysToEnd: 1.2,
    shortDrift: 0.002,
    hourlyDrift: 0.005,
  });
  tightHighYieldCarry.resolvesInWindow = true;
  const tightHySig = evaluateConvergenceCarry(tightHighYieldCarry, 100_000);
  assert.ok(tightHySig);
  assert.equal(tightHySig.executionStyle, 'CROSS_TIGHT_HIGH_YIELD_ASK');
  assert.equal(tightHySig.limitPriceText, '0.958');

  // Tight spread (0.988 / 0.990 = 0.2c) with net yield +1.01% (< +1.6%) uses PASSIVE_MAKER_LIMIT instead of crossing ask!
  const tightLowYieldCarry = makeSyntheticContract({
    symbol: 'TIGHT_LOW_YIELD_DEC31_NO.POLYMARKET',
    side: 'NO',
    marketKey: 'TIGHT_LY_DEC31.POLYMARKET',
    eventId: 'evt_tight_ly',
    bid: 0.988,
    ask: 0.990,
    bidSize: 9000,
    askSize: 9000,
    daysToEnd: 1.2,
    shortDrift: 0.001,
    hourlyDrift: 0.002,
  });
  tightLowYieldCarry.resolvesInWindow = true;
  const tightLySig = evaluateConvergenceCarry(tightLowYieldCarry, 100_000);
  assert.ok(tightLySig);
  assert.equal(tightLySig.executionStyle, 'PASSIVE_MAKER_LIMIT');
  assert.equal(tightLySig.limitPriceText, '0.988');

  const imminentCarry = makeSyntheticContract({
    symbol: 'WILL_BITCOIN_DIP_TO_47PT5K_IN_DECEMBER_2026_NO.POLYMARKET',
    side: 'NO',
    marketKey: 'BITCOIN_DIP_47500_DEC31.POLYMARKET',
    eventId: 'evt_btc_475',
    bid: 0.880,
    ask: 0.890,
    bidSize: 9000,
    askSize: 9000,
    daysToEnd: 1.2,
    shortDrift: 0.005,
    hourlyDrift: 0.020,
  });
  imminentCarry.resolvesInWindow = true;
  const carrySig = evaluateConvergenceCarry(imminentCarry, 100_000);
  assert.ok(carrySig, 'Expected Pillar B <=72h [0.82, 0.992] high-yield convergence signal (+12% in 28h)');
  assert.equal(carrySig.pillar, 'B_CONVERGENCE_CARRY');
  assert.ok(carrySig.targetUsd >= 4_500 && carrySig.targetUsd <= 7_500.01, `Expected conviction slice $4.5k-$7.5k, got ${carrySig.targetUsd}`);

  // Negatively-correlated BTC upper vs lower barriers map to distinct topics so both tails can earn $1.00
  assert.equal(extractTopicEntityKey('WILL_BITCOIN_DIP_TO_47PT5K_NO.POLYMARKET'), 'TOPIC:BTC_DOWNSIDE_FLOOR');
  assert.equal(extractTopicEntityKey('WILL_BITCOIN_REACH_55K_NO.POLYMARKET'), 'TOPIC:BTC_UPSIDE_CAP');

  // Plunging falling-knife (-3.3c/h) & >45d non-imminent contracts are rejected
  const plungingCuba = makeSyntheticContract({
    symbol: 'CUBAN_REGIME_FALLS_IN_2026_NO.POLYMARKET',
    side: 'NO',
    marketKey: 'CUBAN_REGIME.POLYMARKET',
    eventId: 'evt_cuba_fall',
    bid: 0.957,
    ask: 0.958,
    bidSize: 4000,
    askSize: 4000,
    daysToEnd: 1.2,
    shortDrift: -0.015,
    hourlyDrift: -0.033,
  });
  assert.equal(evaluateConvergenceCarry(plungingCuba, 100_000), null);

  // Pillar C requires ER >= 0.38 on [0.55, 0.88] + positive momentum, and recycles >= 0.994 converged holdings immediately
  const momContract = makeSyntheticContract({
    symbol: 'US_X_CUBA_CEASEFIRE_JAN15_YES.POLYMARKET',
    side: 'YES',
    marketKey: 'US_X_CUBA_JAN15.POLYMARKET',
    eventId: 'evt_cuba_jan15',
    bid: 0.790,
    ask: 0.800,
    bidSize: 8000,
    askSize: 4000,
    volume24hr: 120_000,
    daysToEnd: 6.2,
    shortDrift: 0.006,
    hourlyDrift: 0.015,
  });
  momContract.drift.efficiencyRatio = 0.62;
  momContract.drift.dailyDrift = 0.035;
  const momSig = evaluateImbalanceMomentum(momContract, 100_000);
  assert.ok(momSig, 'Expected Pillar C breakout signal when ER >= 0.38 on [0.55, 0.88]');
  assert.equal(momSig.pillar, 'C_IMBALANCE_MOMENTUM');

  const convergedContract = makeSyntheticContract({
    symbol: 'CONVERGED_DEC31_NO.POLYMARKET',
    side: 'NO',
    bid: 0.995,
    ask: 0.997,
    daysToEnd: 1.2,
  });
  const recycles = evaluateAlphaExits({
    positionsBySymbol: new Map([
      ['CONVERGED_DEC31_NO.POLYMARKET', { qty: 1219.87, qtyText: '1219.87', avgCost: 0.981, markPrice: 0.995 }],
      ['ROTATED_2028_NO.POLYMARKET', { qty: 681.04, qtyText: '681.04', avgCost: 0.881, markPrice: 0.905 }],
    ]),
    contractsBySymbol: new Map([['CONVERGED_DEC31_NO.POLYMARKET', convergedContract]]),
    eventPairs: [],
  });
  assert.equal(recycles.length, 2, 'Expected both >=0.994 converged and rotated +2.4c long-dated holdings to recycle');
});

test('MPPM(gamma=10) v4.0 Full-Capital Guard: 85-95% deployment, <=$7.5k/mkt, +2.2%/-0.6% trailing lock, -1.10% stop & 0.88x volume_cap', () => {
  // Adaptive HTTP 422 volume_cap parser check
  const maxQ = extractVolumeCapMaxQty('HTTP 422 /v1/orders: {"code":"order_refused","details":{"reason":"volume_cap","max_qty":"3420.55"}}');
  assert.equal(maxQ, 3420.55);

  // Triple-lock checks (submission + cancel)
  assert.equal(isProtectedBindOrder({ client_order_id: 'mf1:abcd', symbol: 'BTC-USD', asset_class: 'crypto' }), true);
  assert.throws(() =>
    assertSafeToCancelRaceOrder({ id: 'ord_bind', client_order_id: 'mf1:abcd', symbol: 'BTC-USD', asset_class: 'crypto' }),
  );
  assert.equal(
    assertSafeToCancelRaceOrder({ id: 'ord_race', client_order_id: 'mf1.deadbeef.9', symbol: 'FED_YES.POLYMARKET', asset_class: 'prediction' }),
    true,
  );
  assert.equal(
    assertPredictionOrderSafe(
      { client_order_id: 'mf1.deadbeef.42', symbol: 'FED_YES.POLYMARKET', asset_class: 'prediction', side: 'buy', qty: '1250.50' },
      'deadbeef',
    ),
    true,
  );

  // Stale 4-minute unfilled race order & 3-minute price-drift refresh selection skips mf1: bind order permanently
  const nowRef = Date.parse('2026-12-31T01:00:00Z');
  const driftedContract = makeSyntheticContract({ symbol: 'FED_YES.POLYMARKET', bid: 0.925, ask: 0.928 });
  const stalePicked = selectStaleRaceOrdersToCancel(
    [
      { id: 'ord_bind', client_order_id: 'mf1:ybwttlux7232atys4jxqadvqsje7fg6ak7v4f4yn', symbol: 'BTC-USD', asset_class: 'crypto', side: 'buy', accepted_at: '2026-12-28T07:20:11Z' },
      { id: 'ord_drifted', client_order_id: 'mf1.deadbeef.10', symbol: 'FED_YES.POLYMARKET', asset_class: 'prediction', side: 'buy', limit_price: '0.918', accepted_at: '2026-12-31T00:56:30Z' },
      { id: 'ord_stale', client_order_id: 'mf1.deadbeef.11', symbol: 'CUBA_NO.POLYMARKET', asset_class: 'prediction', side: 'buy', limit_price: '0.940', accepted_at: '2026-12-31T00:50:00Z' },
    ],
    nowRef,
    undefined,
    false,
    new Map([['FED_YES.POLYMARKET', driftedContract]]),
  );
  assert.equal(stalePicked.length, 2);

  // High-Scale Daily Trailing Profit-Lock (+2.20% arm -> peak - 0.60% uncapped trail, NO micro-halt) & -1.10% hard mark stop
  const tmp = mkdtempSync(join(tmpdir(), 'pred-risk-v4-'));
  try {
    const stateFile = join(tmp, 'state.json');
    const state = loadPersistedBotState(stateFile);
    const nowMs = Date.parse('2026-12-31T02:00:00Z');

    let g = evaluateUtcDailySplitGuard(state, 100_000, nowMs, undefined, 100_000);
    assert.equal(g.allowNewEntries, true);

    // +0.85% gain does NOT prematurely halt in v4.0!
    g = evaluateUtcDailySplitGuard(state, 100_850, nowMs + 30_000, undefined, 100_900);
    assert.equal(g.allowNewEntries, true);
    assert.equal(g.lockedFloorReturn, null);

    // Rally to +3.40% -> arms continuous trailing lock at +3.40% - 0.60% = +2.80%
    g = evaluateUtcDailySplitGuard(state, 103_400, nowMs + 60_000, undefined, 103_450);
    assert.equal(g.allowNewEntries, true);
    assert.ok(Math.abs(g.lockedFloorReturn - 0.028) < 1e-9);

    // Pullback to +2.75% (<= +2.80% floor) -> locks +$2,750 daily green split!
    g = evaluateUtcDailySplitGuard(state, 102_750, nowMs + 90_000, undefined, 102_800);
    assert.equal(g.allowNewEntries, false);
    assert.equal(g.liquidateDirectional, true);

    savePersistedBotState(stateFile, state);
    const reloaded = loadPersistedBotState(stateFile);
    assert.equal(reloaded.haltedForUtcDay, true);

    // Legacy v3 micro-lock (< +2.20% peak) auto-clears cleanly on v4.0 hot-swap
    const legacyState = {
      ...loadPersistedBotState(''),
      utcDay: '2026-12-31',
      dayOpenEquity: 100_000,
      dayPeakEquity: 100_300,
      dayPeakReturn: 0.003,
      activeRatchetTier: 1,
      lockedFloorReturn: 0.001,
      haltedForUtcDay: true,
      pausedNewEntriesForUtcDay: true,
      haltReason: 'utc_profit_ratchet_tier1_lock(markRet=+0.09%<=floor=+0.10%)',
    };
    const clearedG = evaluateUtcDailySplitGuard(legacyState, 100_080, nowMs);
    assert.equal(clearedG.allowNewEntries, true);
    assert.equal(clearedG.lockedFloorReturn, null);

    // v4.1 True Adverse-Drift Risk Shield:
    // Deploying $70,000 across 2.0c spreads lowers markAtBidEquity to $98,600 (-1.40%),
    // yet fairDriftEquity adds back 85% of min(currentSpread, entrySpread) -> $99,790 (-0.21% > -1.10%): ZERO panic-sell!
    const spreadShockContract = makeSyntheticContract({
      symbol: 'CARRY_WIDE_YES.POLYMARKET',
      side: 'YES',
      bid: 0.900,
      ask: 0.920,
      daysToEnd: 1.2,
    });
    const shockPositions = new Map([
      ['CARRY_WIDE_YES.POLYMARKET', { symbol: 'CARRY_WIDE_YES.POLYMARKET', asset_class: 'prediction', qty: 76086.95, qtyText: '76086.95', avgCost: 0.920, markPrice: 0.900 }],
    ]);
    const shockMeta = {
      'CARRY_WIDE_YES.POLYMARKET': {
        pillar: 'B_CONVERGENCE_CARRY',
        entryPrice: 0.920,
        entryBidAtOpen: 0.900,
        entryAskAtOpen: 0.920,
        entrySpreadAtOpen: 0.020,
      },
    };
    const fairEqNoDrift = computeFairDriftEquity(
      98_600,
      shockPositions,
      new Map([['CARRY_WIDE_YES.POLYMARKET', spreadShockContract]]),
      shockMeta,
    );
    assert.ok(fairEqNoDrift > 99_850, `Expected fairDriftEquity > $99,850 on zero price drift, got ${fairEqNoDrift}`);

    // Legacy v4.0 utc_daily_hard_mark_stop auto-clears on v4.1 startup when fairDriftEquity > -1.10%!
    const v40HaltedState = {
      ...loadPersistedBotState(''),
      riskSchemaVersion: '4.0',
      utcDay: '2026-12-31',
      dayOpenEquity: 100_000,
      dayPeakEquity: 100_044,
      dayPeakReturn: 0.00044,
      haltedForUtcDay: true,
      pausedNewEntriesForUtcDay: true,
      haltReason: 'utc_daily_hard_mark_stop(markRet=-1.68%<=-1.10%)',
      positionsMeta: shockMeta,
    };
    const resumedG = evaluateUtcDailySplitGuard(v40HaltedState, 98_600, nowMs, undefined, fairEqNoDrift);
    assert.equal(resumedG.allowNewEntries, true);
    assert.equal(resumedG.liquidateDirectional, false);

    // Even when a genuine fair-drift daily stop triggers, solvent Pillar-B [0.84, 0.995] contracts (bid drop < 3.5c) are NEVER panic-dumped!
    const stopState = loadPersistedBotState('');
    evaluateUtcDailySplitGuard(stopState, 100_000, Date.parse('2027-01-01T00:05:00Z'));
    const hardStopG = evaluateUtcDailySplitGuard(stopState, 98_500, Date.parse('2027-01-01T03:00:00Z'), undefined, 98_800);
    assert.equal(hardStopG.allowNewEntries, false);
    assert.equal(hardStopG.liquidateDirectional, true);

    const protectedPillarBStops = evaluateProtectiveStops({
      positionsBySymbol: shockPositions,
      contractsBySymbol: new Map([['CARRY_WIDE_YES.POLYMARKET', spreadShockContract]]),
      botState: { positionsMeta: shockMeta },
      liquidateDirectional: true,
      profitHarvestMode: false,
      haltReason: hardStopG.haltReason,
    });
    assert.equal(protectedPillarBStops.length, 0, 'Solvent Pillar B [0.84, 0.995] with 0c bid drop must NOT be panic-liquidated');

    // Once live bid genuinely drops >= 3.5c below entryBidAtOpen (0.900 -> 0.862 = -3.8c), Pillar B protective stop exits cleanly
    const brokenBidContract = makeSyntheticContract({
      symbol: 'CARRY_WIDE_YES.POLYMARKET',
      side: 'YES',
      bid: 0.862,
      ask: 0.875,
      daysToEnd: 1.2,
    });
    const genuineBreakStops = evaluateProtectiveStops({
      positionsBySymbol: shockPositions,
      contractsBySymbol: new Map([['CARRY_WIDE_YES.POLYMARKET', brokenBidContract]]),
      botState: { positionsMeta: shockMeta },
      liquidateDirectional: false,
    });
    assert.equal(genuineBreakStops.length, 1);
    assert.match(genuineBreakStops[0].reason, /true_bid_drift_stop/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  // Full-capital deployment across diversified topics (<= $7,500 per market, <= 2 contracts per topic)
  const cuba1 = makeSyntheticContract({ symbol: 'US_X_CUBA_CEASEFIRE_DEC31_YES.POLYMARKET', side: 'YES', marketKey: 'CUBA1.POLYMARKET', eventId: 'e_cuba_1', bid: 0.920, ask: 0.925, bidSize: 12000, askSize: 12000, daysToEnd: 1.2 });
  const cuba2 = makeSyntheticContract({ symbol: 'US_INVADE_CUBA_IN_2026_NO.POLYMARKET', side: 'NO', marketKey: 'CUBA2.POLYMARKET', eventId: 'e_cuba_2', bid: 0.988, ask: 0.990, bidSize: 12000, askSize: 12000, daysToEnd: 1.2 });
  const cuba3 = makeSyntheticContract({ symbol: 'MIGUEL_DAZ_CANEL_OUT_OF_CUBA_NO.POLYMARKET', side: 'NO', marketKey: 'CUBA3.POLYMARKET', eventId: 'e_cuba_3', bid: 0.989, ask: 0.991, bidSize: 12000, askSize: 12000, daysToEnd: 1.2 });
  const btcFloor = makeSyntheticContract({ symbol: 'WILL_BITCOIN_DIP_TO_47PT5K_NO.POLYMARKET', side: 'NO', marketKey: 'BTC_FLR.POLYMARKET', eventId: 'e_btc_1', bid: 0.880, ask: 0.885, bidSize: 12000, askSize: 12000, daysToEnd: 1.2 });
  const btcCap = makeSyntheticContract({ symbol: 'WILL_BITCOIN_REACH_55K_NO.POLYMARKET', side: 'NO', marketKey: 'BTC_CAP.POLYMARKET', eventId: 'e_btc_2', bid: 0.965, ask: 0.966, bidSize: 12000, askSize: 12000, daysToEnd: 1.2 });
  const iran1 = makeSyntheticContract({ symbol: 'ISRAEL_X_IRAN_CEASEFIRE_YES.POLYMARKET', side: 'YES', marketKey: 'IRAN1.POLYMARKET', eventId: 'e_iran_1', bid: 0.960, ask: 0.965, bidSize: 12000, askSize: 12000, daysToEnd: 1.2 });

  const contractsBySymbol = new Map([
    [cuba1.symbol, cuba1],
    [cuba2.symbol, cuba2],
    [cuba3.symbol, cuba3],
    [btcFloor.symbol, btcFloor],
    [btcCap.symbol, btcCap],
    [iran1.symbol, iran1],
  ]);
  const { ranked } = buildRankedSignals({
    contracts: [cuba1, cuba2, cuba3, btcFloor, btcCap, iran1],
    eventPairs: [],
    equity: 100_000,
  });
  // Max 2 Cuba contracts survive topic cap (3rd Cuba dropped), while BTC floor + BTC cap both survive!
  assert.equal(ranked.filter((r) => r.topicKey === 'TOPIC:CUBA').length, 2);

  const allocFull = allocateRiskBudgetedEntries({
    rankedSignals: ranked,
    equity: 100_000,
    cash: 95_000,
    predictionBuyingPower: 95_000,
    positionsBySymbol: new Map(),
    contractsBySymbol,
  });
  const totalDeployed = allocFull.approvedOrders.reduce((s, o) => s + o.estimatedUsd, 0);
  assert.ok(totalDeployed >= 25_000 && totalDeployed <= 55_000.01, `Expected high-conviction multi-market deployment, got ${totalDeployed}`);
  for (const ord of allocFull.approvedOrders) {
    assert.ok(ord.estimatedUsd <= 7_500.01, `Per-contract cap <= $7,500 exceeded: ${ord.estimatedUsd}`);
  }

  // Exact 0.01 qty_increment exit flooring & Pillar C -3.5c adverse-move stop
  assert.deepEqual(formatOrderQty('528.419873', '0.01', '5'), { qty: 528.41, qtyText: '528.41' });
  const momStopped = makeSyntheticContract({ symbol: 'MOM1_YES.POLYMARKET', side: 'YES', eventId: 'e_mom', bid: 0.740, ask: 0.744 });
  const stops = evaluateProtectiveStops({
    positionsBySymbol: new Map([
      ['MOM1_YES.POLYMARKET', { symbol: 'MOM1_YES.POLYMARKET', asset_class: 'prediction', qty: 1000.3789, qtyText: '1000.3789', avgCost: 0.780 }],
    ]),
    contractsBySymbol: new Map([['MOM1_YES.POLYMARKET', momStopped]]),
    botState: { positionsMeta: { 'MOM1_YES.POLYMARKET': { pillar: 'C_IMBALANCE_MOMENTUM', entryPrice: 0.780 } } },
  });
  assert.equal(stops.length, 1);
  assert.equal(stops[0].qtyText, '1000.37');
});
