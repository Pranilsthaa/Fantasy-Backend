# Project memory

Reviewed 2026-12-12 (Asia/Kathmandu).

## Current implementation

- [Setup and public routes](README.md) cover the NestJS service and migrations through `0013_match_result_margins`. Public schedules support status and order, official innings and win margins.
- [Tournament fantasy](docs/fantasy-system-design.md) uses shared tournament entries, fixture start cutoffs, versioned squads, match navigation and private league ranks. Transfers are recorded internally. The history endpoint was removed.
- [Staff scoring](docs/cricket-scoring.md) supports atomic batches and optional `allowReplay` confirmation at the exact end version for the same scorer and actions. Eligible official results enqueue fantasy work. The organizer drain processes up to 50 runs.
- [Database design](docs/database-design.md) explains legacy round data and the migration to fixture-based saves. Use the current guides for behavior. The checkpoint history below records older designs and past verification runs.

## Product requirements confirmed by the user

A local-league fantasy platform inspired by FPL. Organizers create leagues and
run tournaments, register real teams and players, publish schedules, invite
fantasy managers, and enter match statistics. Those statistics power fantasy
points and tournament analytics. Cricket is the first sport; keep extensions to
other sports possible. Squads persist across fixtures. The transfer allowance applies to the whole tournament. Squad size, budget, transfer allowance and scoring weights are configurable.

## Historical checkpoints

## Completed baseline

The Express app was converted to NestJS in commit `cc03d73`. Bun, Drizzle and
PostgreSQL remain. Root, player and match routes preserve their existing public
contracts. Nest owns the application pool lifecycle. Eight HTTP regression tests,
TypeScript checking, build, and compiled startup passed during that migration.
The HTTP tests mock the database; they are not evidence of SQL correctness.

## Initial work and checkpoints

1. Requirements and baseline inspection: complete. Applied local
   `nestjs-architecture-principles` and `nestjs-features-performance` skills,
   plus newly installed Neon / neon-postgres guidance. Preserve the user's
   untracked `.agents/`, `skills-lock.json` and deleted Cursor rule.
2. Database design: complete; see `docs/database-design.md` (entity table,
   Mermaid relationship diagram, ownership, SQL vs application invariants).
3. Drizzle schema: complete, **28 tables** (including auth sessions). New files: `src/db/tournaments.ts`,
   `statistics.ts`, `fantasy.ts`; legacy schemas remain compatible. Reviewed
   migrations `0004_curved_hulk.sql`, `0005_parched_hannibal_king.sql` and
   auth migration `0006_lively_dorian_gray.sql` applied.
4. Neon configuration and environment wiring: complete (details below).
5. Verification: complete. **41 auth/API tests + 15 real PostgreSQL tests pass**;
   `npm run build`, `bun run typecheck`, schema drift check, compiled runtime
   smoke check and `git diff --check` pass. See `docs/verification.md` for output.
6. JWT authentication: implemented and verified; see checkpoint below.
7. League/fantasy feature workflows: next checkpoint.

## Neon setup progress

- Account and deployment identifiers are intentionally omitted. Resolve the
  current target through private local Neon configuration.
- Requested service: PostgreSQL only. Database service configuration is deployed;
  this does not host the Nest HTTP server.
- Global Neon CLI installed. Requested `neon init` completed; browser login
  succeeded. `neon deploy` reported the existing Postgres service matches policy
  and pulled five variables into ignored `.env.local`.
- Runtime uses pooled `DATABASE_URL`; migrations use direct
  `DATABASE_URL_UNPOOLED`. Explicit process variables override local dotenv files.
  Neon TLS is explicitly `verify-full`. Shared application pool: max 5,
  connect timeout 15s, idle timeout 30s, query/statement deadlines and idle error
  handling; Nest closes its pool on shutdown.
- Read-only production preflight found an empty database. Full migration chain
  rehearsed on an isolated, expiring test branch, including legacy rows,
  before applying to production. Production local credentials were never switched.
