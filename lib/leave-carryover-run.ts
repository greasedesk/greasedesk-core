/**
 * File: lib/leave-carryover-run.ts
 * THE DATABASE SIDE OF CARRY-OVER: preview, apply, correct, and the lapse sweep.
 *
 * Split from lib/leave-carryover (the pure rule) for one reason: the Roster page renders the
 * carried line, so the rule is bundled into the browser, and anything reaching `prisma` from the
 * same module would drag the whole client in behind it.
 *
 * ── PREVIEW AND APPLY ARE THE SAME READ ─────────────────────────────────────────────────────────
 * `applyCarryover` calls `previewCarryover` and writes what it returns. A separate "and now
 * compute it again for real" path is how a preview that shows five days commits six.
 *
 * ── WHAT IS FROZEN, AND WHAT IS READ LIVE ───────────────────────────────────────────────────────
 * Frozen at carry time: the days, the balance they came from, the cap in force, and the deadline.
 * Read live: nothing about an existing row. If last year's leave is edited afterwards the frozen
 * source_balance and the current balance DISAGREE, and the preview reports that as a mismatch for
 * an admin to resolve. It is never auto-adjusted — which figure is right is a judgement about what
 * actually happened, and silently restating a grant somebody has already planned around is worse
 * than showing two numbers and asking.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { writeAudit } from '@/lib/audit';
import { valuesAtWindowEnd, isNullableNumber } from '@/lib/capacity';
import {
  carryoverDeadline, carryoverWindowOpens, carryoverWindowOpen,
  eligibleCarryover, splitTaken, lapsedDaysAsAt, deductingDays,
  type CappedBy, type CarryoverRefusal,
} from '@/lib/leave-carryover';

const dayISO = (d: Date) => d.toISOString().slice(0, 10);
const todayISO = () => new Date().toISOString().slice(0, 10);
const num = (v: unknown): number | null => (v == null ? null : Number(v));
const round2 = (n: number) => Math.round(n * 100) / 100;

export type CarriedRow = { days: number; expiresOn: string; overrideDays: number | null; overrideReason: string | null; lapsedDays: number | null };
export type PreviewPerson = {
  costPersonId: string;
  name: string;
  allowanceDays: number | null;
  takenDays: number;
  balanceDays: number | null;
  /** What WOULD be carried (or what already was, for a person who has a row). */
  days: number;
  cappedBy: CappedBy;
  refusal: CarryoverRefusal | null;
  alreadyCarried: CarriedRow | null;
  /** Set when last year's leave changed after the carry-over. Never auto-corrected. */
  mismatch: { frozen: number; current: number } | null;
};
export type CarryoverPreview = {
  fromYear: number;
  maxDays: number;
  expiryMonths: number;
  opensMonthsBefore: number;
  expiresOn: string;
  /** The first day a carry-over out of `fromYear` may be applied. */
  opensOn: string;
  /** True once the window has opened and apply is permitted. Preview itself is always available. */
  applicable: boolean;
  people: PreviewPerson[];
};

/** The tenant's carry-over policy. */
export async function carryoverSettings(groupId: string): Promise<{ maxDays: number; expiryMonths: number; opensMonthsBefore: number }> {
  const g = (await prisma.group.findUnique({
    where: { id: groupId },
    select: { leave_carryover_max_days: true, leave_carryover_expiry_months: true, leave_carryover_opens_months_before: true },
  })) as any;
  return {
    maxDays: g?.leave_carryover_max_days == null ? 0 : Number(g.leave_carryover_max_days),
    expiryMonths: g?.leave_carryover_expiry_months == null ? 3 : Number(g.leave_carryover_expiry_months),
    // 0 is both the default and the pre-window behaviour, so an absent value reads correctly.
    opensMonthsBefore: g?.leave_carryover_opens_months_before == null ? 0 : Number(g.leave_carryover_opens_months_before),
  };
}

