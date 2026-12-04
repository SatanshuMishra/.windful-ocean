# Irreversible database actions are never Claude's

Dropping a database, dropping the public schema or a schema Supabase owns, dropping owned objects or roles, any drop or truncate that cascades, resetting a remote database or a Supabase branch, and deleting or pausing a project are refused outright: no migration plan may carry them and the database gate denies them by every route it can see, whatever evidence or approval exists. These actions destroy more than any reasoning in a plan can account for, a cascade removing objects nobody measured or acknowledged, so the owner performs them by hand, and a run writes an explicit drop for each dependent instead of a cascade.

Status: accepted
