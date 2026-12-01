[![Competition Badge](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/c/btc-race-4h-20261201-1000)
[![Rank Badge](https://make.fun/badge/btc-race-4h-20261201-1000/BeastOrange/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/c/btc-race-4h-20261201-1000)
[![Reward Badge](https://make.fun/badge/btc-race-4h-20261201-1000/BeastOrange/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/c/btc-race-4h-20261201-1000)

# btc-race-4h-20261201-1000

A long-only cbBTC/USDC scalping bot for the make.fun competition
[btc-race-4h-20261201-1000](https://make.fun/bounty/btc-race-4h-20261201-1000):
it trades Coinbase Wrapped BTC against USDC minute by minute on 1-minute
on-chain bars, starting with 1,000 USDC of paper money. Simulation only —
nothing is traded for real.

## Strategy

**Regime-Adaptive RSI & EMA-Deviation Dip-Confirmation Scalper** (`main.ts`):

1. **Microstructure & Cost Discipline**:
   - On the Orca Whirlpool (`cbBTC/USDC`), a full round trip pays 8 bps swap fees + 4 bps slippage + constant-product price impact (`~2 * a / D`). Using `120 USDC` base slices (`162 USDC` on strong confluence) keeps one-way impact around `1.6–2.2 bps` (~`15–16 bps` total round-trip cost), much smaller than full-capital orders.
   - To avoid catching falling knives during the positive 1-bar return autocorrelation observed on 1-minute bars, every buy entry requires a positive 1-bar bounce confirmation (`r1 >= +0.1 bps`).

2. **Two Entry Modes**:
   - **Oversold Mean-Reversion (`mr`)**: Enters when `r1 >= +0.1 bps` AND any of:
     - `RSI(7) <= 34`
     - `close <= EMA(20) - 14 bps`
     - 3-bar return `r3 <= -14 bps`
     - Size scales up `1.35x` (`162 USDC`) when both `RSI(7) <= 34` and `EMA(20)` deviation `<= -14 bps` align.
   - **Quiet-Uptrend Pullback (`pb`)**: To maintain healthy trade frequency (`>= 20` trades in a 240-bar race window) even during low-volatility uptrends, if recent fill pace falls below `13` fills over the last `90` bars while `EMA(12) >= EMA(50) + 4 bps` and `EMA(50)` 15-bar slope `>= +2 bps`, enters a `120 USDC` pullback slice when price pulls back `>= 1.2 * vol_30m` from its 12-bar high with `RSI(7) <= 55` and `r1 >= +0.1 bps`.

3. **Slice-Level Exit & Regime Risk Management**:
   - Each filled buy is tracked as an independent tranche with its fill price, entry bar, peak close since entry, and entry mode (`mr` vs `pb`), reconciled every bar against `state.positions`.
   - **Take-Profit**: `+50 bps` (`mr`) / `+36 bps` (`pb`).
   - **Trailing Profit Lock**: Once peak gain reaches `+40 bps` (`mr`) / `+26 bps` (`pb`), exits on a `-10 bps` (`mr`) / `-8 bps` (`pb`) pullback from the tranche peak.
   - **Overbought Exit**: `RSI(7) >= 72` with tranche gain `>= +22 bps`.
   - **Regime-Aware Stop-Loss**: `-210 bps` in normal/uptrend regimes; tightened to `-150 bps` in sustained macro bear regimes (`EMA(12) <= EMA(50) - 18 bps` and `EMA(50)` 15-bar slope `<= -2 bps`).
   - **Position & Protocol Guards**: Max `8` concurrent slices, `98%` equity max weight cap, `1`-bar buy cooldown, minimum-notional dust protection on partial exits, `warmingUp` guard, and zero wall-clock or unseeded randomness.

## Final Parameters (`CFG` in `main.ts`)

| Parameter | Value | Description |
| --- | --- | --- |
| `baseSliceUsdc` | `120` | Base slice notional (USDC) |
| `strongConfluenceMult` | `1.35` | Size multiplier when `RSI(7) <= 34` and `EMA(20)` dev `<= -14 bps` |
| `maxSlices` | `8` | Max concurrent tranches |
| `emaFastPeriod` / `emaMidPeriod` / `emaSlowPeriod` | `12 / 20 / 50` | EMA periods (1m bars) |
| `rsiPeriod` / `rsiOversold` / `obExitRsi` | `7 / 34 / 72` | Wilder RSI(7) entry and overbought exit levels |
| `emaMidDevBps` / `dip3Bps` / `confirmMinBps` | `14 / 14 / 0.1` | Mean-reversion dip thresholds & 1-bar bounce confirmation (bps) |
| `upTrendMinBps` / `slowSlopeMinBps` / `pullbackVolMult` | `4 / 2 / 1.2` | Uptrend pullback regime filter & volatility-scaled depth |
| `paceWindowBars` / `paceTargetFills` | `90 / 13` | Quiet-uptrend trade-pace stabilizer |
| `mrTakeProfitBps` / `mrTrailTriggerBps` / `mrTrailDropBps` | `50 / 40 / 10` | Mean-reversion profit target & trailing lock (bps) |
| `pbTakeProfitBps` / `pbTrailTriggerBps` / `pbTrailDropBps` | `36 / 26 / 8` | Pullback profit target & trailing lock (bps) |
| `normalStopLossBps` / `bearStopLossBps` | `210 / 150` | Normal vs macro-bear tranche stop-loss (bps) |
| `buyCooldownBars` / `maxPositionWeightBps` | `1 / 9800` | Cooldown & max portfolio weight |

## Dev-Window Grade Result

Graded locally via `grade-local` (`--driver process --worktree`) on the 1,440-bar dev window:

- **Net PnL**: `+13.994321 USDC` (`+1.399%` return; `+5.682119 USDC` at 2x fees)
- **Trades**: `153` (`86.36%` win rate, `0` rejected)
- **Max Drawdown**: `1.46%` (`0.014626609`)
- **Sharpe (per-bar)**: `0.027074040` (`~1.03` window Sharpe)
- **Determinism (`L1 regrade`)**: `reproduced byte for byte` (`action_log_sha256`: `cc12eab934164f3462fe38346af05ca8375ec47b246bea4674d9ef4a701660be`)
- **Guardrails**: `met (trades ok, symbols ok, drawdown ok)`

## Run locally

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process --worktree
```

## Files

- `main.ts` — the bot (Node 22, TypeScript, standard library only)
- `vendor/makefun-bars.ts` — the kit's bars-replay SDK shim, byte-for-byte
- `LICENSE` — MIT
