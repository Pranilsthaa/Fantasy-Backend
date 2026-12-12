# Fantasy API

NestJS, Bun, Drizzle ORM and PostgreSQL power the Dream-Team cricket app. The API manages leagues, tournaments, rosters, published schedules, live scoring, official reports, fantasy squads and private standings.

## Setup

Run `bun install`. Configure a private `.env.local` or `.env` with `DATABASE_URL` for the app and `DATABASE_URL_UNPOOLED` for direct migrations. Use the same target database for both. If copying `.env.example`, remove the example signing key from the private copy before running setup. The setup script preserves existing nonempty keys.

```bash
bun run auth:setup
bun run db:migrate
bun run start:dev
```

The default port is 3001. Development mode enables request logging. Apply the full migration chain to the intended database before starting the server. See [database design](docs/database-design.md) for upgrade notes and [authentication](docs/authentication.md) for session handling.

## Build and verification

```bash
bun run typecheck
bun test
bun run build
bun run start:prod   # Run dist/main.js after building
```

`bun start` builds and starts the application. TypeScript emits Nest decorator
metadata for production; explicit injection tokens also support Bun's source runner.
The ordinary HTTP tests use substituted persistence on an ephemeral local port. The opt-in integration suite writes to a dedicated PostgreSQL database.

## Public compatibility routes

- `GET /` → `Fantasy API is running`
- `GET /api/players` → `{ success: true, message: "Players fetched successfully", data: [...] }`
- `GET /api/matches` → `{ success: true, message: "Matches fetched successfully", data: [...] }`

Both list routes retain their selected columns and joined team fields. Query
failures return status `500` with `{ success: false, message: "Internal server error" }`.

## Structure

- `src/main.ts`: Nest bootstrap and shutdown hooks.
- `src/app.module.ts`: application composition and development request middleware.
- `src/module/players`, `src/module/matches`: feature modules, controllers and query services.
- `src/database`: injectable Drizzle connection with pool cleanup on shutdown.
- `src/db/schema.ts`: shared schema exports without connection side effects.
- `src/db/index.ts`: standalone database connection for the existing seed script.
- `drizzle/`: versioned SQL migrations.

Database commands remain available: `bun run db:generateMigration`,
`bun run db:migrate`, and `bun run db:seed`. Seeding writes sample data and should
only be run against an appropriate development database.

## API map

| Workflow | Entry point |
| --- | --- |
| [League administration](docs/leagues.md) | `/api/leagues` for owned and staffed leagues, staff permissions and tournaments |
| Spectator discovery | `GET /api/tournaments` lists published schedules, newest publication first |
| Spectator schedule | `GET /api/tournaments/:tournamentId/schedule` accepts `status` (all, upcoming, live, completed) and `order` (asc or desc). Upcoming includes locked fixtures. Rows can include `hasScorecard`, official innings and win margins. |
| [Cricket scoring](docs/cricket-scoring.md) | Versioned staff writes, offline batch confirmation, public scorecards and official corrections |
| [Tournament fantasy](docs/fantasy-system-design.md) | Organizer setup and queue, fixture-based entries, transfers, match navigation, points, private groups and invitations |

## Neon PostgreSQL

`neon.ts` declares PostgreSQL-only infrastructure for the project linked in the
ignored `.neon` file. `neon deploy` reconciles service configuration and pulls
`DATABASE_URL` (pooled) and `DATABASE_URL_UNPOOLED` (direct) into `.env.local`, or
`.env` if one already exists. It does not host this Nest server or run SQL migrations.
The app and Drizzle config load `.env.local` then `.env`; existing process variables
win. Keep both files private. `pg` reuses a bounded five-connection application
pool, verifies Neon TLS certificates and allows time for suspended compute to wake.

```bash
neon deploy
bun run db:migrate     # Uses the direct connection; run once per deployment
bun run build
bun run start:prod
```

For a read-only compiled-server and database check: `bun run verify:runtime`.

`GET /health/database` performs a real PostgreSQL query. It returns
`{ "status": "ok", "database": "connected" }` or HTTP 503 with a generic failure.
It does not expose database configuration or errors.

Rehearse migrations on an isolated branch before production. The integration
suite first installs the pre-expansion schema, inserts legacy rows, applies the
new migrations, then checks real HTTP reads, SQL constraints, decimal prices,
cricket innings, tournament-wide transfer counting and score provenance.
Fixtures are rolled back/deleted after testing. It never defaults to the app's
production URL. Use a fresh, empty database for each integration run. The suite installs older migrations first and inserts fixtures before upgrading. A previously migrated database is unsuitable. Set `TEST_DATABASE_URL` to the direct test connection and `TEST_NEON_BRANCH` to a name beginning with `schema-check-`. The harness also requires a different hostname from `DATABASE_URL` and rejects pooled test URLs. Never point the suite at an application database.

```bash
# Set TEST_DATABASE_URL to the isolated branch's direct connection string.
# Set TEST_NEON_BRANCH to its schema-check-<name> branch name.
bun run test:integration
```

