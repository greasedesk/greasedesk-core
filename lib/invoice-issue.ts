/**
 * File: lib/invoice-issue.ts
 * ISSUE + FREEZE chokepoints. FREEZE-AT-ISSUE (ruling 2026-07-12, supersedes "live while
 * issued"): the lines snapshot into InvoiceLine AT MINT and the ledger reads only that copy.
 *
 *  issueInvoiceForCard          → mint a CHARGEABLE number + header snapshot + LINE FREEZE.
 *  issueWarrantyInvoiceForCard  → the comeback path: mint from the independent WARRANTY counter,
 *                                 freeze the goodwill shape (retail lines + one zeroing line,
 *                                 sum £0) and land TERMINAL at `settled` — never AR, never paid.
 *  snapshotInvoiceLines         → THE freeze: copy the card's items into InvoiceLine (with the
 *                                 frozen classification: item_type + labour_outsourced).
 *                                 Idempotent (replaces any previous snapshot) — fires at issue,
 *                                 at re-issue after an ADMIN unlock, and at re-pay.
 *
 * All run inside the caller's tx (a minted number rolls back with a failed issue). Sticky:
 * one-per-card (Invoice.job_card_id @unique) — re-entering `invoiced` never re-mints.
 * TODO(tighten): InvoiceLine.item_type is nullable only for pre-backfill legacy rows — all rows
 * were classified 2026-07-12 and every writer here sets it; tighten the column to NOT NULL in a
 * follow-up migration. A nullable classification column on the ledger is a hole waiting for a null.
 */
import { printedNeedsBlock, printedMeasuredBlock, openDueItemsForVehicle } from '@/lib/due-items';
import { printedWorkDoneBlock } from '@/lib/due-item-closure';
import { printedTyreLines } from '@/lib/tyres';
import { printedBatteryLine, type CcaStandard } from '@/lib/battery';
import { INTERNAL_STOCK_INVOICE_REFUSAL, isInternalStock, isSaleCard, isPrepAndSale, SALE_AND_PREP_REFUSAL } from '@/lib/stock-prep';
import { vatPositionFor, hasSalePrice, DISPOSAL_LABELS, type DisposalKind } from '@/lib/stock';
import type { VatStatus } from '@/lib/purchase-model';
import { Prisma } from '@prisma/client';
import { getTenantVat } from '@/lib/tenant-vat';
import { mintSeriesNumber, type InvoiceSeriesName } from '@/lib/invoice-number';
import { resolveCompanyIdentity, resolveBilledParty } from '@/lib/invoice';
import { revokeMagicLinksForCard } from '@/lib/magic-link';
import { dueDateFor } from '@/lib/account-terms';
import { visitEndMileage } from '@/lib/odometer';
import { IS_DEBT, TRACKS_AGREED_QUOTE, allows } from '@/lib/invoice-series-scope';

const CARD_SELECT = {
  site_id: true,
  odometer_in: true,
  // The reading the car LEAVES on, for the due-items block: a target the car has already passed
  // must not print as still ahead of it. visitEndMileage decides in/out, so this file does not.
  odometer_out: true,
  group: { select: { group_name: true, trading_name: true, company_number: true, vat_number: true, address: true, vat_registered: true, invoice_prefix: true, invoice_pad_width: true, invoice_fy_digits: true, fy_start_month: true, invoice_warranty_prefix: true, invoice_historical_prefix: true, invoice_vehicle_sale_prefix: true } },
  site: { select: { company_number: true, vat_number: true, address: true } },
  customer: { select: { name: true, address: true, account_terms_days: true, account_name: true, account_address: true } },
  // mot_expiry rides along because it PRINTS on the due-items block and must freeze with it.
  vehicle: { select: { id: true, registration: true, make: true, model: true, vin: true, mileage_at_create: true, mot_expiry: true } },
} as const;

