-- @migration: additive
--
-- LEAVE CARRY-OVER: unused leave crossing into the next leave year, under a cap, with a deadline.
--
-- Two defaulted columns on "Group" and one brand-new table. No backfill, nothing dropped, nothing
-- renamed, and nothing deployed reads or writes any of it.
--
-- ── EVERY CONSTRAINT IS INSIDE THE CREATE TABLE, DELIBERATELY ───────────────────────────────────
-- A separate ADD CONSTRAINT / CREATE UNIQUE INDEX classifies CONSTRAINING (lib/migration-deploy-
-- rules) and would cost the two-push dance for constraints that cannot reach any writer, because
-- the table did not exist a moment ago. The names match what Prisma names the same attributes —
-- <Table>_pkey, <Table>_<cols>_key, <Table>_<col>_fkey — so the schema and the database are
-- identical by construction and `migrate diff` stays empty. Non-unique indexes stay as CREATE
-- INDEX: an index rejects no write. (The convention is stated in 20261031210000_affiliate_portal.)
--
-- ── WHY BOTH "Group" COLUMNS CARRY A DEFAULT ───────────────────────────────────────────────────
-- This database is shared with a DEPLOYED build. Between applying this and the new deployment
-- being promoted, the old code is still inserting Group rows and knows nothing of these columns; a
-- NOT NULL column without a default would refuse every one of those inserts, and a garage signing
-- up in that window would simply fail.
--
-- ── AND WHY max_days DEFAULTS TO 0 ─────────────────────────────────────────────────────────────
-- Zero means carry-over is OFF. Every existing tenant therefore keeps exactly today's behaviour
-- until an admin sets a maximum, rather than silently acquiring a leave policy nobody chose.
-- expiry_months defaults to 3 (31 March on a calendar leave year) and is inert until max_days is
-- non-zero, so the pair fails closed.

ALTER TABLE "Group" ADD COLUMN "leave_carryover_max_days" DECIMAL(4,1) NOT NULL DEFAULT 0;
ALTER TABLE "Group" ADD COLUMN "leave_carryover_expiry_months" INTEGER NOT NULL DEFAULT 3;

CREATE TABLE "LeaveCarryOver" (
    "id" TEXT NOT NULL,
    "group_id" TEXT NOT NULL,
    "cost_person_id" TEXT NOT NULL,
    -- The leave year the days came OUT of; they are available in from_year + 1.
    "from_year" INTEGER NOT NULL,
    -- What was actually carried, after the cap or an override.
    "days" DECIMAL(4,1) NOT NULL,
    -- FROZEN AT CARRY TIME. source_balance and cap_applied are the evidence — what they had unused
    -- and what the policy allowed that day. expires_on is what the person was TOLD, and an admin
    -- shortening the tenant deadline afterwards must not move it. None is recomputed on read.
    "source_balance" DECIMAL(4,1) NOT NULL,
    "cap_applied" DECIMAL(4,1) NOT NULL,
    "expires_on" DATE NOT NULL,
    -- Set exactly when an admin carried more than the cap. The reason is mandatory and non-blank
    -- for an override: it documents a departure from a stated policy, and may be the only record
    -- of why one person got ten days where policy says five.
    "override_days" DECIMAL(4,1),
    "override_reason" TEXT,
    "created_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    -- The lapse, stamped by the daily sweep. "days" stays beside it, so the employee's history
    -- reads "5 carried, 2 used, 3 lapsed" rather than losing the grant it describes.
    "lapsed_at" TIMESTAMP(3),
    "lapsed_days" DECIMAL(4,1),

    CONSTRAINT "LeaveCarryOver_pkey" PRIMARY KEY ("id"),
    -- THE IDEMPOTENCY GUARANTEE, as a constraint rather than a code path: running a carry-over
    -- twice for the same person and year cannot double it, whichever writer asks.
    CONSTRAINT "LeaveCarryOver_cost_person_id_from_year_key" UNIQUE ("cost_person_id", "from_year"),
    CONSTRAINT "LeaveCarryOver_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "Group"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "LeaveCarryOver_cost_person_id_fkey" FOREIGN KEY ("cost_person_id") REFERENCES "CostPerson"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "LeaveCarryOver_group_id_from_year_idx" ON "LeaveCarryOver"("group_id", "from_year");
-- The lapse sweep's own access path: rows past their deadline that have not been stamped yet.
CREATE INDEX "LeaveCarryOver_expires_on_lapsed_at_idx" ON "LeaveCarryOver"("expires_on", "lapsed_at");
