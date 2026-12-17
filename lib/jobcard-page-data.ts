/**
 * File: lib/jobcard-page-data.ts
 * THE one builder for a job card's full workspace props — used by BOTH the standalone card page's
 * getServerSideProps AND /api/jobcard-pane (the diary's inline-card pane). One data shape, one
 * JobCardWorkspace component, so the inline card can never drift from the routed page.
 * Returns null when the card isn't visible to the caller. All values are JSON-serialisable.
 *
 * Queries run in three concurrency waves (not one-by-one) — the DB round trip is the dominant
 * cost of a card open, so depth matters: wave 1 = everything keyed on the params alone,
 * wave 2 = the card row (needs the visibility filter), wave 3 = everything keyed on the row.
 */
import { liveStockCosts } from '@/lib/stock-store';
import { latestTyres, latestBattery } from '@/lib/vehicle-condition';
import { SCHEDULE_KEYS } from '@/lib/service-schedule';
import { INTAKE_PROMPT_SELECT, promptSwitches, anyPromptEnabled, shouldOfferIntakePrompts, intakeItemStates } from '@/lib/intake-items';
import { openDueItemsForVehicle, reportStatus, closureOffersForCard } from '@/lib/due-items';
import { noShowHistory } from '@/lib/no-show';
import { prisma } from '@/lib/db';
import { jobTotals, sessionState, sessionMinutes, type ClockSessionRow } from '@/lib/job-clock';
import { getVisibility } from '@/lib/site-visibility';
import { canManageSite, canAccessSite } from '@/lib/admin-guard';
import { getTenantPermissions, canEditEstimate, canIssueInvoice, canCloseNoCharge, financeVisibility } from '@/lib/permissions';
import { canEditInvoice, invoiceTotals } from '@/lib/invoice';
import { offersPayLink } from '@/lib/invoice-pay-link';
import { refundState } from '@/lib/invoice-refund-state';
import { getTenantVat } from '@/lib/tenant-vat';
import { getCurrentOwnerId } from '@/lib/vehicle-identity';
import { conversationForJobCard, reachabilityForJobCard, ensureThreadToken } from '@/lib/message-threads';
import { resolveTenantProfile } from '@/lib/locale-profiles';
import { computeTabs } from '@/lib/jobcard-tabs';
import { parseBreaks } from '@/lib/occupancy';
import type { JobStatus, StageKey } from '@/lib/jobcard-status';
import type { EstimateLine, CatalogueLite, FixedServiceLite, TierLite, CatalogueSetLite } from '@/components/jobcard/EstimateBuilder';
import type { PromoLite } from '@/lib/promo';
import type { CardBooking } from '@/components/jobcard/JobCardWorkspace';
import type { AuditEvent } from '@/components/jobcard/JobCardAudit';
import { isBookedCard } from '@/lib/jobcard-status';
import { quotePriceUnconfirmed } from '@/lib/quotes-list';
import { refuseQuoteSend } from '@/lib/quote-acceptance';
import { acceptanceProvenance, cardAcceptance, PROVENANCE_LABEL, PROVENANCE_SENTENCE } from '@/lib/acceptance-provenance';
import { latestPreferenceSources } from '@/lib/contact-preferences';
import { isHeld, heldDays } from '@/lib/held-on-lift';