async function createInvoiceRow(
  tx: Prisma.TransactionClient,
  jobCardId: string,
  groupId: string,
  series: InvoiceSeriesName,
  /** Columns only one origin has. Written in the SAME create as everything else, so a sale invoice
   *  can never exist for an instant without the treatment it is taxed under. */
  extra: { vat_position?: string; stock_disposal_id?: string } = {},
  /**
   * THE DOCUMENT'S DATE, when it is not the moment of minting. Only a car sale passes one — the date of the
   * disposal — so the invoice and the stock book fall in the same period. issued_at stays the mint instant:
   * it is the attestation of when the document was created, and is never moved.
   */
  documentDate?: Date,
): Promise<string> {
  const card = (await tx.jobCard.findUnique({ where: { id: jobCardId }, select: CARD_SELECT })) as any;
  if (!card) throw new Error('CARD_NOT_FOUND');

  const identity = resolveCompanyIdentity(card.group, card.site);
  const issuedAt = new Date();
  // ONE NUMBERING PATH FOR EVERY SERIES (lib/invoice-number::mintSeriesNumber). This used to be a
  // ternary chain per counter and per prefix, ending in the chargeable prefix — so a series the chain
  // did not name would have rendered as a garage invoice while burning its own counter. A vehicle
  // sale mints through the same function from a different origin, and neither can drift.
  const { sequenceValue: seq, number } = await mintSeriesNumber(tx, groupId, series, card.group, issuedAt);

  // Built BEFORE the row is created, from what is true at this instant — the open findings on this
  // car plus the DVSA MOT expiry as it stands today. Same tx, so it cannot describe a different
  // moment from the rest of the document.
  const { dueItemsBlock, measuredBlock, workDone, dueItemsOverdue } = await computeNarrativeBlocks(
    tx as Prisma.TransactionClient, groupId, jobCardId, documentDate ?? issuedAt);

  const invoice = await tx.invoice.create({
    data: {
      group_id: groupId,
      job_card_id: jobCardId,
      site_id: card.site_id,
      status: 'issued',
      series,
      sequence_value: seq,
      invoice_number: number,
      issued_at: issuedAt,
      date_issued: documentDate ?? issuedAt, // the DOCUMENT date: the mint date, or the sale's own date for a car sale
      // FROZEN HERE, once, from the terms as they stand at this moment (lib/account-terms).
      // CHARGEABLE ONLY: a warranty invoice is settled at £0 and collects nothing, and a historical
      // import records work already paid for elsewhere — neither can fall due, so neither gets a
      // date that would put it on a chase list.
      // CAN IT BE OWED (lib/invoice-series-scope::IS_DEBT) — so a car sold to an ACCOUNT customer
      // gets their terms and can fall overdue, and a retail buyer, like retail workshop work, gets none.
      // Terms run from the DOCUMENT date — a sale recorded on Monday for Saturday falls due from Saturday.
      due_date: allows(IS_DEBT, series) ? dueDateFor(card.customer, documentDate ?? issuedAt) : null,
      company_name_snapshot: identity.name,
      // FROZEN AT ISSUE, like every other snapshot on this row. A rebrand must not rewrite the name
      // on documents already in customers' hands.
      company_trading_name_snapshot: identity.tradingName ?? null,
      // WHAT THE CAR ALSO NEEDED, as printed. Frozen here with every other particular: the findings
      // list changes as items are closed, and the MOT expiry moves when the car is retested, so a
      // live read would make a reprint disagree with the page the customer was handed.
      due_items_snapshot: dueItemsBlock,
      // WHICH OF THOSE LINES WERE OVERDUE, frozen beside the text so the renderers never have to
      // read the prose to find out. DbNull, not null: on a Json? column a bare null is JSON null —
      // the value `null` inside the document — and only Prisma.DbNull writes the SQL NULL the
      // renderers branch on. Unreachable from this path today (the mint always judges), and written
      // this way so it stays correct if it ever is.
      due_items_overdue_snapshot: dueItemsOverdue ?? Prisma.DbNull,
      measured_snapshot: measuredBlock,
      work_done_snapshot: workDone,
      company_vat_number_snapshot: identity.vatNumber,
      company_address_snapshot: identity.address,
      // WHO AND WHAT THIS DOCUMENT IS ABOUT — through the one shaper, so the mint and the re-issue
      // can never describe the same subject differently. See documentSubject below.
      ...extra,
      ...documentSubject(card),
      vat_registered_at_issue: !!card.group.vat_registered,
    },
    select: { id: true },
  });

  // A LIVE CUSTOMER LINK MUST NOT OUTLIVE THE STATE IT WAS MINTED FOR.
  // Once the work is invoiced the quote is no longer answerable, so a link still sitting in the
  // customer's inbox can only lead somewhere useless. quote-respond refuses the answer, but a
  // refusal is the wrong place to learn this — the link should already be dead. Here rather than in
  // the four callers because THIS is the point every mint passes through (chargeable, warranty,
  // historical, import); a fifth caller added later gets the revoke without knowing it exists.
  // Same tx as the mint: a revoke that outlived a rolled-back invoice would kill a link to work
  // that is still genuinely quotable.
  await revokeMagicLinksForCard(jobCardId, 'invoiced', tx);

  return invoice.id;
}

/**
 * ── WHO AND WHAT THE DOCUMENT IS ABOUT ──────────────────────────────────────────────────────────
 * The eight columns that carry the document's SUBJECT: the party being billed and the car. Shaped
 * in ONE place because two callers write them — the mint, and the re-issue once a document has been
 * unlocked and is provisional again. Two copies of this would be two descriptions of the same car.
 *
 * Not here: the issuing entity or the payment. Those are frozen at issue and stay frozen; see
 * lib/invoice-snapshots for which is which and why the line falls there.
 */
export function documentSubject(card: {
  odometer_in: number | null;
  customer: { name: string; address: string | null; account_name?: string | null; account_address?: string | null } | null;
  vehicle: { registration: string | null; make: string | null; model: string | null; vin: string | null; mileage_at_create: number | null } | null;
}) {
  const billed = resolveBilledParty(card.customer);
  return {
    customer_name_snapshot: card.customer?.name ?? '',
    customer_address_snapshot: card.customer?.address ?? null,
    // NULL on both when the customer IS the addressee, which is nearly every invoice.
    account_name_snapshot: billed.onBehalfOf ? billed.name : null,
    account_address_snapshot: billed.onBehalfOf ? billed.address : null,
    vehicle_reg_snapshot: card.vehicle?.registration ?? null,
    vehicle_desc_snapshot: [card.vehicle?.make, card.vehicle?.model].filter(Boolean).join(' ') || null,
    vehicle_vin_snapshot: card.vehicle?.vin ?? null,
    // Same resolution as the card's "Mileage in".
    vehicle_mileage_snapshot: card.odometer_in ?? card.vehicle?.mileage_at_create ?? null,
  };
}

