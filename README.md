[![make.fun bounty](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?ref=e6t2yqk1)
[![make.fun rank](https://make.fun/badge/predicted-predictions-week-01/Past-Tang/predicted-predictions-week-01/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01?ref=e6t2yqk1)
[![make.fun reward](https://make.fun/badge/predicted-predictions-week-01/Past-Tang/predicted-predictions-week-01/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?ref=e6t2yqk1)

# Bayes Resolution Arb (v3) — `predicted-predictions-week-01`

**Bayes Resolution Arb** (`@bayes-resolution-arb`) is a zero-dependency Node.js 22 high-certainty resolution-convergence & passive-maker prediction market quant engine built for [`predicted.gg`](https://predicted.gg) and optimized directly for the annualized **Manipulation-Proof Performance Measure at relative risk aversion $\gamma = 10$** (`MPPM(gamma=10)`).

## Quantitative Architecture (`MPPM(gamma=10)`)

At $\gamma = 10$, daily UTC calendar-day split returns $r_t$ are scored via:

$$\text{MPPM}(10) = \frac{365}{1 - 10}\ln\!\left(\frac{1}{T}\sum_{t=1}^{T}\left(\frac{1 + r_t}{1 + r_{f,t}}\right)^{-9}\right)$$

Because the $-9$ exponent imposes an asymmetric ~$5\sigma^2$ variance penalty and severely punishes negative daily splits, **Bayes Event Arb** avoids high-variance 50/50 coin-flip bets and runs a three-pillar low-variance Bayesian alpha engine strictly within `asset_class: "prediction"`:

1. **Pillar A — Binary Complement Arbitrage (`YES + NO <= $0.993`)**:
   - Pairs `<MARKET>_YES.POLYMARKET` and `<MARKET>_NO.POLYMARKET` contracts sharing the same underlying binary event.
   - Whenever `ask(YES) + ask(NO) <= 0.993` (and ladder-walked VWAP `<= 0.995`) with deep executable liquidity, places equal-share GTC limit buys on **both** legs to lock a deterministic `$1.00` payout, harvesting early whenever `bid(YES) + bid(NO) >= 1.004`.
2. **Pillar B (Primary) — Ultra-High-Certainty Near-Resolution Convergence (`[0.955, 0.993]`, `spread <= 0.005`)**:
   - Scans **both** `YES` and `NO` contracts in `[0.955, 0.993]` with `<= 0.5¢` spreads, prioritizing year-end (`Dec 31` / `<= 2027-01-02T18:00:00Z`) contracts that settle deterministically to `$1.00` cash **inside** the scoring window.
   - Posts passive inside-spread GTC maker buys (`roundTick(bid + 0.25 * spread)`), crossing the ask directly only on `<= 0.2¢` (`spread <= 0.002`) books where expected `$1.00` settlement gain is `>= 6x` the spread. Exits solely via `$1.00` settlement, bid-limit profit harvest (`bid >= entry + 1.2¢` or `>= 0.996`), or genuine `-4.5¢` mid-price thesis break.
3. **Pillar C (Restricted) — Ultra-Liquid CLOB Imbalance Maker (`[0.30, 0.90)`, `spread <= 0.003`, `<= $600`)**:
   - Disabled for speculative mid-probability bets unless `spread <= 0.003`, 24h volume `>= $75,000`, and multi-level CLOB bid/ask depth imbalance `>= 2.4x`, strictly capped at `<= $600` (`0.6%` equity) via passive inside-spread maker limits.

## Topic Deduplication, `qty_increment` Hygiene & UTC Daily Split Guard

- **Topic/Country/Entity Deduplication & Tight Spread-Impact Budget**: Deduplicates across `event_id`, `neg_risk_group_id`, **and** normalized topic/entity stems (`CUBA`, `IRAN_ISRAEL`, `BITCOIN_CRYPTO`, `FED_RATES`, `FRANCE_ELECTION`, etc. — max `1` contract per country/person/bill topic). Maintains **`>= 86%` USD cash reserve at all times** (`<= 14%` = `$14,000` max total deployed book), `<= $1,200` (`1.2%` equity) per contract, `$400–$900` staggered slices (`<= $2,400` per cycle) so worst-case full-book mark gap is `< 0.05%` while comfortably clearing `min_fills >= 10`.
- **Exact `qty_increment` Flooring & `10m` 422 Backoff**: Floors every buy and sell/exit quantity strictly to `instrument.qty_increment` (`0.01`), skips residual dust `< min_qty`, and enforces a per-symbol `10m` backoff on any HTTP 422 response so rejected orders never retry-spam.
- **Two-Stage UTC Calendar-Day Split Guard**:
  - **Stage 1 Entry Pause (`-0.28%` mark equity)**: Pauses new entries and cancels unfilled resting buy limits **without** market-dumping solvent convergence positions across the spread.
  - **Stage 2 True Mid-Valued Emergency Stop (`<= -0.60%` mid equity)**: Reserves directional emergency close strictly for genuine mid-valued portfolio drawdowns.
  - **Early Green-Split Profit-Lock Ratchet**: Evaluated on mark-at-bid `predicted.gg` equity across `+0.22% -> lock +0.10%`, `+0.45% -> lock +0.28%`, `+0.80% -> lock +0.55%`, and `+1.40% -> lock +1.05%`.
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
