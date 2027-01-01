// Live predicted.gg open prediction instrument discovery + zero-wait Polymarket Gamma/CLOB feed.
// Maps predicted.gg <MARKET>_YES.POLYMARKET and <MARKET>_NO.POLYMARKET instruments to live
// multi-level Polymarket CLOB orderbooks, depth imbalance, VWAP execution estimates, and ring-buffer drift.

import { createHash } from 'node:crypto';

const GAMMA_BASE_URL = 'https://gamma-api.polymarket.com';
const CLOB_BASE_URL = 'https://clob.polymarket.com';
const MIN_HOURS_BEFORE_END = 4;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
export const RACE_IN_WINDOW_RESOLUTION_CUTOFF_MS = Date.parse('2027-01-02T23:00:00Z');
export const PILLAR_B_MAX_RESOLUTION_MS = Date.parse('2027-01-03T12:00:00Z');
export const FAR_DATED_UNWIND_CUTOFF_MS = Date.parse('2027-01-05T23:59:59Z');
export const PRE_CONTEST_CLOSE_FREEZE_MS = Date.parse('2027-01-02T22:00:00Z');
export const PRE_CLOSE_SETTLEMENT_DEADLINE_MS = Date.parse('2027-01-02T23:30:00Z');

const TOPIC_RULES = [
  { topic: 'TOPIC:CUBA', patterns: ['CUBA', 'CUBAN', 'DIAZ_CANEL', 'DAZ_CANEL', 'HAVANA'] },
  { topic: 'TOPIC:IRAN_ISRAEL', patterns: ['IRAN', 'IRANIAN', 'ISRAEL', 'GAZA', 'TEHRAN', 'HORMUZ', 'NETANYAHU', 'KHAMENEI', 'HEZBOLLAH'] },
  { topic: 'TOPIC:RUSSIA_UKRAINE', patterns: ['RUSSIA', 'RUSSIAN', 'UKRAINE', 'PUTIN', 'ZELENSKY', 'KYIV'] },
  { topic: 'TOPIC:CHINA_TAIWAN', patterns: ['CHINA', 'CHINESE', 'TAIWAN', 'XI_JINPING'] },
  { topic: 'TOPIC:FRANCE_ELECTION', patterns: ['FRENCH', 'FRANCE', 'MLENCHON', 'MELENCHON', 'HOLLANDE', 'LISNARD', 'LECORNU', 'BOUAMRANE', 'LE_PEN', 'MACRON', 'BARDELLA'] },
  { topic: 'TOPIC:US_2028_ELECTION', patterns: ['2028_DEMOCRATIC', '2028_REPUBLICAN', '2028_US_PRESIDENT', 'NEWSOM', 'OSSOFF', 'ANDREW_YANG', 'MCENTEE', 'VANCE', 'SHAPIRO', 'WHITMER', 'HARRIS', 'DESANTIS', 'RUBIO', 'HAWLEY'] },
  { topic: 'TOPIC:FED_RATES', patterns: ['FED_', 'FEDERAL_RESERVE', 'INTEREST_RATE', 'RATE_CUT', 'FOMC', 'POWELL'] },
  { topic: 'TOPIC:BTC_DOWNSIDE_FLOOR', patterns: ['BITCOIN_DIP', 'BTC_DIP'] },
  { topic: 'TOPIC:BTC_UPSIDE_CAP', patterns: ['BITCOIN_REACH', 'BTC_REACH'] },
  { topic: 'TOPIC:BITCOIN_CRYPTO', patterns: ['BITCOIN', 'BTC', 'SATOSHI'] },
  { topic: 'TOPIC:ALT_CRYPTO', patterns: ['ETHEREUM', 'SOLANA', 'XRP', 'DOGE', 'VARIATIONAL', 'MICROSTRATEGY'] },
  { topic: 'TOPIC:CLARITY_ACT', patterns: ['CLARITY_ACT', '3633'] },
  { topic: 'TOPIC:CHIP_EXPORT', patterns: ['CHIP_EXPORT', 'CHIP_SECURITY', 'EXPORT_LICENSING', 'EXPORT_CONTROL', 'H200'] },
  { topic: 'TOPIC:AI_MODELS', patterns: ['BEST_AI_MODEL', 'OPENAI', 'GOOGLE_HAVE_THE_BEST', 'ANTHROPIC', 'DEEPSEEK', 'XAI'] },
  { topic: 'TOPIC:ELON_TWEETS', patterns: ['ELON_MUSK_OF_TWEETS', 'TWEETS_DECEMBER', 'TWEETS_JANUARY'] },
  { topic: 'TOPIC:US_EXEC_BRANCH', patterns: ['TRUMP_OUT', 'HEGSETH', 'DOGE'] },
  { topic: 'TOPIC:BOX_OFFICE', patterns: ['TOP_GROSSIN', 'WUTHERING_HEIGHTS', 'AVENGERS'] },
  { topic: 'TOPIC:NBA_CHAMPION', patterns: ['TRAIL_BLAZERS', '2027_NBA', 'NBA_FINALS', 'CELTICS', 'LAKERS', 'WARRIORS', 'THUNDER'] },
  { topic: 'TOPIC:BANGLADESH', patterns: ['BANGLADESH', 'HASINA'] },
  { topic: 'TOPIC:VENEZUELA', patterns: ['VENEZUELA', 'MADURO'] },
  { topic: 'TOPIC:KOREA', patterns: ['KOREA', 'PYONGYANG', 'YOON'] },
  { topic: 'TOPIC:CANADA_UK', patterns: ['CANADA', 'TRUDEAU', 'POILIEVRE', 'STARMER'] },
];

