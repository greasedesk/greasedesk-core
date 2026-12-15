/**
 * File: scripts/jobcard-search-gate.mjs
 * A PHONE NUMBER AND A VIN, FOUND IN THE ONE BOX THAT ALREADY FINDS A REGISTRATION.
 * @gate-requires: server, db
 *
 * ── WHAT THE SEARCH IS ──────────────────────────────────────────────────────────────────────────
 * There is no endpoint. pages/admin/jobcards/index.tsx loads every card for the scoped site in
 * getServerSideProps and filters the array in the browser. So the whole rule is one pure function
 * over one row, and this gate asserts it twice over: as the function, and on the rendered page with
 * a real typed query — because a rule that passes as a function and never reaches the input is a
 * rule nobody can use.
 *
 * ── THE THREE THINGS THE PRODUCTION DATA DECIDED ────────────────────────────────────────────────
 * Measured read-only on TMBS, 2026-12-14, and every one of them contradicts the obvious rule:
 *
 *   1. PUNCTUATION. Across 378 stored numbers the non-digit codepoints are `+` (27), space (23),
 *      NBSP U+00A0 (7), and U+202A/U+202C (5 each) — the invisible bidi pair iOS Contacts wraps a
 *      number in. Not one dash, bracket or dot. So a strip list of "spaces, dashes, brackets and
 *      dots" strips three characters that never occur and misses the three that do; and
 *      `replace(/\s+/g,'')` is no better, because JS \s matches NBSP but NOT U+202A. The rule has
 *      to be /\D/g. Clause 2 is that clause, and it is the reason it exists.
 *
 *   2. PREFIXES. digits-only(raw) appears inside phone_e164 for 46 of 378 customers and NOT for
 *      332 — the trunk-0 population, because `07700900123` is not a substring of `447700900123`.
 *      Any search that reduces the typed string to digits and does a contains against phone_e164
 *      finds 12% of the book. Folding is the feature, not a refinement of it.
 *
 *   3. I, O AND Q. Zero of 316 TMBS VINs contain any of them — ISO 3779 excludes them, and the real
 *      data agrees. So a typed O can only have been meant as 0. But UK REGISTRATIONS carry O, I and
 *      Q legitimately (Q-plates exist), and the same box searches both. The mapping therefore lives
 *      on a VIN-only copy of the term. Clause 7 plants a registration with a literal O for exactly
 *      that trap: if the map leaks onto the reg needle, ZZO19SR stops finding itself.
 *
 * ── WHAT THE ISOLATION CLAUSE CAN AND CANNOT DO HERE ────────────────────────────────────────────
 * ZZ has ONE site and fixtures never leave ZZ, so there is no second scope to plant a twin in. The
 * assertion is made where the scope actually lives instead: a hand-typed ?site= naming a FOREIGN
 * site id (read from the database at run time — never written, never hardcoded) must fall back to
 * ZZ's own, with ZZ's planted card still on the page. If `sid` ever trusted the query string, the
 * planted card goes absent and this goes red. Beside it, the shape claim: matchesCard takes a card
 * and a string and no group id at all, so it cannot widen a set, and the page feeds it only from
 * the SSR prop. Stated as its limit, not as proof of more than it is.
 *
 * Fixtures on ZZ Gate Garage only. Never TMBS. TMBS was read, and only counted.
 */
import './_gate-preflight.mjs';
const { gatePrisma, explainIfClientStale, zzSite, serverReady, describeError, gateOrigin, declineToRun } = await import('./_gate-preflight.mjs');
import './_ts.mjs';
const { keyRegex } = await import('../lib/anchored-match.ts');
const { chromium } = await import('/Users/hugh/Developer/greasedesk-core/node_modules/playwright-core/index.mjs');
const { readFileSync } = await import('node:fs');
// Tolerant: absent before this slice lands, so the run reaches every clause instead of dying at 1.
const S = await import('../lib/jobcard-search.ts').catch(() => ({}));
const prisma = await gatePrisma();

const ZZ = 'c75ac44e-250a-4c90-98ba-a8326e98dad5';
const PREFIX = 'ZZSRCH';

