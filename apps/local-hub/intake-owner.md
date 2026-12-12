# Local owner intake

**Draft. Do not configure this command on an operational Hub.**

Run `node apps/local-hub/intake-cli.mjs` under the same desktop owner account
that controls the private intake directory. Use `capture` with a self-note on
stdin and `prepare` with the four-field draft on stdin. Use `formalize
PRIVATE_DIR CANDIDATE_ID EXPECTED_VERSION` in the owner's terminal to review the
four fields and enter the displayed challenge. The command creates the task
and its canonical receipt. Task execution remains a separate owner action.

## Desktop setup

The owner-controlled desktop launcher must set `XPOTATO_HUB_INTAKE_ANCHOR` to
the canonical absolute path of a provisioned journal. The intake, ledger and
journal directories must be disjoint. Configure the existing owner-only OS
permissions on all three directories, including their Windows ACLs. Keep the
journal on storage that survives replacement and restore of either store.

Provision a fresh pair with both stores quiesced, before its first
formalization. Generate three independent UUIDv4 values. Persist `intakeId` as
`pairId` in the sole `singleton = 1` row of SQLite table
`intake_continuity_identity` and persist `ledgerId` as top-level
`intakeContinuityId` in the canonical JSON. Create the owner journal exclusively
with one newline-terminated JSON record with `kind: "pair"`, `intakeId`,
`ledgerId`, `restoreEpoch`, `intakePath`, `ledgerPath`, and the current
`ledgerRevision`. Preserve the identities in normal writes and backups.

Connect every desktop backup restore or other replacement entry point for
either store to `invalidateIntakeContinuityForRestore(anchorPath, restore)` in
`intake-owner.mjs`. It flushes invalidation before running the supplied restore
under the same exclusion as formalization. Keep formalization unconfigured
until these entry points and the journal location are established. If an attempt
wrote only its journal entry, an intact unchanged pair can close the entry;
the next write requires a new confirmation. If both stores committed, an exact
retry repairs the missing journal entry without creating another task. All
other partial, invalidated, or inconsistent states require reconciliation.
Interactive confirmation is not OS identity verification: the launcher and
directory access rules must restrict it to the authorized local operator.

Run `node --test apps/local-hub/intake-owner.test.mjs` with Node.js 24. The test creates its own synthetic fixture.

If an attempt is interrupted between the private reservation and the canonical
write, retry the same candidate and version from the owner terminal, after
both writer locks are available. A current journal records both reserved IDs
before writing the SQLite reservation. Recovery verifies the pair, prior
commits and exact reservation, then checks the canonical ledger has no task
or receipt evidence for either ID. Only that unused reservation is removed.
The retry requires a new confirmation; it never reuses the old challenge.
Older incomplete journals without both IDs, unverifiable state, and existing
writer locks still fail closed. Do not remove an active lock.
