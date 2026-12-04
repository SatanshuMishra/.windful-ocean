# Windful Ocean harness

The owner's Claude Code configuration and the gates, rules and skills that keep autonomous runs safe on the owner's machine and databases.

## Databases

**Migration plan**:
The one file the owner approves before migrations reach any live Supabase database: every target, every migration file at its digest, every statement's class and the measured evidence for each destructive one.
_Avoid_: Migration manifest, apply list

**Plan digest**:
The SHA-256 of a migration plan file's bytes, named in the approved apply command so the plan cannot change after approval.
_Avoid_: Plan hash, plan id

**Evidence file**:
The run's own written reasoning for a migration plan: why each destructive statement is needed, its rollback, the dependents it acknowledges and its review.
_Avoid_: Justification file

**Target**:
One live database a migration plan changes, named by its Supabase project ref and project name and marked development, staging or production.
_Avoid_: Destination

**Destructive statement**:
A SQL statement that removes or rewrites stored data or objects, such as a drop, a truncate, a delete or any update.
_Avoid_: Dangerous statement, breaking change

**Refused statement**:
A SQL statement no migration plan may carry whatever its evidence, such as dropping a database or a schema Supabase owns, or any drop that cascades.
_Avoid_: Forbidden statement

**Opaque statement**:
A SQL statement whose effect the parser cannot show, such as a DO block or a call to a user function, which needs a recorded reason like a destructive one.
_Avoid_: Unknown statement

**Baseline**:
The migration version at or before which a target with no migration history already holds every change, so a first plan does not run those files again.
_Avoid_: Starting point

**Reader service**:
A pg service that logs in as the read-only, PII-free reader role the database itself enforces, through which every read runs without a prompt.
_Avoid_: Read replica, read-only connection

**Management API token**:
The owner's scoped Supabase access token, kept in the macOS Keychain, that the migrate command and the reader setup use in place of a database password.
_Avoid_: Service key, PAT
