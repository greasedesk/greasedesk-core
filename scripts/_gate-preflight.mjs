/**
 * File: scripts/_gate-preflight.mjs
 * Refuse to start a gate whose stdout is a pipe. Import on line one, before anything else.
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────────────────────────
 * Gates write fixtures to a REAL tenant and remove them in a `finally`. Piping one to `head` kills
 * the process the moment the reader closes — part-way through the run, before the finally. The
 * fixture stays on the tenant.
 *
 * That has now happened twice. The second time the lesson was already written down: a `| head -14`
 * on refund-surfaces-gate left a fixture refund on ZZ 0029 and an invoice cache reading 27000
 * against a real 12000. Writing it down did not work, because the note lived somewhere nobody was
 * looking at the moment the pipe got typed — the same shape as a stale comment. So it is enforced
 * here instead. Prose asks; structure enforces.
 *
 * ── WHAT COUNTS AS DANGEROUS ────────────────────────────────────────────────────────────────────
 * A FIFO on fd 1, and only that. A terminal is fine (nothing truncates it). `> run.log` is fine —
 * a regular file takes every byte. `| head`, `| grep`, `| tee`, `2>&1 | less` are all FIFOs and all
 * refused. Read the log file afterwards; that is the whole workaround, and it is a better one.
 *
 * ── THE ESCAPE ──────────────────────────────────────────────────────────────────────────────────
 * GATE_ALLOW_PIPE=1. For CI, which legitimately captures through a pipe. It is not a silent
 * allowance: with it set, an EPIPE on stdout is reported LOUDLY on stderr, because a run that died
 * mid-teardown must never look like a run that finished.
 *
 * ── WHY IT REFUSES INSTEAD OF RECOVERING ────────────────────────────────────────────────────────
 * EPIPE arrives after the damage, mid-teardown, with the process already dying and no reliable
 * point to recover from. Refusing up front costs nothing and is unambiguous.
 *
 * ── AND WHY EVERY GATE IMPORTS IT EXPLICITLY ────────────────────────────────────────────────────
 * Structure a gate cannot run without gets adopted; structure it merely ought to use does not.
 * That is why `_ts.mjs` is universal and the written-down lesson was not. This module is weaker
 * than `_ts.mjs` on that test — a gate still runs if the line is missing — so the line was added to
 * all 29 gates at once, and `_ts.mjs` and `_gate-retry.mjs` both chain to it. A new gate is written
 * by copying an existing one, which is the mechanism that actually carries a convention forward.
 */
import { fstatSync } from 'node:fs';
// The one key matcher (anchored-match-gate bans hand-written ones). A leaf: it loads before _ts.mjs registers anything.
const { keyRegex } = await import('../lib/anchored-match.ts');

// Idempotent: three entry points chain here and a gate may import it directly.
if (!globalThis.__gatePreflightRan) {
  globalThis.__gatePreflightRan = true;

  const allowed = process.env.GATE_ALLOW_PIPE === '1' || process.env.GATE_ALLOW_PIPE === 'yes';

  /** A pipe on fd 1. Terminals and regular files are safe; a closed fd 1 is not. */
  const stdoutIsPipe = () => {
    if (process.stdout.isTTY) return false;
    try {
      return fstatSync(1).isFIFO();
    } catch {
      return true; // cannot stat fd 1 — output has nowhere safe to go. Treat as dangerous.
    }
  };

  if (stdoutIsPipe() && !allowed) {
    const name = process.argv[1]?.split('/').pop() ?? 'this gate';
    // stderr, NOT stdout: the whole problem is that stdout goes somewhere that stops reading.
    process.stderr.write(
      `\nREFUSING TO RUN — ${name}'s stdout is a pipe.\n\n` +
      `  A gate writes fixtures to a real tenant and removes them in a finally block. If the\n` +
      `  reader closes early (head, grep -m, less, a killed pager) this process dies part-way\n` +
      `  through and THE FIXTURES STAY ON THE TENANT. That has happened twice; the last one left\n` +
      `  a fixture refund on a live invoice reading 27000 against a real 12000.\n\n` +
      `  Do this instead:\n` +
      `      node ${process.argv[1] ?? 'scripts/<name>-gate.mjs'} > /tmp/gate.log 2>&1; echo $?\n` +
      `      grep -E '^(✗|[0-9]+ failures)' /tmp/gate.log\n\n` +
      `  If you genuinely need a pipe (CI capture), set GATE_ALLOW_PIPE=1. A truncated run will\n` +
      `  then be reported on stderr rather than passing silently.\n\n`,
    );
    process.exit(2); // 2 = refused to start. A gate FAILURE is 1; the two must not look alike.
  }

  if (allowed) {
    // Permitted, not trusted. If the reader does close early, say so where it can still be seen.
    process.stdout.on('error', (e) => {
      if (e?.code !== 'EPIPE') return;
      try {
        process.stderr.write(
          '\nEPIPE ON STDOUT — the reader closed early and this run was TRUNCATED.\n' +
          '  Teardown may not have completed. Check the tenant for leftover fixtures before\n' +
          '  trusting anything above. (GATE_ALLOW_PIPE was set, so the pipe was permitted.)\n',
        );
      } catch { /* stderr is gone too; nothing left to report with */ }
    });
  }
}