const TOPIC_STOPWORDS = new Set([
  'WILL', 'THE', 'BE', 'IN', 'BY', 'BEFORE', 'AFTER', 'ON', 'OF', 'TO', 'A', 'AN', 'AT',
  'END', 'THIS', 'YEAR', '2025', '2026', '2027', '2028', 'JANUARY', 'FEBRUARY', 'MARCH',
  'APRIL', 'MAY', 'JUNE', 'JULY', 'AUGUST', 'SEPTEMBER', 'OCTOBER', 'NOVEMBER', 'DECEMBER',
  '31', '30', 'YES', 'NO', 'POLYMARKET', 'OUT', 'AS', 'WIN', 'SIGNED', 'INTO', 'LAW',
  'BECOME', 'DIP', 'REACH', 'HAPPEN', 'RETURN', 'CONTINUES', 'THROUG', 'THROUGH', 'EFFECTIVE',
]);

/**
 * Extracts a normalized macro/country/person/bill topic stem so the portfolio holds at most 1 contract
 * per underlying country, politician, bill, or asset (preventing correlated Cuba/Bitcoin/Fed stacking).
 */
export function extractTopicEntityKey(symbol, name = '', slug = '') {
  const combined = `${String(symbol ?? '')}_${String(name ?? '')}_${String(slug ?? '')}`
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_');

  for (const rule of TOPIC_RULES) {
    if (rule.patterns.some((pat) => combined.includes(pat))) {
      return rule.topic;
    }
  }

  const baseSym = String(symbol ?? '')
    .toUpperCase()
    .replace(/_(YES|NO)\.[A-Z0-9_]+$/, '')
    .replace(/_[0-9A-F]{8}$/, '');
  const tokens = baseSym
    .split('_')
    .filter((tok) => tok.length >= 3 && !TOPIC_STOPWORDS.has(tok) && !/^[0-9]+$/.test(tok));

  if (tokens.length === 0) return `TOPIC:${baseSym || 'UNKNOWN'}`;
  return `TOPIC:${tokens.slice(0, 2).join('_')}`;
}

/**
 * Strictly floors every buy or sell/exit share quantity to an exact multiple of `qtyIncrement`
 * (default "0.01") and rejects residual dust smaller than `(minQty || qtyIncrement)` so
 * predicted.gg NEVER rejects an order with HTTP 422 `qty_increment`.
 */
export function formatOrderQty(rawQty, qtyIncrement = 0.01, minQty = 0.01) {
  const num = Number(rawQty);
  const inc = Number(qtyIncrement) > 0 ? Number(qtyIncrement) : 0.01;
  if (!Number.isFinite(num) || !(num > 0)) return null;

  const decimals = Math.max(0, Math.min(8, Math.round(-Math.log10(inc))));
  const steps = Math.floor(num / inc + 1e-9);
  const floored = Number((steps * inc).toFixed(decimals));
  const minThreshold = Math.max(inc, Number(minQty) > 0 ? Number(minQty) : inc);

  if (!(floored + 1e-12 >= minThreshold)) {
    return null;
  }
  return {
    qty: floored,
    qtyText: floored.toFixed(decimals),
  };
}

/**
 * Deterministic predicted.gg contract symbol builder for a Polymarket market slug and side.
 */
export function contractSymbol(slug, side, token) {
  const normalizedSide = String(side).toUpperCase();
  const suffix = `_${normalizedSide}.POLYMARKET`;
  let base = String(slug)
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_|_$/g, '');
  const maxBaseLen = 64 - suffix.length;
  if (base.length > maxBaseLen) {
    const digest8 = createHash('sha256')
      .update(`${base}:${token}`)
      .digest('hex')
      .slice(0, 8)
      .toUpperCase();
    base = `${base.slice(0, maxBaseLen - 9).replace(/_$/, '')}_${digest8}`;
  }
  return `${base}${suffix}`;
}

/**
 * Formats and snaps a binary contract limit price (0 < p < 1) cleanly to an exact multiple
 * of the instrument's price_increment (e.g. 0.001 or 0.01) as a decimal string.
 */
