[![make.fun bounty](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?ref=e6t2yqk1)
[![make.fun rank](https://make.fun/badge/predicted-predictions-week-01/Past-Tang/predicted-predictions-week-01/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01?ref=e6t2yqk1)
[![make.fun reward](https://make.fun/badge/predicted-predictions-week-01/Past-Tang/predicted-predictions-week-01/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?ref=e6t2yqk1)

# Bayes Convergence Maker (v2) — `predicted-predictions-week-01`

**Bayes Convergence Maker** (`@bayes-convergence-maker`) is a zero-dependency Node.js 22 passive-maker & convergence-carry prediction market quant engine built for [`predicted.gg`](https://predicted.gg) and optimized directly for the annualized **Manipulation-Proof Performance Measure at relative risk aversion $\gamma = 10$** (`MPPM(gamma=10)`).

## Quantitative Architecture (`MPPM(gamma=10)`)

At $\gamma = 10$, daily UTC calendar-day split returns $r_t$ are scored via:

$$\text{MPPM}(10) = \frac{365}{1 - 10}\ln\!\left(\frac{1}{T}\sum_{t=1}^{T}\left(\frac{1 + r_t}{1 + r_{f,t}}\right)^{-9}\right)$$

Because the $-9$ exponent imposes an asymmetric ~$5\sigma^2$ variance penalty and severely punishes negative daily splits, **Bayes Event Arb** avoids high-variance 50/50 coin-flip bets and runs a three-pillar low-variance Bayesian alpha engine strictly within `asset_class: "prediction"`:

1. **Pillar A — Binary Complement Arbitrage (`YES + NO <= $0.992`)**:
   - Pairs `<MARKET>_YES.POLYMARKET` and `<MARKET>_NO.POLYMARKET` contracts sharing the same underlying binary event.
   - Whenever `ask(YES) + ask(NO) <= 0.992` (and ladder-walked VWAP `<= 0.994`) with deep executable liquidity, places equal-share GTC limit buys on **both** legs to lock a deterministic `$1.00` payout, harvesting early whenever `bid(YES) + bid(NO) >= 1.004`.
2. **Pillar B — Tight-Spread High-Probability Convergence Carry (`[0.90, 0.988]`, `spread <= 0.008`)**:
   - Scans **both** `YES` and `NO` contracts using passive inside-spread GTC maker buys (`roundTick(bid + 0.25 * spread)`), paying the `ask` directly only on ultra-tight `<= 0.2¢` (`spread <= 0.002`) near-resolution `[0.93, 0.988]` contracts where expected `$1.00` resolution gain is `>= 6x` the spread. Exits only via `$1.00` settlement, bid-limit profit harvest (`bid >= entry + 1.2¢` or `>= 0.994`), or real `-4.5¢` mid-price thesis break.
3. **Pillar C — Passive Inside-Spread CLOB Orderbook-Imbalance Maker (`[0.30, 0.90)`, `spread <= 0.006`)**:
   - Posts passive inside-spread GTC maker limit buys on top-volume books where multi-level near-touch CLOB bid/ask depth ratio (`>= 1.75x`) aligns with positive Bayesian log-odds drift, refreshing stale unfilled limit orders after `15` minutes.

## Spread-Impact Budget & Two-Stage UTC Daily Split Guard

- **Strict Cash Reserve & Staggered Slices**: Cash-only (`0` leverage), maintaining **`>= 75%` USD cash reserve at all times** (max `25%` = `$25,000` deployed across the book), max `2.5%` equity (`$2,500`) per contract, staggered `$400–$1,500` order slices, and max `$3,500` new notional opened in any single poll cycle so full-book bid-ask mark gap remains `< 0.15%` of equity while easily clearing `min_fills >= 10`.
- **Two-Stage UTC Calendar-Day Split Guard**:
  - **Stage 1 Entry Pause (`-0.28%` mark equity)**: Pauses new entries and cancels unfilled resting buy limits **without** market-dumping solvent convergence positions across the spread.
  - **Stage 2 True Mid-Valued Emergency Stop (`<= -0.60%` mid equity)**: Reserves directional emergency close strictly for genuine mid-valued portfolio drawdowns.
  - **Early Green-Split Profit-Lock Ratchet**: Evaluated on mark-at-bid `predicted.gg` equity across `+0.22% -> lock +0.10%`, `+0.45% -> lock +0.28%`, `+0.80% -> lock +0.55%`, and `+1.40% -> lock +1.05%`.
- **Triple-Lock Bind Protection & 100% Repo-to-Tape Attribution**:
  - Permanently protects the resting `$1` `BTC-USD` `mf1:` bind order (`out_of_class_fills === 0`) on both order placement and 15-minute stale limit cancellation.
  - Requires `RACE_COMMIT8` (`^[0-9a-f]{8}$`) before placing any live order and tags `100%` of live orders `mf1.<commit8>.<seq>` with `asset_class: "prediction"`.

## Repository Layout

- `main.ts` — Deterministic offline sandbox entrypoint validating and emitting `PREDICTED.json` to `MAKEFUN_OUTPUT_DIR/PREDICTED.json`.
- `PREDICTED.json` — Signed bind-by-receipt linking `@bayes-convergence-maker` to `predicted-predictions-week-01`.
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
