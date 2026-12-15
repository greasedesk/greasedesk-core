/**
 * File: lib/leave-carryover.ts
 * UNUSED LEAVE CROSSING INTO THE NEXT YEAR: THE WHOLE RULE, AND NONE OF THE DATABASE.
 *
 * LEAF, deliberately: it reaches nothing. Everything here is arithmetic over values the caller
 * already holds, so it can be read from a server path or a browser one without dragging Prisma in.
 *
 * ON THE BROWSER CLAIM: the first version of this comment said the Roster page bundles this module
 * because it renders the carried line. It does not — checked against the DEPLOYED chunk, which
 * holds the renderer and none of the rule: the page reads server-computed values off its props and
 * never imports this file. The leaf discipline still holds for lib/roster.ts and the two API
 * routes, which is a real constraint; the browser half was a premise nobody had measured.
 *
 * ── CARRY-OVER IS ALLOWANCE ACCOUNTING AND NEVER A LEAVE ROW ────────────────────────────────────
 * getAvailableHours reads LeaveRecord type-blind by design (lib/capacity): every row subtracts
 * capacity whatever its type. So carrying three days as three leave rows would quietly cut the
 * utilisation denominator, the workshop target and break-even hours, with nothing failing anywhere.
 * A carried balance is therefore a LeaveCarryOver row and nothing else, and leave-carryover-gate
 * takes the capacity reading before and after an apply and asserts it is byte-identical.
 *
 * ── THE DEADLINE IS A COUNT OF MONTHS, NOT A DATE ───────────────────────────────────────────────
 * Stored as `leave_carryover_expiry_months`, resolved here. A fixed "31 January" would need a rule
 * for WHICH January, breaks on 29 February, and would fall inside the leave year it belongs to the
 * moment the banked configurable leave-year start lands. Group.fy_start_month is the precedent: a
 * month integer. The resolved date is what the screen shows; the integer is what is stored — and
 * the resolved date is then FROZEN onto the carry row, because a person plans around the date they
 * were told, and an admin shortening the policy later must not move it.
 *
 * The one import is lib/leave-types, which is itself isomorphic and holds DEDUCTS_ALLOWANCE — the
 * single source for which types consume the grant. Re-deciding that here would be a second answer
 * to a question that already has one.
 */
// `import type` for the type, deliberately: a value import of a type-only export type-checks
// clean and then throws at RUNTIME under the gates' TS loader ("does not provide an export named
// LeaveTypeKey"). tsc alone does not catch it.
import { DEDUCTS_ALLOWANCE } from '@/lib/leave-types';
import type { LeaveTypeKey } from '@/lib/leave-types';

/** Why a person carried nothing. Named, never a silent zero: "nobody was eligible" and "this
 *  person could not be assessed" are different reports to the admin running it. */
export const CARRYOVER_REFUSALS = ['carryoverDisabled', 'noAllowance', 'leftBeforeYear', 'nothingUnused'] as const;
export type CarryoverRefusal = typeof CARRYOVER_REFUSALS[number];

export type CappedBy = 'tenantMaximum' | 'override' | null;

const round2 = (n: number): number => Math.round(n * 100) / 100;

/**
 * The last day of the Nth month after the leave year ends.
 *
 * END OF MONTH, not the same day-of-month N months on. Both readings agree on 31 March and part
 * company in February: a 2027 leave year with two months is 29 February 2028, and day-arithmetic
 * from 31 December cannot produce it. The gate pins that case for exactly this reason.
 *
 * `0` means the deadline is the leave year's own last day — carried days that must be used by
 * 31 December are a coherent policy, not a disabled one (disabling is max_days = 0).
 */
export function carryoverDeadline(fromYear: number, expiryMonths: number): string {
  const months = Math.max(0, Math.trunc(expiryMonths));
  const target = 11 + months;                       // December of fromYear is month index 11
  const year = fromYear + Math.floor(target / 12);
  const month = target % 12;
  // Day 0 of the following month = the last day of this one. Leap years included, for free.
  return new Date(Date.UTC(year, month + 1, 0)).toISOString().slice(0, 10);
}

/**
 * The first day from which a carry-over may be APPLIED, counted backwards from the leave year's end.
 *
 * THE FIRST DAY OF THE NTH MONTH BACK, not the same day-of-month N months earlier. One month before
 * a calendar year is 1 December; counting 31 days back from 31 December lands on 30 November, and
 * counting a month back from the 31st asks November for a day it does not have.
 *
 * 0 is the behaviour this setting replaced: apply only once the leave year has ended. The count is
 * clamped to a single leave year — 13 months back would otherwise open the window in the year
 * BEFORE the one being carried out of, which is not a policy anybody means.
 */
export function carryoverWindowOpens(fromYear: number, monthsBefore: number): string {
  const n = Math.min(12, Math.max(0, Math.trunc(monthsBefore || 0)));
  // Month index 0 of fromYear + 1 is January; stepping back n months stays inside fromYear.
  return new Date(Date.UTC(fromYear + 1, 0 - n, 1)).toISOString().slice(0, 10);
}

/** Whether the window is open on `asOf`. The opening day itself counts — a window that opens on
 *  1 December opens ON 1 December. */
export function carryoverWindowOpen(fromYear: number, monthsBefore: number, asOf: string): boolean {
  return asOf >= carryoverWindowOpens(fromYear, monthsBefore);
}