export function formatTickLimitPrice(rawPrice, priceIncrement = 0.001, mode = 'floor') {
  const inc = Number(priceIncrement) > 0 ? Number(priceIncrement) : 0.001;
  const decimals = Math.max(2, Math.min(6, Math.round(-Math.log10(inc))));
  const scaled = rawPrice / inc;
  let steps;
  if (mode === 'ceil') steps = Math.ceil(scaled - 1e-9);
  else if (mode === 'nearest') steps = Math.round(scaled);
  else steps = Math.floor(scaled + 1e-9);

  const minSteps = 1;
  const maxSteps = Math.floor(1 / inc) - 1;
  const clampedSteps = Math.max(minSteps, Math.min(maxSteps, steps));
  const snapped = clampedSteps * inc;
  return {
    price: Number(snapped.toFixed(decimals)),
    priceText: snapped.toFixed(decimals),
  };
}

/**
 * Computes passive inside-spread GTC maker buy limit price:
 * roundTick(bid + 0.25 * spread) (or bid + priceIncrement when spread >= 3 ticks), strictly < bestAsk.
 */
export function computeInsideSpreadMakerBuy(bestBid, bestAsk, priceIncrement = 0.001) {
  const inc = Number(priceIncrement) > 0 ? Number(priceIncrement) : 0.001;
  const spread = bestAsk - bestBid;
  if (!(spread > 0)) {
    return formatTickLimitPrice(bestBid, inc, 'floor');
  }
  const maxMakerPrice = bestAsk - inc;
  if (maxMakerPrice <= bestBid + 1e-9) {
    // 1-tick wide market: rest passively on the best bid rather than crossing the ask
    return formatTickLimitPrice(bestBid, inc, 'nearest');
  }
  const stepUp = spread >= 3 * inc ? Math.max(inc, 0.25 * spread) : inc;
  const candidate = Math.min(maxMakerPrice, bestBid + stepUp);
  return formatTickLimitPrice(candidate, inc, 'floor');
}

/**
 * Computes v4.1 passive maker GTC buy limit price for 0.007 < spread <= 0.030 (or low-yield tight books):
 * Places passive maker bid at `bid + 0.001` (capped by `Math.min(mid, ask - 0.003)` when room permits,
 * and resting strictly at `bestBid` on 1-tick 0.01-increment books) so entry bid-mark shock is <= 0.1c!
 */
export function computePassiveMakerGtcBuy(bestBid, bestAsk, priceIncrement = 0.001) {
  const inc = Number(priceIncrement) > 0 ? Number(priceIncrement) : 0.001;
  const spread = bestAsk - bestBid;
  if (!(spread > 0)) {
    return formatTickLimitPrice(bestBid, inc, 'floor');
  }
  // On 0.01-increment books, stepping up 1 full cent (0.01) creates a 1.0c bid-mark shock;
  // rest on bestBid unless spread >= 0.025 where bid + 0.01 remains <= mid and <= ask - 0.015
  if (inc >= 0.01 - 1e-9) {
    if (spread >= 0.025) {
      const mid = (bestBid + bestAsk) / 2;
      const candidate = Math.min(bestBid + inc, mid, bestAsk - inc);
      return formatTickLimitPrice(Math.max(bestBid, candidate), inc, 'floor');
    }
    return formatTickLimitPrice(bestBid, inc, 'floor');
  }

  // On 0.001-increment books, quote at bid + 0.001 (or bestBid if 1-tick 0.001 wide), capped by min(mid, ask - 0.003) when spread >= 0.005
  const maxMaker = bestAsk - inc;
  if (maxMaker <= bestBid + 1e-9) {
    return formatTickLimitPrice(bestBid, inc, 'floor');
  }
  const mid = (bestBid + bestAsk) / 2;
  const askBufferCap = spread >= 0.005 ? bestAsk - 0.003 : maxMaker;
  const candidate = Math.max(bestBid, Math.min(bestBid + 0.001, mid, askBufferCap, maxMaker));
  return formatTickLimitPrice(candidate, inc, 'floor');
}

const MONTH_INDEX = {
  JANUARY: '01',
  FEBRUARY: '02',
  MARCH: '03',
  APRIL: '04',
  MAY: '05',
  JUNE: '06',
  JULY: '07',
  AUGUST: '08',
  SEPTEMBER: '09',
  OCTOBER: '10',
  NOVEMBER: '11',
  DECEMBER: '12',
};

/**
 * Parses authoritative contract resolution timestamp (ms UTC) across Polymarket Gamma `endDate`,
 * predicted.gg `instrument.expiration`, `event_id` ISO suffix (`..._YYYY-MM-DD`), and symbol date tokens.
 * Uses the latest explicit date when `event_id` or `expiration` reveals a far-dated horizon.
 */