/**
 * ── THE CLIENT A GATE SHOULD USE ────────────────────────────────────────────────────────────────
 * Thirty-three gates built their own `new PrismaClient()`, which sounds harmless and is not:
 *
 *   NO RETRY. `lib/db` absorbs the transient faults this database actually produces — a Neon
 *   compute asleep after idle refusing the first caller. A bare client gets none of it, and the
 *   result is a red that means nothing: three separate gates in one slow run on 30 Aug, all three
 *   green standalone minutes later. Each one has to be re-run by hand to be believed, and re-running
 *   is exactly what makes a real failure look like a blip.
 *
 *   TWO CLIENTS. Eighteen of the thirty-three ALSO import an app lib that reaches `lib/db`, so the
 *   process quietly held two clients and two pools — in precisely the gates doing the heaviest work.
 *
 * WHY IT IS A FUNCTION AND NOT AN IMPORT. `lib/db` is TypeScript, and the `@/` resolver is not
 * registered until a gate imports `./_ts.mjs` — which convention puts AFTER this module. A static
 * import here would fail at load; importing at CALL time lands after the hook.
 *
 * ── AND WHY THE ENV VAR IS SET HERE ─────────────────────────────────────────────────────────────
 * `lib/db` builds its client at module load and only wraps the retry when DB_RETRY_TRANSIENT=1.
 * The runner sets it; a gate run by hand does not, so the retry was absent exactly when somebody
 * was debugging one gate on its own. It is set at THIS module's load — the first import in every
 * gate — because setting it inside gatePrisma() would be too late for the eighteen gates whose app
 * imports pull `lib/db` in first. Never read in production: nothing outside scripts/ imports this.
 */
if (!process.env.DB_RETRY_TRANSIENT) process.env.DB_RETRY_TRANSIENT = '1';

/**
 * ── BOTH CHECKS, AND WHY NEITHER ALONE WOULD DO ────────────────────────────────────────────────
 * A pure function of two facts, so it can be proved without repointing anything at production.
 *
 *   endpoint  (scripts/_db-target) answers before a schema exists and catches the case where the
 *             connection string names production. It cannot catch a RESTORED COPY of production,
 *             which hashes to an unfamiliar endpoint and is full of customers.
 *   marker    (the Environment row) travels WITH the data, so a restored copy still says
 *             `production`. It cannot answer on a database with no schema yet.
 *
 * Each covers the other's blind spot, so both must pass. Anything other than a positive `test` on
 * both is a refusal — `unknown` included, because the question is whether it is safe to write
 * fixtures here and silence is not a yes.
 *
 * It DECLINES rather than failing: a gate pointed at the wrong database has not tested anything,
 * and a red would say "the code is broken", which is a different and untrue thing.
 */
export function gateDbRefusal(target, markerKind) {
  if (!target?.safe) {
    return `the database is not positively known to be a test one — runtime ${target?.runtime ?? '?'} `
      + `${target?.runtimeEndpoint ?? '(unset)'}, migrations ${target?.migrations ?? '?'} ${target?.migrationsEndpoint ?? '(unset)'}. `
      + 'Point DATABASE_URL and DIRECT_URL at the gate database. Gates do not run against production.';
  }
  if (markerKind !== 'test') {
    return `the Environment marker reads ${markerKind ?? 'MISSING'}, not test. A database that has not `
      + 'declared itself a test environment is treated as production — including a restored copy of it, '
      + 'which the endpoint check cannot tell apart from anywhere else.';
  }
  return null;
}

