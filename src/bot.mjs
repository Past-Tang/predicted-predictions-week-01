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
import { discoverOpenPredictionUniverse } from './polymarket-feeds.mjs';
import {
  DEFAULT_RISK_CONFIG,
  allocateRiskBudgetedEntries,
  assertPredictionOrderSafe,
  evaluateProtectiveStops,
  evaluateUtcDailySplitGuard,
  isProtectedBindOrder,
  loadPersistedBotState,
  savePersistedBotState,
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
  if (!(equity > 0)) {
    throw new Error(`Invalid account equity: ${account.equity}`);
  }

  // Verify resting mf1: bind order remains untouched and ignore any non-prediction holdings
  const bindOrdersCount = (openOrdersPage.items ?? []).filter((o) => isProtectedBindOrder(o)).length;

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

  // 1) Evaluate UTC calendar-day split hard stop (-0.70%) & 4-tier profit-lock ratchet
  const splitGuard = evaluateUtcDailySplitGuard(botState, equity, Date.now(), riskConfig);

  // 2) Live predicted.gg prediction contract discovery + Polymarket Gamma/CLOB orderbook enrichment
  const universe = await discoverOpenPredictionUniverse({
    baseUrl,
    apiKey,
    ringBuffer: botState.ringBuffer,
    maxSpread: 0.025,
    maxGammaPages: 12,
  });

  // 3) Protective stops & alpha exits on existing prediction positions
  const protectiveExits = evaluateProtectiveStops({
    positionsBySymbol,
    contractsBySymbol: universe.contractsBySymbol,
    botState,
    liquidateDirectional: splitGuard.liquidateDirectional,
    haltReason: splitGuard.haltReason,
    config: riskConfig,
  });

  const exitedSymbols = new Set(protectiveExits.map((e) => e.symbol));
  const alphaExits = splitGuard.liquidateDirectional
    ? []
    : evaluateAlphaExits({
        positionsBySymbol,
        contractsBySymbol: universe.contractsBySymbol,
        eventPairs: universe.eventPairs,
        positionMeta: botState.positionsMeta,
      }).filter((e) => !exitedSymbols.has(e.symbol));

  const allExits = [...protectiveExits, ...alphaExits];

  // 4) Score 3-pillar Bayesian alpha signals & apply MPPM(gamma=10) cash/correlation budget
  const { ranked, counts } = buildRankedSignals({
    contracts: universe.contracts,
    eventPairs: universe.eventPairs,
    equity,
    config: riskConfig,
  });

  const postExitPositions = new Map(positionsBySymbol);
  let projectedCash = cash;
  for (const ex of allExits) {
    const c = universe.contractsBySymbol.get(ex.symbol);
    const estProceeds = ex.qty * (c?.book?.bestBid ?? postExitPositions.get(ex.symbol)?.avgCost ?? 0);
    projectedCash += estProceeds;
    postExitPositions.delete(ex.symbol);
  }

  const allocation = allocateRiskBudgetedEntries({
    rankedSignals: ranked,
    equity,
    cash: projectedCash,
    positionsBySymbol: postExitPositions,
    contractsBySymbol: universe.contractsBySymbol,
    allowNewEntries: splitGuard.allowNewEntries,
    config: riskConfig,
  });

  console.log(
    `[${nowIso}] mode=${dryRun ? 'DRY-RUN' : 'LIVE'} equity=$${equity.toFixed(2)} cash=$${cash.toFixed(2)} ` +
      `utcDay=${splitGuard.utcDay} dayRet=${(splitGuard.dayReturn * 100).toFixed(2)}% tier=${splitGuard.activeRatchetTier} ` +
      `bindProtected=${bindOrdersCount} universe=${universe.stats.eligibleTightSpread}/${universe.stats.totalOpenInstruments} ` +
      `pairs=${universe.stats.pairedBinaryMarkets} signals(A=${counts.pillarA},B=${counts.pillarB},C=${counts.pillarC}) ` +
      `exits=${allExits.length} entries=${allocation.approvedOrders.length}`,
  );

  let ordersSubmitted = 0;

  // Execute exits first to free cash and reduce risk immediately
  for (const ex of allExits) {
    const previewSeq = botState.seq + 1;
    const previewId = `mf1.${commit8}.${previewSeq}`;
    const req = {
      client_order_id: previewId,
      symbol: ex.symbol,
      asset_class: 'prediction',
      side: 'sell',
      type: 'market',
      qty: String(ex.qtyText),
      time_in_force: 'gtc',
    };
    assertPredictionOrderSafe(req, commit8, dryRun);

    if (dryRun) {
      console.log(`  [DRY-RUN EXIT] SELL ${req.qty} ${req.symbol} reason=${ex.reason}`);
      continue;
    }

    botState.seq = previewSeq;
    try {
      const accepted = await predictedApiJson(baseUrl, apiKey, '/v1/orders', {
        method: 'POST',
        body: JSON.stringify(req),
      });
      ordersSubmitted += 1;
      delete botState.positionsMeta[ex.symbol];
      console.log(
        `  [EXIT] SELL ${req.qty} ${req.symbol} id=${req.client_order_id} order=${accepted.receipt?.order_id ?? ''} reason=${ex.reason}`,
      );
    } catch (err) {
      console.error(`  [EXIT REFUSED] ${req.symbol}: ${err.message}`);
    }
  }

  // Execute risk-approved entries
  for (const entry of allocation.approvedOrders) {
    const previewSeq = botState.seq + 1;
    const previewId = `mf1.${commit8}.${previewSeq}`;
    const req = {
      client_order_id: previewId,
      symbol: entry.symbol,
      asset_class: 'prediction',
      side: 'buy',
      type: 'market',
      qty: String(entry.qty),
      time_in_force: 'gtc',
    };
    assertPredictionOrderSafe(req, commit8, dryRun);

    if (dryRun) {
      console.log(
        `  [DRY-RUN ENTRY] [${entry.pillar}] BUY ${req.qty} ${req.symbol} (~$${entry.estimatedUsd.toFixed(2)}) | ${entry.rationale}`,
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
        entryPrice: entry.entryPriceRef,
        peakBid: entry.entryPriceRef,
        openedAt: nowIso,
      };
      console.log(
        `  [ENTRY] [${entry.pillar}] BUY ${req.qty} ${req.symbol} (~$${entry.estimatedUsd.toFixed(2)}) id=${req.client_order_id} order=${accepted.receipt?.order_id ?? ''}`,
      );
    } catch (err) {
      console.error(`  [ENTRY REFUSED] ${req.symbol}: ${err.message}`);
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
    `Bayes Event Arb engine initialized (mode=${flags.dryRun ? 'DRY-RUN (0 orders sent)' : `LIVE commit8=${commit8}`}, poll=${pollSec}s)`,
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
