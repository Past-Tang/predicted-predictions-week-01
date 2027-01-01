// Bayes Event Arb — Live Prediction Market Daemon for predicted-predictions-week-01 (Node 22+, stdlib only).
// Combines live predicted.gg prediction contract discovery, zero-wait Polymarket CLOB microstructure feeds,
// 3-pillar Bayesian alpha (Complement Arb, Near-Term Convergence Carry, CLOB Depth-Imbalance Momentum),
// and strict MPPM(gamma=10) UTC daily split risk management.
//
// Usage:
//   Live race daemon: CT_API_KEY=... RACE_COMMIT8=<8hex> BOT_STATE_FILE=... node src/bot.mjs
//   Zero-order live dry-run: CT_API_KEY=... node src/bot.mjs --dry-run

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { discoverOpenPredictionUniverse, formatOrderQty } from './polymarket-feeds.mjs';
import {
  DEFAULT_RISK_CONFIG,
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
} from './risk.mjs';
import { buildRankedSignals, evaluateAlphaExits } from './signals.mjs';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;

async function predictedApiJson(baseUrl, apiKey, path, init = {}) {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const res = await fetch(`${cleanBase}${path}`, {
      ...init,
      signal: AbortSignal.timeout(25_000),
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
        ...(init.headers ?? {}),
      },
    });
    const text = await res.text();
    // Retry 503 signing_unavailable idempotently with same client_order_id during receipt key rotation
    if (res.status === 503 && attempt < 3) {
      await new Promise((r) => setTimeout(r, 350 * attempt));
      continue;
    }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 320)}`);
    }
    return JSON.parse(text);
  }
  throw new Error(`Exhausted retries for ${path}`);
}

export function extractVolumeCapMaxQty(errorMessage) {
  const idx = String(errorMessage ?? '').indexOf('{');
  if (idx < 0) return null;
  try {
    const parsed = JSON.parse(String(errorMessage).slice(idx));
    if (parsed?.details?.reason === 'volume_cap') {
      const maxQty = Number(parsed.details.max_qty);
      if (Number.isFinite(maxQty) && maxQty > 0) return maxQty;
    }
  } catch {
    return null;
  }
  return null;
}

function parseCliFlags(argv) {
  const args = new Set(argv.slice(2));
  return {
    dryRun: args.has('--dry-run') || process.env.DRY_RUN === '1',
    once: args.has('--once') || args.has('--dry-run') || process.env.ONCE === '1',
  };
}

export async function runCycle(runtime) {
  const { baseUrl, apiKey, commit8, dryRun, stateFile, botState, riskConfig } = runtime;
  const nowIso = new Date().toISOString();

  const [account, posPage, openOrdersPage] = await Promise.all([
    predictedApiJson(baseUrl, apiKey, '/v1/account'),
    predictedApiJson(baseUrl, apiKey, '/v1/positions'),
    predictedApiJson(baseUrl, apiKey, '/v1/orders?status=open&limit=100'),
  ]);

  const equity = Number(account.equity ?? 0);
  const cash = Number(account.cash ?? 0);
  const cashReservedDomain = (account.domains ?? []).find((d) => d.domain === 'cash_reserved');
  const predictionBuyingPower = Number(cashReservedDomain?.buying_power ?? account.cash ?? 0);
  if (!(equity > 0)) {
    throw new Error(`Invalid account equity: ${account.equity}`);
  }

  // Verify resting mf1: bind order remains untouched and classify open prediction race orders
  const openOrders = openOrdersPage.items ?? [];
  const bindOrdersCount = openOrders.filter((o) => isProtectedBindOrder(o)).length;
  const openPredictionOrders = openOrders.filter((o) => !isProtectedBindOrder(o) && o.asset_class === 'prediction');

  const positionsBySymbol = new Map();
  for (const p of posPage.items ?? []) {
    if (isProtectedBindOrder(p)) continue;
    const qty = Number(p.qty ?? 0);
    if (qty > 0) {
      positionsBySymbol.set(String(p.symbol), {
        symbol: String(p.symbol),
        asset_class: String(p.asset_class ?? 'prediction'),
        qty,
        qtyText: String(p.qty),
        avgCost: Number(p.avg_cost ?? 0),
        markPrice: p.mark_price !== undefined ? Number(p.mark_price) : null,
        eventId: p.event_id || null,
      });
    }
  }

  // 1) Live predicted.gg prediction contract discovery + Polymarket Gamma/CLOB orderbook enrichment
  const universe = await discoverOpenPredictionUniverse({
    baseUrl,
    apiKey,
    ringBuffer: botState.ringBuffer,
    maxSpread: 0.030,
    maxGammaPages: 20,
  });

  // Enrich any rotated/close_only held positions with exact predicted.gg instrument increments & expiration
  for (const [sym, pos] of positionsBySymbol.entries()) {
    const knownInst = universe.instrumentsBySymbol.get(sym);
    if (knownInst) {
      pos.priceIncrement = Number(knownInst.price_increment ?? 0.001) || 0.001;
      pos.qtyIncrement = Number(knownInst.qty_increment ?? 0.01) || 0.01;
      pos.minQty = Number(knownInst.min_qty ?? 5) || 5;
      pos.expiration = knownInst.expiration || null;
      pos.eventId = pos.eventId || knownInst.event_id || null;
    } else {
      try {
        const instDoc = await predictedApiJson(baseUrl, apiKey, `/v1/instruments/${encodeURIComponent(sym)}`);
        pos.priceIncrement = Number(instDoc?.price_increment ?? 0.01) || 0.01;
        pos.qtyIncrement = Number(instDoc?.qty_increment ?? 0.01) || 0.01;
        pos.minQty = Number(instDoc?.min_qty ?? 5) || 5;
        pos.expiration = instDoc?.expiration || null;
        pos.eventId = pos.eventId || instDoc?.event_id || null;
      } catch {
        pos.priceIncrement = 0.01;
        pos.qtyIncrement = 0.01;
        pos.minQty = 5;
      }
    }
  }

  // 2) Compute fairDriftEquity (neutralizing entry ask-bid spread mark shock) & evaluate UTC daily split guard
  const midEquity = computeMidValuedEquity(equity, positionsBySymbol, universe.contractsBySymbol);
  const fairDriftEquity = computeFairDriftEquity(
    equity,
    positionsBySymbol,
    universe.contractsBySymbol,
    botState.positionsMeta,
  );
  const splitGuard = evaluateUtcDailySplitGuard(botState, equity, Date.now(), riskConfig, fairDriftEquity);

  // 3) Cancel/refresh stale (>=15m or drifted >=0.4c behind bid after 3m) unfilled race limit orders (triple-locked against mf1: bind order)
  const staleOrders = selectStaleRaceOrdersToCancel(
    openPredictionOrders,
    Date.now(),
    riskConfig,
    !splitGuard.allowNewEntries,
    universe.contractsBySymbol,
    positionsBySymbol,
  );
  const cancelledOrderIds = new Set();
  for (const stale of staleOrders) {
    assertSafeToCancelRaceOrder({
      id: stale.id,
      client_order_id: stale.client_order_id,
      symbol: stale.symbol,
      asset_class: 'prediction',
    });
    if (dryRun) {
      console.log(`  [DRY-RUN CANCEL] ${stale.id} (${stale.symbol} age=${stale.ageSec}s)`);
      cancelledOrderIds.add(stale.id);
      continue;
    }
    try {
      await predictedApiJson(baseUrl, apiKey, `/v1/orders/${encodeURIComponent(stale.id)}`, { method: 'DELETE' });
      cancelledOrderIds.add(stale.id);
      console.log(`  [CANCEL STALE] ${stale.id} (${stale.symbol} age=${stale.ageSec}s)`);
    } catch (err) {
      console.warn(`  [CANCEL SKIPPED] ${stale.id}: ${err.message}`);
    }
  }

  const remainingOpenBuys = openPredictionOrders.filter(
    (o) => o.side === 'buy' && !cancelledOrderIds.has(o.id),
  );
  const symbolsWithOpenSell = new Set(
    openPredictionOrders.filter((o) => o.side === 'sell' && !cancelledOrderIds.has(o.id)).map((o) => String(o.symbol)),
  );

  // 4) Protective mid-price stops & disciplined bid-limit profit harvest on existing prediction positions
  const protectiveExits = evaluateProtectiveStops({
    positionsBySymbol,
    contractsBySymbol: universe.contractsBySymbol,
    botState,
    liquidateDirectional: splitGuard.liquidateDirectional,
    profitHarvestMode: splitGuard.profitHarvestMode,
    haltReason: splitGuard.haltReason,
    config: riskConfig,
  }).filter((e) => !symbolsWithOpenSell.has(e.symbol));

  const exitedSymbols = new Set(protectiveExits.map((e) => e.symbol));
  const alphaExits = splitGuard.liquidateDirectional
    ? []
    : evaluateAlphaExits({
        positionsBySymbol,
        contractsBySymbol: universe.contractsBySymbol,
        eventPairs: universe.eventPairs,
        positionMeta: botState.positionsMeta,
      }).filter((e) => !exitedSymbols.has(e.symbol) && !symbolsWithOpenSell.has(e.symbol));

  const allExits = [...protectiveExits, ...alphaExits];

  // 4) Score 3-pillar Bayesian alpha signals & apply MPPM(gamma=10) cash/correlation/L2-depth budget
  const cycleNowMs = Date.now();
  const { ranked, counts } = buildRankedSignals({
    contracts: universe.contracts,
    eventPairs: universe.eventPairs,
    equity,
    config: { ...riskConfig, nowMs: cycleNowMs },
  });

  const postExitPositions = new Map(positionsBySymbol);
  let projectedCash = cash;
  let projectedBp = predictionBuyingPower;
  for (const ex of allExits) {
    // Only credit immediate cash proceeds for immediate marketable exits; patient passive maker unwinds credit cash once filled
    if (!ex.patientFarDatedUnwind) {
      const c = universe.contractsBySymbol.get(ex.symbol);
      const estProceeds = ex.qty * (c?.book?.bestBid ?? postExitPositions.get(ex.symbol)?.avgCost ?? 0);
      projectedCash += estProceeds;
      projectedBp += estProceeds;
      postExitPositions.delete(ex.symbol);
    }
  }

  const allocation = allocateRiskBudgetedEntries({
    rankedSignals: ranked,
    equity,
    cash: projectedCash,
    predictionBuyingPower: projectedBp,
    positionsBySymbol: postExitPositions,
    openRaceBuyOrders: remainingOpenBuys,
    contractsBySymbol: universe.contractsBySymbol,
    allowNewEntries: splitGuard.allowNewEntries,
    botState,
    nowMs: Date.now(),
    config: riskConfig,
  });

  console.log(
    `[${nowIso}] mode=${dryRun ? 'DRY-RUN' : 'LIVE'} markEq=$${equity.toFixed(2)} fairEq=$${fairDriftEquity.toFixed(2)} midEq=$${midEquity.toFixed(2)} cash=$${cash.toFixed(2)} ` +
      `utcDay=${splitGuard.utcDay} markRet=${(splitGuard.dayReturn * 100).toFixed(2)}% fairRet=${(splitGuard.dayFairReturn * 100).toFixed(2)}% ` +
      `tier=${splitGuard.activeRatchetTier} bindProtected=${bindOrdersCount} openBuys=${remainingOpenBuys.length} ` +
      `universe=${universe.stats.eligibleTightSpread}/${universe.stats.totalOpenInstruments} pairs=${universe.stats.pairedBinaryMarkets} ` +
      `signals(A=${counts.pillarA},B=${counts.pillarB},C=${counts.pillarC}) exits=${allExits.length} entries=${allocation.approvedOrders.length}`,
  );

  let ordersSubmitted = 0;

  // Execute exits via limit-at-bid with strict qty_increment flooring & 10m 422 backoff guard
  const nowMs = Date.now();
  for (const ex of allExits) {
    if (isSymbolInOrderBackoff(botState, ex.symbol, nowMs)) continue;
    const c = universe.contractsBySymbol.get(ex.symbol);
    const pos = positionsBySymbol.get(ex.symbol);
    const formattedExitQty = formatOrderQty(
      ex.qty ?? ex.qtyText,
      c?.qtyIncrement ?? pos?.qtyIncrement ?? 0.01,
      c?.minQty ?? pos?.minQty ?? 5,
    );
    if (!formattedExitQty) continue;

    const previewSeq = botState.seq + 1;
    const previewId = `mf1.${commit8}.${previewSeq}`;
    const useLimit = ex.orderType === 'limit' && ex.limitPriceText;
    const req = {
      client_order_id: previewId,
      symbol: ex.symbol,
      asset_class: 'prediction',
      side: 'sell',
      type: useLimit ? 'limit' : 'market',
      qty: formattedExitQty.qtyText,
      ...(useLimit ? { limit_price: String(ex.limitPriceText) } : {}),
      time_in_force: 'gtc',
    };
    assertPredictionOrderSafe(req, commit8, dryRun);

    if (dryRun) {
      console.log(`  [DRY-RUN EXIT] SELL ${req.qty} ${req.symbol} ${useLimit ? `@ ${req.limit_price}` : '(mkt)'} reason=${ex.reason}`);
      continue;
    }

    botState.seq = previewSeq;
    try {
      const accepted = await predictedApiJson(baseUrl, apiKey, '/v1/orders', {
        method: 'POST',
        body: JSON.stringify(req),
      });
      ordersSubmitted += 1;
      if (accepted.order?.status === 'filled') {
        delete botState.positionsMeta[ex.symbol];
      }
      console.log(
        `  [EXIT] SELL ${req.qty} ${req.symbol} ${useLimit ? `@ ${req.limit_price}` : '(mkt)'} id=${req.client_order_id} order=${accepted.receipt?.order_id ?? ''} reason=${ex.reason}`,
      );
    } catch (err) {
      const volCapMaxQty = extractVolumeCapMaxQty(err.message);
      if (volCapMaxQty !== null) {
        const downsizedExit = formatOrderQty(volCapMaxQty * 0.88, c?.qtyIncrement ?? 0.01, c?.minQty ?? 5);
        if (downsizedExit) {
          botState.seq += 1;
          const retryExit = {
            ...req,
            client_order_id: `mf1.${commit8}.${botState.seq}`,
            qty: downsizedExit.qtyText,
          };
          assertPredictionOrderSafe(retryExit, commit8, dryRun);
          try {
            const retryAcc = await predictedApiJson(baseUrl, apiKey, '/v1/orders', {
              method: 'POST',
              body: JSON.stringify(retryExit),
            });
            ordersSubmitted += 1;
            console.log(
              `  [EXIT DOWNSIZED 0.88x VOL_CAP] SELL ${retryExit.qty} ${retryExit.symbol} id=${retryExit.client_order_id} order=${retryAcc.receipt?.order_id ?? ''}`,
            );
            continue;
          } catch (retryErr) {
            console.error(`  [EXIT RETRY REFUSED] ${req.symbol}: ${retryErr.message}`);
          }
        }
      } else if (String(err.message).includes('HTTP 422')) {
        recordOrderRejectBackoff(botState, ex.symbol, Date.now(), riskConfig);
      }
      console.error(`  [EXIT REFUSED] ${req.symbol}: ${err.message}`);
    }
  }

  // Execute risk-approved passive maker / ultra-tight GTC limit entries with strict qty_increment flooring & 10m 422 backoff
  for (const entry of allocation.approvedOrders) {
    if (isSymbolInOrderBackoff(botState, entry.symbol, nowMs)) continue;
    const c = universe.contractsBySymbol.get(entry.symbol);
    const formattedBuyQty = formatOrderQty(entry.qty, c?.qtyIncrement ?? 0.01, c?.minQty ?? 5);
    if (!formattedBuyQty) continue;

    const previewSeq = botState.seq + 1;
    const previewId = `mf1.${commit8}.${previewSeq}`;
    const useLimit = entry.orderType === 'limit' && entry.limitPriceText;
    const req = {
      client_order_id: previewId,
      symbol: entry.symbol,
      asset_class: 'prediction',
      side: 'buy',
      type: useLimit ? 'limit' : 'market',
      qty: formattedBuyQty.qtyText,
      ...(useLimit ? { limit_price: String(entry.limitPriceText) } : {}),
      time_in_force: 'gtc',
    };
    assertPredictionOrderSafe(req, commit8, dryRun);

    if (dryRun) {
      console.log(
        `  [DRY-RUN ENTRY] [${entry.pillar}:${entry.executionStyle}] BUY ${req.qty} ${req.symbol} @ ${req.limit_price ?? 'mkt'} (~$${entry.estimatedUsd.toFixed(2)}) | ${entry.rationale}`,
      );
      continue;
    }

    botState.seq = previewSeq;
    try {
      const accepted = await predictedApiJson(baseUrl, apiKey, '/v1/orders', {
        method: 'POST',
        body: JSON.stringify(req),
      });
      ordersSubmitted += 1;
      botState.positionsMeta[entry.symbol] = {
        pillar: entry.pillar,
        executionStyle: entry.executionStyle,
        entryPrice: entry.entryPriceRef,
        entryBidAtOpen: entry.entryBidAtOpen ?? entry.entryPriceRef,
        entryAskAtOpen: entry.entryAskAtOpen ?? entry.entryPriceRef,
        entrySpreadAtOpen: entry.entrySpreadAtOpen ?? 0,
        peakBid: entry.entryBidAtOpen ?? entry.entryPriceRef,
        openedAt: nowIso,
      };
      console.log(
        `  [ENTRY] [${entry.pillar}:${entry.executionStyle}] BUY ${req.qty} ${req.symbol} @ ${req.limit_price ?? 'mkt'} (~$${entry.estimatedUsd.toFixed(2)}) id=${req.client_order_id} order=${accepted.receipt?.order_id ?? ''}`,
      );
    } catch (err) {
      const volCapMaxQty = extractVolumeCapMaxQty(err.message);
      if (volCapMaxQty !== null) {
        const downsized = formatOrderQty(volCapMaxQty * 0.88, c?.qtyIncrement ?? 0.01, c?.minQty ?? 5);
        if (downsized && downsized.qty * entry.entryPriceRef >= 100) {
          botState.seq += 1;
          const retryReq = {
            ...req,
            client_order_id: `mf1.${commit8}.${botState.seq}`,
            qty: downsized.qtyText,
          };
          assertPredictionOrderSafe(retryReq, commit8, dryRun);
          try {
            const retryAcc = await predictedApiJson(baseUrl, apiKey, '/v1/orders', {
              method: 'POST',
              body: JSON.stringify(retryReq),
            });
            ordersSubmitted += 1;
            botState.positionsMeta[entry.symbol] = {
              pillar: entry.pillar,
              executionStyle: entry.executionStyle,
              entryPrice: entry.entryPriceRef,
              entryBidAtOpen: entry.entryBidAtOpen ?? entry.entryPriceRef,
              entryAskAtOpen: entry.entryAskAtOpen ?? entry.entryPriceRef,
              entrySpreadAtOpen: entry.entrySpreadAtOpen ?? 0,
              peakBid: entry.entryBidAtOpen ?? entry.entryPriceRef,
              openedAt: nowIso,
            };
            console.log(
              `  [ENTRY DOWNSIZED 0.88x VOL_CAP] BUY ${retryReq.qty} ${retryReq.symbol} @ ${retryReq.limit_price ?? 'mkt'} id=${retryReq.client_order_id} order=${retryAcc.receipt?.order_id ?? ''}`,
            );
            continue;
          } catch (retryErr) {
            console.error(`  [ENTRY RETRY REFUSED] ${entry.symbol}: ${retryErr.message}`);
          }
        }
      } else if (String(err.message).includes('HTTP 422')) {
        recordOrderRejectBackoff(botState, entry.symbol, Date.now(), riskConfig);
      }
      console.error(`  [ENTRY REFUSED] ${entry.symbol}: ${err.message}`);
    }
  }

  if (!dryRun && stateFile) {
    savePersistedBotState(stateFile, botState);
  }

  return {
    dryRun,
    ordersSubmitted,
    universeStats: universe.stats,
    signalCounts: counts,
    plannedEntries: allocation.approvedOrders.length,
    plannedExits: allExits.length,
  };
}

async function main() {
  const flags = parseCliFlags(process.argv);
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = process.env.CT_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('Missing required environment variable: CT_API_KEY');
  }

  const rawCommit8 = process.env.RACE_COMMIT8?.trim()?.toLowerCase() || '';
  if (!flags.dryRun && !COMMIT8_RE.test(rawCommit8)) {
    throw new Error('RACE_COMMIT8 must be set to exact 8 hex characters of submitted commit SHA before live trading');
  }
  const commit8 = COMMIT8_RE.test(rawCommit8) ? rawCommit8 : '00000000';
  const pollSec = Math.max(15, Number(process.env.POLL_INTERVAL_SEC ?? '45') || 45);
  const stateFile = process.env.BOT_STATE_FILE?.trim() || '';
  const botState = loadPersistedBotState(stateFile);

  const runtime = {
    baseUrl,
    apiKey,
    commit8,
    dryRun: flags.dryRun,
    stateFile,
    botState,
    riskConfig: { ...DEFAULT_RISK_CONFIG },
  };

  console.log(
    `Bayes Resolution Arb v4.2 initialized (mode=${flags.dryRun ? 'DRY-RUN (0 orders sent)' : `LIVE commit8=${commit8}`}, poll=${pollSec}s)`,
  );

  while (true) {
    try {
      await runCycle(runtime);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
      if (flags.once) throw err;
    }
    if (flags.once) break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
