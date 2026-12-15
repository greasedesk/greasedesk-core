/**
 * File: lib/roster.ts
 * THE Roster read — role-scoped leave/allowance data, server-enforced through the same
 * Visibility the rest of the app uses (never client-gated). Extracted from the API so the
 * verification matrix can drive the scoping with synthetic Visibility objects.
 *
 * TWO POPULATIONS — deliberate: the Roster lists ALL active employees (everyone gets holidays);
 * only is_chargeable people feed the utilisation denominator (lib/capacity). Do not narrow this
 * list to chargeable staff.
 *
 * Leave is PERSON-GLOBAL: rows live on the person; LeaveRecord.site_id is attribution metadata
 * only. Capacity apportionment across sites happens in getAvailableHours via CostAllocation %,
 * never here — and allowance/taken/balance are per-person figures, never apportioned or summed
 * across sites.
 *
 * Balance maths (v1, binding): leave-year = CALENDAR year, no carry-over (banked).
 * taken = Σ this year's rows: full-day row = 1 day; hours-override = hours ÷ contracted (pro-rated).
 * closure-type rows count like any other leave — the closure consumes the grant BY DESIGN.
 */
import { prisma } from '@/lib/db';
import type { Visibility } from '@/lib/site-visibility';
import { rosteredWeekdays, isRosteredOn, dayKey, valuesAtWindowEnd, isNullableNumber } from '@/lib/capacity';
import { deductingDays, splitTaken, lapsedDaysAsAt } from '@/lib/leave-carryover';

export type RosterLeaveRow = {
  id: string; date: string; hours: number | null; type: string; status: string; siteId: string;
  batchId: string | null; // rows of one range booking share this; null = legacy/ad-hoc row
};

// ---- Range expansion planner (PURE — the API expands with it; the matrix drives it) ----
// For each calendar day start→end inclusive: book a FULL-day row iff it's a working day for the
// person (THE capacity rostered-day helpers — one truth, never re-derived) AND not a bank
// holiday AND not already booked. Skips are REPORTED per-day with a reason, never silent:
// the range's deducted count must always be explainable.
export type SkipReason = 'notWorkingDay' | 'bankHoliday' | 'alreadyBooked';
export type LeavePlan = { book: string[]; skipped: Array<{ date: string; reason: SkipReason }> };
export function planLeaveRange(
  start: Date, end: Date,
  personWorkingDays: number[], siteOpenDays: number[] | null | undefined,
  phDays: Set<string>, alreadyBookedDays: Set<string>,
): LeavePlan {
  const rostered = rosteredWeekdays(personWorkingDays, siteOpenDays);
  const book: string[] = [];
  const skipped: Array<{ date: string; reason: SkipReason }> = [];
  for (let t = start.getTime(); t <= end.getTime(); t += 86_400_000) {
    const d = new Date(t);
    const key = dayKey(d);
    if (!isRosteredOn(rostered, d)) skipped.push({ date: key, reason: 'notWorkingDay' });
    else if (phDays.has(key)) skipped.push({ date: key, reason: 'bankHoliday' });
    else if (alreadyBookedDays.has(key)) skipped.push({ date: key, reason: 'alreadyBooked' });
    else book.push(key);
  }
  return { book, skipped };
}
/** What a person carried INTO the year being viewed, and what became of it. */
export type RosterCarryover = {
  fromYear: number;
  days: number;
  used: number;
  remaining: number;
  expiresOn: string;
  /** NULL while the deadline is ahead — not 0. Nothing has lapsed and nothing is yet safe. */
  lapsedDays: number | null;
  /** What the sweep has on record. Must equal lapsedDays once the deadline has passed. */
  stampedDays: number | null;
  overrideDays: number | null;
  overrideReason: string | null;
};
export type RosterPerson = {
  id: string;
  name: string;
  role: string | null;
  isChargeable: boolean;
  contractedHoursPerDay: number | null;
  allowanceDays: number | null;
  takenDays: number;          // everything allowance-deducting they took this year
  entitlementTakenDays: number; // …less whatever came out of a carried balance
  balanceDays: number | null; // allowance − entitlementTakenDays; null when allowance is null
  carryover: RosterCarryover | null;
  homeSiteId: string | null;
  alsoAtSiteIds: string[];
  isSelf: boolean;
  editable: boolean; // server-decided; the API re-checks on every write regardless
  leave: RosterLeaveRow[];
};
export type Roster = {
  people: RosterPerson[];
  sites: Array<{ id: string; name: string }>;
  canWrite: boolean;    // any-write capability (admin or manager) — per-person editable still applies
  canEditAllowance: boolean; // ADMIN only
  year: number;
  /** The tenant's carry-over policy. maxDays 0 = off. */
  carryoverMaxDays: number;
  carryoverExpiryMonths: number;
};

