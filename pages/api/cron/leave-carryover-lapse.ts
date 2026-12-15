/**
 * File: pages/api/cron/leave-carryover-lapse.ts
 * Daily Vercel Cron entry point for the carry-over lapse sweep (lib/leave-carryover-run).
 * Authenticated by CRON_SECRET (Bearer), not a session — the same shape as confirm-paid.
 *
 * The sweep is a RECORD-KEEPER, not the source of truth: the screen derives the lapse the instant
 * the deadline passes, so a day's delay here never shows a person leave they no longer have. It is
 * idempotent — a stamped row is never revisited.
 */
import type { NextApiRequest, NextApiResponse } from 'next';
import { runLapseSweep } from '@/lib/leave-carryover-run';

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.authorization !== `Bearer ${secret}`) {
    return res.status(401).json({ message: 'Unauthorized.' });
  }
  try {
    return res.status(200).json(await runLapseSweep());
  } catch (e) {
    console.error('[cron leave-carryover-lapse] sweep failed:', e);
    return res.status(500).json({ message: 'Sweep failed.' });
  }
}
