/**
 * File: scripts/advisory-overdue-gate.mjs
 * @gate-requires: db, server
 * AN ADVISORY IS OVERDUE IF ITS MILEAGE **OR** ITS DATE HAS PASSED — JUDGED AS AT THE DOCUMENT'S
 * OWN DATE, NEVER "NOW".
 *
 * ── THE DEFECT THIS EXISTS FOR ──────────────────────────────────────────────────────────────────
 * On invoice 100003439 (TMBS) lines (2) and (6) read "overdue by 16,000 miles …" and line (5) read
 * "Next brake fluid change due by May 2026" — a date seven months in the past, printed as though it
 * were still ahead of the customer. dueLabel's only comparison input was `atMiles`, so the `date`
 * branch was one line with no comparison in it and could never say overdue whatever the date.
 *
 * ── WHY THE DATE LEG WAS LEFT OUT, AND WHY THAT REASONING NO LONGER APPLIES ─────────────────────
 * The parameter doc on dueLabel says it plainly: "Whether a DATE has passed depends on when you
 * read the paper, and an invoice's text is frozen — a document that silently became 'overdue'
 * between printings would be making a claim nobody wrote." That was right, and it was an argument
 * against comparing to NOW. Anchoring to the document's own date (`documentDate ?? issuedAt`) makes
 * the date leg a fact about the VISIT, exactly as the departure odometer already made the mileage
 * leg one. A document minted in June 2026 saying "was due by May 2026" says the same thing in 2030.
 *
 * ── WHAT THIS GATE WILL NOT LET HAPPEN ──────────────────────────────────────────────────────────
 * Invoices already issued must reprint as they were sent — same words, same styling, every surface.
 * Two separate mechanisms, asserted separately:
 *   · WORDS — `asOf` is optional and null means "no date comparison", so every caller that does not
 *     pass one gets the wording it got before, byte for byte. Section 1 pins that against a string
 *     captured from the live generator BEFORE any of this was written.
 *   · STYLING — the frozen block is plain text, so styling it means knowing which lines are
 *     overdue. Grepping each line for the word would restyle every document already in a customer's
 *     hands, because the mileage leg has printed "overdue" since August. So the line numbers are
 *     frozen beside the text in `Invoice.due_items_overdue_snapshot`, and NULL — every document
 *     minted before this — takes the unstyled path. Section 6 asserts that from the rendered page.
 *
 * Fixtures on ZZ Gate Garage only. Never TMBS. Throwaway rows, removed in the finally.
 */
import './_gate-preflight.mjs';
const { gatePrisma, zzSite, describeError, serverReady, gateOrigin, declineClause, reportDeclined } = await import('./_gate-preflight.mjs');
import './_ts.mjs';
// gatePrisma, not lib/db's client: gate children get the pool limits and the transient-retry
// setting. The lib functions called below use lib/db internally, which is the same database.
const prisma = await gatePrisma();
// DbNull, not null. On a Json? column Prisma reads a bare `null` as JSON null — the literal value
// `null` INSIDE the document — and only Prisma.DbNull writes a SQL NULL. The whole pre-change
// branch keys on SQL NULL, so getting this wrong would plant a document that is not the shape it
// claims to be and quietly prove nothing.
const { Prisma } = await import('@prisma/client');
const D = await import('../lib/due-items.ts');
const { issueInvoiceForCard } = await import('../lib/invoice-issue.ts');
const { buildInvoiceDoc } = await import('../lib/invoice-doc.ts');
const { freezeQuoteVersion } = await import('../lib/quote-version.ts');
const { acceptQuote } = await import('../lib/quote-acceptance.ts');
const { writeAudit } = await import('../lib/audit.ts');
const S = await import('../lib/invoice-snapshots.ts');
const { readFileSync, writeFileSync, mkdtempSync, rmSync } = await import('node:fs');
const { execFileSync } = await import('node:child_process');
const { tmpdir } = await import('node:os');
const { join } = await import('node:path');
const { chromium } = await import('playwright-core');

const ZZ = 'c75ac44e-250a-4c90-98ba-a8326e98dad5';
const BASE = gateOrigin();
const PREFIX = 'ZZOVD';
const out = [];
const declined = [];
const check = (n, ok, d = '') => { out.push(ok ? 'P' : 'F'); console.log(`${ok ? '✓' : '✗'} ${n}${d ? `  — ${d}` : ''}`); };

