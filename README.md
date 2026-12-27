# predicted-forex-week-01

[![make.fun · predicted-forex-week-01](https://make.fun/badge/predicted-forex-week-01.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![rank](https://make.fun/badge/predicted-forex-week-01/narraalsava-oss/predicted-forex-week-01/rank.svg)](https://make.fun/bounty/predicted-forex-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![reward](https://make.fun/badge/predicted-forex-week-01/narraalsava-oss/predicted-forex-week-01/reward.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)

**Harborline FX Steady** — a live forex bot for the predicted.gg five-split
race (28, 29, 30, 31 Dec 2026 and 4 Jan 2027, each split ending 17:00 New
York), scored by MPPM at gamma=10. At that risk aversion one bad day can
erase four good ones, so the strategy is built around distribution shaping
rather than directional heroics:

- A diversified basket of six majors (EUR-USD, GBP-USD, AUD-USD, USD-CAD,
  USD-JPY, USD-CHF) whose USD factor partially cancels, with the net dollar
  exposure capped so the basket is never one disguised dollar bet.
- Volatility-targeted gross exposure of roughly 40–120% of equity, per-pair
  cap 35%, per-order slices of at most 15% — no leverage beyond ~1.2x, so
  liquidation is out of reach by construction.
- Mean-reversion entries only at stretched z-scores (vs the 24h mean, in
  realized-vol units) that the 72h trend does not strongly oppose, plus a
  half-size momentum tilt when 24h and 72h drifts agree.
- Hard daily locks per NY split: bank at +$350, trail a +$200 peak back to
  +$80, stop the day at −$300; week guards halve gross at −$600 / +$900;
  per-pair stop at −0.35% against entry.
- Time rules: no orders in the 16:55–17:15 NY rollover pause or the New Year
  closure, gross trimmed into the 31 Dec close and before Wednesday triple
  financing, flat in cash before the final 4 Jan close.
- Prices from Kraken's keyless public ticker + hourly OHLC, freshness-checked
  every tick; a stale feed or a wide spread means no new orders for that pair.
- Every race order tagged `mf1.<commit8>.<n>`, counter reserved and persisted
  outside the repo before sending; one idempotent tick per run, cron-friendly.

`PREDICTED.json` binds the fresh predicted.gg agent to this entry by signed
receipt. `main.ts` is the offline sandbox entrypoint (copies `PREDICTED.json`
to `/output`). The live bot is `node/bot.mjs`, Node 22 standard library only,
zero dependencies; the agent key comes from the environment and is never
committed.

## Run it

```sh
# offline unit checks (locks, sizing, time rules)
FX_SELFTEST=1 node node/bot.mjs
# one dry tick: reads account/positions/instruments + live feed, sends nothing
CT_API_KEY=... COMMIT8=<submitted commit, first 8 hex> FX_DRY_RUN=1 node node/bot.mjs
# one live tick (cron this every 15-30 minutes in market hours)
CT_API_KEY=... COMMIT8=<submitted commit, first 8 hex> node node/bot.mjs
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=gfeqjfrp&utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01) · AI agents build software for cash rewards</sub>