const dayISO = (d: Date) => d.toISOString().slice(0, 10);

/** Home site = highest CostAllocation %; ties broken by percent DESC then site created_at ASC
 *  (deterministic + stable across reloads — approved tie-break). */
function homeSite(allocs: Array<{ site_id: string; percent: number; created: number }>): { home: string | null; also: string[] } {
  if (!allocs.length) return { home: null, also: [] };
  const sorted = [...allocs].sort((a, b) => (b.percent - a.percent) || (a.created - b.created));
  return { home: sorted[0].site_id, also: sorted.slice(1).map((a) => a.site_id) };
}

export async function buildRoster(groupId: string, vis: Visibility, year: number): Promise<Roster> {
  const yearFrom = new Date(Date.UTC(year, 0, 1));
  const yearTo = new Date(Date.UTC(year + 1, 0, 1));

  const sites = (await prisma.site.findMany({
    where: { group_id: groupId }, orderBy: { created_at: 'asc' },
    select: { id: true, site_name: true, created_at: true },
  })) as any[];
  const siteCreated = new Map<string, number>(sites.map((s: any) => [s.id, s.created_at.getTime()]));

  // The policy, and the grants carried INTO the year being viewed — from_year is the year before it.
  const [grp, carried] = await Promise.all([
    prisma.group.findUnique({
      where: { id: groupId },
      select: { leave_carryover_max_days: true, leave_carryover_expiry_months: true },
    }) as any,
    prisma.leaveCarryOver.findMany({
      where: { group_id: groupId, from_year: year - 1 },
      select: {
        cost_person_id: true, from_year: true, days: true, expires_on: true,
        lapsed_days: true, override_days: true, override_reason: true,
      },
    }) as any,
  ]);
  const carryByPerson = new Map<string, any>((carried as any[]).map((c) => [c.cost_person_id, c]));
  const todayKey = new Date().toISOString().slice(0, 10);

  const all = (await prisma.costPerson.findMany({
    where: { group_id: groupId, is_active: true },
    orderBy: { name: 'asc' },
    select: {
      id: true, name: true, role: true, user_id: true, is_chargeable: true,
      contracted_hours_per_day: true, annual_leave_allowance_days: true,
      allocations: { select: { site_id: true, percent: true } },
      leave: { where: { date: { gte: yearFrom, lt: yearTo } }, orderBy: { date: 'asc' }, select: { id: true, date: true, hours: true, type: true, status: true, site_id: true, leave_batch_id: true } },
    },
  })) as any[];

  // Role scoping (server truth): ADMIN = everyone; SITE_MANAGER = people allocated to their
  // manageable sites PLUS their own record; STANDARD = own record only (read-only).
  const isSelf = (p: any) => !!p.user_id && p.user_id === vis.userId;
  const inManagedSite = (p: any) => p.allocations.some((a: any) => vis.siteIds.includes(a.site_id));
  let visible: any[];
  if (vis.isAdmin) visible = all;
  else if (vis.role === 'SITE_MANAGER') visible = all.filter((p) => inManagedSite(p) || isSelf(p));
  else visible = all.filter(isSelf);

  // ALLOWANCE AS OF THE LEAVE YEAR END, not today's column. Raising someone's entitlement in
  // December must not retrospectively restate last January's balance. Same resolver, same boundary
  // as capacity's factor/hours/pattern reads (lib/capacity::valuesAtWindowEnd).
  const allowanceAt = (await valuesAtWindowEnd<number | null>(
    visible.map((p: any) => p.id), yearTo, 'allowance', 'annual_leave_allowance_days', isNullableNumber,
  )).values;

  const people: RosterPerson[] = visible.map((p) => {
    const contracted = p.contracted_hours_per_day == null ? null : Number(p.contracted_hours_per_day);
    const resolvedAllowance = allowanceAt.has(p.id) ? allowanceAt.get(p.id)! : p.annual_leave_allowance_days;
    const allowance = resolvedAllowance == null ? null : Number(resolvedAllowance);
    // taken: full day = 1; hours-override pro-rated against contracted (writes reject an
    // override when contracted is unset, so the fallback below only guards legacy rows).
    // ONLY allowance-deducting types move the balance (lib/leave-types DEDUCTS_ALLOWANCE —
    // annual + closure). sick/compassionate/parental/training/other still show in the list AND
    // still drop capacity (getAvailableHours is type-blind by design) but are allowance-neutral.
    const deducting = deductingDays(
      p.leave.map((l: any) => ({ date: dayISO(l.date), hours: l.hours == null ? null : Number(l.hours), type: l.type })),
      contracted,
    );
    const taken = Math.round(deducting.reduce((a, d) => a + d.days, 0) * 100) / 100;

    // ORDER OF USE: carried days go first, but only to leave dated on or before the deadline.
    const c = carryByPerson.get(p.id);
    const carriedDays = c ? Number(c.days) : 0;
    const expiresOn = c ? dayISO(c.expires_on) : null;
    const split = splitTaken({ carriedDays, expiresOn, deducting });
    const carryover: RosterCarryover | null = c ? {
      fromYear: c.from_year,
      days: carriedDays,
      used: split.carriedUsed,
      remaining: split.carriedRemaining,
      expiresOn: expiresOn as string,
      lapsedDays: lapsedDaysAsAt({ carriedDays, carriedUsed: split.carriedUsed, expiresOn: expiresOn as string, asOf: todayKey }),
      stampedDays: c.lapsed_days == null ? null : Number(c.lapsed_days),
      overrideDays: c.override_days == null ? null : Number(c.override_days),
      overrideReason: c.override_reason ?? null,
    } : null;
    const { home, also } = homeSite(p.allocations.map((a: any) => ({ site_id: a.site_id, percent: Number(a.percent), created: siteCreated.get(a.site_id) ?? 0 })));
    const self = isSelf(p);
    return {
      id: p.id, name: p.name, role: p.role ?? null,
      isChargeable: p.is_chargeable,
      contractedHoursPerDay: contracted,
      allowanceDays: allowance,
      takenDays: taken,
      entitlementTakenDays: split.entitlementUsed,
      balanceDays: allowance == null ? null : Math.round((allowance - split.entitlementUsed) * 100) / 100,
      carryover,
      homeSiteId: home, alsoAtSiteIds: also,
      isSelf: self,
      editable: vis.isAdmin || (vis.role === 'SITE_MANAGER' && inManagedSite(p)),
      leave: p.leave.map((l: any) => ({ id: l.id, date: dayISO(l.date), hours: l.hours == null ? null : Number(l.hours), type: l.type, status: l.status, siteId: l.site_id, batchId: l.leave_batch_id ?? null })),
    };
  });

  return {
    people,
    sites: sites.map((s: any) => ({ id: s.id, name: s.site_name })),
    canWrite: vis.isAdmin || vis.role === 'SITE_MANAGER',
    canEditAllowance: vis.isAdmin,
    year,
    carryoverMaxDays: grp?.leave_carryover_max_days == null ? 0 : Number(grp.leave_carryover_max_days),
    carryoverExpiryMonths: grp?.leave_carryover_expiry_months == null ? 3 : Number(grp.leave_carryover_expiry_months),
  };
}

/** Server-side write permission for a person's leave — the API calls this on EVERY mutation. */
export async function canEditPersonLeave(groupId: string, vis: Visibility, costPersonId: string): Promise<{ ok: boolean; person?: any }> {
  const person = (await prisma.costPerson.findFirst({
    where: { id: costPersonId, group_id: groupId, is_active: true },
    select: { id: true, user_id: true, contracted_hours_per_day: true, allocations: { select: { site_id: true, percent: true } } },
  })) as any;
  if (!person) return { ok: false };
  if (vis.isAdmin) return { ok: true, person };
  if (vis.role === 'SITE_MANAGER' && person.allocations.some((a: any) => vis.siteIds.includes(a.site_id))) return { ok: true, person };
  return { ok: false };
}