// AS AT A FIXED DATE, so no clause depends on the day it runs. `today-is-a-working-day` the hard
// way: a gate whose expectations move with the calendar reports the calendar, not the code.
const AS_AT = new Date('2026-12-01T00:00:00Z');
const AT_MILES = 68_360;

const item = (over) => ({
  description: 'x', dueBasis: 'mileage', dueDate: null, dueMileage: null,
  dueDatePrecision: 'day', countdownMiles: null, ...over,
});
const MILEAGE_PAST = item({ description: 'Front discs and pads', dueBasis: 'mileage', dueMileage: 68_120 });
const DATE_PAST    = item({ description: 'Next brake fluid change', dueBasis: 'date', dueDate: '2026-05-01', dueDatePrecision: 'month' });
const NOT_YET      = item({ description: 'Rear pads', dueBasis: 'mileage', dueMileage: 90_000 });
const NEXT_SERVICE = item({ description: 'Air filter', dueBasis: 'next_service' });
const WF_DATE_PAST = item({ description: 'Cambelt', dueBasis: 'whichever_first', dueDate: '2024-10-01', dueMileage: 90_000, dueDatePrecision: 'month' });
const WF_MILES_PAST= item({ description: 'Coolant', dueBasis: 'whichever_first', dueDate: '2025-01-01', dueMileage: 68_120, dueDatePrecision: 'month' });
const FIVE = [MILEAGE_PAST, DATE_PAST, NOT_YET, NEXT_SERVICE, WF_DATE_PAST];
const MOT = new Date(Date.UTC(2027, 8, 22));