export function parseContractResolutionMs({ gammaEndDate, instrumentExpiration, eventId, symbol } = {}) {
  const candidates = [];

  if (typeof gammaEndDate === 'number' && Number.isFinite(gammaEndDate) && gammaEndDate > 0) {
    candidates.push(gammaEndDate);
  } else if (typeof gammaEndDate === 'string' && gammaEndDate.trim()) {
    const parsed = Date.parse(gammaEndDate);
    if (Number.isFinite(parsed)) candidates.push(parsed);
  }

  if (typeof instrumentExpiration === 'string' && /^\d{4}-\d{2}-\d{2}/.test(instrumentExpiration.trim())) {
    const parsed = Date.parse(`${instrumentExpiration.trim().slice(0, 10)}T12:00:00Z`);
    if (Number.isFinite(parsed)) candidates.push(parsed);
  }

  const evtMatch = /(\d{4}-\d{2}-\d{2})/.exec(String(eventId ?? ''));
  if (evtMatch) {
    const parsed = Date.parse(`${evtMatch[1]}T05:00:00Z`);
    if (Number.isFinite(parsed)) candidates.push(parsed);
  }

  const upperSym = String(symbol ?? '').toUpperCase();
  const symFullDate = /(JANUARY|FEBRUARY|MARCH|APRIL|MAY|JUNE|JULY|AUGUST|SEPTEMBER|OCTOBER|NOVEMBER|DECEMBER)_(\d{1,2})_(202\d)/.exec(upperSym);
  if (symFullDate) {
    const mm = MONTH_INDEX[symFullDate[1]];
    const dd = symFullDate[2].padStart(2, '0');
    const yyyy = symFullDate[3];
    const parsed = Date.parse(`${yyyy}-${mm}-${dd}T23:59:00Z`);
    if (Number.isFinite(parsed)) candidates.push(parsed);
  } else if (/_(2028|2029)_/.test(upperSym)) {
    const yr = /_(2028|2029)_/.exec(upperSym)[1];
    candidates.push(Date.parse(`${yr}-11-05T23:59:00Z`));
  }

  if (candidates.length === 0) return NaN;
  return Math.max(...candidates);
}

/**
 * Sums external Polymarket CLOB L2 bid liquidity (USD) within `maxDropBand` (default 1.2c = 0.012)
 * below `entryPrice` (`[entryPrice - maxDropBand, entryPrice]`) to prevent post-fill air-pocket drops.
 */
export function computeCumulativeBidSupportUsd(bids, entryPrice, maxDropBand = 0.012) {
  if (!Array.isArray(bids) || bids.length === 0 || !(entryPrice > 0)) return 0;
  const minAcceptedBid = entryPrice - maxDropBand - 1e-9;
  let cumulativeUsd = 0;
  for (const level of bids) {
    const px = Number(level.price);
    const sz = Number(level.size);
    if (!Number.isFinite(px) || !Number.isFinite(sz) || !(sz > 0)) continue;
    if (px > entryPrice + 1e-9) continue;
    if (px < minAcceptedBid) break;
    cumulativeUsd += px * sz;
  }
  return cumulativeUsd;
}

/**
 * Extracts the underlying market key and side ("YES" or "NO") from a predicted.gg prediction symbol.
 */
export function splitPredictionSymbol(symbol) {
  const match = /^(.+)_(YES|NO)\.([A-Z0-9_]+)$/.exec(String(symbol ?? ''));
  if (!match) return null;
  return {
    marketKey: `${match[1]}.${match[3]}`,
    baseSlug: match[1],
    side: match[2],
    venue: match[3],
  };
}

