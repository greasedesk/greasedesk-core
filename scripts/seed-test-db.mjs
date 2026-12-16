/**
 * File: scripts/seed-test-db.mjs
 * THE STANDING DATA THE GATE SUITE NEEDS, created from nothing.
 *
 * ── WHY IT IS NOT CALLED seed-gate-db ──────────────────────────────────────────────────────────
 * It was, for about an hour. The runner discovers gates with `/gate|timing/.test(filename)` — the
 * bare substring, not `-gate-` — so `seed-gate-db.mjs` was picked up as a gate and the whole suite
 * refused to start: "1 gate(s) are in no tier: seed-gate-db". The first draft of this header even
 * claimed the name avoided that, which was a guess written as a fact; the runner disagreed on the
 * first run. provision-test-tenants.mjs is spelled with "test" for exactly this reason, and this is
 * the second tool to learn it. One label, two subjects.
 *
 * ── WHY THIS EXISTS ────────────────────────────────────────────────────────────────────────────
 * provision-test-tenants.mjs made the gate database's TENANTS reproducible on 2026-10-26. It
 * creates groups, sites and logins and stops there — no cards, no invoices, no staff, no tax rate,
 * no payment method. zz-tenant-lift.mjs added the one Resource later, for the same reason and in
 * the same spirit: "a garage with no lift does not resemble any tenant this product has".
 *
 * A garage with no job cards, no invoices and no staff does not resemble one either. Around thirty
 * gates open by looking for a standing card or invoice on ZZ, find none, and report it as a failure
 * of the code they were written to test. The data was never lost — the gate database was built from
 * an empty schema (252 migrations on one day) and the standing rows only ever existed on the old
 * shared database, where ZZ had accumulated them over a year.
 *
 * So this is the third step of the same job: tenants, then a lift, then the rows a garage has.
 *
 * ── WHAT IT REFUSES TO DO ──────────────────────────────────────────────────────────────────────
 * It will not run against production, and it checks that TWICE, exactly as provision-test-tenants
 * does — the Environment marker must read `test`, AND the endpoint must not hash to production's.
 * An `unknown` endpoint counts as production. Either check alone would be a single point of failure
 * for a script whose job is writing rows into a database by the thousand.
 *
 * ── SYNTHETIC ONLY ─────────────────────────────────────────────────────────────────────────────
 * Every name, registration, address and figure below is made up. NOTHING is copied from a customer
 * tenant, and this script reads no tenant but the ones it writes. A gate database seeded from
 * production is a gate database full of other people's customers, which is the thing the second
 * database was created to end.
 *
 * ── IDEMPOTENT ─────────────────────────────────────────────────────────────────────────────────
 * Every write is an upsert on a pinned id (or on a unique column, where one exists). Running it
 * twice changes nothing; running it against a half-seeded database finishes the job. That is what
 * lets it be the first thing anybody does to a fresh database without thinking about it.
 *
 * ── WHAT IT DELIBERATELY DOES NOT CREATE ON ZZ ─────────────────────────────────────────────────
 * Three gates currently pass BECAUSE ZZ is empty of particular things, and a seed that plants them
 * would turn three green gates red while looking like progress:
 *
 *   after-sale-gate:9     stockDisposal.count({ group_id: ZZ }) === 0
 *   historical-sale-gate  invoice.count({ group_id: ZZ, series: 'vehicle_sale' }) === 0
 *   consent-reach-gate    providerConnection.count({ group_id: ZZ }) === 0   (declines, not fails)
 *   quote-line-order-gate sweeps dueItemLine tenant-wide in its own teardown
 *
 * So: NO StockDisposal, NO vehicle_sale invoice, NO ProviderConnection, NO DueItemLine on ZZ. Every
 * invoice this script writes is series `chargeable`. If a later gate needs a car sale on ZZ it must
 * make and remove its own, as after-sale-gate already does.
 *
 * ── THE MARKER ─────────────────────────────────────────────────────────────────────────────────
 * Every row carries ZZSEED in whatever human-readable column it has, so anybody looking at the
 * database can see what these are and that nobody typed them. The marker is for READERS. The
 * authoritative key is the PINNED ID — scripts/gate-db-health-gate.mjs counts by id, because a
 * marker lives in a text column and several of these tables have no text column to put it in.
 */
import './_gate-preflight.mjs';
const { gatePrisma, describeError } = await import('./_gate-preflight.mjs');
import './_ts.mjs';
const { describeTarget } = await import('./_db-target.mjs');
const bcrypt = (await import('bcryptjs')).default;

export const MARKER = 'ZZSEED';

const ZZ_GROUP = 'c75ac44e-250a-4c90-98ba-a8326e98dad5';
const ZZUS_REF = 'US-GD2175';
const ZZNV_REF = 'GB-GDZZNV';            // a ref the sequence CANNOT emit; see below
const FIXTURE_PASSWORD = 'GateGarage!2026';
const ZZNV_OWNER = 'owner@zznvmotors.test';

/**
 * PINNED IDS, all of them. The prefix `5eed…` reads as "seed" and nothing else in this database
 * begins with it, so one `startsWith` finds every row this script has ever written — which is what
 * makes a future unseed possible without a second inventory that can disagree with this one.
 */