let fix = null;
let browser = null;
try {
// ── 1. THE WORDING WITHOUT AN `asOf` IS BYTE-FOR-BYTE WHAT IT WAS ───────────────────────────────
// MEASURED, NOT COMPOSED. This string was captured by calling the live printedNeedsBlock on
// 2026-12-16 BEFORE a line of the overdue work was written, and pasted here. It is the only clause
// in the suite that can tell "the default path is untouched" from "the default path is whatever I
// changed it to" — a string I typed from the spec would agree with my change by construction.
// Line (3) in it IS the reported defect, preserved deliberately: this is the page customers were
// handed, and a reprint has to reproduce it.
console.log('\n— the default path, against a string captured before the change —');
const BEFORE = '(1) MOT Expiry 22 September 2027\n'
  + '(2) Front discs and pads overdue by 240 miles — was due at 68,120 miles\n'
  + '(3) Next brake fluid change due by May 2026\n'
  + '(4) Rear pads due at 90,000 miles\n'
  + '(5) Air filter due at the next service\n'
  + '(6) Cambelt due at 90,000 miles or by October 2024, whichever comes first';
const plain = D.printedNeedsBlock({ motExpiry: MOT, atMiles: AT_MILES, items: FIVE });
check('with no asOf the block is byte-for-byte what it was before this change',
  plain.text === BEFORE,
  plain.text === BEFORE ? '6 lines identical' : `DIFFERS:\n${JSON.stringify(plain.text)}`);
check('  …and it reports NO judgement, which is what NULL in the column means',
  plain.overdueLines === null,
  `${JSON.stringify(plain.overdueLines)} — an empty array would claim the lines were judged and found clear`);

// ── 2. EACH SHAPE, AS AT THE DOCUMENT'S DATE ────────────────────────────────────────────────────
console.log('\n— the five shapes, judged as at 1 December 2026 —');
const lbl = (it) => D.printedDueLabel(it, AT_MILES, AS_AT);
check('a DATE-ONLY item whose date has passed is overdue, and says what it was',
  lbl(DATE_PAST) === 'overdue — was due by May 2026', JSON.stringify(lbl(DATE_PAST)));
check('a MILEAGE item already passed is unchanged — the mileage leg always said this',
  lbl(MILEAGE_PAST) === 'overdue by 240 miles — was due at 68,120 miles', JSON.stringify(lbl(MILEAGE_PAST)));
check('an item NOT yet due is untouched',
  lbl(NOT_YET) === 'due at 90,000 miles', JSON.stringify(lbl(NOT_YET)));
check('"due at the next service" is untouched — it has no clock to be past',
  lbl(NEXT_SERVICE) === 'due at the next service', JSON.stringify(lbl(NEXT_SERVICE)));
check('whichever_first with the DATE passed and the mileage not: the date closes the either/or',
  lbl(WF_DATE_PAST) === 'overdue — was due by October 2024, also set for 90,000 miles',
  JSON.stringify(lbl(WF_DATE_PAST)));
check('whichever_first with the MILEAGE passed is unchanged, "also set for" half included',
  lbl(WF_MILES_PAST) === 'overdue by 240 miles — was due at 68,120 miles, also set for January 2025',
  JSON.stringify(lbl(WF_MILES_PAST)));
// THE DISCRIMINATOR. Without this the six above could all be constants: same function, same item,
// one with a date to judge against and one without, must differ.
check('  …and the SAME item with no asOf still reads as it always did',
  D.printedDueLabel(DATE_PAST, AT_MILES) === 'due by May 2026'
  && D.printedDueLabel(WF_DATE_PAST, AT_MILES) === 'due at 90,000 miles or by October 2024, whichever comes first',
  'one function, two answers, so neither result is a constant');

// ── 3. THE BOUNDARY — ON THE DAY IS DUE, NOT OVERDUE ───────────────────────────────────────────
// The mileage leg already rules that "EXACTLY ON THE TARGET IS DUE, NOT OVERDUE". The date leg has
// to agree, and a MONTH-precision date has to run to the END of its month: "due by May 2026" is a
// deadline of 31 May, and a document dated 15 May must not call it late.
console.log('\n— the boundary, both precisions —');
const on = (iso, precision, asOf) => D.printedDueLabel(item({ dueBasis: 'date', dueDate: iso, dueDatePrecision: precision }), null, asOf);
check('a DAY-precision date is due, not overdue, on the day itself',
  on('2026-12-01', 'day', AS_AT) === 'due by 1 December 2026', JSON.stringify(on('2026-12-01', 'day', AS_AT)));
check('  …and overdue the day after',
  on('2026-11-30', 'day', AS_AT) === 'overdue — was due by 30 November 2026', JSON.stringify(on('2026-11-30', 'day', AS_AT)));
check('a MONTH-precision date is NOT overdue partway through its own month',
  on('2026-12-01', 'month', new Date('2026-12-15T00:00:00Z')) === 'due by December 2026',
  `${JSON.stringify(on('2026-12-01', 'month', new Date('2026-12-15T00:00:00Z')))} — "by December" means by the END of December`);
check('  …and IS overdue once the month has ended',
  on('2026-11-01', 'month', AS_AT) === 'overdue — was due by November 2026', JSON.stringify(on('2026-11-01', 'month', AS_AT)));

// ── 4. THE BLOCK, AND WHICH LINES IT MARKS ─────────────────────────────────────────────────────
console.log('\n— the block as at the document date —');
const judged = D.printedNeedsBlock({ motExpiry: MOT, atMiles: AT_MILES, items: FIVE, asOf: AS_AT });
check('line 3 now reads overdue', /\(3\) Next brake fluid change overdue — was due by May 2026/.test(judged.text ?? ''),
  JSON.stringify((judged.text ?? '').split('\n')[2]));
check('the overdue lines are named by NUMBER, 1-based into the block',
  JSON.stringify(judged.overdueLines) === JSON.stringify([2, 3, 6]),
  `${JSON.stringify(judged.overdueLines)} — (2) mileage, (3) date, (6) whichever_first by date`);
check('  …and the MOT line is not among them', !(judged.overdueLines ?? []).includes(1),
  'an MOT expiry is a DVSA fact with no due basis — judging it is a separate decision, not this one');
check('nothing overdue yields an EMPTY array, not null', (() => {
  const r = D.printedNeedsBlock({ motExpiry: null, atMiles: AT_MILES, items: [NOT_YET], asOf: AS_AT });
  return Array.isArray(r.overdueLines) && r.overdueLines.length === 0;
})(), 'judged-and-clear is a different fact from never-judged, and the column has to tell them apart');

// ── 5. THE REGISTER KNOWS ABOUT THE NEW COLUMN ─────────────────────────────────────────────────
console.log('\n— the column is declared —');
check('due_items_overdue_snapshot has a declared re-issue policy',
  S.snapshotPolicy('due_items_overdue_snapshot')?.policy === 'rebuild',
  String(S.snapshotPolicy('due_items_overdue_snapshot')?.policy));
check('  …and it rebuilds beside the text it describes',
  S.REBUILT_ON_REISSUE.includes('due_items_overdue_snapshot') && S.REBUILT_ON_REISSUE.includes('due_items_snapshot'),
  'the markers and the prose must not be able to disagree about one document');

// ── 6. A REAL DOCUMENT, MINTED NOW ─────────────────────────────────────────────────────────────
console.log('\n— a document minted through the real path —');
const site = await zzSite(prisma);
const owner = await prisma.user.findFirst({ where: { group_id: ZZ, email: 'owner@zzgategarage.test' }, select: { id: true } });
const cust = await prisma.customer.create({ data: { group_id: ZZ, name: `${PREFIX} Fixture`, phone: '07700 900918' }, select: { id: true } });
const veh = await prisma.vehicle.create({
  data: { group_id: ZZ, registration: 'ZZ77OVD', registration_normalized: 'ZZ77OVD', make: PREFIX, model: `${PREFIX} Saloon`, mot_expiry: MOT },
  select: { id: true } });
await prisma.vehicleOwnership.create({ data: { vehicle_id: veh.id, customer_id: cust.id, is_current: true } });
const card = await prisma.jobCard.create({
  data: { group_id: ZZ, site_id: site.id, customer_id: cust.id, vehicle_id: veh.id, status: 'quoted', odometer_in: AT_MILES },
  select: { id: true } });
fix = { cust: cust.id, veh: veh.id, card: card.id, items: [], invoice: null, stale: null, staleCust: null, staleVeh: null, staleCard: null };
await prisma.jobCardItem.create({ data: { job_card_id: card.id, item_type: 'labour', description: `${PREFIX} work`,
  qty: 1, unit_price: 100, vat_rate: 20, vat_amount: 20, labour_hours: 1 } });
for (const it of [MILEAGE_PAST, DATE_PAST, NOT_YET]) {
  const row = await prisma.vehicleDueItem.create({
    data: { group_id: ZZ, vehicle_id: veh.id, found_on_job_card_id: card.id, description: it.description,
      due_basis: it.dueBasis, due_date: it.dueDate ? new Date(`${it.dueDate}T00:00:00Z`) : null,
      due_date_precision: it.dueDatePrecision, due_mileage: it.dueMileage, customer_response: 'declined',
      response_at: new Date() },
    select: { id: true } });
  fix.items.push(row.id);
}
await freezeQuoteVersion({ groupId: ZZ, jobCardId: card.id, vatRegistered: true, taxLabel: 'VAT' });
await prisma.$transaction(async (tx) => {
  await acceptQuote(tx, { groupId: ZZ, jobCardId: card.id, via: 'counter', actorUserId: owner.id, attested: null, at: new Date() });
});
let invId = null;
await prisma.$transaction(async (tx) => { invId = await issueInvoiceForCard(tx, card.id, ZZ); }, { timeout: 30000 });
fix.invoice = invId;
const minted = await prisma.invoice.findUnique({
  where: { id: invId }, select: { due_items_snapshot: true, due_items_overdue_snapshot: true, date_issued: true } });
check('the mint judged the block and froze which lines were overdue',
  Array.isArray(minted.due_items_overdue_snapshot), JSON.stringify(minted.due_items_overdue_snapshot));
check('  …and the date-only advisory printed as overdue on the document',
  /Next brake fluid change overdue — was due by May 2026/.test(minted.due_items_snapshot ?? ''),
  JSON.stringify((minted.due_items_snapshot ?? '').split('\n').find((l) => /brake fluid/.test(l))));
check('  …while the one that is not yet due did not',
  /Rear pads due at 90,000 miles/.test(minted.due_items_snapshot ?? ''));
const doc = await buildInvoiceDoc(invId, ZZ);
check('buildInvoiceDoc carries the markers to the renderers',
  JSON.stringify(doc.dueItemsOverdueLines) === JSON.stringify(minted.due_items_overdue_snapshot),
  JSON.stringify(doc.dueItemsOverdueLines));

// ── 7. A DOCUMENT MINTED BEFORE THE CHANGE ─────────────────────────────────────────────────────
// The real shape of one: the text as it was, and NULL in the new column. Planted rather than
// time-travelled, because what the renderers actually branch on is the NULL.
console.log('\n— a document from before the change —');
const sc = await prisma.customer.create({ data: { group_id: ZZ, name: `${PREFIX} Stale`, phone: '07700 900919' }, select: { id: true } });
const sv = await prisma.vehicle.create({ data: { group_id: ZZ, registration: 'ZZ78OVD', registration_normalized: 'ZZ78OVD', make: PREFIX, model: `${PREFIX} Estate` }, select: { id: true } });
const sca = await prisma.jobCard.create({ data: { group_id: ZZ, site_id: site.id, customer_id: sc.id, vehicle_id: sv.id, status: 'quoted', odometer_in: AT_MILES }, select: { id: true } });
fix.staleCust = sc.id; fix.staleVeh = sv.id; fix.staleCard = sca.id;
await prisma.jobCardItem.create({ data: { job_card_id: sca.id, item_type: 'labour', description: `${PREFIX} old work`, qty: 1, unit_price: 100, vat_rate: 20, vat_amount: 20, labour_hours: 1 } });
await freezeQuoteVersion({ groupId: ZZ, jobCardId: sca.id, vatRegistered: true, taxLabel: 'VAT' });
await prisma.$transaction(async (tx) => {
  await acceptQuote(tx, { groupId: ZZ, jobCardId: sca.id, via: 'counter', actorUserId: owner.id, attested: null, at: new Date() });
});
let staleId = null;
await prisma.$transaction(async (tx) => { staleId = await issueInvoiceForCard(tx, sca.id, ZZ); }, { timeout: 30000 });
fix.stale = staleId;
await prisma.invoice.update({ where: { id: staleId }, data: { due_items_snapshot: BEFORE, due_items_overdue_snapshot: Prisma.DbNull } });
const staleDoc = await buildInvoiceDoc(staleId, ZZ);
check('its text is the page that was handed over, unchanged', staleDoc.dueItemsBlock === BEFORE,
  staleDoc.dueItemsBlock === BEFORE ? 'byte-for-byte' : JSON.stringify(staleDoc.dueItemsBlock));
check('  …and it carries NO markers, so the renderers style nothing',
  staleDoc.dueItemsOverdueLines === null, JSON.stringify(staleDoc.dueItemsOverdueLines));

// ── 8. STYLING, ON THE RENDERED DOCUMENT ───────────────────────────────────────────────────────
console.log('\n— what the rendered page actually shows —');
const ready = await serverReady();
check('the dev server serves pages before we drive it', ready.ok, `HTTP ${ready.status} after ${ready.attempts} attempt(s)`);
browser = await chromium.launch({ channel: 'chrome' });
const page = await (await browser.newContext()).newPage();
await page.goto(`${BASE}/admin/login`, { waitUntil: 'domcontentloaded' });
await page.fill('input[type="email"]', 'owner@zzgategarage.test');
await page.fill('input[type="password"]', 'GateGarage!2026');
await Promise.all([page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 60000 }), page.click('button[type="submit"]')]);