/** The columns documentSubject needs, as a select — so a caller cannot fetch half of them. */
export const SUBJECT_SELECT = {
  odometer_in: true,
  customer: { select: { name: true, address: true, account_name: true, account_address: true } },
  vehicle: { select: { registration: true, make: true, model: true, vin: true, mileage_at_create: true } },
} as const;

/**
 * REBUILD THE SUBJECT ON A RE-ISSUE. Unlocking makes a document provisional, so the party and the
 * car are re-read from the card exactly as the lines and the advisory block already are. Returns
 * what it wrote, so the caller can tell whether a presented document actually changed.
 */
export async function rebuildDocumentSubject(
  tx: Prisma.TransactionClient, invoiceId: string, jobCardId: string,
): Promise<ReturnType<typeof documentSubject> | null> {
  // TYPED, not cast. A cast here would hide a forgotten column in the very query that supplies the
  // document's subject — which is the failure the prisma-any ratchet exists to catch, and it caught
  // this one on its first run against new code.
  const card = await tx.jobCard.findUnique({ where: { id: jobCardId }, select: SUBJECT_SELECT });
  if (!card) return null;
  const subject = documentSubject(card);
  await tx.invoice.update({ where: { id: invoiceId }, data: subject });
  return subject;
}

/** Mint a chargeable invoice AND freeze its lines in the same tx (freeze-at-issue). */
/**
 * ── WILL THIS CARD BILL WHAT IT SAYS IT WILL? ───────────────────────────────────────────────────
 * ONE predicate, three callers: the mint, the re-issue, and the on-card banner. A garage finds
 * extra work, agrees it on the phone, adds it to the estimate — and every one of those three
 * surfaces has to answer the same question with the same number, or the mechanic gets a different
 * story depending on which button he presses.
 *
 * snapshotInvoiceLines resolves to the ACCEPTED quote version whenever one exists, so anything
 * added to the estimate afterwards is not billed. That is correct — a customer is billed what they
 * agreed to — and it is silent, which is not. This is the detector; the callers decide what to say.
 *
 * ── LINES FIRST, MONEY SECOND. BOTH MUST DIFFER. ────────────────────────────────────────────────
 * Naively recomputing the live total and comparing it to the frozen gross produces false refusals,
 * and it nearly shipped one: KR60LCX has SEVEN lines identical to its accepted version and came out
 * a PENNY apart, because freezeQuoteVersion sums each line's STORED vat_amount while a recompute
 * re-derives VAT from the rate. A card with nothing wrong with it would have been blocked on Monday
 * morning over 1p.
 *
 * So: if the lines are materially identical, there is nothing to say — return before any arithmetic
 * happens. Only when the lines actually differ is the money compared, and the money is summed the
 * same way the freeze sums it (qty × unit_price, plus the stored per-line VAT) so identical inputs
 * cannot produce different outputs. A reshape that keeps the total — 1 × £112.50 becoming
 * 1.5 × £75.00, which invoice 100003195 really carries — changes the lines but not the bill, and is
 * allowed through: what harms a garage is being paid a different amount from the one on the card.
 */
export type BillingDivergence = { agreedPennies: number; livePennies: number; version: number };

const lineKey = (l: { description: unknown; qty: unknown; unit_price: unknown; vat_rate: unknown }) =>
  `${String(l.description).trim()}|${Number(l.qty)}|${Math.round(Number(l.unit_price) * 100)}|${Math.round(Number(l.vat_rate ?? 0) * 100)}`;

export async function billingDivergence(
  db: any,
  jobCardId: string,
  opts: { series?: string | null } = {},
): Promise<BillingDivergence | null> {
  // Warranty settles at £0 by construction and a historical import records a document raised
  // elsewhere; neither is expected to track the live card.
  if (opts.series && !allows(TRACKS_AGREED_QUOTE, opts.series)) return null;

  const accepted = (await db.quoteVersion.findFirst({
    where: { job_card_id: jobCardId, status: 'accepted' },
    orderBy: { version: 'desc' },
    select: {
      version: true, gross_pennies: true,
      lines: { select: { description: true, qty: true, unit_price: true, vat_rate: true } },
    },
  })) as any;
  if (!accepted) return null; // no accepted version → the snapshot already reads the live card

  const card = (await db.jobCard.findUnique({
    where: { id: jobCardId },
    select: { group_id: true, items: { select: { description: true, qty: true, unit_price: true, vat_rate: true, vat_amount: true } } },
  })) as any;
  if (!card) return null;

  const live = [...card.items].map(lineKey).sort();
  const frozen = [...accepted.lines].map(lineKey).sort();
  if (live.length === frozen.length && live.every((k: string, i: number) => k === frozen[i])) return null;

  const vat = await getTenantVat(card.group_id);
  const livePennies = card.items.reduce((sum: number, i: any) => {
    const net = Math.round(Number(i.qty) * Number(i.unit_price) * 100);
    return sum + net + (vat.registered ? Math.round(Number(i.vat_amount ?? 0) * 100) : 0);
  }, 0);
  if (livePennies === accepted.gross_pennies) return null; // reshaped, same bill

  return { agreedPennies: accepted.gross_pennies, livePennies, version: accepted.version };
}