export async function gatePrisma() {
  const { prisma } = await import('../lib/db.ts');
  const { describeTarget } = await import('./_db-target.mjs');
  const marker = await prisma.environment
    .findUnique({ where: { id: 'singleton' }, select: { kind: true } })
    .catch(() => null);
  const refusal = gateDbRefusal(describeTarget(), marker?.kind ?? null);
  if (refusal) {
    await prisma.$disconnect().catch(() => {});
    declineToRun(refusal);
  }
  return prisma;
}

/**
 * ── AN ERROR THAT NAMES ITSELF, EVEN WITH NOTHING TO SAY ────────────────────────────────────────
 * Every gate reported a thrown error as `String(e?.message ?? e)`. That is fine until the error has
 * no message — and the one that actually happens here has none. A Neon compute asleep after idle
 * refuses the first caller, and Prisma reports it as a PrismaClientInitializationError carrying
 * neither `code` nor message, so the summary printed:
 *
 *     ✗ run completed  —
 *
 * A red with an empty reason. It cost three days of "unexplained one-off" failures, and one gate
 * had already worked around it locally with `|| '(empty message)'` — which says a fault occurred
 * and still not which.
 *
 * The class name is always there, so lead with it. Falling back to `String(e)` is not enough: for
 * an Error subclass that yields "PrismaClientInitializationError: " with the same empty tail, and
 * for a plain object it yields "[object Object]".
 *
 * Deliberately total — it is called from catch blocks, and a reporter that throws while reporting
 * replaces the failure with its own.
 */
export function describeError(e) {
  if (e == null || typeof e !== 'object') return String(e);
  const ctor = e.constructor?.name;
  const cls = ctor && ctor !== 'Object' ? ctor : (typeof e.name === 'string' ? e.name : '');
  const code = e.code != null ? ` [${e.code}]` : '';
  const msg = typeof e.message === 'string' ? e.message.trim() : '';
  if (!cls && !code) return msg || String(e);
  return `${cls}${code}${msg ? `: ${msg}` : ''}`;
}

/**
 * ── A SELECTOR TIMEOUT MIGHT BE THE STALE-CLIENT GUARD ──────────────────────────────────────────
 * lib/client-freshness makes a stale dev-server client say so ON THE PAGE. A gate driving Chrome
 * with waitForSelector never reads that page: it waits for an element the error page does not have
 * and reports a bare timeout — which is exactly the wrong-diagnosis problem the guard exists to
 * stop, moved one level out. So a gate that fails can ask, and be told.
 *
 * Exported rather than automatic: it costs a fetch, and only browser-driving gates need it.
 */
import { DEV_PORT } from './_dev-port.mjs';

/**
 * ── A GATE THAT DECLINED TO START IS NOT A GATE THAT FAILED ─────────────────────────────────────
 * EXIT CODE 4, RESERVED. Seven gates refuse to start when the world is not clean enough to test in
 * — leftover fixtures on ZZ, a platform-wide pay run already open. Every one of them threw, landed
 * in its own catch, and reported as a RED indistinguishable from a real assertion failure.
 *
 * A red says "the code under test is broken". A refusal says "I could not test the code". Reporting
 * the second as the first is smaller than the reverse, and it still trains the reader to look past
 * reds — which is exactly how `body padding-bottom 0px` sat for two days over a customer pay page
 * with no Pay button.
 *
 * So: print the reason, exit 4, and let the runner count it as UNRUN. Not green, not red, and never
 * absorbed into either. 3 is taken by the stale-client abort; 2 was account-terms-gate's ad-hoc
 * version of this and is now this.
 */
export const EXIT_UNRUN = 4;
/**
 * ── A CREDENTIAL A GATE CANNOT NAME, IT CAN STILL REMOVE ────────────────────────────────────────
 * A gate that POSTs /api/invoice-sms never sees the magic link it caused: the endpoint mints it, the
 * customer's own phone goes on it, and the id is never returned. Three gates did exactly that and
 * reported green, and ZZ accumulated 105 LIVE pay credentials between 30 August and 12 September —
 * one per suite run, each valid for fourteen days. Nothing was wrong with any single gate's
 * assertions; the litter was simply nobody's.
 *
 * So the tenant's links are photographed BEFORE the act and again after, and anything new is removed
 * BY ITS OWN ID. That is the nearest thing to tearing down by the fixture's own id when the fixture
 * was never handed to you — and it is why this is a diff rather than a `created_at >= startedAt`
 * sweep, which would also take a link another process minted during the run.
 *
 * Usage:
 *   const creds = await trackCredentials(prisma, ZZ);   // before anything that might mint
 *   …                                                   // drive the endpoint
 *   const r = await creds.release();                    // in the finally
 *   check('teardown left no credential behind', r.ok, r.detail);
 *
 * release() DELETES, matching what every hand-written gate teardown here already does. It is scoped
 * to ids that did not exist at snapshot time, on one tenant, and it refuses to touch a link that has
 * been USED — a used credential is evidence about behaviour, and deleting it hides what happened.
 */