- Test fixtures cleaned up. Private temporary verification credentials removed.
  Production smoke wrote no data; player/match lists correctly returned empty.
- `GET /health/database` executes a real SQL query and returns generic 200/503.
- `npm run verify:runtime` tests the compiled server and actual database. Live
  integration tests require explicit `TEST_DATABASE_URL` and a
  `TEST_NEON_BRANCH` beginning `schema-check-`; never use production as fallback.
- Keep this memory free of credentials, connection-string values, account IDs,
  project IDs, endpoint hostnames and deployment-specific branch identifiers.
  Environment variable names and configuration filenames are safe to document.

## Architecture decisions

Keep a modular monolith. Tournament management owns real competition data;
statistics owns published revisions; fantasy owns entries/squads/transfers;
scoring owns reproducible derived points. Authentication/authorization belongs
in application guards/services, with database keys/checks protecting integrity.
A user can both organize and play; organizer/scorer permissions are scoped to a
league, independently of the existing global user role.

Use round snapshots and immutable published statistics/rule versions so that a
correction can be recomputed without double counting or changing historic squad
selection. Point totals/ranks are derived data, not independent sources of truth.
Keep legacy endpoints and rows working during the schema expansion.

## Decisions still needed before feature APIs

Exact scoring, squad/starting lineup size, budget, per-team/role limits, number
of tournament-wide transfers, captain/vice captain behavior, postponement rules,
late joining and invitation delivery. The schema should support configuration;
those application workflows and the points engine are outside this schema-first
checkpoint and must not be represented as implemented.

## Known boundaries and upgrade notes

Scoring rows and exact-decimal joins are verified, but no automated points engine
or fantasy feature APIs have been built. Deadline, budget, roster/role counts,
tournament transfer cap, immutable published history and scorer permissions need
the application transactions described in the design. Database constraints alone
do not enforce those aggregate policies. Existing list endpoints are still global
compatibility reads; tenant-scoped authenticated reads are required for launch.
Existing globally unique team codes/names and cricket roles remain a legacy
compatibility boundary for a later identity/API migration. Original migration 0003
needs a data mapping for databases containing long-name roles; this target was
empty, and the upgrade rehearsal's legacy rows used the current BAT/BWL roles.
No remaining verification failures. No seed data was added to production.

## JWT authentication checkpoint

Implemented on 2026-11-16 over the existing users table. No second identity
provider or Neon Auth service was enabled. See `docs/authentication.md`.

- Routes: `POST /api/auth/register`, `/login`, `/refresh`, `/logout`;
  `GET /api/auth/me` (all under `/api/auth`).
- Argon2id passwords; normalized email/username; case-insensitive unique indexes;
  signup always creates the regular user role. Strict DTO validation rejects
  unexpected fields and role injection. Password hashes never appear in profiles.
- Fifteen-minute HS256 access JWTs with fixed issuer/audience, access purpose,
  user/session IDs and unique token ID. Signature, timing and claims are verified.
- Seven-day absolute sessions. Only refresh-token hashes are persisted. Refresh
  rotation is atomic, rejects reuse/concurrent losers and does not extend expiry.
  Logout revokes the current session immediately, including its access JWTs.
- Global guard defaults new routes to authenticated. Existing root, health,
  player list and match list routes are explicitly public. Future league writes
  still require ownership/membership authorization in application services.
- Auth endpoints have per-IP/route throttling and no-store responses. Rate-limit
  storage is local to one instance; shared storage is needed for multiple replicas.
- `JWT_SECRET` is required and validated at startup. `bun run auth:setup` creates
  a strong local value only when missing, without printing or replacing it.
  Keep the value exclusively in ignored environment files/deployment secrets.
- Migration `0006_lively_dorian_gray.sql` adds sessions and identity indexes.
  It was rehearsed on the isolated test branch and applied to the application
  database. The live preflight found zero duplicate email/username groups.
- Verification: **41 auth/API tests + 15 real PostgreSQL integration tests pass**.
  Live auth tests use an isolated branch and remove their accounts/sessions.
  Build and TypeScript checks pass. Production runtime verification is recorded
  in `docs/verification.md`. No secrets or deployment identifiers belong here.
