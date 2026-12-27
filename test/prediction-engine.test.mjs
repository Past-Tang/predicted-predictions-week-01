import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { renderBayesianCrestPng } from '../src/avatar.mjs';
import { computeBindNonce, validateBindDocument } from '../src/bind.mjs';
import {
  contractSymbol,
  isMarketTradableAndClean,
  maxBuyUsdWithinSlippage,
  parseClobOrderbook,
  splitPredictionSymbol,
  updateRingBufferAndDrift,
} from '../src/polymarket-feeds.mjs';
import {
  allocateRiskBudgetedEntries,
  assertPredictionOrderSafe,
  evaluateProtectiveStops,
  evaluateUtcDailySplitGuard,
  isProtectedBindOrder,
  loadPersistedBotState,
  savePersistedBotState,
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
      { price: String(Math.max(0.01, bid - 0.01)), size: String(bidSize * 0.5) },
      { price: String(bid), size: String(bidSize) },
    ],
    asks: [
      { price: String(Math.min(0.99, ask + 0.01)), size: String(askSize * 0.5) },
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
  assert.equal(raw.handle, 'bayes-event-arb');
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
});

test('Pillar B Convergence Carry (YES & NO legs) and Pillar C CLOB Imbalance Momentum', () => {
  const noCarry = makeSyntheticContract({
    symbol: 'ALIEN_LANDING_2026_NO.POLYMARKET',
    side: 'NO',
    marketKey: 'ALIEN_LANDING_2026.POLYMARKET',
    eventId: 'evt_alien',
    bid: 0.932,
    ask: 0.940,
    bidSize: 5000,
    askSize: 3000,
    daysToEnd: 4,
    shortDrift: 0.001,
    hourlyDrift: 0.002,
  });
  const carrySig = evaluateConvergenceCarry(noCarry, 100_000);
  assert.ok(carrySig, 'Expected Pillar B to capture high-probability NO leg in [0.87, 0.975]');
  assert.equal(carrySig.pillar, 'B_CONVERGENCE_CARRY');

  // Near-term (4d) carry ranks strictly ahead of distant (120d) carry and filters stagnant (>180d) contracts
  const mediumDatedCarry = makeSyntheticContract({
    ...noCarry,
    symbol: 'DISTANT_120D_NO.POLYMARKET',
    eventId: 'evt_distant_120',
    daysToEnd: 120,
  });
  const mediumSig = evaluateConvergenceCarry(mediumDatedCarry, 100_000);
  assert.ok(mediumSig && carrySig.score > mediumSig.score);

  const stagnant680d = makeSyntheticContract({
    ...noCarry,
    symbol: 'STAGNANT_2028_NO.POLYMARKET',
    eventId: 'evt_stagnant_2028',
    daysToEnd: 680,
    bidSize: 1800,
    askSize: 1500,
    shortDrift: 0.0002,
  });
  assert.equal(evaluateConvergenceCarry(stagnant680d, 100_000), null);

  const momContract = makeSyntheticContract({
    symbol: 'RATE_CUT_MARCH_YES.POLYMARKET',
    side: 'YES',
    marketKey: 'RATE_CUT_MARCH.POLYMARKET',
    eventId: 'evt_rate_march',
    bid: 0.540,
    ask: 0.548,
    bidSize: 6000,
    askSize: 1800,
    volume24hr: 150_000,
    shortDrift: 0.009,
    hourlyDrift: 0.015,
  });
  const momSig = evaluateImbalanceMomentum(momContract, 100_000);
  assert.ok(momSig, 'Expected Pillar C momentum trigger on >= 1.65x bid depth imbalance + positive drift');
  assert.equal(momSig.pillar, 'C_IMBALANCE_MOMENTUM');
});

