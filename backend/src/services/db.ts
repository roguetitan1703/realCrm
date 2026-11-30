/**
 * ============================================================================
 * 🗄️ SUPABASE POSTGRESQL CONNECTION & SCHEMA ENGINE
 * ============================================================================
 * Connects directly to Supabase PostgreSQL using lightweight `postgres` engine.
 * Manages schema creation (DDL) and connection pooling.
 * ============================================================================
 */
import fs from 'fs';
import path from 'path';
import postgres from 'postgres';
import { databaseUrl, assertEnvMatchesDatabase, assertRequiredConfig, appEnv } from './env';
import { planPhones } from './phoneRepair';
import { isLocalDatabase, pgOptions } from './pgOptions';
import { ensureDevDataTable } from './devData';

// 1. Zero-dependency .env loader

// DATABASE_URL is required. It must come from the environment (AWS) or a local
// .env — never a hardcoded default. A committed connection string is a leaked
// production credential, so a missing one fails loudly instead of silently
// connecting somewhere it shouldn't.
//
// Resolved through services/env, which is what makes APP_ENV=development select
// the development project — and which refuses to fall back to production when
// that URL is missing. Falling back is the whole thing we are guarding
// against; an unreachable development database is a much better outcome than a
// reachable live one.
assertEnvMatchesDatabase();
assertRequiredConfig();
const dbUrl = databaseUrl();
if (!dbUrl) {
  throw new Error('[DB Engine] DATABASE_URL is not set. Provide it via the environment or a local .env file.');
}

// POOL SIZE IS PER ENVIRONMENT because the two databases are reached
// differently. Production connects direct; development goes through Supabase's
// session-mode pooler, which caps the whole PROJECT at 15 clients — shared with
// every scratch script and every backend still holding sockets a killed process
// has not released yet. Ten here plus one seeder is most of the budget, and the
// symptom is a 500 reading `max clients reached in session mode`, not a
// connection error, so it looks like a bug in the query.
// A Postgres on this machine has no such cap, so it gets production's ten.
const POOL_MAX = appEnv() === 'development' && !isLocalDatabase(dbUrl) ? 4 : 10;

// IDLE SOCKETS STAY OPEN FOR TEN MINUTES, not twenty seconds. The database is
// on Supabase's free plan, where every byte leaving it counts against 5 GB a
// month, and opening a connection is not free: a TLS handshake, a login through
// the pooler and postgres.js reading the type catalogue (~380 rows) every time.
// At 20s every connection closed between the one-minute alert sweeps, so the
// sweep reopened them all day (30 Nov: ~20 new sockets in 10 minutes on a
// quiet evening). Ten minutes outlasts the one- and five-minute sweeps, so the
// sockets they use stay warm; ones opened for a burst still close. Not 0
// (never): this pool shares the session pooler's client cap with the nightly
// backup and with a restarting process's old pool.
export const sql = postgres(dbUrl, pgOptions(dbUrl, {
  max: POOL_MAX,
  idle_timeout: 600,
  connect_timeout: 15,
}));

// Canonical id of the seeded DEMO tenant. Deliberately a neutral firm — not any
// real client's name — so demo/fake data never rides under a real brand. Real
// tenants (incl. actual clients) are created through onboarding. It doubles as
// the slug the frontend sends in X-Tenant-ID, so tenant_id === slug throughout.
export const DEFAULT_TENANT_ID = 'skyline-realty';
export const DEFAULT_TENANT_NAME = 'Skyline Realty';
// Legacy demo-tenant ids to retire (their data is re-homed onto the new tenant).
export const LEGACY_TENANT_IDS = ['bhumi-propcity', 'org_bhumi_109'];

/**
 * Initialize idempotent Supabase PostgreSQL database tables.
 */
/**
 * Run a one-time repair exactly once, ever, per database.
 *
 * The boot chain re-ran every historical migration on every restart. For DDL
 * that is harmless. For a migration that rewrites ROWS BY VALUE it is not: it
 * has no way to tell "this row was never migrated" from "someone deliberately
 * set it to that value afterwards", so it keeps undoing the second one.
 */
export async function runOnce(name: string, fn: () => Promise<void>): Promise<void> {
  const done = await sql`SELECT 1 FROM schema_migrations WHERE name = ${name} LIMIT 1`;
  if (done.length) return;
  await fn();
  await sql`INSERT INTO schema_migrations (name) VALUES (${name}) ON CONFLICT DO NOTHING`;
}

