# Schema design and migration authoring

You produce files, and a change to schema or data reaches a live database only through the approval flow. Resolve the scope from the user's words, as `~/.claude/rules/common/database-access.md` sets out: a named database alone, or for all production databases every database that serves this project except development. List them, naming any you left out because you could not tell whether it serves this project, and ask nothing more in chat: those words are the go-ahead, and the permission prompt is the approval.

A Supabase project takes the plan path below: one approval per run across every target. Any other database takes one approval per database, under Other databases further down.

## The plan path for Supabase projects

1. Set up each target's reader service first, as `procedures/database-facts.md` describes, through the Management API. The plan command measures rows lost, dependents and backups through it and refuses a target that has none.
2. Write the migration files under `supabase/migrations`, named the Supabase CLI way, a version, an underscore and a name, such as `20261129120000_drop_legacy_orders.sql`, following sections 1 to 4 below. Put a statement that cannot run in a transaction, such as `CREATE INDEX CONCURRENTLY`, in a file of its own; a backfill that commits batch by batch goes in a file of its own as one `CALL` or `DO` statement, and that file is listed under `runsAlone` in the evidence file. Every other file runs inside one transaction per target. Never write `CASCADE`: write an explicit drop for each dependent instead.
3. Write the evidence file, the only input you write for the plan, as JSON outside `supabase/migrations`:
   - `targets`: every database in the order to apply, development first, each with its project `ref`, its `environment` (`development`, `staging` or `production`), its `readerService`, and, for a database with no migration history because earlier changes went through psql or an SQL tool, a `baseline`: the newest migration version that database already holds, so a first plan never runs those files again.
   - `destructive`: one entry per destructive statement, by `file` and zero-based `statement` index, with a `reason` of at least 20 words that names its object as a whole word (table and column for a column-level statement), a `rollback` file that exists, `dependentsAcknowledged` naming every dependent the plan command measures, and a `review` with a `reviewer` and a `verdict` of `approve`. The review is independent: dispatch a reviewer agent that did not write the migration on the file, its rollback and your reason, and record its name and verdict as it gave them.
   - `opaque`: one entry per statement whose effect the parser cannot show, such as a `DO` block or a call to a user function, with a `reason` saying what it changes.
   - `runsAlone`: the batched backfill files from step 2.
   - `verification`: one read-only query that returns one row whose every column is true when the migration landed, such as `select not exists (select 1 from information_schema.tables where table_schema = 'public' and table_name = 'legacy_orders') as legacy_orders_dropped`.

   ```json
   {
     "targets": [
       { "ref": "<development project ref>", "environment": "development", "readerService": "app-dev-reader" },
       { "ref": "<production project ref>", "environment": "production", "readerService": "app-prod-reader", "baseline": "20260101000000" }
     ],
     "destructive": [
       {
         "file": "supabase/migrations/20261129120000_drop_legacy_orders.sql",
         "statement": 0,
         "reason": "<at least 20 words naming public.legacy_orders: why it must go and why nothing still needs it>",
         "rollback": "supabase/rollbacks/20261129120000_drop_legacy_orders.sql",
         "dependentsAcknowledged": ["public.legacy_orders_summary"],
         "review": { "reviewer": "<reviewer agent name>", "verdict": "approve" }
       }
     ],
     "opaque": [],
     "runsAlone": [],
     "verification": "<one read-only query returning one row of true columns>"
   }
   ```

4. Run the plan command from the installed path; it only reads, so it never prompts:

   ```bash
   node ~/.claude/skills/platform-engineer/scripts/migrate.mjs plan --migrations supabase/migrations --evidence <evidence file> --out <plan file>
   ```

   It reads every target's name, migration history and backups through the Management API, measures rows lost and dependents through each reader service, and writes the plan only when every check passes. A refusal names each defect, such as a dependent not yet acknowledged or a reason too short; fix the evidence and run it again. On success it prints the plan path, its sha256, the apply command and the summary in plain English the user reads at the prompt: every target, every destructive statement with its reason, rollback, rows lost, dependents and review, and every target's backup state.
5. Run the one apply as the whole command, exactly as the plan command printed it:

   ```bash
   node ~/.claude/skills/platform-engineer/scripts/migrate.mjs apply --plan <absolute path> --sha256 <printed digest>
   ```

   A plan made with `--profile <name>` prints its apply with the same `--profile <name>` at the end, and the apply refuses a plan sealed under another profile. Nothing goes before or beside it: no variable assignment, no `cd`, no second command, no copy of the script from a worktree. Any other spelling is denied. Its one permission prompt is the user's approval for every target; the apply then changes each target in plan order, development first, verifies it through the reader service, and stops at the first failure, leaving later targets unchanged. Report the result per `procedures/handback.md`.
6. When approval is withheld, or the run is unattended and no one can answer the prompt, run nothing: hand over the plan path and its sha256 per `procedures/handback.md` and continue with the rest of the task.

## Other databases

Each database takes one approval, however many statements or migrations the change holds:

