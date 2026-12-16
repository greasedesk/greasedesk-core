/**
 * File: scripts/gate-db-health-gate.mjs
 * IS THE STANDING DATA THERE? One red sentence instead of thirty confusing ones.
 * @gate-requires: db
 *
 * ── WHY ────────────────────────────────────────────────────────────────────────────────────────
 * Around thirty gates open by looking for a standing job card, invoice, thread, staff member, tax
 * rate or payment method on ZZ. On a database where scripts/seed-test-db.mjs has not run they find
 * none, and each reports it in its own words — "no ZZ job card", "no issued ZZ invoice with lines",
 * "no INSTANT payment method on ZZ", "a Payment row was written — NONE", "£0.00" twelve times. All
 * thirty are the same fact about the database and none of them says so.
 *
 * This gate says it once, first in the core tier, and names the command.
 *
 * ── IT CHECKS SHAPE, NOT PRESENCE ──────────────────────────────────────────────────────────────
 * A health check that counted rows would be a guard whose premise expires the first time the seed
 * changes: 23 rows present, every clause green, and the invoice everybody needs paid in a closed
 * month is sitting there dated today. So each clause below asserts the PROPERTY the dependent gates
 * actually select on — `instant` behaviour, not "a payment method"; a non-comeback WIP card, not "a
 * card"; an invoice paid before the first of this month, not "a paid invoice". Those are the
 * predicates copied from the gates themselves, and a seed that satisfies a count while failing a
 * predicate is exactly the failure this is here to catch.
 *
 * It does NOT assert row counts beyond "at least one". Pinning 6 cards would make every future
 * addition to the seed a red in a gate that has no opinion about how many cards a garage has.
 *
 * ── AND IT DOES NOT CREATE ANYTHING ────────────────────────────────────────────────────────────
 * Read-only, start to finish. A health check that seeded what it found missing would always pass.
 */
import './_gate-preflight.mjs';
const { gatePrisma, describeError } = await import('./_gate-preflight.mjs');
import './_ts.mjs';
const prisma = await gatePrisma();

const ZZ = 'c75ac44e-250a-4c90-98ba-a8326e98dad5';
const SEED_CMD = 'node scripts/seed-test-db.mjs';
const out = [];
const check = (n, ok, d = '') => { out.push(ok ? 'P' : 'F'); console.log(`${ok ? '✓' : '✗'} ${n}${d ? `  — ${d}` : ''}`); };

const NOW = new Date();
/**
 * revenue-period-gate:45's OWN window, copied as the literal it is: `new Date('2026-08-01')`. The
 * first version of this gate used the first of the CURRENT month, reasoning that "paid in a closed
 * month" was the property. That predicate is weaker than the gate's, so this clause went green while
 * revenue-period-gate carried on throwing "no ZZ invoice paid before the current month" — a health
 * check certifying a database its dependant rejects. If that gate's window moves, this moves with it.
 */
const REVENUE_WINDOW_FROM = new Date('2026-08-01');

