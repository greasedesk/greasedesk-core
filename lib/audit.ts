/**
 * File: lib/audit.ts
 * THE single place a job-card audit event is recorded. Called INSIDE the same transaction as the
 * mutation it describes (status change, stage tick, accept+booking, invoice mint/pay) so an audit
 * row can never diverge from — or outlive a rolled-back — change.
 *
 * Taxonomy is deliberately small: actor (user_id) + action (stable key) + timestamp (created_at) +
 * optional diff_json. Action keys are translated for display via jobcard:audit.<action> — never
 * shown raw. The AuditLog model predates this; nothing wrote to it before this slice, so a card's
 * trail necessarily starts empty and fills going forward.
 */
import type { Prisma } from '@prisma/client';
import { redactDeep } from '@/lib/redact';

/**
 * EVERY diff_json goes through here. Not a convenience — the four writers below are four chances to
 * forget, and a fifth writer added later is a fifth. Putting the redaction in the shared expression
 * means a new writer inherits it by writing the same line as its siblings, and `audit-redaction-gate`
 * asserts no `diff_json:` in this file is built any other way.
 *
 * The V5C reference is what this protects: a logbook number transfers keepership, so it must not sit
 * in a trail a colleague can read. See lib/redact for why a key blacklist is the shape here.
 */
const diffJson = (diff: unknown): Prisma.InputJsonValue | undefined =>
  diff === undefined || diff === null ? undefined : (redactDeep(diff) as Prisma.InputJsonValue);

