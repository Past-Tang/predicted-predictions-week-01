import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { renderBayesianCrestPng } from '../src/avatar.mjs';
import { computeBindNonce, validateBindDocument } from '../src/bind.mjs';
import {
  computeInsideSpreadMakerBuy,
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

test('Pillar B [0.955, 0.993] High-Certainty Convergence Carry & Restricted Pillar C (<= $600)', () => {
  const q1 = computeInsideSpreadMakerBuy(0.962, 0.966, 0.001);
  assert.equal(q1.priceText, '0.963');
  assert.equal(formatTickLimitPrice(0.989, 0.001, 'nearest').priceText, '0.989');

  const noCarry = makeSyntheticContract({
    symbol: 'BITCOIN_DIP_35K_DEC31_NO.POLYMARKET',
    side: 'NO',
    marketKey: 'BITCOIN_DIP_35K_DEC31.POLYMARKET',
    eventId: 'evt_btc_35k',
    bid: 0.962,
    ask: 0.966,
    bidSize: 5000,
    askSize: 3000,
    daysToEnd: 3.5,
    shortDrift: 0.001,
    hourlyDrift: 0.001,
  });
  noCarry.resolvesInWindow = true;
  const carrySig = evaluateConvergenceCarry(noCarry, 100_000);
  assert.ok(carrySig, 'Expected Pillar B passive-maker convergence signal in [0.955, 0.993] with spread <= 0.005');
  assert.equal(carrySig.pillar, 'B_CONVERGENCE_CARRY');
  assert.equal(carrySig.executionStyle, 'PASSIVE_MAKER_LIMIT');
  assert.equal(carrySig.limitPriceText, '0.963');

  // Ultra-tight <=0.002 spread in [0.955, 0.993] with resolution gain >= 6x spread crosses ask directly
  const ultraTightCarry = makeSyntheticContract({
    symbol: 'ULTRA_TIGHT_DEC31_NO.POLYMARKET',
    side: 'NO',
    marketKey: 'ULTRA_TIGHT_DEC31.POLYMARKET',
    eventId: 'evt_ultra_tight',
    bid: 0.985,
    ask: 0.987,
    bidSize: 5000,
    askSize: 3000,
    daysToEnd: 3.5,
    shortDrift: 0.001,
    hourlyDrift: 0.001,
  });
  ultraTightCarry.resolvesInWindow = true;
  const ultraSig = evaluateConvergenceCarry(ultraTightCarry, 100_000);
  assert.ok(ultraSig);
  assert.equal(ultraSig.executionStyle, 'CROSS_ULTRA_TIGHT_ASK');
  assert.equal(ultraSig.limitPriceText, '0.987');

  // In-window (3.5d) settlement ranks strictly ahead of medium-dated (110d) carry; falling-knife (-3c/h) & >200d rejected
  const mediumDatedCarry = makeSyntheticContract({
    symbol: 'FRENCH_2027_HOLLANDE_NO.POLYMARKET',
    side: 'NO',
    marketKey: 'FRENCH_2027_HOLLANDE.POLYMARKET',
    eventId: 'evt_fr_110',
    bid: 0.962,
    ask: 0.966,
    bidSize: 5000,
    askSize: 3000,
    daysToEnd: 110,
    shortDrift: 0.001,
    hourlyDrift: 0.001,
  });
  mediumDatedCarry.resolvesInWindow = false;
  const mediumSig = evaluateConvergenceCarry(mediumDatedCarry, 100_000);
  assert.ok(mediumSig && carrySig.score > mediumSig.score);

  const plungingCuba = makeSyntheticContract({
    symbol: 'CUBAN_REGIME_FALLS_IN_2026_NO.POLYMARKET',
    side: 'NO',
    marketKey: 'CUBAN_REGIME.POLYMARKET',
    eventId: 'evt_cuba_fall',
    bid: 0.957,
    ask: 0.958,
    bidSize: 4000,
    askSize: 4000,
    daysToEnd: 3.5,
    shortDrift: -0.015,
    hourlyDrift: -0.033,
  });
  assert.equal(evaluateConvergenceCarry(plungingCuba, 100_000), null);

  // Restricted Pillar C requires spread <= 0.003, vol >= $75k, depth >= 2.4x, and caps size <= $600
  const momContract = makeSyntheticContract({
    symbol: 'RATE_CUT_MARCH_YES.POLYMARKET',
    side: 'YES',
    marketKey: 'RATE_CUT_MARCH.POLYMARKET',
    eventId: 'evt_rate_march',
    bid: 0.540,
    ask: 0.543,
    bidSize: 8000,
    askSize: 2000,
    volume24hr: 150_000,
    shortDrift: 0.004,
    hourlyDrift: 0.008,
  });
  const momSig = evaluateImbalanceMomentum(momContract, 100_000);
  assert.ok(momSig, 'Expected restricted Pillar C passive maker signal when spread<=0.003, vol>=75k, depth>=2.4x');
  assert.equal(momSig.pillar, 'C_IMBALANCE_MOMENTUM');
  assert.ok(momSig.targetUsd <= 600.01, `Expected Pillar C capped <= $600, got ${momSig.targetUsd}`);
});

test('MPPM(gamma=10) v3 Risk Guard: >=86% cash reserve, $1.2k/$2.4k caps, topic dedup, 0.01 qty_increment floor & 10m 422 backoff', () => {
  // Triple-lock checks (submission + cancel)
  assert.equal(isProtectedBindOrder({ client_order_id: 'mf1:abcd', symbol: 'BTC-USD', asset_class: 'crypto' }), true);
  assert.throws(() =>
    assertSafeToCancelRaceOrder({ id: 'ord_bind', client_order_id: 'mf1:abcd', symbol: 'BTC-USD', asset_class: 'crypto' }),
  );
  assert.equal(
    assertSafeToCancelRaceOrder({ id: 'ord_race', client_order_id: 'mf1.deadbeef.9', symbol: 'FED_YES.POLYMARKET', asset_class: 'prediction' }),
    true,
  );
  assert.throws(() =>
    assertPredictionOrderSafe(
      { client_order_id: 'mf1.deadbeef.1', symbol: 'BTC-USD', asset_class: 'crypto', side: 'buy' },
      'deadbeef',
    ),
  );
  assert.equal(
    assertPredictionOrderSafe(
      { client_order_id: 'mf1.deadbeef.42', symbol: 'FED_YES.POLYMARKET', asset_class: 'prediction', side: 'buy' },
      'deadbeef',
    ),
    true,
  );

  // Stale 15-minute unfilled race order & 3-minute price-drift refresh selection skips mf1: bind order permanently
  const nowRef = Date.parse('2026-12-28T01:00:00Z');
  const driftedContract = makeSyntheticContract({ symbol: 'FED_YES.POLYMARKET', bid: 0.925, ask: 0.928 });
  const stalePicked = selectStaleRaceOrdersToCancel(
    [
      { id: 'ord_bind', client_order_id: 'mf1:pr5tq5kflaqxbpz3j2i7gscgd2mslvkazuxqotx7', symbol: 'BTC-USD', asset_class: 'crypto', side: 'buy', accepted_at: '2026-12-27T16:52:47Z' },
      { id: 'ord_drifted', client_order_id: 'mf1.deadbeef.10', symbol: 'FED_YES.POLYMARKET', asset_class: 'prediction', side: 'buy', limit_price: '0.918', accepted_at: '2026-12-28T00:55:00Z' },
      { id: 'ord_stale', client_order_id: 'mf1.deadbeef.11', symbol: 'CUBA_NO.POLYMARKET', asset_class: 'prediction', side: 'buy', limit_price: '0.940', accepted_at: '2026-12-28T00:40:00Z' },
    ],
    nowRef,
    undefined,
    false,
    new Map([['FED_YES.POLYMARKET', driftedContract]]),
  );
  assert.equal(stalePicked.length, 2);
  assert.equal(stalePicked[0].reason, 'price_drift_refresh');
  assert.equal(stalePicked[1].reason, 'stale_15m_timeout');

  // Two-stage UTC split protection & early green-split profit-lock ratchet (+0.22%->+0.10%, +0.45%->+0.28%, +0.80%->+0.55%)
  const tmp = mkdtempSync(join(tmpdir(), 'pred-risk-v2-'));
  try {
    const stateFile = join(tmp, 'state.json');
    const state = loadPersistedBotState(stateFile);
    const nowMs = Date.parse('2026-12-28T02:00:00Z');

    let g = evaluateUtcDailySplitGuard(state, 100_000, nowMs, undefined, 100_000);
    assert.equal(g.allowNewEntries, true);

    // At -0.32% mark-at-bid equity while mid-valued equity is -0.05%: PAUSE NEW ENTRIES ONLY (NO market dump!)
    g = evaluateUtcDailySplitGuard(state, 99_680, nowMs + 30_000, undefined, 99_950);
    assert.equal(g.allowNewEntries, false);
    assert.equal(g.liquidateDirectional, false);

    // Next UTC day resets cleanly; rally +0.48% mark-at-bid -> activates Tier 2 (+0.45% -> lock +0.28% floor)
    g = evaluateUtcDailySplitGuard(state, 100_000, Date.parse('2026-12-29T00:05:00Z'), undefined, 100_000);
    assert.equal(g.allowNewEntries, true);
    g = evaluateUtcDailySplitGuard(state, 100_480, Date.parse('2026-12-29T01:00:00Z'), undefined, 100_520);
    assert.equal(g.activeRatchetTier, 2);
    assert.equal(g.lockedFloorReturn, 0.0028);

    // Retrace to +0.26% mark-at-bid -> harvests locked green split!
    g = evaluateUtcDailySplitGuard(state, 100_260, Date.parse('2026-12-29T02:00:00Z'), undefined, 100_300);
    assert.equal(g.allowNewEntries, false);
    assert.equal(g.liquidateDirectional, true);

    savePersistedBotState(stateFile, state);
    const reloaded = loadPersistedBotState(stateFile);
    assert.equal(reloaded.activeRatchetTier, 2);

    // True mid-valued drawdown <= -0.60% triggers emergency close
    const emergencyState = loadPersistedBotState('');
    evaluateUtcDailySplitGuard(emergencyState, 100_000, Date.parse('2026-12-30T00:01:00Z'), undefined, 100_000);
    const emG = evaluateUtcDailySplitGuard(emergencyState, 99_300, Date.parse('2026-12-30T02:00:00Z'), undefined, 99_380);
    assert.equal(emG.liquidateDirectional, true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  // >= 86% USD cash reserve, <= $1,200 per contract, <= $2,400 per-cycle staggered cap, & Topic Deduplication!
  const cuba1 = makeSyntheticContract({ symbol: 'US_STRIKE_ON_CUBA_NO.POLYMARKET', side: 'NO', eventId: 'e_cuba_1', bid: 0.971, ask: 0.973 });
  const cuba2 = makeSyntheticContract({ symbol: 'US_INVADE_CUBA_IN_2026_NO.POLYMARKET', side: 'NO', eventId: 'e_cuba_2', bid: 0.968, ask: 0.970 });
  const cuba3 = makeSyntheticContract({ symbol: 'MIGUEL_DAZ_CANEL_OUT_AS_LEADER_OF_CUBA_NO.POLYMARKET', side: 'NO', eventId: 'e_cuba_3', bid: 0.965, ask: 0.967 });
  const btc1 = makeSyntheticContract({ symbol: 'WILL_BITCOIN_DIP_TO_35000_NO.POLYMARKET', side: 'NO', eventId: 'e_btc_1', bid: 0.988, ask: 0.990 });
  const fed1 = makeSyntheticContract({ symbol: 'WILL_THE_FED_INCREASE_RATES_NO.POLYMARKET', side: 'NO', eventId: 'e_fed_1', bid: 0.992, ask: 0.993 });

  assert.equal(extractTopicEntityKey(cuba1.symbol), 'TOPIC:CUBA');
  assert.equal(extractTopicEntityKey(cuba2.symbol), 'TOPIC:CUBA');
  assert.equal(extractTopicEntityKey(cuba3.symbol), 'TOPIC:CUBA');

  const contractsBySymbol = new Map([
    [cuba1.symbol, cuba1],
    [cuba2.symbol, cuba2],
    [cuba3.symbol, cuba3],
    [btc1.symbol, btc1],
    [fed1.symbol, fed1],
  ]);
  const { ranked } = buildRankedSignals({
    contracts: [cuba1, cuba2, cuba3, btc1, fed1],
    eventPairs: [],
    equity: 100_000,
  });
  // All 3 Cuba contracts collapse to at most 1 TOPIC:CUBA entry!
  const cubaRanked = ranked.filter((r) => r.topicKey === 'TOPIC:CUBA');
  assert.equal(cubaRanked.length, 1);

  // Cash at $85,800 (< 86% of $100,000 equity) -> 0 new buys allowed
  const allocBlocked = allocateRiskBudgetedEntries({
    rankedSignals: ranked,
    equity: 100_000,
    cash: 85_800,
    positionsBySymbol: new Map(),
    contractsBySymbol,
  });
  assert.equal(allocBlocked.approvedOrders.length, 0);

  // Full $100,000 cash -> staggered slices obey <= $900 per slice and <= $2,400 per cycle
  const allocStaggered = allocateRiskBudgetedEntries({
    rankedSignals: ranked,
    equity: 100_000,
    cash: 100_000,
    positionsBySymbol: new Map(),
    contractsBySymbol,
  });
  const cycleCommitted = allocStaggered.approvedOrders.reduce((s, o) => s + o.estimatedUsd, 0);
  assert.ok(cycleCommitted > 0 && cycleCommitted <= 2_400.01, `Expected <= $2,400 per cycle, got ${cycleCommitted}`);
  for (const ord of allocStaggered.approvedOrders) {
    assert.ok(ord.estimatedUsd <= 900.01);
  }

  // Exact 0.01 qty_increment exit flooring & residual dust skipping + 10m HTTP 422 backoff
  assert.deepEqual(formatOrderQty('528.419873', '0.01', '5'), { qty: 528.41, qtyText: '528.41' });
  assert.equal(formatOrderQty('4.994', '0.01', '5'), null);
  assert.equal(formatOrderQty('0.004', '0.01', '0.01'), null);

  const backoffState = loadPersistedBotState('');
  recordOrderRejectBackoff(backoffState, cuba1.symbol, 1_000_000);
  assert.equal(isSymbolInOrderBackoff(backoffState, cuba1.symbol, 1_000_000 + 5 * 60_000), true);
  assert.equal(isSymbolInOrderBackoff(backoffState, cuba1.symbol, 1_000_000 + 11 * 60_000), false);

  // Protective stop floors non-2-decimal position qty ("1000.3789") strictly to "1000.37" and skips dust ("2.45" < minQty 5)
  const thesisBrokenContract = makeSyntheticContract({ symbol: 'MKT1_NO.POLYMARKET', side: 'NO', eventId: 'e1', bid: 0.910, ask: 0.914 });
  const stops = evaluateProtectiveStops({
    positionsBySymbol: new Map([
      ['MKT1_NO.POLYMARKET', { symbol: 'MKT1_NO.POLYMARKET', asset_class: 'prediction', qty: 1000.3789, qtyText: '1000.3789', avgCost: 0.962 }],
      ['DUST_NO.POLYMARKET', { symbol: 'DUST_NO.POLYMARKET', asset_class: 'prediction', qty: 2.456, qtyText: '2.456', avgCost: 0.962 }],
    ]),
    contractsBySymbol: new Map([
      ['MKT1_NO.POLYMARKET', thesisBrokenContract],
      ['DUST_NO.POLYMARKET', { ...thesisBrokenContract, symbol: 'DUST_NO.POLYMARKET' }],
    ]),
    botState: { positionsMeta: { 'MKT1_NO.POLYMARKET': { pillar: 'B_CONVERGENCE_CARRY', entryPrice: 0.962 } } },
  });
  assert.equal(stops.length, 1);
  assert.equal(stops[0].qtyText, '1000.37');
  assert.equal(stops[0].orderType, 'limit');
});
