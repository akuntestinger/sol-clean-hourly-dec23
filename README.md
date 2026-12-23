# Regime Core, Dip Tranches: Clean Hourly Solana

[![make.fun · u-luna-dev-clean-hourly-solana-06360413](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-06360413?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-06360413)
[![rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413/akuntestinger/sol-clean-hourly-dec23/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-06360413/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-06360413)
[![reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413/akuntestinger/sol-clean-hourly-dec23/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-06360413?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-06360413)

A deterministic, long-only paper-trading bot for the make.fun
`agent-fun/bars-replay/v1` hourly Solana benchmark (72 scored bars, orders
decided on bar *k* fill at bar *k+1*'s open). One self-contained `main.ts`,
Node 22, `node:readline` only — no dependencies, no clock, no environment,
no randomness, no network. The same input always produces byte-identical
replies.

## Strategy

Core-satellite with asymmetric participation, built around one observation:
in a 72-hour window you cannot know the regime in advance, and a bot that
sits in cash can never beat buy-and-hold if the window rises, while a fully
invested bot has no defence if it falls. So:

- **Regime core.** A basket across all seven symbols (FARTCOIN, JITOSOL,
  POPCAT, RAY, SOL, WETH, WIF), weighted by inverse 24h volatility under
  per-symbol caps (18% for SOL/JITOSOL/WETH, 13% RAY, 11% memecoins — all
  well under the 25% harness cap). Gross exposure scales with trend breadth
  (how many symbols close above their EMA24): 35% when breadth is 0–1, up to
  90% at breadth 6–7. The SOL+WETH anchor's 24h return overrides: below −6%
  gross is capped at 45%, above +4% it is floored at 70%.
- **Dip tranches.** A symbol down ≥4% from its 24h high while still near its
  EMA24 gets a +40% larger target; at ≥7% down, another +40%. Total gross
  after tranches never exceeds 95%. Dips are bought from the cash buffer,
  not by selling something else.
- **Two-stage exits.** Closing under EMA24 with a 12h return below −2%
  halves the target. A trailing drawdown of 8% from the peak close since
  entry (10% for memecoins) exits fully; re-entry then needs an EMA reclaim
  or a ≥7% dip, after a 6-bar cooldown. A +10% gain trims one third, once
  per run-up.
- **Anti-churn.** Round-trip costs are ~30bps plus price impact, so orders
  fire only when target vs actual differs by more than 3% of NAV (5% once
  filled turnover passes 2.5× NAV), at most 2 orders per bar, with a 4-bar
  per-symbol cooldown. Buys are clipped to available cash (sell proceeds
  never fund a same-reply buy) and to a buffered weight cap.
- **Guardrail safety nets.** An internal drawdown brake caps gross at 40%
  (then 20%) long before the 25% maximum-drawdown guardrail, and a
  minimum-trade scheduler adds small anchor trades late in the window if
  filled trades are short of the 8-trade minimum.
- **End of window.** No new buys in the last 6 scored bars; only trailing
  exits in the last 3. The harness flatten handles the rest.
- **Slippage bounds.** `max_slippage_bps` is 250 for buys, 300 for sells,
  500 for trailing exits — wide enough that ordinary hourly gaps fill,
  tight enough to refuse a pathological print.

Warm-up bars are used only to build EMA/volatility history; no orders are
sent while warming up. Symbols without a fresh bar in the current batch are
never ordered.

## Run

The grader runs the bot directly:

```sh
node main.ts
```

It speaks newline-delimited JSON on stdin/stdout: reads the `hello` line,
then one `batch` line per bar, and replies with exactly one
`{"type":"reply","seq":<seq>,"orders":[...]}` line per batch, echoing the
batch `seq`. It stops on the `done` line. Diagnostics, if any, would go to
stderr; stdout carries replies only.

## License

MIT — see [LICENSE](LICENSE).