- The TypeScript config was aligned with the declared TypeScript 5 dependency by
  removing a TypeScript-6-only deprecation setting.
- Not implemented: email verification, password recovery/change, MFA, social
  login, token-family replay revocation and all-device logout. Clients must
  serialize refresh/logout and retain the latest refresh credential. Matching
  an email alone must not authorize invitation claims before verification exists.

## Swagger documentation checkpoint

- Swagger UI: `/api/docs`; OpenAPI JSON: `/api/docs-json`.
- NestJS 11-compatible Swagger package. Setup is in
  `src/documentation/swagger.ts`, called by `src/main.ts`.
- Documented all nine existing API operations with tags, request/response models,
  validation constraints, status codes, rate limits and JWT bearer authorization.
- Explicit property/body/response metadata supports Bun source mode and the
  compiled app. No real credentials or internal persistence fields are in schemas.
- UI/spec are public; protected API operations retain the JWT guard. Users enter
  an access token through Authorize; authorization is not persisted on reload.
- Documentation tests verify UI/assets, schemas, all operation paths, bearer
  requirements and private-field exclusion. Schema additions need no DB migration.
- See README for access instructions and `docs/verification.md` for final checks.
- Verification: 46 Swagger/auth/API tests pass, along with build, typecheck and
  compiled runtime documentation checks. No live data was written.
- Compatible Express dependency patch constraints clear the install audit's high
  and critical findings. Four moderate Drizzle development-tooling findings remain;
  a suggested major-version change was left for separate review.

## Post-login checkpoint 1 — completed 2026-11-17

User confirmed: any signed-in user can create a cricket league; only the owner
assigns/removes existing registered users as admins/scorers; admins manage draft
tournament editions; scorers read setup. League editing is owner-only. No global
administrator bypass. Participant invitations and fantasy membership are later.

- One `LeaguesModule`, controller, service and DTOs under `src/module/leagues`.
  Direct Drizzle queries over existing tables; no new dependencies or schema.
- Eleven JWT-protected endpoints under `/api/leagues`: create/list/details/edit,
  staff list/assignment/removal, tournament create/list/details/edit.
- My Leagues includes owned leagues and active staff memberships. Twenty-row
  pagination, stable ordering, generated stable slugs, cricket fixed on creation.
- Draft tournaments default to Asia/Kathmandu, validate timezone and timestamp
  ordering, and enforce unique seasons within a league. Partial date edits use
  the latest locked row. No status transitions or deletion API in this checkpoint.
- Cross-league resources are hidden with 404; insufficient staff roles get 403.
  Owner/status/sport injection is rejected. Membership removal is soft and prevents
  subsequent access; reassignment can reactivate/change the role.
- Swagger includes request/response DTOs and explicit UUID parameters for Bun.
  See `docs/leagues.md` for endpoint details and permission matrix.
- Tests: 47 API/auth/documentation regressions pass; the live PostgreSQL suite has
  16 passing tests, including the full league permission flow with 50 additional
  assertions. Test data was isolated and cleaned up. Build/typecheck pass.
- Current user change retained: registration password minimum is eight characters;
  the stale Swagger test expectation was aligned to the current validated DTO.
- Next: checkpoint 2, tournament team/player registration. Decisions for that
  checkpoint should use the requested grilling skill before implementation.
  Keep the scope small; do not add participant invites/scoring prematurely.
- Never store credentials, connection strings, account/project/branch identifiers
  or signing secrets in this memory.

## Revised delivery order and roster decisions

Build the real tournament workflow first: league-scoped teams and players,
fixtures and schedules, match statistics and results, then tournament reports.
Fantasy features follow once that data is available.

A league reuses player profiles across tournament editions. Each edition assigns
one team per player and may assign a different team in a later season. Preserve
the registration's team and role once the player has recorded match history.
Owners/admins manage the roster and scorers can read it. Start with manual
catalogue management and enrollment. Defer fantasy pricing, bulk imports, and
player accounts. Logo and age are optional.

