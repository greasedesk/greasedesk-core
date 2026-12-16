# Gate database — restore status

The gate (test) database is `greasedesk-gate`, Neon endpoint `ep-dry-forest-zae738ze`, carrying
`Environment { id: 'singleton', kind: 'test' }`. Production is a different endpoint and nothing in
this document touches it.

Its tenant data had been emptied, which turned a large block of gates red for an environmental
reason while the red text named application code. This note records how it is repopulated, what the
baseline is now, and what is still genuinely wrong.

---

## How to seed

```bash
node scripts/seed-test-db.mjs
```

Idempotent: it upserts on pinned ids, so running it twice changes nothing. Proved by taking a
28-model row census either side of a second run and diffing — identical but for the node PID in a
warning line.

It is named `seed-test-db.mjs` and **not** `seed-gate-db.mjs` on purpose. `scripts/gates.mjs`
discovers gates with the bare substring test `/gate|timing/`, so any filename containing "gate"
would be picked up and run as a gate.

### The two refusals

Both run before a single row is created, and both `process.exit(2)`.

1. **Endpoint.** `describeTarget()` from `scripts/_db-target.mjs` compares `DATABASE_URL` and
   `DIRECT_URL` against a SHA-256 of production's endpoint. The check is three-valued and `unknown`
   is treated as production, so the seed refuses anything not *positively* known to be non-production:

   ```
   REFUSING: the endpoint is not positively known to be non-production
   ```

2. **Marker.** The database must carry the test marker in its own rows, not merely in a connection
   string:

   ```
   REFUSING: the Environment marker reads <kind>, not test.
   ```

On success neither prints a refusal; the seed prints one target line and gets on with it:

```
Target: greasedesk-gate / ep-dry-forest-zae738ze (marker: test, endpoint: ep-dry-forest-zae738ze)
```

### What it creates

135 rows across 24 categories, every one carrying the `ZZSEED` marker, all synthetic. No production
customer, staff or vehicle data is copied anywhere.

| Tenant | Ref | What it is for |
| --- | --- | --- |
| ZZ Gate Garage | `GB-GD2141` | the general write-capable fixture tenant |
| ZZUS Motors | `US-GD2175` | the non-GB tax regime (`tax_model = sales_tax`) |
| ZZNV Motors | `GB-GDZZNV` | the non-VAT tenant |
| Kingsford (synthetic) | `GB-GD2369` | stand-in for the demo sales tenant |
| Marketbridge (synthetic) | `GB-GD2236` | stand-in for the frozen reference demo |

`GB-GDZZNV` is a shape the ref sequence **cannot** emit. `Group.ref` defaults to
`'GB-GD' || nextval('group_ref_seq')`, so the sequence can only ever append digits; a lettered
suffix is structurally unreachable, where a merely large number is only unreached *so far*.
`lib/locale-profiles.ts` reads the first two characters as the country and nothing parses the
suffix as a number, so the shape is safe to use.

The two demo refs are real production refs. They are recreated here as synthetic stand-ins because
the demo gates hardcode them and `lib/demo-tenants.ts` is left untouched. This is only safe because
`group_ref_seq` on the gate DB is at **10392** and `is_called`, so it can never issue 2236 or 2369
and collide with them.

### Deliberately not created

- **Photos.** `tenant-export-gate` asserts `blobCount === 1 && blobMissing === 1` across the whole
  tenant. Seeded photo rows have no R2 objects behind them, so a seeded pair made that read
  "3 copied, 1 missing". No gate needs them, so there are none — and `gate-db-health-gate` asserts
  their *absence*, so the decision fails loudly if someone adds them back.
- **A standing `ProviderConnection` on ZZ.** `@@unique([group_id, provider])` allows one, and three
  gates disagree about it: `consent-reach-gate` refuses to start if ZZ has any and asserts zero
  after teardown, while `pay-predicate-gate` and `pay-refusal-gate` need one. Each of the three now
  creates its own and removes it, so ZZ holds none between runs — the state all three assert.
- Car-sale invoices, stock disposals and `DueItemLine` rows on ZZ.

## Keeping the seed honest

`scripts/gate-db-health-gate.mjs` runs **first** in the core tier, 31 clauses, and asserts the real
threshold each dependent gate needs rather than "some rows exist" — all four application-fee values,
both tax columns, two paid invoices in `revenue-period-gate`'s own pinned window, the unmarked
`Clutch replacement` line, `stage_details_done` on the quoted cards, and the absence of photos,
provider connections and stock disposals. When it is green, the gates that depend on the seed have
what they need; when it is red it names the missing threshold, so a seed regression reports itself
instead of surfacing as a dozen unrelated reds.

---

## Baseline — 2026-12-16

Three full tiers over a freshly seeded gate database.

| Tier | Registered | Green | Red | Unrun | Time |
| --- | --- | --- | --- | --- | --- |
| core | 124 | 120 | 3 | 1 | 939s |
| money | 33 | 27 | 4 | 2 | 207s |
| slow | 36 | 33 | 3 | 0 | 646s |
| **total** | **193** | **180** | **10** | **3** | |

Not-green went from 42 at the start of this work, to 24 after the first seed pass, to **13** (10 red
+ 3 unrun). None of the 13 is an environmental red caused by missing seed data. The suite reports
`0 of those an unmet requirement` on all three tiers.

### Clause-level declines

