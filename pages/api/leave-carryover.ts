/**
 * File: pages/api/leave-carryover.ts
 * CARRY-OVER: ADMIN ONLY, through requireAdminApi on every method.
 *
 * GET   ?fromYear=Y                                   → the preview. Writes nothing, ever.
 * POST  { fromYear, costPersonId?, overrideDays?, overrideReason? }
 *                                                     → apply, one person or everybody.
 * PATCH { fromYear, costPersonId, days, reason }      → correct a carried figure.
 *
 * The guard is requireAdminApi rather than an inline `vis.isAdmin`: it is the chokepoint the rest
 * of the admin surface routes through, and it handles the 401/403 split in one place. (The older
 * allowance PATCH in /api/roster still hand-rolls the check — noted, deliberately out of scope.)
 *
 * TENANT SCOPE comes from the session's group, never from the body. A costPersonId is re-read
 * inside the group before anything is written, so a person id from another tenant is a 404 rather
 * than a row written in the wrong place.
 */
import type { NextApiRequest, NextApiResponse } from 'next';
import { requireAdminApi } from '@/lib/admin-guard';
import { previewCarryover, applyCarryover, correctCarryover } from '@/lib/leave-carryover-run';

const YEAR = (v: unknown): number | null => {
  const n = Number(v);
  return Number.isInteger(n) && n >= 2000 && n <= 2100 ? n : null;
};

/** "1 December 2026" — read by an admin, so spelled out rather than ISO. */
const fmtDay = (iso?: string): string => {
  if (!iso) return 'the date the window opens';
  const d = new Date(`${iso}T00:00:00.000Z`);
  return Number.isNaN(d.getTime()) ? iso
    : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
};

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  const vis = await requireAdminApi(req, res); // 401/403 handled inside
  if (!vis) return;
  const groupId = vis.groupId as string;

  try {
    if (req.method === 'GET') {
      const fromYear = YEAR(req.query.fromYear) ?? new Date().getUTCFullYear() - 1;
      return res.status(200).json(await previewCarryover({ groupId, fromYear }));
    }

    if (req.method === 'POST') {
      const { fromYear, costPersonId, overrideDays, overrideReason } = (req.body || {}) as any;
      const y = YEAR(fromYear);
      if (y == null) return res.status(400).json({ message: 'Pick a leave year to carry over from.' });
      const over = overrideDays == null || overrideDays === '' ? null : Number(overrideDays);
      if (over != null && (!Number.isFinite(over) || over < 0 || over > 366)) {
        return res.status(400).json({ message: 'Enter the override in days.' });
      }
      const result = await applyCarryover({
        groupId, fromYear: y, userId: vis.userId as string,
        costPersonId: costPersonId ? String(costPersonId) : undefined,
        overrideDays: over, overrideReason: overrideReason == null ? null : String(overrideReason),
      });
      if (result.refused === 'notFound') return res.status(404).json({ message: 'Person not found.', ...result });
      if (result.refused === 'windowNotOpen') {
        // NAMES THE DATE. A refusal an admin cannot plan around is a dead end, and with the window
        // setting the date is no longer guessable from the year — it depends on tenant policy.
        return res.status(409).json({
          message: `Carry-over for ${y} can be applied from ${fmtDay(result.opensOn)}. You can preview it until then.`,
          ...result,
        });
      }
      if (result.refused === 'overrideReasonRequired') {
        return res.status(400).json({ message: 'Give a reason for carrying more than the maximum.', ...result });
      }
      if (result.refused === 'carryoverDisabled') {
        return res.status(409).json({ message: 'Carry-over is switched off — set a maximum first.', ...result });
      }
      return res.status(200).json({ message: `Carried ${result.carried} person(s) over.`, ...result });
    }

    if (req.method === 'PATCH') {
      const { fromYear, costPersonId, days, reason } = (req.body || {}) as any;
      const y = YEAR(fromYear);
      const d = Number(days);
      if (y == null || !costPersonId) return res.status(400).json({ message: 'Pick a person and a leave year.' });
      if (!Number.isFinite(d) || d < 0 || d > 366) return res.status(400).json({ message: 'Enter the days as a number.' });
      const result = await correctCarryover({
        groupId, costPersonId: String(costPersonId), fromYear: y, days: d,
        reason: String(reason ?? ''), userId: vis.userId as string,
      });
      if (result.refused === 'reasonRequired') return res.status(400).json({ message: 'Say why the figure is changing — it goes on the record.' });
      if (result.refused === 'notFound') return res.status(404).json({ message: 'No carry-over to correct for that person and year.' });
      if (result.refused === 'moreThanUnused') return res.status(400).json({ message: 'That is more than they had unused — change the leave records instead.' });
      return res.status(200).json({ message: 'Carry-over corrected.', ...result });
    }
  } catch (e) {
    console.error('Leave carry-over error:', e);
    return res.status(500).json({ message: 'Could not complete the carry-over.' });
  }

  res.setHeader('Allow', 'GET, POST, PATCH');
  return res.status(405).json({ message: 'Method Not Allowed' });
}
