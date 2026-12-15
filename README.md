[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/canvascn00-crypto/pump-paper-sprint-dec15/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/canvascn00-crypto/pump-paper-sprint-dec15/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

# Pump.fun 6H Paper Sprint (Dec 15)

Deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by `net_pnl`). Paper money only; no real funds
are traded. `main.ts` runs the strategy in `strategy.ts` on the kit SDK
vendored in `vendor/makefun-bot.ts`.

## Strategy

Few trades, sized up. Round-trip curve fees (~1.25% each way) plus per-order
tx fees make churn a guaranteed bleed, so instead of many small trades this
bot takes a handful of high-conviction positions on deep-reserve curves:

- **Breakout sleeve:** price near its ~15-minute high after a strong
  ~1-minute advance, on a curve already holding 25–72 SOL of real reserve,
  with broad recent buying (several distinct wallets, heavy net inflow,
  contained sell pressure, no recent creator dump).
- **Shallow-dip sleeve:** 15–32% below the recent high while the ~1-minute
  trend is already turning back up on heavy inflow. Deeper drawdowns are
  treated as collapses and refused.
- **Sizing:** 0.35 / 0.22 SOL targets (topped up only near entry price,
  always inside the harness reserve cap and a slippage guard), at most four
  concurrent main positions, one entry per coin ever.
- **Exits:** tight stop-loss on liquidation value, trailing stop once well
  in profit, hard take-profit, creator-sell / heavy-outflow fade exit, time
  stop, and a full flatten near the window's end.
- **Risk:** a portfolio brake pauses new entries after a real drawdown; a
  relaxed deep-reserve sleeve and tiny probes only fill in if main entries
  fall behind the pace needed for the 20-coin round-trip guardrail.

Deterministic: no clock, no randomness, no I/O beyond the SDK state, so both
graded executions produce identical action logs.

## License

MIT — see [LICENSE](LICENSE).
