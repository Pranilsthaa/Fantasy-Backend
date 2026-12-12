# Database design

The [Drizzle schema](../src/db/schema.ts) exports the application tables. [Migration history](../drizzle/meta/_journal.json) defines their installation order. PostgreSQL stores timestamps with time zones for event ordering and exact numeric values for prices and points. Use the tournament’s IANA timezone for schedule display.

## Ownership and history

| Scope | Tables and relationships |
| --- | --- |
| Accounts | `users` and `auth_sessions` support [revocable sessions](authentication.md). |
| Organizers | `leagues` have owners and `league_members` for staff access. Each season is a tournament within a league. |
| Roster | `teams` and `players` are reusable profiles. `tournament_teams` and `tournament_players` define enrollment, assignment, role, price and eligibility. |
| Fixtures | `matches` belong to a tournament for new schedules. `match_players` records confirmed participants. Legacy global matches can lack a tournament. |
| Staff scoring | `cricket_scoring` holds version and correction state. `cricket_plays` records actions by match and sequence, including scorer and void history. |
| Official results | `match_stat_revisions` retains published snapshots. `match_results`, `cricket_innings` and `player_match_stats` preserve the outcome, innings and observations for a revision. |
| Fantasy configuration | `tournament_fantasy_configs` selects a published `fantasy_rule_sets` row in the same tournament. `fantasy_scoring_rules` maps metrics to weights and thresholds. |
| Entries and private groups | `fantasy_entries` is unique per tournament and user. `fantasy_group_memberships` links an entry to multiple `fantasy_leagues`. `fantasy_invitations` stores token hashes and usage limits. |
| Squads and transfers | Accepted `fantasy_squads` versions own `fantasy_squad_picks`. `fantasy_transfer_requests` stores retry responses. `fantasy_transfers` records individual replacements. |
| Fantasy results | `scoring_runs` identifies the fixture, official revision, rules and engine version. `player_match_points` and `fantasy_entry_match_points` preserve calculations and the squad used. |

## Transaction boundaries

- **Squad save.** The service shares the tournament schedule lock and locks an existing entry before checking the fixture, expected version, player set and remaining allowance. A successful save writes an accepted version and picks together with any transfer records. The unique request key is scoped to the entry.
- **Fixture start.** The schedule records `matches.started_at`. New scoring uses the latest squad with `accepted_at < started_at`. Subsequent edits cannot change an earlier fixture’s eligible picks.
- **Invite redemption.** Serialize use-count changes with membership creation. One group and entry pair can have only one membership. Group access and league staff access are independent.
- **Staff writes.** Lock the tournament and fixture before checking the scorecard version. Validate every action in a batch before insertion. [Offline retries](cricket-scoring.md) compare existing active plays at the requested sequences. Undo retains the voided action.
- **Publication.** The official revision, result, stats, fixture status and eligible fantasy job commit together. A worker claims work with a lease and checks the published revision before replacing the current calculation. Standings sum current runs only.

## Migration notes

Use `bun run db:migrate` with a direct connection to the intended database. Inspect legacy data before upgrading. Rehearse the chain in a fresh test database as described in the [README](../README.md). A later migration can depend on the intermediate schema.

| Migration | Effect |
| --- | --- |
| 0006–0009 | Authentication, league catalogue, schedules and cricket scoring |
| [0010](../drizzle/0010_tournament_scoped_fantasy.sql) | Moves fantasy ownership to the tournament, backfills group membership and invitation counts, and enforces one entry per user and tournament. Resolve conflicting legacy entries before applying. |
| [0011](../drizzle/0011_fixture_fantasy_setup.sql) | Adds the actual fixture start time and a transitional configuration flag. |
| [0012](../drizzle/0012_fixture_fantasy_squads.sql) | Preserves historical round references, carries each existing entry’s latest round squad forward at migration time, adds fixture-scoped transfer references and removes the transitional flag. |
| [0013](../drizzle/0013_match_result_margins.sql) | Adds nullable run and wicket margins. At most one can be set and only for a team win. |

Historical round rows remain for older results. New fantasy writes use fixtures. See [tournament fantasy](fantasy-system-design.md) for the API and ranking rules.