export async function trackCredentials(prisma, groupId) {
  if (!groupId) throw new Error('trackCredentials: a groupId is required — an unscoped sweep is not a teardown');
  const idsOf = async () => new Set((await prisma.customerMagicLink.findMany({
    where: { group_id: groupId }, select: { id: true },
  })).map((r) => r.id));
  const before = await idsOf();
  return {
    before,
    async release() {
      const after = await idsOf();
      const fresh = [...after].filter((id) => !before.has(id));
      if (!fresh.length) return { ok: true, deleted: 0, kept: 0, detail: 'nothing was minted' };
      // A USED link stays. It says something happened; the point of the teardown is litter, not history.
      const used = await prisma.customerMagicLink.findMany({
        where: { id: { in: fresh }, OR: [{ use_count: { gt: 0 } }, { consumed_at: { not: null } }] },
        select: { id: true },
      });
      const usedIds = new Set(used.map((r) => r.id));
      const removable = fresh.filter((id) => !usedIds.has(id));
      const del = removable.length
        ? await prisma.customerMagicLink.deleteMany({ where: { id: { in: removable }, group_id: groupId } })
        : { count: 0 };
      const leftLive = await prisma.customerMagicLink.count({
        where: { group_id: groupId, revoked_at: null, consumed_at: null, expires_at: { gt: new Date() } },
      });
      return {
        ok: del.count === removable.length && leftLive === 0,
        deleted: del.count, kept: usedIds.size,
        detail: `${del.count} of ${removable.length} removed`
          + (usedIds.size ? `, ${usedIds.size} USED and kept` : '')
          + `; ${leftLive} live credential(s) left on the tenant`,
      };
    },
  };
}

/**
 * ── TEARDOWN THAT SURVIVES THE RUNNER'S CAP ─────────────────────────────────────────────────────
 * A gate that exceeds its `@gate-timeout` used to be SIGKILLed, and SIGKILL cannot be trapped — so
 * its `finally` never ran and its fixtures stayed. One mechanism, three symptoms: a false RED, the
 * residue, and the NEXT run refusing because it found residue. The refusal was the only honest one.
 *
 * The runner now sends SIGTERM first and waits. SIGTERM's DEFAULT action also skips `finally`, so a
 * handler is required — and installing one in ninety gates is not the fix. It goes here, in the
 * file every gate already imports, and a gate hands over the sweep IT ALREADY HAS:
 *
 *     onTeardown(sweep);           // once, right after the sweep is defined
 *     ...
 *     } finally { await sweep(); } // unchanged; the same function, two callers
 *
 * ONE SWEEP WITH TWO CALLERS, never two sweeps. The alternative — the runner cleaning up by itself
 * from a declared prefix — can only remove what the prefix describes, and teardown cannot remove
 * what it never learned about. The gate is the only thing that knows what it made.
 *
 * Registered functions must be IDEMPOTENT: a gate killed while its own `finally` is mid-sweep will
 * run parts of it twice. Every existing sweep is a `deleteMany`, which already is.
 */
const TEARDOWNS = [];
let tearingDown = false;

export function onTeardown(fn) {
  if (typeof fn !== 'function') throw new Error('onTeardown needs a function');
  TEARDOWNS.push(fn);
}

/** Runs every registered sweep, newest first, and never lets one failure skip the others. */
async function runTeardowns(why) {
  if (tearingDown) return;
  tearingDown = true;
  for (const fn of [...TEARDOWNS].reverse()) {
    try { await fn(); } catch (e) { console.log(`  teardown step failed during ${why}: ${describeError(e).slice(0, 120)}`); }
  }
}

