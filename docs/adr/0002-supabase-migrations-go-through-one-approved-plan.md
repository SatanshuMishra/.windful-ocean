# Supabase migrations go through one approved plan

An autonomous run writes its migration files and an evidence file, the plan command measures every target database read-only and writes a migration plan, and the owner approves the plan once at the database gate's prompt for the apply command; the apply then changes every target in order, development first, one transaction each, with no further prompt. This replaces one prompt per database, which cost many prompts for one migration and showed commands rather than what they destroy.

Status: accepted

## Considered options

- One prompt per database command, the earlier rule: rejected because a migration across several projects cost a prompt per project and no prompt carried the reasoning behind a drop.
- Supabase's migrations endpoint: rejected because the server assigns the version and its transaction behaviour is undocumented.
- The Supabase CLI push: rejected because it needs the database password, reaches one project per command, and sends files the gate cannot read, so remote pushes are refused.
- A read-only Supabase MCP connection for reads: rejected because the gate cannot check a claude.ai connector's settings and Supabase's read-only mode still shows PII, so reads stay on the reader service.

## Consequences

- The Management API token in the macOS Keychain is readable by any process the owner runs; a token scoped to the organization and projects limits what a leak reaches.
- Databases other than Supabase projects keep one prompt per command, and destructive SQL the gate can see on them goes to the owner through the hand-over procedure.
