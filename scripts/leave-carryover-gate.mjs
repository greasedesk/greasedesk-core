/**
 * File: scripts/leave-carryover-gate.mjs
 * @gate-timeout: 420
 * @gate-requires: server, db
 *
 * UNUSED LEAVE CROSSES INTO THE NEXT YEAR, UNDER A CAP, AND DIES ON A DATE IT WAS TOLD.
 *
 * ── THE FOUR THINGS THAT GO WRONG HERE, AND THE CLAUSE FOR EACH ─────────────────────────────────
 * 1. CARRY-OVER THAT TOUCHES CAPACITY. getAvailableHours reads LeaveRecord type-blind, so carrying
 *    three days as three leave rows would quietly cut the utilisation denominator and the workshop
 *    target. Section 8 takes the capacity reading before and after an apply and asserts it is
 *    byte-identical — the only form of this clause that cannot be satisfied by a plausible number.
 * 2. ORDER OF USE THAT IGNORES THE DEADLINE. `min(carried, taken)` over a whole year lets an
 *    August booking consume days that lapsed in March. Section 3 plants leave either side of the
 *    deadline and asserts the split, with the after-deadline days consuming NOTHING.
 * 3. A DERIVED LAPSE AND A STAMPED LAPSE THAT DISAGREE. The screen must be right the instant the
 *    deadline passes, so the lapse is derived; the record must survive, so the sweep stamps it.
 *    Two values for one fact is a defect waiting on a cron failure. Section 6 asserts they agree.
 * 4. A SECOND RUN THAT DOUBLES IT. Section 5 runs apply twice and asserts one row, same figure.
 *
 * ── HOW THE NUMBERS ARE CHECKED ─────────────────────────────────────────────────────────────────
 * Every expectation below is HAND-COMPUTED from the planted rows and written as a literal. Nothing
 * is checked against a second call to the function that produced it: an oracle built from the
 * subject agrees with itself, and this gate exists precisely because the arithmetic is the risk.
 *
 * ── TODAY IS NOT A FIXED POINT ──────────────────────────────────────────────────────────────────
 * Apply is refused until the leave year has ended, so the gate's own fixture year must be one that
 * HAS ended: it derives it from the clock (`LAST_YEAR`) rather than pinning 2025, or this gate
 * would start failing on 1 January for reasons that have nothing to do with the rule.
 */
import './_gate-preflight.mjs';
const { gatePrisma, describeError, declineToRun, gateOrigin, serverReady, ZZ_GROUP, zzSite } =
  await import('./_gate-preflight.mjs');
import './_ts.mjs';
const { keyRegex } = await import('../lib/anchored-match.ts');
import { readFileSync } from 'fs';
const { chromium } = await import('/Users/hugh/Developer/greasedesk-core/node_modules/playwright-core/index.mjs');

const prisma = await gatePrisma();
const MARK = 'ZZLEAVE';                      // every throwaway row carries it; teardown reads it
const OWNER = 'owner@zzgategarage.test';
const PASS = 'GateGarage!2026';

// THE RULE AND ITS RUNNER, loaded defensively: in the red run neither file exists, and a gate that
// cannot import its subject must still report every clause as failed rather than crash on line one.
let S = null, R = null, CAP = null;
let importErr = '';
try { S = await import('@/lib/leave-carryover'); } catch (e) { importErr += `rule: ${e.message.split('\n')[0]}  `; }
try { R = await import('@/lib/leave-carryover-run'); } catch (e) { importErr += `runner: ${e.message.split('\n')[0]}`; }
if (importErr) console.log(`[import] ${importErr}`);
try { CAP = await import('@/lib/capacity'); } catch { /* should never happen */ }

// RED-SAFE ACCESS. In the red run neither the model nor the runner exists, and
// `prisma.leaveCarryOver?.count(x).catch(f)` does NOT survive that: the optional chain returns
// undefined and `.catch` is then called on undefined. Every access goes through these.
const lco = {
  count: (a) => (prisma.leaveCarryOver ? prisma.leaveCarryOver.count(a).catch(() => -1) : Promise.resolve(-1)),
  findMany: (a) => (prisma.leaveCarryOver ? prisma.leaveCarryOver.findMany(a).catch(() => []) : Promise.resolve([])),
  findFirst: (a) => (prisma.leaveCarryOver ? prisma.leaveCarryOver.findFirst(a).catch(() => null) : Promise.resolve(null)),
  findUnique: (a) => (prisma.leaveCarryOver ? prisma.leaveCarryOver.findUnique(a).catch(() => null) : Promise.resolve(null)),
  create: (a) => (prisma.leaveCarryOver ? prisma.leaveCarryOver.create(a).catch(() => null) : Promise.resolve(null)),
  deleteMany: (a) => (prisma.leaveCarryOver ? prisma.leaveCarryOver.deleteMany(a).catch(() => null) : Promise.resolve(null)),
};
/** One call shape for every runner entry point, absent or throwing. */
const run = async (name, args = {}) => {
  if (!R || typeof R[name] !== 'function') return { error: `lib/leave-carryover-run.${name} absent` };
  try { return await R[name](args); } catch (e) { return { error: describeError(e) }; }
};

const out = [];
const check = (n, ok, d = '') => { out.push(ok ? 'P' : 'F'); console.log(`${ok ? '✓' : '✗'} ${n}${d ? `  — ${d}` : ''}`); };
const prose = (src) => src.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
const read = (p) => { try { return readFileSync(p, 'utf8'); } catch { return ''; } };
const near = (a, b, eps = 0.005) => a != null && b != null && Math.abs(Number(a) - Number(b)) < eps;

// The leave year the apply clauses use: the last one that has ENDED (see the header).
const LAST_YEAR = new Date().getUTCFullYear() - 1;
const NEXT_YEAR = LAST_YEAR + 1;
const day = (y, m, d) => new Date(Date.UTC(y, m - 1, d));
const iso = (d) => d.toISOString().slice(0, 10);

let browser = null, site = null;
const peopleIds = [];

