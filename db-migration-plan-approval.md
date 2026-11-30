# db-migration-plan-approval: Approve migrations once per run across every relevant database, with evidence before any destructive statement
Status: parked
Updated: 2026-11-30T05:29:50.319Z
Next ids: c1 D2 R5 S2

## Goal

In .windful-ocean, let an autonomous run write migrations, stop, and take one approval from the user that applies them to every relevant database without further prompts, while refusing any destructive statement that lacks recorded reasoning and evidence.

## Done when

## Where things stand

The drive is stopped in round 9 validate. The MSP worktree holds an uncommitted change under security review: the gate judges every reading of a wrapper or package runner call and drops none, the threat model logs the resulting extra prompts as risk 13, the run's do-not-flag file lists the two over-prompt kinds, and the 5.3 and 5.6 row tests gain the assertions they lacked, and the gate judges later commands under every folder a possible reading may have moved to, closing a CRITICAL the security review found; the full suite passes 909 of 909 and the fix awaits a scoped re-check.

## Next step

When the security re-check of the folder fix returns clean, commit the MSP worktree's change with an explicit pathspec, then run pipeline drive start and pipeline drive wait in the background.

Needs: R4, S1.

## Decisions in force

- D1 hand-off: build the migration-plan spec through mitosis unattended: Hand off to the pipeline drive unattended from main; the run asks nothing more, and every later gap is filled from the recorded intent.

## Open risks

- R2 Criterion 5.14 is unproven: the owner must confirm on a development project that a failed write query rolls back whole and that the apply prompt shows the plan summary, before the first production apply.
- R3 The FEATURE branch feat/db-migration-plan-approval was cut from 04ff2ac6, before #361 merged; the gate Step edits db-gate.mjs and the threat model, which #361 also changed, so the FEATURE pull request may need main merged in.
- R4 The drive cannot repair a locked test whose finding location starts with a criterion id, such as "5.3 (path:lines)": own_file_part in the pipeline's drive_steps.py keeps the id, so names_file never matches the path, and the two row tests for 5.3 and 5.6 stay open for that reason.

## Settled, do not reopen

- S1 The gate never drops a reading of a wrapper or package runner call to spare a prompt: rounds 2 to 9 tried filters for that, and each filter either dropped a real database command or opened a neighbouring false prompt (owner's ruling 2026-11-29, threat model risk 13).

## Where the details live

- Gate: .claude/hooks/db-gate.mjs and its threat model docs/security/db-gate-threat-model.md
- Policy: .claude/rules/common/database-access.md, 462-word cap in scripts/repo/tests/database-rule.test.mjs
- Spec package: docs/specs/db-migration-plan-approval.{md,decisions.md,record.json,items.json}
- Lasting records: GLOSSARY.md (database terms) and docs/adr/0002 to 0004
- Acceptance mapping: ~/.mitosis/.windful-ocean/accept.zsh, which must install the locked parser in a fresh worktree before parser tests run