/**
 * THE GRACE PERIOD IS THE RUNNER'S; this end just has to be quick and say so. The exit code stays
 * the one the signal implies, so the runner still reports the gate as never having returned — the
 * fixtures are gone but the TIMEOUT is not forgiven, because a gate that cannot finish inside its
 * own declared budget is still a problem to look at.
 */
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, async () => {
    console.log(`\n${sig} — sweeping this gate's fixtures before exit. The timeout still counts.`);
    await runTeardowns(sig);
    process.exit(143);
  });
}

/**
 * ── THE LIMITER PAGE IS NOT A FAILURE, AND IT SAYS SO ITSELF ───────────────────────────────────
 * Magic links are rate limited to 60 per IP per hour (lib/magic-link MAGIC_LIMITS). The RUNNER
 * reaps loopback rows once per tier; a gate run STANDALONE does not, so a gate that mints a
 * customer link poisons itself after enough re-runs — and then reports "the panel is missing",
 * which is true of the page and false about the code.
 *
 * That happened on 2026-10-12: fifteen re-runs spent exactly 60, and the next hour went to reading
 * source while the page said, in words, "Too many links have been opened from this connection in
 * the last hour."
 *
 * A gate that opens a customer link passes the page body through this before concluding anything.
 */
export const LIMITER_EXHAUSTED = /Too many links have been opened from this connection/i;

export function declineIfLimiterExhausted(bodyText) {
  if (!LIMITER_EXHAUSTED.test(String(bodyText ?? ''))) return false;
  declineToRun(
    'the magic-link limiter is spent (60 per IP per hour) — this run minted one too many, which is a '
    + 'property of how often this gate has been re-run, not of the code. The tier runner reaps loopback '
    + 'rows; a standalone re-run does not. Clear them with `node scripts/_reap-loopback-limits.mjs '
    + 'http://localhost:3010` and run again.',
  );
  return true;
}

/**
 * ── A SINGLE CLAUSE WHOSE PREMISE IS ABSENT, WHERE THE GATE ITSELF STILL HAS WORK ───────────────
 * declineToRun is whole-gate and calls process.exit. That is the right answer when the gate's
 * SUBJECT is missing, and the wrong one when three clauses of thirty read a tenant the gate can no
 * longer reach: declining the lot reports a gate as untested while twenty-seven real assertions sat
 * there ready to run. Measured before this was written — costbase-clip 5 TMBS clauses of 12,
 * wage-per-month 1 of 11, due-timing 3 of 30 — so whole-gate declines would have discarded 7, 10
 * and 27 passing clauses to silence 5, 1 and 3 environmental reds.
 *
 * A declined clause is NOT a pass. It is printed, named, and counted in its own category, and it is
 * kept OUT of the `N failures of M` denominator — the suite's own rule that unaccounted is its own
 * category, applied one clause down. The premise is read once, at the top of the gate and before
 * any fixture exists, so a decline never strands rows on a tenant.
 */
export function declineClause(declined, name, reason) {
  declined.push({ name, reason });
  console.log(`\u2298 ${name}  — DECLINED: ${reason}`);
  return false;
}

/** Prints the declined block. Call it beside the failures line, never instead of it. */
export function reportDeclined(declined) {
  if (!declined?.length) return;
  console.log(`\n${declined.length} clause(s) DECLINED — premise absent, so neither tested nor failed:`);
  for (const d of declined) console.log(`  \u2298 ${d.name}`);
  console.log('  The failures line above counts only clauses that ran. These are not in its denominator.');
}

export function declineToRun(reason) {
  console.log(`\nUNRUN — ${reason}`);
  console.log('  Nothing was tested. This is not a failure of the code under test.');
  process.exit(EXIT_UNRUN);
}

/**
 * ── THE ONE PLACE A GATE LEARNS WHERE THE SERVER IS ─────────────────────────────────────────────
 * `process.env.GATE_BASE ?? 'http://localhost:3000'` was written out FORTY-FIVE TIMES, once per
 * gate, and worked forty-five times by everyone copying it correctly. On 2026-09-08 another
 * project took port 3000 on this machine; GATE_BASE moved the forty-five, and the two gates that
 * had spelled the origin their own way carried on driving the other application for a day and a
 * half. Their reds were not reds — they were a suite testing something else and saying nothing.
 *
 * So the origin is derived HERE and nowhere else. gate-origin-gate asserts that no gate file
 * declares its own, which is what stops the copied idiom coming back.
 */
export function gateOrigin() {
  return process.env.GATE_BASE ?? `http://localhost:${DEV_PORT}`;
}

