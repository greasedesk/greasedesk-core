/**
 * File: scripts/staff-accept-options-gate.mjs
 * @gate-requires: db, server
 *
 * A STAFF MEMBER CAN ACCEPT A QUOTE THAT CARRIES OPTIONS.
 *
 * ── WHAT THIS EXISTS FOR ────────────────────────────────────────────────────────────────────────
 * lib/quote-acceptance is the one acceptance path, and on 2026-10-12 it gained a requirement:
 * a quote carrying options cannot be accepted without a selection, because "yes" to three
 * variations is not an answer. pages/api/quote-respond — the CUSTOMER's link — was taught to send
 * one. The three STAFF doors were not, and none of them handled the refusal either, so every staff
 * acceptance of an options quote threw SELECTION_REQUIRED into a catch-all and reached the user as
 * "Could not accept and book the job." It stayed that way for nine weeks, because the thing that
 * broke was a combination — an options quote AND a staff acceptance — that nothing exercised.
 *
 * So the clause this gate is really for is the one that was missing: the chokepoint's requirement
 * and its callers' ability to satisfy it are asserted TOGETHER, through the real endpoints.
 *
 * ── THE CLAUSE THAT CARRIES THE MONEY ───────────────────────────────────────────────────────────
 * An acceptance is what the job card, the parts and the invoice all follow from, so a staff
 * acceptance must resolve to the SAME figures the customer's own link would have produced for the
 * same choice. That is asserted by accepting two identically-built quotes — one through the staff
 * door, one through the customer link — and comparing the minted versions. A staff path that
 * priced a selection its own way would be a second opinion about what was agreed.
 *
 * FIXTURES on ZZ, prefix ZZSAO, swept before and after.
 */
import './_gate-preflight.mjs';
const { gatePrisma, describeError, ZZ_GROUP, gateOrigin, serverReady, onTeardown, declineIfLimiterExhausted } = await import('./_gate-preflight.mjs');
import './_ts.mjs';
const { chromium } = await import('playwright-core');

const out = [];
const check = (n, ok, d = '') => { out.push(ok ? 'P' : 'F'); console.log(`${ok ? '✓' : '✗'} ${n}${d ? `  — ${d}` : ''}`); };
const X = 'ZZSAO';
const B = gateOrigin();

let prisma; let browser = null;
const step = async (n, f) => { try { await f(); } catch (e) { console.log(`  teardown ${n}: ${describeError(e).slice(0, 110)}`); } };

const sweep = async () => {
  if (!prisma) return;
  const vs = await prisma.vehicle.findMany({ where: { group_id: ZZ_GROUP, registration: { startsWith: X } }, select: { id: true } });
  const ids = vs.map((v) => v.id);
  const cards = (await prisma.jobCard.findMany({ where: { vehicle_id: { in: ids } }, select: { id: true } })).map((c) => c.id);
  const vers = (await prisma.quoteVersion.findMany({ where: { job_card_id: { in: cards } }, select: { id: true } })).map((v) => v.id);
  await step('links', () => prisma.customerMagicLink.deleteMany({ where: { job_card_id: { in: cards } } }));
  await step('options', () => prisma.quoteOption.deleteMany({ where: { quote_version_id: { in: vers } } }));
  await step('groups', () => prisma.quoteOptionGroup.deleteMany({ where: { quote_version_id: { in: vers } } }));
  await step('vlines', () => prisma.quoteVersionLine.deleteMany({ where: { quote_version_id: { in: vers } } }));
  await step('versions', () => prisma.quoteVersion.deleteMany({ where: { id: { in: vers } } }));
  await step('items', () => prisma.jobCardItem.deleteMany({ where: { job_card_id: { in: cards } } }));
  await step('bookings', () => prisma.jobCard.updateMany({ where: { id: { in: cards } }, data: { resource_id: null, start_at: null, end_at: null } }));
  await step('cards', () => prisma.jobCard.deleteMany({ where: { id: { in: cards } } }));
  await step('vehicles', () => prisma.vehicle.deleteMany({ where: { id: { in: ids } } }));
  await step('resources', () => prisma.resource.deleteMany({ where: { name: { startsWith: X } } }));
  await step('customers', () => prisma.customer.deleteMany({ where: { group_id: ZZ_GROUP, name: { startsWith: X } } }));
};

prisma = await gatePrisma();
onTeardown(sweep);

