/**
 * File: pages/admin/jobcards/index.tsx
 * Slice 1: job-card list for the current tenant.
 *
 * SSR read pattern mirrors pages/admin/settings.tsx: getServerSession → guard →
 * Prisma query scoped to the session's group_id. Never returns another tenant's cards.
 *
 * WIP MODE (?filter=wip): the destination of the dashboard "Work in progress, not invoiced" tile.
 * Server-filtered to exactly the cards that tile counts (lib/wip — the SHARED definition, so the
 * list total always reconciles with the tile), scoped to the same sites, sorted OLDEST FIRST with
 * per-card ex-VAT value + days-open. Gated to admin/SITE_MANAGER (the tile's audience): a user who
 * can't see the tile is bounced to the plain list, so they can't reach the money view by URL.
 *
 * DATE COLUMN + SORT (the useful date is when the car is actually in — not the bulk-entry created_at
 * that every backfilled row shares):
 *   • Plain list — one "Booked" column = JobCard.start_at. Sorted start_at DESC, nulls (unscheduled
 *     drafts) LAST, then created_at DESC as the tiebreak: scheduled work stays together and ordered,
 *     and an unbooked draft never leaps to the top on a date it doesn't own. Where start_at is null
 *     the cell falls back to created_at with a "(created)" marker so booked and created can never be
 *     confused at a glance. There is deliberately NO separate "Created" column — that would
 *     reintroduce the confusion the marker prevents.
 *   • WIP mode — UNCHANGED: sorted created_at OLDEST FIRST. There the point is genuine card AGE, so
 *     created_at is the right basis; the Booked column and its sort do not apply.
 */
import React, { useMemo, useState } from 'react';
import Head from 'next/head';
import Link from 'next/link';
import { GetServerSideProps } from 'next';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/pages/api/auth/[...nextauth]';
import { onboardingGateRedirect } from '@/lib/admin-guard';
import { prisma } from '@/lib/db';
import { getVisibility } from '@/lib/site-visibility';
import { formatMoney } from '@/lib/format-money';
import { resolveTenantProfile } from '@/lib/locale-profiles';
import { matchesCard } from '@/lib/jobcard-search';
import { wipCardsWhere, wipCardValuePennies, wipLineValuesPennies, daysOpen, WIP_AGE_DAYS } from '@/lib/wip';

type Stages = {
  details: boolean;
  intake: boolean;
  injob: boolean;
  complete: boolean;
};

type JobCardRow = {
  id: string;
  registration: string;
  customerName: string;
  status: string;
  createdAt: string;        // ISO
  startAt: string | null;   // ISO booking start; null = never scheduled (draft) → falls back to createdAt, marked
  stages: Stages;
  invoiceNumber: string | null;
  // ── SEARCHABLE, NOT DISPLAYED ─────────────────────────────────────────────────────────────────
  // The search runs in the browser over this array, so a field it matches has to travel with the
  // row. These three are read by lib/jobcard-search and rendered nowhere. They come off relations
  // the query ALREADY joins for the name and the registration — no extra query, no extra join.
  //
  // The phone is the CARD'S customer (the row the Customer column prints), not the current
  // ownership edge: a hit has to explain itself on the screen. Measured on TMBS, the two agree on
  // all 525 cards that have both, so the choice costs nothing today and stays right if they diverge.
  phoneE164: string | null;
  phoneRaw: string | null;
  vinNormalized: string | null;
  valuePennies?: number; // WIP mode only — ex-VAT working-draft value (comeback = 0)
  daysOpen?: number;     // WIP mode only
};

// Per-status tabs (ruling 2026-07-10, replaces Current/Completed). Paid includes cards in the
// clearance window (paid_pending is an INVOICE state — the card sits at `paid` through it).
// Statuses without a named tab (invoiced, done, declined, cancelled, no_show) appear under All only.
// 'quoted' RETIRED (slice: Quotes section): the Quotes lens now covers every quoted card —
// both those with a sent QuoteVersion and those quoted verbally — so the tab was a strict subset.
const TABS = ['all', 'draft', 'accepted', 'in_progress', 'paid'] as const;
type Tab = typeof TABS[number];
const TAB_STATUSES: Record<Tab, string[] | null> = {
  all: null,
  draft: ['draft'],
  accepted: ['accepted'],
  in_progress: ['in_progress'],
  paid: ['paid'],
};
const TAB_LABELS: Record<Tab, string> = { all: 'All', draft: 'Draft', accepted: 'Accepted', in_progress: 'In-Progress', paid: 'Paid' };

