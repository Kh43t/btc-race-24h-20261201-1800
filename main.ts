// Senja Pullback — a long-only cbBTC dip buyer for make.fun's bars-replay/v1.
//
// Idea: one-minute cbBTC closes spend most of a day wiggling around a slow
// moving average, and the wiggles mean-revert more often than they run away.
// This bot waits for the close to dip a little under its 70-bar average,
// buys the whole account there, and lets the position go at +2.6% over what
// it paid, or cuts it at -1.2%. A rare deep washout (close 4.5% under the
// 300-bar high) gets its own, wider exit. After one stopped-out pullback
// trade the pullback leg stands down for the rest of the window: a second
// dip in the same regime is usually the same losing trade twice.
//
// Everything is integer (BigInt) math read off the hello scales, so the
// bot's decisions are exact and identical on every run. No clock, no
// randomness, no network, no files: the only inputs are hello and batches.

import * as readline from "node:readline";

// --- strategy constants (all in basis points unless noted) -----------------
const AVERAGE_BARS = 70; // pullback leg measures the dip against this average
const DIP_BPS = 45; // buy when the close crosses this far under the average
const TAKE_BPS = 260; // sell the pullback leg this far above its cost
const STOP_BPS = 120; // ... or cut it this far below its cost
const PEAK_BARS = 300; // washout leg measures against this rolling high
const WASH_BPS = 450; // buy the washout leg this far under the rolling high
const WASH_TAKE_BPS = 240; // washout leg's take-profit
const WASH_STOP_BPS = 250; // washout leg's stop-loss
const MAX_HOLD_BARS = 1440; // a position is never force-sold on time alone
const WARMUP_BARS = 45; // no decisions before this many bars have passed
const LAST_ENTRY_BAR = 1400; // no new entries in the final stretch
const BUY_SLIP_BPS = 100; // max slippage the bot tolerates on a buy
const SELL_SLIP_BPS = 300; // ... and on a sell
const BPS = 10000n;

type Leg = "pullback" | "washout";

// --- a window of closes with a running average and a rolling high ---------
class CloseWindow {
  private closes: bigint[] = [];
  private averageSum = 0n;
  // Indices of closes in decreasing price order; front is the rolling high.
  private peakQueue: number[] = [];
  // Highest close of the previous PEAK_BARS bars, as of the latest push
  // (the latest bar itself never counts toward its own rolling high).
  private peakBeforeLatest: bigint | null = null;

  push(close: bigint): void {
    const idx = this.closes.length;
    // The rolling high for this bar is the max of the previous PEAK_BARS
    // closes; settle it before this bar joins the queue.
    while (
      this.peakQueue.length > 0 &&
      this.peakQueue[0] < idx - PEAK_BARS
    ) {
      this.peakQueue.shift();
    }
    this.peakBeforeLatest =
      this.peakQueue.length > 0 ? this.closes[this.peakQueue[0]] : null;
    this.closes.push(close);
    if (this.closes.length > AVERAGE_BARS) {
      this.averageSum -= this.closes[this.closes.length - 1 - AVERAGE_BARS];
    }
    this.averageSum += close;
    while (
      this.peakQueue.length > 0 &&
      this.closes[this.peakQueue[this.peakQueue.length - 1]] <= close
    ) {
      this.peakQueue.pop();
    }
    this.peakQueue.push(idx);
  }

  get count(): number {
    return this.closes.length;
  }

  get latest(): bigint {
    return this.closes[this.closes.length - 1];
  }

  /** The average of the last AVERAGE_BARS closes, or null until we have them. */
  average(): bigint | null {
    if (this.closes.length < AVERAGE_BARS) return null;
    return this.averageSum / BigInt(AVERAGE_BARS);
  }

  /** Exact sum of the last AVERAGE_BARS closes (the average's numerator). */
  sum(): bigint {
    return this.averageSum;
  }

  /** Highest close of the previous PEAK_BARS bars (not counting the latest). */
  rollingHigh(): bigint | null {
    return this.peakBeforeLatest;
  }
}

// --- the bot ---------------------------------------------------------------
class SenjaPullback {
  private symbol = "CBBTC";
  private priceScale = 5;
  private qtyScale = 8;
  private quoteScale = 6;

  private window = new CloseWindow();
  private pullbackArmed = true;
  private washoutArmed = true;
  private wasUnderAverage = false;
  private wasUnderPeak = false;
  private pullbackLatched = false;
  private openLeg: Leg | null = null;
  private entryFillMs = 0;
  private orderNo = 0;
  private pendingBuys = new Map<string, Leg>();

  configure(hello: any): void {
    const sym = hello.symbols?.[0];
    if (sym) {
      this.symbol = sym.symbol;
      this.priceScale = sym.price_scale;
      this.qtyScale = sym.qty_scale;
    }
    if (hello.capital?.quote_scale !== undefined) {
      this.quoteScale = hello.capital.quote_scale;
    }
  }

  /** Quote units per (qty unit x price unit): 10^(qty+price-quote). */
  private quoteDivisor(): bigint {
    return 10n ** BigInt(this.qtyScale + this.priceScale - this.quoteScale);
  }

