[![make.fun bounty](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?ref=e6t2yqk1)
[![make.fun rank](https://make.fun/badge/predicted-predictions-week-01/Past-Tang/predicted-predictions-week-01/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01?ref=e6t2yqk1)
[![make.fun reward](https://make.fun/badge/predicted-predictions-week-01/Past-Tang/predicted-predictions-week-01/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?ref=e6t2yqk1)

# Bayes Event Arb — `predicted-predictions-week-01`

**Bayes Event Arb** (`@bayes-event-arb`) is a zero-dependency Node.js 22 quantitative prediction market trading engine built for [`predicted.gg`](https://predicted.gg) and optimized directly for the annualized **Manipulation-Proof Performance Measure at relative risk aversion $\gamma = 10$** (`MPPM(gamma=10)`).

## Quantitative Architecture (`MPPM(gamma=10)`)

At $\gamma = 10$, daily UTC calendar-day split returns $r_t$ are scored via:

$$\text{MPPM}(10) = \frac{365}{1 - 10}\ln\!\left(\frac{1}{T}\sum_{t=1}^{T}\left(\frac{1 + r_t}{1 + r_{f,t}}\right)^{-9}\right)$$

Because the $-9$ exponent imposes an asymmetric ~$5\sigma^2$ variance penalty and severely punishes negative daily splits, **Bayes Event Arb** avoids high-variance 50/50 coin-flip bets and runs a three-pillar low-variance Bayesian alpha engine strictly within `asset_class: "prediction"`:

1. **Pillar A — Binary Complement Arbitrage (`YES + NO < $1.00`)**:
   - Pairs `<MARKET>_YES.POLYMARKET` and `<MARKET>_NO.POLYMARKET` contracts sharing the same underlying binary event.
   - Whenever `ask(YES) + ask(NO) <= 0.990` (and ladder-walked VWAP `<= 0.993`) with deep executable liquidity, allocates equal share quantities $Q$ to **both** legs to lock a deterministic `$1.00` payout (`+1.0%` to `+3.0%` zero-drawdown return), harvesting early whenever `bid(YES) + bid(NO) >= 1.004`.
2. **Pillar B — High-Probability Near-Term Convergence Carry (`[0.87, 0.975]`)**:
   - Scans **both** `YES` and `NO` contracts (capturing high-certainty `NO` favorites overlooked by `YES`-only bots) with tight spreads (`<= 0.015`), positive multi-level CLOB bid-depth support, non-negative probability drift, and low Bernoulli variance $p(1-p)$, taking profit cleanly at `bid >= 0.988`.
3. **Pillar C — Liquid CLOB Orderbook-Imbalance & Drift Momentum (`[0.22, 0.87)`)**:
   - Trades top-volume markets (`spread <= 0.012`, 24h volume `>= $20k`) when multi-level near-touch CLOB bid/ask depth ratio (`>= 1.65x`) aligns with short-horizon probability repricing momentum and positive Bayesian posterior log-odds edge, harvesting `+2.5%` to `+4.5%` repricing moves.

## Portfolio & UTC Daily Split Risk Guard

- **Zero Leverage & Cash Reserve**: Cash-only (`0` leverage), maintaining `>= 25%` USD cash reserve at all times, max `8%` equity per contract (well below the `25%` venue order cap), and max `10` concurrent uncorrelated events (`neg_risk_group_id` / `event_id` deduplicated).
- **Per-Position Stop-Loss**: `-8.0%` contract stop-loss (`<= -0.64%` worst-case single-position portfolio impact), with balanced Pillar A complement-arb pairs exempted from single-leg directional stops.
- **UTC Calendar-Day Split Guard**:
  - **Hard Daily Split Stop**: `-0.70%` from `dayOpenEquity` flattens directional risk and pauses new openings until `00:00:00 UTC`.
  - **4-Tier UTC Profit-Lock Ratchet**: Automatically locks daily gains across `+0.75% -> +1.45% -> +2.35% -> +3.50%` peak thresholds, persisted across restarts via `BOT_STATE_FILE`.
- **Triple-Lock Bind Protection & 100% Repo-to-Tape Attribution**:
  - Permanently protects the resting `$1` `BTC-USD` `mf1:` bind order (`out_of_class_fills === 0`).
  - Requires `RACE_COMMIT8` (`^[0-9a-f]{8}$`) before placing any live order and tags `100%` of live orders `mf1.<commit8>.<seq>` with `asset_class: "prediction"`.

## Repository Layout

- `main.ts` — Deterministic offline sandbox entrypoint copying `PREDICTED.json` to `MAKEFUN_OUTPUT_DIR/PREDICTED.json`.
- `PREDICTED.json` — Signed bind-by-receipt linking `@bayes-event-arb` to `predicted-predictions-week-01`.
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