const lineInfo = async (id) => {
  await page.goto(`${BASE}/admin/invoices/${id}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="advisory-line"]', { timeout: 20000 });
  return page.$$eval('[data-testid="advisory-line"]', (els) => els.map((e) => ({
    text: e.textContent ?? '',
    overdue: e.getAttribute('data-overdue') === 'true',
    cls: e.className,
  })));
};
const fresh = await lineInfo(invId);
const od = fresh.filter((l) => l.overdue);
check('the overdue lines are marked on the page', od.length === 2, `${od.length} of ${fresh.length} marked`);
check('  …and every marked one is bold and in the danger colour',
  od.length > 0 && od.every((l) => /font-bold/.test(l.cls) && /text-danger/.test(l.cls)),
  od.map((l) => l.cls).join(' | ') || 'none marked');
check('  …and the ones that are not due carry neither',
  fresh.filter((l) => !l.overdue).every((l) => !/font-bold/.test(l.cls) && !/text-danger/.test(l.cls)),
  'a non-overdue advisory must look exactly as it did');

// BLACK AND WHITE. The colour is the quick read; the WORD is what survives a mono printer and a
// photocopier, so it has to be in the text of the line and not supplied by the styling.
check('every overdue line says so IN WORDS, not only in colour',
  od.length > 0 && od.every((l) => /overdue/.test(l.text)),
  od.map((l) => l.text.trim().slice(0, 48)).join(' | '));

const staleLines = await lineInfo(staleId);
check('a pre-change document renders its lines with NO styling at all',
  staleLines.length === 6 && staleLines.every((l) => !l.overdue && !/font-bold/.test(l.cls) && !/text-danger/.test(l.cls)),
  `${staleLines.length} lines, ${staleLines.filter((l) => l.overdue).length} marked`);
check('  …including the line that already contained the word "overdue"',
  (() => { const l = staleLines.find((x) => /overdue by 240 miles/.test(x.text)); return !!l && !l.overdue && !/text-danger/.test(l.cls); })(),
  'the trap: styling by grepping the text would have reddened this one on a document already sent');

// ── 9. THE PDF SAYS IT TOO ─────────────────────────────────────────────────────────────────────
console.log('\n— the PDF the customer is sent —');
let tmp = null;
try {
  execFileSync('pdftotext', ['-v'], { stdio: 'ignore' });
} catch {
  declineClause(declined, 'the PDF carries the overdue sentence in its own text',
    'pdftotext (poppler) is not installed, so the rendered PDF cannot be read back; the text it is built from is asserted above');
}
if (!declined.length) {
  const bytes = await page.evaluate(async (id) => {
    const r = await fetch(`/api/invoice-pdf?id=${id}`, { credentials: 'same-origin' });
    const b = new Uint8Array(await r.arrayBuffer());
    return { status: r.status, b: Array.from(b) };
  }, invId);
  check('the PDF endpoint serves the document', bytes.status === 200 && bytes.b.length > 1000, `HTTP ${bytes.status}, ${bytes.b.length} bytes`);
  tmp = mkdtempSync(join(tmpdir(), 'zzovd-'));
  writeFileSync(join(tmp, 'i.pdf'), Buffer.from(bytes.b));
  execFileSync('pdftotext', ['-layout', join(tmp, 'i.pdf'), join(tmp, 'i.txt')]);
  const text = readFileSync(join(tmp, 'i.txt'), 'utf8');
  check('the overdue advisory reads correctly with no colour at all',
    /Next brake fluid change overdue — was due by May 2026/.test(text),
    (text.split('\n').find((l) => /brake fluid/.test(l)) ?? 'NOT FOUND').trim());
  check('  …and the not-yet-due one is still plainly not overdue',
    /Rear pads due at 90,000 miles/.test(text) && !/Rear pads overdue/.test(text));
  rmSync(tmp, { recursive: true, force: true });
  tmp = null;
}
check('the PDF renderer styles by the frozen markers, not by reading the prose',
  (() => { const src = readFileSync('lib/invoice-pdf.tsx', 'utf8');
    // The subject is a pattern somebody might have WRITTEN in this file, so what is being looked
    // for is source text rather than a value. Spelled as a regex literal it read to
    // anchored-match-gate as an unanchored path matcher — which, as a shape, it was.
    // @anchored-ok: a regex literal being searched for in SOURCE, not a key or a URL path
    return src.includes('advisoryLines(') && !src.includes('/overdue/'); })(),
  'a regex over the line text is the one implementation that would restyle documents already sent');

// ── 10. A RE-ISSUE JUDGES AS AT THE DOCUMENT'S OWN DATE ────────────────────────────────────────
// The discriminator is a date that falls BETWEEN the document date and today: judged as at the
// document it is not yet due, judged as at the re-issue it is overdue. Only one of those answers
// can be right for a document dated in the past.
console.log('\n— a re-issue restates the document, not today —');
const BACKDATED = new Date('2026-06-15T00:00:00Z');
await prisma.invoice.update({ where: { id: invId }, data: { date_issued: BACKDATED } });
const between = await prisma.vehicleDueItem.create({
  data: { group_id: ZZ, vehicle_id: veh.id, found_on_job_card_id: card.id, description: 'Aircon regas',
    due_basis: 'date', due_date: new Date('2026-09-01T00:00:00Z'), due_date_precision: 'month',
    customer_response: 'declined', response_at: new Date() },
  select: { id: true } });
fix.items.push(between.id);
await page.goto(`${BASE}/admin/invoices/${invId}`, { waitUntil: 'domcontentloaded' });
const post = (url, body) => page.evaluate(async ([u, b]) => {
  const r = await fetch(u, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin', body: JSON.stringify(b) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}, [url, body]);
const unlocked = await post('/api/invoice-unlock', { invoiceId: invId, action: 'unlock' });
check('the unlock endpoint accepts it', unlocked.status === 200, JSON.stringify(unlocked.body).slice(0, 110));
await prisma.$transaction(async (tx) => {
  await writeAudit(tx, { groupId: ZZ, userId: owner.id, jobCardId: card.id, action: 'invoice.sent',
    diff: { number: 'overdue-fixture', to: 'gate@zzgategarage.test' } });
});
const reissued = await post('/api/invoice-unlock', { invoiceId: invId, action: 'reissue', confirm: true });
check('the re-issue endpoint accepts it', reissued.status === 200, JSON.stringify(reissued.body).slice(0, 140));
const after = await prisma.invoice.findUnique({
  where: { id: invId }, select: { due_items_snapshot: true, due_items_overdue_snapshot: true, date_issued: true } });
check('the re-issue rebuilt the markers beside the text', Array.isArray(after.due_items_overdue_snapshot),
  JSON.stringify(after.due_items_overdue_snapshot));
check('THE ONE THAT MATTERS: September is judged against the DOCUMENT date, not the re-issue date',
  /Aircon regas due by September 2026/.test(after.due_items_snapshot ?? '')
  && !/Aircon regas overdue/.test(after.due_items_snapshot ?? ''),
  `${JSON.stringify((after.due_items_snapshot ?? '').split('\n').find((l) => /Aircon/.test(l)))} — document dated 15 June 2026, so September is still ahead of it`);
check('  …and the discriminator: May IS overdue on the same rebuilt document',
  /Next brake fluid change overdue — was due by May 2026/.test(after.due_items_snapshot ?? ''),
  'one rebuild, two answers — so the September result is the rule applying, not the rule missing');

} catch (e) {
  check('run completed', false, describeError(e).slice(0, 300));
} finally {
  await browser?.close().catch(() => {});
  if (fix) {
    for (const id of [fix.invoice, fix.stale]) {
      if (id) {
        await prisma.invoiceLine.deleteMany({ where: { invoice_id: id } }).catch(() => {});
        await prisma.invoice.delete({ where: { id } }).catch(() => {});
      }
    }
    await prisma.vehicleDueItem.deleteMany({ where: { id: { in: fix.items } } }).catch(() => {});
    for (const c of [fix.card, fix.staleCard]) {
      if (c) {
        await prisma.quoteVersion.deleteMany({ where: { job_card_id: c } }).catch(() => {});
        await prisma.jobCardItem.deleteMany({ where: { job_card_id: c } }).catch(() => {});
        await prisma.jobCard.delete({ where: { id: c } }).catch(() => {});
      }
    }
    await prisma.vehicleOwnership.deleteMany({ where: { vehicle_id: { in: [fix.veh, fix.staleVeh].filter(Boolean) } } }).catch(() => {});
    for (const v of [fix.veh, fix.staleVeh]) if (v) await prisma.vehicle.delete({ where: { id: v } }).catch(() => {});
    for (const c of [fix.cust, fix.staleCust]) if (c) await prisma.customer.delete({ where: { id: c } }).catch(() => {});
    // DIFF THE SET, NOT THE LIST: count every id this fixture created, so an id added here later
    // and not torn down goes red instead of leaking quietly. due-items-gate leaked 73 of each.
    const left = await prisma.vehicleDueItem.count({ where: { id: { in: fix.items } } })
      + await prisma.vehicle.count({ where: { id: { in: [fix.veh, fix.staleVeh].filter(Boolean) } } })
      + await prisma.customer.count({ where: { id: { in: [fix.cust, fix.staleCust].filter(Boolean) } } })
      + await prisma.jobCard.count({ where: { id: { in: [fix.card, fix.staleCard].filter(Boolean) } } })
      + await prisma.invoice.count({ where: { id: { in: [fix.invoice, fix.stale].filter(Boolean) } } });
    check('teardown removed every fixture row (audit rows stay — append-only)', left === 0, `${left} left`);
  }
  reportDeclined(declined);
  console.log(`\n${out.filter((c) => c === 'F').length} failures of ${out.length}`);
  await prisma.$disconnect();
  process.exit(out.includes('F') ? 1 : 0);
}