type WipSummary = { total: number; count: number; ageDays: number; site: string };
type PageProps = {
  cards: JobCardRow[]; noSites: boolean; scopeLabel: string;
  currency: string; locale: string; taxLabel: string;
  /** The TENANT'S dial code, from the country profile. Never guessed from the digits of a number. */
  dialCode: string;
  wip: WipSummary | null; // present ⇒ WIP mode
};

const STAGE_LABELS: Array<[keyof Stages, string]> = [
  ['details', 'Job Card'],
  ['intake', 'Intake'],
  ['injob', 'In-Job'],
  ['complete', 'Complete'],
];

function StageBadges({ stages }: { stages: Stages }) {
  return (
    <div className="flex flex-wrap gap-1">
      {STAGE_LABELS.map(([key, label]) => (
        <span
          key={key}
          className={`text-xs px-2 py-0.5 rounded-full border ${
            stages[key]
              ? 'bg-ok-soft text-ok border-line'
              : 'bg-surface-muted text-muted border-line'
          }`}
          title={stages[key] ? `${label}: Done` : `${label}: Pending`}
        >
          {label}
        </span>
      ))}
    </div>
  );
}

export default function JobCardsListPage({ cards, noSites, scopeLabel, currency, locale, taxLabel, dialCode, wip }: PageProps) {
  // Default = All (per the six-tab ruling; the named tabs are one click away).
  const [tab, setTab] = useState<Tab>('all');
  const [q, setQ] = useState('');
  const money = (p: number) => formatMoney(p, { currency, locale });
  const shown = useMemo(() => {
    const statuses = wip ? null : TAB_STATUSES[tab]; // WIP mode is server-filtered — tabs don't apply
    // THE rule, in lib/jobcard-search. The three needles this used to carry (space-stripped for reg
    // and invoice, space-preserving for the name) moved in there whole, beside the phone and VIN
    // axes — because a second surface wanting "find me that card" must not invent its own idea of
    // what a phone number is. Nothing is matched in Postgres; this filters the SSR-scoped array.
    return cards.filter((c) => {
      if (statuses && !statuses.includes(c.status)) return false;
      return matchesCard(c, q, dialCode);
    });
  }, [cards, tab, q, wip, dialCode]);

  const colCount = wip ? 6 : 5;

  return (
    <>
      <Head>
        <title>Job Cards - GreaseDesk</title>
      </Head>

      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-3xl font-bold text-ink">Job Cards</h1>
          {scopeLabel && <p className="text-sm text-muted mt-0.5">{scopeLabel}</p>}
        </div>
        <Link
          href="/admin/jobcards/new"
          className="bg-accent hover:bg-accent-hover text-white font-semibold rounded-lg px-4 py-2 text-sm"
        >
          + New Job Card
        </Link>
      </div>

      {/* WIP filter banner: the count + total here are the SERVER totals over the whole filtered set
          — they reconcile with the dashboard tile regardless of any client-side search below. */}
      {wip && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-accent/40 bg-accent-soft p-4 mb-4">
          <div className="text-sm">
            <span className="font-semibold text-ink">Work in progress, not invoiced</span>
            <span className="text-muted"> — accepted or in progress, no invoice raised. Oldest first.</span>
            <div className="mt-1 text-ink font-semibold tabular-nums">
              {wip.count} {wip.count === 1 ? 'card' : 'cards'} · {money(wip.total)} <span className="font-normal text-muted">ex-{taxLabel}</span>
            </div>
          </div>
          <Link href="/admin/jobcards" className="shrink-0 text-sm font-medium text-accent whitespace-nowrap hover:underline">Clear filter ✕</Link>
        </div>
      )}

      <div className="flex flex-col sm:flex-row gap-2 mb-4">
        {!wip && (
          <div className="flex gap-1.5 overflow-x-auto pb-1 [scrollbar-width:none]">
            {TABS.map((f) => (
              <button key={f} onClick={() => setTab(f)}
                className={`shrink-0 text-sm rounded-lg px-3 py-2 border ${tab === f ? 'bg-accent text-white border-accent font-semibold' : 'bg-surface text-ink border-line hover:bg-surface-muted'}`}>
                {TAB_LABELS[f]}
              </button>
            ))}
          </div>
        )}
        <input value={q} onChange={(e) => setQ(e.target.value)} data-testid="jobcards-search"
          placeholder="Search reg, customer, phone, VIN or invoice number…"
          className="sm:ml-auto sm:w-72 p-2 bg-surface border border-line rounded-lg text-ink text-base sm:text-sm focus:ring-accent focus:border-accent" />
      </div>

      {/* overflow-x-auto (demo hardening 2026-07-14): the table SCROLLS inside its own container on a
          narrow screen — it never pushes the page wider or clips columns. Matches the invoices tables. */}
      <div className="bg-surface border border-line rounded-xl overflow-x-auto">
        <table className="w-full text-left text-sm text-ink">
          <thead className="bg-surface-muted text-xs uppercase text-muted">
            <tr>
              <th className="px-4 py-3">Reg</th>
              <th className="px-4 py-3">Customer</th>
              <th className="px-4 py-3">Status</th>
              <th className="px-4 py-3">Stages</th>
              {wip
                ? <>
                    <th className="px-4 py-3">Days open</th>
                    <th className="px-4 py-3 text-right">Value (ex-{taxLabel})</th>
                  </>
                : <th className="px-4 py-3">Booked</th>}
            </tr>
          </thead>
          <tbody>
            {shown.length === 0 && (
              <tr>
                <td colSpan={colCount} className="px-4 py-8 text-center text-muted">
                  {noSites
                    ? "You're not currently assigned to a location — contact your admin."
                    : cards.length === 0
                      ? (wip ? 'No work in progress — every accepted/in-progress job has been invoiced.' : 'No job cards yet. Create the first one.')
                      : 'Nothing matches this tab or search.'}
                </td>
              </tr>
            )}
            {shown.map((c) => {
              const aged = wip && (c.daysOpen ?? 0) >= (wip?.ageDays ?? WIP_AGE_DAYS);
              return (
                <tr key={c.id} className="border-t border-line hover:bg-surface-muted">
                  <td className="px-4 py-3 font-semibold">
                    <Link href={`/admin/jobcards/${c.id}?from=list`} className="text-accent hover:underline">
                      {c.registration}
                    </Link>
                  </td>
                  <td className="px-4 py-3">{c.customerName}</td>
                  <td className="px-4 py-3">
                    <span className="text-xs px-2 py-0.5 rounded-full bg-surface-muted border border-line capitalize">
                      {c.status}
                    </span>
                  </td>
                  <td className="px-4 py-3">
                    <StageBadges stages={c.stages} />
                  </td>
                  {wip ? (
                    <>
                      <td className={`px-4 py-3 tabular-nums ${aged ? 'text-warn font-semibold' : 'text-muted'}`}>
                        {c.daysOpen} {c.daysOpen === 1 ? 'day' : 'days'}{aged ? ' ⚠' : ''}
                      </td>
                      <td className="px-4 py-3 text-right tabular-nums">{money(c.valuePennies ?? 0)}</td>
                    </>
                  ) : (
                    // Booked = start_at (plain ink). Unscheduled → created_at, muted + "(created)" so
                    // the two are never confusable at a glance.
                    <td className="px-4 py-3">
                      {c.startAt
                        ? <span className="text-ink">{new Date(c.startAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}</span>
                        : <span className="text-muted italic">{new Date(c.createdAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} (created)</span>}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
          {wip && shown.length > 0 && (
            <tfoot className="border-t border-line bg-surface-muted text-xs uppercase text-muted">
              <tr>
                <td className="px-4 py-3" colSpan={4}>{shown.length === wip.count ? 'Total' : `Showing ${shown.length} of ${wip.count}`}</td>
                <td className="px-4 py-3"></td>
                <td className="px-4 py-3 text-right tabular-nums text-ink font-semibold normal-case">
                  {shown.length === wip.count ? money(wip.total) : money(shown.reduce((a, c) => a + (c.valuePennies ?? 0), 0))}
                </td>
              </tr>
            </tfoot>
          )}
        </table>
      </div>
    </>
  );
}

export const getServerSideProps: GetServerSideProps<PageProps> = async (ctx) => {
  const session = await getServerSession(ctx.req, ctx.res, authOptions);
  const user = session?.user as any;

  if (!user?.group_id) return { redirect: { destination: '/admin/login', permanent: false } };
  // Root onboarding gate (item-13) — replaces the old !site_id → setup-location leaf patch.
  const onboard = await onboardingGateRedirect(user.group_id, { userId: user.id as string });
  if (onboard) return { redirect: { destination: onboard, permanent: false } };

  const vis = await getVisibility(user.id as string); // role/assignment site visibility

  // WIP MODE gate: the money view is the dashboard tile's audience (admin/SITE_MANAGER). A user who
  // cannot see the tile is bounced to the plain list — they can't reach the money view by URL.
  const wipMode = ctx.query.filter === 'wip';
  if (wipMode && !(vis.isAdmin || vis.role === 'SITE_MANAGER')) {
    return { redirect: { destination: '/admin/jobcards', permanent: false } };
  }

  const fmtSite = vis.primarySiteId ?? vis.siteIds[0] ?? null;
  const fmt = fmtSite ? ((await prisma.site.findUnique({ where: { id: fmtSite }, select: { currency_code: true, locale: true } })) as { currency_code: string; locale: string } | null) : null;
  const currency = fmt?.currency_code ?? 'GBP';
  const locale = fmt?.locale ?? 'en-GB';
  // country_code + ref ride along on the query that was already being made for the tax label — the
  // dial code the phone search folds with comes from the tenant's country profile, never from the
  // digits of a number. resolveTenantProfile is called HERE and the answer passed down, so the
  // search rule itself stays a leaf the browser can hold without locale-profiles behind it.
  const grp = (await prisma.group.findUnique({ where: { id: user.group_id as string }, select: { tax_label: true, country_code: true, ref: true } })) as { tax_label: string; country_code: string | null; ref: string | null } | null;
  const taxLabel = grp?.tax_label || 'VAT';
  const dialCode = resolveTenantProfile(grp).dialCode;

  if (vis.siteIds.length === 0) {
    return { props: { cards: [], noSites: true, scopeLabel: '', currency, locale, taxLabel, dialCode, wip: wipMode ? { total: 0, count: 0, ageDays: WIP_AGE_DAYS, site: '' } : null } };
  }

  // Location scope from ?site: "all" (multi-site only) shows every accessible site; a valid site id
  // filters to it; otherwise default to the PRIMARY location. Forced out-of-scope ?site falls back
  // to primary — a mechanic can never pull another location's cards by hand-typing the URL. WIP-mode
  // links carry the SAME site the dashboard used, so the list scope matches the tile's scope.
  const raw = typeof ctx.query.site === 'string' ? ctx.query.site : '';
  const isAll = raw === 'all' && vis.siteIds.length > 1;
  const sid = isAll ? null : (raw && raw !== 'all' && vis.siteIds.includes(raw) ? raw : (vis.primarySiteId ?? vis.siteIds[0]));
  const scopeIds = isAll ? vis.siteIds : [sid as string];

  const rows = (await prisma.jobCard.findMany({
    where: wipMode ? wipCardsWhere(scopeIds) : { site_id: isAll ? { in: vis.siteIds } : (sid as string) },
    // WIP: oldest first by created_at — genuine card AGE is the point there. Plain list: booked date
    // (start_at) DESC with unscheduled cards (null) LAST, created_at DESC as the within-group tiebreak.
    orderBy: wipMode
      ? { created_at: 'asc' }
      : [{ start_at: { sort: 'desc', nulls: 'last' } }, { created_at: 'desc' }],
    include: {
      // phone/phone_e164 and vin_normalized are SEARCH keys, not columns — see JobCardRow. They add
      // no join: these two relations were already being read for the name and the registration.
      customer: { select: { name: true, phone: true, phone_e164: true } },
      vehicle: { select: { registration: true, vin_normalized: true } },
      invoice: { select: { invoice_number: true } },
    },
  })) as any[];

  let scopeLabel = 'All locations';
  if (!isAll && sid) {
    const s = (await prisma.site.findUnique({ where: { id: sid }, select: { site_name: true } })) as { site_name: string } | null;
    scopeLabel = s?.site_name ?? '';
  }

  const now = new Date();
  // WIP values come from the LINES via the shared chokepoint — the same call the tile makes, so the
  // two cannot drift. Only in wipMode: the plain list shows no value column and must not pay for it.
  const lineValues = wipMode ? await wipLineValuesPennies(prisma as any, rows.map((r: any) => r.id)) : new Map<string, number>();
  let wipTotal = 0;
  const cards: JobCardRow[] = rows.map((r: any) => {
    const base: JobCardRow = {
      id: r.id,
      registration: r.vehicle?.registration ?? '—',
      customerName: r.customer?.name ?? '—',
      status: r.status,
      createdAt: r.created_at.toISOString(),
      startAt: r.start_at ? r.start_at.toISOString() : null,
      invoiceNumber: r.invoice?.invoice_number ?? null,
      phoneE164: r.customer?.phone_e164 ?? null,
      phoneRaw: r.customer?.phone ?? null,
      vinNormalized: r.vehicle?.vin_normalized ?? null,
      stages: {
        details: r.stage_details_done,
        intake: r.stage_intake_done,
        injob: r.stage_injob_done,
        complete: r.stage_complete_done,
      },
    };
    if (wipMode) {
      // Value + count from THE shared chokepoint — identical to the tile's arithmetic by construction.
      const v = wipCardValuePennies(r, lineValues);
      wipTotal += v;
      base.valuePennies = v;
      base.daysOpen = daysOpen(r.created_at, now);
    }
    return base;
  });

  return {
    props: {
      cards, noSites: false, scopeLabel, currency, locale, taxLabel, dialCode,
      wip: wipMode ? { total: wipTotal, count: cards.length, ageDays: WIP_AGE_DAYS, site: (isAll ? 'all' : (sid as string)) } : null,
    },
  };
};
