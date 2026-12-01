import {
  BPS,
  runBars,
  type BarsState,
  type Batch,
  type OrderInput,
} from './vendor/makefun-bars.ts';

interface Slice {
  qty: bigint;
  entryPrice: number;
  entryBar: number;
  peakPrice: number;
  mode: 'mr' | 'pb';
}

interface PendingOrderMeta {
  mode: 'mr' | 'pb';
}

const CFG = {
  baseSliceUsdc: 120,
  strongConfluenceMult: 1.35,
  maxSlices: 8,
  emaFastPeriod: 12,
  emaMidPeriod: 20,
  emaSlowPeriod: 50,
  rsiPeriod: 7,
  rsiOversold: 34,
  emaMidDevBps: 14,
  dip3Bps: 14,
  confirmMinBps: 0.1,
  upTrendMinBps: 4,
  slowSlopeLookback: 15,
  slowSlopeMinBps: 2,
  pullbackLookback: 12,
  pullbackVolMult: 1.2,
  pullbackMaxRsi: 55,
  paceWindowBars: 90,
  paceTargetFills: 13,
  mrTakeProfitBps: 50,
  mrTrailTriggerBps: 40,
  mrTrailDropBps: 10,
  pbTakeProfitBps: 36,
  pbTrailTriggerBps: 26,
  pbTrailDropBps: 8,
  obExitRsi: 72,
  obExitMinGainBps: 22,
  normalStopLossBps: 210,
  bearTrendBps: 18,
  bearSlopeBps: 2,
  bearStopLossBps: 150,
  buyCooldownBars: 1,
  maxPositionWeightBps: 9800n,
  slippageBufferBps: 65,
} as const;

class AdaptiveDipScalper {
  #symbol = 'CBBTC';
  #slices: Slice[] = [];
  #closes: number[] = [];
  #rets1mBps: number[] = [];
  #fillBars: number[] = [];
  #emaFast = 0;
  #emaMid = 0;
  #emaSlow = 0;
  #emaSlowHistory: number[] = [];
  #avgGain = 0;
  #avgLoss = 0;
  #rsi = 50;
  #lastBuyBar = -999;
  #pendingOrders = new Map<string, PendingOrderMeta>();

