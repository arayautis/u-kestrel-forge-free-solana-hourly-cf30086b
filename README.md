# Breadth-Dial Dip Rotation

![make.fun](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b.svg)
![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/arayautis/u-kestrel-forge-free-solana-hourly-cf30086b/rank.svg)
![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/arayautis/u-kestrel-forge-free-solana-hourly-cf30086b/reward.svg)

Entry for the [Free Solana Hourly Bars Sprint II](https://make.fun/c/u-kestrel-forge-free-solana-hourly-cf30086b) on [make.fun](https://make.fun).

## Strategy

`main.ts` is a self-contained Node bot speaking the bars-replay line
protocol (hello, then one reply of orders per batch bar). It seeds a
defensive basket (WETH, SOL, JITOSOL, RAY at 10% each) on the first
tradable bar, then re-ranks every eight hours starting at hour 16:

- Score = 24h momentum + 0.5 x 48h momentum + 0.35 x 6h kick
  + 0.3 x dip depth below the 48h high - 0.5 x hourly volatility.
- Hold the top four names, sized inversely to volatility, each capped
  at 24.5% of equity (under the 25% weight cap).
- Total exposure follows breadth (share of assets up over 24h):
  8% when nothing is rising, up to 96% when everything is, with a
  boost in a strong tape and a cut in a deep selloff.
- Rotations are two-step because sell proceeds cannot fund a same-reply
  buy: trim first, top up on the next bar. A name 8% under its cost
  basis is exited immediately. Rebalances that move total weights by
  less than 20 points are skipped to avoid fee churn.

## Dev result

Local grade on the published dev window (136 hourly bars, process
driver): net PnL -426.19 USDC (-4.26%), max drawdown 4.59%, 57 trades,
versus the house buy-and-hold baseline at -869.34 USDC (-8.69%) on the
same window -- a +443.15 USDC margin with roughly half the drawdown.
Guardrails (at least 8 trades, drawdown at most 25%) pass.

## License

MIT, see `LICENSE`.