try {
  if (await declineIfLimiterExhausted?.()) { /* preflight decides */ }
  await serverReady(B);
  await sweep();

  const { isWorkingMoment, parseBreaks } = await import('../lib/occupancy.ts');

  const site = await prisma.site.findFirst({
    where: { group_id: ZZ_GROUP },
    select: { id: true, open_hour: true, close_hour: true, open_days: true, breaks: true },
  });
  const user = await prisma.user.findFirst({ where: { group_id: ZZ_GROUP, email: 'owner@zzgategarage.test' }, select: { id: true } });
  check('the ZZ owner and site are present to act as', !!site && !!user, site && user ? `site ${site.id.slice(0, 8)}` : 'MISSING');

  const cust = await prisma.customer.create({ data: { group_id: ZZ_GROUP, site_id: site.id, name: `${X} Customer`, address: '1 Road', email: 'zzsao@example.invalid' }, select: { id: true } });
  const lift = await prisma.resource.create({ data: { site_id: site.id, name: `${X} Lift`, type: 'lift' }, select: { id: true } });

  /**
   * A SLOT THE SITE IS ACTUALLY OPEN FOR, asked of the site rather than assumed. A gate that picks
   * "tomorrow at 10" assumes an open day; this walks forward until lib/occupancy — the same function
   * the booking guard uses — agrees the moment is working time.
   */
  const openHour = site.open_hour ?? 8;
  const closeHour = site.close_hour ?? 18;
  const openDays = site.open_days && site.open_days.length ? site.open_days : [1, 2, 3, 4, 5, 6];
  const breaks = parseBreaks(site.breaks);
  const slotFor = (dayOffset) => {
    for (let i = dayOffset; i < dayOffset + 14; i++) {
      const d = new Date(Date.now() + i * 86400000);
      d.setUTCHours(openHour + 1, 0, 0, 0);
      if (isWorkingMoment(d.toISOString(), openHour, closeHour, openDays, breaks)) return d;
    }
    return null;
  };

  // ── THE OFFER. One pick_one and one base_plus_extras, the two shapes the model has. Built by a
  // factory so every card under test carries an IDENTICAL offer — the pricing clause depends on
  // the two sides being the same question asked through two doors.
  const mkCard = async (n, withOptions) => {
    const reg = `${X}${n}`;
    const veh = await prisma.vehicle.create({ data: { group_id: ZZ_GROUP, registration: reg, registration_normalized: reg, make: 'FORD', model: 'Focus' }, select: { id: true } });
    const card = await prisma.jobCard.create({ data: { group_id: ZZ_GROUP, site_id: site.id, customer_id: cust.id, vehicle_id: veh.id, status: 'quoted' }, select: { id: true } });
    const v = await prisma.quoteVersion.create({
      data: { group_id: ZZ_GROUP, job_card_id: card.id, version: 1, status: 'sent',
        net_pennies: 50000, vat_pennies: 10000, gross_pennies: 60000, vat_registered: true, tax_label: 'VAT',
        created_by_user: user.id, narrative: 'Brakes and a service.', sent_to: 'zzsao@example.invalid',
        // REAL LINES. mintResolvedVersion totals the resolved version from its LINES, so a version
        // with none resolves to zero — and a zero-against-zero comparison is two empty sets agreeing.
        lines: { create: [
          { position: 1, item_type: 'fixed', qty: 1, vat_rate: 20, labour_outsourced: false, description: 'Inspection', unit_price: 400, line_vat: 80, line_total: 400 },
          { position: 2, item_type: 'fixed', qty: 1, vat_rate: 20, labour_outsourced: false, description: 'Consumables', unit_price: 100, line_vat: 20, line_total: 100 },
        ] } },
      select: { id: true },
    });
    if (!withOptions) return { reg, card, v, groups: null, opts: null };
    const gService = await prisma.quoteOptionGroup.create({ data: { quote_version_id: v.id, shape: 'pick_one', position: 1, title: 'Service level' }, select: { id: true } });
    const gBrakes = await prisma.quoteOptionGroup.create({ data: { quote_version_id: v.id, shape: 'base_plus_extras', position: 2, title: 'Brakes' }, select: { id: true } });
    const mk = (o) => prisma.quoteOption.create({ data: { quote_version_id: v.id, ...o }, select: { id: true, title: true, net_pennies: true, vat_pennies: true, gross_pennies: true } });
    const bronze = await mk({ kind: 'variation', group_id: gService.id, group_key: 'service', position: 1, title: 'Bronze service', net_pennies: 7500, vat_pennies: 1500, gross_pennies: 9000 });
    const silver = await mk({ kind: 'variation', group_id: gService.id, group_key: 'service', position: 2, title: 'Silver service', net_pennies: 12500, vat_pennies: 2500, gross_pennies: 15000 });
    const discs = await mk({ kind: 'addition', group_id: gBrakes.id, is_base: true, position: 3, title: 'Front discs and pads', net_pennies: 15000, vat_pennies: 3000, gross_pennies: 18000 });
    const fluid = await mk({ kind: 'addition', group_id: gBrakes.id, position: 4, title: 'Brake fluid change', net_pennies: 5000, vat_pennies: 1000, gross_pennies: 6000 });
    return { reg, card, v, groups: { gService, gBrakes }, opts: { bronze, silver, discs, fluid } };
  };

  // ── THE AUTHENTICATED STAFF SESSION ───────────────────────────────────────────────────────────
  const csrfRes = await fetch(`${B}/api/auth/csrf`);
  const csrfToken = (await csrfRes.json()).csrfToken;
  const csrfCookie = (csrfRes.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
  const cred = await fetch(`${B}/api/auth/callback/credentials`, {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', cookie: csrfCookie },
    body: new URLSearchParams({ email: 'owner@zzgategarage.test', password: 'GateGarage!2026', csrfToken, json: 'true' }),
  });
  const session = /next-auth\.session-token=[^;]+/.exec((cred.headers.getSetCookie?.() ?? []).join('; '))?.[0] ?? null;
  check('signed in as the ZZ owner', !!session, session ? 'session cookie held' : 'NO SESSION — every clause below would be a 401');

  const post = async (path, body) => {
    const r = await fetch(`${B}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', cookie: session },
      body: JSON.stringify(body),
    });
    let d = null; const text = await r.text();
    try { d = JSON.parse(text); } catch { /* a bare 500 has no JSON — that IS the finding */ }
    return { status: r.status, body: d, raw: text };
  };

  // ════════════════════════════════════════════════════════════════════════════════════════════
  console.log('\n— refused without a selection, in words that say what to do —');
  const A = await mkCard('01', true);
  const slotA = slotFor(1);

  const rAccept = await post('/api/jobcard-accept', { jobCardId: A.card.id, resourceId: lift.id, startAt: slotA?.toISOString(), workingMinutes: 180 });
  check('Accept & book refuses with a 4xx, not a 500', rAccept.status === 400,
    `HTTP ${rAccept.status} — a 500 is the symptom the garage reported`);
  check('  …and the message tells the user what to do', /offers choices/i.test(rAccept.body?.message ?? ''),
    JSON.stringify(rAccept.body?.message ?? rAccept.raw.slice(0, 80)));
  check('  …under a code a client can branch on', rAccept.body?.code === 'selection_required', String(rAccept.body?.code));

  const rVerbal = await post('/api/quote-accept-verbal', { jobCardId: A.card.id });
  check('Mark accepted refuses with a 4xx', rVerbal.status === 400, `HTTP ${rVerbal.status}`);
  check('  …and ALWAYS returns JSON, so the client has something to show', !!rVerbal.body?.message,
    rVerbal.body?.message ? JSON.stringify(rVerbal.body.message) : 'NO JSON BODY — this is why it read as a generic failure');

  const rStatus = await post('/api/jobcard-status', { jobCardId: A.card.id, to: 'accepted' });
  check('the third door — a status move to accepted — refuses the same way', rStatus.status === 400, `HTTP ${rStatus.status}`);
  check('  …with the same sentence, because it is the same refusal', /offers choices/i.test(rStatus.body?.message ?? ''),
    JSON.stringify(rStatus.body?.message ?? rStatus.raw.slice(0, 80)));

  const stillQuoted = await prisma.jobCard.findUnique({ where: { id: A.card.id }, select: { status: true, resource_id: true } });
  check('a refused acceptance left the card exactly where it was', stillQuoted.status === 'quoted' && !stillQuoted.resource_id,
    `${stillQuoted.status}, booked=${!!stillQuoted.resource_id} — a refusal that half-books is worse than the bug`);

  // ════════════════════════════════════════════════════════════════════════════════════════════
  console.log('\n— accepted WITH a selection, through each door —');
  const selFor = (c) => ({ byGroup: { [c.groups.gService.id]: [c.opts.silver.id], [c.groups.gBrakes.id]: [c.opts.discs.id, c.opts.fluid.id] } });

  const okAccept = await post('/api/jobcard-accept', { jobCardId: A.card.id, resourceId: lift.id, startAt: slotA?.toISOString(), workingMinutes: 180, selection: selFor(A) });
  check('Accept & book now accepts', okAccept.status === 200, `HTTP ${okAccept.status} ${JSON.stringify(okAccept.body?.message ?? okAccept.raw.slice(0, 90))}`);
  const cardA = await prisma.jobCard.findUnique({ where: { id: A.card.id }, select: { status: true, accepted_at: true, resource_id: true } });
  check('  …and the card is accepted AND booked, in one step', cardA.status === 'accepted' && !!cardA.accepted_at && !!cardA.resource_id,
    `${cardA.status}, booked=${!!cardA.resource_id}`);

  const B2 = await mkCard('02', true);
  const okVerbal = await post('/api/quote-accept-verbal', { jobCardId: B2.card.id, selection: selFor(B2) });
  check('Mark accepted by phone now accepts', okVerbal.status === 200, `HTTP ${okVerbal.status} ${JSON.stringify(okVerbal.body?.message ?? okVerbal.raw.slice(0, 90))}`);

  const C = await mkCard('03', true);
  const okStatus = await post('/api/jobcard-status', { jobCardId: C.card.id, to: 'accepted', selection: selFor(C) });
  check('the status door now accepts', okStatus.status === 200, `HTTP ${okStatus.status} ${JSON.stringify(okStatus.body?.message ?? okStatus.raw.slice(0, 90))}`);

  // ════════════════════════════════════════════════════════════════════════════════════════════
  console.log('\n— the figures are the customer link\'s figures, not a second opinion —');
  // The SAME offer, the SAME choice, accepted through the customer's own door.
  const D = await mkCard('04', true);
  // MINTED THROUGH lib/magic-link, not written by hand: the row stores a HASH and the raw token
  // exists only in the URL, so a hand-built row would be a link the resolver can never match.
  const { createMagicLink } = await import('../lib/magic-link.ts');
  const link = await createMagicLink({
    groupId: ZZ_GROUP, jobCardId: D.card.id, purpose: 'quote_view', recipient: 'zzsao@example.invalid',
  }).catch((e) => { console.log(`  link mint: ${describeError(e).slice(0, 100)}`); return null; });
  // THE VERSION NAMES ITS LINK. quote-respond finds the quote by (job_card_id, magic_link_id), so a
  // link that exists but is not referenced resolves to a 404 — which is the product being right.
  if (link) await prisma.quoteVersion.update({ where: { id: D.v.id }, data: { magic_link_id: link.id } });

  let custResolved = null;
  if (link) {
    const rCust = await fetch(`${B}/api/quote-respond`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: link.rawToken, action: 'accept', selection: selFor(D) }),
    });
    check('the customer link still accepts an options quote (UNCHANGED)', rCust.status === 200, `HTTP ${rCust.status}`);
    custResolved = await prisma.quoteVersion.findFirst({
      where: { job_card_id: D.card.id, status: 'accepted' },
      select: { version: true, net_pennies: true, vat_pennies: true, gross_pennies: true },
    });
  } else {
    check('the customer link still accepts an options quote (UNCHANGED)', false, 'could not mint a magic link fixture');
  }

  const staffResolved = await prisma.quoteVersion.findFirst({
    where: { job_card_id: A.card.id, status: 'accepted' },
    select: { version: true, net_pennies: true, vat_pennies: true, gross_pennies: true },
  });
  check('a staff acceptance MINTS a resolved version, as the customer path does', !!staffResolved && staffResolved.version === 2,
    staffResolved ? `v${staffResolved.version}` : 'none minted');
  const same = !!staffResolved && !!custResolved
    && staffResolved.net_pennies === custResolved.net_pennies
    && staffResolved.vat_pennies === custResolved.vat_pennies
    && staffResolved.gross_pennies === custResolved.gross_pennies;
  check('THE ONE THAT CARRIES THE MONEY: identical figures through both doors',
    same && (staffResolved?.gross_pennies ?? 0) > 0,
    `staff ${staffResolved?.gross_pennies} vs link ${custResolved?.gross_pennies} gross`
    + ' — the > 0 is deliberate: two empty totals agree with each other and prove nothing');
  check('  …and the options document stepped aside rather than staying live',
    (await prisma.quoteVersion.count({ where: { job_card_id: A.card.id, status: 'accepted' } })) === 1,
    'exactly ONE accepted version, or the bill depends on an ordering nobody declared');

  // ════════════════════════════════════════════════════════════════════════════════════════════
  console.log('\n— the control: a quote with no options is untouched by any of this —');
  const E = await mkCard('05', false);
  const slotE = slotFor(2);
  const okPlain = await post('/api/jobcard-accept', { jobCardId: E.card.id, resourceId: lift.id, startAt: slotE?.toISOString(), workingMinutes: 120 });
  check('a plain quote accepts with no selection, exactly as before', okPlain.status === 200, `HTTP ${okPlain.status} ${JSON.stringify(okPlain.body?.message ?? okPlain.raw.slice(0, 90))}`);
  check('  …and mints NO resolved version, because there was nothing to resolve',
    (await prisma.quoteVersion.count({ where: { job_card_id: E.card.id } })) === 1, 'one version, still');
  const plainAccepted = await prisma.quoteVersion.findFirst({ where: { job_card_id: E.card.id }, select: { status: true } });
  check('  …its own version records the acceptance', plainAccepted.status === 'accepted', plainAccepted.status);

  // ── A SELECTION SENT AGAINST A QUOTE WITH NO OPTIONS is a stale page, and must not be swallowed.
  const F = await mkCard('06', false);
  const stale = await post('/api/quote-accept-verbal', { jobCardId: F.card.id, selection: { byGroup: { 'made-up-group': ['made-up-option'] } } });
  check('a selection against an optionless quote is refused, not ignored', stale.status === 409 && !!stale.body?.message,
    `HTTP ${stale.status} ${JSON.stringify(stale.body?.message ?? stale.raw.slice(0, 70))}`);

  // ════════════════════════════════════════════════════════════════════════════════════════════
  console.log('\n— what the staff actually see on the Quote tab —');
  browser = await chromium.launch({ channel: 'chrome' });
  const page = await browser.newPage();
  await page.context().addCookies([{ name: 'next-auth.session-token', value: session.split('=')[1], url: B }]);

  const G = await mkCard('07', true);
  await page.goto(`${B}/admin/jobcards/${G.card.id}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="option-choice"]', { timeout: 20000 }).catch(() => {});
  const choices = await page.locator('[data-testid="option-choice"]').count();
  check('the picker is on the page when the sent quote carries options', choices >= 4, `${choices} choices rendered`);
  const groupsShown = await page.locator('[data-testid="option-choice-group"]').count();
  check('  …one block per group, with its own shape', groupsShown === 2, `${groupsShown} groups`);
  const shapes = await page.locator('[data-testid="option-choice-group"]').evaluateAll((els) => els.map((e) => e.getAttribute('data-shape')).sort());
  check('  …and the shapes are the ones the version carries', JSON.stringify(shapes) === JSON.stringify(['base_plus_extras', 'pick_one']), JSON.stringify(shapes));
  const pickOneOpts = await page.locator('[data-testid="option-choice-group"][data-shape="pick_one"] input[data-testid="option-choice"][type="radio"]').count();
  check('  …a pick_one offers RADIOS, so two cannot be chosen at once', pickOneOpts === 2,
    `${pickOneOpts} radio options — a checkbox here would let somebody buy bronze AND silver`);
  check('  …and a "none of these" radio, because declining is a valid answer',
    (await page.locator('[data-testid="option-choice-group"][data-shape="pick_one"] [data-testid="option-choice-none"]').count()) === 1,
    'a radio group with no empty member can be set but never cleared');
  check('  …while base_plus_extras offers CHECKBOXES, because extras combine',
    (await page.locator('[data-testid="option-choice-group"][data-shape="base_plus_extras"] input[data-testid="option-choice"][type="checkbox"]').count()) === 2,
    'the shapes must not render the same control, or one of them is wrong');

  await page.goto(`${B}/admin/jobcards/${E.card.id}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="quote-panel"], h1', { timeout: 20000 }).catch(() => {});
  check('  …and it is ABSENT on a quote with no options', (await page.locator('[data-testid="option-choice"]').count()) === 0,
    'a picker with nothing to pick is a question the quote never asked');
} catch (e) {
  check('run completed', false, describeError(e));
} finally {
  if (browser) await browser.close().catch(() => {});
  await sweep();
  const left = await prisma.vehicle.count({ where: { group_id: ZZ_GROUP, registration: { startsWith: X } } });
  const liftsLeft = await prisma.resource.count({ where: { name: { startsWith: X } } });
  check('teardown removed every fixture row (audit rows stay — append-only)', left === 0 && liftsLeft === 0,
    `${left} vehicle(s), ${liftsLeft} lift(s) left`);
  await prisma.$disconnect();
  const f = out.filter((c) => c === 'F').length;
  console.log(`\n${f} failures of ${out.length}`);
  process.exitCode = f ? 1 : 0;
}