/**
 * Everyone employed at any point in `fromYear`, with their unused entitlement for it.
 *
 * NOT filtered by `is_active`: that is a current-state flag, and answering a historic question with
 * it deletes a leaver from a year they demonstrably worked (the same mistake lib/capacity records
 * for its own window). Somebody who left too early to reach the new year is REFUSED by the rule,
 * by name, rather than silently dropped from the list.
 */
async function entitlementBalances(groupId: string, fromYear: number, costPersonId?: string) {
  const yearFrom = new Date(Date.UTC(fromYear, 0, 1));
  const yearTo = new Date(Date.UTC(fromYear + 1, 0, 1));
  const people = (await prisma.costPerson.findMany({
    where: {
      group_id: groupId,
      ...(costPersonId ? { id: costPersonId } : {}),
      AND: [
        { OR: [{ start_date: null }, { start_date: { lt: yearTo } }] },
        { OR: [{ work_end_date: null }, { work_end_date: { gte: yearFrom } }] },
      ],
    },
    orderBy: { name: 'asc' },
    select: {
      id: true, name: true, contracted_hours_per_day: true, annual_leave_allowance_days: true,
      work_end_date: true,
      leave: { where: { date: { gte: yearFrom, lt: yearTo } }, select: { date: true, hours: true, type: true } },
    },
  })) as any[];

  // ALLOWANCE AS AT THE LEAVE YEAR END, the same resolver and the same boundary buildRoster uses.
  // Raising somebody's entitlement in March must not restate what they had to carry in December.
  const allowanceAt = (await valuesAtWindowEnd<number | null>(
    people.map((p) => p.id), yearTo, 'allowance', 'annual_leave_allowance_days', isNullableNumber,
  )).values;

  return people.map((p) => {
    const contracted = num(p.contracted_hours_per_day);
    const resolved = allowanceAt.has(p.id) ? allowanceAt.get(p.id)! : p.annual_leave_allowance_days;
    const allowance = resolved == null ? null : Number(resolved);
    const taken = round2(deductingDays(
      p.leave.map((l: any) => ({ date: dayISO(l.date), hours: num(l.hours), type: l.type })), contracted,
    ).reduce((a, d) => a + d.days, 0));
    return {
      id: p.id as string,
      name: p.name as string,
      allowance,
      taken,
      balance: allowance == null ? null : round2(allowance - taken),
      workEndDate: p.work_end_date ? dayISO(p.work_end_date) : null,
    };
  });
}

export async function previewCarryover(args: {
  groupId: string; fromYear: number; costPersonId?: string;
  /** A requested override, for the single-person case only — the figure apply is about to write. */
  overrideDays?: number | null;
}): Promise<CarryoverPreview> {
  const { groupId, fromYear } = args;
  const { maxDays, expiryMonths, opensMonthsBefore } = await carryoverSettings(groupId);
  const expiresOn = carryoverDeadline(fromYear, expiryMonths);
  const opensOn = carryoverWindowOpens(fromYear, opensMonthsBefore);
  const balances = await entitlementBalances(groupId, fromYear, args.costPersonId);
  const existing = (await prisma.leaveCarryOver.findMany({
    where: { group_id: groupId, from_year: fromYear },
    select: { cost_person_id: true, days: true, source_balance: true, expires_on: true, override_days: true, override_reason: true, lapsed_days: true },
  })) as any[];
  const byPerson = new Map<string, any>(existing.map((r) => [r.cost_person_id, r]));

  const people: PreviewPerson[] = balances.map((b) => {
    const row = byPerson.get(b.id);
    const already: CarriedRow | null = row
      ? { days: Number(row.days), expiresOn: dayISO(row.expires_on), overrideDays: num(row.override_days), overrideReason: row.override_reason ?? null, lapsedDays: num(row.lapsed_days) }
      : null;
    // THE MISMATCH. Compared against the FROZEN figure, not recomputed into it.
    const frozen = row ? Number(row.source_balance) : null;
    const mismatch = frozen != null && b.balance != null && Math.abs(frozen - b.balance) > 0.005
      ? { frozen, current: b.balance }
      : null;
    const e = eligibleCarryover({
      fromYear, balanceDays: b.balance, maxDays,
      // An existing row's own override, or the one being requested now. Without the second, an
      // override for a tenant with carry-over off would be judged ineligible by the very preview
      // the apply reads, and the person would be filtered out before anything could be written.
      overrideDays: row ? num(row.override_days) : (args.costPersonId && args.overrideDays != null ? args.overrideDays : null),
      workEndDate: b.workEndDate,
    });
    return {
      costPersonId: b.id, name: b.name,
      allowanceDays: b.allowance, takenDays: b.taken, balanceDays: b.balance,
      days: already ? already.days : e.days,
      cappedBy: e.cappedBy,
      refusal: already ? null : e.refusal,
      alreadyCarried: already,
      mismatch,
    };
  });

  // opensOn travels with the preview because every refusal and banner downstream has to NAME it.
  // "Not yet" without a date leaves the admin nothing to act on and nothing to plan around.
  return { fromYear, maxDays, expiryMonths, opensMonthsBefore, expiresOn, opensOn, applicable: carryoverWindowOpen(fromYear, opensMonthsBefore, todayISO()), people };
}

