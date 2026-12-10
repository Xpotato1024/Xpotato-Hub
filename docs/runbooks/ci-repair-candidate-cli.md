# List CI repair candidates

Use an existing, operator-owned, standalone export of a CI recorder database
in SQLite rollback-journal mode. Keep the export quiescent throughout the
command. Live databases, WAL-mode exports (even without sidecars), and exports
with `-wal`, `-shm`, or `-journal` sidecars are unsupported.

```text
xpotato-hub.exe list-ci-repair-candidates <export path> [limit]
```

To run the command from source, use this form from the repository root.

```text
node apps/local-hub/list-ci-repair-candidates.mjs <export path> [limit]
```

The export must be a regular file of at most 256 MiB. This cap bounds the
amount of data copied into temporary storage per invocation. The command
checks for obvious source changes while copying, opens only its private
temporary copy with SQLite, and removes that copy before returning.

The optional limit defaults to 50. Use a whole number from 1 to 100.

The output comes from previously recorded snapshots. It does not show current
CI status or establish authorization to make repairs. The command does not
connect to a CI service or perform repairs.