Running `bun test` without those variables runs the ordinary HTTP regression
suite and skips PostgreSQL integration tests. `test:integration` fails if its
explicit test configuration is missing. See [verification](docs/verification.md)
for the executed checks and their output.

## Authentication

JWT authentication is available at `/api/auth/register`, `/api/auth/login`,
`/api/auth/refresh`, `/api/auth/logout` and `/api/auth/me`. Run `bun run auth:setup`
once to configure the private local signing key, then apply the auth migration
with `bun run db:migrate`.

Access JWTs expire after 15 minutes. Refresh credentials rotate, and each session
has an absolute seven-day lifetime. Logout revokes the session immediately.
New mapped endpoints require authentication by default; spectator schedules, public scorecards, reports, compatibility reads, root and health endpoints are public.

See [authentication](docs/authentication.md) for payloads, client behavior,
validation, token/session policy, rate limits, permissions and test coverage.

## API documentation (Swagger)

Start the server with `bun run start:dev` or `bun start`, then open:

- Swagger UI: [http://localhost:3001/api/docs](http://localhost:3001/api/docs)
- OpenAPI JSON: [http://localhost:3001/api/docs-json](http://localhost:3001/api/docs-json)

Use your configured `PORT` if different. The documentation includes every existing
endpoint, request/response schemas, validation rules, status codes and rate limits.
It works in both Bun source mode and the compiled app. No extra service or database
migration is required.

To try authenticated requests, register or log in under **Authentication**, copy
`accessToken`, click **Authorize**, and paste it without the `Bearer` prefix.
Refresh/logout use the latest `refreshToken` in their request body. Swagger does
not persist authorization across reloads. Its UI and JSON specification are public;
API authentication remains enforced independently. **Try it out** sends real
requests to the running server, including account creation and session changes.

## League management

Authenticated league and draft tournament APIs are available under `/api/leagues`.
Any user may create a league. Owners manage league details and staff; league admins
manage draft tournament editions; scorers can read setup. Lists use 16-row pages.
See [league APIs](docs/leagues.md) or the **Leagues and tournaments** Swagger tag.

## Teams and rosters

Owners and league admins manage team and player profiles under
`/api/leagues/:leagueId/teams` and `/api/leagues/:leagueId/players`. Scorers can
read these lists. To enroll a team or register a player, use the corresponding
routes under `/api/leagues/:leagueId/tournaments/:tournamentId` in Swagger.

Player profiles are reused across seasons. Each draft tournament stores its
own team and role for a player. An assignment with a recorded match appearance
is protected from edits and removal. Remove unused registrations before removing
their teams or player profiles. Team names and codes are unique within a league.

## Fixtures and schedules

In Swagger, use **Tournament schedules** to manage fixtures under
`/api/leagues/:leagueId/tournaments/:tournamentId/schedule`. Owners and admins
enter a match number, two enrolled teams, a venue, and a timestamp with an
explicit timezone. Scorers can read the staff schedule.

Publishing requires at least one fixture and makes the schedule available
without login at `GET /api/tournaments/:tournamentId/schedule`. Upcoming fixtures
can be rescheduled after publication. Published fixtures are cancelled instead
of deleted. Mark a published fixture live to begin play. Completion belongs to
the results workflow. Starting a fixture records its fantasy cutoff. Opening fantasy entries is a separate organizer action.

## Cricket ball-by-ball scoring

Use the **Cricket scoring** Swagger tag to set lineups, select active players,
record deliveries and publish an official result. Spectators can read live
scores on published fixtures, and official scorecards retain their revisions.
See [the scoring workflow](docs/cricket-scoring.md) for API usage.

## Public tournament reports

A tournament with a published schedule exposes three reports under
`/api/tournaments/:tournamentId/reports`. Each returns up to 16 rows per page.

| Endpoint | Report |
| --- | --- |
| `GET /results` | Official results, latest revision, and innings totals |
| `GET /standings` | Team records, points, and cricket net run rate |
| `GET /players?category=batting` | Most runs, with batting average and strike rate |
| `GET /players?category=bowling` | Most wickets, then lowest economy |
| `GET /players?category=fielding` | Most catches, stumpings, and run-out involvements combined |

Standings give two points for a win, one for a tie or no result, and zero for
a loss. Net run rate breaks points ties. A team's tournament scoring rate
uses total runs divided by total overs faced. Subtract the equivalent rate for
runs conceded. Use the full quota for an all-out innings and exclude no-results
from both sides of the calculation. Reports rank before rounding. Teams with
an undefined rate show `null`. Older results without the overs allocation
still earn points and are excluded from net run rate.

Reports read the latest official revision of each result. A correction
appears after republication. Match counts on player reports reflect recorded
lineup appearances. Each leaderboard displays players with activity in its
category. See the [ICC net run rate guidance](https://images.icc-cricket.com/image/upload/prd/djfjpxtk76drw2xdvgtv.pdf).