export type AuditAction =
  | `status.${string}`      // status.accepted, status.invoiced, status.paid, status.declined, …
  | `stage.${string}`       // stage.intake.done / stage.intake.undone, …
  // RETIRED 2026-08-05, RETAINED FOR HISTORY. No longer written: acceptance is one action
  // (`quote.accepted`, with `via` in the diff) through lib/quote-acceptance. The existing rows are
  // the ONLY dated evidence for the acceptances that predate that file, so any reader looking
  // further back than 2026-08-05 must take the UNION of accept.booked, quote.accepted_verbal and
  // quote.accepted. AuditLog is append-only; these are never deleted.
  | 'accept.booked'
  | 'booking.placed'     // the DIARY placement made by accept-and-book — the acceptance is its own row
  | 'booking.moved'
  | 'booking.removed'
  | 'owner.edited'
  | 'vehicle.edited'
  // DVSA moved a car's MOT date, through the per-row check on the marketing list. Its OWN action
  // rather than vehicle.edited: nobody edited anything, and a trail that says a human did would
  // send the next reader looking for a person who does not exist.
  // THE DIAGNOSTIC SCAN, CONFIRMED — and its correction. Two actions rather than one with a flag,
  // because AuditLog is append-only and a mis-tap must leave both events readable: the tick
  // happened, and so did the undo. Same pair as intake.nothing_found / nothing_found_cleared.
  // The tenant's marketing settings changed — which cars the call board offers and for how long a
  // snooze holds. Its own action because it changes what a WHOLE BOARD shows, and the next person
  // wondering why a stack emptied should find the answer rather than infer it.
  | 'settings.marketing'
  | 'settings.leave'              // the tenant's carry-over policy: maximum days + expiry months
  | 'leave.carried_over'          // unused leave moved into the next leave year (one row per person)
  | 'leave.carryover_overridden'  // ADMIN carried MORE than the cap — reason mandatory, in the diff
  | 'leave.carryover_corrected'   // a carried figure changed after the fact; diff carries from/to/reason
  | 'leave.carryover_lapsed'      // the deadline passed with days unused (system actor, the sweep)
  | 'intake.diag_scan'
  | 'intake.diag_scan_cleared'
  | 'vehicle.mot_refresh'
  // The BULK sweep (scripts/dvsa-backfill), one row per car DVSA answered for — including the
  // cars where nothing moved, which is 225 of 227 on TMBS. That is the deliberate difference from
  // vehicle.mot_refresh, which audits only the CHANGE because mot_checked_at already holds the
  // "we looked" fact. It does not hold it for long: the column carries only the LATEST check, so
  // the next sweep overwrites the evidence that this one ever ran. A confirmation is the sweep's
  // main product and the only place its history can live is here. No row for a miss — a car DVSA
  // has no record of yields no fact about that car, and userId is null because no human pressed
  // anything.
  | 'vehicle.mot_swept'
  // An MOT reminder actually went to a customer, from the marketing list. Distinct from the
  // Contacted button, which records that a human did something we did not do.
  | 'marketing.sent'
  | 'comeback.marked'       // marked as warranty/comeback (zero-revenue)
  | 'comeback.cleared'      // comeback flag removed
  | 'hold.placed'           // car held on its bay open-endedly (awaiting parts); diff carries heldSince
  | 'hold.released'         // the bay given back; diff carries the heldSince it ended
  | 'stock_prep.linked'     // card marked as preparing a car WE OWN — bills nobody, costs the stock item
  | 'stock_prep.unlinked'   // back to an ordinary customer card, and invoiceable again
  | 'stock.sold'            // a car sold out of stock: disposal, ownership to the buyer, sale card and invoice, one transaction
  | 'stock.boundary_declared'      // "every car sale from today is invoiced here" — stamps Group.car_sales_invoiced_from, once
  | 'stock.boundary_moved_earlier' // the declaration narrowed; never later
  | 'stock.car_facts_edited'   // VIN/colour (+ their paperwork ticks) corrected — allowed after disposal
  | 'stock.purchase_edited'    // seller/purchase reference (+ ticks) corrected — refused after disposal
  | 'stock.item_deleted'       // a stock record removed outright — NO product path does this; a
                               // deliberate data correction, named so the trail does not go quiet
  | 'data.orphan_cleared'      // a reference whose target no longer exists, cleared by hand. NO
                               // product path writes this either: it is the cleanup a repair script
                               // should have done, recorded so the next FK audit knows what it was
  | 'stock.recorded_historical' // a car sold BEFORE car sales were invoiced here: stock item, costs, buyer and a disposal marked recorded-not-invoiced; nothing minted
  | 'invoice.minted'
  // DVSA moved the expiry between the card being looked at and the document being frozen. Only
  // written when it actually CHANGED — "DVSA agrees with what we hold" is the common case and
  // needs no row. Distinct from vehicle.mot_refresh, which is somebody pressing the button.
  | 'invoice.mot_refreshed'
  | 'invoice.warranty_minted' // comeback £0 invoice from the warranty series
  | 'invoice.vin_skipped'     // minted without a VIN on the card (pre-mint backstop skip)
  | 'invoice.mileage_skipped' // minted without a mileage on the card
  | 'invoice.paid'            // attested paid → paid_pending (clearance window starts)
  | 'invoice.paid_unmarked'   // silent revert during the window (manager/admin) — nothing was sent
  | 'invoice.paid_confirmed'  // clearance window elapsed → confirmed by the cron (system actor)
  // A card payment that did NOT clear the balance. A distinct fact, not a lesser `invoice.paid`:
  // the document stays open, no receipt goes out, and the trail must not imply otherwise.
  | 'invoice.part_paid'
  | 'invoice.unlocked'      // ADMIN-only escape hatch: frozen (issued/paid/settled) → unlocked for corrections
  | 'invoice.reissued'      // ADMIN re-freeze after an unlock: corrected lines snapshot + re-lock (warranty → settled)
  | 'invoice.voided'        // ADMIN retires a document issued in error; number + frozen lines RETAINED (VATREC5010)
  | 'invoice.addressee_corrected' // ADMIN re-addresses an unlocked invoice (four snapshot columns only; never the money)
  | 'historical.recorded'    // an invoice issued under a PREVIOUS system, recorded (never minted chargeable)
  | 'invoice.void_reason_amended' // ADMIN improves the wording; APPEND-ONLY — the original survives in the log
  | 'invoice.lines_classified' // one-off 2026-07-12: item_type/labour_outsourced backfilled onto existing frozen lines
  | 'invoice.warranty_settled_backfilled' // one-off 2026-07-12: W-series frozen (goodwill shape) + settled
  | 'invoice.renumbered'    // deliberate ledger correction of the rendered number (one-off, admin-approved)
  | 'invoice.date_paid_edited' // the document's paid-date corrected (manager/admin)
  | 'invoice.date_issued_edited' // the document's issue/billing date corrected (manager/admin)
  | 'invoice.date_issued_backfilled' // one-off: issue-date added after minting (approved correction)
  | 'invoice.date_paid_backfilled' // one-off: paid-date set to the work-done date (approved correction)
  | 'card.hours_backfilled'   // one-off: labour_hours populated onto existing lines from current service definitions
  | 'invoice.sent'          // emailed to the customer (PDF attached)
  // ── REFUNDS: TWO FACTS, TWO RECORDS ──────────────────────────────────────────────────────────
  // `refund.requested` is a PERSON at the garage asking, and carries their user_id. The money
  // actually moving is the webhook's to record, on the Refund row, with no user_id — because
  // Stripe's dashboard and a chargeback produce that same movement with nobody of ours involved.
  // Collapsing them would make "who refunded this?" unanswerable for two of the three origins.
  // A job the car needs that nobody is doing today — found at intake, and closed when done or
  // dismissed. Keyed on the VehicleDueItem (entity/entityId), because the finding outlives the card.
  // Intake prompts (lib/intake-items): the affirmative, its undo, and a skip. A skip is an EVENT
  // and lives only here — it must not outlive the gap it describes.
  | 'intake.nothing_found'
  | 'intake.nothing_found_cleared'
  | 'intake.item_skipped'
  // The dipstick reading, whatever it was. A healthy level is a RECORD, not an absence — the same
  // argument as intake.nothing_found, and the reason the checklist item can be satisfied at all.
  | 'intake.oil_level'
  // The offer on the Intake tab, answered. Two routes to the same answer: "No thanks", or turning
  // off the last remaining prompt — both mean the garage has decided, and both are recorded so a
  // support question about a vanished banner has an answer.
  | 'intake.offer_dismissed'
  // The service computer, transcribed. One event per save, whatever moved.
  | 'service_schedule.recorded'
  // What a garage did about a car on a marketing list. Keyed on the VEHICLE, not a job card — the
  // car is due whether or not it has ever been booked in.
  | 'marketing.contact_recorded'
  // MEASUREMENTS taken in the bay. Recorded as their own actions rather than folded into
  // due_item.found: the finding is a conclusion and these are the evidence it was drawn from, so
  // "what did the tester actually say" stays answerable after somebody edits the description.
  | 'tyres.recorded'
  | 'battery.recorded'
  | 'intake_report.sent'
  // The CUSTOMER's own tap on an intake report — attributed to the magic link, never to a user.
  | 'due_item.customer_answered'
  // The GARAGE writing down what the customer said, usually on the phone. A SEPARATE action from
  // the tap above, and deliberately so: DueItemCustomerAnswer is the customer's own record and a
  // garage-entered answer must never be written there — it would make AnswerDivergence compare a
  // garage entry against itself and always report `diverged: false`, losing "they tapped no, then
  // rang and changed their mind", which is the one thing that type exists to surface. The item
  // carries the working answer; this log carries who said so and when.
  | 'due_item.garage_answered'
  | 'due_item.found'
  | 'due_item.closed'
  | 'refund.requested'
  // The application fee returned by a route other than settleApplicationFeeRefund — a human in the
  // Stripe dashboard. Recorded so the value on the row is right AND its provenance is explicit.
  | 'invoice.fee_refund_recorded'
  | 'quote.cost_entered' // a parts cost typed on the quote line (ruling 2026-07-20): { line, from, to, via, meaning }
  | 'quote.sent'         // a frozen QuoteVersion went to the customer: { version, lines, emailed, sentTo }
  | 'quote.superseded'   // the estimate was MATERIALLY edited while a quote was out — old version + link killed: { superseded }
  | 'quote.revised_after_agreement' // estimate changed AFTER the customer agreed — unsent revision minted for the garage to confirm: { version, grossPennies, sent:false }
  | 'quote.edit_immaterial' // an estimate write reproduced the live version's customer-visible figures — quote LEFT LIVE: { version }
  | 'quote.accepted'     // THE acceptance action, every door: { via:'link'|'counter'|'booked',
                         // attested, versionId, version, grossPennies, frozenVersion, from, at }.
                         // `attested` false = garage-recorded; only via:'link' carries ip/user-agent.
  | 'quote.agreed_version' // ADMIN recorded that a LATER version was agreed on a card already invoiced
                           // against an earlier one: { versionId, version, grossPennies,
                           // attested:false, cardStatusUnchanged:true, at }. NOT an acceptance of the
                           // CARD — deliberately outside ACCEPTANCE_ACTIONS so quotes-metrics never
                           // dates a second acceptance from it. Always garage-recorded.
  | 'quote.declined'     // CUSTOMER declined, via magic link: { version, grossPennies, at, ip, userAgent }
  | 'quote.preview_seen'  // the customer view was RENDERED for this exact draft — { fingerprint }.
                         // Its absence, or a draft that has moved since, is what refuses a send.
  | 'quote.link_revoked' // the customer's live link was killed outside the send path — { reason, links }.
                         // Written where the revocation is the POINT rather than a side effect of a
                         // supersede: a garage decline, or a one-off repair of one that was missed.
  | 'quote.accepted_verbal' // RETIRED 2026-08-05, RETAINED FOR HISTORY — see accept.booked above.
                            // Superseded by quote.accepted with via:'counter', attested:false.
  // THE FIRST ENTRY WRITTEN BY SOMEBODY OUTSIDE THE BUSINESS. An operator extended this tenant's
  // trial from the Engine Room, which changes when their card is charged — so it belongs on THEIR
  // ledger as well as ours, with user_id null because nobody inside did it. Ten other operator
  // writes still owe the same row; see pages/api/superadmin/tenant-phone-exempt.
  | 'billing.trial_extended'
  // Whether this tenant is billed at all changed, and they are entitled to know from their own
  // ledger. SET is always an operator; CLEARED may be the platform reconciling a decision that a
  // live subscription overtook — user_id is null either way, because nobody INSIDE did it.
  | 'billing.free_flag_set'
  | 'billing.free_flag_cleared'
  // A standing cost carried across from the retired Overhead register. Recorded because the carry
  // BAKES IN AN ASSUMPTION: the old register held no dates, so active_from is the reporting anchor
  // and the rate at that date is today's figure, inferred rather than known. Nothing else records
  // that, and six months from now the Cost row looks like a fact somebody entered.
  | 'cost.migrated_from_overhead'
  // A figure was recorded against ONE month of a standing cost — the actual bill, or the estimate
  // confirmed as correct. It was the unrecorded path to changing a closed month: edited_by sat on
  // the row and nothing else said it had happened.
  | 'cost.instance_recorded'
  // A whole cost's fallen-due months confirmed at their estimates in one act. ONE row, not one per
  // month: the act is "I checked these against the bills", and the per-month state is already on
  // the instances. Carries the count, the range and the total.
  | 'cost.instances_confirmed'
  // A confirmation WITHDRAWN — the months go back to being estimates and the regeneration lock is
  // released with them. Written when a confirmation was made in error; the row carries every
  // cleared month so what it undid is recoverable from the row alone.
  | 'cost.instances_unconfirmed'
  // A dated rate removed. A rate says "the price changed from this month", so one recorded for a
  // change that did not happen is a false fact about the business, not a spare row.
  | 'cost.rate_removed'
  | 'billing.country_not_sent'  // the Stripe customer could not be created, so Checkout guessed
                                // the country instead of being told: { intendedCountry, detail, stripeCode }
  | 'billing.country_mismatch'  // Stripe's customer country disagrees with Group.country_code.
                                // Decides the TAX REGIME once automatic_tax is on, so it is
                                // recorded, not logged: { groupCountry, stripeCountry, via }
  | 'billing.plan_changed'       // the garage switched between monthly and annual DURING the trial.
                                 // Recorded, not logged: it changes what they will be charged and
                                 // by how much: { to, amountPennies, trialEnd }
  | 'billing.plan_change_failed' // Stripe refused the switch. The garage saw a plan they did not
                                 // get, so the attempt is evidence: { wanted, detail }
  // ── THE LAST FOURTEEN DAYS. A paid annual garage choosing monthly AT RENEWAL, held as a Stripe
  // subscription schedule. All five are recorded rather than logged: each one is a decision about
  // next year's price, taken fourteen days before it takes effect, and the garage may well ask us
  // in between what it asked for and when.
  | 'billing.plan_hold_set'      // monthly held for the renewal date: { to, effectiveAt, scheduleId, sites }
  | 'billing.plan_hold_released' // changed their mind before renewal; the schedule let go: { scheduleId, renewalAt }
  | 'billing.plan_hold_refused'  // the paid year's phase carries a field we cannot echo back, so
                                 // nothing was changed. Names the fields: { unknownFields, scheduleId }
  | 'billing.plan_hold_failed'   // Stripe refused the schedule update: { detail, scheduleId }
  | 'billing.quantity_sync_blocked' // a site was added or removed while a move to monthly was held
                                 // for renewal, so the subscription is managed by a schedule and
                                 // the quantity could not be re-rated. The garage is billed for
                                 // the OLD count until the hold ends: { billedQuantity,
                                 // actualSites, scheduleId }
  | 'billing.plan_hold_damaged'  // THE LOUD ONE: the paid year's phase came back different from the
                                 // subscription that went in. No repair was attempted — see
                                 // lib/plan-hold: { differences, scheduleId, subscriptionId }
  | 'checkout.failed'     // Stripe refused to create a Checkout session. Carries Stripe's own
                         // message, code and REQUEST ID — without these the 502 is undiagnosable
                         // from outside: { detail, stripeCode, requestId, quantity, currency }
  | 'catalogue.deleted'  // a price-list entry was REMOVED — only ever possible when nothing had
                         // used it (lib/catalogue-retire). SELF-DESCRIBING: after this the item is
                         // gone and this row is the only record it existed:
                         // { code, name, itemType, active, jobLines, promoTargets }
  | 'catalogue.retired'  // active flipped — history untouched, gone from the estimate picker
  // ── CATALOGUE SETS: a named group of products, and the shape it offers them in ──────────────
  // Worth auditing even though no money moves: the SHAPE decides whether taking one item excludes
  // the others, so a re-shape silently changes what every future quote built from the set offers.
  | 'catalogue_set.created'  // { name, shape }
  | 'catalogue_set.updated'  // { name, shape, members } — members is the COUNT, null when the
                             // write did not touch membership at all (absent ≠ emptied)
  | 'catalogue_set.deleted'  // { name } — SELF-DESCRIBING: the set is gone and the memberships
                             // went with it; the products themselves are untouched
  // ── CLOSED WITHOUT A BILL ───────────────────────────────────────────────────────────────────
  // EVERY cycle, not just the last: a card can be closed, reopened and closed again, and what will
  // be counted later is the cycles. This is why JobCard carries no reopened_at/by pair — a single
  // column would have remembered one closure and silently overwritten the rest.
  | 'jobcard.no_charge_closed'    // { reason, priorStatus } — SELF-DESCRIBING, so the row still
                                  // explains itself after the card is reopened and the columns move
  | 'jobcard.no_charge_reopened'  // { restoredTo, reason } — the reason it HAD been closed under
  | 'card.duplicated'    // created by copying a source card's estimate — SELF-DESCRIBING: the diff
                         // carries { source_card_id, source_registration, ... } so the row stays
                         // searchable even after the duplicated_from edge is SetNull'd by a purge
  | 'video.uploaded';       // landing receipt: verified {key, size} via server-side HeadObject at commit
  // NB: video.upload_error was REMOVED (2026-07-14) — technical failures live in UploadTelemetry,
  // never the business audit trail. The audit trail carries business events only. Nothing technical.