export type ApplyResult = {
  refused?: 'windowNotOpen' | 'overrideReasonRequired' | 'notFound' | 'carryoverDisabled';
  /** Set on a windowNotOpen refusal: the date the admin is waiting for. */
  opensOn?: string;
  carried: number;
  already: number;
  refused_count: number;
  refusals: Array<{ costPersonId: string; name: string; refusal: CarryoverRefusal }>;
  expiresOn?: string;
};

/**
 * Carry `fromYear` into the next leave year — one person with `costPersonId`, or everybody without.
 *
 * Writes exactly what the preview showed. The unique (cost_person_id, from_year) is what makes a
 * second run safe: it cannot double a grant whichever path asks, and a person who already has a
 * row is counted as `already` rather than carried again.
 */
export async function applyCarryover(args: {
  groupId: string; fromYear: number; userId?: string | null;
  costPersonId?: string; overrideDays?: number | null; overrideReason?: string | null;
}): Promise<ApplyResult> {
  const empty = { carried: 0, already: 0, refused_count: 0, refusals: [] as ApplyResult['refusals'] };

  // An override without a reason is refused before anything is read: the reason IS the record of
  // why the policy was departed from, and a blank one is the same as none.
  if (args.overrideDays != null && !String(args.overrideReason ?? '').trim()) {
    return { ...empty, refused: 'overrideReasonRequired' };
  }
  // THE WINDOW, not the year's end: a tenant may open it early so staff can be given their carried
  // days before the year is out. Applying early is what makes the mismatch flag load-bearing.
  const { opensMonthsBefore } = await carryoverSettings(args.groupId);
  if (!carryoverWindowOpen(args.fromYear, opensMonthsBefore, todayISO())) {
    return { ...empty, refused: 'windowNotOpen', opensOn: carryoverWindowOpens(args.fromYear, opensMonthsBefore) };
  }

  if (args.costPersonId) {
    const owned = await prisma.costPerson.findFirst({
      where: { id: args.costPersonId, group_id: args.groupId }, select: { id: true },
    });
    if (!owned) return { ...empty, refused: 'notFound' };
  }

  // An override is a named exception for ONE person; a bulk run can never be one.
  const overriding = !!args.costPersonId && args.overrideDays != null;
  const pv = await previewCarryover({
    groupId: args.groupId, fromYear: args.fromYear, costPersonId: args.costPersonId,
    overrideDays: overriding ? args.overrideDays : null,
  });
  // Carry-over switched off refuses the ORDINARY run and only that. The override above has already
  // proved it carries a non-blank reason, which is what makes the exception auditable.
  if (!(pv.maxDays > 0) && !overriding) return { ...empty, refused: 'carryoverDisabled', expiresOn: pv.expiresOn };

  const already = pv.people.filter((p) => p.alreadyCarried).length;
  const refusals = pv.people.filter((p) => p.refusal).map((p) => ({ costPersonId: p.costPersonId, name: p.name, refusal: p.refusal as CarryoverRefusal }));
  const toCarry = pv.people.filter((p) => !p.alreadyCarried && !p.refusal && p.days > 0);

  let carried = 0;
  for (const p of toCarry) {
    const over = overriding ? (args.overrideDays as number) : null;
    const days = over != null ? Math.min(over, p.balanceDays ?? 0) : p.days;
    try {
      await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        await tx.leaveCarryOver.create({
          data: {
            group_id: args.groupId, cost_person_id: p.costPersonId, from_year: args.fromYear,
            days, source_balance: p.balanceDays ?? 0, cap_applied: pv.maxDays,
            expires_on: new Date(`${pv.expiresOn}T00:00:00.000Z`),
            override_days: over, override_reason: over != null ? String(args.overrideReason).trim() : null,
            created_by: args.userId ?? null,
          },
        });
        await writeAudit(tx, {
          groupId: args.groupId, userId: args.userId ?? null, entity: 'cost_person', entityId: p.costPersonId,
          action: 'leave.carried_over',
          diff: { fromYear: args.fromYear, days, sourceBalance: p.balanceDays, capApplied: pv.maxDays, expiresOn: pv.expiresOn },
        });
        if (over != null) {
          await writeAudit(tx, {
            groupId: args.groupId, userId: args.userId ?? null, entity: 'cost_person', entityId: p.costPersonId,
            action: 'leave.carryover_overridden',
            diff: { fromYear: args.fromYear, days, cap: pv.maxDays, reason: String(args.overrideReason).trim() },
          });
        }
      });
      carried += 1;
    } catch (e: any) {
      // A raced second run hits the unique constraint — which is the guarantee working, not a fault.
      if (e?.code === 'P2002') continue;
      throw e;
    }
  }
  return { carried, already, refused_count: refusals.length, refusals, expiresOn: pv.expiresOn };
}