“Game type” means sport. The user confirmed cricket for the first release.
Design cricket statistics and score entry in their own checkpoint.


## Post-login checkpoint 2 — league teams and player registration

Implemented manual team/player catalogue management and draft tournament
enrollment. Teams and profiles belong to one league. A profile can represent
different teams across editions, with one registration per tournament. Once
a match participant references a registration, edits and removal are blocked.
Owners/admins write and scorers read. Unused registrations can be removed.
Fantasy prices remain optional until the fantasy workflow.

Migration `0007_league_catalogue.sql` was verified on disposable local PostgreSQL,
including an upgrade with existing records, and applied to hosted Neon. The private catalogue and tournament records stay out of legacy public
lists. Swagger documents the team and roster endpoints. All 64 tests, typecheck,
and build passed. Next checkpoint is fixtures and schedules.

## Post-login checkpoint 3 — fixtures and schedules

User confirmed manual scheduling and public visibility after publication.
Owners/admins create, reschedule, and publish fixtures. Scorers can read draft
schedules. Teams must both be enrolled and distinct. Fixture numbers are unique
within the tournament. A fixture can be created without a fantasy round.

Publishing records a timestamp without changing tournament status. The public
endpoint `/api/tournaments/:tournamentId/schedule` returns 404 until publication
and lists fixtures in chronological order afterward. Staff can still reschedule
upcoming fixtures. Delete is limited to upcoming fixtures on unpublished schedules.
Published fixtures can go live or be cancelled. Completion comes with results.
Fixture edits are blocked after play starts or participants have been recorded.

Migration `0008_tournament_schedules.sql` was verified on disposable local
PostgreSQL and applied to hosted Neon. All 64 tests
(365 assertions), build, typecheck, and Swagger path/schema checks passed.
Next checkpoint is cricket scorecards, statistics, and results.

## Cricket match management scope

The user wants a match-management app as well as fantasy. For cricket, staff
must be able to see the active batters, select the active bowler, and record
play delivery by delivery. Preserve delivery data so scorecards, tournament
statistics, and later fantasy scoring can use the same match history. Owners
and league admins publish official scorecards and results, including corrections
with revision history. Tournament reports precede the fantasy workflows.

The first supported cricket formats and visibility of live scoring are open
product decisions. Existing innings and player statistics tables store scorecard
summaries. Delivery history and active lineup state need additional support.

## Post-login checkpoint 4 — cricket scoring

User confirmed limited overs first and a public live score for published fixtures.
The backend now supports one innings per side, 1–50 overs, lineup selection,
active batter selection, over-by-over bowler selection, and delivery recording.
Scorecards derive team totals and batting, bowling and fielding metrics from
the delivery stream. The record is ready for tournament reports. Clients poll
the public scorecard endpoint to follow play. Owner/admin publication creates
an official revision and stores the innings, result and player observations.
A correction keeps the previous official score live until the new revision is
published. Scorers can enter and undo deliveries and only owners/admins publish.

Migration `0009_cricket_scoring.sql` and the end-to-end workflow passed on local
PostgreSQL. Build, typecheck and all 67 tests passed. Migration 0009 was
applied to hosted Neon. See `docs/cricket-scoring.md` for supported rules,
delivery inputs and current scoring limits. Next checkpoint is tournament
reports and player/team statistics, then fantasy.

## Post-login checkpoint 5 — tournament reports

User confirmed public results, team standings, and player leaderboards for
published tournaments. Cricket standings use net run rate after points.
Football is a future sport and the user indicated it should use shared ranks
for equal points. This checkpoint delivers cricket reports only.

Public paged reports sit under `/api/tournaments/:tournamentId/reports`.
Results, team records and player statistics read the current official
scorecard revision. The cricket table gives 2 points for wins, 1 for ties or
no result, and 0 for losses. NRR uses aggregate runs and legal-ball counts,
the allocated quota for all-out innings, and excludes no-result matches.
Identical points and NRR share a rank. Existing results without overs data
retain points and are excluded from NRR.

