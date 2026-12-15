/**
 * File: pages/api/leave-settings.ts
 * PATCH { maxDays, expiryMonths } → the tenant's carry-over policy. ADMIN ONLY via requireAdminApi.
 *
 * Two Group columns, one screen: edited on the Roster beside the allowance, because that is where
 * the other admin-only leave setting (the type colours) already lives. Splitting leave policy
 * between the Roster and Settings is how one of them ends up being the one nobody finds.
 *
 * maxDays 0 switches carry-over OFF, which is the default for every tenant. expiryMonths has no
 * effect until maxDays is non-zero, so it is inert rather than dangerous when left at its default.
 */
import type { NextApiRequest, NextApiResponse } from 'next';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { requireAdminApi } from '@/lib/admin-guard';
import { writeAudit } from '@/lib/audit';
import { carryoverDeadline, carryoverWindowOpens } from '@/lib/leave-carryover';

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  const vis = await requireAdminApi(req, res);
  if (!vis) return;
  const groupId = vis.groupId as string;

  if (req.method !== 'PATCH') {
    res.setHeader('Allow', 'PATCH');
    return res.status(405).json({ message: 'Method Not Allowed' });
  }

  const { maxDays, expiryMonths, opensMonthsBefore } = (req.body || {}) as
    { maxDays?: unknown; expiryMonths?: unknown; opensMonthsBefore?: unknown };
  const max = Number(maxDays);
  const months = Number(expiryMonths);
  // ABSENT MEANS UNCHANGED, not zero: a caller that does not know about the window must not close
  // one the admin opened. Resolved against the stored value below.
  const opensGiven = opensMonthsBefore != null;
  const opens = Number(opensMonthsBefore);
  // 366 matches the allowance ceiling; 24 months is two leave years, past which a "carried" day is
  // really a different kind of grant and should not be hidden behind this setting.
  if (!Number.isFinite(max) || max < 0 || max > 366) {
    return res.status(400).json({ message: 'Enter the maximum in days (0 switches carry-over off).' });
  }
  if (!Number.isInteger(months) || months < 0 || months > 24) {
    return res.status(400).json({ message: 'Enter the deadline as a number of months, 0 to 24.' });
  }
  // 12 is the whole leave year — the window cannot open before the year it is carrying out of.
  if (opensGiven && (!Number.isInteger(opens) || opens < 0 || opens > 12)) {
    return res.status(400).json({ message: 'Carry-over can open at most 12 months before the leave year ends.' });
  }

  try {
    const before = (await prisma.group.findUnique({
      where: { id: groupId },
      select: { leave_carryover_max_days: true, leave_carryover_expiry_months: true, leave_carryover_opens_months_before: true },
    })) as any;
    const prev = {
      maxDays: before?.leave_carryover_max_days == null ? null : Number(before.leave_carryover_max_days),
      expiryMonths: before?.leave_carryover_expiry_months ?? null,
      opensMonthsBefore: before?.leave_carryover_opens_months_before ?? 0,
    };
    const nextOpens = opensGiven ? opens : prev.opensMonthsBefore;
    const unchanged = prev.maxDays === max && prev.expiryMonths === months && prev.opensMonthsBefore === nextOpens;
    if (unchanged) {
      return res.status(200).json({
        message: 'Carry-over settings saved.',
        maxDays: max, expiryMonths: months, opensMonthsBefore: nextOpens,
        exampleDeadline: carryoverDeadline(new Date().getUTCFullYear() - 1, months),
        exampleOpensOn: carryoverWindowOpens(new Date().getUTCFullYear(), nextOpens),
      });
    }
    await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.group.update({
        where: { id: groupId },
        data: { leave_carryover_max_days: max, leave_carryover_expiry_months: months, leave_carryover_opens_months_before: nextOpens },
      });
      await writeAudit(tx, {
        groupId, userId: vis.userId as string, entity: 'group', entityId: groupId,
        action: 'settings.leave',
        diff: { from: prev, to: { maxDays: max, expiryMonths: months, opensMonthsBefore: nextOpens } },
      });
    });
    return res.status(200).json({
      message: 'Carry-over settings saved.',
      maxDays: max, expiryMonths: months, opensMonthsBefore: nextOpens,
      // Shown back so the admin sees the DATE their month count resolves to, not just the integer.
      // The deadline example reads from LAST year (the one being carried out of); the window example
      // reads from THIS one, because that is the year whose window an admin is about to wait on.
      exampleDeadline: carryoverDeadline(new Date().getUTCFullYear() - 1, months),
      exampleOpensOn: carryoverWindowOpens(new Date().getUTCFullYear(), nextOpens),
    });
  } catch (e) {
    console.error('Leave settings error:', e);
    return res.status(500).json({ message: 'Could not save the carry-over settings.' });
  }
}