/**
 * The Engine Room's own origin, on the SAME port as everything else.
 *
 * middleware.ts serves /superadmin only on er.greasedesk.com and 404s it everywhere else, so a gate
 * on localhost cannot see the portal at all. The two gates that drive it launch Chromium with
 * `--host-resolver-rules=MAP er.greasedesk.com 127.0.0.1` so the browser genuinely sends that Host
 * and the real middleware runs. The HOSTNAME is essential and the PORT is not — which is exactly
 * the distinction the hardcoded literal lost. Derived from gateOrigin so one env var moves both.
 */
export function erOrigin() {
  const { port, protocol } = new URL(gateOrigin());
  return `${protocol}//er.greasedesk.com${port ? `:${port}` : ''}`;
}

/** The resolver rule that makes erOrigin() reachable. Beside the origin, so they cannot drift. */
export const ER_RESOLVER_ARGS = ['--host-resolver-rules=MAP er.greasedesk.com 127.0.0.1'];

/**
 * The rep portal's own origin, on the SAME port again.
 *
 * Second instance of the erOrigin arrangement, and written the same way ON PURPOSE: middleware.ts
 * serves /rep only on reps.greasedesk.com and 404s it everywhere else, so a gate on localhost
 * cannot see the portal at all. The HOSTNAME is what middleware branches on and the PORT is what
 * GATE_BASE moves — derived from gateOrigin so one env var still moves all three.
 */
export function repOrigin() {
  const { port, protocol } = new URL(gateOrigin());
  return `${protocol}//reps.greasedesk.com${port ? `:${port}` : ''}`;
}

/** The resolver rule that makes repOrigin() reachable. Beside the origin, so they cannot drift. */
export const REP_RESOLVER_ARGS = ['--host-resolver-rules=MAP reps.greasedesk.com 127.0.0.1'];

/**
 * The affiliate site's own origin, on the SAME port — the third instance of the arrangement above,
 * written the same way on purpose.
 *
 * NO RESOLVER ARGS BESIDE IT, unlike er. and reps., and that is not an omission: the affiliate site
 * is SERVER-RENDERED and its gate drives it with raw HTTP and a Host header, which needs no browser
 * and no DNS rule. Add them the day a clause needs a real browser here.
 */
export function affiliateOrigin() {
  const { port, protocol } = new URL(gateOrigin());
  return `${protocol}//affiliates.greasedesk.com${port ? `:${port}` : ''}`;
}

/**
 * ── OFF THE CUSTOMER BUDGET (2026-09-09) ───────────────────────────────────────────────────────
 * This asked /c/aaaaaaaaaaaaaaaa — a CUSTOMER MAGIC LINK path, rate-limited at 60 per IP per hour —
 * and read the guard's banner out of the HTML. Twenty-five gates call this FROM THEIR CATCH, so
 * every red spent one: reds caused exhaustion, exhaustion caused reds, and five gates went red for
 * that reason alone. A diagnostic must not spend a budget that belongs to customers.
 *
 * It now asks /api/dev/client-freshness, which exists for this and answers a boolean.
 *
 * ALWAYS THE CONFIGURED ORIGIN, whatever 'base' a caller passes: it is ONE PROCESS behind all three
 * hosts, and er./reps. 404 everything outside their own allow-lists — so a gate that passed erOrigin
 * here would have got a 404 and read it as "not stale", which is the wrong answer arrived at
 * silently. The parameter is kept so the twenty-five call sites need no edit.
 */
export async function explainIfClientStale(_base = gateOrigin()) {
  try {
    const r = await fetch(`${gateOrigin()}/api/dev/client-freshness`);
    const t = await r.text();
    if (keyRegex('stale', 'true').test(t)) {
      console.log('\n  ⚠  THE DEV SERVER IS RUNNING AN OLD PRISMA CLIENT — restart it and re-run.');
      console.log('     (This failure is almost certainly that, not the thing being tested.)\n');
      return true;
    }
  } catch { /* the server being down is a different problem, and its own error says so */ }
  return false;
}

// ── WHICH SITE IS ZZ'S ───────────────────────────────────────────────────────────────────────────

/**
 * ZZ Gate Garage, the tenant. The GROUP id is pinned because it is the tenant's identity and every
 * gate already pins it. The SITE id deliberately is not: see zzSite below.
 */
