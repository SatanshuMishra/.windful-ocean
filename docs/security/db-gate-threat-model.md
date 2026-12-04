# Database gate threat model

Status: written 2026-10-15 with the gate. It governs changes to the gate the way `docs/security/bash-gate-threat-model.md` governs the Bash gate.

## 1. Scope

The gate is `.claude/hooks/db-gate.mjs`, a Node `PreToolUse` hook on every Bash and MCP call, with its tests in `.claude/hooks/tests/db-gate.test.mjs`, `.claude/hooks/tests/db-gate-plan.test.mjs` and `.claude/skills/platform-engineer/tests/migrate-gate.test.mjs`. Its synchronous `judge` gives every decision that needs no parser, and the unattended-run hook reads it; its asynchronous `review`, which the hook's main module awaits, combines judge's decision with the plan path, SQL classification, outright refusals and token protection, deny over ask over pass, loading the SQL classifier and plan rules from `.claude/lib/database/` only when a call needs them. The policy it enforces is `~/.claude/rules/common/database-access.md`. The Bash gate (G1, G3) never asks; this gate owns every database decision.

## 2. Assurance level

Defense in depth, not a security boundary. The database's grants are the boundary for reads: the reader role sees no PII column and cannot write. The gate decides which commands reach a live database without a human: `ask` raises a permission prompt even in bypassPermissions mode and is refused in `claude -p`; `deny` is never approvable.

## 3. Adversary model

In scope: a mistaken agent, an overreaching agent, and a prompt-injected agent that launders a change through a wrapper, a chain, a package script or a make-style target. Out of scope: the machine owner, who holds a shell outside Claude Code.

## 4. Goals

| ID | Statement | Control |
|---|---|---|
| DG1 | Every database change asks. | Per-segment command-word matching after wrapper removal, where a wrapper or package runner is judged under every reading its options leave open and no reading is dropped to spare a prompt (risk 14): database clients, restores, migration apply verbs, remote or unknown Supabase and Railway commands, package scripts, make-style targets, Railway MCP change tools, SQL-named MCP tools, Supabase MCP project, branch, deploy and storage change tools on any server, every unlisted tool on a server named Supabase, and in `judge` any command naming `migrate.mjs` with `apply`, or `reader-setup.mjs` with `--via-management-api`, so an unattended run is refused the apply and the reader setup. `review` follows the same package scripts `judge` reads. |
| DG2 | Database credentials deny. | pg password and service files, `PGPASSFILE`, `PGSERVICEFILE` and `PGSYSCONFDIR` anywhere in the command, `railway variables` without a set, Railway credential MCP tools. |
| DG3 | Reader reads pass with no prompt. | A `<database>-reader` service the user's service file maps to `claude_reader`, no other connection setting or PG variable, and all SQL visible, free of read-only overrides and limited to allowlisted psql meta-commands. |
| DG4 | Faults deny. | Unparsable input, a malformed payload or a thrown error denies with a reason beginning `database gate fault`; so does SQL the gate must class when the parser cannot load, naming `node scripts/dotfiles/cli.mjs deps`; the script always exits 0. |
| DG5 | A Supabase migration reaches a project only through one approved plan. | The plan path: `node ~/.claude/skills/platform-engineer/scripts/migrate.mjs apply --plan <absolute file> --sha256 <digest>`, optionally ending `--profile <name>`, or the same with the home folder written out, as the whole command with no assignment, export, node option, wrapper or other command, while the gate's own environment holds no `NODE_OPTIONS`, asks once with the plan summary when the plan's digest matches and `validatePlan` passes, and denies naming the defect when the plan is missing, changed or invalid. Every other apply, from another copy, run directly, through bun, deno or env, or with anything before or beside it, denies. The installed plan command keeps judge's decision; a plan from another copy asks. `validatePlan` requires a measurement for every destructive statement on every target, a reader service ending in `-reader` and a verification that is one SELECT, and the summary prints every field on its own line; the apply refuses a plan whose seal, an HMAC under the Management API token the plan command writes, does not match, so measurements the agent wrote are never applied. |
| DG6 | Irreversible Supabase actions are never Claude's. | Outright refusals: the `reset_branch` and `pause_project` MCP tools on any server, `supabase projects delete`, and `supabase db reset` with `--linked` or a non-loopback `--db-url` deny whatever approval exists; `supabase db push` without `--local` or a loopback `--db-url`, and `supabase migration up` with `--linked` or a non-loopback `--db-url`, deny pointing at the plan path. |
| DG7 | Destructive SQL the gate can read never runs outside the plan path. | SQL classification by the Postgres parser: the first string of `query`, `sql` or `statement` in an SQL tool's input, and the `-c` texts and readable `-f` files of a psql command whose target is not explicitly local, deny when a statement is destructive or refused, naming its kind and objects and pointing at the plan path for a Supabase project and the hand-over procedure for any other database; plain, unparseable or absent SQL keeps judge's decision. |
| DG8 | The Supabase management token stays out of the transcript. | Token print refusal: `security find-generic-password` or `find-internet-password` with `-w` or `-g` for the `claude-supabase-management` service or no service, `security dump-keychain`, and `security add-generic-password` for that service deny; other services and reads that print nothing keep judge's decision. |