try {
  // ── 0. A CLEAN TENANT ────────────────────────────────────────────────────────────────────────
  const stale = await prisma.costPerson.count({ where: { group_id: ZZ_GROUP, name: { startsWith: MARK } } });
  if (stale) declineToRun(`REFUSING: ${stale} ${MARK} person(s) from a previous run still present`);
  site = await zzSite(prisma);
  check('premise: ZZ has a canonical site to attribute leave to', !!site?.id, site?.id ? 'resolved' : 'none');
  await serverReady();

  // ── 1. THE DEADLINE IS THE LAST DAY OF THE NTH MONTH ─────────────────────────────────────────
  // Hand-computed, and deliberately including a February and a LEAP February: day-of-month
  // arithmetic ("the 31st, three months on") cannot produce 2028-02-29, and a rule that happens to
  // agree on 31 March while being wrong about February is the one that ships.
  console.log('\n— the deadline —');
  const dl = (y, m) => { try { return S.carryoverDeadline(y, m); } catch { return null; } };
  check('a 2026 leave year with three months runs to 31 March 2027', dl(2026, 3) === '2027-03-31', String(dl(2026, 3)));
  check('  …with one month, 31 January 2027', dl(2026, 1) === '2027-01-31', String(dl(2026, 1)));
  check('  …with two months, 28 February 2027', dl(2026, 2) === '2027-02-28', String(dl(2026, 2)));
  check('  …and a 2027 leave year with two months, 29 February 2028', dl(2027, 2) === '2028-02-29',
    `${dl(2027, 2)} — a leap year the "same day next month" reading gets wrong`);
  check('  …fifteen months reaches into the year after next', dl(2025, 15) === '2027-03-31', String(dl(2025, 15)));
  check('zero months ends the deadline with the leave year itself', dl(2026, 0) === '2026-12-31', String(dl(2026, 0)));

  // ── 1b. THE WINDOW OPENS BEFORE THE YEAR ENDS ────────────────────────────────────────────────
  // Counted BACKWARDS from the end of the leave year, so "1" is the worked example in the brief:
  // 1 December for a calendar year. The first day of that month, not the same day-of-month — a
  // window that opened on the 31st would open on a date November does not have.
  console.log('\n— when carry-over can be applied —');
  const wo = (y, n) => { try { return S.carryoverWindowOpens(y, n); } catch { return null; } };
  check('zero months before = the day the new leave year opens', wo(2026, 0) === '2027-01-01', String(wo(2026, 0)));
  check('  …one month before a calendar year = 1 December', wo(2026, 1) === '2026-12-01',
    `${wo(2026, 1)} — the worked example`);
  check('  …two months before = 1 November', wo(2026, 2) === '2026-11-01', String(wo(2026, 2)));
  check('  …three crosses into a 31-day month without landing on the 31st', wo(2026, 3) === '2026-10-01', String(wo(2026, 3)));
  check('  …twelve = the first day of the leave year itself', wo(2026, 12) === '2026-01-01', String(wo(2026, 12)));
  check('  …and the count is clamped, never wrapping into the year before',
    wo(2026, 13) === '2026-01-01' && wo(2026, -4) === '2027-01-01',
    `${wo(2026, 13)} / ${wo(2026, -4)} — 13 months back would otherwise read as December 2025`);
  const wOpen = (y, n, asOf) => { try { return S.carryoverWindowOpen(y, n, asOf); } catch { return null; } };
  check('the opening day itself counts as open', wOpen(2026, 1, '2026-12-01') === true, String(wOpen(2026, 1, '2026-12-01')));
  check('  …and the day before it does not', wOpen(2026, 1, '2026-11-30') === false, String(wOpen(2026, 1, '2026-11-30')));
  check('  …a window of zero stays shut on the last day of the leave year',
    wOpen(2026, 0, '2026-12-31') === false && wOpen(2026, 0, '2027-01-01') === true,
    `31 Dec → ${wOpen(2026, 0, '2026-12-31')}, 1 Jan → ${wOpen(2026, 0, '2027-01-01')}`);

  // ── 2. THE CAP, THE OVERRIDE, AND THE THREE REFUSALS ─────────────────────────────────────────
  console.log('\n— what each person is eligible to carry —');
  const elig = (a) => { try { return S.eligibleCarryover({ fromYear: LAST_YEAR, ...a }); } catch { return null; } };
  const e1 = elig({ balanceDays: 8, maxDays: 5 });
  check('eight unused days against a five-day cap carries five', e1?.days === 5 && e1?.cappedBy === 'tenantMaximum',
    e1 ? `${e1.days} / ${e1.cappedBy}` : 'threw');
  const e2 = elig({ balanceDays: 2, maxDays: 5 });
  check('  …and two unused days carry two, uncapped', e2?.days === 2 && e2?.cappedBy === null,
    e2 ? `${e2.days} / ${e2.cappedBy}` : 'threw');
  const e3 = elig({ balanceDays: 10, maxDays: 5, overrideDays: 8 });
  check('an admin override carries the override, above the cap', e3?.days === 8 && e3?.cappedBy === 'override',
    e3 ? `${e3.days} / ${e3.cappedBy}` : 'threw');
  const e3b = elig({ balanceDays: 6, maxDays: 5, overrideDays: 9 });
  check('  …but never more than the person actually has unused', e3b?.days === 6,
    `${e3b?.days} — an override raises the CAP, it does not invent days`);
  // THE THREE REFUSALS. Each is a named refusal, never a silent zero: "nobody carried anything"
  // and "this person could not be assessed" are different reports to an admin.
  const r1 = elig({ balanceDays: null, maxDays: 5 });
  check('a person with no allowance set is REFUSED, not carried as zero',
    r1?.refusal === 'noAllowance' && r1?.days === 0, r1 ? String(r1.refusal) : 'threw');
  const r2 = elig({ balanceDays: 8, maxDays: 5, workEndDate: `${LAST_YEAR}-11-30` });
  check('  …a leaver whose last day precedes the new leave year is refused',
    r2?.refusal === 'leftBeforeYear', r2 ? String(r2.refusal) : 'threw');
  const r3 = elig({ balanceDays: 8, maxDays: 0 });
  check('  …and a tenant maximum of zero refuses the lot', r3?.refusal === 'carryoverDisabled',
    r3 ? String(r3.refusal) : 'threw');
  // STATUTORY CARRY-OVER DOES NOT ASK THE TENANT'S PERMISSION. Leave untaken because of sickness
  // or family leave carries whatever the garage's own policy says, so an override reaches past
  // max_days = 0 — while ORDINARY carry-over on the same tenant stays refused, which is the clause
  // directly above. The pair is the point: one bypasses the policy, the other cannot.
  const r3b = elig({ balanceDays: 8, maxDays: 0, overrideDays: 3 });
  check('  …but an admin override reaches past a disabled policy',
    r3b?.days === 3 && r3b?.refusal === null && r3b?.cappedBy === 'override',
    r3b ? `${r3b.days} / ${r3b.cappedBy} / refusal ${r3b.refusal}` : 'threw');
  const r3c = elig({ balanceDays: 2, maxDays: 0, overrideDays: 9 });
  check('  …and still cannot invent days they never had', r3c?.days === 2 && r3c?.refusal === null,
    `${r3c?.days} — the balance binds even when the policy is off`);
  const r4 = elig({ balanceDays: 0, maxDays: 5 });
  check('  …nothing unused is its own refusal, distinct from the cap being off',
    r4?.refusal === 'nothingUnused', r4 ? String(r4.refusal) : 'threw');
  const r5 = elig({ balanceDays: 8, maxDays: 5, workEndDate: `${NEXT_YEAR}-06-30` });
  check('  …paired: a leaver who works INTO the new year still carries', r5?.days === 5 && r5?.refusal === null,
    r5 ? `${r5.days} / ${r5.refusal}` : 'threw');

  // ── 3. ORDER OF USE, AND THE DEADLINE THAT BOUNDS IT ─────────────────────────────────────────
  // Carried 5, expiring 31 March. Two days in February, three in June. Hand-computed: the February
  // days come out of the carried pot, the June days CANNOT — so 2 carried used, 3 entitlement used,
  // 3 carried left to lapse. A whole-year min() would say 5 carried used and 0 entitlement.
  console.log('\n— carried days are spent first, but only before the deadline —');
  const split = (a) => { try { return S.splitTaken(a); } catch { return null; } };
  const sp1 = split({
    carriedDays: 5, expiresOn: `${NEXT_YEAR}-03-31`,
    deducting: [
      { date: `${NEXT_YEAR}-02-10`, days: 1 }, { date: `${NEXT_YEAR}-02-11`, days: 1 },
      { date: `${NEXT_YEAR}-06-01`, days: 1 }, { date: `${NEXT_YEAR}-06-02`, days: 1 }, { date: `${NEXT_YEAR}-06-03`, days: 1 },
    ],
  });
  check('two days taken before the deadline come out of the carried pot',
    sp1?.carriedUsed === 2, `carriedUsed=${sp1?.carriedUsed} (hand-computed 2)`);
  check('  …the three taken after it come out of the new entitlement',
    sp1?.entitlementUsed === 3, `entitlementUsed=${sp1?.entitlementUsed} (hand-computed 3)`);
  check('  …and three carried days are left standing', sp1?.carriedRemaining === 3,
    `carriedRemaining=${sp1?.carriedRemaining} (hand-computed 3)`);
  const sp2 = split({ carriedDays: 4, expiresOn: `${NEXT_YEAR}-03-31`, deducting: [{ date: `${NEXT_YEAR}-06-01`, days: 1 }, { date: `${NEXT_YEAR}-06-02`, days: 1 }, { date: `${NEXT_YEAR}-06-03`, days: 1 }] });
  check('leave taken ONLY after the deadline consumes no carried days at all',
    sp2?.carriedUsed === 0 && sp2?.entitlementUsed === 3, `carriedUsed=${sp2?.carriedUsed}, entitlementUsed=${sp2?.entitlementUsed}`);
  const sp3 = split({ carriedDays: 2, expiresOn: `${NEXT_YEAR}-03-31`, deducting: [{ date: `${NEXT_YEAR}-01-05`, days: 1 }, { date: `${NEXT_YEAR}-01-06`, days: 1 }, { date: `${NEXT_YEAR}-01-07`, days: 1 }] });
  check('  …and carried days run out before entitlement starts being used',
    sp3?.carriedUsed === 2 && sp3?.entitlementUsed === 1, `carriedUsed=${sp3?.carriedUsed}, entitlementUsed=${sp3?.entitlementUsed}`);
  const sp4 = split({ carriedDays: 5, expiresOn: `${NEXT_YEAR}-03-31`, deducting: [{ date: `${NEXT_YEAR}-03-31`, days: 1 }] });
  check('the deadline day itself still counts as before the deadline', sp4?.carriedUsed === 1,
    `${sp4?.carriedUsed} — "use by 31 March" includes the 31st`);
  const sp5 = split({ carriedDays: 0, expiresOn: null, deducting: [{ date: `${NEXT_YEAR}-02-10`, days: 1 }] });
  check('  …and with nothing carried every day comes from entitlement',
    sp5?.carriedUsed === 0 && sp5?.entitlementUsed === 1, 'the no-carry-over tenant is unchanged');

  // THE LAPSE, DERIVED. Three states, not two: before the deadline there is no lapse to report,
  // which is not the same as a lapse of zero days.
  const lapse = (a) => { try { return S.lapsedDaysAsAt(a); } catch { return 'threw'; } };
  check('before the deadline the lapse is not a number yet',
    lapse({ carriedDays: 5, carriedUsed: 2, expiresOn: `${NEXT_YEAR}-03-31`, asOf: `${NEXT_YEAR}-01-01` }) === null,
    'null, not 0 — nothing has lapsed and nothing is known to survive');
  check('  …after it, the unused remainder has lapsed',
    lapse({ carriedDays: 5, carriedUsed: 2, expiresOn: `${NEXT_YEAR}-03-31`, asOf: `${NEXT_YEAR}-04-01` }) === 3, 'hand-computed 3');
  check('  …and a fully-used carry lapses zero, which is a real answer',
    lapse({ carriedDays: 5, carriedUsed: 5, expiresOn: `${NEXT_YEAR}-03-31`, asOf: `${NEXT_YEAR}-04-01` }) === 0,
    '0 ≠ null: expired-and-fully-used is the third state');

  // ── 4. THE RULE CANNOT REACH A TENANT ────────────────────────────────────────────────────────
  const ruleSrc = read('lib/leave-carryover.ts');
  const reaches = ['prisma', 'group_id', 'groupId', 'fetch('].filter((w) => prose(ruleSrc).includes(w));
  check('the rule names no tenant, no database and no request of its own',
    ruleSrc !== '' && reaches.length === 0,
    ruleSrc === '' ? 'lib/leave-carryover.ts absent' : (reaches.join(', ') || 'a leaf — safe in the browser bundle'));

  // ── 5. THE APPLY PATH, ON REAL ROWS ──────────────────────────────────────────────────────────
  console.log(`\n— carrying ${LAST_YEAR} into ${NEXT_YEAR}, on ZZ —`);
  const settingsWere = await prisma.group.findUnique({
    where: { id: ZZ_GROUP },
    select: { leave_carryover_max_days: true, leave_carryover_expiry_months: true },
  }).catch(() => null);
  check('premise: the tenant carries the two carry-over settings', !!settingsWere,
    settingsWere ? 'both columns present' : 'absent — every apply clause below asserts nothing yet');
  // 15 months so the deadline sits in the FUTURE: the lapse clauses get their own past-dated
  // fixture in section 6, and mixing the two would make "remaining" untestable.
  const setPolicy = (max, months, opens = 0) => prisma.group
    .update({ where: { id: ZZ_GROUP }, data: { leave_carryover_max_days: max, leave_carryover_expiry_months: months, leave_carryover_opens_months_before: opens } })
    .catch(() => null);
  check('premise: the three policy columns exist and are writable', !!(await setPolicy(5, 15, 0)),
    'without this the window clauses below measure an unchanged policy, not a rule');

  const mkPerson = async (suffix, over = {}) => {
    const p = await prisma.costPerson.create({
      data: {
        group_id: ZZ_GROUP, name: `${MARK} ${suffix}`, cost_type: 'salary', amount_pennies: 3_000_000,
        is_chargeable: true, contracted_hours_per_day: 8, working_days: [1, 2, 3, 4, 5],
        annual_leave_allowance_days: 28, start_date: day(2020, 1, 1), ...over,
      },
      select: { id: true, name: true },
    });
    peopleIds.push(p.id);
    await prisma.costAllocation.create({ data: { group_id: ZZ_GROUP, cost_person_id: p.id, site_id: site.id, percent: 100 } }).catch(() => {});
    return p;
  };
  /** N full weekdays of annual leave in `year`, walked forward from 6 January. Exact by construction. */
  const plantLeave = async (personId, year, n, startDay = 6) => {
    const rows = []; let d = day(year, 1, startDay);
    while (rows.length < n) {
      const wd = d.getUTCDay();
      if (wd !== 0 && wd !== 6) rows.push({ group_id: ZZ_GROUP, cost_person_id: personId, site_id: site.id, date: new Date(d), type: 'annual' });
      d = new Date(d.getTime() + 86_400_000);
    }
    await prisma.leaveRecord.createMany({ data: rows, skipDuplicates: true });
    return rows.length;
  };

  const A = await mkPerson('Alder');                                   // 20 taken of 28 → 8 unused, capped to 5
  const B = await mkPerson('Birch');                                   // 26 taken → 2 unused, uncapped
  const C = await mkPerson('Cedar', { annual_leave_allowance_days: null });
  const D = await mkPerson('Dogwood', { work_end_date: day(LAST_YEAR, 11, 30) });
  const E = await mkPerson('Elm');                                     // 18 taken → 10 unused, override 8
  await plantLeave(A.id, LAST_YEAR, 20);
  await plantLeave(B.id, LAST_YEAR, 26);
  await plantLeave(D.id, LAST_YEAR, 20);
  await plantLeave(E.id, LAST_YEAR, 18);

  const preview = (y = LAST_YEAR) => run('previewCarryover', { groupId: ZZ_GROUP, fromYear: y });
  const pv = await preview();
  const row = (id) => (pv.people || []).find((x) => x.costPersonId === id);
  check('the preview reads every planted person', (pv.people || []).filter((x) => peopleIds.includes(x.costPersonId)).length === 5,
    pv.error ? pv.error : `${(pv.people || []).length} row(s) in all`);
  check('  …and offers Alder five of his eight unused days',
    row(A.id)?.days === 5 && row(A.id)?.cappedBy === 'tenantMaximum',
    `${row(A.id)?.days} of ${row(A.id)?.balanceDays} (hand-computed: 28 − 20 = 8, capped 5)`);
  check('  …Birch all two of hers', row(B.id)?.days === 2 && row(B.id)?.balanceDays === 2,
    `${row(B.id)?.days} (hand-computed: 28 − 26 = 2)`);
  check('  …refuses Cedar, whose allowance was never set', row(C.id)?.refusal === 'noAllowance', String(row(C.id)?.refusal));
  check('  …refuses Dogwood, who left before the new year began', row(D.id)?.refusal === 'leftBeforeYear', String(row(D.id)?.refusal));
  // ── SCOPED TO THIS GATE'S OWN PEOPLE, NOT THE TENANT ────────────────────────────────────────
  // Every count below was `{ group_id: ZZ_GROUP }`. On an empty tenant that is the same set as "the
  // people this gate planted"; on a tenant with standing staff (scripts/seed-test-db.mjs) it is not,
  // and the gate reported "7 carried" and went red having found nothing wrong. peopleIds already
  // tracks every person mkPerson creates, so the gate can name its own population exactly.
  const mineOnly = () => ({ group_id: ZZ_GROUP, cost_person_id: { in: peopleIds } });
  check('the preview WRITES NOTHING', (await lco.count({ where: mineOnly() })) === 0,
    'a preview that commits is not a preview');

  // APPLY IS REFUSED UNTIL THE YEAR HAS ENDED.
  const applyAll = (y, opts = {}) => run('applyCarryover', { groupId: ZZ_GROUP, fromYear: y, userId: null, ...opts });
  const THIS_YEAR = new Date().getUTCFullYear();
  const tooSoon = await applyAll(THIS_YEAR);
  check(`applying the CURRENT leave year is refused — the window has not opened`, tooSoon?.refused === 'windowNotOpen',
    `${tooSoon?.refused ?? tooSoon?.error ?? JSON.stringify(tooSoon).slice(0, 80)}`);
  check('  …and the refusal NAMES the date it is waiting for', tooSoon?.opensOn === `${THIS_YEAR + 1}-01-01`,
    `${tooSoon?.opensOn} — "not yet" without a date leaves the admin nothing to act on`);
  check('  …and nothing was written by the attempt',
    (await lco.count({ where: mineOnly() })) === 0);

  const applied = await applyAll(LAST_YEAR);
  const rowsAfter = await lco.findMany({ where: mineOnly(), select: { cost_person_id: true, days: true, source_balance: true, cap_applied: true, expires_on: true, from_year: true } }).catch(() => []);
  // NAMED, not counted. The old clause asserted `carried === 3` — a tenant-wide total that happened
  // to equal this gate's three while ZZ had no other staff. Asserting WHICH THREE is strictly
  // stronger: a total of three is satisfied by any three people, and the hand-computed expectation
  // was always Alder, Birch and Elm specifically.
  const carriedMine = [A, B, C, D, E].filter((x) => rowsAfter.some((r) => r.cost_person_id === x.id));
  check(`applying ${LAST_YEAR} carries the three eligible people`,
    carriedMine.length === 3 && [A, B, E].every((x) => carriedMine.includes(x)),
    `${carriedMine.map((x) => x.name.replace(`${MARK} `, '')).join(', ') || applied?.error} `
    + `(hand-computed: Alder, Birch, Elm) — ${applied?.carried ?? '?'} carried tenant-wide`);
  const dbRow = (id) => rowsAfter.find((r) => r.cost_person_id === id);
  check('  …Alder\'s row holds five days', near(dbRow(A.id)?.days, 5), String(dbRow(A.id)?.days));
  check('  …and freezes the balance it came from and the cap in force',
    near(dbRow(A.id)?.source_balance, 8) && near(dbRow(A.id)?.cap_applied, 5),
    `source_balance=${dbRow(A.id)?.source_balance}, cap_applied=${dbRow(A.id)?.cap_applied} (hand-computed 8 and 5)`);
  check('  …and the deadline is FROZEN on the row, not recomputed from settings',
    !!dbRow(A.id)?.expires_on && iso(dbRow(A.id).expires_on) === dl(LAST_YEAR, 15),
    `${dbRow(A.id)?.expires_on ? iso(dbRow(A.id).expires_on) : 'absent'} vs expected ${dl(LAST_YEAR, 15)}`);
  check('  …and exactly three of this gate\u2019s rows exist: Cedar and Dogwood have none',
    rowsAfter.length === 3 && !dbRow(C.id) && !dbRow(D.id),
    `${rowsAfter.length} row(s) — a refusal is an absence of a grant, not a grant of zero`);

  // THE FROZEN DEADLINE SURVIVES A SETTINGS CHANGE. What the person was told does not move.
  const frozen = dbRow(A.id)?.expires_on ? iso(dbRow(A.id).expires_on) : null;
  await setPolicy(5, 1);
  const afterSettingsChange = await lco.findFirst({ where: { cost_person_id: A.id }, select: { expires_on: true } });
  check('shortening the tenant deadline does NOT move leave already carried',
    frozen && afterSettingsChange && iso(afterSettingsChange.expires_on) === frozen,
    `${afterSettingsChange ? iso(afterSettingsChange.expires_on) : 'absent'} — still ${frozen}`);
  await setPolicy(5, 15);

  // IDEMPOTENCY.
  const again = await applyAll(LAST_YEAR);
  const rowsTwice = await lco.findMany({ where: { group_id: ZZ_GROUP, cost_person_id: A.id }, select: { days: true } }).catch(() => []);
  // `carried === 0` stays tenant-wide and is still exactly right: NOBODY carried twice, this gate's
  // people or anyone else's. `already` is a tenant-wide total, so it is asserted as "at least my
  // three" and the per-person day count below is what pins the rest.
  check('running the same year twice carries nobody a second time', again?.carried === 0 && (again?.already ?? 0) >= 3,
    `carried=${again?.carried}, already=${again?.already}`);
  check('  …and Alder still has exactly one row of five days',
    rowsTwice.length === 1 && near(rowsTwice[0]?.days, 5), `${rowsTwice.length} row(s) of ${rowsTwice[0]?.days}`);

  // THE OVERRIDE — admin only, reason mandatory, and it must actually exceed the cap.
  const noReason = await applyAll(LAST_YEAR, { costPersonId: E.id, overrideDays: 8 });
  check('an override with no reason is refused', noReason?.refused === 'overrideReasonRequired',
    String(noReason?.refused ?? noReason?.error));
  const blankReason = await applyAll(LAST_YEAR, { costPersonId: E.id, overrideDays: 8, overrideReason: '   ' });
  check('  …and a blank one too', blankReason?.refused === 'overrideReasonRequired', String(blankReason?.refused));
  // Elm was carried at the cap by the bulk run above; the override is a CORRECTION of that row.
  await run('correctCarryover', { groupId: ZZ_GROUP, costPersonId: E.id, fromYear: LAST_YEAR, days: 8, reason: 'Long-term sickness — could not take it', userId: null });
  const eRow = await lco.findFirst({ where: { cost_person_id: E.id }, select: { days: true, override_days: true, override_reason: true, cap_applied: true } });
  check('an admin can carry a person above the cap with a reason recorded',
    near(eRow?.days, 8) && near(eRow?.override_days, 8) && (eRow?.override_reason || '').length > 5,
    `days=${eRow?.days}, override=${eRow?.override_days}, reason=${(eRow?.override_reason || '').slice(0, 24)} (cap was ${eRow?.cap_applied})`);
  check('  …and the cap the tenant had in force is still on the row',
    near(eRow?.cap_applied, 5), 'the override records the exception; it does not erase the policy');

  // ── 5b. THE MISMATCH, AFTER SOMEBODY EDITS LAST YEAR'S LEAVE ─────────────────────────────────
  // Decision: never auto-adjust. A back-dated change must SHOW as a disagreement between the frozen
  // source_balance and the balance as it now stands, so an admin decides.
  console.log('\n— and when last year\'s leave changes after the fact —');
  const pvBefore = await preview();
  check('premise: with nothing touched, Alder shows no mismatch',
    (pvBefore.people || []).find((x) => x.costPersonId === A.id)?.mismatch === null,
    'the clause below is vacuous unless this is clean first');
  const extra = await prisma.leaveRecord.create({
    data: { group_id: ZZ_GROUP, cost_person_id: A.id, site_id: site.id, date: day(LAST_YEAR, 7, 1), type: 'annual' },
    select: { id: true },
  });
  const pvAfter = await preview();
  const mm = (pvAfter.people || []).find((x) => x.costPersonId === A.id)?.mismatch;
  check('a day added to last year AFTER the carry-over shows as a mismatch',
    mm && near(mm.frozen, 8) && near(mm.current, 7),
    mm ? `frozen ${mm.frozen} vs current ${mm.current} (hand-computed: one more day taken → 7)` : 'no mismatch reported');
  check('  …and the carried figure was NOT silently adjusted',
    near((await lco.findFirst({ where: { cost_person_id: A.id }, select: { days: true } }))?.days, 5),
    'still 5 — the admin decides, the system does not');
  await prisma.leaveRecord.delete({ where: { id: extra.id } });

  // ── 5c. CARRY-OVER OFF, AND THE ONE THING THAT STILL GETS THROUGH ────────────────────────────
  console.log('\n— with the tenant policy switched off —');
  const H = await mkPerson('Hazel');
  await plantLeave(H.id, LAST_YEAR, 20);                         // 28 − 20 = 8 unused
  await setPolicy(0, 15);
  const offPlain = await applyAll(LAST_YEAR);
  check('with the maximum at zero, an ordinary carry-over is refused',
    offPlain?.refused === 'carryoverDisabled', String(offPlain?.refused ?? offPlain?.error));
  check('  …and wrote nothing for Hazel', !(await lco.findFirst({ where: { cost_person_id: H.id }, select: { id: true } })),
    'a disabled policy is a refusal, not a grant of zero');
  const offBlank = await applyAll(LAST_YEAR, { costPersonId: H.id, overrideDays: 3, overrideReason: '  ' });
  check('an override with a blank reason is refused even here',
    offBlank?.refused === 'overrideReasonRequired', String(offBlank?.refused ?? offBlank?.error));
  check('  …and still wrote nothing', !(await lco.findFirst({ where: { cost_person_id: H.id }, select: { id: true } })));
  const offOver = await applyAll(LAST_YEAR, { costPersonId: H.id, overrideDays: 3, overrideReason: 'Signed off sick Oct–Dec; statutory carry-over' });
  const hRow = await lco.findFirst({
    where: { cost_person_id: H.id },
    select: { days: true, cap_applied: true, override_days: true, override_reason: true },
  });
  check('an override WITH a reason gets through a disabled policy',
    offOver?.carried === 1 && near(hRow?.days, 3),
    `carried=${offOver?.carried ?? offOver?.error}, days=${hRow?.days} (hand-computed: min(8 unused, 3 override))`);
  check('  …and the row records that the policy allowed none of it',
    near(hRow?.cap_applied, 0) && near(hRow?.override_days, 3) && (hRow?.override_reason || '').length > 5,
    `cap_applied=${hRow?.cap_applied}, override=${hRow?.override_days} — the exception is recorded against the policy it departed from`);
  const offAudit = await prisma.auditLog.findMany({
    where: { group_id: ZZ_GROUP, entity: 'cost_person', entity_id: H.id },
    select: { action: true, diff_json: true },
  });
  check('  …and left both audit rows: the carry and the override',
    offAudit.some((a) => a.action === 'leave.carried_over') && offAudit.some((a) => a.action === 'leave.carryover_overridden'),
    offAudit.map((a) => a.action).join(', ') || 'none');
  const offDiff = offAudit.find((a) => a.action === 'leave.carryover_overridden')?.diff_json ?? {};
  check('  …with the reason and the cap it exceeded on the override row',
    String(offDiff.reason || '').trim().length > 5 && Number(offDiff.cap) === 0,
    `cap=${offDiff.cap}, reason=${String(offDiff.reason).slice(0, 34)}`);
  await setPolicy(5, 15);

  // ── 5d. APPLYING EARLY, WHICH IS THE WHOLE POINT OF THE WINDOW ───────────────────────────────
  // THE DATES HERE ARE CHOSEN SO THE CLAUSES DO NOT DEPEND ON TODAY. A window of 1 month opens on
  // 1 December, so a gate asserting it on the current year passes in December and fails in June —
  // seasonal, and it would read as a regression. The two settings used below are the boundaries
  // that hold whatever the date: 0 can never be open during its own leave year, and 12 opened on
  // its first day. The 1-month case is pinned in the pure section above, where no clock reaches it.
  console.log('\n— applying before the leave year has ended —');
  const J = await mkPerson('Juniper');
  await plantLeave(J.id, THIS_YEAR, 20);                        // 28 − 20 = 8 unused THIS year
  await setPolicy(5, 15, 0);
  const shutJ = await applyAll(THIS_YEAR, { costPersonId: J.id });
  check('with the window shut, applying the running leave year is refused',
    shutJ?.refused === 'windowNotOpen' && shutJ?.opensOn === `${THIS_YEAR + 1}-01-01`,
    `${shutJ?.refused} until ${shutJ?.opensOn}`);
  await setPolicy(5, 15, 12);
  const pvOpen = await run('previewCarryover', { groupId: ZZ_GROUP, fromYear: THIS_YEAR, costPersonId: J.id });
  check('  …and opening the window makes the SAME year applicable',
    pvOpen?.applicable === true && pvOpen?.opensOn === `${THIS_YEAR}-01-01`,
    `applicable=${pvOpen?.applicable}, opensOn=${pvOpen?.opensOn}`);
  const earlyJ = await applyAll(THIS_YEAR, { costPersonId: J.id });
  const jRow = () => lco.findFirst({ where: { cost_person_id: J.id, from_year: THIS_YEAR }, select: { days: true, source_balance: true } });
  check('  …so the carry-over can be applied before the year is out',
    earlyJ?.carried === 1 && near((await jRow())?.days, 5),
    `carried=${earlyJ?.carried ?? earlyJ?.refused ?? earlyJ?.error}, days=${(await jRow())?.days} (hand-computed: min(8 unused, cap 5))`);
  check('  …against the balance as it stood, frozen', near((await jRow())?.source_balance, 8),
    `source_balance=${(await jRow())?.source_balance}`);

  // AND THE HAZARD THE WINDOW CREATES. Applying early means the year can still change underneath.
  await plantLeave(J.id, THIS_YEAR, 3, 200);                    // three more days, booked AFTER
  const pvMis = await run('previewCarryover', { groupId: ZZ_GROUP, fromYear: THIS_YEAR, costPersonId: J.id });
  const jp = (pvMis?.people || []).find((x) => x.costPersonId === J.id);
  check('leave booked after an early carry-over shows as a MISMATCH',
    !!jp?.mismatch && near(jp.mismatch.frozen, 8) && near(jp.mismatch.current, 5),
    jp?.mismatch ? `frozen ${jp.mismatch.frozen} vs current ${jp.mismatch.current} (hand-computed: 28 − 23)` : 'none');
  check('  …and the figure was NOT auto-adjusted behind the admin', near((await jRow())?.days, 5),
    `${(await jRow())?.days} — a silent correction is the thing this flag exists to prevent`);

  // ── 5e. ORDER OF USE IS BY LEAVE DATE, NOT BOOKING DATE ──────────────────────────────────────
  // The carried pot is spent first by leave DATED in the new year, whenever it was entered. Leave
  // booked before the carry-over existed must still consume it, or an admin applying early would
  // hand somebody days that silently went unspent.
  console.log('\n— leave booked before the carry-over was applied —');
  const L = await mkPerson('Larch');
  await plantLeave(L.id, LAST_YEAR, 20);                        // 8 unused in LAST_YEAR
  await plantLeave(L.id, LAST_YEAR + 1, 3);                     // THREE DAYS, DATED NEXT YEAR, entered FIRST
  await setPolicy(5, 15, 0);
  const lApplied = await applyAll(LAST_YEAR, { costPersonId: L.id });
  const lLapse = await run('derivedLapse', { groupId: ZZ_GROUP, costPersonId: L.id, fromYear: LAST_YEAR });
  check('leave entered BEFORE the carry-over still spends the carried days first',
    lApplied?.carried === 1 && near(lLapse?.carriedUsed, 3),
    `carriedUsed=${lLapse?.carriedUsed} of ${lLapse?.carriedDays} (hand-computed: 3 days dated ${LAST_YEAR + 1}, booked before the apply)`);
  check('  …leaving the remainder of the carried pot, not the entitlement',
    near(lLapse?.carriedRemaining, 2), `carriedRemaining=${lLapse?.carriedRemaining} (5 − 3)`);
  await setPolicy(5, 15, 0);

  // ── 6. THE LAPSE: DERIVED AND STAMPED MUST AGREE ─────────────────────────────────────────────
  // A carry whose deadline is already PAST, planted directly — the sweep's subject. 5 carried,
  // 2 days taken before the deadline → hand-computed 3 lapsed.
  console.log('\n— the deadline passes —');
  const F = await mkPerson('Fir');
  const expired = `${LAST_YEAR}-03-31`;
  const fRow = await lco.create({
    data: {
      group_id: ZZ_GROUP, cost_person_id: F.id, from_year: LAST_YEAR - 1, days: 5,
      source_balance: 5, cap_applied: 5, expires_on: new Date(`${expired}T00:00:00.000Z`),
    }, select: { id: true },
  });
  await plantLeave(F.id, LAST_YEAR, 2, 6);                       // 6–7 Jan: before 31 March
  await plantLeave(F.id, LAST_YEAR, 3, 160);                     // deep in the year: after it
  const derived = await run('derivedLapse', { groupId: ZZ_GROUP, costPersonId: F.id, fromYear: LAST_YEAR - 1 });
  check('the screen derives three lapsed days the moment the deadline is behind us',
    derived?.lapsedDays === 3, `${derived?.lapsedDays} (hand-computed: 5 carried − 2 used before 31 March)`);
  const swept = await run('runLapseSweep');
  const stamped = await lco.findUnique({ where: { id: fRow?.id ?? '' }, select: { lapsed_at: true, lapsed_days: true } });
  check('  …and the sweep stamps the same number onto the record',
    near(stamped?.lapsed_days, 3) && !!stamped?.lapsed_at,
    `stamped ${stamped?.lapsed_days} at ${stamped?.lapsed_at ? 'a time' : 'never'} — swept ${swept?.stamped ?? swept?.error}`);
  check('  …DERIVED EQUALS STAMPED', near(derived?.lapsedDays, stamped?.lapsed_days),
    'two values for one fact is a defect waiting on a cron failure');
  const sweptAgain = await run('runLapseSweep');
  const stamped2 = await lco.findUnique({ where: { id: fRow?.id ?? '' }, select: { lapsed_days: true } });
  check('  …and a second sweep neither re-stamps nor doubles it',
    sweptAgain?.stamped === 0 && near(stamped2?.lapsed_days, 3), `stamped=${sweptAgain?.stamped}, days=${stamped2?.lapsed_days}`);
  check('nothing lapsed is deleted', !!(await lco.findUnique({ where: { id: fRow?.id ?? '' }, select: { days: true } })),
    'the row survives with days intact — it is the employee\'s history');

  // CARRIED DAYS NEVER FEED THE NEXT CARRY-OVER.
  const pvF = await preview(LAST_YEAR);
  const fPrev = (pvF.people || []).find((x) => x.costPersonId === F.id);
  check('a live carry-in is NOT eligible to be carried again',
    near(fPrev?.balanceDays, 28 - 5), `balance ${fPrev?.balanceDays} (hand-computed: 28 entitlement − 5 taken; the carry-in is not in it)`);

  // ── 7. THE BALANCE LINE STAFF READ ───────────────────────────────────────────────────────────
  console.log('\n— what the person sees —');
  const { buildRoster } = await import('@/lib/roster').catch(() => ({ buildRoster: null }));
  const vis = { userId: null, isAdmin: true, role: 'ADMIN', siteIds: [site.id] };
  const roster = buildRoster ? await buildRoster(ZZ_GROUP, vis, NEXT_YEAR).catch((e) => ({ error: describeError(e) })) : { error: 'no buildRoster' };
  const rp = (roster.people || []).find((p) => p.id === A.id);
  check('the roster carries the carried balance beside the entitlement, not inside it',
    rp?.carryover && near(rp.carryover.days, 5) && near(rp.allowanceDays, 28),
    rp?.carryover ? `carried ${rp.carryover.days}, allowance ${rp.allowanceDays}` : 'no carryover block on the person');
  check('  …and names the date it has to be used by',
    rp?.carryover?.expiresOn === dl(LAST_YEAR, 15), String(rp?.carryover?.expiresOn));
  check('  …with the leave year it came out of', rp?.carryover?.fromYear === LAST_YEAR, String(rp?.carryover?.fromYear));

  // ── 8. CAPACITY IS UNTOUCHED ─────────────────────────────────────────────────────────────────
  // THE clause this whole design turns on. getAvailableHours reads LeaveRecord type-blind, so a
  // carry-over implemented as leave rows would cut the utilisation denominator with nothing failing.
  console.log('\n— and the workshop\'s capacity —');
  const win = { from: day(NEXT_YEAR, 1, 1), to: day(NEXT_YEAR, 4, 1) };
  const capBefore = await CAP.getAvailableHours(ZZ_GROUP, site.id, win);
  const G = await mkPerson('Grove');
  await plantLeave(G.id, LAST_YEAR, 10);
  const capMid = await CAP.getAvailableHours(ZZ_GROUP, site.id, win);
  const gApplied = await applyAll(LAST_YEAR, { costPersonId: G.id });
  const gRow = await lco.findFirst({ where: { cost_person_id: G.id }, select: { days: true } });
  const capAfter = await CAP.getAvailableHours(ZZ_GROUP, site.id, win);
  // THE EVIDENCE THE CLAUSE BELOW NEEDS. Without it "the reading did not move" is satisfied by
  // nothing having happened at all — which is exactly how it passed green in the red run.
  check('premise: Grove really was carried over before the reading was taken again',
    !!gRow && gApplied?.carried === 1, `carried=${gApplied?.carried ?? gApplied?.error}, row=${gRow ? `${gRow.days}d` : 'none'}`);
  check('premise: the capacity reading MOVES when a person with leave is added',
    JSON.stringify(capBefore) !== JSON.stringify(capMid),
    'without this the clause below is satisfied by a reading that never changes at all');
  check('carrying leave over changes the capacity reading NOT AT ALL',
    !!gRow && JSON.stringify(capMid) === JSON.stringify(capAfter),
    gRow ? 'byte-identical — carry-over is allowance accounting, never a leave row' : 'VACUOUS: nothing was carried, so nothing could have moved');
  check('  …and wrote no LeaveRecord row to do it',
    !!gRow && (await prisma.leaveRecord.count({ where: { cost_person_id: G.id } })) === 10,
    gRow ? 'still the ten planted days' : 'VACUOUS: nothing was carried');

  // ── 9. ONLY AN ADMIN, AND ONLY THEIR OWN TENANT ──────────────────────────────────────────────
  console.log('\n— who may do this —');
  try {
  browser = await chromium.launch({ channel: 'chrome' });
  const ownerRow = await prisma.user.findFirst({ where: { group_id: ZZ_GROUP, is_owner: true }, select: { passwordHash: true, site_id: true } });
  const std = ownerRow?.passwordHash ? await prisma.user.create({
    data: {
      group_id: ZZ_GROUP, site_id: ownerRow.site_id ?? site.id, email: `${MARK.toLowerCase()}-standard@zzgategarage.test`,
      name: `${MARK} standard`, role: 'STANDARD', is_active: true, passwordHash: ownerRow.passwordHash,
    }, select: { id: true, email: true },
  }) : null;
  if (std) await prisma.userSite.create({ data: { user_id: std.id, site_id: site.id } }).catch(() => {});
  check('premise: a STANDARD user exists to drive the refusals with', !!std,
    std ? std.email : 'no owner password to copy — every clause below would assert nothing');

  const asUser = async (email) => {
    const ctx = await browser.newContext();
    const p = await ctx.newPage();
    await p.goto(`${gateOrigin()}/admin/login`, { waitUntil: 'domcontentloaded' });
    await p.fill('input[type="email"]', email);
    await p.fill('input[type="password"]', PASS);
    await Promise.all([p.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 60000 }), p.click('button[type="submit"]')]);
    return { ctx, page: p };
  };
  const callAs = (p, method, url, body) => p.evaluate(async ([m, u, b]) => {
    const r = await fetch(u, { method: m, headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', body: b ? JSON.stringify(b) : undefined });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  }, [method, url, body]);

  if (std) {
    const { ctx: sctx, page: sp } = await asUser(std.email);
    const sGet = await callAs(sp, 'GET', `/api/leave-carryover?fromYear=${LAST_YEAR}`);
    check('a STANDARD user cannot even PREVIEW a carry-over', sGet.status === 403, `${sGet.status}`);
    const sPost = await callAs(sp, 'POST', '/api/leave-carryover', { fromYear: LAST_YEAR });
    check('  …cannot apply one', sPost.status === 403, `${sPost.status}`);
    const sPatch = await callAs(sp, 'PATCH', '/api/leave-carryover', { costPersonId: A.id, fromYear: LAST_YEAR, days: 9, reason: 'nope' });
    check('  …cannot correct one', sPatch.status === 403, `${sPatch.status}`);
    const sSet = await callAs(sp, 'PATCH', '/api/leave-settings', { maxDays: 99, expiryMonths: 12, opensMonthsBefore: 6 });
    check('  …and cannot change the tenant policy, the new window included', sSet.status === 403, `${sSet.status}`);
    const sAfter = await prisma.group.findUnique({
      where: { id: ZZ_GROUP },
      select: { leave_carryover_max_days: true, leave_carryover_opens_months_before: true },
    }).catch(() => null);
    check('  …with the tenant maximum still where the admin left it',
      near(sAfter?.leave_carryover_max_days, 5), 'a 403 that still wrote would be the worst of both');
    check('  …and the window still shut', sAfter?.leave_carryover_opens_months_before === 0,
      `${sAfter?.leave_carryover_opens_months_before} — a STANDARD user who can open the window can hand out next year's leave`);
    await sctx.close();
  }

  // THE DISCRIMINATOR: the same calls as an ADMIN must succeed, or the 403s above prove nothing.
  const { ctx: actx, page: ap } = await asUser(OWNER);
  const aGet = await callAs(ap, 'GET', `/api/leave-carryover?fromYear=${LAST_YEAR}`);
  check('an admin CAN preview — so the refusals above were about the role', aGet.status === 200,
    `${aGet.status} ${JSON.stringify(aGet.body).slice(0, 60)}`);
  const aSet = await callAs(ap, 'PATCH', '/api/leave-settings', { maxDays: 5, expiryMonths: 15, opensMonthsBefore: 1 });
  check('  …and can set the policy, the window included', aSet.status === 200, `${aSet.status}`);
  check('  …which answers with the date the window opens, not just the number',
    aSet.body?.exampleOpensOn === `${THIS_YEAR}-12-01`,
    `${aSet.body?.exampleOpensOn} — one month before a calendar year ends`);
  check('  …and the column actually moved',
    (await prisma.group.findUnique({ where: { id: ZZ_GROUP }, select: { leave_carryover_opens_months_before: true } }).catch(() => null))?.leave_carryover_opens_months_before === 1,
    'the 200 has to have written something');
  const aBad = await callAs(ap, 'PATCH', '/api/leave-settings', { maxDays: 5, expiryMonths: 15, opensMonthsBefore: 13 });
  check('  …but not a window wider than the leave year', aBad.status === 400, `${aBad.status}`);
  const aAudit = await prisma.auditLog.findFirst({
    where: { group_id: ZZ_GROUP, action: 'settings.leave' },
    orderBy: { created_at: 'desc' }, select: { diff_json: true },
  }).catch(() => null);
  check('  …and the change is audited with the window on both sides',
    !!aAudit?.diff_json?.to && 'opensMonthsBefore' in (aAudit.diff_json.to || {}) && 'opensMonthsBefore' in (aAudit.diff_json.from || {}),
    JSON.stringify(aAudit?.diff_json?.to ?? 'no settings.leave row').slice(0, 90));
  await callAs(ap, 'PATCH', '/api/leave-settings', { maxDays: 5, expiryMonths: 15, opensMonthsBefore: 0 });

  // ISOLATION: a person id belonging to another tenant, read at run time, never written to.
  const foreign = await prisma.costPerson.findFirst({ where: { group_id: { not: ZZ_GROUP } }, select: { id: true } });
  const foreignGroup = await prisma.group.findFirst({ where: { id: { not: ZZ_GROUP } }, select: { id: true } });
  check('premise: another tenant exists to point this at', !!foreignGroup,
    foreignGroup ? 'found one (id not printed)' : 'none — the clauses below would be vacuous');
  // POSITIVE, and the only form of this that works on a database holding no foreign staff: every
  // id the preview hands back must resolve to a person whose group_id IS ZZ. Checked against the
  // row, not against the query that produced it.
  const pvIso = await preview(LAST_YEAR);
  const pvIds = (pvIso.people || []).map((x) => x.costPersonId);
  const owners = pvIds.length
    ? await prisma.costPerson.findMany({ where: { id: { in: pvIds } }, select: { group_id: true } })
    : [];
  check('every person the preview returns belongs to THIS tenant',
    pvIds.length > 0 && owners.length === pvIds.length && owners.every((o) => o.group_id === ZZ_GROUP),
    `${pvIds.length} previewed, ${owners.filter((o) => o.group_id === ZZ_GROUP).length} of them ZZ's`);
  const ghost = await callAs(ap, 'POST', '/api/leave-carryover', { fromYear: LAST_YEAR, costPersonId: '00000000-0000-4000-8000-000000000000' });
  check('  …and a person id this tenant cannot see is refused', ghost.status === 404 || ghost.status === 403,
    `${ghost.status}`);
  // NO FOREIGN PERSON TO POINT AT. This database holds no CostPerson outside ZZ, and planting one
  // in another tenant is not something a gate may do. Written as a check it would be red forever
  // for an environment fact, which trains people to ignore reds — so the gap is REPORTED here and
  // the claim is carried instead by the two clauses above plus the scoping clause below, which
  // asserts the PROPERTY rather than waiting for a fixture that cannot exist.
  console.log(`  · no foreign CostPerson on this database${foreign ? '' : ' — the direct cross-tenant call is replaced by the scoping clause below'}`);
  const runSrc = prose(read('lib/leave-carryover-run.ts'));
  // The `findFirst({ where: …` alternative that used to sit here was redundant: the looser pattern
  // below is a superset of it, so the `||` could never change the answer.
  // @anchored-ok: a whole Prisma WHERE clause naming two arguments, not a key:value pair
  const ownership = /where: \{ id: args\.costPersonId, group_id: args\.groupId \}/.test(runSrc);
  check('a named person is re-read INSIDE the tenant before anything is written',
    ownership, ownership ? 'the ownership check names group_id, so a foreign id cannot reach a write' : 'no group-scoped ownership read found in applyCarryover');
  // And every read the runner makes is group-scoped: a bare findMany on the carry table would
  // return another tenant's grants into this tenant's preview.
  // THE SWEEP IS LEGITIMATELY PLATFORM-WIDE: it stamps every tenant's expired rows, so demanding
  // group_id of every read would be the wrong rule. What must hold is that each read is one of the
  // two known shapes — tenant-scoped, or the sweep's unstamped-and-overdue filter — and never a
  // bare read of the whole table. (The earlier version of this clause matched only as far as the
  // first `}`, which falls inside `where: {`, so it never saw the group_id it was looking for.)
  const reads = [...runSrc.matchAll(/prisma\.leaveCarryOver\.findMany\(/g)]
    .map((m) => runSrc.slice(m.index, (m.index ?? 0) + 260));
  const bare = reads.filter((r) => !r.includes('group_id') && !r.includes('lapsed_at: null'));
  check('  …and every read of the carry table is tenant-scoped or the sweep itself',
    reads.length >= 2 && bare.length === 0,
    `${reads.length} read(s), ${bare.length} neither scoped nor the sweep${bare.length ? `: ${bare[0].replace(/\s+/g, ' ').slice(0, 90)}` : ''}`);
  if (foreign) {
    const cross = await callAs(ap, 'POST', '/api/leave-carryover', { fromYear: LAST_YEAR, costPersonId: foreign.id });
    check('a person from another tenant cannot be carried from this one',
      cross.status === 404 || cross.status === 403, `${cross.status}`);
    check('  …and no row was created for them',
      (await lco.count({ where: { cost_person_id: foreign.id } })) === 0);
  }
  // ── 9b. THE CORRECTION, ON THE SCREEN, WITH NO BROWSER DIALOG ────────────────────────────────
  // window.prompt cannot be styled, cannot show a server error beside the field it came from, and
  // is the one part of this that did not look like the rest of the app. The clause drives the real
  // tab: open it, press Correct, and the form must be IN THE PAGE.
  console.log('\n— correcting a figure on the real screen —');
  const panelSrc = read('pages/admin/roster.tsx');
  const dialogs = ['window.prompt(', 'window.confirm(', 'window.alert('].filter((d) => {
    const i = panelSrc.indexOf('function CarryoverPanel');
    const j = i >= 0 ? panelSrc.indexOf('\nfunction ', i + 10) : -1;
    const body = i >= 0 ? panelSrc.slice(i, j > 0 ? j : undefined) : '';
    return body.includes(d);
  });
  check('the carry-over panel opens no browser dialog', dialogs.length === 0,
    dialogs.join(', ') || 'no prompt, confirm or alert in CarryoverPanel');

  await ap.goto(`${gateOrigin()}/admin/roster`, { waitUntil: 'domcontentloaded' });
  await ap.getByRole('button', { name: 'Carry-over' }).click().catch(() => {});
  await ap.waitForSelector('[data-testid="carryover-panel"]', { timeout: 20000 }).catch(() => {});
  check('the Carry-over tab renders for an admin',
    await ap.locator('[data-testid="carryover-panel"]').count() === 1,
    `${await ap.locator('[data-testid="carryover-panel"]').count()} panel(s)`);
  const aRowSel = `[data-testid="carryover-row-${A.id}"]`;
  await ap.waitForSelector(aRowSel, { timeout: 20000 }).catch(() => {});
  await ap.locator(`${aRowSel} [data-testid="carryover-correct"]`).click().catch(() => {});
  const daysBox = ap.locator('[data-testid="carryover-correct-days"]');
  const reasonBox = ap.locator('[data-testid="carryover-correct-reason"]');
  check('pressing Correct opens a form in the page, not a dialog',
    (await daysBox.count()) === 1 && (await reasonBox.count()) === 1,
    `days=${await daysBox.count()}, reason=${await reasonBox.count()}`);
  // A blank reason must be refused and SAID SO, beside the form — not swallowed.
  await daysBox.fill('6').catch(() => {});
  await reasonBox.fill('').catch(() => {});
  await ap.locator('[data-testid="carryover-correct-save"]').click().catch(() => {});
  const inlineErr = await ap.locator('[data-testid="carryover-correct-error"]').textContent().catch(() => '');
  check('  …and a blank reason is refused in the form itself',
    !!(inlineErr || '').trim(), `"${(inlineErr || '').trim().slice(0, 48)}"`);
  check('  …with the figure unchanged while it was refused',
    near((await lco.findFirst({ where: { cost_person_id: A.id }, select: { days: true } }))?.days, 5), 'still 5');
  await reasonBox.fill('Recount after the December timesheets came in').catch(() => {});
  await ap.locator('[data-testid="carryover-correct-save"]').click().catch(() => {});
  await ap.waitForTimeout(1500);
  check('a corrected figure saves from the form', near((await lco.findFirst({ where: { cost_person_id: A.id }, select: { days: true } }))?.days, 6),
    `${(await lco.findFirst({ where: { cost_person_id: A.id }, select: { days: true } }))?.days} (typed 6)`);
  const savedDays = (await lco.findFirst({ where: { cost_person_id: A.id }, select: { days: true } }))?.days;
  check('  …and the form closed behind it', near(savedDays, 6) && (await ap.locator('[data-testid="carryover-correct-days"]').count()) === 0,
    near(savedDays, 6) ? `${await ap.locator('[data-testid="carryover-correct-days"]').count()} form(s) still open` : 'VACUOUS: the save never landed, so a closed form proves nothing');

  // ── 9c. THE WINDOW, ON THE SCREEN ────────────────────────────────────────────────────────────
  // A setting an admin cannot see is a setting nobody uses. Driven through the control itself, so
  // the clause fails if the select exists but writes nothing, or writes without showing the date.
  console.log('\n— the window setting, and the banners that depend on it —');
  const opensSel = ap.locator('[data-testid="carryover-opens"]');
  check('the window setting renders beside the other two', (await opensSel.count()) === 1,
    `${await opensSel.count()} control(s)`);
  await opensSel.selectOption('1').catch(() => {});
  await ap.locator('[data-testid="carryover-save"]').click().catch(() => {});
  await ap.waitForTimeout(1500);
  const opensTxt = (await ap.locator('[data-testid="carryover-opens-date"]').textContent().catch(() => '')) || '';
  // THE DATE IS RESOLVED FOR THE YEAR ON SCREEN, and the line says which year that is. The first
  // draft of this clause expected the CURRENT year here and went red: the default view is the
  // retrospective one (carrying LAST year into this), so its window opened a year ago. A stale
  // date is only safe because the sentence names its own year — asserted, not assumed.
  check('  …and saving it shows the RESOLVED date for the year on screen',
    opensTxt.includes(`1 December ${LAST_YEAR}`) && opensTxt.includes(String(LAST_YEAR)),
    `"${opensTxt.trim().slice(0, 74)}"`);
  check('  …written through to the column', (await prisma.group.findUnique({ where: { id: ZZ_GROUP }, select: { leave_carryover_opens_months_before: true } }).catch(() => null))?.leave_carryover_opens_months_before === 1,
    'the screen agreeing with itself is not the test');

  // THE YEAR THAT HAS NOT ENDED — the one the feature exists for. Same screen, window open then
  // shut, so the pair proves the banner tracks the SETTING and not just the calendar.
  await ap.getByRole('button', { name: String(THIS_YEAR + 1), exact: true }).click().catch(() => {});
  await ap.waitForTimeout(2500);
  const opensNext = (await ap.locator('[data-testid="carryover-opens-date"]').textContent().catch(() => '')) || '';
  check(`  …and it TRACKS the year: ${THIS_YEAR} resolves to 1 December ${THIS_YEAR}`,
    opensNext.includes(`1 December ${THIS_YEAR}`) && opensNext.includes(String(THIS_YEAR)),
    `"${opensNext.trim().slice(0, 74)}" — a constant would have passed the clause above`);
  check(`  …so ${THIS_YEAR} can be carried TODAY, before it has ended`,
    (await ap.locator('[data-testid="carryover-not-open"]').count()) === 0,
    'the open window is the feature; a banner here would mean it changed nothing');
  await opensSel.selectOption('0').catch(() => {});
  await ap.locator('[data-testid="carryover-save"]').click().catch(() => {});
  await ap.waitForTimeout(2500);
  const notOpen = (await ap.locator('[data-testid="carryover-not-open"]').textContent().catch(() => '')) || '';
  check(`  …and shutting the window brings the banner back, NAMING the date`,
    notOpen.includes(`1 January ${THIS_YEAR + 1}`),
    `"${notOpen.trim().slice(0, 80)}"`);
  const misBanner = (await ap.locator('[data-testid="carryover-mismatch-banner"]').textContent().catch(() => '')) || '';
  check('a mismatch after an early apply is shown at the TOP of the tab, not only on the row',
    misBanner.trim().length > 0 && /1\b/.test(misBanner),
    `"${misBanner.trim().slice(0, 80)}" — Juniper's row changed under the carry-over`);
  check('  …and the row still carries its own flag too',
    (await ap.locator(`[data-testid="carryover-row-${J.id}"] [data-testid="carryover-mismatch"]`).count()) === 1,
    'the banner summarises; the row is where the admin acts');

  await actx.close();
  } catch (e) {
    check('the permission and isolation section ran', false, `${describeError(e)} — the clauses after it still run`);
  }

  // ── 10. THE AUDIT TRAIL ──────────────────────────────────────────────────────────────────────
  console.log('\n— what the log says afterwards —');
  const audits = await prisma.auditLog.findMany({
    where: { group_id: ZZ_GROUP, entity: 'cost_person', entity_id: { in: peopleIds } },
    select: { action: true, entity_id: true, diff_json: true },
  });
  const acts = new Set(audits.map((a) => a.action));
  check('every carry-over left an audit row', acts.has('leave.carried_over'), [...acts].join(', ') || 'no rows at all');
  check('  …the correction left its own, naming old, new and why', acts.has('leave.carryover_corrected'),
    JSON.stringify(audits.find((a) => a.action === 'leave.carryover_corrected')?.diff_json ?? {}).slice(0, 110));
  check('  …and the lapse was recorded too', acts.has('leave.carryover_lapsed'), [...acts].join(', '));
  const corrected = audits.find((a) => a.action === 'leave.carryover_corrected')?.diff_json ?? {};
  check('the correction diff carries the reason, not just the numbers',
    typeof corrected.reason === 'string' && corrected.reason.trim().length > 5 && corrected.from != null && corrected.to != null,
    `from=${corrected.from} to=${corrected.to} reason=${String(corrected.reason).slice(0, 30)}`);

  // ── 11. THE MODEL IS IN THE MANIFEST ─────────────────────────────────────────────────────────
  const man = read('lib/tenant-manifest.ts');
  check('LeaveCarryOver is declared on both manifest axes', keyRegex('LeaveCarryOver', 'TENANT(').test(prose(man)),
    'a model missing from the manifest is invisible to export and purge');

} catch (e) {
  check('the gate ran to the end', false, describeError(e));
} finally {
  // ── TEARDOWN ─────────────────────────────────────────────────────────────────────────────────
  try {
    if (browser) await browser.close().catch(() => {});
    await lco.deleteMany({ where: { cost_person_id: { in: peopleIds } } }).catch(() => {});
    await prisma.leaveRecord.deleteMany({ where: { cost_person_id: { in: peopleIds } } }).catch(() => {});
    await prisma.employmentEvent.deleteMany({ where: { cost_person_id: { in: peopleIds } } }).catch(() => {});
    await prisma.costAllocation.deleteMany({ where: { cost_person_id: { in: peopleIds } } }).catch(() => {});
    await prisma.auditLog.deleteMany({ where: { group_id: ZZ_GROUP, entity: 'cost_person', entity_id: { in: peopleIds } } }).catch(() => {});
    await prisma.userSite.deleteMany({ where: { user: { email: { startsWith: MARK.toLowerCase() } } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { group_id: ZZ_GROUP, email: { startsWith: MARK.toLowerCase() } } }).catch(() => {});
    await prisma.costPerson.deleteMany({ where: { group_id: ZZ_GROUP, name: { startsWith: MARK } } }).catch(() => {});
    const left = await prisma.costPerson.count({ where: { group_id: ZZ_GROUP, name: { startsWith: MARK } } });
    check(`teardown removed every ${MARK} row (ZZ only)`, left === 0, `${left} left`);
  } catch (e) { check('teardown ran', false, describeError(e)); }
  const fails = out.filter((c) => c === 'F').length;
  console.log(`\n${fails} failures of ${out.length}`);
  await prisma.$disconnect().catch(() => {});
  process.exit(fails ? 1 : 0);
}
