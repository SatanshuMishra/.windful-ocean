# db-migration-plan-approval: Approve migrations once per run across every relevant database, with evidence before any destructive statement
Status: active
Updated: 2026-11-29T23:28:43.952Z
Next ids: c1 D2 R4 S1

## Goal

In .windful-ocean, let an autonomous run write migrations, stop, and take one approval from the user that applies them to every relevant database without further prompts, while refusing any destructive statement that lacks recorded reasoning and evidence.

## Done when

## Where things stand

The pipeline drive holds the run on FEATURE branch feat/db-migration-plan-approval; the spec package is handed off with one review round applied.

## Next step

Wait for pipeline drive wait to return, then relay its next sentence and any pull request links to the owner.

## Decisions in force

- D1 hand-off: build the migration-plan spec through mitosis unattended: Hand off to the pipeline drive unattended from main; the run asks nothing more, and every later gap is filled from the recorded intent.

## Open risks

- R2 Criterion 5.14 is unproven: the owner must confirm on a development project that a failed write query rolls back whole and that the apply prompt shows the plan summary, before the first production apply.
- R3 The FEATURE branch feat/db-migration-plan-approval was cut from 04ff2ac6, before #361 merged; the gate Step edits db-gate.mjs and the threat model, which #361 also changed, so the FEATURE pull request may need main merged in.

## Settled, do not reopen

## Where the details live

- Depends on: SatanshuMishra/.windful-ocean#361 (Supabase MCP change tools ask), open at the interview's start
- Gate: .claude/hooks/db-gate.mjs and its threat model docs/security/db-gate-threat-model.md
- Policy: .claude/rules/common/database-access.md, 462-word cap in scripts/repo/tests/database-rule.test.mjs
- Spec package: docs/specs/db-migration-plan-approval.{md,decisions.md,record.json,items.json}
- Lasting records: GLOSSARY.md (database terms) and docs/adr/0002 to 0004
- Acceptance mapping: ~/.mitosis/.windful-ocean/accept.zsh, which must install the locked parser in a fresh worktree before parser tests run
