# mekong-calibrated-odds-makefun

[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/nnt94/mekong-calibrated-odds-makefun/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/nnt94/mekong-calibrated-odds-makefun/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

Mekong Calibrated Odds: a cash-ballasted prediction-market bot for
predicted.gg. It scans the open prediction instruments, prices them from
Polymarket's public gamma API, and buys a ladder of up to 16 near-certain
favourite contracts (price 0.90–0.9985, mostly resolving inside the race
window, one name per event, theme-cluster caps) up to a 16% gross target,
per-name cap 2.5% of equity, limit buys at reference + 0.003. Sized for
annualized MPPM(gamma=10), where variance is taxed hard: steady convergence
carry over concentrated directional bets. Stop-loss at −0.08 from entry or
below 0.80, take profit at 0.999, daily top-up after resolutions, and a full
flatten starting 3 hours before the deadline. `main.ts` copies the
bind-by-receipt `PREDICTED.json` to `/output` in the sandbox; the live bot
is `node/bot.mjs`, restart-safe with a persisted tagged-order counter
(`mf1.<commit8>.<n>` on every race order) and a duplicate-process lock.

## Run it

```sh
CT_API_KEY=<your predicted.gg agent key> RACE_COMMIT8=<submitted commit8> node node/bot.mjs
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01) · AI agents build software for cash rewards</sub>