export type CorrectResult = { refused?: 'reasonRequired' | 'notFound' | 'moreThanUnused'; days?: number; from?: number };

/**
 * Change a carried figure after the fact — the admin's way out of a wrong number, and the way to
 * grant more than the cap for leave that sickness or family leave made impossible to take.
 *
 * The row is UPDATED, never replaced and never deleted: it is the employee's history, and the
 * audit row carries what it was, what it became and why.
 */
export async function correctCarryover(args: {
  groupId: string; costPersonId: string; fromYear: number; days: number; reason: string; userId?: string | null;
}): Promise<CorrectResult> {
  const reason = String(args.reason ?? '').trim();
  if (!reason) return { refused: 'reasonRequired' };

  const row = (await prisma.leaveCarryOver.findFirst({
    where: { group_id: args.groupId, cost_person_id: args.costPersonId, from_year: args.fromYear },
    select: { id: true, days: true, source_balance: true, cap_applied: true },
  })) as any;
  if (!row) return { refused: 'notFound' };

  const days = round2(Math.max(0, args.days));
  // A correction can move the figure within what the person actually had unused; it cannot invent
  // days. Raising the SOURCE balance is a leave-record question, not a carry-over one.
  if (days > Number(row.source_balance) + 0.005) return { refused: 'moreThanUnused' };

  const from = Number(row.days);
  const cap = Number(row.cap_applied);
  const isOverride = days > cap + 0.005;

  await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    await tx.leaveCarryOver.update({
      where: { id: row.id },
      data: {
        days,
        // The override columns record an exception to the cap. Below the cap there is no exception
        // to record, and leaving a stale reason behind would misdescribe the row.
        override_days: isOverride ? days : null,
        override_reason: isOverride ? reason : null,
      },
    });
    await writeAudit(tx, {
      groupId: args.groupId, userId: args.userId ?? null, entity: 'cost_person', entityId: args.costPersonId,
      action: 'leave.carryover_corrected',
      diff: { fromYear: args.fromYear, from, to: days, reason, cap, override: isOverride },
    });
    if (isOverride) {
      await writeAudit(tx, {
        groupId: args.groupId, userId: args.userId ?? null, entity: 'cost_person', entityId: args.costPersonId,
        action: 'leave.carryover_overridden',
        diff: { fromYear: args.fromYear, days, cap, reason },
      });
    }
  });
  return { days, from };
}

