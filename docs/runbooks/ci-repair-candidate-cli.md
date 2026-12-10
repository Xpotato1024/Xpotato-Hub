# List CI repair candidates

Use the built executable with an existing CI recorder database.

```text
xpotato-hub.exe list-ci-repair-candidates <existing CI recorder db path> [limit]
```

To run the command from source, use this form from the repository root.

```text
node apps/local-hub/list-ci-repair-candidates.mjs <existing CI recorder db path> [limit]
```

The optional limit defaults to 50. Use a whole number from 1 to 100.

The output comes from previously recorded snapshots. It does not show current
CI status or establish authorization to make repairs. The command does not
connect to a CI service or perform repairs.
