# Live Databases: Read Freely, Change Only With Approval

Data loss is the failure that matters most, so every change to a live database waits for the user.

## Reads run without asking

Run reads, audits and exports through the database's reader service: a pg service named `<database>-reader` that logs in as `claude_reader`, which the database keeps read-only and free of PII. An SQL tool such as MCP `execute_sql` prompts on every call; never read through one while a reader exists. Setup is in the `platform-engineer` skill's `procedures/database-facts.md`.

Keep PII out of every query, export and paste until the user asks for it by name. Keep exports out of commits.

## Changes wait for approval

The user's words set the scope and are the go-ahead: "apply the migration to X" covers X alone; "to all production databases" covers every database serving this project except development. List the databases resolved, naming any left out as unsure, then ask nothing more.

A migration to Supabase projects goes through `migrate.mjs plan`, then `migrate.mjs apply`, with one approval per run across every target, development first. The plan command prints the plan path, its sha256 and a plain English summary; the user may approve it at the apply's prompt, and the apply then changes every target in run order, stopping at the first failure.

A destructive statement needs a recorded reason, a rollback file, acknowledged dependents and an approving review. The plan command measures rows lost, dependents and backups through each target's reader service; never write those yourself.

Never Claude's, even with evidence and approval: dropping a database, a Supabase-owned or public schema, owned objects or roles; any cascading drop; resetting a remote database or branch; deleting or pausing a project.

Other databases keep one prompt per command. Explain the change in plain English first: what it changes, rows touched with counts read first, data destroyed, lock impact, undo and the verifying read. Apply every pending migration in run order to one database per command, in one transaction when possible; never name two databases in one. Verify before the next; stop at a failure.

Destructive SQL to those databases, and any change no one can approve, goes to the hand-over in the `platform-engineer` skill's `procedures/handback.md`; a Supabase plan hands over its path and sha256. Steps: its `procedures/schema-migration.md`; SQL: its `sql-standards.md`.

## Credentials stay out of the transcript

Connect by pg service name; settings deny rules and the `db-gate.mjs` hook refuse every read and write of `~/.pgpass` and `~/.pg_service.conf`. Never print a connection string or password.

## Local containers

A local disposable container with synthetic data, reached through `docker exec` or an explicit loopback host, falls outside this rule. A host migration command still asks unless it sets an inline loopback `DATABASE_URL` for the one tool `docs/security/db-gate-threat-model.md` exempts.