/**
 * ── THE NARRATIVE BLOCKS, COMPUTED IN ONE PLACE ─────────────────────────────────────────────────
 * The advisory block and the work-done block, built together because they are two halves of one
 * statement about the car and must describe the same instant.
 *
 * EXTRACTED 2026-08-20, and the reason matters. These were computed inline in issueInvoiceForCard
 * and written by its single `invoice.create`, so the ONLY code path that ever produced them was
 * the original mint. An unlock-and-re-issue re-froze the LINES (snapshotInvoiceLines) and left the
 * blocks exactly as first written — so a document corrected an hour after issue kept the tyre
 * depths and the open advisories it had been wrong about, and the button reported success.
 *
 * That is the same shape as the £75 on invoice 100003203: part of the document did not move and
 * nothing said so. One function, two callers, so it cannot happen a third time by omission.
 */
export async function computeNarrativeBlocks(
  tx: Prisma.TransactionClient,
  groupId: string,
  jobCardId: string,
  /** The document's own date. Both callers pass one; optional only so a future caller has to decide
   *  rather than inherit a default — null means "judge no dates", which is the pre-2026-12-16
   *  wording exactly. */
  asOf?: Date | null,
): Promise<{ dueItemsBlock: string | null; measuredBlock: string | null; workDone: string | null; dueItemsOverdue: number[] | null }> {
  const card = (await tx.jobCard.findUnique({
    where: { id: jobCardId },
    // The two odometer columns ride along for the same reason mot_expiry does: they decide what
    // the block PRINTS, and must be read at mint with everything else it freezes.
    select: { id: true, odometer_in: true, odometer_out: true, vehicle: { select: { id: true, mot_expiry: true } } },
  })) as { id: string; odometer_in: number | null; odometer_out: number | null; vehicle: { id: string; mot_expiry: Date | null } | null } | null;
  if (!card) return { dueItemsBlock: null, measuredBlock: null, workDone: null, dueItemsOverdue: null };

  // THE LATEST READING PER CORNER for this car — the tyre condition as it stood at mint, frozen
  // with everything else. A reading taken after this invoice must not change what it printed.
  const tyreRows = card.vehicle?.id
    ? await (tx as Prisma.TransactionClient).tyreReading.findMany({
        where: { group_id: groupId, vehicle_id: card.vehicle.id as string },
        orderBy: { measured_at: 'desc' },
        select: { corner: true, depth_outer_tenths: true, depth_centre_tenths: true, depth_inner_tenths: true },
      })
    : [];
  const latestTyre = new Map<string, { corner: never; depths: { outer: number; centre: number; inner: number } }>();
  for (const r of tyreRows as Array<{ corner: string; depth_outer_tenths: number; depth_centre_tenths: number; depth_inner_tenths: number }>) {
    if (!latestTyre.has(r.corner)) {
      latestTyre.set(r.corner, { corner: r.corner as never, depths: { outer: r.depth_outer_tenths, centre: r.depth_centre_tenths, inner: r.depth_inner_tenths } });
    }
  }
  // THE LATEST BATTERY TEST for this car, frozen the same way and for the same reason: a test taken
  // after this invoice must not change what it printed.
  const batteryRow = card.vehicle?.id
    ? await (tx as Prisma.TransactionClient).batteryReading.findFirst({
        where: { group_id: groupId, vehicle_id: card.vehicle.id as string },
        orderBy: { measured_at: 'desc' },
        select: { voltage_mv: true, soc_pct: true, soh_pct: true, rated_cca: true, cca_standard: true },
      })
    : null;

  // TWO BLOCKS, TWO HEADINGS. See lib/due-items for what went wrong with one.
  // WHAT THE CAR LEFT ON, through the one function that answers it. `assumed_unchanged` is still
  // the honest comparison here: if nobody read the dash, the arrival figure is the last thing known
  // to be true, and a target already behind THAT is already behind the car whatever it did today.
  const endMiles = visitEndMileage({ odometerIn: card.odometer_in ?? null, odometerOut: card.odometer_out ?? null }).miles;
  // ── AND THE DATE THE WRITTEN DEADLINES ARE JUDGED AGAINST ──────────────────────────────────
  // The DOCUMENT's own date, passed in by the caller — the mint passes `documentDate ?? issuedAt`
  // and the re-issue passes the invoice's existing date_issued, so a document corrected in December
  // still judges its advisories as at the day it was raised. `new Date()` here would have been the
  // thing dueLabel's parameter doc warned against: a text that changes meaning with when it is
  // rebuilt. See lib/due-items::printedDueLabelParts.
  const needs = printedNeedsBlock({
    motExpiry: (card.vehicle?.mot_expiry as Date | null) ?? null,
    items: await openDueItemsForVehicle(tx, groupId, card.vehicle?.id as string | undefined),
    atMiles: endMiles,
    asOf,
  });
  const dueItemsBlock = needs.text;
  const measuredBlock = printedMeasuredBlock({
    tyreLines: printedTyreLines([...latestTyre.values()]),
    batteryLine: batteryRow
      ? printedBatteryLine({
          voltageMv: batteryRow.voltage_mv, socPct: batteryRow.soc_pct, sohPct: batteryRow.soh_pct,
          ratedCca: batteryRow.rated_cca, ccaStandard: batteryRow.cca_standard as CcaStandard | null,
        })
      : null,
  });

  const workDone = card.vehicle?.id
    ? printedWorkDoneBlock((await (tx as Prisma.TransactionClient).vehicleDueItem.findMany({
        where: { group_id: groupId, closed_job_card_id: jobCardId, closed_kind: 'fixed' },
        select: { description: true, closed_kind: true },
        orderBy: { closed_at: 'asc' },
      })).map((r) => ({ description: r.description, closedKind: r.closed_kind })))
    : null;

  return { dueItemsBlock, measuredBlock, workDone, dueItemsOverdue: needs.overdueLines };
}