export async function buildJobCardPageProps(userId: string, groupId: string, cardId: string) {
  // Wave 1 — ONLY user/group-scoped queries (never keyed to the requested card). Defence-in-depth
  // (ruling 2026-07-14): the invoice + audit reads were previously fired here on the cardId PARAM,
  // before the access check — so a cross-tenant card's invoice/audit rows were read into memory and
  // discarded. They now wait for Wave 2 (ownership proven). No cross-tenant row is read, ever.
  const [vis, perms, vat, [catalogueRows, tierRows, promoRows, setRows]] = await Promise.all([
    getVisibility(userId),
    getTenantPermissions(groupId),
    getTenantVat(groupId),
    Promise.all([
      prisma.catalogueItem.findMany({
        where: { group_id: groupId, active: true },
        orderBy: { code: 'asc' },
        select: {
          id: true, code: true, title: true, name: true, item_type: true, unit_cost: true, unit_price: true, vat_rate: true, base_price_ex_vat: true, labour_hours: true,
          components: { orderBy: { position: 'asc' }, select: { description: true, qty: true, unit_cost_ex_vat: true } },
          tier_prices: { select: { tier_id: true, price_ex_vat: true, availability: true } },
        },
      }) as Promise<any[]>,
      prisma.serviceTier.findMany({ where: { group_id: groupId, active: true }, orderBy: [{ position: 'asc' }, { created_at: 'asc' }], select: { id: true, name: true } }) as Promise<any[]>,
      prisma.promo.findMany({ where: { group_id: groupId, active: true }, orderBy: { code: 'asc' }, select: { id: true, code: true, label: true, promo_type: true, amount: true, targets: { select: { item: { select: { id: true, title: true, name: true } } } } } }) as Promise<any[]>,
      // THE SETS, in the SAME wave as the catalogue they point at — see the region pin: query
      // depth is latency, and a set the builder cannot reach until a second round trip is a set
      // the ladder icon cannot offer on the first press.
      prisma.catalogueSet.findMany({
        where: { group_id: groupId, active: true },
        orderBy: [{ position: 'asc' }, { name: 'asc' }],
        select: { id: true, name: true, shape: true, members: { orderBy: [{ position: 'asc' }, { id: 'asc' }], select: { catalogue_item_id: true, position: true } } },
      }) as Promise<any[]>,
    ]),
  ]);

  // Wave 2 — the card row. The site filter IS the access control; nothing card-keyed runs before it.
  const row = (await prisma.jobCard.findFirst({
    where: { id: cardId, site_id: { in: vis.siteIds } },
    include: {
      customer: { select: { name: true, phone: true, email: true } },
      // The intake affirmative ("checked, nothing found") — one half of the findings done-state.
      // DERIVED from INTAKE_SWITCH. Four literals here made oil_level unreachable: the column
      // was never loaded, so the switch read `undefined` and the item could never be prompted.
      site: { select: { ...INTAKE_PROMPT_SELECT, intake_offer_dismissed_at: true } },
      vehicle: { select: { id: true, registration: true, vin: true, mileage_at_create: true, make: true, model: true, colour: true, year: true, fuel_type: true, engine_cc: true, mot_expiry: true, last_mot_mileage: true, last_mot_date: true, mot_checked_at: true, first_registered: true } },
      // POSITION FIRST, created_at as the fallback — the same ordering the invoice freeze uses, so
      // the builder shows the estimator what the document will print. created_at alone is a tie:
      // every line on a card is written in one statement and shares the transaction's timestamp.
      items: { orderBy: [{ position: { sort: 'asc', nulls: 'last' } }, { created_at: 'asc' }] },
      quote_option_drafts: { orderBy: { position: 'asc' } },
      quote_option_group_drafts: { orderBy: { position: 'asc' } },
      // Duplicate provenance — enough to say "copied from X" and to spot an ownership change
      // (source customer vs this card's customer, compared by ID at render).
      duplicated_from: { select: { id: true, customer_id: true, customer: { select: { name: true } }, vehicle: { select: { registration: true } } } },
    },
  })) as any;
  if (!row) return null;

  // Card ownership proven → NOW safe to read its invoice + audit trail (keyed on the card).
  const [invoiceRow, clockRows, auditRows, latestQuote, openStockItem] = await Promise.all([
    prisma.invoice.findUnique({
      where: { job_card_id: cardId },
      // `lines` USED to be `take: 1` — existence alone answered "are the lines FROZEN?", which is
      // all freeze-at-issue needs. It now carries the amounts too, because the Text-pay-link button
      // is hidden when there is nothing to pay and that predicate (lib/invoice-pay-link::
      // offersPayLink) needs a total. Same query, more columns; a handful of rows per invoice.
      // Re-deriving "is there anything to pay" in the page would be a second copy of a chokepoint.
      select: {
        id: true, invoice_number: true, status: true, series: true,
        lines: { select: { id: true, vat_rate: true, line_vat: true, line_total: true } },
        // THE LEDGER, for the refund state. Same query, more columns — no extra round-trip in a
        // builder that is deliberately three waves. buildInvoiceDoc is NOT called here: it pulls a
        // dozen relations to answer a question these rows already answer, and query depth is the
        // latency currency on this page.
        payments: { select: { status: true, amount_pennies: true, refunds: { select: { amount_pennies: true, collected_at: true } } } },
      },
    }) as Promise<{ id: string; invoice_number: string | null; status: string; series: string; lines: any[]; payments: any[] } | null>,
    // CLOCK SESSIONS, in the same wave. A manager reads the two numbers HERE, on the desktop —
    // the phone shows them to the tech who is standing at the car, which is a different question.
    prisma.jobClockSession.findMany({
      where: { job_card_id: cardId },
      orderBy: { started_at: 'desc' },
      select: {
        id: true, started_at: true, ended_at: true, ended_cause: true,
        device_started_at: true, device_ended_at: true, started_received_at: true, ended_received_at: true,
        corrects_id: true, correction_reason: true,
        user_id: true, corrected_by_user_id: true,
      },
      // IDS, NOT A RELATION. user_id and corrected_by_user_id carry no foreign key, and adding two
      // would be a constraining migration and a second two-push cycle for a display name. The names
      // are resolved in one batched lookup below instead.
    }) as Promise<ClockSessionRow[]>,
    prisma.auditLog.findMany({
      where: { entity: 'job_card', entity_id: cardId },
      orderBy: { created_at: 'desc' },
      take: 100,
      select: { id: true, action: true, created_at: true, diff_json: true, user: { select: { name: true, email: true } } },
    }) as Promise<any[]>,
    // The card's LATEST quote version status — a `superseded` latest means the estimate was
    // materially edited after sending and never re-sent, so there is no live link for the customer.
    prisma.quoteVersion.findFirst({
      where: { job_card_id: cardId },
      orderBy: { version: 'desc' },
      select: { status: true },
    }) as Promise<{ status: string } | null>,
    /**
     * IS THIS CAR IN OUR STOCK RIGHT NOW? Undisposed only — a car we sold last year is not ours to
     * prep, and its costs were frozen at disposal. Read on the card's OWN vehicle_id so the control
     * cannot offer to accrue this work to a different car.
     */
    prisma.stockItem.findFirst({
      where: { group_id: groupId, vehicle_id: row.vehicle_id, disposal: { is: null } },
      select: { id: true },
    }) as Promise<{ id: string } | null>,
  ]);

  // The live cost base, only for a card that has SAID it is prep for this car.
  const stockPrepCosts = row.stock_item_id
    ? await liveStockCosts(groupId, row.stock_item_id as string)
    : null;
  // No live customer link: the latest version is superseded (clears the moment a fresh quote is sent,
  // as the new `sent` version becomes the latest).
  const quoteSupersededNoLink = latestQuote?.status === 'superseded';
  // ACCEPTANCE BELONGS TO THE VERSION, not the card (ruling 2026-08-05). A card can be `accepted`
  // with no accepted version (marked accepted by phone against a verbal quote), and a version can be
  // accepted on a card that has since moved on. So the question "has this customer already agreed to
  // a price?" is answered by the versions, and it decides whether the next send is a QUOTE or a
  // REVISION — which changes both the button and the message the customer gets.
  // The WHOLE version series — the accepted-vs-latest question needs all of them, and the same
  // read answers "has anything been accepted?".
  const allVersions = (await prisma.quoteVersion.findMany({
    where: { job_card_id: cardId },
    // id + the provenance pair ride along: the same read answers "who confirmed the agreed one?"
    // and feeds the agreed-version control, rather than a second query for each.
    select: { id: true, version: true, status: true, gross_pennies: true, responded_by_user: true, responded_ip: true },
  }).catch(() => [])) as Array<{ id: string; version: number; status: string; gross_pennies: number; responded_by_user: string | null; responded_ip: string | null }>;
  const quoteHasAcceptedVersion = allVersions.some((v) => v.status === 'accepted');
  /**
   * ── THE LIVE OFFER'S ID, for the options the staff may have to choose among ────────────────────
   * The HIGHEST `sent` version, which is the one lib/quote-acceptance will answer. Taken from the
   * series already in hand rather than a fourth query for a row we are holding.
   */
  const liveSentVersionId = allVersions
    .filter((v) => v.status === 'sent')
    .sort((a, b) => b.version - a.version)[0]?.id ?? null;
  // ONE RULE, shared with the diary and the quotes list — never re-derived here.
  const priceUnconfirmed = quotePriceUnconfirmed(allVersions);

  // Wave 3 — row-keyed queries, fired together. The owner chain keeps its internal order:
  // CAR-FIRST — resolve the CURRENT owner via the ownership edge (falls back to the card's own
  // customer link only if a card somehow predates its vehicle's edge — the backfill covered all
  // live vehicles).
  const [site, resources, { edgeOwnerId, ownerRow, ownerNoShows, ownerPrefSources }, intakeFacts, skipRows, oilRow, lastTyreType, lastBattery, observationCounts, tyreCondition, batteryCondition, lastReport, dueItems, labourRateRow, tyresOnThisCard, liveOptionRows, liveGroupRows] = await Promise.all([
    prisma.site.findUnique({ where: { id: row.site_id }, select: { currency_code: true, locale: true, open_hour: true, close_hour: true, booking_slot_minutes: true, open_days: true, breaks: true } }) as Promise<{ currency_code: string; locale: string; open_hour: number; close_hour: number; booking_slot_minutes: number; open_days: number[]; breaks: unknown } | null>,
    prisma.resource.findMany({
      where: { site_id: row.site_id, is_active: true },
      orderBy: { display_order: 'asc' },
      select: { id: true, name: true },
    }) as Promise<Array<{ id: string; name: string }>>,
    (async () => {
      const ownerId = row.vehicle?.id ? await getCurrentOwnerId(prisma, row.vehicle.id as string) : null;
      const or = ownerId
        ? await prisma.customer.findUnique({ where: { id: ownerId }, select: { id: true, name: true, phone: true, phone_e164: true, email: true, address: true, sms_opt_out: true, email_opt_out: true, sms_marketing_opt_out: true, email_marketing_opt_out: true, account_terms_days: true, account_name: true, account_address: true } })
        : (row.customer ?? null);
      // The customer's missed-booking history rides with the owner — derived (lib/no-show), so a
      // reopened card corrects it by construction. THIS card counts too when it is itself a
      // no-show: the section shows the customer's full record, and hiding the newest instance
      // would understate exactly the fact the count exists to surface.
      // IN THIS WAVE, beside the no-show history, not after the waves: the card builder's query depth
      // is its latency (vercel-region-pin), and where each preference came from is one more read.
      const [hist, prefSources] = await Promise.all([
        ownerId ?? row.customer_id ? noShowHistory(prisma, ownerId ?? (row.customer_id as string | null)) : Promise.resolve({ count: 0, dates: [] }),
        ownerId ? latestPreferenceSources(ownerId) : Promise.resolve({}),
      ]);
      return { edgeOwnerId: ownerId, ownerRow: or, ownerNoShows: hist, ownerPrefSources: prefSources };
    })(),
    // INTAKE ARTEFACTS — what the four prompts derive their done-states FROM. Counted, not fetched:
    // the states need to know whether a video and a scan photo exist, never their contents.
    (async () => {
      // The scan photo count is GONE: nothing ever wrote that slot, so this counted a population
      // that could not exist and cost a query per card load to do it. The confirmation lives on the
      // card row, which is already loaded.
      const [video, onCard] = await Promise.all([
        prisma.jobCardPhoto.count({ where: { job_card_id: cardId, stage: 'intake', media_type: 'video' } }),
        prisma.vehicleDueItem.count({ where: { group_id: groupId, found_on_job_card_id: cardId } }),
      ]);
      return { hasIntakeVideo: video > 0, dueItemCount: onCard };
    })(),
    // The most recent skip per item, from the audit log — a skip is an event, never a column.
    prisma.auditLog.findMany({
      where: { group_id: groupId, entity_id: cardId, action: 'intake.item_skipped' },
      orderBy: { created_at: 'desc' }, select: { diff_json: true },
    }) as Promise<Array<{ diff_json: unknown }>>,
    // THE OIL LEVEL RECORDED ON THIS CARD, latest wins. Derived from the audit log for the same
    // reason a skip is: correcting a reading should leave a trail rather than overwrite one, and
    // the only question either surface asks is "what does this card currently say".
    prisma.auditLog.findFirst({
      where: { group_id: groupId, entity_id: cardId, action: 'intake.oil_level' },
      orderBy: { created_at: 'desc' }, select: { diff_json: true, created_at: true },
    }) as Promise<{ diff_json: unknown; created_at: Date } | null>,
    // THIS CAR'S LAST TYRE TYPE — the prefill that makes the type control a confirmation rather
    // than an entry. A car rarely changes tyre type between services.
    (async () => {
      const v = row?.vehicle?.id as string | undefined;
      if (!v) return null;
      const last = await prisma.tyreReading.findFirst({ where: { group_id: groupId, vehicle_id: v }, orderBy: { measured_at: 'desc' }, select: { type: true } });
      return last?.type ?? null;
    })(),
    // THE BATTERY'S RATED CCA AND STANDARD, from this car's last test — the same trick as the tyre
    // type, and for a stronger reason: the health percentage is measured against this rating, so
    // asking a mechanic to look it up every visit is how it ends up wrong or blank.
    (async () => {
      const v = row?.vehicle?.id as string | undefined;
      if (!v) return null;
      const last = await prisma.batteryReading.findFirst({
        where: { group_id: groupId, vehicle_id: v, rated_cca: { not: null } },
        orderBy: { measured_at: 'desc' }, select: { rated_cca: true, cca_standard: true },
      });
      return last ? { ratedCca: last.rated_cca, ccaStandard: last.cca_standard as string | null } : null;
    })(),
    // THIS TENANT'S OWN OBSERVATION USAGE, so the tap-list puts their most-used first. Seventeen
    // chips in authored order is a visual search, which is slower than typing — the ordering is
    // what makes the feature faster than the thing it replaces, not a later refinement.
    (async () => {
      const rows = await prisma.vehicleDueItem.groupBy({
        by: ['observation_key'],
        where: { group_id: groupId, observation_key: { not: null } },
        _count: { _all: true },
      });
      const counts: Record<string, number> = {};
      for (const r of rows) if (r.observation_key) counts[r.observation_key] = r._count._all;
      return counts;
    })(),
    // WHAT THE CAR'S TYRES AND BATTERY CURRENTLY SAY — through lib/vehicle-condition, the SAME
    // reader the customer report uses. The card had no reader at all: capture forms initialised
    // blank, healthy readings raised no finding, and a customer could see four corners the garage
    // could not. Sharing the reader is what makes the two agree by construction rather than by
    // two people maintaining the same query twice.
    latestTyres(prisma, groupId, row?.vehicle?.id as string | undefined),
    latestBattery(prisma, groupId, row?.vehicle?.id as string | undefined),
    // WHEN THE REPORT WAS LAST SENT — the only stored half of the derived report status.
    prisma.customerMagicLink.findFirst({
      where: { job_card_id: cardId, purpose: 'intake_report' },
      orderBy: { created_at: 'desc' }, select: { created_at: true },
    }) as Promise<{ created_at: Date } | null>,
    // OPEN DUE ITEMS for THIS CAR — what it still needs, found on this visit or any earlier one.
    // Keyed to the vehicle, so a finding from last March surfaces on today's card (lib/due-items).
    openDueItemsForVehicle(prisma, groupId, row.vehicle?.id as string | undefined),
    // The site's default labour rate (Financial settings) — pre-fills new labour lines and is the
    // rate the upcoming margin feature reads (labour retail = labour_hours × rate).
    prisma.serviceCatalogue.findFirst({ where: { group_id: groupId, site_id: row.site_id, service_code: 'LABOUR_HR' }, select: { default_labour_rate: true } }) as Promise<{ default_labour_rate: unknown } | null>,
    // ── THIS VISIT'S TYRE READINGS, WHICH IS NOT THE SAME AS THE CAR'S ────────────────────────
    // `tyreCondition` above is latestTyres for the VEHICLE — the right answer to "what does this
    // car say", which is what the summary and the customer report show. It is the WRONG thing to
    // seed a capture form from: TyreReading is unique on (job_card_id, corner), so the car's
    // latest may have been measured on a visit last March. Seeding from it would put another
    // visit's figures into today's form, and saving would then stamp them as measured today.
    //
    // So the form seeds from THIS card's own rows. Raw tenths and the type enum, because a form
    // needs what a form writes — parsing "8.0" back out of the display shape would make the
    // component a second and lossy reader of our own output.
    prisma.tyreReading.findMany({
      where: { group_id: groupId, job_card_id: cardId },
      select: { corner: true, type: true, depth_outer_tenths: true, depth_centre_tenths: true, depth_inner_tenths: true },
    }) as Promise<Array<{ corner: string; type: string; depth_outer_tenths: number; depth_centre_tenths: number; depth_inner_tenths: number }>>,
    /**
     * ── THE OPTIONS ON THE LIVE SENT QUOTE ────────────────────────────────────────────────────────
     * Not the drafts above: those are what the estimate BUILDER edits. These are what was SENT, and
     * they are what an acceptance has to answer. Staff had no way to answer them until 2026-12-17.
     *
     * KEYED ON quote_version_id, exactly as lib/quote-acceptance keys its own read — NOT walked
     * through the groups relation. `QuoteOption.group_id` is nullable (options written before the
     * groups existed), so a groups-first read would quietly omit them, and the screen would show no
     * question while the server still demanded an answer. The two sides must count the same rows or
     * the picker is a different opinion about whether this quote asks anything.
     */
    liveSentVersionId
      ? prisma.quoteOption.findMany({
        where: { quote_version_id: liveSentVersionId },
        orderBy: { position: 'asc' },
        select: { id: true, group_id: true, is_base: true, title: true, position: true,
          net_pennies: true, vat_pennies: true, gross_pennies: true,
          incentive_kind: true, incentive_label: true, incentive_percent_bp: true,
          incentive_ex_pennies: true, incentive_vatable: true, incentive_gross_off_pennies: true },
      })
      : Promise.resolve([]),
    liveSentVersionId
      ? prisma.quoteOptionGroup.findMany({
        where: { quote_version_id: liveSentVersionId },
        orderBy: { position: 'asc' },
        select: { id: true, shape: true, title: true, position: true },
      })
      : Promise.resolve([]),
  ]);
  const canEdit = canManageSite(vis, row.site_id);
  const canOperate = canAccessSite(vis, row.site_id);
  const canEditPricing = canEditEstimate(vis, row.site_id, perms);
  const canIssue = canIssueInvoice(vis, row.site_id); // canManage OR the per-user can_invoice grant
  // Re-derived here from role + tenant toggle, and again in pages/api/jobcard-status. The prop
  // only decides whether the control is OFFERED; the endpoint decides whether it is allowed.
  const canNoCharge = canCloseNoCharge(vis, row.site_id, perms);

  // QUOTE FROZEN — the state the browser never had. canEditPricing is a PERMISSION; this is the
  // freeze-at-issue lock, and without it the client could not tell the difference: the autosave, the
  // tab-change commit and the route-leave commit all fired at a frozen card and collected 409s, and
  // the only "frozen" wording in the app lived in the API's refusal body. Same predicate as
  // jobcard-quote.ts, read through the same chokepoint, so the two cannot disagree.
  const quoteFrozen = !!invoiceRow && !canEditInvoice({
    status: invoiceRow.status,
    hasFrozenLines: (invoiceRow.lines?.length ?? 0) > 0,
  });
  // WHY THE SEND CONTROL IS ABSENT, in the garage's words — computed from the SAME predicate the
  // API refuses with, so the button cannot be offered where the send would 409. A button that
  // always fails is a trap; a stated reason is an answer. Null when a quote can be sent.
  const quoteSendBlockedReason = refuseQuoteSend(row.status, quoteHasAcceptedVersion)?.message ?? null;

  // ── WHO CONFIRMED THE ACCEPTANCE, in words, for the Quote panel ────────────────────────────────
  // The HIGHEST accepted version is the operative one everywhere (invoice-issue, quotes-list), so it
  // is the one whose provenance gets stated. Versionless → 'garage' by construction, and that is the
  // 219-card majority, not an edge.
  const acceptedVersionRow = [...allVersions].sort((a, b) => b.version - a.version).find((v) => v.status === 'accepted') ?? null;
  // ── WHETHER ANYONE SAID YES, ASKED OF THE ONE PREDICATE (2026-09-10) ─────────────────────────
  // This used to decide "accepted" inline as "not draft, quoted or declined". That labelled a card
  // CANCELLED FROM QUOTED "Recorded by the garage" — a yes that never happened; two such cards on the
  // live tenant. cancelled and no_show are reachable with OR without an acceptance, so the status
  // cannot answer and the evidence must. cardAcceptance asks cardWasAccepted, which is exactly what
  // the quote list asks, so the two surfaces now agree by construction rather than by coincidence.
  const acceptanceProv = cardAcceptance(
    { status: row.status, accepted_at: (row as { accepted_at: Date | null }).accepted_at },
    allVersions,
  );
  const acceptanceNote = acceptanceProv ? PROVENANCE_SENTENCE[acceptanceProv] : null;
  const acceptanceLabel = acceptanceProv ? PROVENANCE_LABEL[acceptanceProv] : null;

  // ── THE AGREED-VERSION CORRECTION (admin, invoiced cards) ──────────────────────────────────────
  // Present ONLY when there is a real mismatch to fix: an invoice whose lines came from an earlier
  // accepted version while a LATER version is still sitting `sent`. Shaped server-side with both
  // totals so the control can state the money before it commits — the client never computes a
  // difference it is about to ask someone to authorise. Absent (not hidden) for non-admins.
  const latestSent = [...allVersions].sort((a, b) => b.version - a.version).find((v) => v.status === 'sent') ?? null;
  // AUTHORITY FOLLOWS THE ARTEFACT (ruling 2026-08-08), matching the endpoint exactly: with an
  // invoice this changes a document, so admin; without one it is ordinary quoting and carries the
  // same authority as the existing verbal control. Shaping it wider than the endpoint would render
  // a button that 403s — a trap; shaping it narrower would hide the remedy from the people who need
  // it most, which is how KR60LCX sat at £156.00 short with a warning and no control.
  const mayFixAgreedVersion = invoiceRow ? vis.isAdmin : canAccessSite(vis, row.site_id);
  const agreedVersionFix = (mayFixAgreedVersion && acceptedVersionRow && latestSent
    && latestSent.version > acceptedVersionRow.version)
    ? {
        versionId: latestSent.id,
        sentVersion: latestSent.version,
        sentPennies: latestSent.gross_pennies,
        agreedVersion: acceptedVersionRow.version,
        agreedPennies: acceptedVersionRow.gross_pennies,
        differencePennies: latestSent.gross_pennies - acceptedVersionRow.gross_pennies,
        agreedProvenance: acceptanceProvenance(acceptedVersionRow),
        customerName: ownerRow?.name ?? null,
        // NULL = no invoice yet: the control drops the unlock/re-issue second step and says the
        // invoice will simply be raised at the agreed figure.
        invoiceNumber: invoiceRow?.invoice_number ?? null,
        invoiced: !!invoiceRow,
      }
    : null;
  // FINANCE SHAPING (ruling 2026-07-12): props are shaped to financeVisibility SERVER-SIDE —
  // a user who may not see money never RECEIVES money. Absent, not hidden.
  //   priceVisible = seeValues OR canEditPricing (edit implies see, for PRICES only)
  //   costVisible  = seeMargin (ADMIN always) — unit_cost / components / BoM are the margin grain
  const fin = financeVisibility(vis, perms);
  const priceVisible = fin.seeValues || canEditPricing;
  const costVisible = fin.seeMargin;
  // phoneE164 is the DERIVED dialable form; smsOptOut/emailOptOut keep their THREE-STATE shape all
  // the way to the screen (`?? null`, never `?? false`) — unknown must not arrive as consent.
  const owner = {
    name: ownerRow?.name ?? '—', phone: ownerRow?.phone ?? null, phoneE164: (ownerRow as any)?.phone_e164 ?? null,
    email: ownerRow?.email ?? null, address: (ownerRow as any)?.address ?? null,
    smsOptOut: (ownerRow as any)?.sms_opt_out ?? null, emailOptOut: (ownerRow as any)?.email_opt_out ?? null,
    // "No reminders or offers" — the same three states, and WHERE EACH PREFERENCE CAME FROM (step 6):
    // staff by name, the customer's own link, or their phone network — so undoing someone else's "no"
    // is a visible decision, made with the reason the writer requires.
    smsMarketingOptOut: (ownerRow as any)?.sms_marketing_opt_out ?? null, emailMarketingOptOut: (ownerRow as any)?.email_marketing_opt_out ?? null,
    preferenceSources: ownerPrefSources,
    // NULL all the way to the screen: no terms is "pays on collection", not "we don't know".
    accountTermsDays: (ownerRow as any)?.account_terms_days ?? null,
    accountName: (ownerRow as any)?.account_name ?? null,
    accountAddress: (ownerRow as any)?.account_address ?? null,
    // Missed bookings, most recent first — shown beside the customer so whoever books the next
    // slot sees the form. Empty array = clean history (derived, so it is a real zero).
    noShowDates: ownerNoShows.dates,
  };

  const booking: CardBooking = isBookedCard(row as any)
    ? {
        resourceId: row.resource_id,
        startAt: (row.start_at as Date).toISOString(),
        endAt: (row.end_at as Date).toISOString(),
        // HELD ON LIFT, derived through lib/held-on-lift: a timestamp is only a hold while the card
        // is in progress, and that rule has ONE home. `heldDays` is null when it is not held, so
        // the control below has nothing to decide for itself.
        heldSince: isHeld(row as any) ? (row.held_since as Date).toISOString() : null,
        heldDays: heldDays(row as any, new Date()),
        // duration is the source of truth; fall back to (end - start) for pre-backfill rows.
        workingMinutes: row.booking_duration_minutes ?? Math.round(((row.end_at as Date).getTime() - (row.start_at as Date).getTime()) / 60000),
      }
    : null;

  // ── IS THERE ANYTHING TO PAY? ────────────────────────────────────────────────────────────────
  // Asked HERE, through the same predicate the endpoint refuses with, so the Text-pay-link button
  // cannot be offered where /api/invoice-sms would 409 `nothing_to_pay`. `underCorrection` is the
  // alias of canEditInvoice already computed above for quoteFrozen — one read, two uses, and they
  // can never disagree about whether this document is settled.
  const offersPay = !!invoiceRow && offersPayLink({
    status: invoiceRow.status as any,
    underCorrection: canEditInvoice({ status: invoiceRow.status, hasFrozenLines: (invoiceRow.lines?.length ?? 0) > 0 }),
    series: invoiceRow.series as any,
    vatRegistered: vat.registered,
    totals: invoiceTotals(invoiceRow.lines ?? []),
  });

  // ONE RULE, INVOKED — not a second reading of it. refundState is the same function
  // buildInvoiceDoc calls for the customer's link; what differs is only where the rows came from.
  // Re-deriving "is it refunded" from amount_paid_pennies here would be the second reading.
  const refund = invoiceRow
    ? refundState({
        receivedPennies: (invoiceRow.payments ?? [])
          .filter((p: any) => p.status === 'succeeded')
          .reduce((a: number, p: any) => a + (p.amount_pennies ?? 0), 0),
        refunds: (invoiceRow.payments ?? []).flatMap((p: any) => p.refunds ?? []),
      })
    : null;

  const invoice = invoiceRow
    ? {
        id: invoiceRow.id,
        number: invoiceRow.invoice_number ?? '',
        status: invoiceRow.status as 'issued' | 'paid_pending' | 'paid',
        // ABSENT IS NOT HIDDEN: false means "there is nothing to pay", not "you may not see this".
        offersPayLink: offersPay,
        refund: refund && refund.kind !== 'none'
          ? { kind: refund.kind, refundedPennies: refund.refundedPennies, receivedPennies: (refund as any).receivedPennies ?? 0, at: refund.at ? refund.at.toISOString() : null }
          : null,
      }
    : null;

  const num = (d: any) => (d == null ? 0 : Number(d));
  // Catalogue for the builder's autocomplete: only editors need it at all; costs are cost-visible
  // only (this payload previously re-shipped requireAdminApi-grade grain to every card visitor).
  const catalogue: CatalogueLite[] = !canEditPricing ? [] : catalogueRows.filter((c) => c.item_type !== 'fixed').map((c) => ({
    id: c.id, code: c.code, name: c.name, item_type: c.item_type,
    unit_cost: costVisible ? (c.unit_cost == null ? null : Number(c.unit_cost)) : 0, unit_price: Number(c.unit_price), vat_rate: Number(c.vat_rate), // null = UNKNOWN (not 0) so it freezes as uncosted
  }));
  const codeById = new Map(catalogueRows.map((c) => [c.id, c.code]));
  const fixedServices: FixedServiceLite[] = !canEditPricing ? [] : catalogueRows.filter((c) => c.item_type === 'fixed').map((c) => ({
    id: c.id, code: c.code, title: c.title, name: c.name,
    basePriceExVat: Number(c.base_price_ex_vat ?? c.unit_price), vatRate: Number(c.vat_rate),
    labourHours: c.labour_hours == null ? null : Number(c.labour_hours),
    // Components are the bill of materials WITH supplier costs — the strictest grain on the page.
    components: costVisible ? c.components.map((x: any) => ({ description: x.description, qty: Number(x.qty), unitCost: Number(x.unit_cost_ex_vat) })) : [],
    // `availability` RIDES ALONG, and the line below is why it has to: resolveTierPrice reads it
    // first and the price second, so a shape that omits it silently resolves every not_applicable
    // row as per_job — an oil service offered on an electric car with an empty price box.
    tierPrices: c.tier_prices.map((tp: any) => ({ tierId: tp.tier_id, priceExVat: tp.price_ex_vat == null ? null : Number(tp.price_ex_vat), availability: tp.availability ?? null })),
  }));
  const tiers: TierLite[] = tierRows.map((tt) => ({ id: tt.id, name: tt.name }));
  /**
   * THE SETS, carrying each member's PRICING with them.
   *
   * The builder needs a price per rung at the moment the icon is dropped, and the member rows hold
   * only an id. Joining here — against `fixedServices`, which is already built from the same
   * catalogue read — means the ladder offers real figures rather than a list of names with a
   * second fetch behind it. A member whose product is not an active fixed service is DROPPED: a
   * rung the estimate cannot price is not an offer.
   */
  const fixedById = new Map(fixedServices.map((f) => [f.id, f]));
  const catalogueSets: CatalogueSetLite[] = !canEditPricing ? [] : setRows.map((st: any) => ({
    id: st.id, name: st.name, shape: st.shape,
    members: (st.members as any[]).flatMap((m) => {
      const f = fixedById.get(m.catalogue_item_id);
      if (!f) return [];
      return [{
        catalogueItemId: f.id, position: Number(m.position), title: f.title || f.name || f.code,
        basePriceExVat: f.basePriceExVat, vatRate: f.vatRate, labourHours: f.labourHours, tierPrices: f.tierPrices,
      }];
    }),
  })).filter((st: CatalogueSetLite) => st.members.length > 0);
  const promos: PromoLite[] = !priceVisible ? [] : promoRows.map((p) => ({ id: p.id, code: p.code, label: p.label, type: p.promo_type, amount: Number(p.amount), targets: p.targets.map((t: any) => ({ id: t.item.id, title: t.item.title || t.item.name })) }));

  const lines: EstimateLine[] = (row.items as any[]).map((it) => ({
    // CARRIED so the save can claim it back — see EstimateLine.id.
    id: it.id,
    item_type: it.item_type,
    description: it.description ?? '',
    qty: String(num(it.qty)),
    unit_price: priceVisible ? String(num(it.unit_price)) : '',      // absent, not hidden
    unit_cost: costVisible && num(it.unit_cost) ? String(num(it.unit_cost)) : '', // the margin grain
    vatable: num(it.vat_rate) > 0,
    code: it.catalogue_item_id ? (codeById.get(it.catalogue_item_id) ?? '') : '',
    catalogue_item_id: it.catalogue_item_id ?? null,
    labour_hours: it.labour_hours == null ? null : Number(it.labour_hours),
    option_draft_id: it.option_draft_id ?? null,
  }));

  /**
   * THE CARD'S DRAFT OPTIONS. Shaped here rather than queried in the component, like every other
   * prop on this page — the builder is given what to show and resolves nothing itself.
   */
  // THE BUILDER'S OWN SHAPE. `kind`/`group_key` are the retiring flat pair and are deliberately
  // NOT sent: the builder works in groups now, and handing it a field nothing reads is how the two
  // shapes drift back together. This map is `any`-typed, so tsc cannot tell us when it falls behind
  // DraftOption — the estimate-options gate asserts the pair instead.
  const options = ((row as any).quote_option_drafts ?? []).map((o: any, i: number) => ({
    id: o.id,
    group_id: o.group_id ?? '',
    is_base: !!o.is_base,
    title: o.title,
    position: o.position ?? i,
    incentive_kind: o.incentive_kind ?? null,
    incentive_percent_bp: o.incentive_percent_bp ?? null,
    incentive_label: o.incentive_label ?? null,
    incentive_ex_pennies: o.incentive_ex_pennies ?? null,
    incentive_vatable: o.incentive_vatable ?? null,
    incentive_gross_off_pennies: o.incentive_gross_off_pennies ?? null,
  }));
  const optionGroups = ((row as any).quote_option_group_drafts ?? []).map((g: any) => ({
    id: g.id, shape: g.shape === 'pick_one' ? 'pick_one' : 'base_plus_extras', title: g.title,
  }));

  /**
   * ── WHAT THE STAFF PICKER IS GIVEN ────────────────────────────────────────────────────────────
   * The SENT options, shaped for the screen. Prices ride along because the person on the phone is
   * reading the customer the same figures the customer is reading, and a picker that showed only
   * titles would make them look it up on a second screen. These are the version's own FROZEN
   * pennies — never recomputed here (lib/quote-options does display arithmetic on them).
   *
   * No cost field of any kind: this shape goes to every consumer of the builder, the PWA included.
   */
  const liveOptions = (liveOptionRows as any[]).map((o) => ({
    id: o.id,
    groupId: o.group_id ?? '',
    isBase: !!o.is_base,
    title: o.title,
    netPennies: o.net_pennies,
    vatPennies: o.vat_pennies,
    grossPennies: o.gross_pennies,
    incentiveLabel: o.incentive_label ?? null,
  }));
  const liveOptionGroups = (liveGroupRows as any[]).map((g) => ({
    id: g.id,
    // NARROWED, not widened to string: the picker renders radios for pick_one and checkboxes for
    // the other, so the two shapes are a decision the type should carry rather than a string the
    // component re-checks. A shape the column holds but this does not know becomes base_plus_extras,
    // which offers a choice rather than forcing one — the safe side of an unknown.
    shape: (g.shape === 'pick_one' ? 'pick_one' : 'base_plus_extras') as 'pick_one' | 'base_plus_extras',
    title: g.title,
  }));
  /**
   * AN OPTION WITH NO GROUP CANNOT BE PICKED, and pretending otherwise is the failure mode this
   * flag exists to make visible. acceptQuote counts ALL the version's options, so such a quote
   * still demands a selection the screen cannot fully express; the endpoints refuse it as
   * OPTIONS_UNSENDABLE and say to re-send. The panel says so rather than offering a partial choice.
   */
  const liveOptionsUngrouped = liveOptions.some((o) => !o.groupId);

  const flags = [
    row.flag_urgent && 'urgent', row.flag_sales_car && 'sales', row.flag_customer_car && 'customer',
    row.flag_mot && 'mot', row.flag_diag && 'diag',
  ].filter(Boolean) as string[];

  const stages: Record<StageKey, boolean> = {
    details: !!row.stage_details_done, intake: !!row.stage_intake_done,
    injob: !!row.stage_injob_done, complete: !!row.stage_complete_done,
  };
  const skipped = { intake: !!row.stage_intake_skipped, injob: !!row.stage_injob_skipped, complete: !!row.stage_complete_skipped };
  // THE FOUR PROMPTS, derived. Switches read at RENDER from the site, so flipping one mid-job takes
  // effect on the next load rather than being stamped onto the card.
  const skipsByItem: Partial<Record<string, { reason: string | null }>> = {};
  for (const r of skipRows) {
    const d = (r.diff_json ?? {}) as { item?: string; reason?: string | null };
    if (d.item && !(d.item in skipsByItem)) skipsByItem[d.item] = { reason: d.reason ?? null };
  }
  const intakeItems = intakeItemStates(
    {
      dueItemCount: intakeFacts.dueItemCount,
      nothingFoundAt: (row as { intake_nothing_found_at?: Date | null }).intake_nothing_found_at ?? null,
      odometerIn: row.odometer_in ?? null,
      vin: row.vehicle?.vin ?? null,
      hasIntakeVideo: intakeFacts.hasIntakeVideo,
      diagScanAt: (row as { diag_scan_at?: Date | null }).diag_scan_at ?? null,
      oilLevelAt: oilRow?.created_at ?? null,
    },
    promptSwitches(row.site as Record<string, unknown> | null),
    skipsByItem as never,
  );

  const closureOffers = await closureOffersForCard(prisma, groupId, dueItems.map((d) => d.id));

  const tabsState = computeTabs({
    status: row.status as JobStatus,
    stages,
    skipped,
    hasOwner: !!edgeOwnerId || !!row.customer,
    // A car WE OWN has no customer by design — see detailsMinDataMet.
    isStockPrep: !!row.stock_item_id,
    hasRegistration: !!(row.vehicle?.registration && String(row.vehicle.registration).trim()),
  });

  // Audit trail — this card's events, newest first. Empty for cards created before this shipped.
  // PROVENANCE IN WORDS, resolved server-side. `quote.accepted` is written by BOTH the customer's own
  // click and a garage-recorded answer, so the action name cannot carry this and the client must not
  // have to infer it from a missing name. `quote.agreed_version` is garage-recorded by construction.
  const auditNote = (action: string, diff: any): string | null => {
    if (action === 'quote.agreed_version') {
      return `${PROVENANCE_LABEL.garage} — version ${diff?.version ?? '?'} agreed after this job was invoiced. The job's own status and acceptance date are unchanged.`;
    }
    if (action !== 'quote.accepted') return null;
    // `attested` is written by the chokepoint on every row since 2026-08-05. Its ABSENCE on an older
    // row is unknown, not false — the same honest-null rule the provenance module applies.
    if (diff && typeof diff.attested === 'boolean') {
      return diff.attested ? PROVENANCE_LABEL.customer : PROVENANCE_LABEL.garage;
    }
    return PROVENANCE_LABEL.unknown;
  };
  // ── TIME ON THIS JOB, FOR A MANAGER ───────────────────────────────────────────────────────────
  // Both numbers, both labelled. LABOUR is the sum of everyone's sessions; ON THE RAMP is the
  // elapsed span. Two techs on a car for an hour is two hours of labour and one hour on the ramp,
  // and a reader shown one number assumes the other — the ambiguity is the defect.
  const clockNames = new Map<string, string>();
  {
    const ids = [...new Set(clockRows.flatMap((r) => [r.user_id, r.corrected_by_user_id]).filter((x): x is string => !!x))];
    if (ids.length) {
      for (const u of await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, email: true } })) {
        clockNames.set(u.id, u.name || u.email || 'Someone');
      }
    }
  }
  const clockTotals = jobTotals(clockRows);
  const clock = {
    labourMinutes: clockTotals.labourMinutes,
    elapsedMinutes: clockTotals.elapsedMinutes,
    running: clockTotals.running,
    disputed: clockTotals.disputed,
    sessions: clockRows.map((r) => ({
      id: r.id,
      who: (r.user_id ? clockNames.get(r.user_id) : null) ?? 'Someone',
      startedAt: r.started_at.toISOString(),
      endedAt: r.ended_at ? r.ended_at.toISOString() : null,
      state: sessionState(r),
      minutes: sessionMinutes(r),
      cause: r.ended_cause,
      correctsId: r.corrects_id,
      correctionReason: r.correction_reason,
      correctedBy: r.corrected_by_user_id ? (clockNames.get(r.corrected_by_user_id) ?? 'Someone') : null,
    })),
  };

  const events: AuditEvent[] = auditRows.map((a) => ({
    id: a.id, action: a.action, actor: a.user?.name ?? a.user?.email ?? null, at: (a.created_at as Date).toISOString(),
    note: auditNote(a.action, a.diff_json),
  }));

  // Duplicate provenance for the two notices. Ownership change compares customer IDs (source card
  // vs this card — set at duplicate time to the vehicle's then-current owner); names are display
  // only, never the comparison. costsInherited is an editor advisory — shaped to canEditPricing
  // (absent, not hidden) because only an estimate editor can act on it, and the save that clears it.
  // Country-shaped vehicle identity for the details tab (ruling 2026-07-29).
  const profileForCard = resolveTenantProfile(await prisma.group.findUnique({ where: { id: groupId }, select: { country_code: true, ref: true } }));
  const dup = row.duplicated_from;
  const duplicatedFrom = dup
    ? {
        registration: dup.vehicle?.registration ?? null,
        ownershipChanged: !!(dup.customer_id && row.customer_id && dup.customer_id !== row.customer_id),
        previousCustomerName: dup.customer?.name ?? null,
      }
    : null;
  const costsInherited = canEditPricing && !!row.costs_inherited;

  // The conversation for this card's (customer, vehicle) — READ-ONLY, resolved through the ownership
  // edge by lib/message-threads. An absent thread yields an empty list, never an error.
  const conversation = await conversationForJobCard(prisma, row.id);
  // Resolved from the CARD, not the thread — a customer with no thread yet must still be writable
  // to, or the first message could never be sent. Server-side so the box can be closed BEFORE anyone
  // types rather than accepting the words and failing afterwards.
  const reachability = await reachabilityForJobCard(prisma, row.id, 'email');

  return {
    conversation: conversation.messages,
    threadId: conversation.threadId,
    // Unread on THIS card's thread — the tab badge. The sidebar's number is the tenant total.
    messagesUnread: conversation.unread,
    reachability,
    registration: row.vehicle?.registration ?? '—',
    // What this CAR still needs — open findings from this visit or any earlier one. The upsell
    // list, in front of whoever has the car today. Each carries its CLOSURE OFFER: derived from
    // whether every linked estimate line is invoiced, and offered rather than applied.
    dueItems: dueItems.map((d) => ({ ...d, closureOffer: closureOffers.get(d.id) ?? { offer: false as const, reason: 'no_lines' as const } })),
    // The four intake prompts, already resolved to prompted/done/skipped server-side.
    intakeItems,
    lastTyreType,
    /** This car's last recorded battery rating, so the denominator prefills. NULL = never tested. */
    lastBattery,
    /** How often this GARAGE has recorded each observation — the tap-list's own ordering. */
    observationCounts,
    /** WHAT THE COMPUTER SAID ON ARRIVAL — a visit measurement, scoped to THIS card. Never printed;
     *  shown on Intake to be corrected, and on Completion beside each row for comparison. */
    scheduleOnArrival: (await prisma.serviceScheduleReading.findMany({
      where: { group_id: groupId, job_card_id: cardId },
      select: { item_key: true, due_month: true, due_mileage: true, countdown_miles: true },
    })).map((r) => ({
      key: r.item_key,
      dueDate: r.due_month ? r.due_month.toISOString().slice(0, 10) : null,
      dueMileage: r.due_mileage,
      // So the panel reopens in the units it was ENTERED in. Sending only the derived target would
      // show a garage its own countdown reading translated into a number it never typed.
      countdownMiles: r.countdown_miles,
    })),
    /** The car's CURRENT service schedule — the open due items carrying a schedule key, so the
     *  form opens on what is already recorded rather than blank. A schedule is a current state.
     *  Written by the DEPARTURE reading only; the invoice freezes these. */
    serviceSchedule: dueItems
      .filter((d) => d.observationKey && SCHEDULE_KEYS.has(d.observationKey))
      .map((d) => ({ key: d.observationKey as string, dueDate: d.dueDate, dueMileage: d.dueMileage, countdownMiles: d.countdownMiles ?? null })),
    /** Offer the intake prompts on this card? Two SITE facts (lib/intake-items), never a browser
     *  dismissal — a banner that comes back teaches people dismissal does not work here. */
    offerIntakePrompts: shouldOfferIntakePrompts({
      anyPromptEnabled: anyPromptEnabled(promptSwitches(row.site as Record<string, unknown> | null)),
      dismissedAt: ((row.site ?? {}) as { intake_offer_dismissed_at?: Date | null }).intake_offer_dismissed_at ?? null,
    }),
    /** The oil level recorded on THIS card, so the chips show which one is selected. NULL = not
     *  checked. `between` is a recorded reading like any other, not an absence. */
    oilLevel: ((oilRow?.diff_json ?? {}) as { level?: string }).level ?? null,
    /** The car's CURRENT tyre and battery condition — the same values the customer report shows. */
    tyreCondition,
    /** THIS VISIT's readings, for the capture form to open on. See the query for why not tyreCondition. */
    tyresOnThisCard,
    batteryCondition,
    // DERIVED, not stored: sent-when plus how many findings carry an answer. "No reply after 3
    // days" needs no scheduled job and cannot drift.
    reportStatus: reportStatus({
      lastSentAt: lastReport?.created_at ?? null,
      totalFindings: dueItems.length,
      answeredFindings: dueItems.filter((d) => d.customerResponse !== 'not_raised').length,
      now: new Date(),
    }),
    nothingFoundAt: ((row as { intake_nothing_found_at?: Date | null }).intake_nothing_found_at ?? null)?.toISOString() ?? null,
    createdAt: row.created_at.toISOString(),
    status: row.status,
    jobCardId: row.id,
    canEdit, canEditPricing, canOperate, canIssueInvoice: canIssue, canCloseNoCharge: canNoCharge, quoteFrozen,
    quoteSendBlockedReason,
    acceptanceNote, acceptanceLabel, agreedVersionFix,
    quoteSupersededNoLink,
    quoteHasAcceptedVersion,
    priceUnconfirmed,
    isAdmin: vis.isAdmin,
    currency: site?.currency_code ?? 'GBP',
    locale: site?.locale ?? 'en-GB',
    vatRate: lines.length > 0 ? num(row.vat_rate) : vat.defaultRate,
    vatRegistered: vat.registered,
    owner,
    vehicle: {
      // The vehicle's OWN id — the DVSA lookup needs it to store the MOT odometer history it
      // fetches (lib/odometer); without it the readings have nothing to hang on.
      registration: row.vehicle?.registration ?? '—',
      vin: row.vehicle?.vin ?? null,
      id: row.vehicle?.id ?? null,
      mileageIn: row.odometer_in ?? row.vehicle?.mileage_at_create ?? null,
      mileageOut: row.odometer_out ?? null,
      make: row.vehicle?.make ?? null,
      model: row.vehicle?.model ?? null,
      colour: row.vehicle?.colour ?? null,
      year: row.vehicle?.year ?? null,
      fuel: row.vehicle?.fuel_type ?? null,
      engineCc: row.vehicle?.engine_cc ?? null,
      motExpiry: row.vehicle?.mot_expiry ? (row.vehicle.mot_expiry as Date).toISOString().slice(0, 10) : null,
      lastMotMileage: row.vehicle?.last_mot_mileage ?? null,
      lastMotDate: row.vehicle?.last_mot_date ? (row.vehicle.last_mot_date as Date).toISOString().slice(0, 10) : null,
      // PROVENANCE, not just the value (lib/mot-banner). mot_checked_at means DVSA ANSWERED, so the
      // pair separates "no MOT on record" from "nobody has ever asked" — two absences the banner
      // must not collapse into one silence. first_registered dates the first MOT exactly when we
      // have it; year is the hedge when we do not.
      motCheckedAt: row.vehicle?.mot_checked_at ? (row.vehicle.mot_checked_at as Date).toISOString() : null,
      firstRegistered: row.vehicle?.first_registered ? (row.vehicle.first_registered as Date).toISOString().slice(0, 10) : null,
    },
    flags, isComeback: !!row.is_comeback,
    /**
     * IS THIS CAR OURS, AND IS THIS CARD PREPARING IT? Two different facts, both needed: a card can be
     * linked (stockPrep.linkedTo) and a car can be in stock without this card being prep for it
     * (stockPrep.openStockItemId). The control only appears when the car is actually ours — offering
     * "this is stock prep" on a customer's car is an invitation to a mistake nobody would notice.
     */
    stockPrep: {
      linkedTo: row.stock_item_id ?? null,
      openStockItemId: openStockItem?.id ?? null,
      /**
       * WHAT THIS CAR HAS COST SO FAR, reachable from the card rather than only from the yard list.
       * The person fitting the second turbo is on this screen, not on /admin/stock.
       *
       * Computed only when the card IS linked: on an unlinked card the figure would be about a car the
       * reader has not yet said this work belongs to, which is a number offered before its question.
       */
      prepPence: stockPrepCosts ? stockPrepCosts.partsPence : null,
      prepLabel: stockPrepCosts
        ? `£${(stockPrepCosts.partsPence / 100).toFixed(2)} of parts on this car so far`
          + (stockPrepCosts.cards > 1 ? ` across ${stockPrepCosts.cards} cards` : '')
          + (stockPrepCosts.unknownCostLines ? ` · ${stockPrepCosts.unknownCostLines} line(s) with no trade cost, not included` : '')
        : '',
    },
    duplicatedFrom, costsInherited,
    vehicleIdLabel: profileForCard.vehicleIdLabel, vehicleLookupProvider: profileForCard.vehicleLookupProvider,
    clock,
    garageNotes: row.garage_notes ?? '',
    lines, options, optionGroups, catalogue, fixedServices, tiers, promos, catalogueSets,
    liveOptions, liveOptionGroups, liveOptionsUngrouped,
    priceVisible, costVisible, // the UI renders to these; the DATA above is already shaped to them
    labourRate: priceVisible && labourRateRow?.default_labour_rate != null ? Number(labourRateRow.default_labour_rate) : null,
    hasEstimate: (row.items as any[]).length > 0,
    resources, booking, stages, skipped, tabsState, invoice, events,
    siteHours: { openHour: site?.open_hour ?? 8, closeHour: site?.close_hour ?? 18, slotMinutes: site?.booking_slot_minutes ?? 30, openDays: site?.open_days && site.open_days.length ? site.open_days : [1, 2, 3, 4, 5, 6], breaks: parseBreaks(site?.breaks) },
    siteId: row.site_id,
  };
}

export type JobCardPageProps = NonNullable<Awaited<ReturnType<typeof buildJobCardPageProps>>>;