/**
 * What one person may carry out of `fromYear`, and why not when they may not.
 *
 * `balanceDays` is unused ENTITLEMENT. A carry-in from the year before is deliberately not part of
 * it: were it included, a long expiry would let the same days carry forward again and compound.
 */
export function eligibleCarryover(args: {
  fromYear: number;
  balanceDays: number | null;
  maxDays: number;
  overrideDays?: number | null;
  /** The person's last WORKING day, ISO day or null for still employed. */
  workEndDate?: string | null;
}): { days: number; cappedBy: CappedBy; refusal: CarryoverRefusal | null } {
  const no = (refusal: CarryoverRefusal) => ({ days: 0, cappedBy: null as CappedBy, refusal });

  // Tenant policy first — but an OVERRIDE reaches past it. Leave a person could not take because
  // of sickness or family leave carries whatever the garage's own policy says, so refusing the
  // override here would make the product enforce the garage's preference over a statutory right.
  // Ordinary carry-over on the same tenant stays refused, which is the pair that matters: one
  // bypasses the policy by name and with a reason on the record, the other cannot bypass it at all.
  // The cap it departed from is still written to the row (as 0), so the exception reads as one.
  if (!(args.maxDays > 0) && args.overrideDays == null) return no('carryoverDisabled');
  // A null allowance is a missing measurement, not a zero one: there is no balance to carry.
  if (args.balanceDays == null) return no('noAllowance');
  // Nothing to carry INTO. The new leave year opens on 1 January of fromYear + 1; somebody whose
  // last working day precedes that never reaches it.
  if (args.workEndDate && args.workEndDate < `${args.fromYear + 1}-01-01`) return no('leftBeforeYear');
  if (!(args.balanceDays > 0)) return no('nothingUnused');

  const limit = args.overrideDays != null ? args.overrideDays : args.maxDays;
  const days = round2(Math.min(args.balanceDays, Math.max(0, limit)));
  // An override raises the ceiling; it does not invent days the person never had. When the balance
  // is what bound the figure, nothing capped it — reporting 'override' there would read as an
  // exception having been used when it was not.
  const cappedBy: CappedBy = days < args.balanceDays ? (args.overrideDays != null ? 'override' : 'tenantMaximum') : null;
  return { days, cappedBy, refusal: null };
}

/**
 * Leave rows → the days they consume from the grant, dated. THE pro-rata rule, in one place:
 * a full-day row is 1; an hours override is hours ÷ contracted. buildRoster and the carry-over
 * runner both read this, so a balance and a carry-over cannot disagree by a half day.
 *
 * The contracted fallback of 1 guards legacy rows only — writes reject an hours override when
 * contracted hours are unset.
 */
export function deductingDays(
  rows: ReadonlyArray<{ date: string; hours: number | null; type: string }>,
  contractedHoursPerDay: number | null,
): Array<{ date: string; days: number }> {
  const out: Array<{ date: string; days: number }> = [];
  for (const r of rows) {
    if (!DEDUCTS_ALLOWANCE[r.type as LeaveTypeKey]) continue;
    const days = r.hours == null ? 1 : (contractedHoursPerDay ? r.hours / contractedHoursPerDay : 1);
    out.push({ date: r.date, days });
  }
  return out;
}

/**
 * Order of use: carried days are spent before the new year's entitlement — BUT ONLY BY LEAVE DATED
 * ON OR BEFORE THE DEADLINE.
 *
 * A whole-year `min(carried, taken)` is the plausible wrong answer here: it lets an August booking
 * consume days that lapsed in March, so the entitlement looks untouched and the lapse looks like
 * nothing was lost. The deadline bounds which leave can reach the carried pot, and the day itself
 * counts — "use by 31 March" includes the 31st.
 */
export function splitTaken(args: {
  carriedDays: number;
  /** ISO day, or null when nothing was carried. */
  expiresOn: string | null;
  /** Allowance-deducting leave in the leave year: one entry per day taken, pro-rated. */
  deducting: ReadonlyArray<{ date: string; days: number }>;
}): { carriedUsed: number; entitlementUsed: number; carriedRemaining: number } {
  const total = args.deducting.reduce((a, d) => a + d.days, 0);
  const carried = Math.max(0, args.carriedDays || 0);
  if (!carried || !args.expiresOn) {
    return { carriedUsed: 0, entitlementUsed: round2(total), carriedRemaining: round2(carried) };
  }
  const beforeDeadline = args.deducting
    .filter((d) => d.date <= (args.expiresOn as string))
    .reduce((a, d) => a + d.days, 0);
  const carriedUsed = round2(Math.min(carried, beforeDeadline));
  return {
    carriedUsed,
    entitlementUsed: round2(total - carriedUsed),
    carriedRemaining: round2(carried - carriedUsed),
  };
}

/**
 * How many carried days lapsed — or NULL while the deadline is still ahead.
 *
 * Three states, not two. Null is "nothing has lapsed and nothing is yet known to survive"; 0 is a
 * real measurement — the deadline passed and every carried day was used. Rendering the first as
 * "0 lapsed" tells a person their leave is safe on the day it dies.
 */
export function lapsedDaysAsAt(args: {
  carriedDays: number;
  carriedUsed: number;
  expiresOn: string;
  /** ISO day. */
  asOf: string;
}): number | null {
  if (args.asOf <= args.expiresOn) return null;
  return round2(Math.max(0, (args.carriedDays || 0) - (args.carriedUsed || 0)));
}
