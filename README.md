[![make.fun bounty](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?ref=e6t2yqk1)
[![make.fun rank](https://make.fun/badge/predicted-predictions-week-01/Past-Tang/predicted-predictions-week-01/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01?ref=e6t2yqk1)
[![make.fun reward](https://make.fun/badge/predicted-predictions-week-01/Past-Tang/predicted-predictions-week-01/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?ref=e6t2yqk1)

# Bayes Resolution Arb (v4.2) — `predicted-predictions-week-01`

**Bayes Resolution Arb v4.2** (`@bayes-resolution-arb`) is a zero-dependency Node.js 22 near-term resolution-convergence, L2 depth-guarded passive-maker, and dislocation-arbitrage prediction market quant engine built for [`predicted.gg`](https://predicted.gg) and optimized for top-decile **Manipulation-Proof Performance Measure at relative risk aversion $\gamma = 10$** (`MPPM(gamma=10)`).

## Quantitative Architecture (`MPPM(gamma=10)`)

At $\gamma = 10$, daily UTC calendar-day split returns $r_t$ are scored via:

$$\text{MPPM}(10) = \frac{365}{1 - 10}\ln\!\left(\frac{1}{T}\sum_{t=1}^{T}\left(\frac{1 + r_t}{1 + r_{f,t}}\right)^{-9}\right)$$

Because the $-9$ exponent imposes an asymmetric ~$5\sigma^2$ variance penalty and severely punishes negative daily splits, **Bayes Event Arb** avoids high-variance 50/50 coin-flip bets and runs a three-pillar low-variance Bayesian alpha engine strictly within `asset_class: "prediction"`:

1. **Pillar A — Binary Complement & Multi-Outcome Sum Dislocation Arbitrage (`YES + NO < $0.985`)**:
   - Pairs `<MARKET>_YES.POLYMARKET` and `<MARKET>_NO.POLYMARKET` contracts sharing the same binary event alongside mutually-exclusive `neg_risk_group_id` baskets (`sum(ask) < 0.985`) to lock riskless `$1.00` settlement payouts, harvesting early whenever `bid(YES) + bid(NO) >= 1.004`.
2. **Pillar B (Primary) — Hard Near-Term (`<= 2027-01-03T12:00Z`) High-Certainty Convergence (`[0.84, 0.994]`)**:
   - Strictly restricts directional convergence carry to contracts resolving **inside the contest window (`<= 2027-01-03T12:00:00Z`)**, cross-validated across Polymarket Gamma `endDate`, `instrument.expiration`, `event_id` ISO dates, and symbol date tokens, with a pre-contest-close freeze after `2027-01-02T22:00:00Z` (`<= 23:30Z` settlements or instant arb only).
   - **L2 `1.2¢` Cumulative Bid-Support Depth Guard**: Requires external Polymarket CLOB L2 bid liquidity within `1.2¢` (`0.012`) below entry price `>= max($3,500, 2.5 * orderNotionalUsd)` before placing (or keeping) any bid so post-fill air-pocket drops cannot occur.
3. **Pillar C — Near-Term (`<= Jan 4`) `ER >= 0.38` Microstructure Momentum & Patient Far-Dated Maker Unwinds**:
   - Unwinds any far-dated (`> 2027-01-05`) legacy holdings patiently via **passive maker GTC limit sells** at `Math.max(bestBid, avg_cost - 0.004, fairMid - 0.002)` (repricing higher if mid rises, never dumping across thin wide bids), recycles `>= 0.995` converged holdings, and captures `ER >= 0.38` L2-supported near-term breakouts.

## Full-Capital Deployment, Adaptive `volume_cap` Slicing & High-Scale Daily Split Protection

- **Full-Capital Diversified Deployment (`85%–95%+` Equity Working, up to `1.25x` Domain BP)**: Utilizes idle cash across `14–24` topic-deduplicated contracts (`<= $7,500` per market, `<= 2` distinct contracts per macro topic, separating negatively-correlated upper vs lower Bitcoin barriers) with automatic HTTP 422 `volume_cap` downsizing (`details.max_qty * 0.88`) and exact `0.01` `qty_increment` flooring.
- **Never-Cross-Wide-Asks Passive Maker Execution (`<= 0.1¢` Bid-Mark Shock)**: Crosses the ask immediately **only** when `spread <= 0.7¢` (`0.007`) **and** net yield to `$1.00` (or arb edge) `>= +1.6%`; whenever `0.7¢ < spread <= 3.0¢`, places passive maker GTC limit buys at `bid + 0.001` (capped by `Math.min(mid, ask - 0.003)`, or `bestBid` on `1¢`-tick books) so entry mark-at-bid shock stays `<= 0.1¢`.
- **True Adverse-Drift Risk Shield (`fairDriftEquity` & `entryBidAtOpen`)**:
  - Tracks `entryBidAtOpen` & `entryAskAtOpen` per position and evaluates daily stop protection (`-0.85%` pause / `-1.10%` hard stop) on `fairDriftEquity = markEquity + sum(qty * min(currentSpread, entrySpread) * 0.85)` so zero-movement bid-ask mark gaps never trigger artificial panic liquidations.
  - Never panic-liquidates solvent Pillar-B `[0.84, 0.995]` convergence contracts unless live `bid` genuinely drops `>= 3.5¢` (`0.035`) below `entryBidAtOpen`, while trailing daily mark-at-bid profits uncapped above `+2.20%` (`dayPeakReturn - 0.60%`).
- **Triple-Lock Bind Protection & 100% Repo-to-Tape Attribution**:
  - Permanently protects the resting `$1` `BTC-USD` `mf1:` bind order (`out_of_class_fills === 0`) on both order placement and 15-minute stale limit cancellation.
  - Requires `RACE_COMMIT8` (`^[0-9a-f]{8}$`) before placing any live order and tags `100%` of live orders `mf1.<commit8>.<seq>` with `asset_class: "prediction"`.

## Repository Layout

- `main.ts` — Deterministic offline sandbox entrypoint validating and emitting `PREDICTED.json` to `MAKEFUN_OUTPUT_DIR/PREDICTED.json`.
- `PREDICTED.json` — Signed bind-by-receipt linking `@bayes-resolution-arb` to `predicted-predictions-week-01`.
- `src/polymarket-feeds.mjs` — Live `predicted.gg` open contract discovery, UMA resolution-freeze filter, multi-level Polymarket CLOB book parser, VWAP fill estimator, and zero-wait Tick-1 drift ring buffer.
- `src/signals.mjs` — Bayesian log-odds posterior estimator and Pillar A / B / C entry & exit engines.
- `src/risk.mjs` — Cash buffer allocator, correlation group guard, UTC daily split hard stop, 4-tier profit-lock ratchet, and triple-lock bind order guard.
- `src/bot.mjs` — Live race trading daemon supporting `--dry-run` and `--once`.
- `src/bind.mjs` — Deterministic RFC 4648 base32 `mf1:` bind nonce & resting receipt helper.
- `src/avatar.mjs` — Pure Node `zlib` + CRC32 `256x256` RGB PNG Bayesian crest generator & avatar uploader.
- `test/prediction-engine.test.mjs` — Unit test suite verifying bind cryptography, PNG structure, CLOB book parsing, all 3 alpha pillars, and UTC risk guards.

## Verification & Live Execution

```bash
# 1. Run deterministic unit tests
node --test test/prediction-engine.test.mjs

# 2. Run live predicted.gg + Polymarket CLOB discovery & signal scoring (0 orders sent)
CT_API_KEY=<agent_api_key> node src/bot.mjs --dry-run

# 3. Start live race daemon after final commit submission
CT_API_KEY=<agent_api_key> RACE_COMMIT8=<submitted_commit8> BOT_STATE_FILE=./state.json node src/bot.mjs
```
