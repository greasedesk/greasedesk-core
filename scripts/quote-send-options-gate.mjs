/**
 * File: scripts/quote-send-options-gate.mjs
 * @gate-requires: db, server
 *
 * A QUOTE WITH A BROKEN CHOICE MUST NOT LEAVE THE BUILDING.
 *
 * ── WHAT THIS EXISTS FOR ────────────────────────────────────────────────────────────────────────
 * optionsRefusal has known since 2026-10-12 that a choice needs two alternatives and that extras
 * need something to hang off. It had exactly ONE caller: acceptQuote. So a quote with a group
 * carrying one alternative went out to the customer, printed, sat in their inbox, and failed at
 * the last possible moment — the acceptance — naming a fault created days earlier at the send.
 * TMBS hit it on 2026-12-17 with a "Supply Thermostat" group holding one option, from a stray
 * "add choice" click.
 *
 * ── WHY THE CHECK IS ON THE FROZEN ROWS, NOT THE DRAFTS ─────────────────────────────────────────
 * The freeze SKIPS a draft option that has no lines ("not an offer. Skipped rather than frozen as
 * a £0 choice"). So a builder holding a perfectly good two-alternative group can freeze to a
 * ONE-alternative group, and a check that read the drafts would pass the very document that is
 * about to be wrong. The frozen rows are what the customer receives and what acceptance will
 * judge, so they are what the send judges — the same function, over the same rows.
 *
 * A refused send must also leave the CUSTOMER'S EXISTING LINK ALIVE. The revoke used to run before
 * the freeze, so a refusal killed a live quote on its way to saying no.
 *
 * FIXTURES on ZZ, prefix ZZSND, swept before and after.
 */
import './_gate-preflight.mjs';
const { gatePrisma, describeError, ZZ_GROUP, gateOrigin, serverReady, onTeardown } = await import('./_gate-preflight.mjs');
import './_ts.mjs';
const { chromium } = await import('playwright-core');

const out = [];
const check = (n, ok, d = '') => { out.push(ok ? 'P' : 'F'); console.log(`${ok ? '✓' : '✗'} ${n}${d ? `  — ${d}` : ''}`); };
const X = 'ZZSND';
const B = gateOrigin();

let prisma; let browser = null;
const step = async (n, f) => { try { await f(); } catch (e) { console.log(`  teardown ${n}: ${describeError(e).slice(0, 110)}`); } };

const sweep = async () => {
  if (!prisma) return;
  const vs = await prisma.vehicle.findMany({ where: { group_id: ZZ_GROUP, registration: { startsWith: X } }, select: { id: true } });
  const ids = vs.map((v) => v.id);
  const cards = (await prisma.jobCard.findMany({ where: { vehicle_id: { in: ids } }, select: { id: true } })).map((c) => c.id);
  const vers = (await prisma.quoteVersion.findMany({ where: { job_card_id: { in: cards } }, select: { id: true } })).map((v) => v.id);
  await step('options', () => prisma.quoteOption.deleteMany({ where: { quote_version_id: { in: vers } } }));
  await step('groups', () => prisma.quoteOptionGroup.deleteMany({ where: { quote_version_id: { in: vers } } }));
  await step('vlines', () => prisma.quoteVersionLine.deleteMany({ where: { quote_version_id: { in: vers } } }));
  await step('versions', () => prisma.quoteVersion.deleteMany({ where: { id: { in: vers } } }));
  await step('links', () => prisma.customerMagicLink.deleteMany({ where: { job_card_id: { in: cards } } }));
  await step('items', () => prisma.jobCardItem.deleteMany({ where: { job_card_id: { in: cards } } }));
  await step('odrafts', () => prisma.quoteOptionDraft.deleteMany({ where: { job_card_id: { in: cards } } }));
  await step('gdrafts', () => prisma.quoteOptionGroupDraft.deleteMany({ where: { job_card_id: { in: cards } } }));
  await step('cards', () => prisma.jobCard.deleteMany({ where: { id: { in: cards } } }));
  await step('vehicles', () => prisma.vehicle.deleteMany({ where: { id: { in: ids } } }));
  await step('customers', () => prisma.customer.deleteMany({ where: { group_id: ZZ_GROUP, name: { startsWith: X } } }));
};