function parseJsonArrayField(val) {
  if (Array.isArray(val)) return val;
  if (typeof val === 'string' && val.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(val);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * Strict resolution & tradability hygiene check across predicted.gg Instrument and Polymarket Gamma metadata.
 */
export function isMarketTradableAndClean(instrument, gammaMarket, nowMs = Date.now()) {
  if (!instrument || instrument.asset_class !== 'prediction') return false;
  if (!instrument.tradable || instrument.close_only) return false;
  if (instrument.status !== 'active' || instrument.resolution_status !== 'open') return false;

  if (gammaMarket) {
    if (gammaMarket.active === false || gammaMarket.closed === true || gammaMarket.archived === true) {
      return false;
    }
    if (gammaMarket.acceptingOrders === false || gammaMarket.enableOrderBook === false) {
      return false;
    }
    const umaStatuses = parseJsonArrayField(gammaMarket.umaResolutionStatuses);
    if (umaStatuses.some((s) => ['proposed', 'disputed', 'resolved', 'flagged'].includes(String(s).toLowerCase()))) {
      return false;
    }
    const endsAtMs = Date.parse(gammaMarket.endDate ?? '');
    if (Number.isFinite(endsAtMs) && endsAtMs <= nowMs + MIN_HOURS_BEFORE_END * HOUR_MS) {
      return false;
    }
  }
  return true;
}

/**
 * Parses a Polymarket CLOB /books document.
 * Note: CLOB returns bids ascending (0.001 -> bestBid) and asks descending (0.999 -> bestAsk).
 */
export function parseClobOrderbook(doc, nearBand = 0.025) {
  if (!doc || typeof doc !== 'object') return null;

  const bids = (doc.bids ?? [])
    .map((level) => ({ price: Number(level.price), size: Number(level.size) }))
    .filter((level) => Number.isFinite(level.price) && Number.isFinite(level.size) && level.price > 0 && level.price < 1 && level.size > 0)
    .sort((a, b) => b.price - a.price);

  const asks = (doc.asks ?? [])
    .map((level) => ({ price: Number(level.price), size: Number(level.size) }))
    .filter((level) => Number.isFinite(level.price) && Number.isFinite(level.size) && level.price > 0 && level.price < 1 && level.size > 0)
    .sort((a, b) => a.price - b.price);

  if (bids.length === 0 || asks.length === 0) return null;
  const bestBid = bids[0].price;
  const bestAsk = asks[0].price;
  if (!(bestAsk > bestBid)) return null;

  const mid = (bestBid + bestAsk) / 2;
  const spread = bestAsk - bestBid;
  const bidTouchShares = bids[0].size;
  const askTouchShares = asks[0].size;
  const bidTouchUsd = bestBid * bidTouchShares;
  const askTouchUsd = bestAsk * askTouchShares;
  const microprice = (bestBid * askTouchShares + bestAsk * bidTouchShares) / (bidTouchShares + askTouchShares);

  let bidDepthNearUsd = 0;
  let bidDepthNearShares = 0;
  for (const level of bids) {
    if (bestBid - level.price > nearBand) break;
    bidDepthNearShares += level.size;
    bidDepthNearUsd += level.price * level.size;
  }

  let askDepthNearUsd = 0;
  let askDepthNearShares = 0;
  for (const level of asks) {
    if (level.price - bestAsk > nearBand) break;
    askDepthNearShares += level.size;
    askDepthNearUsd += level.price * level.size;
  }

  const totalNearUsd = bidDepthNearUsd + askDepthNearUsd;
  const depthImbalance = totalNearUsd > 0 ? (bidDepthNearUsd - askDepthNearUsd) / totalNearUsd : 0;
  const depthRatio = bidDepthNearUsd / Math.max(1, askDepthNearUsd);

  return {
    assetId: String(doc.asset_id ?? ''),
    bestBid,
    bestAsk,
    mid,
    spread,
    microprice,
    bidTouchShares,
    askTouchShares,
    bidTouchUsd,
    askTouchUsd,
    bidDepthNearUsd,
    askDepthNearUsd,
    bidDepthNearShares,
    askDepthNearShares,
    depthImbalance,
    depthRatio,
    bids: bids.slice(0, 32),
    asks: asks.slice(0, 32),
  };
}

/**
 * Computes maximum buy notional (USD) executable on sorted asks while keeping VWAP <= bestAsk + maxVwapSlippage.
 */
export function maxBuyUsdWithinSlippage(asks, maxVwapSlippage = 0.004) {
  if (!Array.isArray(asks) || asks.length === 0) return 0;
  const bestAsk = asks[0].price;
  const maxVwap = bestAsk + maxVwapSlippage;
  let cumUsd = 0;
  let cumShares = 0;

  for (const level of asks) {
    const nextShares = cumShares + level.size;
    const nextUsd = cumUsd + level.price * level.size;
    const nextVwap = nextUsd / nextShares;
    if (nextVwap <= maxVwap + 1e-9) {
      cumShares = nextShares;
      cumUsd = nextUsd;
    } else {
      // Solve partial take dShares at level.price so (cumUsd + level.price * dShares) / (cumShares + dShares) = maxVwap
      if (level.price > maxVwap && cumShares > 0) {
        const partialShares = Math.max(0, (maxVwap * cumShares - cumUsd) / (level.price - maxVwap));
        const cappedShares = Math.min(level.size, partialShares);
        cumShares += cappedShares;
        cumUsd += cappedShares * level.price;
      }
      break;
    }
  }
  return cumUsd;
}

/**
 * Walks sorted asks ascending to estimate VWAP buy execution for a target USD notional.
 */
export function estimateBuyFill(asks, targetNotionalUsd) {
  if (!Array.isArray(asks) || asks.length === 0 || !(targetNotionalUsd > 0)) {
    return { filledUsd: 0, filledShares: 0, vwapPrice: Infinity, worstPrice: Infinity, fullFill: false };
  }
  let remainingUsd = targetNotionalUsd;
  let filledUsd = 0;
  let filledShares = 0;
  let worstPrice = asks[0].price;

  for (const level of asks) {
    const levelMaxUsd = level.price * level.size;
    const takeUsd = Math.min(remainingUsd, levelMaxUsd);
    const takeShares = takeUsd / level.price;
    filledUsd += takeUsd;
    filledShares += takeShares;
    worstPrice = level.price;
    remainingUsd -= takeUsd;
    if (remainingUsd <= 1e-6) break;
  }

  return {
    filledUsd,
    filledShares,
    vwapPrice: filledShares > 0 ? filledUsd / filledShares : Infinity,
    worstPrice,
    fullFill: remainingUsd <= 1e-2,
  };
}

/**
 * Walks sorted bids descending to estimate VWAP buy/sell execution for an exact share count.
 */
export function estimateSharesFill(levels, targetShares) {
  if (!Array.isArray(levels) || levels.length === 0 || !(targetShares > 0)) {
    return { filledShares: 0, filledUsd: 0, vwapPrice: Infinity, worstPrice: Infinity, fullFill: false };
  }
  let remainingShares = targetShares;
  let filledShares = 0;
  let filledUsd = 0;
  let worstPrice = levels[0].price;

  for (const level of levels) {
    const takeShares = Math.min(remainingShares, level.size);
    filledShares += takeShares;
    filledUsd += takeShares * level.price;
    worstPrice = level.price;
    remainingShares -= takeShares;
    if (remainingShares <= 1e-6) break;
  }

  return {
    filledShares,
    filledUsd,
    vwapPrice: filledShares > 0 ? filledUsd / filledShares : Infinity,
    worstPrice,
    fullFill: remainingShares <= 1e-3,
  };
}

/**
 * Updates rolling ring buffer for a symbol and derives zero-wait short/hourly/daily drift metrics.
 * On Tick 1 (cold start), seeds synthetic baseline points from Gamma's 24h & 1h price changes
 * (sign-flipped for NO contracts!) so scoring operates immediately without waiting 11 minutes.
 */
export function updateRingBufferAndDrift(ringBufferMap, symbol, book, gammaDrift, nowMs = Date.now()) {
  const oneHourChange = Number(gammaDrift?.oneHourChange ?? 0);
  const oneDayChange = Number(gammaDrift?.oneDayChange ?? 0);

  let samples = Array.isArray(ringBufferMap[symbol]) ? [...ringBufferMap[symbol]] : [];
  // Drop stale samples older than 6 hours
  samples = samples.filter((s) => Number.isFinite(s?.p) && nowMs - Number(s?.t ?? 0) <= 6 * HOUR_MS);

  if (samples.length === 0) {
    const seed24h = Math.max(0.005, Math.min(0.995, book.mid - oneDayChange));
    const seed6h = Math.max(0.005, Math.min(0.995, book.mid - oneDayChange * 0.35 - oneHourChange * 0.65));
    const seed1h = Math.max(0.005, Math.min(0.995, book.mid - oneHourChange));
    const seed15m = Math.max(0.005, Math.min(0.995, book.mid - oneHourChange * 0.35));
    samples.push({ t: nowMs - 6 * HOUR_MS, p: seed24h, seeded: true });
    samples.push({ t: nowMs - 2 * HOUR_MS, p: seed6h, seeded: true });
    samples.push({ t: nowMs - HOUR_MS, p: seed1h, seeded: true });
    samples.push({ t: nowMs - 15 * 60_000, p: seed15m, seeded: true });
  }

  samples.push({
    t: nowMs,
    p: Number(book.mid.toFixed(5)),
    micro: Number(book.microprice.toFixed(5)),
    imb: Number(book.depthImbalance.toFixed(4)),
  });

  if (samples.length > 32) {
    samples = samples.slice(-32);
  }
  ringBufferMap[symbol] = samples;

  const recentSlice = samples.slice(-2);
  const basePrice = samples[Math.max(0, samples.length - 3)]?.p ?? samples[0].p;
  const recentMean = recentSlice.reduce((acc, s) => acc + s.p, 0) / recentSlice.length;
  const shortDrift = (book.microprice * 0.5 + recentMean * 0.5) - basePrice;

  // Kaufman Efficiency Ratio (ER) across recent trajectory window
  const erWindow = samples.slice(-10);
  let pathLength = 0;
  for (let i = 1; i < erWindow.length; i += 1) {
    pathLength += Math.abs(erWindow[i].p - erWindow[i - 1].p);
  }
  const netMove = erWindow.length >= 2 ? Math.abs(erWindow[erWindow.length - 1].p - erWindow[0].p) : 0;
  const efficiencyRatio = pathLength > 1e-6 ? Math.min(1, netMove / pathLength) : 0;

  return {
    sampleCount: samples.length,
    shortDrift,
    hourlyDrift: oneHourChange,
    dailyDrift: oneDayChange,
    microEdge: book.microprice - book.mid,
    efficiencyRatio,
  };
}

async function fetchJsonWithTimeout(url, init = {}, timeoutMs = 18_000) {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} (${new URL(url).host}${new URL(url).pathname}): ${text.slice(0, 220)}`);
  }
  return JSON.parse(text);
}

/**
 * Lists all open prediction instruments from predicted.gg (`asset_class=prediction&resolution_status=open`).
 */
export async function fetchOpenPredictedInstruments(baseUrl, apiKey) {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const items = [];
  let cursor = '';
  do {
    const qs = `asset_class=prediction&resolution_status=open&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const page = await fetchJsonWithTimeout(`${cleanBase}/v1/instruments?${qs}`, {
      headers: { authorization: `Bearer ${apiKey}` },
    }, 25_000);
    for (const inst of page.items ?? []) {
      if (inst.asset_class === 'prediction') {
        items.push(inst);
      }
    }
    cursor = page.has_more && page.next_cursor ? page.next_cursor : '';
  } while (cursor);
  return items;
}