  private nextId(side: "b" | "s"): string {
    this.orderNo += 1;
    return `sj-${side}${this.orderNo}`;
  }

  /** Apply the fills the harness reports for the previous reply. */
  applyFills(fills: any[]): void {
    for (const fill of fills ?? []) {
      if (fill.symbol !== this.symbol) continue;
      if (fill.side === "buy" && fill.status === "filled") {
        const leg = this.pendingBuys.get(fill.client_id);
        if (leg) {
          this.openLeg = leg;
          this.entryFillMs = fill.fill_bar;
          this.pendingBuys.delete(fill.client_id);
        }
      } else if (fill.side === "buy") {
        // Rejected buy: the money never moved; the trigger is spent anyway.
        this.pendingBuys.delete(fill.client_id);
      } else if (fill.side === "sell" && fill.status === "filled") {
        this.openLeg = null;
      }
    }
  }

  /** Decide the (at most one) order for this batch. */
  decide(batch: any): any[] {
    const bar = (batch.bars ?? []).find((b: any) => b.symbol === this.symbol);
    const positions = batch.account?.positions ?? [];
    const held = positions.find((p: any) => p.symbol === this.symbol);
    const holding = held !== undefined && BigInt(held.qty) > 0n;

    if (bar) this.window.push(BigInt(bar.c));
    const barIndex = this.window.count - 1;
    if (!bar || barIndex < WARMUP_BARS) return [];

    const close = this.window.latest;

    if (holding) {
      const qty = BigInt(held.qty);
      const cost = BigInt(held.cost_quote_units);
      const take = this.openLeg === "washout" ? WASH_TAKE_BPS : TAKE_BPS;
      const stop = this.openLeg === "washout" ? WASH_STOP_BPS : STOP_BPS;
      const valueTimes = qty * close * BPS;
      const scale = this.quoteDivisor();
      const takeLine = cost * (BPS + BigInt(take)) * scale;
      const stopLine = cost * (BPS - BigInt(stop)) * scale;
      const heldBars =
        this.entryFillMs > 0
          ? Math.floor((batch.t - this.entryFillMs) / 60000)
          : 0;
      let exit = false;
      let stoppedOut = false;
      if (valueTimes >= takeLine) {
        exit = true;
      } else if (valueTimes <= stopLine) {
        exit = true;
        stoppedOut = true;
      } else if (heldBars >= MAX_HOLD_BARS) {
        exit = true;
      }
      if (!exit) return [];
      if (stoppedOut && this.openLeg === "pullback") {
        // One stopped-out pullback trade is enough for this window.
        this.pullbackLatched = true;
      }
      const id = this.nextId("s");
      return [
        {
          side: "sell",
          client_id: id,
          symbol: this.symbol,
          qty: held.qty,
          max_slippage_bps: SELL_SLIP_BPS,
        },
      ];
    }

    // Flat: look for a fresh dip. The trigger state only moves on bars
    // where we are flat, so a dip that starts while we hold cannot
    // re-fire the moment we sell.
    if (barIndex > LAST_ENTRY_BAR) return [];
    const average = this.window.average();
    if (average === null) return [];

    const underAverage =
      close * BigInt(AVERAGE_BARS) * BPS <
      this.window.sum() * (BPS - BigInt(DIP_BPS));
    const peak = this.window.rollingHigh();
    const underPeak =
      peak !== null && close * BPS < peak * (BPS - BigInt(WASH_BPS));

    if (!underAverage) this.pullbackArmed = true;
    if (!underPeak) this.washoutArmed = true;
    const crossAverage = !this.wasUnderAverage && underAverage;
    const crossPeak = !this.wasUnderPeak && underPeak;
    this.wasUnderAverage = underAverage;
    this.wasUnderPeak = underPeak;

    const cash = BigInt(batch.account?.cash_quote_units ?? "0");
    if (cash <= 0n) return [];

    let leg: Leg | null = null;
    if (crossPeak && this.washoutArmed) {
      leg = "washout";
      this.washoutArmed = false;
    } else if (
      crossAverage &&
      this.pullbackArmed &&
      !this.pullbackLatched
    ) {
      leg = "pullback";
      this.pullbackArmed = false;
    }
    if (leg === null) return [];

    const id = this.nextId("b");
    this.pendingBuys.set(id, leg);
    return [
      {
        side: "buy",
        client_id: id,
        symbol: this.symbol,
        notional_quote_units: cash.toString(),
        max_slippage_bps: BUY_SLIP_BPS,
      },
    ];
  }
}

// --- protocol driver: one reply per batch, hello and done need none -------
async function main(): Promise<void> {
  const bot = new SenjaPullback();
  const lines = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });
  for await (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === "hello") {
      bot.configure(msg);
    } else if (msg.type === "batch") {
      bot.applyFills(msg.fills);
      const orders = bot.decide(msg);
      process.stdout.write(
        JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n",
      );
    } else if (msg.type === "done") {
      break;
    }
  }
}

main().catch((err) => {
  process.stderr.write(String(err) + "\n");
  process.exit(1);
});
