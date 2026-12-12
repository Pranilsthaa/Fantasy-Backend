# Leagues and tournament editions

Any authenticated user can create a cricket league. Its creator is the owner.
Existing users may be assigned league admin/scorer roles by username. These
roles are scoped to one league, independently of the user's global account role.
All routes below require a bearer access JWT and are documented in Swagger.

| Method | Route | Permission |
| --- | --- | --- |
| POST | `/api/leagues` | Any authenticated user |
| GET | `/api/leagues` | Own leagues and active staff memberships |
| GET | `/api/leagues/:leagueId` | Owner/admin/scorer |
| PATCH | `/api/leagues/:leagueId` | Owner |
| GET | `/api/leagues/:leagueId/staff` | Owner |
| PUT | `/api/leagues/:leagueId/staff` | Owner |
| DELETE | `/api/leagues/:leagueId/staff/:userId` | Owner |
| POST | `/api/leagues/:leagueId/tournaments` | Owner/admin |
| GET | `/api/leagues/:leagueId/tournaments` | Owner/admin/scorer |
| GET | `/api/leagues/:leagueId/tournaments/:tournamentId` | Owner/admin/scorer |
| PATCH | `/api/leagues/:leagueId/tournaments/:tournamentId` | Owner/admin, drafts only |

## Payloads and behavior

Create a league with `name` and optional `location`. The server assigns its owner,
fixes the sport to cricket, and generates a unique slug. Editing its name does
not change that slug. League editing is owner-only.

Assign staff with `{ "username": "registered_username", "role": "admin" }`
or role `scorer`. Assignment updates an existing membership or reactivates a
removed one. The owner cannot be assigned a staff role or removed. Staff removal
deactivates membership rather than deleting history; repeating removal returns
204. Staff responses contain user ID, username and league role, not email or
password hashes. Only the owner can list/change staff.

Create a tournament with `name`, `season`, optional `timezone`, and optional
`startsAt`/`endsAt`. The timezone defaults to `Asia/Kathmandu`. Supplied timestamps
must be ISO timestamps with an explicit timezone; end must not precede start.
The date range is validated against existing values on partial edits as well.
The IANA timezone is validated. Updates lock the tournament row while checking
its current dates/status so concurrent edits cannot invalidate the date range.

Each league has at most one edition for a given season string. Different leagues
may use the same season. New editions are always drafts, and only drafts may be
edited. The draft edit endpoint does not accept status changes.

All list routes accept `?page=1` and return `{ data, page, pageSize: 16 }` with
stable ordering. The league list exposes `viewerRole` for owners and active staff. Participant memberships are separate [fantasy groups](fantasy-system-design.md).
Unknown input fields, nulls, malformed UUIDs, invalid pagination and empty updates
are rejected. Outsiders receive 404 for private league resources; staff attempting
an owner-only operation receive 403. Global administrators have no automatic
league access. Removing staff prevents access on subsequent requests.

See the [README](../README.md) for teams, registrations, scheduling and reports, and [cricket scoring](cricket-scoring.md) for scorecard permissions.