// ── THE FIXTURES ────────────────────────────────────────────────────────────────────────────────
// P carries the phone and the VIN. O carries a registration with a literal letter O and no VIN, so
// the reg trap has a subject of its own that the VIN mapping must not touch.
//
// P.vin holds 0, 1 and 0 at the positions a person types O, I and O — chosen so the mapped term and
// the stored value differ in every character the map is responsible for. A VIN of all letters would
// let clause 6 pass without the map doing anything.
const P = {
  reg: 'ZZ19SRA',
  vin: 'ZZSRCH0A1B0C2D3E4',           // 17 chars, no I/O/Q, as a real VIN
  vinTypedOIQ: 'ZZSRCHOAIBOC2D3E4',   // the same VIN as somebody types it: O→0, I→1
  vinTail: '0C2D3E4',                 // last seven
  vinTailTypedO: 'OC2D3E4',           // …as typed
  // The VIN floor's subject and its control. D3 sits in the VIN and in NEITHER the plate nor the
  // name, and its one digit is below the phone floor, so it can only ever have matched on the VIN
  // axis. 19 is the mirror: in both plates, in no VIN. Each isolates the axis it is asked about.
  vinTwo: 'D3',
  vinFour: '2D3E',
  owner: 'Okonkwo Search Fixture',
  phoneRaw: '07700 900411',           // stored as the operator typed it
  e164: '447700900411',
};
const O = {
  reg: 'ZZO19SR',                     // a literal O — a Q-plate or an O-plate is a real registration
  owner: 'Oyelaran Search Fixture',
  phoneRaw: '07700 900422',
  e164: '447700900422',
};
const NEVER = { phone: '900988776655', vin: 'ZZSRCHZZZZZZZZZZZ' }; // present nowhere

const out = [];
const check = (n, ok, d = '') => { out.push(ok ? 'P' : 'F'); console.log(`${ok ? '✓' : '✗'} ${n}${d ? `  — ${d}` : ''}`); };
const BASE = gateOrigin();
/** Comments stripped: a rule named in prose is not a rule applied in code. */
const prose = (src) => src.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
let fix = null, browser = null;

