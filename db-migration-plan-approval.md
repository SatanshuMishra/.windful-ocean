# db-migration-plan-approval: Approve migrations once per run across every relevant database, with evidence before any destructive statement
Status: parked
Updated: 2026-11-30T05:34:54.316Z
Next ids: c1 D2 R6 S2

## Goal

In .windful-ocean, let an autonomous run write migrations, stop, and take one approval from the user that applies them to every relevant database without further prompts, while refusing any destructive statement that lacks recorded reasoning and evidence.

## Done when

## Where things stand

The drive is stopped in round 9 validate with the MSP branch at 407efa2c. The owner-ruled change, reviewed clean, sits on the local branch owner-ruling/db-migration-plan-approval at 8fae7bf9, not pushed: every reading of a wrapper or package runner call is judged and none dropped, a cd through such a reading adds a possible folder, the extra prompts are risk 13 in the threat model, and the 5.3 and 5.6 row tests assert what their rows expect; the full suite passed 909 of 909 there.

## Next step

Owner chooses how the owner-ruled change ships: open its pull request outside the drive from owner-ruling/db-migration-plan-approval after merging main in, or fix the pipeline's R4 matcher and restore behaviour first and rerun.

Needs: R3, R4, R5, S1.

## Decisions in force

- D1 hand-off: build the migration-plan spec through mitosis unattended: Hand off to the pipeline drive unattended from main; the run asks nothing more, and every later gap is filled from the recorded intent.

## Open risks

- R2 Criterion 5.14 is unproven: the owner must confirm on a development project that a failed write query rolls back whole and that the apply prompt shows the plan summary, before the first production apply.
- R3 The FEATURE branch feat/db-migration-plan-approval was cut from 04ff2ac6, before #361 merged; the gate Step edits db-gate.mjs and the threat model, which #361 also changed, so the FEATURE pull request may need main merged in.
- R4 The drive cannot repair a locked test whose finding location starts with a criterion id, such as "5.3 (path:lines)": own_file_part in the pipeline's drive_steps.py keeps the id, so names_file never matches the path, and the two row tests for 5.3 and 5.6 stay open for that reason.
- R5 The drive cannot carry a change made outside it: a drive stopped inside a review group resets the MSP branch to the head it noted before that group when it starts again, which dropped the owner-ruled commits once, and its locked-file rule refuses the 5.3 and 5.6 assertions because of R4.

## Settled, do not reopen

- S1 The gate never drops a reading of a wrapper or package runner call to spare a prompt: rounds 2 to 9 tried filters for that, and each filter either dropped a real database command or opened a neighbouring false prompt (owner's ruling 2026-11-29, threat model risk 13).

## Where the details live

- Gate: .claude/hooks/db-gate.mjs and its threat model docs/security/db-gate-threat-model.md
- Policy: .claude/rules/common/database-access.md, 462-word cap in scripts/repo/tests/database-rule.test.mjs
- Spec package: docs/specs/db-migration-plan-approval.{md,decisions.md,record.json,items.json}
- Lasting records: GLOSSARY.md (database terms) and docs/adr/0002 to 0004
- Acceptance mapping: ~/.mitosis/.windful-ocean/accept.zsh, which must install the locked parser in a fresh worktree before parser tests run
