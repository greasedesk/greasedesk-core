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
import { carryoverDeadline } from '@/lib/leave-carryover';

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  const vis = await requireAdminApi(req, res);
  if (!vis) return;
  const groupId = vis.groupId as string;

  if (req.method !== 'PATCH') {
    res.setHeader('Allow', 'PATCH');
    return res.status(405).json({ message: 'Method Not Allowed' });
  }

  const { maxDays, expiryMonths } = (req.body || {}) as { maxDays?: unknown; expiryMonths?: unknown };
  const max = Number(maxDays);
  const months = Number(expiryMonths);
  // 366 matches the allowance ceiling; 24 months is two leave years, past which a "carried" day is
  // really a different kind of grant and should not be hidden behind this setting.
  if (!Number.isFinite(max) || max < 0 || max > 366) {
    return res.status(400).json({ message: 'Enter the maximum in days (0 switches carry-over off).' });
  }
  if (!Number.isInteger(months) || months < 0 || months > 24) {
    return res.status(400).json({ message: 'Enter the deadline as a number of months, 0 to 24.' });
  }

  try {
    const before = (await prisma.group.findUnique({
      where: { id: groupId },
      select: { leave_carryover_max_days: true, leave_carryover_expiry_months: true },
    })) as any;
    const prev = {
      maxDays: before?.leave_carryover_max_days == null ? null : Number(before.leave_carryover_max_days),
      expiryMonths: before?.leave_carryover_expiry_months ?? null,
    };
    if (prev.maxDays === max && prev.expiryMonths === months) {
      return res.status(200).json({ message: 'Carry-over settings saved.', maxDays: max, expiryMonths: months });
    }
    await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.group.update({
        where: { id: groupId },
        data: { leave_carryover_max_days: max, leave_carryover_expiry_months: months },
      });
      await writeAudit(tx, {
        groupId, userId: vis.userId as string, entity: 'group', entityId: groupId,
        action: 'settings.leave',
        diff: { from: prev, to: { maxDays: max, expiryMonths: months } },
      });
    });
    return res.status(200).json({
      message: 'Carry-over settings saved.',
      maxDays: max, expiryMonths: months,
      // Shown back so the admin sees the DATE their month count resolves to, not just the integer.
      exampleDeadline: carryoverDeadline(new Date().getUTCFullYear() - 1, months),
    });
  } catch (e) {
    console.error('Leave settings error:', e);
    return res.status(500).json({ message: 'Could not save the carry-over settings.' });
  }
}