export const ZZ_GROUP = 'c75ac44e-250a-4c90-98ba-a8326e98dad5';

/**
 * ZZ'S RESTING STATE FOR `is_internal`, AND WHY IT IS A FACT AND NOT A CAPTURE (2026-11-01).
 *
 * ── WHAT HAPPENED ──────────────────────────────────────────────────────────────────────────────
 * free-tenant-gate clears `is_internal` ON PURPOSE, as a fixture, to prove that the free decision
 * alone silences the subscription banner. It restores it in a `finally`. On 2026-11-01 that gate
 * HUNG and was killed after 300s — and a killed process never reaches its `finally`, so ZZ was
 * left holding the fixture value, `null`.
 *
 * That alone would be an afternoon's confusion. What made it a day's was the shape of the restore:
 * both free-* gates captured `is_internal` at the START of the run and put THAT value back. So
 * every run after the kill captured `null`, restored `null` faithfully, and asserted — correctly —
 * that teardown had restored every flag. The corruption became self-perpetuating and the teardown
 * clause that should have caught it agreed with it.
 *
 * ── WHY IT LOCKED EVERYTHING ───────────────────────────────────────────────────────────────────
 * lib/onboarding returns early for a tenant that will never subscribe, and `is_internal` is how ZZ
 * qualifies. Without it ZZ walks the real onboarding and stops on the phone step it has no record
 * for, so its DASHBOARD IS LOCKED — and every gate that needs a job card or a dashboard times out
 * on a selector that will never appear. core went 16 RED → 28 and slow 13 → 24 for this one column.
 *
 * ── SO IT IS DECLARED HERE ─────────────────────────────────────────────────────────────────────
 * A gate that clears this flag restores it to THIS value, not to what it found, and asserts the
 * resting state when it starts. A capture-and-restore teardown can only preserve what the previous
 * run left; a declared value is the only thing that can correct it.
 */
export const ZZ_RESTING_INTERNAL = true;

/**
 * When this process began. The discriminator between a live fixture and a leak — see zzSite.
 * Captured at module load, which for every gate is its first import.
 */
const PROCESS_START = new Date();

/**
 * Clock skew allowance between this machine and Neon. `created_at` is the DATABASE's now(), and it
 * is compared against a timestamp taken here; a site created seconds before this process started is
 * treated as in-flight rather than leaked. It only blunts detection of leaks under a minute old,
 * which are the ones least likely to be leaks at all.
 */
const SKEW_MS = 60_000;

/**
 * ZZ'S CANONICAL SITE — resolved, never pinned, and refusing when the tenant is not clean.
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────────────────────────
 * Twenty-two gates used to open with `site.findFirst({ where: { group_id: ZZ } })`. That is not a
 * lookup, it is a coin toss the moment ZZ holds more than one site — and ZZ legitimately holds more
 * than one whenever a site-creating gate is mid-run, or permanently once one of them leaks. A
 * leaked fixture site did exactly that on 2026-08-22: `intake-prompts-gate` read its switches and
 * found them ON, `no-show-gate` got a site with no bay and silently wrote a booking with no slot,
 * and both failed on assertions describing something else entirely. Neither named the real cause.
 *
 * ── HOW IT IDENTIFIES THE CANONICAL SITE ────────────────────────────────────────────────────────
 * Through `User.primary_site_id` on ZZ's owner. Not a pinned uuid, which would be a second place to
 * update and would go quietly wrong against a rebuilt tenant; not the site NAME, because a name is
 * exactly what a leaked duplicate shares with the live fixture it came from. `primary_site_id` is
 * the product's own answer to "which site is this person's", it survives a rename, and it is what
 * getVisibility already reports as primarySiteId.
 *
 * ── HOW IT TELLS A LIVE FIXTURE FROM A LEAK ─────────────────────────────────────────────────────
 * By AGE, not by name. Five gates legitimately create their own ZZ sites — 'ZZ Oil Prompt Site',
 * 'ZZ Timing Fixture Site', 'ZZ Escalation Site', 'ZZ Gate — drift fixture', 'ZZ Offer Site' and
 * 'ZZ Offer Site Two' — and an allow-list of those names could not work, because a LEAKED site
 * carries the same name as the live one it failed to become. What separates them is when they were
 * made: a fixture of the currently-running gate was created after this process started, and
 * anything older is by definition somebody else's residue. The runner is sequential, so during a
 * gate's run its own fixtures are the only ones in flight.
 *
 * A site created after PROCESS_START by a CONCURRENT process is allowed through rather than
 * flagged. That is the safe direction — a false refusal would red a gate that is doing nothing
 * wrong — and it is the reason not to run gates alongside the runner, which is how the leak this
 * guards against was made in the first place.
 *
 * ── THE COST, STATED ────────────────────────────────────────────────────────────────────────────
 * One leak reds twenty-two gates rather than one. That is the intent: a leaked site is a broken
 * environment, not a failing assertion, and twenty-two gates naming the same site in the same
 * sentence is a better morning than one arbitrary gate failing on something unrelated.
 */
