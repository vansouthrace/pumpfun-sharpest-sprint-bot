# Pumpfun Sharpest Sprint Bot

[![Competition](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![Rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/vansouthrace/pumpfun-sharpest-sprint-bot/rank.svg)](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![Reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/vansouthrace/pumpfun-sharpest-sprint-bot/reward.svg)](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

A deterministic paper-trading bot for the [Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3) competition on make.fun. It trades newborn pump.fun bonding curves with one small early stake per coin and a tight bracket exit.

## How it works

- **Early small stakes, not chasing pumps.** The market moves in bursts that finish inside the 2-slot latency, so chasing a pump always buys the top. The bot instead buys one 0.01 SOL stake in nearly every newborn coin the moment its real SOL reserve reaches 0.5 SOL and its price is at or above its creation price (within 600 slots of creation).
- **Tight bracket exits.** Every position is managed against its average cost basis with integer bigint math: sell half at +5%, hard stop at −1%, and a time stop after 300 slots held.
- **Let winners ride, cheaply.** After the first take-profit, the remaining half is sold on an 8% retrace below its peak, or at +200% — so the rare second leg or migration is captured without paying for it in the common case.
- **One buy per coin, never more.** No pyramiding: adding to a position buys at a worse price and lost money in backtests. At most 5 open positions, at most 16 orders per batch, no shorts, no leverage.
- **Fully deterministic.** Every decision is a pure function of the hello message and the batches seen so far — no clock, no randomness, no environment reads — so the two grading executions produce byte-identical action logs.

## Local grading

The entrypoint is `main.ts` (Node 22, no dependencies, no build step). Validate it against the kit's dev dataset with the kit's own tooling:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <this-repo> --driver docker --bundle <transcripts.tar.gz>
```

Dev-dataset results with the kit's local simulator: **net PnL −0.318 SOL** over the 24h dev window, **687 coins** with round trips ≥ 0.01 SOL, **max drawdown 3.2%**, and two runs produce byte-identical action logs. The dev window is a hard, pump-and-bleed regime — even the kit's own sniper pilot loses money on it (−0.49 SOL) — so this entry is tuned for the smallest loss per trade and the cheapest fees while keeping the tail exposure that pays in a trending final window.

Per 6-hour slice of the dev window (the final window is 6h long), the same bot scores −0.043, −0.075, −0.108 and −0.085 SOL with 115–247 qualifying round trips per slice — consistently the least-bad of every strategy tested (momentum, reversion, slow-grinder, survivor and pyramid variants all lost 2–10× more).

## Tuned parameters

| Parameter | Value | Why |
| --- | --- | --- |
| Entry: min real reserve | 0.5 SOL | earliest the size cap allows a 0.01 SOL buy |
| Entry: min price vs creation | 1.00× | skip coins already dumping below their launch price |
| Entry: max age | 600 slots | newborn coins only; the pump is over within minutes |
| Stake per coin | 0.01 SOL | one buy; the cap binds, and bigger stakes buy later at worse prices |
| Take-profit 1 | +5%, sell half | bank the common small win fast |
| Trailing stop | 8% below peak | rides a second leg, exits the bleed quickly |
| Take-profit 2 | +200%, sell all | the rare runner |
| Hard stop | −1% | every loss stays tiny |
| Time stop | 300 slots | no dead capital; positions recycle to the next newborn coin |

## License

MIT — see [LICENSE](LICENSE).