/** The re-issue caller. Kept as its own name because the endpoint reads better for it. */
export async function reissueDivergence(
  db: any,
  invoice: { job_card_id: string; series: string },
): Promise<BillingDivergence | null> {
  return billingDivergence(db, invoice.job_card_id, { series: invoice.series });
}

/**
 * ── A CAR WE OWN HAS NOBODY TO INVOICE ──────────────────────────────────────────────────────────
 *
 * Guards EVERY mint entry point rather than the chargeable one, and that is the point: the warranty
 * and historical paths mint real numbers out of real sequences, so guarding only the obvious door
 * would leave two open. Same shape as refuseIfVoid, which guards eight paths for the same reason.
 *
 * A prep card's costs are already counted against the car in the stock book. Minting an invoice would
 * put a debtor on the books for a car the garage owns and count the same money twice.
 */
async function refuseIfInternalStock(tx: Prisma.TransactionClient, jobCardId: string): Promise<void> {
  const card = await tx.jobCard.findUnique({ where: { id: jobCardId }, select: { stock_item_id: true } });
  if (isInternalStock(card)) throw new Error(`IMPORT_ASSERT:${INTERNAL_STOCK_INVOICE_REFUSAL}`);
}

export async function issueInvoiceForCard(tx: Prisma.TransactionClient, jobCardId: string, groupId: string): Promise<string> {
  await refuseIfInternalStock(tx, jobCardId);
  // ── THE CARD MUST BILL WHAT IT SAYS IT BILLS ─────────────────────────────────────────────────
  // The commonest job in a garage is finding extra work mid-repair, agreeing it on the phone and
  // billing it. Before this, that ended in a silently short invoice: the extra line sat on the card
  // and the mint took the accepted version. Proved on a throwaway card — quote agreed at £120, an
  // hour added, invoice minted at £120, no warning of any kind.
  //
  // Refusing here also covers the case where somebody DID re-quote properly and the customer never
  // answered: invoice 100003195 went out at £551.26 while an unanswered £581.26 quote sat on the
  // card, and nothing said so. Both are the same question — does the card agree with what will be
  // billed — so both get the same answer from the same predicate.
  const diverged = await billingDivergence(tx, jobCardId, { series: 'chargeable' });
  if (diverged) {
    const gbp = (p: number) => `£${(p / 100).toFixed(2)}`;
    throw new Error(
      `IMPORT_ASSERT:This job now comes to ${gbp(diverged.livePennies)}, but the price the customer agreed is `
      + `${gbp(diverged.agreedPennies)}. An invoice can only bill what has been agreed. `
      + `Confirm the new price on the job card first — the panel at the top will do it in one click.`,
    );
  }

  const id = await createInvoiceRow(tx, jobCardId, groupId, 'chargeable');
  const inv = (await tx.invoice.findUnique({ where: { id }, select: { id: true, job_card_id: true, series: true, vat_registered_at_issue: true } })) as any;
  await snapshotInvoiceLines(tx, inv, { goodwill: '', noCharge: '' }); // texts unused on the chargeable branch
  return id;
}

export const NOT_A_SALE_CARD_REFUSAL =
  'This card is not selling a car, so it cannot raise a vehicle sale invoice. Link it to the stock '
  + 'item being sold first — that is a different job from raising the invoice.';

export const SALE_NOT_RECORDED_REFUSAL =
  'This car has not been recorded as sold yet. Record the disposal on the stock item first: the '
  + 'invoice states what the sale was, and there is nothing yet for it to state.';

/** A car that left by scrapping, by going back to the seller, or into the garage's own use. */
export const NOT_A_SALE_DISPOSAL_REFUSAL = (kind: DisposalKind) =>
  `This car left as "${DISPOSAL_LABELS[kind]}", which is not a sale, so there is nobody to invoice `
  + 'and no consideration to tax. If it really was sold, correct the disposal first.';