/**
 * Actions recorded against a USER rather than a job card (entity: 'user'). Separate union because
 * the entity differs — same AuditLog table, same taxonomy, different subject.
 */
/** Batch-level import events (entity: 'import_batch'). The job-card trail records what happened to
 *  a CARD; this records what happened to the BATCH — who uploaded it, what was ingested, what was
 *  committed or skipped and why. Without it "where did that invoice go?" has no answer. */
export type ImportAuditAction =
  | 'import.batch_created'
  | 'import.ingested'      // { count, reconciled, failed }
  | 'import.committed'     // { external_ref, invoice_number, job_card_id }
  | 'import.skipped'       // { external_ref, reason }
  | 'import.batch_closed'   // { committed, skipped, total }
  // SPLIT events. A split re-expresses a printed line, so losing one silently loses the operator's
  // reasoning about what the money was. 100002293's split vanished with nothing to attribute it to
  // because these did not exist; the child shape is recorded so a lost split can be reconstructed.
  | 'import.split_created'  // { external_ref, line, parentAmount, children[], appliedTo }
  | 'import.split_replaced' // as created, plus previous[]
  | 'import.split_cleared'  // { external_ref, line, previous[], removed }
  // A LINE DECLARATION: which section a line sits in, i.e. whether it is asked for a cost or for
  // hours. Batch-wide and one click away, so it is recorded like any other money-shaping decision.
  | 'import.line_declared'  // { external_ref, line, from, to, via, alsoAppliedTo }
  // THE UNWIND: an already-committed imported invoice rebuilt from staging through the fixed path
  // and re-frozen against its source document. Records what was written vs what the document
  // printed, and that no number was drawn.
  | 'import.recommitted';  // { external_ref, invoice_number, sequence_value, written, printed, … }