The PostgreSQL test covers public access, hidden drafts, NRR and all-out
handling, equal points, no-results, leaderboard ordering, paging and correction
publication. All 67 tests (441 assertions), build and typecheck passed. No
migration was required for reports. The fantasy phase follows.

## Match management API follow-ups

- Paginated league, staff, tournament, catalogue, schedule and report endpoints
  use a shared page size of 16. Clients can use the returned `pageSize` to
  determine when they have reached the last page.
- `GET /api/leagues/:leagueId/players` accepts an optional `search` query of up
  to 50 characters. It trims whitespace and applies a case-insensitive,
  literal name prefix filter before pagination. An empty search returns the
  unfiltered catalogue. The route keeps the existing league access checks.
- Under `/api/leagues/:leagueId/tournaments/:tournamentId`, `GET /players`
  accepts an optional `teamId` filter for lineup and roster screens.
  `GET /players/count` returns `{ count }` for active tournament registrations
  so Management Overview can display the total in one request.
- `GET /teams/:teamId` under the same tournament path returns enrolled team
  details, `tournamentName` and `canEditRoster`. Roster edits require a draft
  tournament and league owner or active admin access.
- Fixture summaries include `hasScorecard`. The schedule service looks up
  scoring-state IDs once per page so clients can decide which fixtures can
  open an existing scorecard.
- `POST /schedule/fixtures/:fixtureId/scorecard/actions/bulk` under the same
  tournament path accepts `{ version, actions }` with 1–750 ordered innings,
  bowler, batter or ball actions. Single and bulk saves use the same scoring
  service. It locks the scoring state, checks the version, validates the
  actions against the cricket engine and writes them in one transaction.
  A successful batch advances the version by the action count. An invalid
  action rejects the entire batch. The scorecard limit is 1,500 recorded
  actions. Undo uses its own endpoint.
- `POST /schedule/fixtures/:fixtureId/scorecard/publish` independently checks
  league owner or active admin access on the server. Publication creates an
  official revision, stores the result and player statistics, and completes
  the fixture. The same endpoint supports eligible no-results and corrections.
- The management Standings tab uses the existing paginated
  `GET /api/tournaments/:tournamentId/reports/standings` endpoint. It includes
  all enrolled teams and calculates the table from official result revisions.

Backend typecheck and targeted Swagger and cricket tests passed for the bulk
save change. The user confirmed live verification of bulk saves and
scorecard publication from the mobile app.

## Fantasy entry and group decisions

The proposed fantasy architecture, database migration and rollout checkpoints
are in [Fantasy system design](docs/fantasy-system-design.md).

The user confirmed a single squad and season-wide transfer allowance per user
per tournament. A player can join multiple private fantasy groups and each
group ranks its own members using their shared tournament entry. Once organizers
make fantasy available, any signed-in user may create a private group and invite
friends through a shareable link. Tournament owners and admins control
availability. Group creators manage invitations.

The initial schema scopes entries, squads, transfers and scoring runs by group.
The fantasy implementation needs to scope them by tournament and link groups
through memberships that reference the shared entry. A league invitation grants
membership in one group. It does not create a second squad or transfer allowance.
Tournament rule configuration and late-entry behavior are implemented as described
in the fantasy checkpoints below.

Spectator Matches checkpoint 1 is implemented. Public `GET /api/tournaments`
lists 16 published schedules per page, newest publication first. The public
schedule accepts `status=all|upcoming|live|completed`. Upcoming includes locked
fixtures and filtering precedes pagination. Public scorecards return both team
summaries alongside innings and player stats. Staff reads also include those
summaries. Only staff responses include the write version and correction flag.
See the sibling app's `matches-implementation-plan.md` for the next checkpoints.

## Fantasy implementation checkpoints

Derived from [Fantasy system design](docs/fantasy-system-design.md).