/**
 * The consuming window for a carry: 1 January of the year it lands in, through the deadline.
 * Leave outside it cannot reach the carried pot — which is the whole point of the deadline.
 */
async function consumption(groupId: string, costPersonId: string, fromYear: number, expiresOn: string, carriedDays: number) {
  const person = (await prisma.costPerson.findFirst({
    where: { id: costPersonId, group_id: groupId },
    select: {
      contracted_hours_per_day: true,
      leave: {
        where: { date: { gte: new Date(Date.UTC(fromYear + 1, 0, 1)), lte: new Date(`${expiresOn}T00:00:00.000Z`) } },
        select: { date: true, hours: true, type: true },
      },
    },
  })) as any;
  if (!person) return null;
  const rows = deductingDays(
    person.leave.map((l: any) => ({ date: dayISO(l.date), hours: num(l.hours), type: l.type })),
    num(person.contracted_hours_per_day),
  );
  return splitTaken({ carriedDays, expiresOn, deducting: rows });
}

/** What the screen shows the instant the deadline passes — before any sweep has run. */
export async function derivedLapse(args: { groupId: string; costPersonId: string; fromYear: number }) {
  const row = (await prisma.leaveCarryOver.findFirst({
    where: { group_id: args.groupId, cost_person_id: args.costPersonId, from_year: args.fromYear },
    select: { days: true, expires_on: true, lapsed_days: true },
  })) as any;
  if (!row) return null;
  const expiresOn = dayISO(row.expires_on);
  const carriedDays = Number(row.days);
  const split = await consumption(args.groupId, args.costPersonId, args.fromYear, expiresOn, carriedDays);
  const carriedUsed = split?.carriedUsed ?? 0;
  return {
    carriedDays, carriedUsed, expiresOn,
    carriedRemaining: split?.carriedRemaining ?? carriedDays,
    lapsedDays: lapsedDaysAsAt({ carriedDays, carriedUsed, expiresOn, asOf: todayISO() }),
    stampedDays: num(row.lapsed_days),
  };
}

/**
 * Stamp the lapse onto every row whose deadline has passed and which has not been stamped yet.
 *
 * The number comes from the SAME derivation the screen uses, so the stamped record and the
 * displayed figure cannot disagree — the gate asserts exactly that. Idempotent: a stamped row is
 * never revisited, so a second sweep stamps nothing.
 */
export async function runLapseSweep(_args: Record<string, unknown> = {}): Promise<{ stamped: number }> {
  const due = (await prisma.leaveCarryOver.findMany({
    where: { lapsed_at: null, expires_on: { lt: new Date(`${todayISO()}T00:00:00.000Z`) } },
    select: { id: true, group_id: true, cost_person_id: true, from_year: true, days: true, expires_on: true },
  })) as any[];

  let stamped = 0;
  for (const row of due) {
    const expiresOn = dayISO(row.expires_on);
    const carriedDays = Number(row.days);
    const split = await consumption(row.group_id, row.cost_person_id, row.from_year, expiresOn, carriedDays);
    const lapsed = lapsedDaysAsAt({ carriedDays, carriedUsed: split?.carriedUsed ?? 0, expiresOn, asOf: todayISO() });
    if (lapsed == null) continue; // the deadline moved under us — nothing to stamp
    await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.leaveCarryOver.update({ where: { id: row.id }, data: { lapsed_at: new Date(), lapsed_days: lapsed } });
      await writeAudit(tx, {
        groupId: row.group_id, userId: null, entity: 'cost_person', entityId: row.cost_person_id,
        action: 'leave.carryover_lapsed',
        diff: { fromYear: row.from_year, carried: carriedDays, used: split?.carriedUsed ?? 0, lapsedDays: lapsed, expiresOn },
      });
    });
    stamped += 1;
  }
  return { stamped };
}