const ID = {
  zznvGroup: '5eed0001-0000-4000-8000-000000000001',
  zznvSite: '5eed0001-0000-4000-8000-000000000002',
  taxRate: '5eed0010-0000-4000-8000-000000000001',
  payMethod: '5eed0011-0000-4000-8000-000000000001',
  billing: '5eed0012-0000-4000-8000-000000000001',
  customer: '5eed0020-0000-4000-8000-000000000001',
  vehicle: '5eed0021-0000-4000-8000-000000000001',
  ownership: '5eed0022-0000-4000-8000-000000000001',
  cardWip: '5eed0030-0000-4000-8000-000000000001',
  cardQuoted: '5eed0030-0000-4000-8000-000000000002',
  cardPhotos: '5eed0030-0000-4000-8000-000000000003',
  cardQuotedNoPhone: '5eed0030-0000-4000-8000-000000000007',
  customerNoPhone: '5eed0020-0000-4000-8000-000000000002',
  vehicleNoPhone: '5eed0021-0000-4000-8000-000000000002',
  ownershipNoPhone: '5eed0022-0000-4000-8000-000000000002',
  quoteNoPhone: '5eed0032-0000-4000-8000-000000000002',
  payment: '5eed0042-0000-4000-8000-000000000001',
  paymentD: '5eed0042-0000-4000-8000-000000000002',
  cardInvD: '5eed0030-0000-4000-8000-000000000008',
  invD: '5eed0040-0000-4000-8000-000000000004',
  feeRate: '5eed0013-0000-4000-8000-000000000001',
  kingsford: '5eed0050-0000-4000-8000-000000000001',
  // MEASURED from demo-lifecycle-gate:115, which hardcodes it. Not a choice.
  marketbridge: '70b802d9-ed8d-41c1-b16c-55baf052a8ea',
  cardInvA: '5eed0030-0000-4000-8000-000000000004',
  cardInvB: '5eed0030-0000-4000-8000-000000000005',
  cardInvC: '5eed0030-0000-4000-8000-000000000006',
  quote: '5eed0032-0000-4000-8000-000000000001',
  // MEASURED, NOT INVENTED. consent-reach-gate, pay-refusal-gate and pay-predicate-gate each open
  // with `const INV = 'b5c2ccd2-…'` and look the standing ZZ invoice up BY THAT ID. The first draft
  // of this seed minted its own ids and the three of them carried on failing — two on
  // `null.vatRegistered`, one declining — because a fixture at a different id is not the fixture
  // they name. provision-test-tenants learned this about logins ("83 gates hardcode
  // owner@zzgategarage.test… those strings ARE the contract"); this is the same lesson about rows.
  invA: 'b5c2ccd2-7b07-40e7-9228-067b25171750',
  // The id the first draft used for invA, kept so a re-run REMOVES it rather than leaving a seventh
  // invoice nobody asked for on ZZ. A superseded pinned id is still a row.
  invASuperseded: '5eed0040-0000-4000-8000-000000000001',
  invB: '5eed0040-0000-4000-8000-000000000002',
  invC: '5eed0040-0000-4000-8000-000000000003',
  thread: '5eed0050-0000-4000-8000-000000000001',
  usCustomer: '5eed0070-0000-4000-8000-000000000001',
  usVehicle: '5eed0071-0000-4000-8000-000000000001',
  usOwnership: '5eed0072-0000-4000-8000-000000000001',
  usCard: '5eed0073-0000-4000-8000-000000000001',
  usItem: '5eed0074-0000-4000-8000-000000000001',
};
const item = (n) => `5eed0031-0000-4000-8000-00000000000${n}`;
const line = (n) => `5eed0041-0000-4000-8000-00000000000${n}`;
const person = (n) => `5eed0060-0000-4000-8000-00000000000${n}`;
const event = (n) => `5eed0061-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;

/**
 * ── THE PAID INVOICE IS DATED RELATIVE TO THE CLOCK, NEVER PINNED TO A MONTH ───────────────────
 * revenue-period-gate selects by the property it needs, not by recency:
 *     status 'paid', series 'chargeable', lines some, date_paid < the first of THIS month
 * and then treats that invoice's own paid month as the closed month under test. A literal date
 * would satisfy it today and stop satisfying it the moment the month it names becomes the current
 * one. Last month, computed at run time, is the rule rather than the number — and re-running the
 * seed in a later month moves it forward, which is the behaviour an idempotent seed should have.
 */
const NOW = new Date();
/**
 * ISSUED, BUT NOT TODAY. counter-payment-gate selects an issued unpaid invoice "issued on or before"
 * a month boundary it works out itself, and threw `no issued unpaid ZZ invoice with lines issued on
 * or before 2026-12-12` against a seed that dated both of them the day it ran. Forty-five days back
 * puts them clear of any month boundary a gate is likely to pick without pinning a literal.
 */
const ISSUED_ON = new Date(NOW.getTime() - 45 * 86_400_000);
/**
 * PAID BEFORE AUGUST 2026 — and this one IS a literal, because the gate's own window is.
 * revenue-period-gate:45 reads `const NOW_FROM = new Date('2026-08-01')`: a FIXED window, not the
 * current month. The first draft dated this invoice to last month and reasoned about "a closed
 * month", which is the right idea and the wrong boundary — the gate went on failing while
 * gate-db-health-gate, which had substituted its own month start into the same predicate, passed.
 * A health check that asserts something weaker than its dependant is worse than no health check.
 *
 * Coupled on purpose: if revenue-period-gate's window moves, this date and the health gate's clause
 * move with it. The comment in both places names the other.
 */
const PAID_ON = new Date('2026-07-15T00:00:00.000Z');
/**
 * The SECOND paid invoice, deliberately AFTER revenue-period-gate's window. That gate picks its
 * primary fixture with `date_paid < 2026-08-01` and then needs "a second ZZ invoice" that is merely
 * paid, to make a payment's site_id disagree with its invoice's. Dating this one inside the window
 * too would let the primary selection (orderBy created_at desc) land on either of them, and the
 * closed-month arithmetic would then depend on insertion order.
 */
const PAID_ON_LATER = new Date('2026-09-20T00:00:00.000Z');

const say = (s = '') => console.log(s);
const made = [];
const note = (what, n, where) => { made.push({ what, n, where }); say(`  ${String(n).padStart(3)} × ${what.padEnd(26)} ${where}`); };

let prisma;

try {
  // ── BOTH REFUSALS, BEFORE ANYTHING IS CREATED ───────────────────────────────────────────────
  const target = describeTarget();
  if (!target.safe) {
    say('REFUSING: the endpoint is not positively known to be non-production');
    say(`  runtime ${target.runtime} ${target.runtimeEndpoint ?? '—'} · migrations ${target.migrations} ${target.migrationsEndpoint ?? '—'}`);
    process.exit(2);
  }
  prisma = await gatePrisma();
  const env = await prisma.environment.findUnique({ where: { id: 'singleton' }, select: { kind: true, label: true } });
  if (env?.kind !== 'test') {
    say(`REFUSING: the Environment marker reads ${env?.kind ?? 'MISSING'}, not test.`);
    say('  A database that has not declared itself a test environment is treated as production.');
    process.exit(2);
  }
  say(`Target: ${env.label ?? target.runtimeEndpoint} (marker: test, endpoint: ${target.runtimeEndpoint})`);

  // ── THE TENANTS MUST ALREADY EXIST ──────────────────────────────────────────────────────────
  // This seeds rows ONTO tenants; it does not create ZZ or ZZUS. Running it on a database where
  // provision-test-tenants has not run would otherwise fail deep inside, on a foreign key, with an
  // error naming a column rather than the missing step.
  const zz = await prisma.group.findUnique({ where: { id: ZZ_GROUP }, select: { id: true, ref: true } });
  const zzus = await prisma.group.findFirst({ where: { ref: ZZUS_REF }, select: { id: true } });
  if (!zz || !zzus) {
    say(`\nREFUSING: ${!zz ? 'ZZ Gate Garage' : 'ZZUS Motors'} is not on this database.`);
    say('  Run `node scripts/provision-test-tenants.mjs` first — this script seeds rows onto those');
    say('  tenants and does not create them.');
    process.exit(2);
  }
  const zzSite = await prisma.site.findFirst({ where: { group_id: ZZ_GROUP }, orderBy: { created_at: 'asc' }, select: { id: true } });
  const zzUser = await prisma.user.findFirst({ where: { group_id: ZZ_GROUP, is_owner: true }, select: { id: true } });
  const usSite = await prisma.site.findFirst({ where: { group_id: zzus.id }, orderBy: { created_at: 'asc' }, select: { id: true } });
  if (!zzSite || !usSite) {
    say('\nREFUSING: a tenant has no site. Run `node scripts/provision-test-tenants.mjs` first.');
    process.exit(2);
  }

  say('\n── ZZ Gate Garage (GB-GD2141) ─────────────────────────────────────────────');

  // ── THE TAX RATE ────────────────────────────────────────────────────────────────────────────
  // taxRate was 0 across the WHOLE database, so no tenant could price an invoice at all. valid_from
  // is deliberately far back: a rate that starts after a fixture's invoice date is the same as no
  // rate, and several gates date their fixtures into past months.
  await prisma.taxRate.upsert({
    where: { id: ID.taxRate },
    update: { percentage: 20, name: `${MARKER} VAT standard` },
    create: { id: ID.taxRate, group_id: ZZ_GROUP, name: `${MARKER} VAT standard`, percentage: 20, valid_from: new Date(Date.UTC(2015, 0, 1)) },
  });
  note('TaxRate (20%)', 1, 'ZZ');

  // ── AN INSTANT PAYMENT METHOD ───────────────────────────────────────────────────────────────
  // counter-payment-gate and refund-tab-gate both require behaviour `instant` specifically: a
  // `windowed` method sends the invoice to paid_pending and waits for the clearance cron, which is
  // a different state from the one those gates assert.
  await prisma.paymentMethod.upsert({
    where: { id: ID.payMethod },
    update: { behaviour: 'instant', active: true, name: `${MARKER} Card (instant)` },
    create: { id: ID.payMethod, group_id: ZZ_GROUP, name: `${MARKER} Card (instant)`, behaviour: 'instant', active: true, position: 1 },
  });
  note('PaymentMethod (instant)', 1, 'ZZ');

  // ── BILLING ─────────────────────────────────────────────────────────────────────────────────
  // free-not-checkout-gate and free-reconcile-gate fail with P2025 on a missing GroupBilling row.
  // NO Stripe ids: those columns are @unique and a made-up `cus_…` would collide the moment a
  // second fixture wanted one, besides reading like a real customer record.
  await prisma.groupBilling.upsert({
    where: { group_id: ZZ_GROUP },
    update: { plan_name: `${MARKER} core`, status: 'ok' },
    create: {
      id: ID.billing, group_id: ZZ_GROUP, plan_name: `${MARKER} core`, status: 'ok',
      retention_months: 84, included_sites: 1, active_sites_cnt: 1,
    },
  });
  note('GroupBilling', 1, 'ZZ');

  // ── THE PLATFORM'S APPLICATION FEE RATE ─────────────────────────────────────────────────────
  // NOT A FIGURE I CHOSE. application-fee-gate:186 looks up exactly `group_id: null, GB, GBP` and
  // then asserts the values one by one: vat_treatment 'not_registered', basis_points 25,
  // effective_from 2026-08-15. Those four facts ARE the row; the gate is the contract and the
  // schema's own comment says the same thing in prose — "25 = 0.25%", and "we are not [registered],
  // so every row today reads not_registered, and that is a fact rather than a placeholder".
  //
  // group_id NULL means the PLATFORM DEFAULT rather than a tenant's negotiated rate, which is what
  // the gate asks for. min_fee_pennies and cap_fee_pennies stay NULL: the schema explains at length
  // that neither is wanted today, and inventing either would answer a question nobody has asked.
  //
  // Four gates were failing for want of this one row — pay-predicate said so outright ("APPFEE: no
  // application fee rate for GB/GBP … refusing to invent one") and the three pay-page timeouts are
  // the same cause seen through a selector that never appears.
  await prisma.applicationFeeRate.upsert({
    where: { id: ID.feeRate },
    update: { basis_points: 25, vat_treatment: 'not_registered', effective_from: new Date('2026-08-15T00:00:00.000Z') },
    create: {
      id: ID.feeRate, group_id: null, country_code: 'GB', currency: 'GBP',
      basis_points: 25, min_fee_pennies: null, cap_fee_pennies: null,
      vat_treatment: 'not_registered', effective_from: new Date('2026-08-15T00:00:00.000Z'),
    },
  });
  note('ApplicationFeeRate 25bp', 1, 'platform (group_id NULL)');

  // ── THE STANDING CAR AND ITS OWNER ──────────────────────────────────────────────────────────
  // phone_e164 IS set: "textable" is a property several gates require, and a customer with a raw
  // phone and no E.164 is refused inside sendNotification before any of them can test anything.
  await prisma.customer.upsert({
    where: { id: ID.customer },
    update: { name: `${MARKER} Standing Customer`, phone_e164: '+447700900100' },
    create: {
      id: ID.customer, group_id: ZZ_GROUP, site_id: zzSite.id, name: `${MARKER} Standing Customer`,
      phone: '07700 900100', phone_e164: '+447700900100', email: 'standing@zzgategarage.test',
      address: '1 Seed Row, Gate Town, GT1 1ZZ',
    },
  });
  await prisma.vehicle.upsert({
    where: { id: ID.vehicle },
    update: { make: 'Seed', model: 'Standing' },
    create: {
      id: ID.vehicle, group_id: ZZ_GROUP, registration: 'ZZSEED1', registration_normalized: 'ZZSEED1',
      make: 'Seed', model: 'Standing', year: 2018,
    },
  });
  await prisma.vehicleOwnership.upsert({
    where: { id: ID.ownership },
    update: { is_current: true },
    create: { id: ID.ownership, vehicle_id: ID.vehicle, customer_id: ID.customer, is_current: true },
  });
  note('Customer + Vehicle + edge', 3, 'ZZ');

  // ── AND A CUSTOMER WHO CANNOT BE TEXTED ─────────────────────────────────────────────────────
  // quote-invoice-sms-gate needs TWO cards, not one: a sendable card with an open quote whose owner
  // is textable (the recipient assertions) AND one whose owner is NOT (the hand-over branch, where
  // the link is given over by hand because there is nowhere to send it). The first draft read that
  // requirement as one card and the gate carried on throwing "no ZZ card that is sendable, has an
  // open Quote tab, and is textable" — it had found the textable one and nothing for the other half.
  //
  // NO phone, NO phone_e164 and NO email: reachability has to come back not-ok for every channel,
  // and a customer with a raw phone and no E.164 is a DIFFERENT state (unknown, not absent).
  await prisma.customer.upsert({
    where: { id: ID.customerNoPhone },
    update: { name: `${MARKER} Unreachable Customer`, phone: null, phone_e164: null, email: null },
    create: {
      id: ID.customerNoPhone, group_id: ZZ_GROUP, site_id: zzSite.id,
      name: `${MARKER} Unreachable Customer`, address: '2 Seed Row, Gate Town, GT1 1ZZ',
    },
  });
  await prisma.vehicle.upsert({
    where: { id: ID.vehicleNoPhone },
    update: { make: 'Seed', model: 'Handover' },
    create: {
      id: ID.vehicleNoPhone, group_id: ZZ_GROUP, registration: 'ZZSEED2', registration_normalized: 'ZZSEED2',
      make: 'Seed', model: 'Handover', year: 2017,
    },
  });
  await prisma.vehicleOwnership.upsert({
    where: { id: ID.ownershipNoPhone },
    update: { is_current: true },
    create: { id: ID.ownershipNoPhone, vehicle_id: ID.vehicleNoPhone, customer_id: ID.customerNoPhone, is_current: true },
  });
  note('unreachable Customer + car', 3, 'ZZ');

  // ── SIX CARDS, BECAUSE AN INVOICE OWNS ITS CARD ─────────────────────────────────────────────
  // Invoice.job_card_id is @unique: one invoice per card, always. So the three STANDING cards the
  // gates read (a WIP one, a quoted-and-sendable one, one with photos) cannot also be the three
  // cards the standing invoices hang off — invoicing them would move them out of the states they
  // exist to be in. Three plus three, not three.
  //
  // is_comeback FALSE on every one: wip-derivation-gate asks for a NON-comeback WIP card by name,
  // and a comeback values at £0 by design.
  const card = async (id, status, label, extra = {}) => {
    const { customer_id = ID.customer, vehicle_id = ID.vehicle, ...rest } = extra;
    await prisma.jobCard.upsert({
      where: { id },
      update: { status, garage_notes: `${MARKER} — ${label}`, ...rest },
      create: {
        id, group_id: ZZ_GROUP, site_id: zzSite.id, customer_id, vehicle_id,
        status, is_comeback: false, vat_rate: 20, odometer_in: 54_000,
        garage_notes: `${MARKER} — ${label}`, ...rest,
      },
    });
  };
  await card(ID.cardWip, 'in_progress', 'standing WIP card, not a comeback');
  // stage_details_done TRUE on both quoted cards. lib/jobcard-tabs:11 — "Quote — reachable once
  // Details complete" — and quote-invoice-sms-gate's quoteTabOpens() drives the real card page and
  // asks whether the Quote chip is ENABLED. A locked chip is disabled, so with the flag false the
  // gate found two perfectly sendable cards and rejected both, then threw for want of a card it was
  // looking straight at. The flag is honest here: these cards have an owner, a car and lines, which
  // is the minimum the details stage requires.
  await card(ID.cardQuoted, 'quoted', 'standing sendable card with an open quote',
    { stage_details_done: true });
  await card(ID.cardQuotedNoPhone, 'quoted', 'standing sendable card whose owner cannot be texted',
    { customer_id: ID.customerNoPhone, vehicle_id: ID.vehicleNoPhone, stage_details_done: true });
  await card(ID.cardPhotos, 'in_progress', 'standing card carrying photos');
  await card(ID.cardInvA, 'invoiced', 'carries the issued invoice');
  await card(ID.cardInvB, 'invoiced', 'carries the open invoice');
  await card(ID.cardInvC, 'paid', 'carries the invoice paid before the revenue window');
  await card(ID.cardInvD, 'paid', 'carries the SECOND paid invoice revenue-period needs');
  note('JobCard', 8, 'ZZ');

  // Lines on the WIP and quoted cards, so a card that is "in progress" has work on it and the
  // quote has something to be a quote FOR. unit_cost is set: wip-derivation values a card from it.
  const cardLines = [
    [item(1), ID.cardWip, 'labour', `${MARKER} diagnose intermittent fault`, 2, 60, 30],
    [item(2), ID.cardWip, 'part', `${MARKER} sensor`, 1, 48, 22],
    [item(3), ID.cardQuoted, 'labour', `${MARKER} cambelt and water pump`, 4, 60, 30],
    [item(4), ID.cardQuoted, 'part', `${MARKER} cambelt kit`, 1, 180, 95],
    [item(8), ID.cardQuotedNoPhone, 'labour', `${MARKER} brakes all round`, 3, 60, 28],
    // 'Clutch replacement' EXACTLY, and WITHOUT the marker. wip-derivation-gate aggregates
    // `description: 'Clutch replacement'` on uninvoiced non-comeback WIP cards and requires the sum
    // to be above zero — it is the work the old cache valued at nothing, and the description is how
    // the gate finds it. A marker prefix here would be tidier and would match nothing. The CARD
    // still carries ZZSEED in garage_notes, which is where a reader looks.
    [item(9), ID.cardWip, 'labour', 'Clutch replacement', 1, 480, 210],
    [item(10), ID.cardInvD, 'labour', `${MARKER} service`, 1, 120, 55],
    [item(5), ID.cardInvA, 'labour', `${MARKER} service`, 1, 120, 55],
    [item(6), ID.cardInvB, 'labour', `${MARKER} service`, 1, 120, 55],
    [item(7), ID.cardInvC, 'labour', `${MARKER} service`, 1, 120, 55],
  ];
  for (const [id, cardId, type, desc, qty, price, cost] of cardLines) {
    await prisma.jobCardItem.upsert({
      where: { id },
      update: { description: desc, qty, unit_price: price, unit_cost: cost },
      create: {
        id, job_card_id: cardId, item_type: type, description: desc, qty,
        unit_price: price, unit_cost: cost, vat_rate: 20, vat_amount: Number((qty * price * 0.2).toFixed(2)),
        labour_hours: type === 'labour' ? qty : null,
      },
    });
  }
  note('JobCardItem', cardLines.length, 'ZZ');

  // ── AN OPEN QUOTE ON THE SENDABLE CARD ──────────────────────────────────────────────────────
  // quote-invoice-sms-gate wants a card that is sendable AND has an open Quote tab. net/vat/gross
  // are the card's own lines, worked out here rather than read back, so the figures agree with the
  // rows above by arithmetic instead of by a second query that could disagree.
  const quoteNet = 4 * 60 + 180;
  await prisma.quoteVersion.upsert({
    where: { id: ID.quote },
    update: { status: 'sent', note: `${MARKER} standing open quote` },
    create: {
      id: ID.quote, group_id: ZZ_GROUP, job_card_id: ID.cardQuoted, version: 1, status: 'sent',
      net_pennies: quoteNet * 100, vat_pennies: quoteNet * 20, gross_pennies: quoteNet * 120,
      vat_registered: true, tax_label: 'VAT', note: `${MARKER} standing open quote`,
    },
  });
  await prisma.quoteVersion.upsert({
    where: { id: ID.quoteNoPhone },
    update: { status: 'sent', note: `${MARKER} standing open quote, handed over by hand` },
    create: {
      id: ID.quoteNoPhone, group_id: ZZ_GROUP, job_card_id: ID.cardQuotedNoPhone, version: 1,
      status: 'sent', net_pennies: 18_000, vat_pennies: 3_600, gross_pennies: 21_600,
      vat_registered: true, tax_label: 'VAT', note: `${MARKER} standing open quote, handed over by hand`,
      sent_to: null,   // NOWHERE TO SEND IT — that is the branch this card exists for
    },
  });
  note('QuoteVersion (open)', 2, 'ZZ');

  // ── NO PHOTOS, AND THAT IS A DECISION ───────────────────────────────────────────────────────
  // Two JobCardPhoto rows were seeded here and have been removed. tenant-export-gate asserts the
  // export carries EXACTLY one copyable photo object and EXACTLY one missing one — `res.blobMissing
  // === 1 && res.blobCount === 1` — counted across the whole tenant, over fixtures it makes itself.
  // Any standing photo on ZZ breaks it, whether or not the object behind the key exists; the seeded
  // pair turned it into "3 copied, 1 missing".
  //
  // Only one clause anywhere wanted them: photo-partition-gate §4 scans every photo on the database
  // and asserts each key sits inside its own tenant's partition. That clause is explicitly about
  // the rows that exist rather than a fixture — "no synthetic row answers it" — and it passes over
  // an empty population today. Giving it a population by breaking an exact-count assertion in
  // another gate is a trade in the wrong direction, so the seed plants none and the vacuity stays
  // visible where it is.
  //
  // Rows an earlier version of this script created are removed, by their own ids.
  const stalePhotos = await prisma.jobCardPhoto.deleteMany({
    where: { id: { in: ['5eed0033-0000-4000-8000-000000000001', '5eed0033-0000-4000-8000-000000000002'] } },
  });
  if (stalePhotos.count) say(`  removed ${stalePhotos.count} photo row(s) an earlier version of this script seeded`);

  // ── THE ROW A PREVIOUS VERSION OF THIS SCRIPT PINNED, REMOVED FIRST ─────────────────────────
  // invA moved to the id three gates name. The id it used before is still a row on ZZ until
  // something removes it, and it is attached to the SAME card — so the new invoice cannot even be
  // written while it is there: Invoice.job_card_id is @unique and the upsert failed P2002 on it.
  // This ran at the end of the script when it was first written, which is the one place it could
  // not work. Before the invoices, lines first.
  const superseded = await prisma.invoice.findUnique({ where: { id: ID.invASuperseded }, select: { id: true } });
  if (superseded) {
    await prisma.invoiceLine.deleteMany({ where: { invoice_id: ID.invASuperseded } });
    await prisma.payment.deleteMany({ where: { invoice_id: ID.invASuperseded } });
    await prisma.invoice.delete({ where: { id: ID.invASuperseded } });
    say('  removed 1 superseded invoice this script pinned under its previous id');
  }

  // ── THREE INVOICES, ALL series `chargeable` ─────────────────────────────────────────────────
  // A: issued, with lines, nothing received — this is BOTH "an issued invoice with lines" and "an
  //    open invoice", which in this schema are the same row: status `issued` with no amount_paid.
  // B: the same shape again, on its own card. Two of them because several gates take one and
  //    MUTATE it (mark it paid, attach a refund), and the next gate must still find an untouched
  //    one. One standing invoice is a standing invoice until the first gate that writes to it.
  // C: paid in a CLOSED month. status must be `paid` — revenue-period-gate names that value, and
  //    `settled` is the warranty terminal state, a different thing that would not be selected.
  const invoice = async ({ id, cardId, seq, status, paid, later = false }) => {
    const on = later ? PAID_ON_LATER : PAID_ON;
    await prisma.invoice.upsert({
      where: { id },
      // THE UPDATE BRANCH CARRIES THE DATES TOO. It did not, and a re-run after the dates were
      // corrected left every existing invoice on its original day — idempotent in the sense that
      // nothing was created, and wrong in the sense that nothing was fixed either.
      update: {
        status, amount_paid_pennies: paid ? 14_400 : null,
        issued_at: paid ? on : ISSUED_ON, date_issued: paid ? on : ISSUED_ON,
        paid_at: paid ? on : null, date_paid: paid ? on : null,
      },
      create: {
        id, group_id: ZZ_GROUP, site_id: zzSite.id, job_card_id: cardId,
        status, series: 'chargeable', sequence_value: seq, invoice_number: `${MARKER}-${seq}`,
        issued_at: paid ? on : ISSUED_ON, date_issued: paid ? on : ISSUED_ON,
        paid_at: paid ? on : null, date_paid: paid ? on : null,
        amount_paid_pennies: paid ? 14_400 : null,
        payment_method_id: paid ? ID.payMethod : null,
        payment_method_snapshot: paid ? `${MARKER} Card (instant)` : null,
        company_name_snapshot: 'ZZ Gate Garage',
        company_address_snapshot: '1 Gate Way, Gate Town, GT1 1ZZ',
        customer_name_snapshot: `${MARKER} Standing Customer`,
        customer_address_snapshot: '1 Seed Row, Gate Town, GT1 1ZZ',
        vehicle_reg_snapshot: 'ZZSEED1', vehicle_desc_snapshot: 'Seed Standing',
        vehicle_mileage_snapshot: 54_000, vat_registered_at_issue: true,
      },
    });
  };
  await invoice({ id: ID.invA, cardId: ID.cardInvA, seq: 9001, status: 'issued', paid: false });
  await invoice({ id: ID.invB, cardId: ID.cardInvB, seq: 9002, status: 'issued', paid: false });
  await invoice({ id: ID.invC, cardId: ID.cardInvC, seq: 9003, status: 'paid', paid: true });
  // THE SECOND PAID INVOICE. revenue-period-gate throws `need a second ZZ invoice` at line 160: it
  // makes a throwaway second site and then needs another paid invoice to point a payment at, so the
  // payment's site_id and its invoice's can disagree. One paid invoice is not enough for a clause
  // whose whole subject is two rows disagreeing.
  await invoice({ id: ID.invD, cardId: ID.cardInvD, seq: 9004, status: 'paid', paid: true, later: true });
  note('Invoice (chargeable)', 4, 'ZZ');

  // EVERY invoice carries at least one line: `lines: { some: {} }` is in revenue-period-gate's own
  // where clause, and "no issued ZZ invoice WITH LINES" is the sentence four other gates print.
  // 120.00 ex VAT + 24.00 VAT = 144.00 gross = the 14_400 pennies recorded as received above.
  for (const [n, invId] of [[1, ID.invA], [2, ID.invB], [3, ID.invC], [4, ID.invD]]) {
    await prisma.invoiceLine.upsert({
      where: { id: line(n) },
      update: { description: `${MARKER} service`, unit_price: 120 },
      create: {
        id: line(n), invoice_id: invId, description: `${MARKER} service`, qty: 1,
        unit_price: 120, vat_rate: 20, line_vat: 24, line_total: 120, unit_cost: 55,
        item_type: 'labour', labour_hours: 1, position: 0,
      },
    });
  }
  note('InvoiceLine', 4, 'ZZ');

  // ── THE LEDGER ROW BEHIND THE PAID FIGURE ───────────────────────────────────────────────────
  // payment-invariant-gate: "nothing carries a paid figure without a ledger row to justify it", and
  // it named ZZSEED-9003. It was right. An invoice carrying amount_paid_pennies with no Payment row
  // is the shape a reconciliation is supposed to make impossible, and seeding it taught the suite
  // that the invariant has exceptions. The amount MATCHES the invoice exactly — 14_400 in both
  // places, from the one line of £120 + £24 VAT — because a ledger row for a different figure would
  // satisfy the count and fail the sum.
  await prisma.payment.upsert({
    where: { id: ID.payment },
    update: { amount_pennies: 14_400, collected_at: PAID_ON },
    create: {
      id: ID.payment, group_id: ZZ_GROUP, invoice_id: ID.invC, site_id: zzSite.id,
      provider: 'manual', status: 'succeeded', amount_pennies: 14_400, currency: 'GBP',
      payment_method_id: ID.payMethod, payment_method_snapshot: `${MARKER} Card (instant)`,
      source_ref: `${MARKER}-payment-9003`, collected_at: PAID_ON, created_by: zzUser?.id ?? null,
    },
  });
  await prisma.payment.upsert({
    where: { id: ID.paymentD },
    update: { amount_pennies: 14_400, collected_at: PAID_ON_LATER },
    create: {
      id: ID.paymentD, group_id: ZZ_GROUP, invoice_id: ID.invD, site_id: zzSite.id,
      provider: 'manual', status: 'succeeded', amount_pennies: 14_400, currency: 'GBP',
      payment_method_id: ID.payMethod, payment_method_snapshot: `${MARKER} Card (instant)`,
      source_ref: `${MARKER}-payment-9004`, collected_at: PAID_ON_LATER, created_by: zzUser?.id ?? null,
    },
  });
  note('Payment', 2, 'ZZ');

  // ── A THREAD, WITH A CARD ON ITS CAR ────────────────────────────────────────────────────────
  // messages-tab-gate wants both halves: "no ZZ thread to work against" AND "no ZZ card on that
  // thread's vehicle". The thread is keyed on (group, customer, vehicle) and the standing car above
  // already carries six cards, so the second half holds by construction.
  await prisma.messageThread.upsert({
    where: { id: ID.thread },
    update: { state: 'open' },
    create: {
      id: ID.thread, group_id: ZZ_GROUP, customer_id: ID.customer, vehicle_id: ID.vehicle,
      state: 'open', unread_count: 0, last_message_at: ISSUED_ON, last_message_direction: 'out',
    },
  });
  note('MessageThread', 1, 'ZZ');

  // ── FOUR PEOPLE ─────────────────────────────────────────────────────────────────────────────
  // wage-per-month-gate reads £0.00 for every month because costPerson is 0 across the database.
  //
  // THE RATE LIVES ON THE PERSON, not on a CostRate row. CostRate belongs to Cost — the overheads
  // register — and has no cost_person_id at all; CostPerson carries cost_type + amount_pennies
  // directly. Writing "four CostPerson with rates" as four CostRate rows would have failed on a
  // column that does not exist, which is the sort of thing reading the schema first prevents.
  //
  // start_date is set on all four and work_end_date on none: an employment window with no start is
  // excluded from every historic read by employedDuring, so a person with no start date costs
  // nothing in every month and the gate would still read £0.00.
  const people = [
    [person(1), `${MARKER} Alex Tech`, 'Master Tech', 'hourly', 2_200, true, 8, 2023],
    [person(2), `${MARKER} Bay Tech`, 'Technician', 'hourly', 1_850, true, 8, 2024],
    [person(3), `${MARKER} Chris Front`, 'Service Advisor', 'salary', 2_800_000, false, 8, 2022],
    [person(4), `${MARKER} Dana Part-time`, 'Technician', 'hourly', 1_600, true, 4, 2025],
  ];
  let ev = 0;
  for (const [id, name, role, type, pennies, chargeable, hours, startYear] of people) {
    const startDate = new Date(Date.UTC(startYear, 3, 1));
    await prisma.costPerson.upsert({
      where: { id },
      update: { name, role, cost_type: type, amount_pennies: pennies, is_active: true },
      create: {
        id, group_id: ZZ_GROUP, name, role, cost_type: type, amount_pennies: pennies,
        is_active: true, is_chargeable: chargeable, contracted_hours_per_day: hours,
        working_days: [1, 2, 3, 4, 5], annual_leave_allowance_days: 28, utilisation_factor: 70,
        start_date: startDate, pay_start_date: startDate,
      },
    });
    // EmploymentEvent is append-only and the HR history reads it rather than the columns above, so
    // a person seeded without events has a wage today and no record of ever having been hired.
    for (const [kind, value] of [['started', { start_date: startDate.toISOString().slice(0, 10) }],
      ['wage', { amount_pennies: pennies, cost_type: type }]]) {
      await prisma.employmentEvent.upsert({
        where: { id: event(++ev) },
        update: { value_json: value },
        create: {
          id: event(ev), group_id: ZZ_GROUP, cost_person_id: id, kind,
          effective_date: startDate, value_json: value, changed_by: zzUser?.id ?? null,
        },
      });
    }
  }
  note('CostPerson', people.length, 'ZZ');
  note('EmploymentEvent', ev, 'ZZ');

  say('\n── ZZUS Motors (US-GD2175) ────────────────────────────────────────────────');

  // ── THE CROSS-TENANT SUBJECT ────────────────────────────────────────────────────────────────
  // marketing-send-gate, mot-refresh-gate and quote-line-order-gate each need a row belonging to a
  // tenant OTHER than ZZ, to prove an endpoint refuses it. All three declined for want of one. ZZUS
  // is the right home: it is the standing non-GB tenant, already named by ref in several gates, and
  // no gate asserts it is empty (checked) — unlike ZZ, which three gates require to be empty of
  // particular things.
  await prisma.customer.upsert({
    where: { id: ID.usCustomer },
    update: { name: `${MARKER} Cross-tenant Customer` },
    create: {
      id: ID.usCustomer, group_id: zzus.id, site_id: usSite.id, name: `${MARKER} Cross-tenant Customer`,
      phone: '+12025550100', phone_e164: '+12025550100',
    },
  });
  await prisma.vehicle.upsert({
    where: { id: ID.usVehicle },
    update: { make: 'Seed', model: 'Foreign' },
    create: {
      id: ID.usVehicle, group_id: zzus.id, registration: 'ZZSEEDUS', registration_normalized: 'ZZSEEDUS',
      make: 'Seed', model: 'Foreign', year: 2019,
      // mot_expiry DELIBERATELY NULL: mot-refresh-gate captures this row's mot_checked_at and
      // mot_expiry before posting and asserts they are byte-identical afterwards. Any value does,
      // but a null pair is the plainest evidence that the 404 preceded every write.
    },
  });
  await prisma.vehicleOwnership.upsert({
    where: { id: ID.usOwnership },
    update: { is_current: true },
    create: { id: ID.usOwnership, vehicle_id: ID.usVehicle, customer_id: ID.usCustomer, is_current: true },
  });
  await prisma.jobCard.upsert({
    where: { id: ID.usCard },
    update: { garage_notes: `${MARKER} — cross-tenant card` },
    create: {
      id: ID.usCard, group_id: zzus.id, site_id: usSite.id, customer_id: ID.usCustomer,
      vehicle_id: ID.usVehicle, status: 'in_progress', is_comeback: false,
      garage_notes: `${MARKER} — cross-tenant card, read by ZZ gates and never written`,
    },
  });
  await prisma.jobCardItem.upsert({
    where: { id: ID.usItem },
    update: { description: `${MARKER} cross-tenant line`, unit_price: 99 },
    create: {
      id: ID.usItem, job_card_id: ID.usCard, item_type: 'labour',
      description: `${MARKER} cross-tenant line`, qty: 1, unit_price: 99, unit_cost: 40,
      vat_rate: 0, vat_amount: 0, labour_hours: 1,
    },
  });
  note('Customer + Vehicle + edge', 3, 'ZZUS');
  note('JobCard + JobCardItem', 2, 'ZZUS');

  // free-tenant-gate asserts ZZUS is free WITH A REASON somebody wrote (>= 12 characters). It is
  // structural, not circumstantial — the gate's own comment says so — so the seed states it.
  // ── A TENANT THAT DOES NOT RUN VAT AT ALL ───────────────────────────────────────────────────
  // tax-display-gate:137 looks for `tax_model: { not: 'vat' }` and said NONE. That is a DIFFERENT
  // axis from vat_registered, and I had conflated them: ZZNV is a UK garage below the registration
  // threshold (vat_registered false, tax_model still 'vat'), whereas this gate wants a tenant on
  // another tax REGIME entirely. Its own header names the tenant it expects — "the non-GB tenant in
  // the database, US-GD2175, runs sales_tax" — and provision-test-tenants never set the column, so
  // the premise had been false since the day that tenant was made. Two subjects, one label.
  // tax_label TOO, and the gate is why. lib/tax.ts:90 builds every visible string from the LABEL
  // COLUMN — `Registered for ${label}` — and reads the model only to decide whether the regime is
  // implemented at all. Setting tax_model alone moved the tenant onto another regime while every
  // sentence about it still said VAT: "VAT (United States) | Registered for VAT: Yes", which is the
  // exact nonsense the gate exists to catch. Two columns, one fact, and the one that renders is the
  // label.
  await prisma.group.update({
    where: { id: zzus.id }, data: { tax_model: 'sales_tax', tax_label: 'Sales Tax' },
  });
  note('tax_model + tax_label = Sales Tax', 1, 'ZZUS');

  const us = await prisma.group.findUnique({ where: { id: zzus.id }, select: { free_since: true, free_reason: true } });
  if (!us?.free_since || (us.free_reason ?? '').trim().length < 12) {
    await prisma.group.update({
      where: { id: zzus.id },
      data: {
        free_since: us?.free_since ?? new Date(Date.UTC(2026, 9, 26)),
        free_reason: 'Standing non-GB gate tenant — never billed, never buys anything.',
      },
    });
    note('free_since + free_reason', 1, 'ZZUS');
  }

  say('\n── ZZNV Motors (the non-VAT tenant) ───────────────────────────────────────');

  // ── A TENANT THAT IS NOT VAT REGISTERED ─────────────────────────────────────────────────────
  // Every tenant on this database has vat_registered true (the column's default), so the whole
  // not-registered half of the pricing, invoice and document code has no subject here. ZZ cannot be
  // that tenant: its own gates assert VAT lines and a 20% rate.
  //
  // ── THE REF IS SHAPED SO THE SEQUENCE CANNOT EMIT IT ────────────────────────────────────────
  // The first draft used GB-GD2601 and the header claimed it was "above the production sequence"
  // and "unused on both databases". Both were invented. group_ref_seq starts at 1965 and production
  // runs into the 3400s, so 2601 is INSIDE the live range — and this script cannot read production,
  // so "unused there" was a claim about a database I have never seen. For all the evidence here,
  // 2601 belongs to a real garage, and the seed would have pinned a customer's ref onto a fixture.
  //
  // So the suffix is chosen to be IMPOSSIBLE rather than merely distant. Group.ref defaults to
  // `'GB-GD' || nextval('group_ref_seq')`, which can only ever append DIGITS; a suffix carrying
  // letters is therefore unreachable by the sequence at any point in the future, where a bigger
  // number is only unreached so far. A distance is a bet on growth; a shape is not.
  //
  // The GB prefix STAYS because lib/locale-profiles reads `ref.slice(0, 2)` as the country, and
  // this is a GB tenant. Nothing anywhere parses the suffix as a number (checked: the only other
  // reader is pages/api/onboarding/country.ts, which rewrites the first two characters and keeps
  // `.slice(2)` verbatim), so letters there break nothing.
  const existingNv = await prisma.group.findFirst({ where: { ref: ZZNV_REF }, select: { id: true } });
  const nvId = existingNv?.id ?? ID.zznvGroup;
  await prisma.group.upsert({
    where: { id: nvId },
    update: { group_name: `${MARKER} ZZNV Motors`, vat_registered: false, vat_number: null, is_internal: true },
    create: {
      id: nvId, group_name: `${MARKER} ZZNV Motors`, billing_email: ZZNV_OWNER,
      country_code: 'GB', tax_country_code: 'GB', is_internal: true,
      vat_registered: false, vat_number: null,
    },
  });
  if (!existingNv) await prisma.$executeRawUnsafe('UPDATE "Group" SET ref = $1 WHERE id = $2', ZZNV_REF, nvId);
  const nvSite = await prisma.site.findFirst({ where: { group_id: nvId }, orderBy: { created_at: 'asc' }, select: { id: true } })
    ?? await prisma.site.create({
      data: { id: ID.zznvSite, group_id: nvId, site_name: `${MARKER} ZZNV Motors — main`, currency_code: 'GBP', locale: 'en-GB' },
      select: { id: true },
    });
  await prisma.user.upsert({
    where: { email: ZZNV_OWNER },
    update: { group_id: nvId, is_owner: true, is_active: true, primary_site_id: nvSite.id },
    create: {
      email: ZZNV_OWNER, name: `${MARKER} ZZNV owner`, role: 'ADMIN', is_owner: true, is_active: true,
      group_id: nvId, primary_site_id: nvSite.id, passwordHash: await bcrypt.hash(FIXTURE_PASSWORD, 10),
    },
  });
  note('Group + Site + owner', 3, `ZZNV ${ZZNV_REF}`);

  // ── THE TWO DEMO-SHAPED STAND-INS ───────────────────────────────────────────────────────────
  // Six gates name GB-GD2369 and GB-GD2236 by REF, and one names 2236 by ID. These are synthetic
  // tenants wearing those refs, not copies of anything: every figure below was made up here.
  //
  // SAFE TO WEAR THOSE REFS ON THIS DATABASE. group_ref_seq.last_value is 10392, so the sequence
  // can only ever issue GB-GD10393 and upward — it cannot reach back and mint 2369 or 2236 for a
  // real tenant, on this database. That is a fact about THIS database and nothing else; the same
  // two refs belong to real garages on production, which is exactly why these stand-ins exist.
  //
  // The 2236 ID IS MEASURED, NOT CHOSEN: demo-lifecycle-gate:115 hardcodes
  // 70b802d9-ed8d-41c1-b16c-55baf052a8ea in DECLARED_OUT_OF_SCOPE, with the comment that a dead
  // entry must go RED rather than quietly excluding nothing. Any other id leaves that clause red.
  const demoTenant = async ({ id, ref, name, email, isDemo, expires, reportingStart }) => {
    await prisma.group.upsert({
      where: { id },
      update: { group_name: name, ref, is_demo: isDemo, is_internal: true, demo_expires_at: expires },
      create: {
        id, ref, group_name: name, billing_email: email, country_code: 'GB', tax_country_code: 'GB',
        is_demo: isDemo, is_internal: true, demo_expires_at: expires,
        ...(reportingStart ? { reporting_start_date: reportingStart } : {}),
      },
    });
    if (reportingStart) {
      await prisma.group.update({ where: { id }, data: { reporting_start_date: reportingStart } });
    }
    const st = await prisma.site.upsert({
      where: { id: `${id.slice(0, 8)}-5eed-4000-8000-000000000001` },
      update: { site_name: `${MARKER} ${name} workshop` },
      create: {
        id: `${id.slice(0, 8)}-5eed-4000-8000-000000000001`, group_id: id,
        site_name: `${MARKER} ${name} workshop`,
      },
      select: { id: true },
    });
    return st;
  };

  // KINGSFORD — the sales demo. is_demo FALSE so it can still text, is_internal TRUE because it is
  // ours: the pair never-subscribes-gate exists to keep apart, and the case that broke once.
  const kingSite = await demoTenant({
    id: ID.kingsford, ref: 'GB-GD2369', name: 'Kingsford Motors (synthetic)',
    email: 'billing@kingsford.invalid', isDemo: false, expires: null,
  });
  // AND NO GroupBilling ROW. never-subscribes-gate:48 asserts `billing === null` — a demo that
  // never subscribes has no billing record at all, which is a different claim from having one that
  // says unsubscribed. Removed rather than skipped, so a re-run after a stray create still holds.
  await prisma.groupBilling.deleteMany({ where: { group_id: ID.kingsford } });
  note('Group + Site, NO billing', 2, 'Kingsford GB-GD2369');

  // MARKETBRIDGE — the frozen reference demo. demo_expires_at NULL makes it IMMORTAL, which is what
  // keeps the lifecycle sweep off it: the sweep purges on is_demo AND an expiry in the past.
  const mbSite = await demoTenant({
    id: ID.marketbridge, ref: 'GB-GD2236', name: 'Marketbridge Garage (synthetic)',
    email: 'billing@marketbridge.invalid', isDemo: true, expires: null,
    // AT THE FIRST RECORD, derived from the same arithmetic as the months below rather than typed:
    // data-start-clip-gate compares the anchor against the tenant's earliest record, so a constant
    // here would drift away from the data the moment the window moved.
    reportingStart: new Date(Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth() - 14, 1)),
  });
  await prisma.user.upsert({
    where: { email: 'demo.owner.reference15@example.com' },
    update: { group_id: ID.marketbridge, is_owner: true, is_active: true, primary_site_id: mbSite.id },
    create: {
      // THE EMAIL IS THE KEY, not a label. data-start-clip-gate:47 and rolling-12-gate:60 both look
      // the tenant up THROUGH this address and then dereference the result, so a missing user is a
      // TypeError rather than a red clause.
      email: 'demo.owner.reference15@example.com', name: `${MARKER} Marketbridge owner`,
      role: 'ADMIN', is_owner: true, is_active: true, group_id: ID.marketbridge,
      primary_site_id: mbSite.id, passwordHash: await bcrypt.hash(FIXTURE_PASSWORD, 10),
    },
  });
  note('Group + Site + owner', 3, 'Marketbridge GB-GD2236');

  // ── WHAT THE DEMO GATES ASK OF THESE TENANTS BEYOND EXISTING ────────────────────────────────
  // Making the Group row cleared four reds and left four, each asking for CONTENT rather than a
  // tenant. Read from lib/setup-signals.ts rather than guessed: the nag has eight signals and names
  // the six Kingsford was missing.
  //
  //   labour_rate    ServiceCatalogue LABOUR_HR with default_labour_rate NOT NULL
  //   tax            Group.tax_default_rate_bp NOT NULL
  //   resources      one Resource under a site of this group
  //   employees      an ACTIVE CostPerson
  //   company_number a non-blank Group.company_number
  //   overheads      an ACTIVE Cost
  //
  // `subscription` and `location` already read done — the first through neverSubscribes(), which is
  // the whole point of that tenant's flag pair, and the second from the site above.
  await prisma.group.update({
    where: { id: ID.kingsford },
    data: { tax_default_rate_bp: 2000, company_number: 'SC555001' },
  });
  await prisma.serviceCatalogue.upsert({
    where: { id: '5eed0051-0000-4000-8000-000000000001' },
    update: { default_labour_rate: 72, site_id: kingSite.id },
    create: {
      id: '5eed0051-0000-4000-8000-000000000001', group_id: ID.kingsford, site_id: kingSite.id,
      service_code: 'LABOUR_HR', name: `${MARKER} Labour (per hour)`, default_labour_rate: 72,
    },
  });
  await prisma.resource.upsert({
    where: { id: '5eed0052-0000-4000-8000-000000000001' },
    update: { name: `${MARKER} Lift 1`, is_active: true },
    create: {
      id: '5eed0052-0000-4000-8000-000000000001', site_id: kingSite.id,
      name: `${MARKER} Lift 1`, type: 'lift', display_order: 1, is_active: true,
    },
  });
  await prisma.costPerson.upsert({
    where: { id: '5eed0053-0000-4000-8000-000000000001' },
    update: { is_active: true },
    create: {
      id: '5eed0053-0000-4000-8000-000000000001', group_id: ID.kingsford,
      name: `${MARKER} Kingsford technician`, cost_type: 'salary', amount_pennies: 2_800_000,
      is_chargeable: true, contracted_hours_per_day: 8, working_days: [1, 2, 3, 4, 5],
      start_date: new Date('2025-01-06T00:00:00.000Z'), is_active: true,
    },
  });
  await prisma.cost.upsert({
    where: { id: '5eed0054-0000-4000-8000-000000000001' },
    update: { is_active: true },
    create: {
      id: '5eed0054-0000-4000-8000-000000000001', group_id: ID.kingsford,
      name: `${MARKER} Premises`, is_active: true,
      cadence: 'monthly', active_from: new Date('2025-01-01T00:00:00.000Z'),
    },
  });
  // A CUSTOMER IT CAN ACTUALLY TEXT. demo-subject-gate asks for one and says why in its own words:
  // "the SMS demo cannot complete" without it. Both phone columns, because the derived one is what
  // sendNotification reads and the raw one is what a human typed.
  await prisma.customer.upsert({
    where: { id: '5eed0055-0000-4000-8000-000000000001' },
    update: { phone: '07700 900412', phone_e164: '+447700900412' },
    create: {
      id: '5eed0055-0000-4000-8000-000000000001', group_id: ID.kingsford, site_id: kingSite.id,
      name: `${MARKER} Kingsford demo customer`, phone: '07700 900412', phone_e164: '+447700900412',
    },
  });
  note('nag content + textable customer', 6, 'Kingsford GB-GD2369');

  // MARKETBRIDGE NEEDS MONTHS THAT SOLD SOMETHING. rolling-12-gate asserts sold value is present in
  // the months that sold something AND that none of them is "a zero row masquerading as a month" —
  // so this plants a card and a paid invoice in each of the twelve months of its window, with
  // varying amounts. data-start-clip-gate reads the earliest of them as the tenant's first record.
  const mbCust = await prisma.customer.upsert({
    where: { id: '5eed0056-0000-4000-8000-000000000001' },
    update: {},
    create: {
      id: '5eed0056-0000-4000-8000-000000000001', group_id: ID.marketbridge, site_id: mbSite.id,
      name: `${MARKER} Marketbridge customer`, phone: '07700 900413', phone_e164: '+447700900413',
    },
    select: { id: true },
  });
  const mbVeh = await prisma.vehicle.upsert({
    where: { id: '5eed0057-0000-4000-8000-000000000001' },
    update: {},
    create: {
      id: '5eed0057-0000-4000-8000-000000000001', group_id: ID.marketbridge,
      registration: 'MB75 DEM', registration_normalized: 'MB75DEM', make: 'Seat', model: 'Leon',
    },
    select: { id: true },
  });
  // FIFTEEN MONTHS ENDING THIS ONE, not twelve fixed ones. The first version planted Sep 2025 to
  // Aug 2026 and rolling-12-gate reported "0 of 12 months: none in the window" — its window is the
  // twelve months ending NOW, which by then had moved to Dec 2026. A fixed range silently falls out
  // of a rolling window as time passes, which is the same defect as an unbounded record falling out
  // of every bounded query. Fifteen gives the window three months of margin at either end.
  // AND A LABOUR RATE FOR THE SITE. lib/dashboard-tiles.ts:736 skips any invoice whose site has no
  // rate — `if (rate == null) continue` — so without this row every month's revenue is dropped
  // before it is counted, silently and with no error anywhere.
  await prisma.serviceCatalogue.upsert({
    where: { id: '5eed0051-0000-4000-8000-000000000002' },
    // site_id IN THE UPDATE BRANCH. It was create-only, and the row already existed from an earlier
    // run, so the fix changed nothing and the rate stayed invisible — the same upsert mistake this
    // script already made once with the invoice dates.
    update: { default_labour_rate: 78, site_id: mbSite.id },
    create: {
      id: '5eed0051-0000-4000-8000-000000000002', group_id: ID.marketbridge,
      // site_id, NOT just group_id. lib/dashboard-tiles.ts:614 reads this table with
      // `site_id: { in: siteIds }` and keys the rate BY SITE, so a group-level row with site_id NULL
      // is invisible to it — while lib/setup-signals.ts:13 reads the same table ignoring site_id and
      // reports the rate as configured. One table, two readers, one of them silently empty-handed.
      site_id: mbSite.id,
      service_code: 'LABOUR_HR', name: `${MARKER} Labour (per hour)`, default_labour_rate: 78,
    },
  });

  // AND STAFF, BECAUSE CAPACITY IS WHAT MAKES A MONTH A MONTH. Two clauses asked for this without
  // naming it: rolling-12-gate's "NONE of them is a zero row masquerading as a month" tests
  // `sellableHours > 0`, and data-start-clip-gate divides by a utilisation ratio that is null
  // without sellable hours — reaching it as a TypeError on toFixed rather than a red clause.
  // Capacity counts only people employed IN the window, so these start before the first invoice.
  // ONE technician, not three, and REAL monthly hours. The first version gave Marketbridge three
  // staff and two charged hours a month, which is a utilisation of 0.27% — arithmetically fine and
  // useless to data-start-clip-gate, whose subject is that a clipped window and an unclipped one
  // DIFFER by more than five points. Two tiny ratios differ by almost nothing. One person at ~168
  // sellable hours a month against ~100 charged lands near 60%, and the months with capacity but no
  // sales (capacity starts two months before the first invoice, on purpose) dilute the unclipped
  // figure enough for the difference to be visible.
  for (let k = 0; k < 1; k++) {
    const pid = `5eed005c-0000-4000-8000-00000000000${k + 1}`;
    await prisma.costPerson.upsert({
      where: { id: pid },
      update: { is_active: true },
      create: {
        id: pid, group_id: ID.marketbridge, name: `${MARKER} Marketbridge technician ${k + 1}`,
        cost_type: 'salary', amount_pennies: 2_600_000 + k * 200_000, is_chargeable: true,
        contracted_hours_per_day: 8, working_days: [1, 2, 3, 4, 5], is_active: true,
        start_date: new Date(Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth() - 17, 1)),
      },
    });
    await prisma.costAllocation.upsert({
      where: { id: `5eed005d-0000-4000-8000-00000000000${k + 1}` },
      update: {},
      create: {
        id: `5eed005d-0000-4000-8000-00000000000${k + 1}`, group_id: ID.marketbridge,
        cost_person_id: pid, site_id: mbSite.id, percent: 100,
      },
    });
  }
  note('CostPerson + allocation', 2, 'Marketbridge GB-GD2236');

  let mbRows = 0;
  const MB_MONTHS = 15;
  const mbFirst = new Date(Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth() - (MB_MONTHS - 1), 14));
  for (let i = 0; i < MB_MONTHS; i++) {
    const when = new Date(Date.UTC(mbFirst.getUTCFullYear(), mbFirst.getUTCMonth() + i, 14));
    const cardId = `5eed0058-0000-4000-8000-0000000000${String(i + 10)}`;
    const invId = `5eed0059-0000-4000-8000-0000000000${String(i + 10)}`;
    const netPounds = 180 + i * 25;   // varying, so no month is a copy of another
    const grossPennies = Math.round(netPounds * 1.2 * 100);
    await prisma.jobCard.upsert({
      where: { id: cardId },
      update: {},
      create: {
        id: cardId, group_id: ID.marketbridge, site_id: mbSite.id, customer_id: mbCust.id,
        vehicle_id: mbVeh.id, status: 'paid', is_comeback: false, created_at: when,
        garage_notes: `${MARKER} reference demo month ${i + 1}`,
      },
    });
    await prisma.jobCardItem.upsert({
      where: { id: `5eed005a-0000-4000-8000-0000000000${String(i + 10)}` },
      update: {},
      create: {
        id: `5eed005a-0000-4000-8000-0000000000${String(i + 10)}`, job_card_id: cardId,
        item_type: 'labour', description: `${MARKER} service`, qty: 1, unit_price: netPounds, unit_cost: Math.round(netPounds * 0.4),
      },
    });
    await prisma.invoice.upsert({
      where: { id: invId },
      // amount_paid_pennies in the UPDATE branch as well: these rows already exist carrying a
      // figure, and a create-only fix changes nothing on a second run. That exact mistake has been
      // made twice in this file already (the invoice dates, then the line item_type).
      update: { date_issued: when, date_paid: when, issued_at: when, paid_at: when, amount_paid_pennies: null },
      create: {
        id: invId, group_id: ID.marketbridge, site_id: mbSite.id, job_card_id: cardId,
        series: 'chargeable', sequence_value: 5000 + i, invoice_number: `MB-${5000 + i}`,
        status: 'paid',
        company_name_snapshot: 'Marketbridge Garage (synthetic)',
        customer_name_snapshot: `${MARKER} Marketbridge customer`,
        vehicle_reg_snapshot: 'MB75 DEM', vehicle_desc_snapshot: 'Seat Leon',
        vat_registered_at_issue: true,
        date_issued: when, issued_at: when, date_paid: when, paid_at: when,
        // NO CACHED PAID FIGURE, AND NO Payment ROW — and the two facts are the same decision.
        // payment-invariant-gate holds two rules that both apply to this tenant:
        //   "nothing carries a paid figure without a ledger row to justify it"  (keyed on the CACHE)
        //   "no demo-tenant payment row exists while the demo is frozen"        (keyed on is_demo)
        // The first version of these rows set amount_paid_pennies and no Payment, which broke rule
        // one. Adding fifteen Payment rows then broke rule two. Neither rule is wrong and neither
        // deserves an override: a demo tenant is a THIRD category, one that issues documents and
        // keeps no ledger, and its consistent shape is a paid STATUS with no cached figure behind
        // it. `status: 'paid'` is what rolling-12-gate and data-start-clip-gate read; the cache is
        // what the invariant reads. Setting it null satisfies both, and asserts the category.
        amount_paid_pennies: null,
      },
    });
    await prisma.invoiceLine.upsert({
      where: { id: `5eed005b-0000-4000-8000-0000000000${String(i + 10)}` },
      update: { item_type: 'labour', labour_hours: 100, unit_price: netPounds, line_total: netPounds },
      create: {
        id: `5eed005b-0000-4000-8000-0000000000${String(i + 10)}`, invoice_id: invId,
        // item_type 'labour' AND labour_hours. lib/charged-labour.ts:124 reads item_type first and
        // returns zero centihours for anything else, so a line without it is revenue the sold tile
        // cannot see: the first version of these rows had neither, and rolling-12-gate reported
        // "0 of 12 months: none in the window" against fifteen paid invoices sitting right there.
        item_type: 'labour', labour_hours: 100,
        description: `${MARKER} service`, qty: 1, unit_price: netPounds,
        line_total: netPounds, line_vat: Math.round(netPounds * 0.2 * 100) / 100, vat_rate: 20, unit_cost: Math.round(netPounds * 0.4),
      },
    });
    mbRows += 4;
  }
  note('15 months of cards + issued invoices (no ledger)', mbRows, 'Marketbridge GB-GD2236');

  // CLEARING UP AFTER AN EARLIER VERSION OF THIS SEED. It created one Payment per Marketbridge
  // invoice; the rows above no longer do, and an upsert never removes what it stopped writing.
  const mbPaid = await prisma.payment.deleteMany({ where: { group_id: ID.marketbridge } });
  if (mbPaid.count) note('removed stale demo Payment rows', mbPaid.count, 'Marketbridge GB-GD2236');

  // ── AND WHAT IS STILL NOT HERE ──────────────────────────────────────────────────────────────
  say('\n── deliberately NOT created ───────────────────────────────────────────────');
  say('  StockDisposal on ZZ        after-sale-gate requires zero');
  say('  vehicle_sale invoice on ZZ historical-sale-gate requires zero');
  say('  ProviderConnection on ZZ   consent-reach-gate declines on any');
  say('  DueItemLine on ZZ          quote-line-order-gate sweeps them tenant-wide');

  const total = made.reduce((n, m) => n + m.n, 0);
  say(`\n${total} rows across ${made.length} categories. Re-running changes nothing.`);
  say('Check it with: node scripts/gate-db-health-gate.mjs');
} catch (e) {
  say(`\nFAILED: ${describeError(e)}`);
  process.exitCode = 1;
} finally {
  await prisma?.$disconnect();
}