/**
 * ── THE SECOND ORIGIN: AN INVOICE FOR A CAR, NOT FOR WORK ───────────────────────────────────────
 *
 * Every other invoice on this system bills hours and parts against a job. This one bills a vehicle.
 * It is still carried by a JobCard — Invoice.job_card_id is the spine and every downstream reader
 * follows it — but the card's ORIGIN is a stock sale, marked by `sale_of_stock_item_id`.
 *
 * THE PREP REFUSAL IS UNCHANGED AND STILL RUNS FIRST. A card preparing a car we own must never mint
 * by any route, including this one. That is why the sale marker is its own column: this function
 * can be added without touching refuseIfInternalStock at all, so nobody has to reason about whether
 * the refusal should now let something through.
 *
 * THE VAT TREATMENT IS RESOLVED HERE AND FROZEN. It takes the disposal KIND and the stock item's own
 * vat_status, because either alone gives a wrong answer (lib/stock::vatPositionFor). A document that
 * inferred it later from the series would get every qualifying car wrong.
 */
export async function issueVehicleSaleInvoice(tx: Prisma.TransactionClient, jobCardId: string, groupId: string): Promise<string> {
  await refuseIfInternalStock(tx, jobCardId);

  const card = (await tx.jobCard.findUnique({
    where: { id: jobCardId }, select: { stock_item_id: true, sale_of_stock_item_id: true },
  })) as { stock_item_id: string | null; sale_of_stock_item_id: string | null } | null;
  // Unreachable while refuseIfInternalStock stands, and asserted anyway: if that refusal is ever
  // narrowed, this says which contradiction arrived rather than minting something incoherent.
  if (isPrepAndSale(card)) throw new Error(`IMPORT_ASSERT:${SALE_AND_PREP_REFUSAL}`);
  if (!isSaleCard(card)) throw new Error(`IMPORT_ASSERT:${NOT_A_SALE_CARD_REFUSAL}`);

  const item = (await tx.stockItem.findUnique({
    where: { id: card!.sale_of_stock_item_id as string },
    select: { id: true, group_id: true, vat_status: true, disposal: { select: { id: true, kind: true, disposed_at: true } } },
  })) as { id: string; group_id: string; vat_status: string; disposal: { id: string; kind: string; disposed_at: Date } | null } | null;
  // TENANT SCOPE ON THE WAY IN, not assumed from the card: the id is a plain column with no foreign
  // key yet, so nothing in the database stops it naming another tenant's car.
  if (!item || item.group_id !== groupId) throw new Error(`IMPORT_ASSERT:${NOT_A_SALE_CARD_REFUSAL}`);
  if (!item.disposal) throw new Error(`IMPORT_ASSERT:${SALE_NOT_RECORDED_REFUSAL}`);
  const kind = item.disposal.kind as DisposalKind;
  if (!hasSalePrice(kind)) throw new Error(`IMPORT_ASSERT:${NOT_A_SALE_DISPOSAL_REFUSAL(kind)}`);

  const vatPosition = vatPositionFor(kind, item.vat_status as VatStatus);
  // DATED BY THE DISPOSAL — read from it here, not handed in by the caller, so there is one source for the
  // sale's date and nothing that could pass a second one.
  const id = await createInvoiceRow(tx, jobCardId, groupId, 'vehicle_sale', {
    vat_position: vatPosition,
    stock_disposal_id: item.disposal.id,
  }, item.disposal.disposed_at);
  // TYPED, not `as any`: the cast is where the compiler stops noticing a forgotten select, and this
  // row is handed straight to the freeze.
  const inv = await tx.invoice.findUnique({
    where: { id }, select: { id: true, job_card_id: true, series: true, vat_registered_at_issue: true },
  }) as { id: string; job_card_id: string; series: string; vat_registered_at_issue: boolean };
  await snapshotInvoiceLines(tx, inv, { goodwill: '', noCharge: '' });
  return id;
}

/**
 * Record an invoice issued under a PREVIOUS system. Draws from the historical counter — the
 * chargeable series is never touched — and freezes the lines exactly like any other issue, because
 * the frozen snapshot IS the ledger everywhere downstream.
 */
export async function issueHistoricalInvoiceForCard(tx: Prisma.TransactionClient, jobCardId: string, groupId: string): Promise<string> {
  await refuseIfInternalStock(tx, jobCardId);
  const id = await createInvoiceRow(tx, jobCardId, groupId, 'historical');
  const inv = (await tx.invoice.findUnique({ where: { id }, select: { id: true, job_card_id: true, series: true, vat_registered_at_issue: true } })) as any;
  await snapshotInvoiceLines(tx, inv, { goodwill: '', noCharge: '' });
  return id;
}

/** Mint a warranty invoice, freeze the goodwill shape, and land TERMINAL at `settled` — all one tx. */
export async function issueWarrantyInvoiceForCard(tx: Prisma.TransactionClient, jobCardId: string, groupId: string, warrantyTexts: { goodwill: string; noCharge: string }): Promise<string> {
  await refuseIfInternalStock(tx, jobCardId);
  const id = await createInvoiceRow(tx, jobCardId, groupId, 'warranty');
  const inv = (await tx.invoice.findUnique({ where: { id }, select: { id: true, job_card_id: true, series: true, vat_registered_at_issue: true } })) as any;
  await snapshotInvoiceLines(tx, inv, warrantyTexts);
  await tx.invoice.update({ where: { id }, data: { status: 'settled' as any } }); // £0, closed — never AR, never paid
  return id;
}