- **Pre-checkpoint 0 — Product decisions (confirmed 2026-12-07)**: late entry allowed before the next open round's deadline (points from that round forward, no retroactive points); no automatic bench subs and vice-captain inherits multiplier only if captain did not participate; no-result/abandoned fixtures award 0 points; cricket rules/limits stay fully configurable per tournament (optional budget, squad/starter sizes, role/team caps, transfer allowance, captain multiplier, stat weights).
- **Checkpoint 1 — Data inventory & tournament-scoped schema (complete 2026-12-07)**: refactored `src/db/fantasy.ts` from group-scoped to tournament-scoped (`tournament_fantasy_configs`, `fantasy_group_memberships`, `fantasy_transfer_requests`, unique `(tournament_id, user_id)` on `fantasy_entries`, nullable budget/maxPerTeam/prices, `uses_count` on `fantasy_invitations`, `version` + `source_squad_id` on `fantasy_squads`, tournament-scoped `scoring_runs` with lease/retry/superseded metadata and `running`/`superseded` enum values). Migration `0010_tournament_scoped_fantasy.sql` verified on disposable local PostgreSQL (both clean/legacy `0000..0010` and populated `0009 -> 0010` backfill rehearsal); applied to hosted Neon. Typecheck, build, and all 69 tests (470 assertions) passed.
- **Checkpoint 2 — Organizer setup, rounds & round lock (complete 2026-12-07)**: added `FantasySetupController`, `FantasySetupService`, and DTOs under `src/module/leagues/fantasy/` (7 endpoints under `/api/leagues/:leagueId/tournaments/:tournamentId/fantasy`: setup overview, draft ruleset/scoring-rule upsert, round create/edit/delete, fixture-to-round assignment, batch player pricing/eligibility, and explicit publish/open entries). Enforces DB-time round lock boundaries, strictly increasing deadlines, fixture-vs-round deadline guards (including in `ScheduleService.edit`), launch pool/budget/role/team viability checks, and post-launch rules/price freeze. Typecheck, build, Swagger checks, and all 70 tests (526 assertions) passed against local PostgreSQL.
- **Checkpoint 3 — Entries, squads, transfers & snapshots (complete 2026-12-07)**: added `FantasyEntryController`, `FantasyEntryService`, and DTOs under `src/module/leagues/fantasy/` (5 JWT-protected endpoints under `/api/tournaments/:tournamentId/fantasy`: tournament fantasy overview, paginated/filtered active player pool, entry + resolved squad read, versioned squad save/transfer upsert, and paginated transfer history). Designed for high scale: locks only the user's `fantasy_entries` row (never the tournament row), uses lazy carry-forward snapshots (`source_squad_id` + set-based SQL `materializeRoundSnapshot` helper for scoring), zero N+1 queries, exact `BigInt` decimal budget math, DB-time deadline checks after locking, atomic multi-swap idempotency via `fantasy_transfer_requests`, diffing so captain/lineup edits spend 0 transfers, and late-entry support from the next open round forward. Typecheck, build, Swagger checks, and all 71 tests (552 assertions) passed against local PostgreSQL.
- **Checkpoint 4 — Points engine, durable queue & corrections (complete 2026-12-07)**: added `FantasyScoringService` (`src/module/leagues/fantasy/fantasy-scoring.service.ts`) wired into `ScoringService.publish` so official scorecard revisions automatically enqueue pending `scoring_runs` in the same transaction (superseding older pending/failed runs while keeping previous official points live with `recalculationPending: true`). Implemented `FOR UPDATE SKIP LOCKED` durable job claiming with lease recovery and retry backoff, pure 4-decimal `BigInt` sport-scoped `evaluatePlayerMatchPoints` (0 points on `no_result`), and set-based SQL bulk snapshot materialization + entry match points calculation (with captain 2x and vice-captain fallback when captain did not participate, zero per-entry JS loops). Added organizer `GET .../fantasy/scoring-runs` & `POST .../fantasy/scoring-runs/drain` and participant `GET /api/tournaments/:tournamentId/fantasy/entry/points`. Typecheck, build, Swagger checks, and all 72 tests (581 assertions) passed against local PostgreSQL.
- **Checkpoint 5 — Private groups, invitations & leaderboards (complete 2026-12-07)**: added `FantasyGroupController`, `FantasyInvitationController`, `FantasyGroupService`, and DTOs under `src/module/leagues/fantasy/` (private group creation with owner auto-membership, user's group list, SHA-256 hashed revocable/expiring/email-restricted invitations, row-locked atomic redemption at `POST /api/fantasy/invitations/redeem` with idempotent existing-member handling and no organizer-permission escalation, plus paginated SQL `RANK()` tournament-wide and member-only private-group standings with `myStanding` and `pointsPending`). Typecheck, build, Swagger checks, and all 73 tests (611 assertions) passed against local PostgreSQL. All five backend fantasy checkpoints are complete; the user confirmed that migrations `0007`–`0010` are applied to hosted Neon and mobile integration is complete.

### Fixture-based fantasy redesign

- Transfers stay open for a fixture until staff mark it live, even after the scheduled start.
- Checkpoint 1 adds migration `0011_fixture_fantasy_setup` and records the first live transition under the schedule transaction. A published schedule with an upcoming fixture is the only setup for fantasy scheduling. The round organizer endpoints, fixture-assignment controls, and opt-in parameter are removed. Existing round records were kept for migration and historical scoring.
- Verification: backend and mobile typecheck passed. The backend built and all 73 tests (612 assertions) passed against disposable PostgreSQL. Migration `0011` is pending on hosted Neon.

- Checkpoint 2: migration `0012_fixture_fantasy_squads` carries forward each existing entry's latest squad and preserves recorded points and transfers. New saves write immutable versions with PostgreSQL acceptance timestamps. The participant API exposes `editableFixture` and uses `matchId` to target the editor and read a fixture lineup. New scoring runs use the last squad accepted strictly before the fixture went live. Transfers still use the tournament allowance, and corrections reuse the original fixture cutoff. Existing round jobs retain their original scoring scope. Mobile participant wiring is checkpoint 3. Migrations `0011` and `0012` are pending on hosted Neon.
- Checkpoint 2 verification: backend typecheck and build passed. All 74 tests (626 assertions) passed on disposable PostgreSQL, including migration carry-forward, a save racing a live transition, a transfer during a live match, and scorecard corrections.

### Fantasy match navigation

- Signed-in clients can read `GET /api/tournaments/:tournamentId/fantasy/matches/navigation`
  with an optional `matchId` UUID. The response contains nullable `current`,
  `previous`, and `next` fixtures. Each fixture has its ID, match number,
  scheduled timestamp, status, and both teams' IDs, names, and codes.
- PostgreSQL orders the window by scheduled timestamp and then match number.
  Without `matchId`, the endpoint prefers the signed-in entry's latest fixture
  with a current points calculation. It falls back to the first live fixture,
  latest completed fixture, next editable fixture, then the first scheduled
  fixture. Missing neighbors are `null`. An open tournament with no fixtures
  returns three nulls. A valid match ID outside the selected tournament returns
  HTTP 404.
- The Points screen can use this window for its arrows and continue reading
  `GET .../fantasy/entry?matchId=...` for the lineup and
  `GET .../fantasy/entry/points` for scores.
- The endpoint uses the existing schema. Typecheck, build, and all 74 tests
  passed against disposable local PostgreSQL, including schedule ordering,
  both navigation boundaries, and the entry-specific default.

### Fantasy league list and standings

- The private league list includes `myRank` and the existing member count.
  Both use the same active entries and tie rules as the detailed standings.
- Both standings responses include the latest scored match number, the latest
  completed calculation timestamp, and each entry's points from that match.
  `previousRank` uses the current roster and subtracts the latest match's
  points. It is null until two matches have been scored.
- Private standings return `isOwner` for invite management. The unused
  `GET .../fantasy/entry/transfers` route was removed. Squad saves still
  record transfers and enforce the allowance from that ledger.