/** Thread events (entity: 'message_thread'). A PERSON deciding to contact a customer is a distinct
 *  act from the system emitting a quote or a receipt — the system's sends are recorded in
 *  NotificationLog and nowhere else, deliberately. This records the decision, not the delivery. */
export type ThreadAuditAction =
  | 'message.sent_by_staff';  // { channel, recipient, chars, notificationId, status }

export type UserAuditAction =
  | 'user.sessions_revoked'  // ADMIN signed this user out of every device (stolen-phone case)
  | 'user.deactivated'       // ADMIN suspended the account: login blocked + sessions killed
  | 'user.reactivated'       // ADMIN restored a suspended account
  | 'user.email_changed'     // user changed their own LOGIN email (from/to in diff) — a credential change
  // ── TENANT 2FA. Only the transitions that CHANGE the protection are audited: beginning an
  // enrolment flips nothing (enabled stays false and the row is overwritable), so it writes no row.
  | 'user.2fa_enrolled'      // the user confirmed a live code — 2FA is now ON for their account
  | 'user.2fa_disabled'      // the user turned it off themselves (password + a live code)
  | 'user.2fa_reset'         // an ADMIN reset it — DISABLES, never enables. Lost-device recovery only.
  // ── PHONE. CLEARED, never set and never re-pointed. An admin who could aim a colleague's
  // verification at a handset they control would hold that account — which is exactly why the
  // number lives on the enrolment row and not on the editable profile. The commonest real reason
  // is a change of ownership: the previous owner's handset must stop being the recovery contact.
  | 'user.phone_cleared';

