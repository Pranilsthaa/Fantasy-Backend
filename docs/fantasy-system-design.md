# Fantasy system design

> This document describes the original round-based design. Organizer setup now uses the published schedule. Staff marking a fixture live sets its fantasy cutoff, regardless of its scheduled start. The redesign's checkpoint 2 covers squad saves, transfers, and points.

Status: proposed for review.

## Product model

A tournament owns its player pool, fixtures, rounds, and fantasy competition rules. Each user has one entry and one season-wide transfer allowance per tournament. A private fantasy group ranks a subset of those entries. A user can join several groups without rebuilding their squad. Group creators manage invites. Tournament owners and active admins control fantasy availability and rules.

For the first release, use one published ruleset per tournament and the same points in every group. Rules stay configurable by tournament, including squad and starting sizes, optional budgets, position and team limits, captain multiplier, and scoring weights. Cricket supplies the initial stat catalogue. The points calculator reads sport-scoped stat definitions so new sports can supply their own metrics. Per-group scoring rules would require their own scoring configuration and aggregation design.

## System flow

```mermaid
flowchart LR
  A[Organizer configures fantasy] --> B[Tournament rules, prices and round deadlines]
  B --> C[User saves a tournament entry and squad]
  C --> D[Round locks its squad snapshot]
  C --> E[Private group membership links to entry]
  F[Official match statistics revision] --> G[Scoring job]
  D --> G
  B --> G
  G --> H[Player and entry match points]
  H --> I[Tournament and private group leaderboards]
  E --> I
```

### Setup and launch

- The organizer chooses eligible registrations, prices where a budget applies, scoring metrics and weights, and round deadlines. The current fixture creation flow allows unassigned matches. Add a staff round-assignment control and require each fantasy-scoring fixture to have a round before it can count toward fantasy.
- Validate a viable player pool, sufficient priced players for budgeted leagues, supported role and metric definitions, increasing round deadlines, and deadlines at or before the earliest assigned fixture start. Publish the ruleset and open entries explicitly. Publishing a match schedule alone does not open fantasy.
- Freeze the published ruleset and prices for the first release when entries open. Freeze round assignments and deadlines at lock, with audited exception handling deferred. Schedule edits must respect an existing round deadline. Scorecards and published results continue to work for fixtures outside fantasy rounds.

### Entries, squads and transfers

- The first valid save creates the entry and its initial squad. Each editable round uses the previous saved squad as the starting point. Carry forward an unchanged squad into later rounds. Persist an immutable scoring snapshot for each round, including its source squad when carried forward. If materialized on demand, derive it only from eligible saves made before the deadline.
- Validate ownership, active player eligibility, unique picks, squad and starter counts, role/team limits, budget, distinct captain and optional vice-captain, and the season transfer allowance on the server. Use database time after acquiring locks and reject edits at or after the deadline. Serialize writes for the same entry. Version editable saves so stale clients can reload.
- Store transfer operations atomically with the new squad and give them an idempotency key. For one swap per request, the existing per-entry request ID suffices. If several swaps are submitted together, add a transfer request record with multiple ledger rows and store the completed response for safe retries. Compare with the previously saved squad so retries and captain-only changes do not spend a transfer. Use decimal arithmetic for prices and points.
- Proposed late entry policy: allow entry before the deadline of the next open round. Award points from that round forward, with no retroactive points. Treat the first valid squad as the initial selection regardless of entry date.

### Groups and invitations

- Use a private group roster with one membership per entry. Group creation can include owner membership in one transaction. Use the existing hashed invite token design with expiry, revocation and maximum uses. Issue the raw token when creating the link. Keep it out of server logs. An invite can carry the user through sign-in or entry creation.
- Redeem under an invite row lock. Validate scope, expiry, capacity and any email restriction. An existing membership returns success without consuming another use. Private group member lists and rankings require group membership. Joining a group does not grant organizer access.

### Scoring and corrections

- Extend the official scorecard publication transaction to enqueue scoring for eligible round-assigned fixtures. Use the existing pending scoring-run table as a durable queue with claim/lease and retry metadata. Run it through a separate worker or a scheduled drain, depending on deployment. The scorer receives confirmation when the official result commits. Fantasy can display points pending until the worker completes.
- Read the published revision's player statistics, immutable ruleset and round snapshots. Generate base player points and rule breakdowns, then calculate each eligible entry's total from starters and captain rules. Proposed defaults: no automatic bench substitutions, vice-captain inherits the multiplier only if the captain did not participate in that fixture, and no-result fixtures award zero points. Use recorded participation rather than nonzero stats. Confirm that the current scorer's lineup and scoring data can represent participation for every supported metric and match situation.
- Jobs are unique per tournament, match, revision, ruleset and engine version. A worker calculates privately, then in one transaction confirms the source revision is still current, persists points, and switches the current run. An outdated worker cannot replace a newer revision. Retries do not add points twice. If a correction is published, readers keep the previous points while showing recalculation pending, then read the replacement run after commit.
- Initially derive standings from current completed entry-match points using SQL sums. Filter by active group membership for private rankings. Proposed tie policy: equal totals share rank. Use entry ID only for stable ordering and pagination. Compare unrounded totals and round consistently for presentation.