test('MPPM(gamma=10) Risk Guard: 25% cash buffer, 8% cap, -0.70% UTC hard stop, 4-tier ratchet & triple-lock', () => {
  // Triple-lock checks
  assert.equal(isProtectedBindOrder({ client_order_id: 'mf1:abcd', symbol: 'BTC-USD', asset_class: 'crypto' }), true);
  assert.throws(() =>
    assertPredictionOrderSafe(
      { client_order_id: 'mf1.deadbeef.1', symbol: 'BTC-USD', asset_class: 'crypto', side: 'buy' },
      'deadbeef',
    ),
  );
  assert.throws(() =>
    assertPredictionOrderSafe(
      { client_order_id: 'untagged-1', symbol: 'FED_YES.POLYMARKET', asset_class: 'prediction', side: 'buy' },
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

  // 4-Tier UTC Profit-Lock Ratchet & persistence
  const tmp = mkdtempSync(join(tmpdir(), 'pred-risk-'));
  try {
    const stateFile = join(tmp, 'state.json');
    const state = loadPersistedBotState(stateFile);
    const nowMs = Date.parse('2026-12-27T10:00:00Z');

    let g = evaluateUtcDailySplitGuard(state, 100_000, nowMs);
    assert.equal(g.allowNewEntries, true);

    // Rally +1.60% -> activates Tier 2 (+1.45% trigger -> +0.95% locked floor)
    g = evaluateUtcDailySplitGuard(state, 101_600, nowMs + 60_000);
    assert.equal(g.activeRatchetTier, 2);
    assert.equal(g.lockedFloorReturn, 0.0095);
    assert.equal(g.allowNewEntries, true);

    // Retrace to +0.90% (below +0.95% floor) -> locks profit for the UTC split!
    g = evaluateUtcDailySplitGuard(state, 100_900, nowMs + 120_000);
    assert.equal(g.allowNewEntries, false);
    assert.equal(g.liquidateDirectional, true);

    savePersistedBotState(stateFile, state);
    const reloaded = loadPersistedBotState(stateFile);
    assert.equal(reloaded.activeRatchetTier, 2);
    assert.equal(reloaded.haltedForUtcDay, true);

    // Next UTC day resets split guard cleanly
    const nextDayG = evaluateUtcDailySplitGuard(reloaded, 100_900, Date.parse('2026-12-28T00:01:00Z'));
    assert.equal(nextDayG.allowNewEntries, true);
    assert.equal(nextDayG.activeRatchetTier, 0);

    // -0.70% UTC Daily Hard Stop check
    const stopG = evaluateUtcDailySplitGuard(reloaded, 100_900 * (1 - 0.0075), Date.parse('2026-12-28T02:00:00Z'));
    assert.equal(stopG.allowNewEntries, false);
    assert.equal(stopG.liquidateDirectional, true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  // Cash buffer (>= 25% USD cash) & per-position -8% stop-loss
  const c1 = makeSyntheticContract({ symbol: 'MKT1_YES.POLYMARKET', eventId: 'e1', bid: 0.90, ask: 0.91 });
  const contractsBySymbol = new Map([[c1.symbol, c1]]);
  const { ranked } = buildRankedSignals({ contracts: [c1], eventPairs: [], equity: 100_000 });
  const allocBlocked = allocateRiskBudgetedEntries({
    rankedSignals: ranked,
    equity: 100_000,
    cash: 24_500, // Below 25% reserve -> 0 new buys allowed
    positionsBySymbol: new Map(),
    contractsBySymbol,
  });
  assert.equal(allocBlocked.approvedOrders.length, 0);

  // Per-position -8% stop-loss triggers exit
  const droppedContract = makeSyntheticContract({ symbol: 'MKT1_YES.POLYMARKET', eventId: 'e1', bid: 0.81, ask: 0.82 });
  const stops = evaluateProtectiveStops({
    positionsBySymbol: new Map([['MKT1_YES.POLYMARKET', { symbol: 'MKT1_YES.POLYMARKET', asset_class: 'prediction', qty: 100, qtyText: '100', avgCost: 0.90 }]]),
    contractsBySymbol: new Map([['MKT1_YES.POLYMARKET', droppedContract]]),
    botState: { positionsMeta: { 'MKT1_YES.POLYMARKET': { entryPrice: 0.90 } } },
  });
  assert.equal(stops.length, 1);

  // Trailing profit-giveback stop harvests +7% peak winner on -3.8% pullback
  const retracedWinner = makeSyntheticContract({ symbol: 'MKT2_YES.POLYMARKET', eventId: 'e2', bid: 0.618, ask: 0.625 });
  const trailingStops = evaluateProtectiveStops({
    positionsBySymbol: new Map([['MKT2_YES.POLYMARKET', { symbol: 'MKT2_YES.POLYMARKET', asset_class: 'prediction', qty: 200, qtyText: '200', avgCost: 0.60 }]]),
    contractsBySymbol: new Map([['MKT2_YES.POLYMARKET', retracedWinner]]),
    botState: { positionsMeta: { 'MKT2_YES.POLYMARKET': { entryPrice: 0.60, peakBid: 0.644 } } },
  });
  assert.equal(trailingStops.length, 1);
  assert.match(trailingStops[0].reason, /trailing_profit_stop/);
});