/**
 * Same table, same discipline, subject = a USER. Sibling of writeAudit rather than a second audit
 * path: everything still lands in AuditLog through lib/audit, so there is one place to read a trail
 * from. actorUserId is WHO DID IT; targetUserId is WHO IT HAPPENED TO — for an admin acting on
 * someone else these differ, and conflating them would make the trail useless.
 */
export async function writeUserAudit(
  tx: Prisma.TransactionClient,
  args: { groupId: string; actorUserId?: string | null; targetUserId: string; action: UserAuditAction; diff?: unknown },
): Promise<void> {
  await tx.auditLog.create({
    data: {
      group_id: args.groupId,
      user_id: args.actorUserId ?? null,
      entity: 'user',
      entity_id: args.targetUserId,
      action: args.action,
      diff_json: diffJson(args.diff),
    },
  });
}

/** Same table, same discipline, subject = a MESSAGE THREAD. Sibling of writeAudit/writeUserAudit —
 *  everything still lands in AuditLog through lib/audit, so a trail is read from one place. */
export async function writeThreadAudit(
  tx: Prisma.TransactionClient,
  args: { groupId: string; actorUserId?: string | null; threadId: string; action: ThreadAuditAction; diff?: unknown },
): Promise<void> {
  await tx.auditLog.create({
    data: {
      group_id: args.groupId,
      user_id: args.actorUserId ?? null,
      entity: 'message_thread',
      entity_id: args.threadId,
      action: args.action,
      diff_json: diffJson(args.diff),
    },
  });
}