## Database changes

The existing schema in `src/db/fantasy.ts` supports versioned rules, round squad picks, invite tokens, transfer history and revision-aware points. Its entry and scoring ownership currently depend on `fantasy_league_id`. That conflicts with showing the same tournament entry in more than one private group.

| Tables | Proposed change |
| --- | --- |
| `tournaments`, `fantasy_rule_sets` | Add a tournament-scoped fantasy configuration containing availability and the published ruleset reference with a same-tournament FK. Make budget nullable for unbudgeted scoring and specify which limits are optional. Validate rule changes before publication. |
| `tournament_rounds`, `matches`, `tournament_players` | Reuse rounds, fixture round FK and registration prices. Add round management and launch validation. Keep registration prices nullable and require prices for the eligible pool only when the ruleset has a budget. Allow nullable pick prices for unbudgeted entries so zero and unpriced remain distinct. |
| `fantasy_entries` | Make `(tournament_id, user_id)` unique. Move group and invitation references to membership records. Keep entry name and activity at tournament scope. |
| `fantasy_leagues`, `fantasy_invitations` | Reuse `fantasy_leagues` as private groups and remove its ruleset ownership once scoring is tournament-scoped. Add `fantasy_group_memberships` with same-tournament FKs to group and entry, optional invite provenance and one membership per group and entry. Track redemption durably so leaving a group does not restore an invite use. |
| `fantasy_squads`, `fantasy_squad_picks`, `fantasy_transfers` | Remove group IDs from squad and transfer scope and rebuild composite constraints around entry, tournament and round. Retain one snapshot per entry and round and the existing pick uniqueness and captain constraints. Add an editable version and record the carry-forward source if snapshots are materialized lazily. Define nullable price fields for transfers in unbudgeted tournaments. |
| `scoring_runs`, `player_match_points`, `fantasy_entry_match_points` | Scope calculations and current-run uniqueness to tournament and match. Rebuild entry points FKs to tie the run to a squad from the same round and tournament. Add lease, retry and superseded-job handling. Keep stat revisions and historical points. Index current-run lookups, group membership by group and entry, and entry points by tournament and entry. |

## API and app boundaries

- **Organizer API** publishes fantasy settings and rules, manages rounds, assigns fixtures, sets player eligibility and prices, and reads scoring job status. Reuse current league authorization checks.
- **Participant API** reads fantasy availability, eligible player pool, entry, editable round and rules. It saves a squad with expected version, records transfers with idempotency, and returns points and a breakdown. Use existing signed-in auth. The server is authoritative for deadlines and remaining budget/transfers.
- **Group API** creates a private group, creates/revokes invitations, joins from an invite, and reads paginated group standings. Keep group membership authorization distinct from match-management staff permissions.
- **App** replaces sample points and players with server state in the existing Fantasy and My squad screens. Show open, locked and points-pending states. Keep Matches and the spectator scorecard focused on real fixtures. Use TanStack Query keys scoped to tournament and account for entry data, and to group for private standings.

## Migration and verification checkpoints

1. **Inventory and schema.** Check row counts and dependency paths for existing fantasy data before changing constraints. Backfill tournament entries and group memberships when data exists. If one user has multiple entries for one tournament, identify conflicting squads, transfer ledgers and results and agree on a merge policy before enforcing uniqueness. Preserve IDs where possible and reconcile child rows before removing old FKs. Rehearse clean install and upgrade on isolated PostgreSQL or a disposable Neon branch using a direct connection. Validate row counts and cross-tournament constraints. No migration has been applied as part of this design.
2. **Organizer setup and round lock.** Ship configurable rules, eligible pool, deadlines and fixture assignment. Verify that match management and public scorecards still work for fixtures outside fantasy. Test deadline boundary and concurrent saves.
3. **Entries and squads.** Replace the sample picker with the actual player pool, validate edits, and implement transfer balances and carry-forward snapshots. Verify that late entries and two simultaneous transfers cannot alter locked history or exceed the allowance.
4. **Points pipeline.** Wire official publication to scoring and show real points and breakdowns. Verify repeated delivery of scoring jobs, worker recovery, abandoned fixtures, and a correction arriving while the earlier revision is scoring.
5. **Private groups.** Ship invites, membership and group standings. Verify concurrent redemption, authentication and admission flow, and that one entry appears with identical points in two groups.

Before checkpoint 1 locks the design, confirm the late-entry policy, participation and vice-captain behavior, no-result points, and the initial cricket rules and limits. The design assumes one scoring policy for all private groups within a tournament.
