# Tournament fantasy

A user has one entry, one current squad and one transfer allowance per tournament. Private leagues rank the same entry against different groups of people. Each tournament has its own published rules and player pool. The [controllers and services](../src/module/leagues/fantasy) implement these flows. All fantasy routes require a bearer token.

## Organizer setup

Use `/api/leagues/:leagueId/tournaments/:tournamentId/fantasy`. Owners and active admins can make changes. Active scorers can read setup and scoring runs.

1. Register the teams and players and publish a schedule with an upcoming, unstarted fixture.
2. Read setup with `GET` on the base path. Use the supported metrics and roles to configure `PUT /rules`. Set squad and starting sizes, transfer limit, captain multiplier, scoring weights and any budget, team or role limits.
3. Use `PATCH /players` with registration IDs to update prices and eligibility. The active pool must support the configured squad. Price active players when a budget applies.
4. Use `POST /publish` to open entries. Publication freezes the rules and prices. Eligibility can still change. Repeating publication returns the open configuration.

## Participant reads and saves

Use `/api/tournaments/:tournamentId/fantasy`. The base GET returns the rule set, pool teams, entry status and nullable `editableFixture`. The server selects the earliest upcoming unstarted fixture by scheduled time and then match number. Completed and archived tournaments have no editable fixture.

| Request | Purpose |
| --- | --- |
| `GET /players` | Filter active registrations by team, role or search text. Pages contain up to 16 rows. |
| `GET /entry` | Current squad, version, budget and transfer balances |
| `GET /entry?matchId=<uuid>` | Fixture lineup and lock state. An entry created after the fixture started can have no lineup and receive 404. |
| `GET /matches/navigation?matchId=<uuid>` | Nullable previous, current and next fixtures, including teams. Without an ID the default is the entry’s latest scored fixture, then live, latest completed, editable or first scheduled fixture. |
| `PUT /entry/squad` | Save the entire pick list for the editable match |
| `GET /entry/points` | Total points, pending flags, match totals and per-pick contributions |
| `GET /standings` | Overall standings with the signed-in entry’s standing |

For a first save send `entryName`, `matchId`, `expectedVersion: 0` and `picks`. Use registration IDs as `tournamentPlayerId`. Each pick needs a unique slot and an `isStarting` flag. Select one starting captain and at most one separate starting vice-captain. For edits send the version that the draft was based on. A changed editable fixture or stale version returns 409. Reload the overview and squad before applying further edits.

Initial selection is free. Subsequent outside replacements consume transfers across the whole tournament. Changes to the starting lineup or captaincy within the same player set are free. Use a fresh UUID `requestId` for a transfer and reuse it only for an identical retry. The server can return the saved response for an existing entry and request ID. The transfer ledger remains internal. There is no transfer-history endpoint.

The actual start recorded when staff mark the fixture live determines the cutoff. A lineup uses the latest squad accepted strictly before that start. A scored match retains the squad referenced by its current points. There is no separate round setup or deadline action.

## From official result to standings

[Official publication](cricket-scoring.md) enqueues a scoring run in the same transaction for an open tournament with a published rule set and a fixture started at or after fantasy opened. Corrections reuse the previous scoring scope. No-result fixtures award zero points.

Use the organizer base path to inspect `GET /scoring-runs` (up to 50 recent runs). An owner or admin can call `POST /scoring-runs/drain` to process up to 50 pending or lease-expired runs. This checkout provides a manual drain. Polling standings only reads results.

The engine applies the published metric weights and thresholds to the official stat revision. Only starters contribute. The vice-captain inherits the multiplier if the captain did not participate. Zero points alone do not indicate absence. There are no automatic bench substitutions.

A correction leaves the current completed run visible while its replacement is pending. The worker checks the revision before switching the current run. Read `pointsPending` and match-level `recalculationPending` during processing. Overall and private standings share ranks on tied totals. `previousRank` uses today’s roster without the latest match’s points and stays null until two matches have been scored.

## Private leagues and invites

- Create or list groups through `POST /groups` and `GET /groups`. The list includes `memberCount` and `myRank`. Members and the creator can read `GET /groups/:groupId/standings`.
- The creator can create or list invitations under `/groups/:groupId/invitations` and revoke one with `DELETE /groups/:groupId/invitations/:invitationId`. Only creation returns the raw token. Share it privately.
- Redeem through `POST /api/fantasy/invitations/redeem` with `token`. A 409 with code `FANTASY_SQUAD_REQUIRED` includes the target tournament ID. Save an initial squad there and retry. Existing members do not consume another use. Group membership grants no organizer privileges.

See [database design](database-design.md) for storage, migration history and transaction boundaries.