prisma = await gatePrisma();
onTeardown(sweep);

try {
  await serverReady(B);
  await sweep();

  const site = await prisma.site.findFirst({ where: { group_id: ZZ_GROUP }, select: { id: true } });
  const user = await prisma.user.findFirst({ where: { group_id: ZZ_GROUP, email: 'owner@zzgategarage.test' }, select: { id: true } });
  const cust = await prisma.customer.create({ data: { group_id: ZZ_GROUP, site_id: site.id, name: `${X} Customer`, address: '1 Road', email: 'zzsnd@example.invalid' }, select: { id: true } });

  const csrfRes = await fetch(`${B}/api/auth/csrf`);
  const csrfToken = (await csrfRes.json()).csrfToken;
  const csrfCookie = (csrfRes.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
  const cred = await fetch(`${B}/api/auth/callback/credentials`, {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', cookie: csrfCookie },
    body: new URLSearchParams({ email: 'owner@zzgategarage.test', password: 'GateGarage!2026', csrfToken, json: 'true' }),
  });
  const session = /next-auth\.session-token=[^;]+/.exec((cred.headers.getSetCookie?.() ?? []).join('; '))?.[0] ?? null;
  check('signed in as the ZZ owner', !!session, session ? 'session cookie held' : 'NO SESSION');

  const post = async (path, body) => {
    const r = await fetch(`${B}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', cookie: session }, body: JSON.stringify(body) });
    let d = null; const text = await r.text();
    try { d = JSON.parse(text); } catch { /* a bare 500 has no JSON — that IS the finding */ }
    return { status: r.status, body: d, raw: text };
  };

  let n = 0;
  /** A card with main lines, plus whatever option shape the case needs. */
  const mkCard = async () => {
    const reg = `${X}${String(++n).padStart(2, '0')}`;
    const veh = await prisma.vehicle.create({ data: { group_id: ZZ_GROUP, registration: reg, registration_normalized: reg, make: 'VAUXHALL', model: 'Astra' }, select: { id: true } });
    const card = await prisma.jobCard.create({ data: { group_id: ZZ_GROUP, site_id: site.id, customer_id: cust.id, vehicle_id: veh.id, status: 'draft' }, select: { id: true } });
    await prisma.jobCardItem.create({ data: { job_card_id: card.id, item_type: 'fixed', description: 'Main work', qty: 1, unit_price: 300, vat_rate: 20, labour_outsourced: false } });
    return { reg, card };
  };
  const mkGroup = (c, shape, title) => prisma.quoteOptionGroupDraft.create({ data: { job_card_id: c.card.id, shape, position: 1, title }, select: { id: true, title: true } });
  /** A draft option, and (unless `lineless`) a line assigned to it — the freeze drops the lineless. */
  const mkOpt = async (c, group, title, pos, { isBase = false, lineless = false } = {}) => {
    const d = await prisma.quoteOptionDraft.create({
      data: { job_card_id: c.card.id, kind: group.shape === 'pick_one' ? 'variation' : 'addition',
        group_id: group.id, group_key: group.shape === 'pick_one' ? 'choice' : null,
        is_base: isBase, position: pos, title },
      select: { id: true },
    });
    if (!lineless) {
      await prisma.jobCardItem.create({ data: { job_card_id: c.card.id, item_type: 'fixed', description: title, qty: 1, unit_price: 100, vat_rate: 20, labour_outsourced: false, option_draft_id: d.id } });
    }
    return d;
  };
  const send = (card) => post('/api/quote-send', { jobCardId: card.card.id, channel: 'email', email: 'zzsnd@example.invalid' });
  const versionsOn = (card) => prisma.quoteVersion.count({ where: { job_card_id: card.card.id } });

  // ════════════════════════════════════════════════════════════════════════════════════════════
  console.log('\n— a choice of one is refused AT SEND, and the group is named —');
  const A = await mkCard();
  const gA = { ...(await mkGroup(A, 'pick_one', 'Supply Thermostat')), shape: 'pick_one' };
  await mkOpt(A, gA, 'Supply and fit thermostat', 1);
  const rA = await send(A);
  check('the send is refused', rA.status === 409, `HTTP ${rA.status} — it used to go out and fail at acceptance days later`);
  check('  …and the message NAMES the group', /Supply Thermostat/.test(rA.body?.message ?? ''),
    JSON.stringify(rA.body?.message ?? rA.raw.slice(0, 120)));
  check('  …and says what is wrong with it', /at least two alternatives/i.test(rA.body?.message ?? ''), 'the rule, in words');
  // A refusal that only names the fault sends staff to support. This one names the two ways out.
  check('  …AND how to fix it, in the words of the screen they are on',
    /Add another alternative, or remove the group and offer the work as a single option\./.test(rA.body?.message ?? ''),
    JSON.stringify(rA.body?.message ?? ''));
  check('  …under a code a client can branch on', rA.body?.code === 'options_unsendable', String(rA.body?.code));
  check('  …and NOTHING was frozen', (await versionsOn(A)) === 0, `${await versionsOn(A)} version(s) — a refused send must leave no debris`);

  console.log('\n— an extras group with nothing to add is refused too —');
  const C = await mkCard();
  const gC = { ...(await mkGroup(C, 'base_plus_extras', 'Brakes')), shape: 'base_plus_extras' };
  await mkOpt(C, gC, 'Front discs and pads', 1, { isBase: true });
  const rC = await send(C);
  check('the send is refused', rC.status === 409, `HTTP ${rC.status}`);
  check('  …naming the group', /Brakes/.test(rC.body?.message ?? ''), JSON.stringify(rC.body?.message ?? rC.raw.slice(0, 120)));
  check('  …and saying it is an option, not a group', /no extras to add/i.test(rC.body?.message ?? ''), 'the rule, in words');
  check('  …and how to fix THAT one, which is a different fix',
    /Add an extra, or remove the group and offer the base as a single option\./.test(rC.body?.message ?? ''),
    JSON.stringify(rC.body?.message ?? ''));

  console.log('\n— an option in NO group: the refusal wider than the two asked for —');
  // optionFromRow turns a null group_id into `ungrouped:<id>`, which matches no group on the
  // document: unrenderable, unchoosable, and already refused by acceptQuote. Refusing it at the
  // send only moves the failure forward — but it must still say what to DO, because "belongs to a
  // group that is not on this quote" describes a database row, not anything on the screen.
  const U = await mkCard();
  const dU = await prisma.quoteOptionDraft.create({
    data: { job_card_id: U.card.id, kind: 'addition', group_id: null, position: 1, title: 'Cambelt kit' },
    select: { id: true },
  });
  await prisma.jobCardItem.create({ data: { job_card_id: U.card.id, item_type: 'fixed', description: 'Cambelt kit', qty: 1, unit_price: 100, vat_rate: 20, labour_outsourced: false, option_draft_id: dU.id } });
  const rU = await send(U);
  check('the send is refused', rU.status === 409, `HTTP ${rU.status}`);
  check('  …naming the option', /Cambelt kit/.test(rU.body?.message ?? ''), JSON.stringify(rU.body?.message ?? rU.raw.slice(0, 140)));
  check('  …and telling staff to rebuild the choice or remove the option',
    /Rebuild the choice it belongs to, or remove the option\./.test(rU.body?.message ?? ''),
    JSON.stringify(rU.body?.message ?? ''));
  check('  …and froze nothing', (await versionsOn(U)) === 0, `${await versionsOn(U)} version(s)`);

  // ════════════════════════════════════════════════════════════════════════════════════════════
  console.log('\n— THE CASE THE DRAFTS CANNOT SEE: a good group that FREEZES to a bad one —');
  const D = await mkCard();
  const gD = { ...(await mkGroup(D, 'pick_one', 'Service level')), shape: 'pick_one' };
  await mkOpt(D, gD, 'Bronze service', 1);
  await mkOpt(D, gD, 'Silver service', 2, { lineless: true });   // priced nothing → the freeze skips it
  const draftCount = await prisma.quoteOptionDraft.count({ where: { job_card_id: D.card.id } });
  check('the BUILDER holds two alternatives, so a draft-level check would pass it', draftCount === 2, `${draftCount} drafts`);
  const rD = await send(D);
  check('  …but the send is refused, because the FROZEN shape is what the customer gets', rD.status === 409,
    `HTTP ${rD.status} — one of the two has no lines, and the freeze drops it`);
  check('  …and it names the group', /Service level/.test(rD.body?.message ?? ''), JSON.stringify(rD.body?.message ?? rD.raw.slice(0, 120)));
  check('  …and still froze nothing', (await versionsOn(D)) === 0, `${await versionsOn(D)} version(s)`);

  // ════════════════════════════════════════════════════════════════════════════════════════════
  console.log('\n— a refused send does not kill a live quote the customer already holds —');
  const E = await mkCard();
  const gE1 = { ...(await mkGroup(E, 'pick_one', 'Service level')), shape: 'pick_one' };
  await mkOpt(E, gE1, 'Bronze', 1);
  await mkOpt(E, gE1, 'Silver', 2);
  const good = await send(E);
  check('a VALID options quote sends', good.status === 200, `HTTP ${good.status} ${JSON.stringify(good.body?.message ?? good.raw.slice(0, 90))}`);
  // THE LINK'S IDENTITY, not a count. A successful re-send revokes the old link and mints a new
  // one, so "one live link" is true before AND after either outcome — a clause that counts cannot
  // tell a preserved link from a replaced one, and would have passed on the unfixed code.
  const linkBefore = await prisma.customerMagicLink.findFirst({ where: { job_card_id: E.card.id, revoked_at: null }, select: { id: true } });
  check('  …and the customer has a live link', !!linkBefore, linkBefore ? `link ${linkBefore.id.slice(0, 8)}` : 'none');
  // Now break the estimate and try again: the refusal must not revoke what is already out.
  await mkOpt(E, gE1, 'Gold', 3, { lineless: true });
  const gE2 = { ...(await mkGroup(E, 'pick_one', 'Aircon')), shape: 'pick_one' };
  await mkOpt(E, gE2, 'Regas only', 4);
  const rE = await send(E);
  check('the RE-send is refused', rE.status === 409, `HTTP ${rE.status}`);
  const linkAfter = await prisma.customerMagicLink.findFirst({ where: { job_card_id: E.card.id, revoked_at: null }, select: { id: true } });
  check('  …and the link the customer is holding is THE SAME ONE, still live',
    !!linkAfter && !!linkBefore && linkAfter.id === linkBefore.id,
    `${linkBefore?.id.slice(0, 8)} → ${linkAfter?.id.slice(0, 8) ?? 'NONE'} — the revoke ran before the freeze, so a refusal killed a good quote on its way to saying no`);

  // ════════════════════════════════════════════════════════════════════════════════════════════
  console.log('\n— and the valid one still accepts, exactly as before —');
  const liveV = await prisma.quoteVersion.findFirst({ where: { job_card_id: E.card.id, status: 'sent' }, select: { id: true } });
  const vOpts = await prisma.quoteOption.findMany({ where: { quote_version_id: liveV.id }, select: { id: true, title: true, group_id: true } });
  const sel = { byGroup: { [vOpts[0].group_id]: [vOpts[0].id] } };
  const acc = await post('/api/quote-accept-verbal', { jobCardId: E.card.id, selection: sel });
  check('a valid options quote accepts with a selection', acc.status === 200, `HTTP ${acc.status} ${JSON.stringify(acc.body?.message ?? acc.raw.slice(0, 90))}`);

  console.log('\n— the control: a plain quote is untouched by any of this —');
  const F = await mkCard();
  const rF = await send(F);
  check('a quote with no options sends exactly as before', rF.status === 200, `HTTP ${rF.status} ${JSON.stringify(rF.body?.message ?? rF.raw.slice(0, 90))}`);
  check('  …and froze one version', (await versionsOn(F)) === 1, `${await versionsOn(F)} version(s)`);

  // ════════════════════════════════════════════════════════════════════════════════════════════
  console.log('\n— the customer page, for a quote that was ALREADY sent broken —');
  // Built by hand, because the send now refuses to make one. This is the production state on
  // 2026-12-17: documents already in customers' inboxes that the new rule would have stopped.
  const G = await mkCard();
  const { createMagicLink } = await import('../lib/magic-link.ts');
  const gLink = await createMagicLink({ groupId: ZZ_GROUP, jobCardId: G.card.id, purpose: 'quote_view', recipient: 'zzsnd@example.invalid' });
  const vG = await prisma.quoteVersion.create({
    data: { group_id: ZZ_GROUP, job_card_id: G.card.id, version: 1, status: 'sent', magic_link_id: gLink.id,
      net_pennies: 30000, vat_pennies: 6000, gross_pennies: 36000, vat_registered: true, tax_label: 'VAT',
      created_by_user: user.id, sent_to: 'zzsnd@example.invalid',
      lines: { create: [{ position: 1, item_type: 'fixed', qty: 1, vat_rate: 20, labour_outsourced: false, description: 'Main work', unit_price: 300, line_vat: 60, line_total: 300 }] } },
    select: { id: true },
  });
  await prisma.jobCard.update({ where: { id: G.card.id }, data: { status: 'quoted' } });
  const gGroup = await prisma.quoteOptionGroup.create({ data: { quote_version_id: vG.id, shape: 'pick_one', position: 1, title: 'Supply Thermostat' }, select: { id: true } });
  await prisma.quoteOption.create({ data: { quote_version_id: vG.id, kind: 'variation', group_id: gGroup.id, group_key: 'choice', position: 1, title: 'Supply and fit thermostat', net_pennies: 10000, vat_pennies: 2000, gross_pennies: 12000 } });

  browser = await chromium.launch({ channel: 'chrome' });
  const page = await browser.newPage();
  const resp = await page.goto(`${B}/c/${gLink.rawToken}`, { waitUntil: 'domcontentloaded' });
  check('the customer page does NOT 500 on it', (resp?.status() ?? 0) === 200, `HTTP ${resp?.status()}`);
  const body = await page.locator('body').innerText();
  check('  …and says plainly that it cannot be accepted online',
    /cannot be accepted online|contact the garage|get in touch/i.test(body),
    body.replace(/\s+/g, ' ').slice(0, 130));
  // "Accept quote", not "Accept": the consent banner on a public page also has an Accept button,
  // and a selector that matched it was answering a different question.
  check('  …rather than offering a choice that can never be submitted',
    (await page.locator('button:has-text("Accept quote")').count()) === 0
    && (await page.locator('[data-testid="quote-options"]').count()) === 0,
    'a form that always refuses is worse than no form — and the chooser goes with it');
  check('  …while Decline is still offered, because that one works',
    (await page.locator('button:has-text("Decline quote")').count()) === 1,
    'a customer who does not want the work should not have to ring up to say so');

  console.log('\n— the builder says so while it is still being written —');
  // Card A still holds the one-alternative group that was refused at send.
  await page.context().addCookies([{ name: 'next-auth.session-token', value: session.split('=')[1], url: B }]);
  await page.goto(`${B}/admin/jobcards/${A.card.id}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="group-editor"]', { timeout: 20000 }).catch(() => {});
  const warn = page.locator('[data-testid="group-incomplete"]');
  check('the incomplete group carries a warning in the builder', (await warn.count()) === 1, `${await warn.count()} warning(s)`);
  check('  …saying there is nothing to choose between', /only one option/i.test(await warn.first().innerText().catch(() => '')),
    (await warn.first().innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 110));
  check('  …and the group is still THERE, not silently deleted',
    (await page.locator('[data-testid="group-editor"]').count()) === 1
    && (await prisma.quoteOptionGroupDraft.count({ where: { job_card_id: A.card.id } })) === 1,
    'one alternative is the normal state two seconds after "Add a choice" — removing it would delete work in progress');

  // The API agrees with the page, so the refusal is not cosmetic.
  const apiG = await fetch(`${B}/api/quote-respond`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: gLink.rawToken, action: 'accept', selection: { byGroup: {} } }),
  });
  check('  …and the API refuses it too, with no 500', apiG.status >= 400 && apiG.status < 500, `HTTP ${apiG.status}`);
} catch (e) {
  check('run completed', false, describeError(e));
} finally {
  if (browser) await browser.close().catch(() => {});
  await sweep();
  const left = await prisma.vehicle.count({ where: { group_id: ZZ_GROUP, registration: { startsWith: X } } });
  check('teardown removed every fixture row (audit rows stay — append-only)', left === 0, `${left} vehicle(s) left`);
  await prisma.$disconnect();
  const f = out.filter((c) => c === 'F').length;
  console.log(`\n${f} failures of ${out.length}`);
  process.exitCode = f ? 1 : 0;
}