/**
 * THE freeze — copy the card's items into InvoiceLine with the frozen classification
 * (item_type + labour_outsourced). Fires at ISSUE, at RE-ISSUE after an ADMIN unlock, and
 * (idempotently) at re-pay. Chargeable → snapshot with VAT gated by registration AT ISSUE.
 * Warranty (ruling 2026-07-12, supersedes "never itemised") → the real lines at NET retail plus
 * ONE goodwill line zeroing the total (lines sum to £0 — any consumer summing warranty lines
 * still gets zero; NO VAT on any warranty line). Empty card → the legacy single £0 line.
 * `warrantyTexts` are resolved by the caller (site-locale i18n) — this chokepoint doesn't reach
 * into translation files. `freezeVehicleFacts` is TRUE only on the mark-paid path — money
 * freezes at issue, identity facts freeze at paid (the deliberate asymmetry, see invoice-doc).
 */
export async function snapshotInvoiceLines(
  tx: Prisma.TransactionClient,
  invoice: { id: string; job_card_id: string; series: 'chargeable' | 'warranty' | string; vat_registered_at_issue: boolean },
  warrantyTexts: { goodwill: string; noCharge: string },
  opts: { freezeVehicleFacts?: boolean } = {},
): Promise<void> {
  await tx.invoiceLine.deleteMany({ where: { invoice_id: invoice.id } }); // idempotent re-freeze

  // VEHICLE-FACT RE-SNAPSHOT — the DELIBERATE ASYMMETRY (do not "tidy" to match the line freeze):
  // money freezes at ISSUE; identity facts (reg/VIN/mileage) stay LIVE-read while issued and
  // freeze ONLY on the mark-paid path (freezeVehicleFacts: true). Company / customer identity
  // stays issue-snapshotted (different concern).
  if (opts.freezeVehicleFacts) {
    const cardNow = (await tx.jobCard.findUnique({
      where: { id: invoice.job_card_id },
      select: { odometer_in: true, vehicle: { select: { registration: true, vin: true, mileage_at_create: true } } },
    })) as any;
    if (cardNow) {
      await tx.invoice.update({
        where: { id: invoice.id },
        data: {
          vehicle_reg_snapshot: cardNow.vehicle?.registration ?? null,
          vehicle_vin_snapshot: cardNow.vehicle?.vin ?? null,
          vehicle_mileage_snapshot: cardNow.odometer_in ?? cardNow.vehicle?.mileage_at_create ?? null,
        },
      });
    }
  }

  if (invoice.series === 'warranty') {
    const wItems = (await tx.jobCardItem.findMany({
      where: { job_card_id: invoice.job_card_id },
      select: { item_type: true, description: true, qty: true, unit_price: true, unit_cost: true, catalogue_item_id: true, labour_hours: true, labour_outsourced: true },
      orderBy: { created_at: 'asc' },
    })) as any[];
    const valuePennies = wItems.reduce((a, it) => a + Math.round(Number(it.qty) * Number(it.unit_price) * 100), 0);
    if (!wItems.length || valuePennies <= 0) {
      // Nothing valued on the card — the legacy single no-charge line (part-class: no hours, no drag).
      await tx.invoiceLine.create({
        data: {
          invoice_id: invoice.id, description: warrantyTexts.noCharge,
          qty: new Prisma.Decimal(1), unit_price: new Prisma.Decimal(0), vat_rate: new Prisma.Decimal(0),
          line_vat: new Prisma.Decimal(0), line_total: new Prisma.Decimal(0), unit_cost: new Prisma.Decimal(0),
          item_type: 'part' as any, labour_outsourced: false, position: 0,
        },
      });
      return;
    }
    // Real lines at NET retail (vat 0 on every line), then the goodwill line for −the full value:
    // the frozen lines sum to £0 by construction. The goodwill line is PART-CLASS with zero cost
    // (NEVER labour — the hours grain reads qty as hours on labour lines; classifying it labour
    // would silently add 1h of rework per warranty invoice).
    await tx.invoiceLine.createMany({
      data: [
        ...wItems.map((it, i) => ({
          invoice_id: invoice.id,
          description: it.description,
          qty: it.qty,
          unit_price: it.unit_price,
          vat_rate: new Prisma.Decimal(0),
          line_vat: new Prisma.Decimal(0),
          line_total: new Prisma.Decimal((Number(it.qty) * Number(it.unit_price)).toFixed(2)),
          unit_cost: it.unit_cost,
          catalogue_item_id: it.catalogue_item_id,
          labour_hours: it.labour_hours, // the rework-hours grain freezes with everything else
          item_type: it.item_type, labour_outsourced: !!it.labour_outsourced, // frozen classification
          position: i,
        })),
        {
          invoice_id: invoice.id,
          description: warrantyTexts.goodwill,
          qty: new Prisma.Decimal(1),
          unit_price: new Prisma.Decimal((-valuePennies / 100).toFixed(2)),
          vat_rate: new Prisma.Decimal(0),
          line_vat: new Prisma.Decimal(0),
          line_total: new Prisma.Decimal((-valuePennies / 100).toFixed(2)),
          unit_cost: new Prisma.Decimal(0),
          item_type: 'part' as any, labour_outsourced: false, // ASSERTION 1 class: no hours, no drag
          position: wItems.length,
        },
      ],
    });
    return;
  }

  const registered = !!invoice.vat_registered_at_issue;

  // ── ACCEPTED-QUOTE INHERITANCE (slice-2b) ───────────────────────────────────────────────────────
  // If the customer ACCEPTED a quote, the invoice is built from THAT frozen version — a straight
  // COLUMN COPY with no arithmetic in between, so what they were billed is byte-identical to what
  // they agreed to. Editing the estimate afterwards cannot change it: the accepted version is never
  // superseded (lib/quote-version), so this branch keeps resolving to the agreed rows.
  //
  // NO ACCEPTED VERSION → fall through to the live JobCardItem path below, UNCHANGED. Every card
  // that never used the quote flow — which is every historical card — behaves exactly as before.
  const accepted = (await tx.quoteVersion.findFirst({
    where: { job_card_id: invoice.job_card_id, status: 'accepted' },
    orderBy: { version: 'desc' },
    select: {
      id: true, version: true,
      lines: {
        orderBy: { position: 'asc' },
        select: {
          position: true, item_type: true, description: true, qty: true, unit_price: true,
          vat_rate: true, line_vat: true, line_total: true, unit_cost: true,
          labour_hours: true, labour_outsourced: true,
        },
      },
    },
  })) as any;

  if (accepted?.lines?.length) {
    await tx.invoiceLine.createMany({
      data: accepted.lines.map((l: any) => ({
        invoice_id: invoice.id,
        description: l.description,
        qty: l.qty,
        unit_price: l.unit_price,
        // The version froze VAT at SEND under the same registration gate the invoice applies at
        // issue. Re-gate here so a tenant who deregistered between send and issue cannot emit VAT.
        vat_rate: registered ? l.vat_rate : new Prisma.Decimal(0),
        line_vat: registered ? l.line_vat : new Prisma.Decimal(0),
        line_total: l.line_total, // copied, never recomputed
        unit_cost: l.unit_cost,
        catalogue_item_id: null, // the frozen line is the record; the product link is not re-resolved
        labour_hours: l.labour_hours,
        item_type: l.item_type,
        labour_outsourced: !!l.labour_outsourced,
        position: l.position,
      })),
    });
    return;
  }

  const items = (await tx.jobCardItem.findMany({
    where: { job_card_id: invoice.job_card_id },
    select: { item_type: true, description: true, qty: true, unit_price: true, unit_cost: true, vat_rate: true, vat_amount: true, catalogue_item_id: true, labour_hours: true, labour_outsourced: true },
    // ── POSITION FIRST, created_at ONLY AS THE FALLBACK ────────────────────────────────────────
    // ONE query, no sorting in code. `nulls: 'last'` is stated rather than left to Postgres's ASC
    // default, because the whole defect being fixed here was an ordering nobody had written down.
    //
    // A card is all-null (written before JobCardItem.position existed) or all-set (written since),
    // never mixed — a save rewrites every line together. So the first key orders new cards by what
    // the estimator arranged, and collapses to a no-op on old ones, where created_at then produces
    // exactly the ordering those cards have always had.
    orderBy: [{ position: { sort: 'asc', nulls: 'last' } }, { created_at: 'asc' }],
  })) as any[];
  if (!items.length) return;

  await tx.invoiceLine.createMany({
    data: items.map((it, i) => {
      const net = Number(it.qty) * Number(it.unit_price);
      return {
        invoice_id: invoice.id,
        description: it.description,
        qty: it.qty,
        unit_price: it.unit_price,
        vat_rate: registered ? it.vat_rate : new Prisma.Decimal(0),
        line_vat: registered ? it.vat_amount : new Prisma.Decimal(0),
        line_total: new Prisma.Decimal(net.toFixed(2)),
        unit_cost: it.unit_cost,
        catalogue_item_id: it.catalogue_item_id,
        labour_hours: it.labour_hours, // freeze the charged-hours grain with everything else
        item_type: it.item_type, labour_outsourced: !!it.labour_outsourced, // frozen classification
        position: i,
      };
    }),
  });
  /**
   * NO IMPORT ASSERTION HERE — deliberately removed 2026-07-20 (it lived here briefly).
   *
   * The assertion belongs to the MACHINE write paths (import commit and re-commit), where it catches
   * the importer freezing a bad parse — which is what it did this morning, on seven invoices. It does
   * NOT belong on the re-freeze that mark-paid performs, because by then the invoice is in the
   * ledger and an ADMIN'S EDIT IS THE SOURCE OF TRUTH, as it is in Xero. Blocking there made a
   * corrected invoice unfreezable and would have forced a second source of truth (re-baselining the
   * staged figures) to work around it.
   *
   * What still holds a correction to account is the AUDIT: unlocking a frozen invoice, re-issuing it
   * and changing a cost are each recorded with actor and before/after, so an edit to a frozen
   * invoice is never silent — it is simply not refused.
   */

}