1. Explain the change in plain English before the first database: every pending migration it holds, in run order; what it changes; the objects and the rows it affects, with counts measured by a read through the reader service; the data it destroys or rewrites, or the words no data is lost; its lock and downtime impact; how to undo it; and the verification read you will run afterwards. Before each later database, give its own counts and anything else that differs.
2. Apply the whole change to one database in one command, which raises that database's one permission prompt. Then run the verification read and report it per `procedures/handback.md` before the next database, and stop at the first database that fails, leaving the rest unchanged.
   - Put every pending migration in scope in that command, in run order, stopping at the first error: `psql "service=<service>" -v ON_ERROR_STOP=1 -f <first file> -f <second file>`, the project's migration tool applying everything pending to that one database, or one SQL tool call, such as `execute_sql`, whose query holds every migration file's text in run order.
   - Run it in one transaction when every statement allows it, so a failure leaves the database unchanged: `--single-transaction` for psql, or `BEGIN;` and `COMMIT;` around the query for an SQL tool. Leave the transaction off when a statement cannot run inside one, such as `CREATE INDEX CONCURRENTLY`, or when a backfill commits in batches, and say in the explanation what a failure can leave half-applied.
   - Name one database per command. Two databases chained or looped in one command raise a single prompt for both, and the gate does not tell them apart.
   - Read counts and verify through the database's reader service, which never prompts. When the database has no reader service, put the count reads at the start of the change's command and the verification reads at its end, so the database still takes one prompt, and say so in the explanation, since its counts arrive after the approval instead of before it.
   - A destructive statement sent to one of these databases through an SQL tool or psql is denied: hand it over instead.
3. When approval is withheld, run nothing: hand over every migration file in run order and each database's command that applies them, per `procedures/handback.md`.

Reads go through the reader service in `procedures/database-facts.md`, never through an SQL tool while a reader service exists, and credentials never enter the transcript.

## 1. Read the current state from artifacts, not from a server

The committed artifacts are the source of truth available to you: existing migration files, generated types, schema dumps, seed files, and any ORM schema definition the project keeps in the repository. Read them before proposing anything. If those artifacts and a claim in prose disagree, the artifacts win.

Match the project's existing migration convention exactly rather than importing one. Read the newest few files in the migrations directory and copy their naming, their ordering scheme, and their header shape. A Supabase project on the plan path needs the Supabase CLI convention, `supabase/migrations/<version>_<descriptive>.sql` with a timestamp version such as `20261129120000`; elsewhere confirm the convention against the directory rather than assuming it.

## 2. Design before writing DDL

Schema is the hardest thing in a system to reverse, so the design decision gets the reasoning and the SQL gets the care.

- Name the invariant each constraint enforces, and prefer a database constraint over application-level enforcement when the database can express it.
- Decide nullability deliberately. A nullable column added now is a migration later.
- Index for the queries the project actually issues, which you find by reading the query call sites, not by guessing.
- For any column holding money, time, or an identifier, pin the exact type and precision rather than accepting a default.

## 3. Author the forward migration

- Follow `procedures/sql-standards.md` for naming, types, constraints, indexes, locking, backfills and proof on the destination.
- One migration per logical change. A rename and a behavioural change do not share a file.
- Write explicit, parameterized, deterministic DDL and DML. No string-concatenated identifiers, no values interpolated from anywhere.
- Make it idempotent where the dialect allows it, so a partially-applied run can be re-run safely.
- Order the statements so the file is safe to stop halfway: create before reference, backfill before constraining, constrain before dropping.
- For a large backfill, write it in bounded batches and say in the hand-back how long a batch is expected to take. A migration that locks a hot table for an unbounded period is a production incident authored in advance.

## 4. Author the rollback in the same change

Every forward migration ships a paired rollback when the project keeps them, and always when the forward migration is destructive. Write it at the same time, never afterwards.

A destructive change - dropping a column, dropping a table, narrowing a type, removing a constraint that data now depends on - is not reversible by SQL alone once it runs, because the data is gone. Say so explicitly in the hand-back, and give the human the exact backup or export step that must precede the forward migration.

## 5. What you never do here

- Run a statement that changes schema or data on a live database before explaining it in plain English and before the user approves it at the permission prompt, or reach a database by any path `procedures/database-facts.md` does not describe.
- Run a migration tool's apply, push, pull, or reset verb against a live project without the user's approval at the permission prompt, or push to a Supabase project any way but the plan path.
- Drop a database, the public schema or a schema Supabase owns, drop owned objects or a role, write a cascading drop, reset a remote database or branch, or delete or pause a project: those are the user's to do by hand.
- Put a credential or connection string in a migration file.
- Author a destructive statement without both a rollback and a stated callout.

## 6. Return

Hand back per `procedures/handback.md`: the migration paths, what each one changes, the rollback path, any destructive statement called out by name, and the exact step the human takes to apply it, which for a Supabase project is the plan path, its sha256 and the apply command.
