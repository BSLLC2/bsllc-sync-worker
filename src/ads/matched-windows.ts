/**
 * Matched before/after windows for an applied change, anchored to the day it
 * was applied and to nothing else.
 *
 *   before = the N days ending the day BEFORE the change
 *   after  = the N days starting the day AFTER the change
 *
 * The day of the change is in neither window: it is half before, half after.
 * Every date is derived from `appliedAt`, never from "today", so a retry a
 * week late reads the same dates the on-time run would have.
 *
 * The after-check waits until the after-window has ended AND a conversion-lag
 * allowance has passed, because a conversion is credited to the day of the
 * click and keeps arriving for days afterwards. Measuring the day the window
 * closes reads a window that is still filling in. The lag is a named default
 * (the worker's `USEFUL_CONVERSION_LAG_DAYS`): the account's own lag is read
 * by the audit, per campaign, and not by this job.
 */
import { USEFUL_CONVERSION_LAG_DAYS } from "./bidding-readiness.js";

export const CONVERSION_LAG_ALLOWANCE_DAYS = USEFUL_CONVERSION_LAG_DAYS;

const DAY = 86_400_000;
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const utcDay = (d: Date) => new Date(`${ymd(d)}T00:00:00.000Z`);
const shift = (d: Date, n: number) => new Date(utcDay(d).getTime() + n * DAY);

export interface MatchedWindows {
  anchor: string;
  horizonDays: number;
  beforeStart: string;
  beforeEnd: string;
  afterStart: string;
  afterEnd: string;
}

export function matchedWindows(appliedAt: Date, horizonDays: number): MatchedWindows {
  return {
    anchor: ymd(appliedAt),
    horizonDays,
    beforeStart: ymd(shift(appliedAt, -horizonDays)),
    beforeEnd: ymd(shift(appliedAt, -1)),
    afterStart: ymd(shift(appliedAt, 1)),
    afterEnd: ymd(shift(appliedAt, horizonDays)),
  };
}

/** The first day (UTC) the after-check may run: the day after the window's end
 *  plus the lag allowance. */
export function afterCheckNotBefore(appliedAt: Date, horizonDays: number, lagDays = CONVERSION_LAG_ALLOWANCE_DAYS): string {
  return ymd(shift(appliedAt, horizonDays + lagDays + 1));
}

export function afterCheckDue(appliedAt: Date, horizonDays: number, now: Date, lagDays = CONVERSION_LAG_ALLOWANCE_DAYS): boolean {
  return ymd(now) >= afterCheckNotBefore(appliedAt, horizonDays, lagDays);
}