try {
  // ── THE TENANTS, WHICH ARE A DIFFERENT SCRIPT'S JOB ─────────────────────────────────────────
  const zz = await prisma.group.findUnique({ where: { id: ZZ }, select: { ref: true } });
  const zzus = await prisma.group.findFirst({ where: { ref: 'US-GD2175' }, select: { id: true } });
  check('ZZ Gate Garage exists', !!zz, zz?.ref ?? 'MISSING — run node scripts/provision-test-tenants.mjs');
  check('ZZUS Motors exists', !!zzus, zzus ? 'US-GD2175' : 'MISSING — run node scripts/provision-test-tenants.mjs');
  if (!zz || !zzus) throw new Error('the tenants are not provisioned; nothing below can be true');

  console.log('\n— what a garage must have before anything can be priced —');
  const rate = await prisma.taxRate.findFirst({ where: { group_id: ZZ }, select: { percentage: true } });
  check('ZZ has a tax rate', !!rate, rate ? `${rate.percentage}%` : 'none — every invoice figure on this tenant is unpriceable');

  // `instant` BY NAME: counter-payment-gate and refund-tab-gate both select on the behaviour, and a
  // `windowed` method sends the invoice to paid_pending instead, which is a different state.
  const instant = await prisma.paymentMethod.count({ where: { group_id: ZZ, behaviour: 'instant', active: true } });
  check('  …and an ACTIVE INSTANT payment method', instant > 0,
    `${instant} — windowed would not do; counter-payment-gate selects on behaviour`);

  const billing = await prisma.groupBilling.count({ where: { group_id: ZZ } });
  check('  …and a billing row', billing === 1, `${billing} — free-reconcile-gate throws P2025 without it`);

  console.log('\n— the standing cards —');
  const wip = await prisma.jobCard.count({ where: { group_id: ZZ, status: 'in_progress', is_comeback: false } });
  check('a non-comeback WIP card', wip > 0, `${wip} — wip-derivation-gate asks for this one by name; a comeback values at £0`);
  const quoted = await prisma.jobCard.count({ where: { group_id: ZZ, status: 'quoted', quoteVersions: { some: {} } } });
  check('a quoted card with a quote on it', quoted > 0, `${quoted} — quote-invoice-sms-gate needs the Quote tab open`);
  // TWO OF THEM, differing in REACHABILITY. quote-invoice-sms-gate needs a textable owner for the
  // recipient assertions AND an unreachable one for the hand-over branch, and `card ?? textCard`
  // means one card satisfying both halves is not enough — it throws for want of the second.
  const textable = await prisma.jobCard.count({
    where: { group_id: ZZ, status: 'quoted', quoteVersions: { some: {} }, customer: { phone_e164: { not: null } } },
  });
  const unreachable = await prisma.jobCard.count({
    where: { group_id: ZZ, status: 'quoted', quoteVersions: { some: {} }, customer: { phone_e164: null, email: null } },
  });
  check('  …one whose owner is textable AND one who is not', textable > 0 && unreachable > 0,
    `${textable} textable, ${unreachable} hand-over — the gate needs both branches`);
  // THE HALF THE FIRST VERSION GOT WRONG. It checked reachability and stopped, so it went green
  // while quote-invoice-sms-gate threw for want of "a card that is sendable, has an open Quote tab,
  // and is textable". The Quote TAB is the other half: lib/jobcard-tabs:11 makes it reachable only
  // once Details is complete, a locked chip renders disabled, and quoteTabOpens() asks the real page
  // whether it is enabled. Both branches need the flag, or neither card is a candidate.
  const detailsDone = await prisma.jobCard.count({
    where: { group_id: ZZ, status: 'quoted', quoteVersions: { some: {} }, stage_details_done: true },
  });
  check('  …and both have Details complete, so the Quote tab is not locked', detailsDone >= 2,
    `${detailsDone} of ${quoted} — a locked chip is disabled, and quoteTabOpens() reads isEnabled()`);
  // NO PHOTO CLAUSE, on purpose. The seed plants none: tenant-export-gate asserts an EXACT photo
  // count across the tenant over fixtures it makes itself, and any standing row breaks it. Asserted
  // from the other side instead, below, among the things that must stay absent.
  const clutch = await prisma.jobCardItem.aggregate({
    where: {
      description: 'Clutch replacement',
      job_card: { is: { group_id: ZZ, status: { in: ['accepted', 'in_progress'] }, is_comeback: false, invoice: { is: null } } },
    },
    _sum: { unit_price: true },
  });
  check('an uninvoiced WIP line described “Clutch replacement”', Number(clutch._sum.unit_price ?? 0) > 0,
    `£${Number(clutch._sum.unit_price ?? 0).toFixed(2)} — wip-derivation-gate aggregates on that exact description`);

  console.log('\n— the standing invoices, in the three states they are needed in —');
  const issued = await prisma.invoice.count({
    where: { group_id: ZZ, status: 'issued', series: 'chargeable', lines: { some: {} }, amount_paid_pennies: null },
  });
  check('an issued, unpaid invoice WITH LINES', issued > 0,
    `${issued} — "no issued ZZ invoice with lines" is the sentence four gates print`);
  check('  …and more than one, so a gate that mutates one leaves another', issued > 1,
    `${issued} — refund and credit-note gates each take one and write to it`);
  // NOT DATED TODAY. counter-payment-gate wants one "issued on or before" a month boundary it picks
  // itself, and threw against a seed that stamped them with the day it ran. Seven days is the
  // loosest form of the rule that still fails a seed dated today.
  const weekAgo = new Date(NOW.getTime() - 7 * 86_400_000);
  const backdated = await prisma.invoice.count({
    where: { group_id: ZZ, status: 'issued', series: 'chargeable', lines: { some: {} }, date_issued: { lt: weekAgo } },
  });
  check('  …and at least one issued more than a week ago', backdated > 0,
    `${backdated} — counter-payment-gate selects on the issue date, not just the state`);

  // THE CLOSED MONTH IS THE POINT, not the paid flag. revenue-period-gate takes the invoice's own
  // paid month as the closed month under test, so one paid today proves nothing: "closed" and
  // "current" would be the same window. This is its where clause, copied.
  const closed = await prisma.invoice.findFirst({
    where: {
      group_id: ZZ, status: 'paid', series: 'chargeable', lines: { some: {} },
      OR: [{ date_paid: { lt: REVENUE_WINDOW_FROM } }, { AND: [{ date_paid: null }, { paid_at: { lt: REVENUE_WINDOW_FROM } }] }],
    },
    select: { id: true, invoice_number: true, date_paid: true, amount_paid_pennies: true },
  });
  check(`an invoice paid before ${REVENUE_WINDOW_FROM.toISOString().slice(0, 10)}`, !!closed,
    closed ? `${closed.invoice_number} paid ${closed.date_paid?.toISOString().slice(0, 10)}`
      : 'none — revenue-period-gate cannot demonstrate a closed month');

  // TWO PAID INVOICES, not one. revenue-period-gate picks its primary fixture by the window above
  // and then throws `need a second ZZ invoice` — it points a payment at another paid invoice to make
  // site_id disagree. A clause whose subject is two rows disagreeing cannot be satisfied by one row.
  const paidCount = await prisma.invoice.count({ where: { group_id: ZZ, status: 'paid', series: 'chargeable' } });
  check('  …and a SECOND paid invoice beside it', paidCount >= 2,
    `${paidCount} — revenue-period-gate needs another to point a mismatched payment at`);

  // A PAID FIGURE NEEDS A LEDGER ROW BEHIND IT, and payment-invariant-gate says so platform-wide.
  // The seed's first version set amount_paid_pennies with no Payment row and taught the suite that
  // the invariant has exceptions. Asserted here, at the seed's door, and as a SUM rather than a
  // count: a ledger row for the wrong figure satisfies "one exists" and fails reconciliation.
  const ledger = closed ? await prisma.payment.aggregate({
    where: { invoice_id: closed.id, status: 'succeeded' }, _sum: { amount_pennies: true },
  }) : null;
  check('  …with a Payment row for exactly that amount', !!closed
    && (ledger?._sum.amount_pennies ?? null) === closed.amount_paid_pennies,
    `ledger ${ledger?._sum.amount_pennies ?? 'none'}p vs invoice ${closed?.amount_paid_pennies ?? '—'}p`);

  console.log('\n— the thread, and the people —');
  const thread = await prisma.messageThread.findFirst({ where: { group_id: ZZ }, select: { vehicle_id: true } });
  check('a ZZ thread', !!thread, thread ? 'one' : 'none — messages-tab-gate has nothing to work against');
  // BOTH HALVES. messages-tab-gate prints two sentences, and a thread whose car has no card
  // satisfies the first and fails the second — which read as a messages defect, not a seed gap.
  const cardOnThreadCar = thread
    ? await prisma.jobCard.count({ where: { group_id: ZZ, vehicle_id: thread.vehicle_id } }) : 0;
  check('  …whose vehicle carries a card', cardOnThreadCar > 0,
    `${cardOnThreadCar} — the gate needs the card as well as the thread`);

  const staff = await prisma.costPerson.count({ where: { group_id: ZZ, is_active: true, start_date: { not: null } } });
  check('active staff WITH a start date', staff > 0,
    `${staff} — employedDuring excludes a person with no start, so they cost £0 in every month`);
  const events = await prisma.employmentEvent.count({ where: { group_id: ZZ } });
  check('  …and their employment history', events > 0, `${events} — the HR reads come from events, not the columns`);

  console.log('\n— the cross-tenant subject three gates decline without —');
  const foreignVehicle = await prisma.vehicle.count({ where: { group_id: { not: ZZ } } });
  check('a vehicle on another tenant', foreignVehicle > 0,
    `${foreignVehicle} — marketing-send-gate and mot-refresh-gate decline without one`);
  const foreignLine = await prisma.jobCardItem.count({ where: { job_card: { group_id: { not: ZZ } } } });
  check('  …and a job-card line on another tenant', foreignLine > 0,
    `${foreignLine} — quote-line-order-gate declines without one`);

  console.log('\n— the platform rate the pay page cannot render without —');
  // EVERY VALUE ASSERTED, not just the row's existence. application-fee-gate pins all four, and a
  // row at the wrong rate would satisfy "one exists" while changing every fee the page quotes.
  const fee = await prisma.applicationFeeRate.findFirst({
    where: { group_id: null, country_code: 'GB', currency: 'GBP' },
    select: { basis_points: true, vat_treatment: true, effective_from: true },
  });
  check('the platform GB/GBP application fee rate exists', !!fee,
    fee ? 'found' : 'none — pay-predicate refuses to invent one, and three pay pages never render');
  check('  …at 25bp, not_registered, from 2026-08-15', fee?.basis_points === 25
    && fee?.vat_treatment === 'not_registered'
    && fee?.effective_from?.toISOString().slice(0, 10) === '2026-08-15',
    `${fee?.basis_points}bp ${fee?.vat_treatment} from ${fee?.effective_from?.toISOString().slice(0, 10) ?? '—'}`);

  console.log('\n— and a tenant that is NOT VAT registered —');
  // is_internal TRUE, not merely vat_registered false. The looser clause was green on the first run
  // and for the wrong reason: the only non-VAT tenant here was GB-GD2490 "Mechanics Unlimited", a
  // leftover a signup gate created on 2026-10-28 and carrying is_internal NULL. A fixture the suite
  // depends on cannot be a row another gate is entitled to delete, and a clause that a leftover
  // satisfies reports the presence of a fixture nobody placed.
  const nonVat = await prisma.group.count({ where: { vat_registered: false, is_internal: true } });
  check('a DELIBERATE non-VAT tenant', nonVat > 0,
    `${nonVat} — with none, the whole not-registered half of the pricing code has no subject here`);
  // A SECOND, DIFFERENT SUBJECT WEARING THE SAME LABEL. Not VAT-REGISTERED (a UK garage below the
  // threshold) and not ON VAT AT ALL (another tax regime) are different facts in different columns,
  // and tax-display-gate wants the second one. Both asserted, so neither can stand in for the other.
  const otherRegime = await prisma.group.findFirst({
    where: { tax_model: { not: 'vat' } }, select: { ref: true, tax_model: true, tax_label: true },
  });
  check('  …and one on another tax REGIME entirely', !!otherRegime,
    `${otherRegime?.ref ?? 'NONE'} — tax-display-gate selects tax_model != 'vat', which vat_registered does not answer`);
  // THE LABEL, NOT JUST THE MODEL. lib/tax.ts:90 renders every visible string from tax_label and
  // reads tax_model only to decide whether the regime is implemented. A tenant with the model moved
  // and the label left behind reads "Sales Tax" to the code and "VAT" to the user.
  check('  …whose LABEL agrees with its model', !!otherRegime?.tax_label && !/vat/i.test(otherRegime.tax_label),
    `tax_model=${otherRegime?.tax_model} but tax_label=${otherRegime?.tax_label ?? 'NULL'}`);

  // ── WHAT MUST STILL BE ABSENT ───────────────────────────────────────────────────────────────
  // The seed's restraint is as much a property as its content, and a later edit that "helpfully"
  // adds a car sale to ZZ would turn two green gates red somewhere else entirely. Asserted here, at
  // the seed's own door, where the message can name the cause.
  console.log('\n— and what the seed must NOT have put on ZZ —');
  const disposals = await prisma.stockDisposal.count({ where: { group_id: ZZ } });
  check('no stock disposal on ZZ', disposals === 0, `${disposals} — after-sale-gate requires zero`);
  const carSales = await prisma.invoice.count({ where: { group_id: ZZ, series: 'vehicle_sale' } });
  check('no car-sale invoice on ZZ', carSales === 0, `${carSales} — historical-sale-gate requires zero`);
  const conns = await prisma.providerConnection.count({ where: { group_id: ZZ } });
  check('no provider connection on ZZ', conns === 0, `${conns} — consent-reach-gate declines on any`);
  const photos = await prisma.jobCardPhoto.count({ where: { group_id: ZZ } });
  check('no standing photo on ZZ', photos === 0,
    `${photos} — tenant-export-gate asserts an EXACT photo count over its own fixtures`);

  // ── EVERY PAID FIGURE THE SEED PLANTS HAS A LEDGER ROW BEHIND IT ────────────────────────────
  // Not a count of payments — a count of invoices that claim money with nothing to justify it,
  // which is the shape payment-invariant-gate goes red on. Asserted across ALL seeded tenants and
  // not just ZZ: the fifteen Marketbridge invoices were added with no Payment rows, and the ZZ-only
  // clauses above all stayed green while a tenant-wide invariant broke. The sum is checked too,
  // because a ledger row for the wrong amount satisfies a count and fails reconciliation.
  // Resolved by `ref`, which is @unique — never findFirst by NAME, which groups legitimately share.
  const SEEDED = (await prisma.group.findMany({
    where: { ref: { in: ['GB-GD2141', 'US-GD2175', 'GB-GDZZNV', 'GB-GD2369', 'GB-GD2236'] } },
    select: { id: true },
  })).map((g) => g.id);
  check('the invariant below is scoped to all five seeded tenants', SEEDED.length === 5,
    `${SEEDED.length} of 5 resolved — a short list would narrow the check without saying so`);
  const claiming = await prisma.invoice.findMany({
    where: { group_id: { in: SEEDED }, amount_paid_pennies: { not: null, gt: 0 } },
    select: { id: true, invoice_number: true, group_id: true, amount_paid_pennies: true },
  });
  const sums = await prisma.payment.groupBy({
    by: ['invoice_id'], where: { invoice_id: { in: claiming.map((i) => i.id) }, status: 'succeeded' },
    _sum: { amount_pennies: true },
  });
  const paidFor = new Map(sums.map((r) => [r.invoice_id, r._sum.amount_pennies ?? 0]));
  const noLedger = claiming.filter((i) => !paidFor.has(i.id));
  check('every seeded invoice claiming payment has a Payment row', noLedger.length === 0,
    `${noLedger.length} without one${noLedger.length ? `: ${noLedger.slice(0, 3).map((i) => i.invoice_number).join(', ')}` : ''} — payment-invariant-gate reports these tenant-wide`);
  const mismatched = claiming.filter((i) => paidFor.has(i.id) && paidFor.get(i.id) !== i.amount_paid_pennies);
  check('  …and the ledger AGREES with the figure on the document', mismatched.length === 0,
    `${mismatched.length} disagree${mismatched.length ? `: ${mismatched.slice(0, 3).map((i) => `${i.invoice_number} doc=${i.amount_paid_pennies} ledger=${paidFor.get(i.id)}`).join('; ')}` : ''}`);

  // ── AND THE THIRD CATEGORY: A TENANT THAT ISSUES DOCUMENTS AND KEEPS NO LEDGER ──────────────
  // payment-invariant-gate forbids a demo tenant any Payment row at all, which is why the seeded
  // demo's invoices carry `status: 'paid'` and a NULL cache rather than a figure with rows behind
  // it. Pinned here because it is the kind of shape a later "the seed should be more realistic"
  // edit undoes without noticing: both of this seed's attempts at it broke one rule or the other.
  const demoIds = (await prisma.group.findMany({ where: { is_demo: true }, select: { id: true } })).map((g) => g.id);
  const demoLedger = await prisma.payment.count({ where: { group_id: { in: demoIds } } });
  check('no demo tenant carries a Payment row', demoLedger === 0,
    `${demoLedger} across ${demoIds.length} demo tenant(s) — payment-invariant-gate forbids any`);
  const demoCache = await prisma.invoice.count({ where: { group_id: { in: demoIds }, amount_paid_pennies: { not: null } } });
  check('  …nor a cached paid figure it could not justify', demoCache === 0,
    `${demoCache} invoice(s) with a cache and no ledger available to back it`);
} catch (e) {
  check('health check completed', false, describeError(e).slice(0, 300));
} finally {
  const failures = out.filter((c) => c === 'F').length;
  if (failures) {
    console.log(`\n  THE GATE DATABASE IS MISSING ITS STANDING DATA — run \`${SEED_CMD}\``);
    console.log('  Until it has, around thirty gates will report this same gap in their own words.');
  }
  console.log(`\n${failures} failures of ${out.length}`);
  await prisma.$disconnect();
  process.exit(failures ? 1 : 0);
}
