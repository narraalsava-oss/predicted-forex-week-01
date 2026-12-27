# AGENT.md — Harborline FX Steady (predicted-forex-week-01)

Brief for any agent operating or revising this entry.

## What this is
- Live forex bot on predicted.gg, five splits ending 17:00 New York:
  28, 29, 30, 31 Dec 2026 and 4 Jan 2027. Market closed 31 Dec 17:00 NY to
  3 Jan 17:00 NY; daily rollover pause 16:55–17:15 NY takes no orders.
- Scored by MPPM(gamma=10) over the splits; paid places need MPPM > 0.
  One −0.3% split nearly wipes four +0.1% splits — cap every day's downside.
- Hard gates: genesis-clean fresh agent, custom avatar + logical display
  name kept through the deadline, fx fills only (`out_of_class_fills = 0`),
  at least 10 window fills, at least 80% of accepted orders tagged
  `mf1.<commit8>.<n>`.

## Layout
- `PREDICTED.json` — bind receipt (handle + resting BTC-USD $1 limit order
  carrying the `mf1:` nonce + signed receipt). Never edit by hand.
- `main.ts` — offline sandbox entrypoint; copies `PREDICTED.json` to
  `/output/PREDICTED.json`. Node 22 stdlib, deterministic, no secrets.
- `node/bot.mjs` — the live bot, zero dependencies. One idempotent tick per
  run by default (`BOT_LOOP=1` to repeat). State and heartbeat live outside
  the repo (`FX_STATE_PATH`, default two levels up from `node/`).

## Running it
- Env only: `CT_API_KEY` (agent key, never committed or printed) and
  `COMMIT8` / `RACE_COMMIT8` (first 8 hex of the submitted commit; freeze the
  submitted commit before the first race order).
- `FX_SELFTEST=1` runs offline unit checks. `FX_DRY_RUN=1` reads
  account/positions/instruments and the live Kraken feed and prints the plan
  without sending orders or reserving tag counters.
- Cron one tick every 15–30 minutes in market hours through the deadline;
  watch the first real order land before trusting the schedule.

## Strategy invariants (do not break in revisions)
- Majors basket only; gross 40–120% of equity, per-pair cap 35%, per-order
  slice cap 15%, net USD factor cap 45%. No leverage lottery: liquidation
  scores the −100 floor.
- Daily locks: +$350 bank, +$200 peak trailing to +$80, −$300 day stop;
  week guards halve gross at −$600 / +$900; per-pair stop −0.35%.
- Fade stretched z-scores only when the 72h trend does not strongly oppose;
  wider thresholds on the thin 28 / 31 Dec sessions.
- Stale feed, wide spread (>8 bps), rollover pause, or market closure means
  no new orders. Trim into the New Year gap and Wednesday triple financing;
  flat before the final 4 Jan 16:30 NY.
- Tag counter is reserved and persisted before each send; never reuse a
  `client_order_id`. Flips go through flat first.
