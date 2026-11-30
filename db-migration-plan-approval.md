# db-migration-plan-approval: Approve migrations once per run across every relevant database, with evidence before any destructive statement
Status: parked
Updated: 2026-11-30T04:08:13.525Z
Next ids: c1 D2 R5 S1

## Goal

In .windful-ocean, let an autonomous run write migrations, stop, and take one approval from the user that applies them to every relevant database without further prompts, while refusing any destructive statement that lacks recorded reasoning and evidence.

## Done when

## Where things stand

The drive was stopped at the owner's request on 2026-11-30 in round 9 validate. Round 1's 14 blockers were fixed; rounds 2 to 9 looped on one defect family, the gate's reading of commands run through package runners and wrappers, plus two locked-test blockers (rows 5.3 and 5.6) the drive cannot repair.

## Next step

Owner decides how the gate treats a runner call it cannot read with certainty (recommended: ask, logged as an accepted risk in section 6 of the gate's threat model); then reduce the runner reading to that one rule, add the three missing assertions to the 5.3 and 5.6 row tests, and run pipeline drive start.

Needs: R4.

## Decisions in force

- D1 hand-off: build the migration-plan spec through mitosis unattended: Hand off to the pipeline drive unattended from main; the run asks nothing more, and every later gap is filled from the recorded intent.

## Open risks

- R2 Criterion 5.14 is unproven: the owner must confirm on a development project that a failed write query rolls back whole and that the apply prompt shows the plan summary, before the first production apply.
- R3 The FEATURE branch feat/db-migration-plan-approval was cut from 04ff2ac6, before #361 merged; the gate Step edits db-gate.mjs and the threat model, which #361 also changed, so the FEATURE pull request may need main merged in.
- R4 The drive cannot repair a locked test whose finding location starts with a criterion id, such as "5.3 (path:lines)": own_file_part in the pipeline's drive_steps.py keeps the id, so names_file never matches the path, and the two row tests for 5.3 and 5.6 stay open for that reason.

## Settled, do not reopen

## Where the details live

- Gate: .claude/hooks/db-gate.mjs and its threat model docs/security/db-gate-threat-model.md
- Policy: .claude/rules/common/database-access.md, 462-word cap in scripts/repo/tests/database-rule.test.mjs
- Spec package: docs/specs/db-migration-plan-approval.{md,decisions.md,record.json,items.json}
- Lasting records: GLOSSARY.md (database terms) and docs/adr/0002 to 0004
- Acceptance mapping: ~/.mitosis/.windful-ocean/accept.zsh, which must install the locked parser in a fresh worktree before parser tests run