  onHello(state: BarsState): void {
    if (state.hello.symbols.length > 0) {
      this.#symbol = state.hello.symbols[0]!.symbol;
    }
  }

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const bar = state.latest.get(this.#symbol);
    if (bar === undefined) return [];

    const closeBig = BigInt(bar.c);
    const closeNum = Number(bar.c);

    this.#updateIndicators(closeNum);
    this.#reconcileFills(state, batch, closeNum);

    for (const s of this.#slices) {
      if (closeNum > s.peakPrice) s.peakPrice = closeNum;
    }

    if (state.warmingUp) return [];
    if (this.#closes.length < 16) return [];

    const volBps = this.#rollingVolBps(30);
    const r1 = this.#rets1mBps[this.#rets1mBps.length - 1] ?? 0;
    const n = this.#closes.length;
    const r3 = (closeNum / this.#closes[n - 4]! - 1) * 10000;
    const devMidBps = (closeNum / this.#emaMid - 1) * 10000;
    const trendBps = (this.#emaFast / this.#emaSlow - 1) * 10000;
    const slowSlopeBps =
      this.#emaSlowHistory.length > CFG.slowSlopeLookback
        ? (this.#emaSlow / this.#emaSlowHistory[this.#emaSlowHistory.length - 1 - CFG.slowSlopeLookback]! - 1) * 10000
        : 0;

    const macroBear = trendBps <= -CFG.bearTrendBps && slowSlopeBps <= -CFG.bearSlopeBps;
    const activeStopBps = macroBear ? CFG.bearStopLossBps : CFG.normalStopLossBps;

    const exitOrder = this.#checkExits(state, closeBig, closeNum, activeStopBps);
    if (exitOrder !== null) return [exitOrder];

    const entryOrder = this.#checkEntries(
      state,
      closeBig,
      closeNum,
      volBps,
      r1,
      r3,
      devMidBps,
      trendBps,
      slowSlopeBps,
    );
    if (entryOrder !== null) return [entryOrder];

    return [];
  }

  #updateIndicators(closeNum: number): void {
    this.#closes.push(closeNum);
    const n = this.#closes.length;
    if (n === 1) {
      this.#emaFast = closeNum;
      this.#emaMid = closeNum;
      this.#emaSlow = closeNum;
    } else {
      const af = 2 / (CFG.emaFastPeriod + 1);
      const am = 2 / (CFG.emaMidPeriod + 1);
      const as = 2 / (CFG.emaSlowPeriod + 1);
      this.#emaFast = closeNum * af + this.#emaFast * (1 - af);
      this.#emaMid = closeNum * am + this.#emaMid * (1 - am);
      this.#emaSlow = closeNum * as + this.#emaSlow * (1 - as);

      const prevClose = this.#closes[n - 2]!;
      const r1 = (closeNum / prevClose - 1) * 10000;
      this.#rets1mBps.push(r1);

      const chg = closeNum - prevClose;
      const gain = chg > 0 ? chg : 0;
      const loss = chg < 0 ? -chg : 0;
      if (n <= CFG.rsiPeriod + 1) {
        this.#avgGain += gain / CFG.rsiPeriod;
        this.#avgLoss += loss / CFG.rsiPeriod;
        if (n === CFG.rsiPeriod + 1) {
          this.#rsi = this.#avgLoss === 0 ? 100 : 100 - 100 / (1 + this.#avgGain / this.#avgLoss);
        }
      } else {
        this.#avgGain = (this.#avgGain * (CFG.rsiPeriod - 1) + gain) / CFG.rsiPeriod;
        this.#avgLoss = (this.#avgLoss * (CFG.rsiPeriod - 1) + loss) / CFG.rsiPeriod;
        this.#rsi = this.#avgLoss === 0 ? 100 : 100 - 100 / (1 + this.#avgGain / this.#avgLoss);
      }
    }
    this.#emaSlowHistory.push(this.#emaSlow);
  }

  #reconcileFills(state: BarsState, batch: Batch, closeNum: number): void {
    for (const fill of batch.fills) {
      const meta = this.#pendingOrders.get(fill.client_id);
      this.#pendingOrders.delete(fill.client_id);
      if (fill.symbol !== this.#symbol || fill.status !== 'filled') continue;

      this.#fillBars.push(state.seq);
      const fillQty = BigInt(fill.qty);
      if (fill.side === 'buy') {
        this.#slices.push({
          qty: fillQty,
          entryPrice: Number(fill.price),
          entryBar: state.seq,
          peakPrice: closeNum,
          mode: meta?.mode ?? 'mr',
        });
      } else {
        let rem = fillQty;
        const next: Slice[] = [];
        for (const s of this.#slices) {
          if (rem <= 0n) {
            next.push(s);
            continue;
          }
          if (s.qty <= rem) {
            rem -= s.qty;
          } else {
            next.push({ ...s, qty: s.qty - rem });
            rem = 0n;
          }
        }
        this.#slices = next;
      }
    }
    this.#pendingOrders.clear();

    // Keep internal tranche ledger reconciled with actual exchange position
    const actualQty = state.positions.get(this.#symbol)?.qty ?? 0n;
    let sliceQtySum = 0n;
    for (const s of this.#slices) sliceQtySum += s.qty;
    if (actualQty === 0n) {
      this.#slices = [];
    } else if (sliceQtySum !== actualQty) {
      if (this.#slices.length === 0) {
        this.#slices.push({
          qty: actualQty,
          entryPrice: closeNum,
          entryBar: state.seq,
          peakPrice: closeNum,
          mode: 'mr',
        });
      } else if (sliceQtySum > actualQty) {
        let excess = sliceQtySum - actualQty;
        const adjusted: Slice[] = [];
        for (const s of this.#slices) {
          if (excess <= 0n) {
            adjusted.push(s);
          } else if (s.qty <= excess) {
            excess -= s.qty;
          } else {
            adjusted.push({ ...s, qty: s.qty - excess });
            excess = 0n;
          }
        }
        this.#slices = adjusted;
      } else {
        const last = this.#slices[this.#slices.length - 1]!;
        last.qty += actualQty - sliceQtySum;
      }
    }
  }

  #rollingVolBps(window: number): number {
    const start = Math.max(0, this.#rets1mBps.length - window);
    const len = this.#rets1mBps.length - start;
    if (len < 2) return 5;
    let sum = 0;
    for (let i = start; i < this.#rets1mBps.length; i++) sum += this.#rets1mBps[i]!;
    const mean = sum / len;
    let sq = 0;
    for (let i = start; i < this.#rets1mBps.length; i++) {
      const d = this.#rets1mBps[i]! - mean;
      sq += d * d;
    }
    return Math.max(4, Math.sqrt(sq / len));
  }

  #checkExits(
    state: BarsState,
    closeBig: bigint,
    closeNum: number,
    activeStopBps: number,
  ): OrderInput | null {
    const totalQty = state.positions.get(this.#symbol)?.qty ?? 0n;
    if (totalQty <= 0n || this.#slices.length === 0) return null;

    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const symInfo = state.symbols.get(this.#symbol);
    if (symInfo === undefined) return null;

    for (const s of this.#slices) {
      const gainBps = (closeNum / s.entryPrice - 1) * 10000;
      const peakGainBps = (s.peakPrice / s.entryPrice - 1) * 10000;
      const trailDropBps = (closeNum / s.peakPrice - 1) * 10000;

      const tpBps = s.mode === 'pb' ? CFG.pbTakeProfitBps : CFG.mrTakeProfitBps;
      const trailTrigBps = s.mode === 'pb' ? CFG.pbTrailTriggerBps : CFG.mrTrailTriggerBps;
      const trailDropLimit = s.mode === 'pb' ? CFG.pbTrailDropBps : CFG.mrTrailDropBps;

      const hitTp = gainBps >= tpBps;
      const hitTrail = peakGainBps >= trailTrigBps && trailDropBps <= -trailDropLimit;
      const hitOverbought = this.#rsi >= CFG.obExitRsi && gainBps >= CFG.obExitMinGainBps;
      const hitStop = gainBps <= -activeStopBps;

      if (!hitTp && !hitTrail && !hitOverbought && !hitStop) continue;

      let sellQty = s.qty;
      if (sellQty > totalQty) sellQty = totalQty;
      const estVal = state.value(this.#symbol, sellQty, closeBig);

      if (estVal < minNotional) {
        if (this.#slices.length === 1) {
          sellQty = totalQty;
        } else {
          const quoteScale = 10n ** BigInt(state.hello.capital.quote_scale);
          const scaleFactor = 10n ** BigInt(symInfo.qty_scale + symInfo.price_scale);
          const targetQuote = (minNotional * 102n) / 100n;
          sellQty = (targetQuote * scaleFactor) / (closeBig * quoteScale);
          if (sellQty > totalQty) sellQty = totalQty;
        }
      }

      // Avoid leaving sub-min-notional dust after partial close
      const remainingQty = totalQty - sellQty;
      if (remainingQty > 0n && state.value(this.#symbol, remainingQty, closeBig) < minNotional) {
        sellQty = totalQty;
      }

      if (sellQty <= 0n) continue;
      const sellVal = state.value(this.#symbol, sellQty, closeBig);
      const impact = Number(state.impactBps(this.#symbol, sellVal) ?? 5n);
      const maxSlip = Math.min(200, Math.max(40, CFG.slippageBufferBps + state.hello.fees.slippage_bps + impact));
      const clientId = state.clientId();
      return {
        side: 'sell',
        symbol: this.#symbol,
        qty: sellQty,
        max_slippage_bps: maxSlip,
        client_id: clientId,
      };
    }

    return null;
  }

  #checkEntries(
    state: BarsState,
    closeBig: bigint,
    closeNum: number,
    volBps: number,
    r1: number,
    r3: number,
    devMidBps: number,
    trendBps: number,
    slowSlopeBps: number,
  ): OrderInput | null {
    if (state.seq - this.#lastBuyBar < CFG.buyCooldownBars) return null;
    if (this.#slices.length >= CFG.maxSlices) return null;

    if (r1 < CFG.confirmMinBps) return null;

    const condRsi = this.#rsi <= CFG.rsiOversold;
    const condDev = devMidBps <= -CFG.emaMidDevBps;
    const condDip3 = r3 <= -CFG.dip3Bps;

    let recentFills = 0;
    for (let i = this.#fillBars.length - 1; i >= 0; i--) {
      if (state.seq - this.#fillBars[i]! <= CFG.paceWindowBars) recentFills++;
      else break;
    }
    const quietMode = this.#closes.length >= 30 && recentFills < CFG.paceTargetFills;

    const pbStart = Math.max(0, this.#closes.length - CFG.pullbackLookback);
    let hiRecent = this.#closes[pbStart]!;
    for (let i = pbStart + 1; i < this.#closes.length; i++) {
      if (this.#closes[i]! > hiRecent) hiRecent = this.#closes[i]!;
    }
    const ddRecentBps = (closeNum / hiRecent - 1) * 10000;
    const strongUptrend = trendBps >= CFG.upTrendMinBps && slowSlopeBps >= CFG.slowSlopeMinBps;
    const condUpPb =
      strongUptrend &&
      quietMode &&
      ddRecentBps <= -CFG.pullbackVolMult * volBps &&
      this.#rsi <= CFG.pullbackMaxRsi;

    if (!condRsi && !condDev && !condDip3 && !condUpPb) return null;

    const isStrong = condRsi && condDev;
    const targetUsdc = isStrong
      ? Math.round(CFG.baseSliceUsdc * CFG.strongConfluenceMult)
      : CFG.baseSliceUsdc;

    const quoteUnit = 10n ** BigInt(state.hello.capital.quote_scale);
    const notional = BigInt(targetUsdc) * quoteUnit;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    if (notional < minNotional || state.cash < notional) return null;

    const maxPosVal = (state.equity * CFG.maxPositionWeightBps) / BPS;
    const curQty = state.positions.get(this.#symbol)?.qty ?? 0n;
    const curVal = state.value(this.#symbol, curQty, closeBig);
    if (curVal + notional > maxPosVal || state.weightRoom(this.#symbol) < notional) return null;

    const mode: 'mr' | 'pb' = condRsi || condDev || condDip3 ? 'mr' : 'pb';
    const impact = Number(state.impactBps(this.#symbol, notional) ?? 5n);
    const maxSlip = Math.min(200, Math.max(40, CFG.slippageBufferBps + state.hello.fees.slippage_bps + impact));
    const clientId = state.clientId();
    this.#pendingOrders.set(clientId, { mode });
    this.#lastBuyBar = state.seq;

    return {
      side: 'buy',
      symbol: this.#symbol,
      notional_quote_units: notional,
      max_slippage_bps: maxSlip,
      client_id: clientId,
    };
  }
}

const bot = new AdaptiveDipScalper();
await runBars(bot);
