# SQL statements are classed by the Postgres parser

Every SQL statement the migration plan, the migrate command and the database gate judge is classed from the parse tree libpg-query builds with Postgres's own grammar, never by matching words, so a drop in an odd spelling or a quoted name is caught and a drop inside a comment or a string is not taken for one. It is the repository's first runtime package, pinned to one exact version and installed by the dotfiles deps command, and the gate denies SQL it must class when the parser cannot load.

Status: accepted

## Considered options

- Matching keywords with regular expressions, as the gate did for commands: rejected because comments, string literals, dollar-quoted bodies and quoted identifiers defeat it in both directions.
- A pure JavaScript SQL parser: rejected because its grammar is not Postgres's and drifts from it.