export async function initSchema(): Promise<void> {
  console.log('[Supabase DB] ⚙️ Verifying PostgreSQL schema and DDL tables...');
  try {
    // Which one-time repairs have already run. Without this every historical
    // migration re-ran on every boot, forever — which is fine for a DDL guarded
    // by IF NOT EXISTS and actively destructive for one that rewrites rows by
    // value. See runOnce() and migrateLeadStatuses().
    await sql`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ DEFAULT NOW()
      );
    `;
    await sql`
      CREATE TABLE IF NOT EXISTS tenants (
        id TEXT PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        slug VARCHAR(100) UNIQUE NOT NULL,
        brand_config JSONB DEFAULT '{"primaryColor": "#1E6F52", "surfaceColor": "#F6F5F2", "city": "Pune"}'::jsonb,
        enabled_modules JSONB DEFAULT '["leads", "properties", "team", "dialer", "import", "whatsapp"]'::jsonb,
        subscription_plan VARCHAR(50) DEFAULT 'PRO',
        subscription_status VARCHAR(50) DEFAULT 'ACTIVE',
        usage_limits JSONB DEFAULT '{"max_agents": 25, "whatsapp_credits_limit": 10000, "whatsapp_credits_used": 0, "call_minutes_limit": 5000, "call_minutes_used": 0}'::jsonb,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `;

    await sql`
      CREATE TABLE IF NOT EXISTS crm_agents (
        id TEXT PRIMARY KEY,
        name TEXT,
        first TEXT,
        initials TEXT,
        avatar TEXT,
        role TEXT DEFAULT 'agent',
        duty_status TEXT DEFAULT 'ACTIVE',
        metadata JSONB DEFAULT '{}'::jsonb
      );
    `;

    await sql`
      CREATE TABLE IF NOT EXISTS crm_properties (
        id TEXT PRIMARY KEY,
        title TEXT,
        status TEXT DEFAULT 'Available',
        type TEXT,
        locality TEXT,
        price TEXT,
        tower TEXT,
        unit TEXT,
        config JSONB DEFAULT '{}'::jsonb,
        tenancy JSONB,
        timeline JSONB DEFAULT '[]'::jsonb,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `;

    await sql`
      CREATE TABLE IF NOT EXISTS crm_units (
        id TEXT PRIMARY KEY,
        property_id TEXT NOT NULL,
        title TEXT,
        data JSONB DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `;

    await sql`
      CREATE TABLE IF NOT EXISTS crm_leads (
        id TEXT PRIMARY KEY,
        name TEXT,
        phone TEXT,
        email TEXT,
        stage TEXT DEFAULT 'New',
        source TEXT,
        agent_id TEXT,
        req JSONB DEFAULT '{}'::jsonb,
        notes JSONB DEFAULT '[]'::jsonb,
        shortlist JSONB DEFAULT '[]'::jsonb,
        feedback JSONB DEFAULT '{}'::jsonb,
        duplicate_of TEXT,
        follow_up JSONB,
        overdue BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `;

    // Idempotent upgrade for databases created before follow_up/overdue existed.
    // Without these, every lead silently loses its follow-up and nothing is ever
    // overdue — which empties the agent's Today screen and the Overdue KPI.
    await sql`ALTER TABLE crm_leads ADD COLUMN IF NOT EXISTS follow_up JSONB;`;
    // No source is not "Website" (CLAUDE.md §3.1): a row written without one
    // stays empty and reads "Not stated". Rows already stored as Website stay
    // (PARKED.md: they cannot be told from real ones). Idempotent.
    await sql`ALTER TABLE crm_leads ALTER COLUMN source DROP DEFAULT;`;
    await sql`ALTER TABLE crm_leads ADD COLUMN IF NOT EXISTS overdue BOOLEAN DEFAULT FALSE;`;
    await sql`ALTER TABLE crm_leads ADD COLUMN IF NOT EXISTS import_batch_id TEXT;`;
    // A CHANGE STAMP THE DESK CAN POLL. It existed only in migrations/010, a
    // .sql file nothing runs — so production had it (applied by hand) and every
    // fresh database did not. Found by standing a second environment up and
    // diffing the two: the idle sweep, the retry sweep and the "going cold"
    // segments all read this column, so a new deployment would have had three
    // silently broken features. Backfilled to created_at rather than NOW(), or
    // every existing row reads as "just changed" the moment this lands.
    await sql`ALTER TABLE crm_leads ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;`;
    await sql`UPDATE crm_leads SET updated_at = created_at WHERE updated_at IS NULL;`;

    // WHO CREATED THIS LEAD. A sales executive may fully edit a lead they
    // created and only the status/remarks on one merely assigned to them, so
    // ownership and assignment are two different questions and need two columns.
    //
    // Deliberately NOT backfilled from agent_id. Existing rows were created by
    // the desk, by an import or by an inbound webhook — nobody knows by whom, and
    // NULL says exactly that. Copying agent_id in would silently hand every agent
    // full edit rights over every lead currently on their plate, which is the
    // opposite of what this column is for. NULL grants nothing.
    await sql`ALTER TABLE crm_leads ADD COLUMN IF NOT EXISTS created_by TEXT;`;

    // The rejection reason, as a column rather than only as prose in a remark —
    // "why do we lose deals" is a question the firm asks of the whole table.
    await sql`ALTER TABLE crm_leads ADD COLUMN IF NOT EXISTS rejection_reason TEXT;`;

    await sql`
      CREATE TABLE IF NOT EXISTS crm_settings (
        key TEXT PRIMARY KEY,
        value JSONB NOT NULL
      );
    `;

    // crm_integrations (a tenant-scoped KV of provider credentials) is gone.
    // `integrations` below is the real one: a row per connection, its own key.
    
    await sql`
      CREATE TABLE IF NOT EXISTS crm_routing_rules (
        id INT PRIMARY KEY DEFAULT 1,
        strategy TEXT DEFAULT 'round_robin',
        active_agent_ids JSONB DEFAULT '[]'::jsonb,
        last_assigned_index INT DEFAULT -1
      );
    `;
    // Two sweeps, off by default, distinct from arrival-time routing above:
    // B — pick up a lead nobody owns (never assigned, or its owner left);
    // C — take a lead back from an assignee who has gone quiet on it.
    await sql`ALTER TABLE crm_routing_rules ADD COLUMN IF NOT EXISTS sweep_unassigned_enabled BOOLEAN DEFAULT false;`;
    await sql`ALTER TABLE crm_routing_rules ADD COLUMN IF NOT EXISTS sweep_unassigned_hours INT DEFAULT 4;`;
    await sql`ALTER TABLE crm_routing_rules ADD COLUMN IF NOT EXISTS reassign_idle_enabled BOOLEAN DEFAULT false;`;
    await sql`ALTER TABLE crm_routing_rules ADD COLUMN IF NOT EXISTS reassign_idle_hours INT DEFAULT 2;`;
    // Same shape again, for the owner cold-calling list (crm_owners further
    // below) — its own rotation pool and its own pair of sweeps, entirely
    // separate from lead routing above: a firm may want every agent calling
    // leads but only two people cold-calling owners, or the reverse.
    await sql`ALTER TABLE crm_routing_rules ADD COLUMN IF NOT EXISTS owner_strategy TEXT DEFAULT 'manual';`;
    await sql`ALTER TABLE crm_routing_rules ADD COLUMN IF NOT EXISTS owner_active_agent_ids JSONB DEFAULT '[]'::jsonb;`;
    await sql`ALTER TABLE crm_routing_rules ADD COLUMN IF NOT EXISTS owner_last_assigned_index INT DEFAULT -1;`;
    await sql`ALTER TABLE crm_routing_rules ADD COLUMN IF NOT EXISTS owner_sweep_unassigned_enabled BOOLEAN DEFAULT false;`;
    await sql`ALTER TABLE crm_routing_rules ADD COLUMN IF NOT EXISTS owner_sweep_unassigned_hours INT DEFAULT 4;`;
    await sql`ALTER TABLE crm_routing_rules ADD COLUMN IF NOT EXISTS owner_reassign_idle_enabled BOOLEAN DEFAULT false;`;
    await sql`ALTER TABLE crm_routing_rules ADD COLUMN IF NOT EXISTS owner_reassign_idle_hours INT DEFAULT 2;`;
    // The idle rule is measured in DAYS, and against the same predicate the
    // desk's Going-cold pile uses (services/leadSegments.ts) — not against
    // `updated_at`, which a portal push or a background stamp moves without
    // anybody having touched the lead. Hours were the wrong unit for the
    // question: a desk that reassigns after two hours of quiet is reassigning
    // over lunch. Both `*_idle_hours` columns above are dead — no code reads
    // them and no screen writes them — kept only so a rollback to the previous
    // backend finds its columns.
    await sql`ALTER TABLE crm_routing_rules ADD COLUMN IF NOT EXISTS reassign_idle_days INT DEFAULT 3;`;
    await sql`ALTER TABLE crm_routing_rules ADD COLUMN IF NOT EXISTS owner_reassign_idle_days INT DEFAULT 3;`;
    // How many times a lead may be handed on before a manager is told. It keeps
    // being reassigned; somebody senior should know rather than watching it
    // circle the desk. Counted from the record's own assignment history, so a
    // manual hand-off counts the same as a sweep's.
    await sql`ALTER TABLE crm_routing_rules ADD COLUMN IF NOT EXISTS reassign_alert_count INT DEFAULT 3;`;
    await sql`ALTER TABLE crm_routing_rules ADD COLUMN IF NOT EXISTS owner_reassign_alert_count INT DEFAULT 3;`;
    // The unowned sweeps no longer take an hours field. Nothing ever sets
    // agent_id back to NULL, so a record is unowned only at arrival, and a
    // four-hour wait on a live enquiry was four hours of nobody owning it.
    // `*_sweep_unassigned_hours` are dead for the same reason as above.

    // Owner cold-calling list — property owners a firm calls to ask if they
    // want to sell/rent, deliberately NOT linked to a crm_properties row (the
    // desk doesn't necessarily list what they own) and NOT a crm_leads row
    // (a lead is buyer/tenant demand; this is supply-side outreach with its
    // own small status set). `project` is a free-text grouping key, same
    // spirit as crm_properties.project — a lens, not a foreign key.
    await sql`
      CREATE TABLE IF NOT EXISTS crm_owners (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        name TEXT,
        phone TEXT,
        email TEXT,
        project TEXT,
        unit_ref TEXT,
        locality TEXT,
        stage TEXT DEFAULT 'New',
        source TEXT DEFAULT 'Import',
        agent_id TEXT,
        created_by TEXT,
        import_batch_id TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `;
    // The SLA scanner in services/notifications.ts reads and writes
    // crm_leads.metadata, which was never in this schema — so it threw on every
    // iteration, once per /pulse from every open tab, and had never run once.
    // Adding the column stops the exception; it does not switch the feature on
    // (see processScheduledNotifications for why it still matches nothing).
    await sql`ALTER TABLE crm_leads ADD COLUMN IF NOT EXISTS metadata JSONB DEFAULT '{}'::jsonb;`;
    await sql`CREATE INDEX IF NOT EXISTS idx_crm_owners_tenant ON crm_owners (tenant_id);`;
    // A cold-calling list without a callback time is a list that gets called
    // once. `Callback` was already one of the six statuses with nowhere to
    // record WHEN — so the status meant "someone said call me back" and then
    // nothing surfaced it again. A real timestamp, not the lead's
    // {date,time,action} JSONB: a callback is one moment, it sorts, and
    // "overdue" is `callback_at < now()` rather than a parsed display string.
    await sql`ALTER TABLE crm_owners ADD COLUMN IF NOT EXISTS callback_at TIMESTAMPTZ;`;
    await sql`ALTER TABLE crm_owners ADD COLUMN IF NOT EXISTS callback_note TEXT;`;
    // Last outbound attempt, so "never called" is answerable without walking
    // the timeline for every row on a 700-row queue.
    await sql`ALTER TABLE crm_owners ADD COLUMN IF NOT EXISTS last_call_at TIMESTAMPTZ;`;
    await sql`CREATE INDEX IF NOT EXISTS idx_crm_owners_callback ON crm_owners (tenant_id, callback_at) WHERE callback_at IS NOT NULL;`;
    // WHERE THE UNIT IS, AS COLUMNS. `unit_ref` is one free-text line, and the
    // import composed it out of whatever it could find — tower, configuration,
    // both areas and the unit number glued together, from columns the person
    // had never mapped. A 4,108-row list came back reading
    // "VTP LEONARA - BUILDING B · 2 BHK Apartment · 1603 · 658.54/1087.97 sqft"
    // in the unit field. It is also why a tower filter could not exist and why
    // Contacts cannot show a flat number at a glance: nothing knew which part
    // of that sentence was the flat.
    //
    // THE UNIT IS THE IDENTITY of a calling row: one owner with three flats is
    // three rows, keyed tower + unit inside a project. unit_ref stays for the
    // rows written before this and for anything a sheet cannot break apart.
    await sql`ALTER TABLE crm_owners ADD COLUMN IF NOT EXISTS tower TEXT;`;
    await sql`ALTER TABLE crm_owners ADD COLUMN IF NOT EXISTS unit_no TEXT;`;
    await sql`ALTER TABLE crm_owners ADD COLUMN IF NOT EXISTS config TEXT;`;
    await sql`ALTER TABLE crm_owners ADD COLUMN IF NOT EXISTS carpet_area NUMERIC;`;
    // WHY THE CALLING STOPPED. A lead has carried this since B2; an owner had
    // no way to be closed at all, so "not selling" lived in a remark if anyone
    // wrote one, and the record stayed in the queue to be rung again.
    await sql`ALTER TABLE crm_owners ADD COLUMN IF NOT EXISTS rejection_reason TEXT;`;
    await sql`ALTER TABLE crm_owners ADD COLUMN IF NOT EXISTS saleable_area NUMERIC;`;
    // Not a UNIQUE constraint: the rows that exist predate these columns and
    // carry nothing to be unique on, and a firm may legitimately hold two rows
    // for one flat from two lists. Identity is enforced where it belongs — the
    // import, which reports a repeat rather than silently overwriting one.
    await sql`CREATE INDEX IF NOT EXISTS idx_crm_owners_unit ON crm_owners (tenant_id, lower(project), lower(tower), lower(unit_no));`;

    // ── Spreadsheet imports, as a job the server owns ───────────────────────
    // WHY THIS EXISTS: the import used to run entirely in the browser — one
    // HTTP request per row, all fired at once. A 4,108-row owner list for a
    // paying client put 1,380 rows in the database and lost the rest, and the
    // only trace was a number in a toast: no list of what failed, nothing to
    // retry, and nothing to read afterwards. The undo lived in that tab's
    // memory, so a reload took it away too.
    //
    // The file is uploaded once and parsed here. Every row is stored before
    // anything is written, then worked in batches, and each row ends with an
    // outcome and a reason. That is what makes the run reportable ("these 47
    // rows had no phone"), resumable after a closed laptop, and reversible from
    // any device.
    await sql`
      CREATE TABLE IF NOT EXISTS crm_import_jobs (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        file_name TEXT,
        sheet_name TEXT,
        sheet_names JSONB DEFAULT '[]'::jsonb,
        headers JSONB DEFAULT '[]'::jsonb,
        mapping JSONB DEFAULT '{}'::jsonb,
        options JSONB DEFAULT '{}'::jsonb,
        status TEXT NOT NULL DEFAULT 'uploaded',
        total INT DEFAULT 0,
        added INT DEFAULT 0,
        skipped INT DEFAULT 0,
        failed INT DEFAULT 0,
        error TEXT,
        created_by TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        started_at TIMESTAMPTZ,
        finished_at TIMESTAMPTZ,
        reverted_at TIMESTAMPTZ,
        reverted_by TEXT
      );
    `;
    await sql`CREATE INDEX IF NOT EXISTS idx_import_jobs_tenant ON crm_import_jobs (tenant_id, created_at DESC);`;
    // What an undo left because it had been used since (imports.ts revertImport):
    // History says "Undone · 2 kept", not that everything went.
    await sql`ALTER TABLE crm_import_jobs ADD COLUMN IF NOT EXISTS reverted_kept INT;`;
    // The file itself, row by row, exactly as it was read. Kept so a run can be
    // re-checked, resumed or explained without asking for the file again.
    await sql`
      CREATE TABLE IF NOT EXISTS crm_import_rows (
        job_id TEXT NOT NULL,
        row_no INT NOT NULL,
        raw JSONB NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        reason TEXT,
        record_id TEXT,
        PRIMARY KEY (job_id, row_no)
      );
    `;
    await sql`CREATE INDEX IF NOT EXISTS idx_import_rows_status ON crm_import_rows (job_id, status);`;

    // AGREEMENTS — what a pipeline ends in. A lead closed on a rent is a
    // tenancy; closed on a sale, a purchase. One record, two kinds: renewal and
    // the end-date reminder belong to rent only. It replaces the `tenancy` blob
    // on a property, which held no rent, no document, one tenancy per flat
    // overwritten at renewal, and a tenant who was a string rather than the
    // lead who rented. `property_label` is a flat outside our inventory;
    // `party_name` / `party_phone` a tenant who never was a lead (a tenancy
    // from before the CRM, or the old blob moved across).
    // `renews_id` chains a renewal to the agreement it replaced, which is kept.
    await sql`
      CREATE TABLE IF NOT EXISTS crm_agreements (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        property_id TEXT,
        property_label TEXT,
        owner_id TEXT,
        lead_id TEXT,
        party_name TEXT,
        party_phone TEXT,
        agent_id TEXT,
        amount NUMERIC,
        deposit NUMERIC,
        start_date DATE,
        end_date DATE,
        file_key TEXT,
        file_name TEXT,
        renews_id TEXT,
        notes TEXT,
        created_by TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `;
    // Added after the table first existed on the development database; a
    // CREATE ... IF NOT EXISTS never adds a column to a table that is there.
    await sql`ALTER TABLE crm_agreements ADD COLUMN IF NOT EXISTS party_name TEXT;`;
    await sql`ALTER TABLE crm_agreements ADD COLUMN IF NOT EXISTS party_phone TEXT;`;
    await sql`CREATE INDEX IF NOT EXISTS idx_agreements_tenant ON crm_agreements (tenant_id, kind, status);`;
    await sql`CREATE INDEX IF NOT EXISTS idx_agreements_end ON crm_agreements (tenant_id, end_date) WHERE kind = 'rent' AND status = 'active';`;
    await sql`CREATE INDEX IF NOT EXISTS idx_agreements_lead ON crm_agreements (tenant_id, lead_id);`;
    await sql`CREATE INDEX IF NOT EXISTS idx_agreements_property ON crm_agreements (tenant_id, property_id);`;
    // What a calling row became when it was converted — the flat we now manage.
    await sql`ALTER TABLE crm_owners ADD COLUMN IF NOT EXISTS converted_property_id TEXT;`;
    // Once per agreement: the 30-day reminder (notifications.ts) stamps this.
    await sql`ALTER TABLE crm_agreements ADD COLUMN IF NOT EXISTS ending_notified_at TIMESTAMPTZ;`;
    await sql`CREATE INDEX IF NOT EXISTS idx_crm_owners_agent ON crm_owners (tenant_id, agent_id);`;

    await sql`
      CREATE TABLE IF NOT EXISTS crm_timeline_events (
        id TEXT PRIMARY KEY,
        record_id TEXT NOT NULL,
        type TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        author TEXT,
        timestamp TIMESTAMPTZ DEFAULT NOW(),
        metadata JSONB DEFAULT '{}'::jsonb
      );
    `;
    // WHOSE NAME WAS ON IT AT THE TIME.
    //
    // An event stores WHO as a user id, and the screen resolves that against
    // today's roster. Right until a seat changes hands: the row stays, the
    // person on it changes, and every call the previous holder logged starts
    // reading as the new person's work. Stamped at hand-over for the leaver's
    // own events (see /users/:id/reassign-seat), so their history keeps their
    // name while the seat carries on. Null everywhere else, which means "ask
    // the roster" — the normal case.
    await sql`ALTER TABLE crm_timeline_events ADD COLUMN IF NOT EXISTS author_name TEXT;`;

    // ------------------------------------------------------------------------
    // Phase 0 — real auth + tenant identity (foundation for true multi-tenancy)
    // ------------------------------------------------------------------------

    // Platform operators (Delpat staff). NO tenant_id — they sit above tenants.
    // Email + password, distinct from the tenant phone-OTP flow.
    await sql`
      CREATE TABLE IF NOT EXISTS superadmins (
        id TEXT PRIMARY KEY,
        email TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        name TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `;

    // Tenant users (owner / manager / agent). Supersedes crm_agents as the
    // identity table; agents become users with role 'agent'. Login is by phone.
    await sql`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        name TEXT,
        phone TEXT,
        email TEXT,
        role TEXT NOT NULL DEFAULT 'agent',
        status TEXT NOT NULL DEFAULT 'ACTIVE',
        metadata JSONB DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `;
    await sql`CREATE INDEX IF NOT EXISTS idx_users_tenant ON users (tenant_id);`;
    await sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_tenant_phone ON users (tenant_id, phone);`;

    // Short-lived OTP challenges for phone login.
    await sql`
      CREATE TABLE IF NOT EXISTS auth_otp (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        phone TEXT NOT NULL,
        code TEXT NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        consumed BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `;

    // Tag every tenant-owned table with tenant_id. Additive and idempotent:
    // existing single-workspace rows are backfilled to the Bhumi tenant below,
    // so nothing breaks while Phase 1 threads the filter through the queries.
    const TENANT_TABLES = [
      'crm_agents', 'crm_properties', 'crm_units', 'crm_leads',
      'crm_settings', 'crm_routing_rules', 'crm_timeline_events',
    ];
    for (const t of TENANT_TABLES) {
      await sql`ALTER TABLE ${sql(t)} ADD COLUMN IF NOT EXISTS tenant_id TEXT;`;
      await sql`UPDATE ${sql(t)} SET tenant_id = ${DEFAULT_TENANT_ID} WHERE tenant_id IS NULL;`;
      await sql`CREATE INDEX IF NOT EXISTS ${sql('idx_' + t + '_tenant')} ON ${sql(t)} (tenant_id);`;
    }

    // THE RECORD'S OWN EVENTS, reachable without reading the tenant's.
    //
    // lastPersonActivity() is a correlated subquery — "when did a person last
    // touch this lead" — and it is everywhere: the going-cold pile, the desk
    // summary's four cold counts, the leads list's default sort, Today's quiet
    // group, both idle sweeps. With only a tenant_id index, `record_id` fell
    // into the FILTER, so each lead scanned that tenant's WHOLE timeline:
    // measured on the dev copy at 359 loops, 2,066 rows discarded per loop,
    // 24,053 buffer hits and 166ms for ONE count, on a table of 2,621 rows.
    // It grows with the square of a desk's history, and bhumi's is far larger.
    //
    // timestamp in the index makes the max() an index-only scan rather than a
    // heap lookup per match.
    await sql`CREATE INDEX IF NOT EXISTS idx_crm_timeline_record
              ON crm_timeline_events (tenant_id, record_id, timestamp DESC);`;
    // A firm's events for one day: the activity report (services/
    // activityReport.ts) on the dashboard. The index above is by record, so a
    // day's events meant reading the firm's whole history.
    await sql`CREATE INDEX IF NOT EXISTS idx_crm_timeline_day
              ON crm_timeline_events (tenant_id, timestamp);`;

    // Widen the singleton config tables (settings / integrations / routing) from
    // ONE global row to one row PER TENANT. They were built single-workspace with
    // a scalar primary key (key, or id=1) that physically allowed only one row —
    // so two tenants couldn't each own their settings/routing. Drop that PK and
    // key on tenant_id instead. Idempotent: DROP CONSTRAINT IF EXISTS + CREATE
    // UNIQUE INDEX IF NOT EXISTS.
    await sql`ALTER TABLE crm_settings DROP CONSTRAINT IF EXISTS crm_settings_pkey;`;
    await sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_crm_settings_tenant_key ON crm_settings (tenant_id, key);`;
    await sql`ALTER TABLE crm_routing_rules DROP CONSTRAINT IF EXISTS crm_routing_rules_pkey;`;
    await sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_crm_routing_tenant ON crm_routing_rules (tenant_id);`;

    // Per-tenant PWA identity (installable app manifest + home-screen icons),
    // generated once at onboarding and stored here (icons as base64 PNG).
    await sql`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS pwa_config JSONB DEFAULT '{}'::jsonb;`;
    // Per-tenant lead-ingest key. Portals (99acres/MagicBricks/website) POST to
    // /api/v1/ingest/<slug>/<source>?key=<this>, so it's the shared secret we
    // hand the client to paste into their portal push-URL config.

    // Push subscriptions — one row per device a user has opted into push on.
    await sql`
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        endpoint TEXT NOT NULL UNIQUE,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `;
    await sql`CREATE INDEX IF NOT EXISTS idx_push_subs_user ON push_subscriptions (tenant_id, user_id);`;
    // WHICH DEVICE. Every endpoint on a live desk looked the same in the table
    // — `fcm.googleapis.com` is Chrome on a phone AND Chrome on a desktop — so
    // "the alert did not reach my laptop" was not a question the data could
    // answer. Recorded at subscribe time from the request's User-Agent.
    await sql`ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS user_agent TEXT;`;
    await sql`ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS last_success_at TIMESTAMPTZ;`;
    // WHICH SIGN-IN. A subscription outlived the session that made it, and the
    // send asked only "is this person signed in ANYWHERE" -- so an iPhone nobody
    // was signed in to went on showing lead names because its owner was signed
    // in on a laptop (Siddhi: 20 sent, 0 shown, no iPhone session; prod 12 Oct).
    // Bound on every signed-in app open (autoEnablePush re-uploads). Rows from
    // before this column are NULL -- which session made them was never recorded
    // -- and get a grace week from the marker below to be re-bound by use.
    await sql`ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS session_id TEXT;`;
    await sql`INSERT INTO schema_migrations (name) VALUES ('push_subscription_session') ON CONFLICT DO NOTHING`;
    // ENDPOINTS A PUSH SERVICE HAS SAID ARE GONE (404/410). The row was deleted
    // on the 410 and the app re-uploaded the same endpoint on its next open, so
    // a dead device came back every day: one VivoBrowser endpoint took 38 410s
    // from 23 Sep and was re-created again on 12 Oct (prod). Remembered here so
    // /subscribe can refuse it and the browser is told to subscribe afresh.
    await sql`
      CREATE TABLE IF NOT EXISTS push_gone_endpoints (
        endpoint TEXT PRIMARY KEY,
        gone_at TIMESTAMPTZ DEFAULT NOW()
      );
    `;

    // ── Push delivery log ────────────────────────────────────────────────────
    // WHY THIS EXISTS: for months the only evidence a push had been sent was
    // that a row existed in `notifications`, which records the FEED entry and
    // says nothing about the device. A desk asking "did my agents get told?"
    // could be answered with "an alert was filed", never with "it reached four
    // phones and two were dead" — and the silent cases (the user has no
    // subscription at all; the user is signed out everywhere; push is off
    // server-side) left no trace whatsoever, which is precisely how six of one
    // day's fifteen alerts went nowhere without anyone noticing.
    //
    // One row per (notification, outcome). `status` covers the whole space:
    //   sent            the push service accepted it (2xx)
    //   expired         410/404 — the endpoint is dead and has been pruned
    //   failed          any other error from the push service
    //   no_subscription the recipient has no device opted in
    //   not_signed_in   no live session, so we deliberately withhold
    //   not_a_member    the person is suspended or removed from the firm
    //   push_disabled   no VAPID keys configured on this server
    await sql`
      CREATE TABLE IF NOT EXISTS push_deliveries (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        notification_id TEXT,
        type TEXT,
        endpoint TEXT,
        status TEXT NOT NULL,
        status_code INT,
        error TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `;
    // The receipt half. `sent` means a push service took the message; only the
    // service worker can say a screen showed it, and it says so by returning
    // this token — which travels inside the encrypted payload, so holding it is
    // proof of being the device.
    await sql`ALTER TABLE push_deliveries ADD COLUMN IF NOT EXISTS ack_token TEXT;`;
    await sql`ALTER TABLE push_deliveries ADD COLUMN IF NOT EXISTS displayed_at TIMESTAMPTZ;`;
    await sql`ALTER TABLE push_deliveries ADD COLUMN IF NOT EXISTS clicked_at TIMESTAMPTZ;`;
    await sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_push_deliv_ack ON push_deliveries (ack_token) WHERE ack_token IS NOT NULL;`;
    await sql`CREATE INDEX IF NOT EXISTS idx_push_deliv_tenant ON push_deliveries (tenant_id, created_at DESC);`;
    await sql`CREATE INDEX IF NOT EXISTS idx_push_deliv_user ON push_deliveries (tenant_id, user_id, created_at DESC);`;
    // A summary push covers several alerts; a failure below HTTP keeps what it
    // sent so the retry can send it again (push.ts retryFailedPushes).
    await sql`ALTER TABLE push_deliveries ADD COLUMN IF NOT EXISTS notification_ids TEXT[];`;
    await sql`ALTER TABLE push_deliveries ADD COLUMN IF NOT EXISTS payload JSONB;`;
    await sql`ALTER TABLE push_deliveries ADD COLUMN IF NOT EXISTS attempt INT DEFAULT 1;`;
    await sql`ALTER TABLE push_deliveries ADD COLUMN IF NOT EXISTS retried_at TIMESTAMPTZ;`;

    await migrateProperColumns();
    await createLedgerTables();
    await migrateAuthV2();
    await migrateIngestionD1();
    await migrateSharing();
    await migratePhones();
    await createBillingTables();
    await createProjectRenameTable();
    // Which firms are synthetic, and the day their data is anchored to
    // (services/devData.ts). A development database only: production has no
    // synthetic firm to move.
    if (appEnv() === 'development') await ensureDevDataTable(sql);

    console.log('[Supabase DB] ✅ PostgreSQL schema initialization completed successfully.');
  } catch (err: any) {
    console.error('[Supabase DB Error] Failed to initialize database schema:', err.message || err);
    throw err;
  }
}

/**
 * Auth v2 (spec: docs/specs/auth.md) — password login, sessions, resets.
 * Moves tenant users off OTP onto ID/email + password. Additive & idempotent, so
 * safe on every boot; the OTP path stays dormant until fully retired.
 */
export async function migrateAuthV2(): Promise<void> {
  // Seat/credential columns on the existing users table.
  const userCols: [string, string][] = [
    ['login_id', 'TEXT'],              // agent handle (email-login users leave null)
    ['password_hash', 'TEXT'],
    ['must_change_password', 'BOOLEAN DEFAULT FALSE'],
    ['email_verified', 'BOOLEAN DEFAULT FALSE'],
    ['deleted_at', 'TIMESTAMPTZ'],     // soft delete — row kept for attribution
    ['failed_logins', 'INT DEFAULT 0'],
    ['locked_until', 'TIMESTAMPTZ'],
  ];
  for (const [c, t] of userCols) {
    await sql.unsafe(`ALTER TABLE users ADD COLUMN IF NOT EXISTS ${c} ${t}`);
  }
  // login_id unique per tenant (only where present — email-login users are null).
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_tenant_loginid ON users (tenant_id, login_id) WHERE login_id IS NOT NULL;`;
  await sql`CREATE INDEX IF NOT EXISTS idx_users_tenant_email ON users (tenant_id, lower(email));`;

  // Server-tracked sessions — the source of truth for validity/expiry, so a
  // session can be listed (active-sessions view) and revoked (force-logout). The
  // JWT carries this row's id as its `jti`.
  await sql`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      tenant_id TEXT,
      user_id TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      last_seen_at TIMESTAMPTZ DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL,
      ip TEXT,
      user_agent TEXT,
      revoked BOOLEAN DEFAULT FALSE
    );
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions (tenant_id, user_id);`;
  // WHAT THIS SIGN-IN'S BROWSER SAYS ABOUT ALERTS: on, off, default (not yet
  // asked), denied, unsupported. A refusal left no trace on the server, so a
  // desk could not tell "blocked them" from "browser cannot" from "never asked"
  // (bhumi: two agents, 0 of 73 alerts shown, no answer which). Reported by the
  // app on every signed-in open; NULL until it has.
  await sql`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS push_state TEXT;`;
  await sql`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS push_state_at TIMESTAMPTZ;`;
  // A SUPPORT SESSION: Delpat looking at a firm's desk, read only, as its
  // owner. Who opened it; never slides (auth.ts touchSession).
  await sql.unsafe(`ALTER TABLE sessions ADD COLUMN IF NOT EXISTS support_by TEXT`);
  // The superadmin locks out like everybody else.
  await sql.unsafe(`ALTER TABLE superadmins ADD COLUMN IF NOT EXISTS failed_logins INT DEFAULT 0`);
  await sql.unsafe(`ALTER TABLE superadmins ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ`);

  // Password-reset tokens (owner/manager self-serve). Token emailed as a link;
  // only its hash is stored; single-use; short TTL.
  await sql`
    CREATE TABLE IF NOT EXISTS password_resets (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      token_hash TEXT NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      consumed BOOLEAN DEFAULT FALSE,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_pwreset_token ON password_resets (token_hash);`;

  // Unknown-key ingest attempts — minimal, short-lived abuse log (block D uses it
  // too). Bodies are never stored here.
  await sql`
    CREATE TABLE IF NOT EXISTS ingest_rejects (
      id TEXT PRIMARY KEY,
      received_at TIMESTAMPTZ DEFAULT NOW(),
      ip TEXT,
      key_prefix TEXT,
      note TEXT
    );
  `;
}

/**
 * One designed migration (not a per-stage patch): give crm_properties and
 * crm_leads real, indexable columns for the signals we query, and flatten the
 * existing config/req JSONB blobs into them. Idempotent — flatten only fills
 * columns that are still NULL, so it's safe on every boot. The JSONB stays as
 * overflow until the persistence layer reads columns first (next slice).
 */
export async function migrateProperColumns(): Promise<void> {
  const propCols: [string, string][] = [
    ['project', 'TEXT'], ['wing', 'TEXT'], ['unit_no', 'TEXT'], ['deal', 'TEXT'],
    ['facing', 'TEXT'], ['furnishing', 'TEXT'], ['parking', 'TEXT'], ['possession', 'TEXT'],
    ['builder', 'TEXT'], ['rera_no', 'TEXT'], ['owner_name', 'TEXT'],
    ['owner_phone', 'TEXT'], ['owner_email', 'TEXT'], ['floor', 'TEXT'],
    ['carpet_sqft', 'INT'], ['total_floors', 'INT'], ['age_years', 'INT'],
    ['price_amount', 'BIGINT'], ['extra', "JSONB DEFAULT '{}'::jsonb"], ['updated_at', 'TIMESTAMPTZ DEFAULT NOW()'],
    // WHO PUT THIS LISTING ON THE BOOK. Deliberately NOT backfilled: every row
    // that exists today arrived before anyone was recording it, and most of
    // them arrived by import, so the only name available would be whoever ran
    // the import rather than whoever sourced the flat. leadScope() already
    // carries the scar from doing exactly that -- the manager who ran a 732-row
    // import became `created_by` on all of them. NULL means nobody knows, which
    // is the truth, and the screen says so rather than naming someone.
    ['created_by', 'TEXT'],
  ];
  for (const [c, t] of propCols) {
    await sql.unsafe(`ALTER TABLE crm_properties ADD COLUMN IF NOT EXISTS ${c} ${t}`);
  }
  // digits(x): strip everything but digits so casts never blow up on "1,450 sqft".
  await sql.unsafe(`
    UPDATE crm_properties SET
      project      = COALESCE(project, NULLIF(config->>'project',''), NULLIF(config->>'society','')),
      wing         = COALESCE(wing, NULLIF(config->>'wing',''), tower),
      unit_no      = COALESCE(unit_no, NULLIF(config->>'flat',''), unit),
      -- Same fabrication, same every-boot re-run. A listing usually IS for
      -- sale or for rent, but "usually" is not a reason to write it down as
      -- fact on a row that does not say so.
      deal         = COALESCE(deal, NULLIF(config->>'deal','')),
      facing       = COALESCE(facing, NULLIF(config->>'facing','')),
      furnishing   = COALESCE(furnishing, NULLIF(config->>'furnishing','')),
      parking      = COALESCE(parking, NULLIF(config->>'parking','')),
      possession   = COALESCE(possession, NULLIF(config->>'possession','')),
      builder      = COALESCE(builder, NULLIF(config->>'builder','')),
      rera_no      = COALESCE(rera_no, NULLIF(config->>'rera','')),
      owner_name   = COALESCE(owner_name, NULLIF(config->>'owner','')),
      owner_phone  = COALESCE(owner_phone, NULLIF(config->>'ownerPhone','')),
      owner_email  = COALESCE(owner_email, NULLIF(config->>'ownerEmail','')),
      floor        = COALESCE(floor, NULLIF(config->>'floor','')),
      carpet_sqft  = COALESCE(carpet_sqft, NULLIF(regexp_replace(COALESCE(config->>'carpet', config->>'area', ''), '\\D', '', 'g'), '')::INT),
      total_floors = COALESCE(total_floors, NULLIF(regexp_replace(COALESCE(config->>'totalFloors', ''), '\\D', '', 'g'), '')::INT),
      age_years    = COALESCE(age_years, NULLIF(regexp_replace(COALESCE(config->>'age', ''), '\\D', '', 'g'), '')::INT),
      price_amount = COALESCE(price_amount, NULLIF(regexp_replace(COALESCE(price, ''), '\\D', '', 'g'), '')::BIGINT)
  `);
  await sql.unsafe(`CREATE INDEX IF NOT EXISTS idx_crm_properties_project ON crm_properties (tenant_id, project)`);
  await sql.unsafe(`CREATE INDEX IF NOT EXISTS idx_crm_properties_status ON crm_properties (tenant_id, status)`);

  // Optional coordinates. Nothing populates these yet, and nothing requires
  // them: the B4 distance-to-property readout is explicitly conditional on a
  // property having coords, so a listing without them simply shows no distance.
  await sql.unsafe(`ALTER TABLE crm_properties ADD COLUMN IF NOT EXISTS geo_lat DOUBLE PRECISION`);
  await sql.unsafe(`ALTER TABLE crm_properties ADD COLUMN IF NOT EXISTS geo_lng DOUBLE PRECISION`);

  // 7.1 A VISIT TO CONFIRM THE LISTING, separate from its status: who went and
  // when. Empty means nobody has been, not "not needed".
  await sql.unsafe(`ALTER TABLE crm_properties ADD COLUMN IF NOT EXISTS verified_at TIMESTAMPTZ`);
  await sql.unsafe(`ALTER TABLE crm_properties ADD COLUMN IF NOT EXISTS verified_by TEXT`);
  // 7.5 THE PHOTO LINK. The link is a signature over the listing (services/
  // gallery.ts), so there is no token to store; these two only turn it off or
  // replace it, which is how an old link stops working.
  await sql.unsafe(`ALTER TABLE crm_properties ADD COLUMN IF NOT EXISTS gallery_off BOOLEAN DEFAULT FALSE`);
  await sql.unsafe(`ALTER TABLE crm_properties ADD COLUMN IF NOT EXISTS gallery_version INTEGER DEFAULT 0`);

  const leadCols: [string, string][] = [
    ['deal', 'TEXT'], ['requirement', 'TEXT'], ['locality', 'TEXT'],
    ['purpose', 'TEXT'], ['timeline_pref', 'TEXT'],
    ['budget_min', 'BIGINT'], ['budget_max', 'BIGINT'],
  ];
  for (const [c, t] of leadCols) {
    await sql.unsafe(`ALTER TABLE crm_leads ADD COLUMN IF NOT EXISTS ${c} ${t}`);
  }
  await sql.unsafe(`
    UPDATE crm_leads SET
      -- No 'sale' fallback. This backfill moves req.deal into its own column,
      -- which is right; inventing one for a lead that never had a deal type is
      -- not. And it runs on EVERY boot (initSchema -> migrateProperColumns, no
      -- runOnce gate), so it silently undid the four write paths that had
      -- stopped guessing: every restart re-stamped 'sale' onto every lead
      -- whose source never said, which is why not one lead in any tenant had a
      -- null deal. Unknown stays unknown, and the screens show a blank that
      -- prompts someone to ask.
      deal          = COALESCE(deal, NULLIF(req->>'deal','')),
      requirement   = COALESCE(requirement, NULLIF(req->>'config','')),
      locality      = COALESCE(locality, NULLIF(req->>'locality','')),
      purpose       = COALESCE(purpose, NULLIF(req->>'purpose','')),
      timeline_pref = COALESCE(timeline_pref, NULLIF(req->>'timeline','')),
      budget_min    = COALESCE(budget_min, NULLIF(regexp_replace(COALESCE(req->>'minBudget', req->>'budgetMin', ''), '\\D', '', 'g'), '')::BIGINT),
      budget_max    = COALESCE(budget_max, NULLIF(regexp_replace(COALESCE(req->>'maxBudget', req->>'budgetMax', ''), '\\D', '', 'g'), '')::BIGINT)
  `);
  await sql.unsafe(`CREATE INDEX IF NOT EXISTS idx_crm_leads_stage ON crm_leads (tenant_id, stage)`);
  await sql.unsafe(`CREATE INDEX IF NOT EXISTS idx_crm_leads_agent ON crm_leads (tenant_id, agent_id)`);
  // An agent's scope is "assigned to me OR created by me", so both sides of that
  // OR need an index or every agent's list becomes a sequential scan.
  await sql.unsafe(`CREATE INDEX IF NOT EXISTS idx_crm_leads_creator ON crm_leads (tenant_id, created_by)`);

  await migratePropertySchemaC4();
}

/**
 * Block C — portal-grade property schema (docs/specs/properties.md C4).
 *
 * Extends crm_properties rather than paralleling it: `floor` is already TEXT so
 * it holds the Ground/Basement token as-is, and carpet_sqft / total_floors /
 * age_years / possession / rera_no / builder / price_amount already exist and
 * keep their meaning.
 *
 * The split that matters: legacy `type` held TWO dimensions in one string
 * ("4 BHK Villa"), which is why no filter option could ever match it. It
 * becomes `bhk` + `subtype`. `type` is left in place, unread, until the form
 * that writes it is replaced.
 *
 * Real columns for anything filtered or sorted on; JSONB only for genuine
 * lists (amenities, fixtures) where a column per value would be absurd.
 */
export async function migratePropertySchemaC4(): Promise<void> {
  const cols: [string, string][] = [
    // Top level
    ['category', 'TEXT'], ['subtype', 'TEXT'], ['bhk', 'TEXT'],
    ['transaction_type', 'TEXT'], ['ownership', 'TEXT'],
    // Configuration
    ['bathrooms', 'TEXT'], ['balconies', 'TEXT'],
    ['builtup_sqft', 'INTEGER'], ['super_builtup_sqft', 'INTEGER'],
    ['plot_area', 'NUMERIC'], ['area_unit', 'TEXT'],
    // Which area the quoted price/sq.ft is derived from — without this a
    // price/sq.ft figure is not comparable between two listings.
    ['price_area_basis', 'TEXT'],
    ['covered_parking', 'TEXT'], ['open_parking', 'TEXT'],
    ['servant_room', 'BOOLEAN'],
    // Furnishing — lists, so JSONB is the honest shape
    ['furnish_type', 'TEXT'], ['fixtures', "JSONB DEFAULT '[]'::jsonb"],
    ['counted_items', "JSONB DEFAULT '{}'::jsonb"],
    ['society_amenities', "JSONB DEFAULT '[]'::jsonb"],
    // Rent-only terms
    ['preferred_tenants', "JSONB DEFAULT '[]'::jsonb"], ['pet_friendly', 'BOOLEAN'],
    ['available_from', 'DATE'],
    ['maintenance_mode', 'TEXT'], ['maintenance_amount', 'BIGINT'],
    ['deposit_option', 'TEXT'], ['deposit_amount', 'BIGINT'],
    ['lockin_option', 'TEXT'], ['lockin_months', 'INTEGER'],
    ['parking_charges_mode', 'TEXT'], ['painting_charges', 'TEXT'],
    // Sale-only terms
    ['price_includes', "JSONB DEFAULT '[]'::jsonb"], ['other_charges', 'BIGINT'],
    ['booking_amount', 'BIGINT'],
    // A LABEL, not arithmetic — we never compute tax (spec Q3).
    ['tax_included', 'BOOLEAN'],
    // Plot-only
    ['floors_allowed', 'INTEGER'], ['open_sides', 'TEXT'],
    ['road_width_ft', 'NUMERIC'], ['corner_plot', 'BOOLEAN'],
    // Both. "Consulting", never "brokerage" (spec Q4).
    ['consulting_option', 'TEXT'], ['consulting_percent', 'NUMERIC'],
    ['description', 'TEXT'],
    // Operational layer, deliberately trimmed to just these two (spec Q16).
    ['key_access', 'TEXT'], ['owner_contact_id', 'TEXT'],
    // [{ key, kind, w, h, at }] — R2 object keys only, never bytes (C2m).
    ['media', "JSONB DEFAULT '[]'::jsonb"],
    // Quiet, internal — never a "complete your profile" nag (spec Q18).
    ['completeness', 'INTEGER'],
  ];
  for (const [c, t] of cols) {
    await sql.unsafe(`ALTER TABLE crm_properties ADD COLUMN IF NOT EXISTS ${c} ${t}`);
  }

  // Filters and the matching engine hit these; without indexes every filter is
  // a full scan once a tenant has real inventory.
  await sql.unsafe(`CREATE INDEX IF NOT EXISTS idx_crm_props_subtype ON crm_properties (tenant_id, category, subtype)`);
  await sql.unsafe(`CREATE INDEX IF NOT EXISTS idx_crm_props_bhk ON crm_properties (tenant_id, bhk)`);
  await sql.unsafe(`CREATE INDEX IF NOT EXISTS idx_crm_props_deal_status ON crm_properties (tenant_id, deal, status)`);
}

/**
 * The three ledgers, kept separate (see SPRINT.md):
 *   activities   → crm_timeline_events (business timeline, already exists)
 *   notifications→ alerts to a user's inbox
 *   audit_log    → append-only, hash-chained security ledger
 */
async function createLedgerTables(): Promise<void> {
  // Normalize leads.shortlist + leads.feedback JSONB into rows.
  await sql`
    CREATE TABLE IF NOT EXISTS lead_shortlist (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      lead_id TEXT NOT NULL,
      property_id TEXT NOT NULL,
      verdict TEXT,
      reason TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE (lead_id, property_id)
    );
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_lead_shortlist_lead ON lead_shortlist (tenant_id, lead_id);`;

  await sql`
    CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT,
      link TEXT,
      read BOOLEAN DEFAULT FALSE,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications (tenant_id, user_id, read);`;
  // WHEN it was read. A bare boolean could say 6 of 299 alerts were read and
  // nothing about when, or how long after the push. Rows read before this
  // column existed keep NULL: the time was never recorded, and inventing one
  // would be a fact nobody can tell from a real one.
  await sql`ALTER TABLE notifications ADD COLUMN IF NOT EXISTS read_at TIMESTAMPTZ;`;
  // AN ALERT IS OPEN WORK (docs/specs/notifications.md). What it is about, so
  // it can close when that work is done; when it was shown on a screen; when
  // and why it closed; and when its push may go out. `subject_at` is the
  // booking an alert about a follow-up was about, as written in follow_up.at,
  // so a rescheduled booking closes the alert for the old one.
  await sql`ALTER TABLE notifications ADD COLUMN IF NOT EXISTS record_kind TEXT;`;
  await sql`ALTER TABLE notifications ADD COLUMN IF NOT EXISTS record_ids TEXT[];`;
  await sql`ALTER TABLE notifications ADD COLUMN IF NOT EXISTS subject_at TEXT;`;
  await sql`ALTER TABLE notifications ADD COLUMN IF NOT EXISTS shown_at TIMESTAMPTZ;`;
  await sql`ALTER TABLE notifications ADD COLUMN IF NOT EXISTS closed_at TIMESTAMPTZ;`;
  await sql`ALTER TABLE notifications ADD COLUMN IF NOT EXISTS close_reason TEXT;`;
  await sql`ALTER TABLE notifications ADD COLUMN IF NOT EXISTS urgency TEXT;`;
  await sql`ALTER TABLE notifications ADD COLUMN IF NOT EXISTS send_after TIMESTAMPTZ;`;
  await sql`ALTER TABLE notifications ADD COLUMN IF NOT EXISTS pushed_at TIMESTAMPTZ;`;
  await sql`CREATE INDEX IF NOT EXISTS idx_notifications_open ON notifications (tenant_id, user_id) WHERE closed_at IS NULL;`;
  await sql`CREATE INDEX IF NOT EXISTS idx_notifications_due ON notifications (tenant_id, send_after) WHERE pushed_at IS NULL AND send_after IS NOT NULL AND closed_at IS NULL;`;

  // Append-only, tamper-evident. seq gives a monotonic order; prev_hash/hash
  // form a chain so no past row can be altered or removed undetected. Never
  // truncated.
  await sql`
    CREATE TABLE IF NOT EXISTS audit_log (
      seq BIGSERIAL PRIMARY KEY,
      tenant_id TEXT,
      actor_type TEXT NOT NULL,
      actor_id TEXT,
      actor_label TEXT,
      action TEXT NOT NULL,
      target_type TEXT,
      target_id TEXT,
      summary TEXT,
      metadata JSONB DEFAULT '{}'::jsonb,
      ip TEXT,
      user_agent TEXT,
      prev_hash TEXT,
      hash TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_audit_tenant ON audit_log (tenant_id, created_at);`;
  await sql`CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_log (action);`;
  // 9.1 One chain per firm from here (services/audit.ts); NULL = the legacy
  // chain every row before this belongs to.
  await sql.unsafe(`ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS chain TEXT`);
  await sql`CREATE INDEX IF NOT EXISTS idx_audit_chain ON audit_log (chain, seq);`;
  await sql`
    CREATE TABLE IF NOT EXISTS audit_checks (
      chain TEXT PRIMARY KEY,
      last_seq BIGINT NOT NULL DEFAULT 0,
      last_hash TEXT,
      checked BIGINT NOT NULL DEFAULT 0,
      ok BOOLEAN NOT NULL DEFAULT TRUE,
      broken_at BIGINT,
      checked_at TIMESTAMPTZ DEFAULT NOW()
    );
  `;
  // WHY IT BROKE: 'removed' (the row before it is gone) or 'changed' (the row
  // itself no longer hashes to what was written). The screen said "changed, or
  // removed", which left the one question that matters unanswered.
  await sql`ALTER TABLE audit_checks ADD COLUMN IF NOT EXISTS reason TEXT;`;

  // --------------------------------------------------------------------------
  // ACTIVITIES (docs/specs/contacts-leads.md B4) — a visit/call/meeting with
  // structure: an outcome, a GPS fix, and proof media.
  //
  // Why this is its own table and not another crm_timeline_events row: the
  // spec's derived property views ("visits to this unit", "interested buyers")
  // and the site_visits_done metric all query by property_id and outcome. As
  // real indexed columns those are cheap; buried in a JSONB metadata blob they
  // are not. Remarks and logged calls stay in crm_timeline_events; the two are
  // merged into one feed at read time, so the UI still shows a single timeline.
  //
  // Ownership rule, load-bearing: lead_id OWNS the activity and is NOT NULL.
  // property_id is a REFERENCE ONLY — a visit may concern a unit, but the
  // property record must never accumulate activity of its own. That keeps
  // properties clean and lets the relationship change without mutating them.
  await sql`
    CREATE TABLE IF NOT EXISTS activities (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      lead_id TEXT NOT NULL,
      property_id TEXT,
      type TEXT NOT NULL,
      at TIMESTAMPTZ DEFAULT NOW(),
      agent_id TEXT,
      remark TEXT,
      outcome TEXT,
      photo_key TEXT,
      geo_lat DOUBLE PRECISION,
      geo_lng DOUBLE PRECISION,
      geo_accuracy DOUBLE PRECISION,
      metadata JSONB DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_activities_lead ON activities (tenant_id, lead_id, at DESC);`;
  // Drives the derived "visits to this unit" view without scanning JSONB.
  await sql`CREATE INDEX IF NOT EXISTS idx_activities_property ON activities (tenant_id, property_id) WHERE property_id IS NOT NULL;`;

  // 📨 ENQUIRY SESSIONS (docs/specs/desk-rework.md §2, C)
  //
  // One row per SESSION, not per payload. A person clicking "contact" on four
  // listings in five minutes has enquired once — 8 of 33 consecutive gaps from
  // a repeating phone on the live desk are under five minutes, with different
  // enquiry ids, so counting payloads would have shown "4 enquiries" against a
  // man who enquired once and taken his budget from whichever flat he happened
  // to open last.
  //
  // Deliberately additive: nothing here changes a lead. It records what was
  // asked for, when, so the history is queryable instead of narrated in a note.
  await sql`
    CREATE TABLE IF NOT EXISTS crm_lead_enquiries (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      lead_id TEXT NOT NULL,
      integration_id TEXT,
      -- lead_id + the instant the session opened. UNIQUE per tenant so a
      -- concurrent double-fire cannot create two rows for one sitting.
      session_key TEXT NOT NULL,
      first_at TIMESTAMPTZ NOT NULL,
      last_at TIMESTAMPTZ NOT NULL,
      payload_count INT NOT NULL DEFAULT 1,
      source TEXT,
      req JSONB DEFAULT '{}'::jsonb,
      -- WHAT THEY OPENED, one entry each, newest last. The session is what a
      -- human calls an enquiry; the payloads are what it was made of, and the
      -- record shows them underneath it. Kept here rather than resolved from
      -- webhook_inbox at read time because data-lifecycle.md purges those
      -- bodies at 30 days and the history has to outlive them.
      payloads JSONB DEFAULT '[]'::jsonb,
      -- The portal's own ids, so a retry of one enquiry is recognised as such.
      -- One bhumi enquiry_id was delivered three times.
      enquiry_ids JSONB DEFAULT '[]'::jsonb,
      raw_refs JSONB DEFAULT '[]'::jsonb,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE (tenant_id, session_key)
    );
  `;
  // The table shipped before `payloads` existed, so a database that already
  // has it needs the column added here — initSchema is the only migration
  // runner, and migrations/*.sql is documentation.
  await sql`ALTER TABLE crm_lead_enquiries ADD COLUMN IF NOT EXISTS payloads JSONB DEFAULT '[]'::jsonb;`;
  await sql`CREATE INDEX IF NOT EXISTS idx_lead_enquiries_lead ON crm_lead_enquiries (tenant_id, lead_id, first_at DESC);`;

  await sql`CREATE INDEX IF NOT EXISTS idx_activities_agent ON activities (tenant_id, agent_id, type, at DESC);`;
}


/**
 * ============================================================================
 * D1 — Ingestion platform (spec: docs/specs/ingestion.md)
 * ============================================================================
 * Turns "POST arrives → lead appears" into "POST arrives → RAW LANDS → parser
 * (once configured) → lead". The inbox is the point: a provider's first push
 * is exactly what you need in order to write the mapping, and today it is
 * thrown away — the payload is read by a hardcoded alias list and whatever
 * doesn't match is lost, with no record it was ever sent.
 *
 * Two tables, both idempotent and additive.
 *
 * `integrations` is NEW and deliberately not the existing `crm_integrations`,
 * which is a key/config KV store with **no tenant_id at all** — one row per
 * provider for the whole installation. That is fine for "the Exotel API key"
 * in a single-tenant demo and unusable here: per-integration keys are the
 * mechanism that resolves WHICH TENANT a push belongs to, so the table that
 * holds them must be tenant-scoped or the whole model collapses.
 */
export async function migrateIngestionD1(): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS integrations (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      -- Hashed for the inbound lookup (see api_key_enc below for the readable
      -- copy). The last4 is what the UI shows at rest.
      api_key_hash TEXT,
      api_key_last4 TEXT,
      -- NULL until someone configures the mapping. Null is the signal that
      -- pushes must stay pending rather than guess at a lead.
      parser_config JSONB,
      active BOOLEAN DEFAULT TRUE,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      created_by TEXT,
      last_received_at TIMESTAMPTZ
    );
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_integrations_tenant ON integrations (tenant_id, active);`;
  // The key, encrypted (AES-256-GCM), so the firm can read it back later.
  // The hash above is still what the inbound lookup uses; this exists only so
  // "what key did we give 99acres?" is answerable without rotating and having
  // to re-brief the portal. Encrypted rather than plaintext: a stolen dump is
  // then useless without the server secret.
  await sql.unsafe(`ALTER TABLE integrations ADD COLUMN IF NOT EXISTS api_key_enc TEXT`);
  // The lookup on every inbound push: hash the presented key, find the row.
  // Unique so one key can never resolve to two tenants.
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_integrations_key ON integrations (api_key_hash) WHERE api_key_hash IS NOT NULL;`;

  await sql`
    CREATE TABLE IF NOT EXISTS webhook_inbox (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      integration_id TEXT NOT NULL,
      received_at TIMESTAMPTZ DEFAULT NOW(),
      source_ip TEXT,
      headers JSONB,
      -- The raw body, exactly as sent. Purged at 30 days by the retention job
      -- (data-lifecycle.md) while the row and its lead link are kept, so an
      -- old push still shows in the activity feed without storing the payload
      -- of every lead the firm has ever received.
      raw_body JSONB,
      body_purged_at TIMESTAMPTZ,
      status TEXT NOT NULL DEFAULT 'pending',   -- pending·parsed·failed·ignored
      lead_id TEXT,
      error TEXT,
      parsed_at TIMESTAMPTZ
    );
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_inbox_tenant ON webhook_inbox (tenant_id, received_at DESC);`;
  await sql`CREATE INDEX IF NOT EXISTS idx_inbox_integration ON webhook_inbox (integration_id, received_at DESC);`;
  // "Replay pending" reads exactly this.
  await sql`CREATE INDEX IF NOT EXISTS idx_inbox_pending ON webhook_inbox (tenant_id, status) WHERE status = 'pending';`;
  // A CLAIM before a row is turned into a lead (claimInbox in ingestion.ts):
  // status 'processing', what it was before, and since when — so two runs
  // cannot process one row, and a claim a crash left behind can be put back.
  await sql.unsafe(`ALTER TABLE webhook_inbox ADD COLUMN IF NOT EXISTS claimed_from TEXT`);
  await sql.unsafe(`ALTER TABLE webhook_inbox ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ`);
  // What the held release and the stale-claim check read on every sweep.
  await sql`CREATE INDEX IF NOT EXISTS idx_inbox_held ON webhook_inbox (tenant_id, integration_id, received_at) WHERE status IN ('held', 'processing');`;

  // The unknown-key log already exists but was installation-wide and unbounded.
  // Keep it minimal by design: no body is ever stored for an unauthenticated
  // caller (spec behaviour 2), so this can only ever hold metadata.
  for (const [col, type] of [['tenant_hint', 'TEXT'], ['path', 'TEXT'], ['count', 'INT DEFAULT 1']] as [string, string][]) {
    await sql.unsafe(`ALTER TABLE ingest_rejects ADD COLUMN IF NOT EXISTS ${col} ${type};`);
  }
  await sql`CREATE INDEX IF NOT EXISTS idx_rejects_at ON ingest_rejects (received_at DESC);`;

  console.log('[Supabase DB] D1 ingestion tables ready (integrations, webhook_inbox).');
}


/**
 * ============================================================================
 * SHARED LINKS AND THE CATALOGUE (docs/specs/listing-pages.md §A.5)
 * ============================================================================
 * New tables only, plus two columns on crm_properties that default to "not in
 * the catalogue" — no existing row is rewritten (a constant default on ADD
 * COLUMN is stored once, not written per row). Every row carries tenant_id.
 *
 *   crm_share_links    a custom view of flats, optionally bound to a lead
 *   crm_share_events   what happened on a link or the catalogue: view,
 *                      interested (with its own ref code), talk, expired_view,
 *                      enquiry. `lead_id` is who it is known to be, when known.
 *   crm_share_devices  a visitor's browser, once a number has come from it
 *
 * A code is unique per tenant across links AND taps, because /<firm>/<code>
 * resolves either; services/shareCodes.ts checks both tables before handing
 * one out, and each table's own unique index is the last word.
 */
export async function migrateSharing(): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS crm_share_links (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      code TEXT NOT NULL,
      created_by TEXT,
      lead_id TEXT,
      property_ids TEXT[] NOT NULL DEFAULT '{}',
      show_price BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL,
      turned_off_at TIMESTAMPTZ,
      turned_off_by TEXT
    );
  `;
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_share_links_code ON crm_share_links (tenant_id, code);`;
  await sql`CREATE INDEX IF NOT EXISTS idx_share_links_creator ON crm_share_links (tenant_id, created_by, created_at DESC);`;
  await sql`CREATE INDEX IF NOT EXISTS idx_share_links_lead ON crm_share_links (tenant_id, lead_id) WHERE lead_id IS NOT NULL;`;

  await sql`
    CREATE TABLE IF NOT EXISTS crm_share_events (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      link_id TEXT,
      property_id TEXT,
      kind TEXT NOT NULL,
      code TEXT,
      device_id TEXT,
      lead_id TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `;
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_share_events_code ON crm_share_events (tenant_id, code) WHERE code IS NOT NULL;`;
  await sql`CREATE INDEX IF NOT EXISTS idx_share_events_link ON crm_share_events (tenant_id, link_id, created_at DESC);`;
  await sql`CREATE INDEX IF NOT EXISTS idx_share_events_lead ON crm_share_events (tenant_id, lead_id, created_at DESC) WHERE lead_id IS NOT NULL;`;
  await sql`CREATE INDEX IF NOT EXISTS idx_share_events_device ON crm_share_events (tenant_id, device_id) WHERE device_id IS NOT NULL;`;
  // ONE VIEW PER BROWSER, PER PAGE, PER FIRM DAY, decided by this index rather
  // than by a read before the insert (sharing.ts recordView). `view_day` is the
  // firm's calendar day, set on views only; rows written before it exist carry
  // NULL, which never conflicts, so nothing already stored is touched or
  // refused. Gated: a unique index is a migration, not DDL to re-run on boot.
  // The last time a counted view's page was opened again that day (recordView).
  await sql`ALTER TABLE crm_share_events ADD COLUMN IF NOT EXISTS seen_at TIMESTAMPTZ`;
  await runOnce('share_events_one_view_per_day', async () => {
    await sql`ALTER TABLE crm_share_events ADD COLUMN IF NOT EXISTS view_day DATE`;
    await sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_share_events_one_view ON crm_share_events
      (tenant_id, kind, (coalesce(link_id, '')), (coalesce(property_id, '')), device_id, view_day)`;
  });

  await sql`
    CREATE TABLE IF NOT EXISTS crm_share_devices (
      tenant_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      lead_id TEXT NOT NULL,
      attached_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (tenant_id, device_id)
    );
  `;
  // WHAT A BUYER ASKED on a link or the catalogue (buyerAsks.ts): a call back,
  // a visit (requested until the holder confirms it), or new homes like these
  // (`ask` the deal/size/place, `seen_ids` the homes already matching,
  // `alerted_ids` the ones the last alert named). `count`: the same ask again
  // the same day folds into this row. `told_at`: when its alert went, so a
  // restart between the answer and the alert is caught on the next sweep.
  // `made_lead`: this ask created the lead (only then is a call back booked).
  // Kept: the lead's history; with the catalogue enquiries, at most 100 a day
  // per firm (data-lifecycle.md).
  await sql`
    CREATE TABLE IF NOT EXISTS crm_buyer_asks (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      lead_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      link_id TEXT,
      property_id TEXT,
      name TEXT,
      phone TEXT,
      at TIMESTAMPTZ,
      ask JSONB,
      seen_ids TEXT[] NOT NULL DEFAULT '{}',
      alerted_ids TEXT[] NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'open',
      last_alert_at TIMESTAMPTZ,
      count INT NOT NULL DEFAULT 1,
      told_at TIMESTAMPTZ,
      made_lead BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ
    );
  `;
  await sql`ALTER TABLE crm_buyer_asks ADD COLUMN IF NOT EXISTS count INT NOT NULL DEFAULT 1;`;
  await sql`ALTER TABLE crm_buyer_asks ADD COLUMN IF NOT EXISTS told_at TIMESTAMPTZ;`;
  await sql`ALTER TABLE crm_buyer_asks ADD COLUMN IF NOT EXISTS made_lead BOOLEAN NOT NULL DEFAULT FALSE;`;
  await sql`CREATE INDEX IF NOT EXISTS idx_buyer_asks_lead ON crm_buyer_asks (tenant_id, lead_id, created_at DESC);`;
  await sql`CREATE INDEX IF NOT EXISTS idx_buyer_asks_open_homes ON crm_buyer_asks (tenant_id) WHERE kind = 'homes' AND status = 'open';`;
  await sql`CREATE INDEX IF NOT EXISTS idx_buyer_asks_untold ON crm_buyer_asks (tenant_id, created_at) WHERE told_at IS NULL;`;

  // THE FIRM'S ONE PUBLIC BUDGET (sharing.ts spendPublicForm): how many public
  // forms (catalogue enquiries and buyer asks) it has taken on a firm-local
  // day. One row per firm per day that saw a form; a counter, not a record.
  await sql`
    CREATE TABLE IF NOT EXISTS crm_public_form_days (
      tenant_id TEXT NOT NULL,
      day DATE NOT NULL,
      used INT NOT NULL DEFAULT 0,
      PRIMARY KEY (tenant_id, day)
    );
  `;

  // WHEN A PERIODIC JOB LAST RAN, per firm, and what it did (retention.ts). The
  // gate for "once a month", so a restart is not a run. Small: one row per
  // job per firm per run.
  await sql`
    CREATE TABLE IF NOT EXISTS crm_job_runs (
      job TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      ran_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      detail JSONB
    );
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_job_runs ON crm_job_runs (job, tenant_id, ran_at DESC);`;

  // Browsers the firm's own staff used while signed in: never tied to a lead.
  await sql`
    CREATE TABLE IF NOT EXISTS crm_share_staff_devices (
      tenant_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (tenant_id, device_id)
    );
  `;

  await sql.unsafe(`ALTER TABLE crm_properties ADD COLUMN IF NOT EXISTS in_catalogue BOOLEAN DEFAULT FALSE`);
  await sql.unsafe(`ALTER TABLE crm_properties ADD COLUMN IF NOT EXISTS catalogue_slug TEXT`);
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_crm_props_catalogue_slug ON crm_properties (tenant_id, catalogue_slug) WHERE catalogue_slug IS NOT NULL;`;
  await sql`CREATE INDEX IF NOT EXISTS idx_crm_props_catalogue ON crm_properties (tenant_id) WHERE in_catalogue = TRUE;`;
}

/**
 * WHAT A PROJECT RENAME CHANGED (docs/specs/projects.md §6), so it can be
 * undone row by row: each row's copies of the name before and after. New
 * table, IF NOT EXISTS: nothing is rewritten, so no runOnce gate.
 */
async function createProjectRenameTable(): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS crm_project_renames (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'rename',
      to_name TEXT,
      from_keys TEXT[] NOT NULL,
      rows JSONB NOT NULL,
      actor_id TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      undone_at TIMESTAMPTZ
    );
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_project_renames ON crm_project_renames (tenant_id, created_at DESC);`;
}

/**
 * WHAT A FIRM PAYS DELPAT (docs/specs/billing.md). Written by the superadmin
 * console only; status is derived in services/billing.ts, never stored. New
 * tables, IF NOT EXISTS: nothing is rewritten, so no runOnce gate. Keyed to
 * the firm: deleting a tenant row takes its billing with it.
 */
async function createBillingTables(): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS tenant_billing (
      tenant_id TEXT PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
      plan_name TEXT NOT NULL,
      amount NUMERIC(12,2) NOT NULL CHECK (amount >= 0),
      cycle TEXT NOT NULL CHECK (cycle IN ('monthly', 'quarterly', 'yearly')),
      due_on DATE NOT NULL,
      paid_through DATE,
      notify_days_before INT NOT NULL DEFAULT 0 CHECK (notify_days_before BETWEEN 0 AND 60),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_by TEXT
    );
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS tenant_billing_payments (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      paid_on DATE NOT NULL,
      amount NUMERIC(12,2) NOT NULL CHECK (amount >= 0),
      note TEXT,
      period_from DATE NOT NULL,
      period_to DATE NOT NULL,
      recorded_by TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `;
  // The keys, for a database that made the tables before they carried them
  // (development, 1 Nov). A no-op where CREATE TABLE above made them.
  for (const [table, name] of [['tenant_billing', 'tenant_billing_tenant_fk'], ['tenant_billing_payments', 'tenant_billing_payments_tenant_fk']]) {
    const has = await sql`SELECT 1 FROM pg_constraint WHERE conrelid = ${table}::regclass AND contype = 'f' LIMIT 1`;
    if (!has.length) await sql`ALTER TABLE ${sql(table)} ADD CONSTRAINT ${sql(name)} FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE`;
  }
  await sql`CREATE INDEX IF NOT EXISTS idx_billing_payments ON tenant_billing_payments (tenant_id, paid_on DESC, created_at DESC);`;
}

/**
 * EVERY STORED PHONE TO EXACT E.164 (docs/specs/phone.md), once. Read in each
 * firm's own country; a number that cannot be read with confidence is left
 * exactly as it is and logged, never guessed. Leads and owners that end up on
 * one number are left as they are -- two records of one person, nothing merged
 * -- and logged; searching the number lists both.
 *
 * Not runOnce: if two USERS would end up on one number, the unique
 * (tenant_id, phone) index would stop the boot, so those users' numbers are
 * held back and named as an error, the rest is converted, and the repair is not
 * marked done -- the next boot converts them after someone fixes the clash.
 * Every write is conditional on the row still holding the value that was
 * read, all in one transaction with the marker. A failure rolls
 * the whole repair back and is logged; it does not stop the boot.
 */
export async function migratePhones(): Promise<void> {
  try {
    await repairPhones();
  } catch (err: any) {
    console.error(`[Phones] NOT RUN, nothing written: ${err?.message || err}`);
  }
}

async function repairPhones(): Promise<void> {
  const NAME = 'phones_e164';
  if ((await sql`SELECT 1 FROM schema_migrations WHERE name = ${NAME} LIMIT 1`).length) return;
  const plan = await planPhones(sql);
  // EVERY ROW ONCE. While users are held the repair runs on every boot, and
  // re-listing every unreadable row each time buries the one line that
  // matters. Rows are listed on the first run (LISTED marker) or with
  // CRM_PHONES_LIST=1; after that, a summary.
  const LISTED = 'phones_e164_listed';
  const listRows = process.env.CRM_PHONES_LIST === '1'
    || !(await sql`SELECT 1 FROM schema_migrations WHERE name = ${LISTED} LIMIT 1`).length;
  if (listRows) {
    for (const u of plan.unreadable) {
      console.warn(`[Phones] left as is (${u.reason}): ${u.tenant_id} ${u.table} ${u.id} ${JSON.stringify(u.raw)}`);
    }
    for (const c of plan.otherCollisions) {
      console.warn(`[Phones] same number after the repair, both kept: ${c.tenant_id} ${c.table} ${c.e164} ${c.ids.join(', ')}`);
    }
  } else {
    const per = (xs: { table: any }[]) => {
      const m = new Map<string, number>();
      for (const x of xs) { const n = typeof x.table === 'string' ? x.table : x.table.name; m.set(n, (m.get(n) || 0) + 1); }
      return [...m].map(([t, n]) => `${t} ${n}`).join(', ') || 'none';
    };
    console.warn(`[Phones] unreadable left: ${per(plan.unreadable)}; to convert: ${per(plan.converts)}; lead/owner collisions ${plan.otherCollisions.length} (CRM_PHONES_LIST=1 lists the rows)`);
  }
  // USERS WHO WOULD SHARE A NUMBER are held back, with their copies of it
  // (users.metadata, crm_agents.metadata, same id), and named; everything else
  // is converted. The marker is not written while any are held, so the next
  // boot converts them once someone has fixed the clash.
  const USER_TABLES = new Set(['users.phone', 'users.metadata.phone', 'crm_agents.metadata.phone']);
  const held = new Set(plan.userCollisions.flatMap(c => c.ids.map(id => `${c.tenant_id}\u0000${id}`)));
  for (const c of plan.userCollisions) {
    console.error(`[Phones] ERROR users ${c.ids.join(', ')} in ${c.tenant_id} would share ${c.e164}: their numbers are left as they are until one is changed`);
  }
  const converts = plan.converts.filter(c => !(USER_TABLES.has(c.table.name) && held.has(`${c.tenant_id}\u0000${c.id}`)));
  let written = 0; let skipped = 0;
  const byTenant = new Map<string, number>();
  await sql.begin(async (tx: any) => {
    for (const c of converts) {
      const n = await c.table.write(tx, c);
      if (n) { written += n; byTenant.set(c.tenant_id, (byTenant.get(c.tenant_id) || 0) + n); } else skipped++;
    }
    if (!held.size) await tx`INSERT INTO schema_migrations (name) VALUES (${NAME}) ON CONFLICT DO NOTHING`;
    else if (listRows) await tx`INSERT INTO schema_migrations (name) VALUES (${LISTED}) ON CONFLICT DO NOTHING`;
  });
  console.log(`[Phones] E.164 repair: ${written} written${skipped ? `, ${skipped} changed since read and skipped` : ''}, ${plan.unreadable.length} unreadable left, ${plan.otherCollisions.length} lead/owner collisions left`
    + (held.size ? `, ${plan.converts.length - converts.length} user numbers held back (not marked done)` : '')
    + (byTenant.size ? ` · ${[...byTenant].map(([t, n]) => `${t} ${n}`).join(', ')}` : ''));
}
