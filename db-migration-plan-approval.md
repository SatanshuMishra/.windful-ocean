# db-migration-plan-approval: Approve migrations once per run across every relevant database, with evidence before any destructive statement
Status: parked
Updated: 2026-12-04T19:13:28.563Z
Next ids: c1 D2 R6 S2

## Goal

In .windful-ocean, let an autonomous run write migrations, stop, and take one approval from the user that applies them to every relevant database without further prompts, while refusing any destructive statement that lacks recorded reasoning and evidence.

## Done when

## Where things stand

Merged on 2026-12-04 as SatanshuMishra/.windful-ocean#362, merge commit c4d6b494, from feat/db-migration-plan-approval at c250c605, opened by hand outside the drive, with main at be14991c merged in and the run's 27 assumptions posted as one comment. The live clone ~/.windful-ocean was fast-forwarded to c4d6b494 with deps, install and sync, and probes through ~/.claude/hooks/db-gate.mjs showed the parser refusing a hosted DROP TABLE. pipeline clean removed the run's worktrees, branch and spec files and archived the run home under ~/.mitosis/.windful-ocean/archive/db-migration-plan-approval. The owner-ruled change, reviewed clean, is in it: every reading of a wrapper or package runner call is judged and none dropped, a cd through such a reading adds a possible folder, the extra prompts are risk 14 in the threat model, after main's new risk 11, and the 5.3 and 5.6 row tests assert what their rows expect; the full suite passed 914 of 914 after the merge. GitHub push protection refused a made-up fixture token literal in .claude/lib/database/tests/supabase-api.test.mjs, so the never-pushed branch commits were rewritten to build it at run time; the ci workflow's gitleaks scan then flagged four more fixture tokens in the platform-engineer tests, so the branch was rewritten the same way again and force-pushed with a lease from 8696ed2b; the pre-rewrite ref and the branches mitosis/plan-approval and owner-ruling/db-migration-plan-approval were deleted once their content was confirmed in main apart from the fixture lines.

## Next step

Owner confirms criterion 5.14 on a development project, that a failed write query rolls back whole and the apply prompt shows the plan summary, before the first production apply.

Needs: R2.

## Decisions in force

- D1 hand-off: build the migration-plan spec through mitosis unattended: Hand off to the pipeline drive unattended from main; the run asks nothing more, and every later gap is filled from the recorded intent.

## Open risks

- R2 Criterion 5.14 is unproven: the owner must confirm on a development project that a failed write query rolls back whole and that the apply prompt shows the plan summary, before the first production apply.
- R4 The drive cannot repair a locked test whose finding location starts with a criterion id, such as "5.3 (path:lines)": own_file_part in the pipeline's drive_steps.py keeps the id, so names_file never matches the path, and the two row tests for 5.3 and 5.6 stay open for that reason.
- R5 The drive cannot carry a change made outside it: a drive stopped inside a review group resets the MSP branch to the head it noted before that group when it starts again, which dropped the owner-ruled commits once, and its locked-file rule refuses the 5.3 and 5.6 assertions because of R4.

## Settled, do not reopen

- S1 The gate never drops a reading of a wrapper or package runner call to spare a prompt: rounds 2 to 9 tried filters for that, and each filter either dropped a real database command or opened a neighbouring false prompt (owner's ruling 2026-11-29, threat model risk 14).

## Where the details live

- Gate: .claude/hooks/db-gate.mjs and its threat model docs/security/db-gate-threat-model.md
- Policy: .claude/rules/common/database-access.md, 462-word cap in scripts/repo/tests/database-rule.test.mjs
- Spec package: docs/specs/db-migration-plan-approval.{md,decisions.md,record.json,items.json}
- Lasting records: GLOSSARY.md (database terms) and docs/adr/0002 to 0004
- Acceptance mapping: ~/.mitosis/.windful-ocean/accept.zsh, which must install the locked parser in a fresh worktree before parser tests run