Four gates assert real TMBS production data, which gates cannot reach by design. They now decline
the affected clauses rather than fail them — placed before any fixture creation, because
`declineToRun` calls `process.exit` and that runs neither a pending `finally` nor an `onTeardown`
sweep.

| Gate | Declined | Still asserted |
| --- | --- | --- |
| `costbase-clip-gate` | 7 | 5 |
| `due-timing-gate` | 4 | 26 |
| `wage-per-month-gate` | 2 | 9 |
| `quote-line-order-gate` | 1 (the June-golden clause) | 53 |
| `free-tenant-gate` | 1 (the TMBS clause) | 19 |

These are **clause-level** declines via `declineClause` / `reportDeclined` in
`scripts/_gate-preflight.mjs`, not whole-gate ones. Measured before choosing: declining the whole
gate would have discarded 7, 27 and 10 *passing* clauses in the first three to silence 5, 3 and 1
environmental reds. The declined count is reported separately and is explicitly **not** in the
failures denominator, so "0 failures of 5" cannot be mistaken for "everything passed".

Two of the seven clauses declined in `costbase-clip-gate` had been passing **vacuously** — the
comparison was `0 < 4,742,400` against an empty cost base. A decline is a more honest verdict than
that green was.

---

## Still genuinely wrong

None of these is a gate-database problem. They are listed so the next pass starts from a real list
rather than from the red count.

### Code / ceiling drift

| Item | What the gate says |
| --- | --- |
| `nullable-annotation-gate` (2 of 33) | 5 nullable columns past the ceiling, unannotated. Each needs a line saying what a null *means* on it — the three-states rule: a value, a refusal, or in-flight. |
| `prisma-any-gate` (1 of 11) | 7 `as any` past the ceiling. A cast is where the compiler stops checking; an `as any` on a Prisma result is how an enum gap survives a build. |
| `trading-name-gate` (1 of 26) | "documents minted since DO carry one — 0 since the column landed". The clause has nothing to judge, so it is reporting an empty population as a failure rather than as *nothing to check*. Needs either a fixture minted after the column, or an explicit not-yet verdict. |

### Real behaviour to investigate

| Item | What the gate says |
| --- | --- |
| `counter-payment-gate` (1 of 12) | `waitForSelector` timeout at 30s — the counter-payment panel never rendered. Same family as the pay-page timeouts; confirm whether it is the missing publishable key before reading it as a defect. |
| `refund-surfaces-gate` (1 of 20) | "the job card shows the SAME headline" — a refund is not changing the headline the card displays. |
| `flat-commission-gate` (6 of 19) | "the three frozen rows are untouched" — the largest single red left, and the only one with six failing clauses. |
| `free-not-checkout-gate` (2 of 16) | "the onboarding gate DOES send it to checkout — `{"onboarded":false,"firstIncompleteStep":"rates"}`". A free tenant is being routed to checkout by the onboarding root gate. |
| `free-tenant-gate` (2 of 20) | "the dashboard rendered PAST the banner — settled=false, 732 chars". Non-TMBS; the banner is not holding the dashboard. |
| `consent-reach-gate` (1 of 9) | `waitForSelector` timeout at 20s. |
| diary `no_show` clause (`diary-drag-gate`, 1 of 126) | "declined REACHES accepted, cancelled and no_show reach draft" — the long-known clause. Out of scope by standing instruction. |
| `/api/customers/search` phone bug | Known, unfixed. |
| diary site-switch closure | Known, unfixed. |
| leave booking audit trail | Known, unfixed. |

### Unrun — these have told us nothing

| Gate | What it needs |
| --- | --- |
| `prospect-gate` | Rewriting onto the current marketing engine. Every clause names `ProspectSequence`, `ProspectSending` or the `prospect_step_*` templates, none of which the prospect flow writes any more. A verdict from the old names over the new engine would be worse than no verdict. |
| `rep-pay-run-gate` | A `RepPayRun` row already exists and a pay run is platform-wide, so the gate refuses rather than collide with it. Needs its own scoped fixture, the way `jobcard-search-gate` and `leave-carryover-gate` were scoped. |
| `pay-refusal-gate` | A present-but-invalid `STRIPE_SECRET_KEY` **and** a publishable key in the served build. Here: secret present, publishable absent. |

### Demo-tenant gates: green, with one shape to keep

`demo-lifecycle`, `demo-refresh-guard`, `demo-subject`, `never-subscribes`, `rolling-12` and
`data-start-clip` are all green against the synthetic stand-ins. One thing is load-bearing and easy
to undo:

**A demo tenant is a third category — it issues documents and keeps no ledger.**
`payment-invariant-gate` holds two rules that both reach Marketbridge: nothing may carry a paid
figure without a ledger row (keyed on the cache), and no demo tenant may carry a `Payment` row at
all (keyed on `is_demo`). The first version of the seed set `amount_paid_pennies` with no payments
and broke rule one; adding fifteen `Payment` rows broke rule two. Neither rule deserved an override.
The consistent shape is `status: 'paid'` with a **NULL** cache and no ledger, and
`gate-db-health-gate` now pins it from both sides so a later "make the demo more realistic" edit
goes red instead of quiet.

`data-start-clip-gate` also needs the clipped and unclipped utilisation figures to differ by more
than five points, which is why Marketbridge has **one** technician at ~100 charged hours a month and
not three at two. Two tiny ratios differ by almost nothing. It currently reads 13.68% unclipped
against 25.15% clipped.
