# db-migration-plan-approval: Approve migrations once per run across every relevant database, with evidence before any destructive statement
Status: parked
Updated: 2026-11-30T05:33:05.274Z
Next ids: c1 D2 R6 S2

## Goal

In .windful-ocean, let an autonomous run write migrations, stop, and take one approval from the user that applies them to every relevant database without further prompts, while refusing any destructive statement that lacks recorded reasoning and evidence.

## Done when

## Where things stand

The MSP branch holds the owner-ruled gate change, reviewed clean: every reading of a wrapper or package runner call is judged and none dropped, a cd through such a reading adds a possible folder, and the extra prompts are risk 13 in the threat model and listed in the run's do-not-flag file. The 5.3 and 5.6 row tests now assert what their rows expect, and the full suite passes 909 of 909.

## Next step

The drive holds the run again from round 9 validate; when its wait returns, relay its next sentence and any pull request links.

Needs: R4, R5, S1.

## Decisions in force

- D1 hand-off: build the migration-plan spec through mitosis unattended: Hand off to the pipeline drive unattended from main; the run asks nothing more, and every later gap is filled from the recorded intent.

## Open risks

- R2 Criterion 5.14 is unproven: the owner must confirm on a development project that a failed write query rolls back whole and that the apply prompt shows the plan summary, before the first production apply.
- R3 The FEATURE branch feat/db-migration-plan-approval was cut from 04ff2ac6, before #361 merged; the gate Step edits db-gate.mjs and the threat model, which #361 also changed, so the FEATURE pull request may need main merged in.
- R4 The drive cannot repair a locked test whose finding location starts with a criterion id, such as "5.3 (path:lines)": own_file_part in the pipeline's drive_steps.py keeps the id, so names_file never matches the path, and the two row tests for 5.3 and 5.6 stay open for that reason.
- R5 The restarted drive re-judges round 9's findings against 407efa2c, the head before the owner-ruled change, so it may diagnose blockers that the MSP branch already fixes or accepts, or end in a draft pull request that lists them.

## Settled, do not reopen

- S1 The gate never drops a reading of a wrapper or package runner call to spare a prompt: rounds 2 to 9 tried filters for that, and each filter either dropped a real database command or opened a neighbouring false prompt (owner's ruling 2026-11-29, threat model risk 13).

## Where the details live

- Gate: .claude/hooks/db-gate.mjs and its threat model docs/security/db-gate-threat-model.md
- Policy: .claude/rules/common/database-access.md, 462-word cap in scripts/repo/tests/database-rule.test.mjs
- Spec package: docs/specs/db-migration-plan-approval.{md,decisions.md,record.json,items.json}
- Lasting records: GLOSSARY.md (database terms) and docs/adr/0002 to 0004
- Acceptance mapping: ~/.mitosis/.windful-ocean/accept.zsh, which must install the locked parser in a fresh worktree before parser tests run