/**
 * Fetches active Polymarket Gamma markets across top-volume pages and matches them to predicted.gg symbols.
 */
export async function fetchGammaMatchedMarkets(wantedSymbolsSet, maxPages = 8) {
  const matchedBySymbol = new Map();
  const offsets = Array.from({ length: maxPages }, (_, idx) => idx * 100);

  for (let batchStart = 0; batchStart < offsets.length; batchStart += 4) {
    const batchOffsets = offsets.slice(batchStart, batchStart + 4);
    const pages = await Promise.all(
      batchOffsets.map((offset) =>
        fetchJsonWithTimeout(
          `${GAMMA_BASE_URL}/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`,
        ).catch(() => []),
      ),
    );

    let gotFullPage = false;
    for (const markets of pages) {
      if (Array.isArray(markets) && markets.length === 100) gotFullPage = true;
      for (const m of markets ?? []) {
        const tokens = parseJsonArrayField(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
        if (!m?.slug || tokens.length !== 2) continue;

        const outcomes = parseJsonArrayField(m.outcomes).map((o) => String(o).toUpperCase());
        const yesIdx = outcomes.indexOf('YES') >= 0 ? outcomes.indexOf('YES') : 0;
        const noIdx = yesIdx === 0 ? 1 : 0;
        const sideMap = [
          { side: 'YES', token: String(tokens[yesIdx]), sign: 1 },
          { side: 'NO', token: String(tokens[noIdx]), sign: -1 },
        ];

        for (const leg of sideMap) {
          const sym = contractSymbol(m.slug, leg.side, leg.token);
          if (wantedSymbolsSet.has(sym)) {
            matchedBySymbol.set(sym, {
              symbol: sym,
              side: leg.side,
              token: leg.token,
              slug: m.slug,
              question: String(m.question ?? m.slug),
              volume24hr: Number(m.volume24hr ?? m.volume24hrClob ?? 0) || 0,
              liquidityUsd: Number(m.liquidityNum ?? m.liquidity ?? 0) || 0,
              endsAtMs: Date.parse(m.endDate ?? ''),
              oneHourChange: (Number(m.oneHourPriceChange ?? 0) || 0) * leg.sign,
              oneDayChange: (Number(m.oneDayPriceChange ?? 0) || 0) * leg.sign,
              rawGamma: m,
            });
          }
        }
      }
    }
    if (!gotFullPage || matchedBySymbol.size >= wantedSymbolsSet.size) break;
  }

  return matchedBySymbol;
}

/**
 * Batch-fetches multi-level CLOB orderbooks from Polymarket in safe chunks.
 */
export async function fetchClobOrderbooks(tokenIds, chunkSize = 140) {
  const uniqueTokens = [...new Set(tokenIds.filter(Boolean))];
  const booksByToken = new Map();
  for (let i = 0; i < uniqueTokens.length; i += chunkSize) {
    const slice = uniqueTokens.slice(i, i + chunkSize);
    const docs = await fetchJsonWithTimeout(`${CLOB_BASE_URL}/books`, {
      method: 'POST',
      body: JSON.stringify(slice.map((t) => ({ token_id: t }))),
    });
    for (const doc of docs ?? []) {
      const parsed = parseClobOrderbook(doc);
      if (parsed && parsed.assetId) {
        booksByToken.set(parsed.assetId, parsed);
      }
    }
  }
  return booksByToken;
}

/**
 * End-to-end live universe discovery:
 * 1) Lists open predicted.gg prediction instruments
 * 2) Matches against active Polymarket Gamma metadata + resolution filters
 * 3) Pulls multi-level CLOB books & updates zero-wait drift ring buffer
 * 4) Pairs <MARKET>_YES and <MARKET>_NO legs for binary complement arbitrage
 */
export async function discoverOpenPredictionUniverse({
  baseUrl = 'https://api.predicted.gg',
  apiKey,
  ringBuffer = {},
  maxSpread = 0.030,
  maxGammaPages = 20,
  nowMs = Date.now(),
}) {
  const instruments = await fetchOpenPredictedInstruments(baseUrl, apiKey);
  const instrumentsBySymbol = new Map();
  for (const inst of instruments) {
    instrumentsBySymbol.set(inst.symbol, inst);
  }

  const wantedSymbols = new Set(instruments.map((i) => i.symbol));
  const gammaBySymbol = await fetchGammaMatchedMarkets(wantedSymbols, maxGammaPages);

  const cleanCandidates = [];
  for (const inst of instruments) {
    const gamma = gammaBySymbol.get(inst.symbol);
    if (!gamma) continue;
    if (!isMarketTradableAndClean(inst, gamma.rawGamma, nowMs)) continue;
    cleanCandidates.push({ inst, gamma });
  }

  const booksByToken = await fetchClobOrderbooks(cleanCandidates.map((c) => c.gamma.token));

  const contracts = [];
  const contractsBySymbol = new Map();
  let wideSpreadSkipped = 0;

  for (const { inst, gamma } of cleanCandidates) {
    const book = booksByToken.get(gamma.token);
    if (!book) continue;

    const drift = updateRingBufferAndDrift(ringBuffer, inst.symbol, book, gamma, nowMs);
    const parsedSym = splitPredictionSymbol(inst.symbol);
    const resolvedEndMs = parseContractResolutionMs({
      gammaEndDate: gamma.endsAtMs,
      instrumentExpiration: inst.expiration,
      eventId: inst.event_id,
      symbol: inst.symbol,
    });
    const effectiveEndsAtMs = Number.isFinite(resolvedEndMs) ? resolvedEndMs : gamma.endsAtMs;
    const daysToEnd = Number.isFinite(effectiveEndsAtMs)
      ? Math.max(0, (effectiveEndsAtMs - nowMs) / DAY_MS)
      : 30;

    const topicKey = extractTopicEntityKey(inst.symbol, inst.name || gamma.question, gamma.slug);
    const resolvesInWindow =
      Number.isFinite(effectiveEndsAtMs) && effectiveEndsAtMs <= PILLAR_B_MAX_RESOLUTION_MS;

    const contract = {
      symbol: inst.symbol,
      side: parsedSym?.side ?? String(inst.outcome_side ?? 'YES').toUpperCase(),
      marketSlug: gamma.slug,
      marketKey: `${String(gamma.slug).toUpperCase()}.${parsedSym?.venue ?? inst.venue ?? 'POLYMARKET'}`,
      eventId: inst.event_id || parsedSym?.marketKey || inst.symbol,
      correlationGroupId: inst.neg_risk_group_id || inst.event_id || gamma.slug || inst.symbol,
      topicKey,
      resolvesInWindow,
      name: inst.name || gamma.question,
      minQty: Number(inst.min_qty ?? 5) || 5,
      qtyIncrement: Number(inst.qty_increment ?? 0.01) || 0.01,
      priceIncrement: Number(inst.price_increment ?? 0.001) || 0.001,
      ticksSpread: Math.max(1, Math.round(book.spread / (Number(inst.price_increment ?? 0.001) || 0.001))),
      token: gamma.token,
      volume24hr: gamma.volume24hr,
      liquidityUsd: gamma.liquidityUsd,
      endsAtMs: effectiveEndsAtMs,
      daysToEnd,
      book,
      drift,
      wideSpread: book.spread > maxSpread,
    };

    contractsBySymbol.set(contract.symbol, contract);
    if (contract.wideSpread) {
      wideSpreadSkipped += 1;
    } else {
      contracts.push(contract);
    }
  }

  // Group paired YES + NO legs sharing the exact underlying binary marketKey
  const pairBuckets = new Map();
  for (const c of contractsBySymbol.values()) {
    const bucket = pairBuckets.get(c.marketKey) ?? {};
    if (c.side === 'YES') bucket.yes = c;
    if (c.side === 'NO') bucket.no = c;
    pairBuckets.set(c.marketKey, bucket);
  }

  const eventPairs = [];
  for (const [marketKey, pair] of pairBuckets.entries()) {
    if (pair.yes && pair.no) {
      eventPairs.push({
        marketKey,
        eventId: pair.yes.eventId,
        correlationGroupId: pair.yes.correlationGroupId,
        topicKey: pair.yes.topicKey,
        yes: pair.yes,
        no: pair.no,
        combinedAsk: pair.yes.book.bestAsk + pair.no.book.bestAsk,
        combinedBid: pair.yes.book.bestBid + pair.no.book.bestBid,
      });
    }
  }

  return {
    instrumentsBySymbol,
    contractsBySymbol,
    contracts,
    eventPairs,
    stats: {
      totalOpenInstruments: instruments.length,
      gammaMatched: gammaBySymbol.size,
      cleanWithBooks: contractsBySymbol.size,
      eligibleTightSpread: contracts.length,
      wideSpreadSkipped,
      pairedBinaryMarkets: eventPairs.length,
    },
  };
}
