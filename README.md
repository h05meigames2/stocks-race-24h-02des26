# stocks-race-24h-02des26

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/h05meigames2/stocks-race-24h-02des26/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/h05meigames2/stocks-race-24h-02des26/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A swing-trading bot for the [make.fun stocks race](https://make.fun/c/stocks-race-24h-20261202-0400): it trades the tokenized stocks NVDAX and TSLAX against USDC on 1-minute on-chain bars, starting from $1,000 of paper money, for the highest net PnL over 24 hours.

## Strategy

One-minute bars are mostly noise and a full round trip costs ~42 bps in fees,
slippage and price impact, so scalping cannot pay. This bot only trades the
two volatile assets on 60-bar swings:

- **NVDAX** — buy after a strong 60-bar move in either direction: momentum
  continuation after +0.8%, or dip recovery after −0.8%.
- **TSLAX** — buy after a sharp dip: a 10-bar return at or below −0.4%, or a
  60-bar return at or below −0.8%.
- **QQQX / SPYX** — left alone: their 60-bar moves almost never clear the
  round-trip cost, so trading them would only churn fees.

Each entry risks 50% of equity (the per-position cap), at most one position
per symbol. Exits, whichever comes first: take-profit +2.0% over the entry
close, stop-loss −2.0% under it, or a 60-bar maximum hold. A 5-bar cooldown
follows each exit, and no new entries are opened in the last 60 bars.

## Local dev grade

Graded with the kit's own `grade-local` on the published dev window:

| | |
|---|---|
| Net PnL | **+$12.86** |
| Trades | 28 (NVDAX 24, TSLAX 4) |
| Max drawdown | 1.41% |
| Win rate | 57% |
| Fees paid | $14.21 |

Two independent runs produce byte-identical action logs
(`action_log_sha256 646e5726…8720d`), so the bot is deterministic.

## Run

The bot speaks `agent-fun/bars-replay/v1` on stdin/stdout (Node 22, erasable
TypeScript only, standard library only):

```sh
node main.ts
```

It reads no clock, network, environment or files outside its repository, and
seeds nothing from randomness — every decision is a pure function of the bars
and fills it receives.

## License

MIT — see [LICENSE](LICENSE).