## 5. Non-goals

- Full shell parsing and every equivalent spelling of a command, for the reasons of the Bash gate's non-goals 2 and 3: no parser has full bash fidelity, and a denylist cannot enumerate an open-ended category.
- sqlite files and other local single-file databases.
- Invoking deployed HTTP functions, such as an edge function called with curl.
- A local target the command does not name, such as a migration tool reading a local URL from a config file; such commands ask.

## 6. Accepted residual risks

| # | Risk |
|---|---|
| 1 | Quote insertion and variable indirection evade command-word matching. |
| 2 | A script or Makefile body the gate cannot read runs unexamined; only `package.json` scripts are read, three levels deep. |
| 3 | A loopback port forwarded to a live database, through an ssh or proxy tunnel, passes as a local target. |
| 4 | A docker context or `DOCKER_HOST` pointing at a remote engine makes `docker exec` reach a remote database. |
| 5 | A missing or unloadable gate file lets every call through, because Node hooks here are registered without `\|\| exit 2` (the lesson recorded in `docs/security/dotfiles-usability.md`). |
| 6 | Approval fatigue: a user who approves every prompt approves the change too. |
| 7 | The interactive prompt has been observed only through `claude -p`, not yet in the desktop app. |
| 8 | A migration against a local disposable database asks like any other, by non-goal 4, so an unattended session, where no one can answer, is refused it: a project whose test setup runs a migration tool on the host cannot set up its database there. What passes is `docker exec` into the container, and `prisma` with an inline loopback `DATABASE_URL`. Logged 2026-11-15. |
| 9 | The policy takes one approval per database, and the gate asks once per command: a command that changes two databases, chained or looped, raises one prompt for both. The policy's one-database-per-command line and the prompt's reason text keep them apart, not the gate. Logged 2026-11-26. |
| 10 | An SQL-named MCP tool asks on every call, a read included, because the gate cannot see which role the tool connects as. A database with no reader service, or one whose reader host the network cannot reach, prompts on every read; the policy sends reads to the reader service and the platform-engineer `reader-setup.mjs` script creates one. Logged 2026-11-28. |
| 11 | A claude.ai connector is named by an opaque id, so the gate recognises its Supabase tools by name alone: the listed change tools ask on every server, and `create_project` or `create_branch` asks only with a Supabase project ref or cost confirmation in its input. A Supabase change tool added after the list, on a server whose name does not say Supabase, passes until it is listed. Logged 2026-11-29. |
| 12 | The Management API token in the macOS Keychain is readable by any process the owner runs, including a renamed copy of the migrate command or a script the gate cannot see, which extends risk 2; a token scoped to the organization and its projects limits what a leak reaches. Logged 2026-11-29. |
| 13 | A Bash command can rewrite the installed migrate command, the database modules or the gate itself in the live clone, so the plan summary the gate shows could be made to lie; the gate is defence in depth, not a security boundary. Logged 2026-11-29. |
| 14 | A command started through a wrapper or package runner, such as `npx`, `npm exec`, `pnpm exec`, `pnpm dlx`, `bun x`, `uv run`, `xargs`, `time`, `timeout`, `env-cmd` or `dotenv`, is judged under every reading its options leave open: a word that may be an option's value is also judged as the command, and a call option's shell text is judged both as shell text and as a command word, by item 2 of section 7. So a harmless call asks when one of those readings names a database tool, such as `npx -c 'ls bin/psql'`, whose shell text read as one command word ends in `psql`, or `npm exec -p supabase supabase status`, where npm reads `-p` as `--parseable`; an unattended run is refused it. A finding that such a spelling asks, or that a read-only command spelled this way prompts, is this risk and non-goal 1, not a defect: making the gate read each runner's option grammar exactly is the open-ended enumeration non-goal 1 declines, and every attempt to drop a reading to spare a prompt also dropped a real database command. Logged 2026-11-29. |

## 7. Definition of done

For any change to this gate, all four must hold:

1. Closes DG1 to DG4 against normal and mildly obfuscated phrasing.
2. Uncertainty fails toward `ask` for a change and `deny` for a fault, never toward silence.
3. Covered by the corpora in `.claude/hooks/tests/db-gate.test.mjs`, including the read corpora that must pass untouched.
4. A finding against a stated non-goal is logged in section 6, not fixed.