/** Same table, same discipline, subject = an IMPORT BATCH. Sibling of writeAudit/writeUserAudit
 *  rather than a third audit path: everything still lands in AuditLog through lib/audit. */
export async function writeImportAudit(
  tx: Prisma.TransactionClient,
  args: { groupId: string; actorUserId?: string | null; batchId: string; action: ImportAuditAction; diff?: unknown },
): Promise<void> {
  await tx.auditLog.create({
    data: {
      group_id: args.groupId,
      user_id: args.actorUserId ?? null,
      entity: 'import_batch',
      entity_id: args.batchId,
      action: args.action,
      diff_json: diffJson(args.diff),
    },
  });
}

/**
 * Most audit rows are about a JOB CARD, which is why `jobCardId` is the common shape. A few are
 * about something else entirely — deleting a price-list entry leaves nothing else behind, so the
 * row has to name the catalogue item. The union keeps the common call unchanged and makes the
 * other form spell out what it is describing, rather than smuggling a foreign id into a field
 * every reader assumes is a job card.
 */
export type AuditTarget =
  | { jobCardId: string; entity?: undefined; entityId?: undefined }
  | { jobCardId?: undefined; entity: string; entityId: string };

export async function writeAudit(
  tx: Prisma.TransactionClient,
  args: { groupId: string; userId?: string | null; action: AuditAction; diff?: unknown } & AuditTarget,
): Promise<void> {
  await tx.auditLog.create({
    data: {
      group_id: args.groupId,
      user_id: args.userId ?? null,
      entity: args.entity ?? 'job_card',
      entity_id: args.entityId ?? (args.jobCardId as string),
      action: args.action,
      diff_json: diffJson(args.diff),
    },
  });
}