try {
  const stale = await prisma.customer.count({ where: { group_id: ZZ, name: { in: [P.owner, O.owner] } } });
  if (stale) declineToRun(`REFUSING: ${stale} fixture(s) from a previous run still present`);

  // ── 1. THE RULE, AS A PURE FUNCTION ──────────────────────────────────────────────────────────
  // Asserted here so a failure on the page can be read as "the rule is wrong" or "the rule never
  // reached the input", which are different repairs.
  console.log('\n— the rule —');
  check('lib/jobcard-search exports matchesCard', typeof S.matchesCard === 'function', `matchesCard=${typeof S.matchesCard}`);

  const row = (over = {}) => ({
    registration: P.reg, customerName: P.owner, invoiceNumber: null,
    phoneE164: P.e164, phoneRaw: P.phoneRaw, vinNormalized: P.vin, ...over,
  });
  const m = (q, r = row(), dial = '44') => { try { return S.matchesCard(r, q, dial) === true; } catch { return null; } };

  // Not an arity claim — arity 3 says nothing about what the third argument IS. The rule must be
  // unable to reach a row it was not handed, so the subject is what the module can name at all.
  const ruleSrc = (() => { try { return readFileSync('lib/jobcard-search.ts', 'utf8'); } catch { return ''; } })();
  const reaches = ['prisma', 'group_id', 'groupId', 'site_id', 'siteId', 'fetch('].filter((w) => prose(ruleSrc).includes(w));
  check('the rule cannot reach a row it was not handed',
    ruleSrc !== '' && reaches.length === 0,
    ruleSrc === '' ? 'lib/jobcard-search.ts absent' : (reaches.join(', ') || 'names no tenant, no scope and no query of its own'));
  check('the registration it already matched still matches', m(P.reg));
  check('  …and the customer name', m('Okonkwo'));

  // ── 2. PHONE ─────────────────────────────────────────────────────────────────────────────────
  console.log('\n— a phone number, however it was typed —');
  check('the number exactly as the garage stored it', m(P.phoneRaw));
  // CLAUSE 2 of the brief, and the one the data wrote.   is NBSP; ‪/‬ are the
  // invisible pair iOS Contacts wraps a number in. An enumerated punctuation list leaves all three.
  check('  …with a non-breaking space in it', m('07700 900411'),
    'U+00A0 — 7 of TMBS’s 378 numbers carry one');
  check('  …wrapped in the iOS bidi pair', m('‪07700 900411‬'),
    'U+202A/U+202C — invisible, 5 each, and JS \\s does not match them');
  check('  …with punctuation nobody actually types', m('(07700) 900-411.'),
    'the strip has to be /\\D/g, not a list');

  check('+44, as an international number', m('+44 7700 900411'));
  check('  …0044', m('00447700900411'));
  check('  …44 bare, already E.164', m('447700900411'));
  check('  …and 0, the trunk form 332 of 378 are stored in', m('07700900411'));

  check('the last six digits', m('900411'));
  check('  …and the national form, no trunk zero', m('7700900411'));

  // THE FLOOR, AND THE THING IT MUST NOT DO.
  check('three digits do not fire the phone axis', m('411') === false,
    'a 3-digit substring over a whole book is a listing, not a search');
  check('  …but a three-character registration fragment still matches',
    m('SRA'), 'the floor gates the PHONE axis, never the box');
  check('four digits do', m('0411'));

  check('a card with no customer cannot match on phone',
    m('900411', row({ phoneE164: null, phoneRaw: null, customerName: '—' })) === false,
    'absent is a refusal, not a bug');
  check('  …and the raw column alone is enough when e164 never parsed',
    m('900411', row({ phoneE164: null })), 'honest-null: the raw survives beside it');

  // ── 3. VIN ───────────────────────────────────────────────────────────────────────────────────
  console.log('\n— a VIN, full or partial —');
  check('the VIN in full', m(P.vin));
  check('  …typed in lower case', m(P.vin.toLowerCase()));
  check('  …the last seven characters', m(P.vinTail));
  check('  …and a run from the middle', m('A1B0C2'));
  check('O, I and Q typed where the VIN holds 0, 1 and 0', m(P.vinTypedOIQ),
    'zero of 316 TMBS VINs contain I, O or Q — a typed O can only have meant 0');
  check('  …and in a partial too', m(P.vinTailTypedO));
  check('a card with no VIN cannot match on one',
    m('A1B0C2', row({ vinNormalized: null })) === false);

  // THE VIN FLOOR, AND THE THING IT MUST NOT DO — the same shape as the phone floor above. Four is
  // the length at which a fragment is a fragment of something; two characters of a 17-character
  // string is a letter pair that occurs in a great many of them.
  check('two characters of the VIN do not fire the VIN axis', m(P.vinTwo) === false,
    `${P.vinTwo} — in the VIN, in neither the plate nor the name`);
  check('  …but a two-character registration fragment still matches', m('19'),
    'paired with the clause above: 19 is in the plate and in no VIN — the floor gates the VIN axis, never the box');
  check('four characters of the VIN do', m(P.vinFour), P.vinFour);

  // ── 4. THE TRAP: THE MAP MUST NOT REACH THE REGISTRATION ─────────────────────────────────────
  console.log('\n— O is a letter on a number plate —');
  const oRow = row({ registration: O.reg, customerName: O.owner, phoneE164: O.e164, phoneRaw: O.phoneRaw, vinNormalized: null });
  check('a registration with a literal O finds itself', m(O.reg, oRow),
    'leak the VIN map onto the reg needle and ZZO19SR becomes ZZ019SR');
  check('  …and the digit-zero spelling of it does NOT', m('ZZ019SR', oRow) === false,
    'paired with the positive above: a plate is matched literally, both ways');

  // ── 5. NOTHING MATCHES NOTHING ───────────────────────────────────────────────────────────────
  console.log('\n— and a query that should find nothing —');
  check('a phone number present nowhere matches nothing', m(NEVER.phone) === false);
  check('a VIN present nowhere matches nothing', m(NEVER.vin) === false);
  check('an empty box matches everything', m('') && m('   '));

  // ── 6. THE PAGE FEEDS IT, AND FROM ONE PLACE ─────────────────────────────────────────────────
  console.log('\n— one rule, one caller, one source of rows —');
  const PAGE = 'pages/admin/jobcards/index.tsx';
  const src = prose(readFileSync(PAGE, 'utf8'));
  check('the list calls the shared rule', /matchesCard\(/.test(src));
  check('  …and carries no filter of its own beside it',
    !/registration\.toLowerCase\(\)\.replace/.test(src) && !/customerName\.toLowerCase\(\)\.includes/.test(src),
    'the three hand-written needles move INTO the rule or there are two rules');
  check('  …and takes its rows only from the server-scoped prop',
    !/\bfetch\(/.test(src), 'no second data source the scope does not cover');
  check('the SSR query is still scoped by site',
    keyRegex('site_id').test(src) && keyRegex('where').test(src),
    'the where clause is what keeps a tenant inside itself');
  check('the search input is addressable without reading its English',
    /data-testid=["']jobcards-search["']/.test(src),
    'the placeholder is untranslated; a gate must not depend on that');

  // ── 7. THE FIXTURES ──────────────────────────────────────────────────────────────────────────
  const site = await zzSite(prisma);
  const mk = async (c, withVin) => {
    const cust = await prisma.customer.create({
      data: { group_id: ZZ, name: c.owner, phone: c.phoneRaw, phone_e164: c.e164 }, select: { id: true } });
    const veh = await prisma.vehicle.create({
      data: {
        group_id: ZZ, registration: c.reg, registration_normalized: c.reg.toUpperCase().replace(/[^A-Z0-9]/g, ''),
        make: 'Wartburg', model: `${PREFIX} Saloon`,
        ...(withVin ? { vin: P.vin, vin_normalized: P.vin } : {}),
      }, select: { id: true } });
    await prisma.vehicleOwnership.create({ data: { vehicle_id: veh.id, customer_id: cust.id, is_current: true } });
    const card = await prisma.jobCard.create({
      data: { group_id: ZZ, site_id: site.id, customer_id: cust.id, vehicle_id: veh.id, status: 'draft' },
      select: { id: true } });
    return { cust: cust.id, veh: veh.id, card: card.id };
  };
  fix = { p: await mk(P, true), o: await mk(O, false) };

  const ready = await serverReady();
  check('the dev server serves pages before we drive it', ready.ok, `HTTP ${ready.status} after ${ready.attempts} attempt(s)`);
  browser = await chromium.launch({ channel: 'chrome' });
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(`${BASE}/admin/login`, { waitUntil: 'domcontentloaded' });
  await page.fill('input[type="email"]', 'owner@zzgategarage.test');
  await page.fill('input[type="password"]', 'GateGarage!2026');
  await Promise.all([page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 60000 }), page.click('button[type="submit"]')]);

  const LIST = `${BASE}/admin/jobcards`;
  await page.goto(LIST, { waitUntil: 'domcontentloaded' });
  const box = page.locator('[data-testid="jobcards-search"]');
  /**
   * The registrations currently on screen. SIZE before position, every time.
   *
   * The EMPTY STATE is a row too — one td with a colSpan, carrying "Nothing matches this tab or
   * search." A first-child selector counts it as a result, so "no rows" read as one row holding
   * that sentence and three zero-row clauses failed against working code. Rows with a colSpan are
   * the table SAYING there are none, and are not among them.
   */
  const regs = async () => page.$$eval('tbody tr', (trs) => trs
    .filter((tr) => !tr.querySelector('td[colspan]'))
    .map((tr) => tr.querySelector('td')?.textContent.trim() ?? ''));
  const typed = async (q) => {
    if (!(await box.count())) return ['NO SEARCH INPUT'];
    await box.fill('');
    await box.fill(q);
    await page.waitForTimeout(250);
    return regs();
  };
  const onlyP = (r) => r.length === 1 && r[0] === P.reg;
  const onlyO = (r) => r.length === 1 && r[0] === O.reg;

  // ── 8. THE RULE, ON THE SCREEN ───────────────────────────────────────────────────────────────
  console.log('\n— and now in the box somebody actually types into —');
  // POSITIVE FIRST. Everything below is meaningless if the two cards never render.
  const all = await regs();
  check('both fixture cards are on the list to begin with',
    all.includes(P.reg) && all.includes(O.reg), `${all.length} row(s): ${all.join(', ')}`);
  check('the search input exists and is reachable by testid', (await box.count()) === 1,
    `${await box.count()} match(es)`);

  const t1 = await typed(P.phoneRaw);
  check('typing the phone number leaves one row, and it is the right car', onlyP(t1), t1.join(', ') || 'no rows');
  const t2 = await typed('‪07700 900411‬');
  check('  …NBSP and the bidi pair together, still one row', onlyP(t2), t2.join(', ') || 'no rows');
  const t3 = await typed('+44 7700 900411');
  check('  …as +44', onlyP(t3), t3.join(', ') || 'no rows');
  const t4 = await typed('900411');
  check('  …as the last six digits', onlyP(t4), t4.join(', ') || 'no rows');
  // ZERO rows, not merely "P absent". With no input on the page `typed` returns one sentinel row, so
  // `!includes(P.reg)` was satisfied by the input being MISSING — it passed green in the red run.
  // Asserting the count is what tells the two apart.
  const t5 = await typed('411');
  check('  …and three digits do not fire it on the page either', t5.length === 0,
    `${t5.length} row(s): ${t5.join(', ') || 'none'}`);
  const t5b = await typed('SRA');
  check('  …while a three-character registration fragment still finds its card', onlyP(t5b),
    `${t5b.join(', ') || 'no rows'} — paired with the clause above: the floor gates the phone axis, not the box`);

  const t6 = await typed(P.vin.toLowerCase());
  check('typing the VIN in lower case leaves one row', onlyP(t6), t6.join(', ') || 'no rows');
  const t7 = await typed(P.vinTailTypedO);
  check('  …its last seven with an O for the 0', onlyP(t7), t7.join(', ') || 'no rows');
  const t8 = await typed(P.vinTypedOIQ);
  check('  …and the whole thing with O and I where it holds 0 and 1', onlyP(t8), t8.join(', ') || 'no rows');

  const t8b = await typed(P.vinTwo);
  check('  …while two characters of it leave no rows at all', t8b.length === 0,
    `${t8b.length} row(s): ${t8b.join(', ') || 'none'}`);
  const t8c = await typed('19');
  check('  …and two characters of a registration still find their cards',
    t8c.length === 2 && t8c.includes(P.reg) && t8c.includes(O.reg),
    `${t8c.join(', ') || 'no rows'} — both plates carry 19, no VIN does; paired with the clause above`);
  const t8d = await typed(P.vinFour);
  check('  …four characters of the VIN still find the car', onlyP(t8d), t8d.join(', ') || 'no rows');

  const t9 = await typed(O.reg);
  check('a registration with a literal O finds its own card on the page', onlyO(t9), t9.join(', ') || 'no rows');
  const t10 = await typed('ZZ019SR');
  check('  …and the digit-zero spelling finds nothing', t10.length === 0,
    t10.join(', ') || 'no rows — paired with the positive above');

  const t11 = await typed(NEVER.vin);
  check('a VIN present nowhere leaves no rows', t11.length === 0, t11.join(', ') || 'no rows');
  const empty = await page.locator('tbody tr td').first().textContent().catch(() => '');
  check('  …and says so in the empty state rather than looking broken',
    /Nothing matches this tab or search\./.test(empty ?? ''), (empty ?? '').trim().slice(0, 60));
  const t12 = await typed(NEVER.phone);
  check('a phone present nowhere leaves no rows', t12.length === 0, t12.join(', ') || 'no rows');

  // ── 9. ISOLATION ─────────────────────────────────────────────────────────────────────────────
  // Read, never written: a site id belonging to another tenant on this database, fetched now rather
  // than written into this file. Nothing of ZZ's goes near it.
  console.log('\n— the scope a match cannot step outside —');
  const foreign = await prisma.site.findFirst({ where: { group_id: { not: ZZ } }, select: { id: true, group_id: true } });
  check('there is a foreign site on this database to point the URL at', !!foreign,
    foreign ? 'found one (id not printed)' : 'none — the next clause would be vacuous');
  if (foreign) {
    await page.goto(`${LIST}?site=${foreign.id}`, { waitUntil: 'domcontentloaded' });
    const forced = await regs();
    check('a hand-typed foreign ?site= still serves ZZ’s own cards',
      forced.includes(P.reg) && forced.includes(O.reg),
      `${forced.length} row(s): ${forced.join(', ')} — trust the query string and these go absent`);
    const fbox = page.locator('[data-testid="jobcards-search"]');
    if (await fbox.count()) {
      await fbox.fill(P.phoneRaw);
      await page.waitForTimeout(250);
    }
    const forcedSearch = await regs();
    check('  …and the phone search there matches only inside that scope', onlyP(forcedSearch),
      forcedSearch.join(', ') || 'no rows');
  }
  // ── SCOPED TO THIS RUN'S OWN FIXTURES, NOT THE TENANT ───────────────────────────────────────
  // This was `jobCard.count({ where: { group_id: ZZ } }) === 2`, which read as "exactly the two
  // cards this run planted" and actually asserted that ZZ holds two cards IN TOTAL. Those are the
  // same sentence only on an empty tenant, and ZZ now carries standing data on purpose
  // (scripts/seed-test-db.mjs) — so it reported 8 and the gate went red having found nothing wrong.
  //
  // The claim worth keeping is that this run planted TWO cards and no more: a third would mean a
  // duplicate fixture left by a crashed run, and the matches below could then pass on a row this
  // gate did not place.
  //
  // Counted by the vehicle's MODEL, which mk() writes as `${PREFIX} Saloon`. Two things it is not:
  // not the registration — `ZZ19SRA` and `ZZO19SR` carry no prefix (only the VIN does), and the
  // first version of this clause counted `registration: { startsWith: PREFIX }` and found ZERO,
  // which is the clause reporting that it had reached nothing rather than that nothing was wrong;
  // and not `fix.p.card`/`fix.o.card` — counting the two rows this run just created, by the ids it
  // created them with, is an oracle agreeing with itself and cannot see a duplicate at all.
  const mine = await prisma.jobCard.count({
    where: { group_id: ZZ, vehicle: { is: { model: { startsWith: PREFIX } } } },
  });
  check('this run planted exactly two cards, and no duplicate survives', mine === 2, `${mine} ${PREFIX} card(s)`);

} catch (e) {
  check('gate run completed', false, describeError(e).slice(0, 300));
  await explainIfClientStale(BASE);
} finally {
  if (browser) await browser.close().catch(() => {});
  if (fix) {
    const step = async (n, fn) => { try { await fn(); } catch (e) { console.log(`  teardown ${n}: ${describeError(e).slice(0, 90)}`); } };
    for (const f of [fix.p, fix.o].filter(Boolean)) {
      await step('card', () => prisma.jobCard.deleteMany({ where: { id: f.card } }));
      await step('edge', () => prisma.vehicleOwnership.deleteMany({ where: { vehicle_id: f.veh } }));
      await step('vehicle', () => prisma.vehicle.deleteMany({ where: { id: f.veh } }));
      await step('customer', () => prisma.customer.deleteMany({ where: { id: f.cust } }));
    }
    const left = (await prisma.customer.count({ where: { group_id: ZZ, name: { in: [P.owner, O.owner] } } }))
      + (await prisma.vehicle.count({ where: { group_id: ZZ, registration: { in: [P.reg, O.reg] } } }));
    check('teardown removed every fixture row (ZZ only)', left === 0, `${left} left`);
  }
}

console.log(`\n${out.filter((x) => x === 'F').length} failures of ${out.length}`);
await prisma.$disconnect();
process.exit(out.includes('F') ? 1 : 0);