export async function zzSite(prisma) {
  const owner = await prisma.user.findFirst({
    where: { group_id: ZZ_GROUP, is_owner: true },
    select: { email: true, primary_site_id: true },
  });
  if (!owner) {
    throw new Error('zzSite: ZZ Gate Garage has no owner — the tenant this gate needs is not set up.');
  }
  if (!owner.primary_site_id) {
    throw new Error(`zzSite: ZZ's owner (${owner.email}) has no primary_site_id, which is what identifies the canonical site. Set it and re-run.`);
  }
  const sites = await prisma.site.findMany({
    where: { group_id: ZZ_GROUP },
    select: { id: true, site_name: true, created_at: true },
    orderBy: { created_at: 'asc' },
  });
  const canonical = sites.find((s) => s.id === owner.primary_site_id);
  if (!canonical) {
    throw new Error(`zzSite: ZZ's owner points at site ${owner.primary_site_id}, which is not one of ZZ's ${sites.length} site(s).`);
  }
  const cutoff = new Date(PROCESS_START.getTime() - SKEW_MS);
  const leaked = sites.filter((s) => s.id !== canonical.id && s.created_at < cutoff);
  if (leaked.length) {
    const lines = leaked.map((s) => `    ${s.id}  ${s.created_at.toISOString()}  "${s.site_name}"`).join('\n');
    throw new Error(
      `zzSite: ZZ holds ${leaked.length} site(s) that are neither canonical nor this run's fixtures:\n${lines}\n`
      + `  Each was created before this process started, so it is residue from a gate that did not tear down.\n`
      + `  A gate picking one of these reads the wrong switches and the wrong bays, and fails somewhere else.\n`
      + `  Clear them (rows that reference them FIRST) and re-run. Canonical is ${canonical.id} "${canonical.site_name}".`,
    );
  }
  return { id: canonical.id };
}

// ── IS THE DEV SERVER ACTUALLY SERVING THE PAGE WE ARE ABOUT TO DRIVE? ───────────────────────────

/**
 * WARM THE ROUTE, THEN SAY WHETHER IT ANSWERS.
 *
 * `next dev` compiles pages on demand and disposes them when inactive, and the recompile window
 * serves 404s. Four gates went red that way in one afternoon — battery, counter-payment,
 * client-freshness and marketing-lists — each truncating mid-run and passing alone a minute later,
 * because running it alone hits a route the previous run left warm. Three of the four died as
 * `page.waitForSelector: Timeout` on a page that was never served; only client-freshness said what
 * had happened, and only because it happens to fetch a URL and check the status first.
 *
 * next.config now holds pages for an hour, which should stop this at the cause. This is the second
 * half: a gate should not be able to fail that way SILENTLY again.
 *
 * IT WARMS RATHER THAN ASSERTING COLD, deliberately. A preflight that fails the run on one
 * transient 404 trades a confusing red for a different confusing red. Three attempts over ~9s is
 * far longer than a compile window and far shorter than the 25-30s selector timeouts it replaces —
 * so a genuinely broken server still fails, by name, in a third of the time and with the reason.
 *
 * Returns rather than throws, because the caller owns its own check() and its own wording.
 */
export async function serverReady(pathname = '/admin/login', base = gateOrigin()) {
  let status = 0;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const r = await fetch(`${base}${pathname}`, { signal: AbortSignal.timeout(8000) });
      status = r.status;
      // Drain the body: an unread response can leave the socket half-open, and the next request
      // then waits on a connection the server thinks is still in use.
      await r.text().catch(() => '');
      if (status === 200) return { ok: true, status, attempts: attempt };
    } catch { status = 0; }
    if (attempt < 3) await new Promise((r) => setTimeout(r, 3000));
  }
  return { ok: false, status, attempts: 3 };
}
