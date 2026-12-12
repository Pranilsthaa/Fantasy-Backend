import 'reflect-metadata';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool, type PoolClient } from 'pg';
import { connectionString } from '../src/database/environment';
import { JwtService } from '@nestjs/jwt';
import { AppModule } from '../src/app.module';
import type { PublicTournamentPageDto, ScheduleDto } from '../src/module/leagues/schedule.dto';
import * as tables from '../src/db/schema';

// Explicit opt-in on an isolated Neon branch. Never fall back to DATABASE_URL.
const testUrl = process.env.TEST_DATABASE_URL;
const enabled = Boolean(testUrl && process.env.TEST_NEON_BRANCH?.startsWith('schema-check-'));

describe.skipIf(!enabled)('PostgreSQL migration and fantasy schema', () => {
  let pool: Pool;
  let client: PoolClient;
  let app: INestApplication;
  let origin: string;
  let tempMigrations: string;
  let transactionStarted = false;
  const originalUrl = process.env.DATABASE_URL;
  const originalSecret = process.env.JWT_SECRET;
  const id = () => crypto.randomUUID();
  const userId = id(), teamA = id(), teamB = id(), playerA = id(), playerB = id();
  const legacyMatch = id(), league = id(), tournament = id(), otherTournament = id();
  const round1 = id(), round2 = id(), otherRound = id(), match = id();
  const rosterA = id(), rosterB = id(), otherRoster = id();
  const rules = id(), fantasy = id(), fantasyTwo = id(), otherFantasy = id(), entry = id(), squad = id(), laterSquad = id();
  const revision = id(), metric = id(), run = id();

  beforeAll(async () => {
    if (!testUrl || new URL(testUrl).hostname === new URL(originalUrl ?? testUrl).hostname) {
      throw new Error('TEST_DATABASE_URL must point to a different database branch from the application');
    }
    if (new URL(testUrl).hostname.includes('-pooler')) throw new Error('Use a direct test connection for migrations');
    pool = new Pool({ connectionString: connectionString(testUrl), max: 3, connectionTimeoutMillis: 15000 });
    const db = drizzle(pool, { schema: tables });
    // Upgrade rehearsal: install the previous schema, insert legacy rows, then
    // apply the expansion. This catches failures hidden by an empty DB test.
    const journal = JSON.parse(readFileSync('drizzle/meta/_journal.json', 'utf8'));
    tempMigrations = mkdtempSync(join(tmpdir(), 'fantasy-migration-'));
    mkdirSync(join(tempMigrations, 'meta'));
    const previous = { ...journal, entries: journal.entries.filter((e: { idx: number }) => e.idx < 4) };
    writeFileSync(join(tempMigrations, 'meta/_journal.json'), JSON.stringify(previous));
    for (const item of previous.entries) copyFileSync(`drizzle/${item.tag}.sql`, join(tempMigrations, `${item.tag}.sql`));
    await migrate(db, { migrationsFolder: tempMigrations });
    await db.insert(tables.users).values({ id: userId, username: `test-${userId}`, email: `${userId}@example.invalid`, passwordHash: 'test-only' });
    await pool.query(
      'insert into teams (id,code,name,logo) values ($1,$2,$3,$4),($5,$6,$7,$8)',
      [teamA, teamA.slice(0, 5), `A-${teamA}`, 'a.png', teamB, teamB.slice(0, 5), `B-${teamB}`, 'b.png'],
    );
    await pool.query(
      'insert into players (id,team_id,name,role,price) values ($1,$2,$3,$4,$5),($6,$7,$8,$9,$10)',
      [playerA, teamA, 'Verified player A', 'BAT', 10, playerB, teamB, 'Verified player B', 'BWL', 9],
    );
    await pool.query('insert into matches (id, match_number, team1_id, team2_id, venue, date) values ($1, $2, $3, $4, $5, now())', [legacyMatch, 900001, teamA, teamB, 'Legacy ground']);
    const beforeFixtureSquads = { ...journal, entries: journal.entries.filter((e: { idx: number }) => e.idx < 12) };
    writeFileSync(join(tempMigrations, 'meta/_journal.json'), JSON.stringify(beforeFixtureSquads));
    for (const item of beforeFixtureSquads.entries) copyFileSync(`drizzle/${item.tag}.sql`, join(tempMigrations, `${item.tag}.sql`));
    await migrate(db, { migrationsFolder: tempMigrations });
    await db.insert(tables.leagues).values({ id: league, ownerId: userId, name: 'Local cricket', slug: league });
    await db.insert(tables.tournaments).values([
      { id: tournament, leagueId: league, name: 'First edition', season: '2026' },
      { id: otherTournament, leagueId: league, name: 'Second edition', season: '2027' },
    ]);
    await db.insert(tables.tournamentRounds).values([
      { id: round1, tournamentId: tournament, number: 1, name: 'Round 1', deadline: new Date('2030-01-01T00:00:00Z') },
      { id: round2, tournamentId: tournament, number: 2, name: 'Round 2', deadline: new Date('2030-01-02T00:00:00Z') },
      { id: otherRound, tournamentId: otherTournament, number: 1, name: 'Round 1', deadline: new Date('2031-01-01T00:00:00Z') },
    ]);
    await db.insert(tables.fantasyEntries).values({ id: entry, tournamentId: tournament, userId, name: 'My squad' });
    await pool.query(
      `insert into fantasy_squads (id, entry_id, tournament_id, round_id, version, status, locked_at, source_squad_id)
        values ($1, $2, $3, $4, 1, 'locked', now(), null), ($5, $2, $3, $6, 2, 'draft', null, $1)`,
      [squad, entry, tournament, round1, laterSquad, round2],
    );
    await migrate(db, { migrationsFolder: 'drizzle' });

    process.env.DATABASE_URL = testUrl;
    process.env.JWT_SECRET = randomBytes(48).toString('base64url');
    app = await NestFactory.create(AppModule, { logger: false });
    await app.listen(0, '127.0.0.1');
    origin = await app.getUrl();
    client = await pool.connect();
    await client.query('BEGIN');
    transactionStarted = true;
    const fixture = drizzle(client, { schema: tables });
    await fixture.insert(tables.tournamentTeams).values([
      { tournamentId: tournament, teamId: teamA }, { tournamentId: tournament, teamId: teamB },
      { tournamentId: otherTournament, teamId: teamA }, { tournamentId: otherTournament, teamId: teamB },
    ]);
    await fixture.insert(tables.tournamentPlayers).values([
      { id: rosterA, tournamentId: tournament, playerId: playerA, teamId: teamA, role: 'BAT', price: '9.50' },
      { id: rosterB, tournamentId: tournament, playerId: playerB, teamId: teamB, role: 'BWL', price: '8.50' },
      { id: otherRoster, tournamentId: otherTournament, playerId: playerA, teamId: teamA, role: 'BAT', price: '7.50' },
    ]);
    await fixture.insert(tables.matches).values({ id: match, tournamentId: tournament, roundId: round1, matchNumber: 1, team1_id: teamA, team2_id: teamB, venue: 'Local ground', date: new Date('2030-01-01T10:00:00Z') });
    await fixture.insert(tables.matchPlayers).values([
      { matchId: match, tournamentId: tournament, tournamentPlayerId: rosterA },
      { matchId: match, tournamentId: tournament, tournamentPlayerId: rosterB },
    ]);
    await fixture.insert(tables.statDefinitions).values({ id: metric, sport: 'cricket', key: `runs_${metric}`, name: 'Runs' });
    await fixture.insert(tables.matchStatRevisions).values({ id: revision, matchId: match, tournamentId: tournament, revision: 1, status: 'published', submittedBy: userId, publishedAt: new Date() });
    await fixture.insert(tables.playerMatchStats).values({ revisionId: revision, matchId: match, tournamentId: tournament, tournamentPlayerId: rosterA, statDefinitionId: metric, value: '50' });
    await fixture.insert(tables.cricketInnings).values({ revisionId: revision, matchId: match, tournamentId: tournament, number: 1, battingTeamId: teamA, bowlingTeamId: teamB, runs: 150, wickets: 5, legalBalls: 120, extras: 10 });
    await fixture.insert(tables.matchResults).values({ revisionId: revision, matchId: match, tournamentId: tournament, outcome: 'team_win', winnerTeamId: teamA });
    await fixture.insert(tables.fantasyRuleSets).values({ id: rules, tournamentId: tournament, name: 'Test policy', version: 1, squadSize: 2, startingSize: 2, budget: '100', maxPerTeam: 2, transferLimit: 3, captainMultiplier: '2', roleLimits: {}, publishedAt: new Date() });
    await fixture.insert(tables.tournamentFantasyConfigs).values({ tournamentId: tournament, publishedRuleSetId: rules, isOpen: true, openedAt: new Date() });
    await fixture.insert(tables.fantasyScoringRules).values({ ruleSetId: rules, statDefinitionId: metric, pointsPerUnit: '1' });
    await fixture.insert(tables.fantasyLeagues).values([
      { id: fantasy, tournamentId: tournament, ownerId: userId, name: 'Friends' },
      { id: fantasyTwo, tournamentId: tournament, ownerId: userId, name: 'Office' },
      { id: otherFantasy, tournamentId: otherTournament, ownerId: userId, name: 'Next year' },
    ]);
    await fixture.insert(tables.fantasyGroupMemberships).values([
      { fantasyLeagueId: fantasy, entryId: entry, tournamentId: tournament },
      { fantasyLeagueId: fantasyTwo, entryId: entry, tournamentId: tournament },
    ]);
    await fixture.insert(tables.fantasySquadPicks).values({ squadId: squad, tournamentId: tournament, tournamentPlayerId: rosterA, slot: 1, purchasePrice: '9.50', isStarting: true, isCaptain: true });
    await fixture.insert(tables.scoringRuns).values({ id: run, tournamentId: tournament, matchId: match, roundId: round1, revisionId: revision, ruleSetId: rules, engineVersion: 'schema-fixture', isCurrent: true, status: 'completed', completedAt: new Date() });
  }, 90000);

  beforeEach(async () => { await client.query('SAVEPOINT test_case'); });
  afterEach(async () => { await client.query('ROLLBACK TO SAVEPOINT test_case'); });
  afterAll(async () => {
    try {
      if (transactionStarted) await client.query('ROLLBACK');
      client?.release();
      await app?.close();
      if (pool) {
        await pool.query('delete from fantasy_squads where id = $1', [laterSquad]);
        await pool.query('delete from fantasy_squads where id = $1', [squad]);
        await pool.query('delete from fantasy_entries where id = $1', [entry]);
        await pool.query('delete from tournament_rounds where tournament_id = any($1::uuid[])', [[tournament, otherTournament]]);
        await pool.query('delete from tournaments where league_id = $1', [league]);
        await pool.query('delete from leagues where id = $1', [league]);
        await pool.query('delete from matches where id = $1', [legacyMatch]);
        await pool.query('delete from players where id = any($1::uuid[])', [[playerA, playerB]]);
        await pool.query('delete from teams where id = any($1::uuid[])', [[teamA, teamB]]);
        await pool.query('delete from users where id = $1', [userId]);
      }
    } finally {
      await pool?.end();
      if (originalSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = originalSecret;
      if (originalUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = originalUrl;
      if (tempMigrations) rmSync(tempMigrations, { recursive: true, force: true });
    }
  }, 30000);

  async function rejectsSql(code: string, query: string, values: unknown[]) {
    await client.query('SAVEPOINT rejects_sql');
    try {
      await client.query(query, values);
      await client.query('RELEASE SAVEPOINT rejects_sql');
    } catch (error) {
      await client.query('ROLLBACK TO SAVEPOINT rejects_sql');
      await client.query('RELEASE SAVEPOINT rejects_sql');
      expect((error as { code: string }).code).toBe(code);
      return;
    }
    throw new Error(`Expected PostgreSQL ${code}`);
  }

  it('upgrades existing rows and serves real PostgreSQL through Nest', async () => {
    const health = await fetch(`${origin}/health/database`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: 'ok', database: 'connected' });
    const players = await fetch(`${origin}/api/players`);
    expect(players.status).toBe(200);
    expect((await players.json() as { data: { id: string }[] }).data.some((p) => p.id === playerA)).toBe(true);
    const response = await fetch(`${origin}/api/matches`);
    expect(response.status).toBe(200);
    expect((await response.json() as { data: { id: string }[] }).data.some((m) => m.id === legacyMatch)).toBe(true);
  }, 30000);

  it('enforces case-insensitive identity uniqueness in PostgreSQL', async () => {
    await rejectsSql('23505', 'insert into users (username,email,password_hash) select upper(username),$2,$3 from users where id=$1', [userId, `${id()}@example.invalid`, 'test-only']);
  });

  it('authenticates with PostgreSQL, rotates refresh tokens atomically and revokes sessions', async () => {
    const username = `auth_${id().replaceAll('-', '').slice(0, 20)}`;
    const email = `${username}@example.invalid`;
    const password = 'Only-for-integration-123';
    let createdUser: string | undefined;
    type Credentials = { user: { id: string; role: string }; accessToken: string; refreshToken: string };
    const post = (route: string, body: unknown) => fetch(`${origin}/api/auth/${route}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const me = (token: string) => fetch(`${origin}/api/auth/me`, { headers: { authorization: `Bearer ${token}` } });
    try {
      const registration = await post('register', { username, email: email.toUpperCase(), password });
      expect(registration.status).toBe(201);
      const signup = await registration.json() as Credentials;
      createdUser = signup.user.id;
      expect(signup.user.role).toBe('user');
      const stored = await pool.query('select password_hash from users where id=$1', [createdUser]);
      expect(stored.rows[0].password_hash.startsWith('$argon2id$')).toBe(true);
      expect(await Bun.password.verify(password, stored.rows[0].password_hash)).toBe(true);
      expect((await me(signup.accessToken)).status).toBe(200);
      const duplicate = await post('register', { username: `${username}_2`, email, password });
      expect(duplicate.status).toBe(409);
      expect((await post('login', { email, password: 'Incorrect-password-123' })).status).toBe(401);
      const login = await post('login', { email, password });
      expect(login.status).toBe(200);
      const credentials = await login.json() as Credentials;
      const storedSession = await pool.query('select refresh_token_hash from auth_sessions where id=$1', [credentials.refreshToken.slice(0, 36)]);
      expect(storedSession.rows[0].refresh_token_hash).toMatch(/^[a-f0-9]{64}$/);
      expect(storedSession.rows[0].refresh_token_hash).not.toBe(credentials.refreshToken);
      const responses = await Promise.all([
        post('refresh', { refreshToken: credentials.refreshToken }),
        post('refresh', { refreshToken: credentials.refreshToken }),
      ]);
      expect(responses.map((r) => r.status).sort()).toEqual([200, 401]);
      const next = await responses.find((r) => r.status === 200)!.json() as Credentials;
      expect((await me(next.accessToken)).status).toBe(200);
      expect((await post('refresh', { refreshToken: credentials.refreshToken })).status).toBe(401);
      expect((await post('logout', { refreshToken: next.refreshToken })).status).toBe(204);
      expect((await me(next.accessToken)).status).toBe(401);
      expect((await me(credentials.accessToken)).status).toBe(401);
      expect((await post('refresh', { refreshToken: next.refreshToken })).status).toBe(401);
      // Logout is scoped to one session; another device's login remains valid.
      expect((await me(signup.accessToken)).status).toBe(200);
      await pool.query("update auth_sessions set created_at=now()-interval '2 days',expires_at=now()-interval '1 day' where id=$1", [signup.refreshToken.slice(0, 36)]);
      expect((await me(signup.accessToken)).status).toBe(401);
      expect((await post('refresh', { refreshToken: signup.refreshToken })).status).toBe(401);
    } finally {
      if (createdUser) await pool.query('delete from users where id=$1', [createdUser]);
    }
  }, 30000);

  it('runs the league/tournament checkpoint with real ownership and staff permissions', async () => {
    const adminId = id(), scorerId = id(), outsiderId = id();
    const staffNames = [adminId, scorerId, outsiderId].map((value) => `staff_${value.replaceAll('-', '').slice(0, 20)}`);
    const leagueIds: string[] = [];
    const sessionIds: string[] = [];
    const jwt = new JwtService();
    const tokens = new Map<string, string>();
    const call = (actor: string | undefined, method: string, path: string, body?: unknown) => fetch(`${origin}/api/leagues${path}`, {
      method, headers: { ...(actor ? { authorization: `Bearer ${tokens.get(actor)}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    try {
      for (const [index, account] of [adminId, scorerId, outsiderId].entries()) {
        await pool.query('insert into users (id,username,email,password_hash,role) values ($1,$2,$3,$4,$5)', [account, staffNames[index], `${account}@example.invalid`, 'test-only', account === outsiderId ? 'admin' : 'user']);
      }
      for (const account of [userId, adminId, scorerId, outsiderId]) {
        const session = id(); sessionIds.push(session);
        await pool.query("insert into auth_sessions (id,user_id,refresh_token_hash,expires_at) values ($1,$2,$3,now()+interval '1 day')", [session, account, randomBytes(32).toString('hex')]);
        tokens.set(account, await jwt.signAsync({ sub: account, sid: session, tokenUse: 'access' }, { secret: process.env.JWT_SECRET!, issuer: 'local-fantasy-api', audience: 'local-fantasy-clients', algorithm: 'HS256', expiresIn: 900 }));
      }
      expect((await call(undefined, 'GET', '')).status).toBe(401);
      expect((await call(userId, 'POST', '', { name: 'Injected', ownerId: outsiderId })).status).toBe(400);
      expect((await call(userId, 'POST', '', { name: 'Injected', sport: 'football' })).status).toBe(400);
      expect((await call(userId, 'POST', '', { name: ' ' })).status).toBe(400);
      const created = await call(userId, 'POST', '', { name: ' Local cricket ', location: 'Kathmandu' });
      expect(created.status).toBe(201);
      const local = await created.json() as { id: string; ownerId: string; slug: string; sport: string; name: string };
      leagueIds.push(local.id);
      expect(local).toMatchObject({ ownerId: userId, name: 'Local cricket', sport: 'cricket' });
      expect(local.slug).toMatch(/^local-cricket-/);
      const other = await call(outsiderId, 'POST', '', { name: 'Other league' });
      const otherLeague = await other.json() as { id: string }; leagueIds.push(otherLeague.id);
      expect((await call(outsiderId, 'GET', `/${local.id}`)).status).toBe(404);
      const mine = await (await call(outsiderId, 'GET', '')).json() as { data: { id: string }[]; pageSize: number };
      expect(mine.data.map((row) => row.id)).toContain(otherLeague.id);
      expect(mine.data.map((row) => row.id)).not.toContain(local.id);
      expect(mine.pageSize).toBe(16);
      expect((await call(userId, 'GET', '?page=0')).status).toBe(400);
      expect((await call(userId, 'GET', '?limit=1000')).status).toBe(400);
      expect((await call(userId, 'GET', '/not-a-uuid')).status).toBe(400);
      expect((await call(userId, 'PATCH', `/${local.id}`, {})).status).toBe(400);
      const renamed = await call(userId, 'PATCH', `/${local.id}`, { name: 'Renamed league' });
      expect(renamed.status).toBe(200);
      expect((await renamed.json() as { slug: string }).slug).toBe(local.slug);
      expect((await call(userId, 'PUT', `/${local.id}/staff`, { username: 'no_such_registered_user', role: 'admin' })).status).toBe(404);
      for (const [username, role] of [[staffNames[0], 'admin'], [staffNames[1], 'scorer']]) {
        expect((await call(userId, 'PUT', `/${local.id}/staff`, { username, role })).status).toBe(200);
      }
      expect((await call(adminId, 'PATCH', `/${local.id}`, { name: 'Takeover' })).status).toBe(403);
      expect((await call(adminId, 'PUT', `/${local.id}/staff`, { username: staffNames[2], role: 'admin' })).status).toBe(403);
      expect((await call(scorerId, 'GET', `/${local.id}`)).status).toBe(200);
      expect((await call(scorerId, 'GET', `/${local.id}/staff`)).status).toBe(403);
      const staff = await (await call(userId, 'GET', `/${local.id}/staff`)).json() as { data: Record<string, unknown>[] };
      expect(staff.data.length).toBe(2);
      expect(Object.keys(staff.data[0]!).sort()).toEqual(['role', 'userId', 'username']);
      const adminLeagues = await (await call(adminId, 'GET', '')).json() as { data: { id: string }[] };
      expect(adminLeagues.data.some((row) => row.id === local.id)).toBe(true);
      expect((await call(scorerId, 'POST', `/${local.id}/tournaments`, { name: 'Blocked', season: '2026' })).status).toBe(403);
      expect((await call(adminId, 'POST', `/${local.id}/tournaments`, { name: 'Bad timezone', season: '2026', timezone: 'not/a/timezone' })).status).toBe(400);
      expect((await call(adminId, 'POST', `/${local.id}/tournaments`, { name: 'Bad dates', season: '2026', startsAt: '2030-02-01T00:00:00Z', endsAt: '2030-01-01T00:00:00Z' })).status).toBe(400);
      expect((await call(adminId, 'POST', `/${local.id}/tournaments`, { name: 'Injected', season: '2026', status: 'live' })).status).toBe(400);
      const editionResponse = await call(adminId, 'POST', `/${local.id}/tournaments`, { name: 'First edition', season: '2026', startsAt: '2030-01-01T00:00:00Z', endsAt: '2030-02-01T00:00:00Z' });
      expect(editionResponse.status).toBe(201);
      const edition = await editionResponse.json() as { id: string; status: string; timezone: string };
      expect(edition).toMatchObject({ status: 'draft', timezone: 'Asia/Kathmandu' });
      expect((await call(userId, 'POST', `/${local.id}/tournaments`, { name: 'Duplicate', season: '2026' })).status).toBe(409);
      expect((await call(outsiderId, 'POST', `/${otherLeague.id}/tournaments`, { name: 'Same season elsewhere', season: '2026' })).status).toBe(201);
      expect((await call(scorerId, 'GET', `/${local.id}/tournaments/${edition.id}`)).status).toBe(200);
      expect((await call(scorerId, 'GET', `/${local.id}/tournaments`)).status).toBe(200);
      expect((await call(outsiderId, 'GET', `/${otherLeague.id}/tournaments/${edition.id}`)).status).toBe(404);
      expect((await call(scorerId, 'PATCH', `/${local.id}/tournaments/${edition.id}`, { name: 'Blocked' })).status).toBe(403);
      expect((await call(adminId, 'PATCH', `/${local.id}/tournaments/${edition.id}`, { startsAt: '2030-03-01T00:00:00Z' })).status).toBe(400);
      expect((await call(adminId, 'PATCH', `/${local.id}/tournaments/${edition.id}`, { name: 'Updated edition' })).status).toBe(200);
      await pool.query("update tournaments set status='live' where id=$1", [edition.id]);
      expect((await call(adminId, 'PATCH', `/${local.id}/tournaments/${edition.id}`, { name: 'Locked' })).status).toBe(409);
      expect((await call(userId, 'DELETE', `/${local.id}/staff/${userId}`)).status).toBe(400);
      expect((await call(userId, 'DELETE', `/${local.id}/staff/${adminId}`)).status).toBe(204);
      expect((await call(adminId, 'GET', `/${local.id}`)).status).toBe(404);
      expect((await call(adminId, 'POST', `/${local.id}/tournaments`, { name: 'Removed staff', season: '2028' })).status).toBe(404);
      const removedList = await (await call(adminId, 'GET', '')).json() as { data: { id: string }[] };
      expect(removedList.data.some((row) => row.id === local.id)).toBe(false);
      expect((await call(userId, 'PUT', `/${local.id}/staff`, { username: staffNames[0], role: 'scorer' })).status).toBe(200);
      expect((await call(adminId, 'GET', `/${local.id}`)).status).toBe(200);
      expect((await call(adminId, 'POST', `/${local.id}/tournaments`, { name: 'Now scorer', season: '2028' })).status).toBe(403);
    } finally {
      await pool.query('delete from tournaments where league_id=any($1::uuid[])', [leagueIds]);
      await pool.query('delete from league_members where league_id=any($1::uuid[])', [leagueIds]);
      await pool.query('delete from leagues where id=any($1::uuid[])', [leagueIds]);
      await pool.query('delete from auth_sessions where id=any($1::uuid[])', [sessionIds]);
      await pool.query('delete from users where id=any($1::uuid[])', [[adminId, scorerId, outsiderId]]);
    }
  }, 60000);

  it('manages season rosters and publishes fixtures without exposing draft schedules', async () => {
    const sessionId = id(), scorerId = id(), scorerSessionId = id();
    const leagueIds: string[] = [];
    const ownerToken = await new JwtService().signAsync(
      { sub: userId, sid: sessionId, tokenUse: 'access' },
      { secret: process.env.JWT_SECRET!, issuer: 'local-fantasy-api', audience: 'local-fantasy-clients', algorithm: 'HS256', expiresIn: 900 },
    );
    const scorerToken = await new JwtService().signAsync(
      { sub: scorerId, sid: scorerSessionId, tokenUse: 'access' },
      { secret: process.env.JWT_SECRET!, issuer: 'local-fantasy-api', audience: 'local-fantasy-clients', algorithm: 'HS256', expiresIn: 900 },
    );
    const call = (method: string, path: string, body?: object, token = ownerToken) => fetch(`${origin}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    const create = async (path: string, body: object) => {
      const response = await call('POST', path, body);
      if (response.status !== 201) throw new Error(`Create ${path} returned ${response.status}: ${await response.text()}`);
      return await response.json() as { id: string };
    };

    try {
      await pool.query("insert into auth_sessions (id,user_id,refresh_token_hash,expires_at) values ($1,$2,$3,now()+interval '1 day')", [sessionId, userId, randomBytes(32).toString('hex')]);
      const local = await create('/api/leagues', { name: 'Roster trial' });
      leagueIds.push(local.id);
      await pool.query('insert into users (id,username,email,password_hash) values ($1,$2,$3,$4)', [scorerId, `scorer-${scorerId}`, `${scorerId}@example.invalid`, 'test-only']);
      await pool.query("insert into auth_sessions (id,user_id,refresh_token_hash,expires_at) values ($1,$2,$3,now()+interval '1 day')", [scorerSessionId, scorerId, randomBytes(32).toString('hex')]);
      await pool.query("insert into league_members (league_id,user_id,role) values ($1,$2,'scorer')", [local.id, scorerId]);
      const independent = await create('/api/leagues', { name: 'Independent league' });
      leagueIds.push(independent.id);
      const base = `/api/leagues/${local.id}`;
      const first = await create(`${base}/tournaments`, { name: 'First', season: '2026' });
      const next = await create(`${base}/tournaments`, { name: 'Next', season: '2027' });
      const a = await create(`${base}/teams`, { name: 'Home XI', code: 'HOME' });
      const b = await create(`${base}/teams`, { name: 'Away XI', code: 'AWAY' });
      const foreignTeam = await create(`/api/leagues/${independent.id}/teams`, { name: 'Home XI', code: 'HOME' });
      expect((await call('POST', `${base}/teams`, { name: 'home xi', code: 'HX' })).status).toBe(409);
      const player = await create(`${base}/players`, { name: 'Roster-only Ram', role: 'BAT' });
      expect((await call('PATCH', `${base}/players/${player.id}`, { name: null })).status).toBe(400);
      const year1 = `${base}/tournaments/${first.id}`;
      const year2 = `${base}/tournaments/${next.id}`;
      expect((await call('PUT', `${year1}/teams/${foreignTeam.id}`)).status).toBe(404);
      expect((await call('PUT', `${year1}/players/${player.id}`, { teamId: a.id })).status).toBe(404);
      for (const [path, team] of [[year1, a], [year1, b], [year2, b]] as const) {
        expect((await call('PUT', `${path}/teams/${team.id}`)).status).toBe(204);
      }
      expect((await call('PUT', `${year1}/players/${player.id}`, { teamId: a.id, price: 12 })).status).toBe(400);
      expect((await call('PUT', `${year1}/players/${player.id}`, { teamId: a.id })).status).toBe(204);
      expect((await call('PUT', `${year2}/players/${player.id}`, { teamId: b.id, role: 'AR' })).status).toBe(204);
      const oldRoster = await (await call('GET', `${year1}/players`)).json() as { data: { id: string }[] };
      const newRoster = await (await call('GET', `${year2}/players`)).json();
      expect(oldRoster.data).toMatchObject([{ playerId: player.id, teamId: a.id, role: 'BAT' }]);
      expect(newRoster).toMatchObject({ data: [{ playerId: player.id, teamId: b.id, role: 'AR' }] });
      expect((await call('DELETE', `${year1}/teams/${a.id}`)).status).toBe(409);
      const staffSchedule = `${year1}/schedule`;
      const publicSchedule = `${origin}/api/tournaments/${first.id}/schedule`;
      const reportBase = `${origin}/api/tournaments/${first.id}/reports`;
      const report = async (path: string) => {
        const response = await fetch(`${reportBase}/${path}`);
        if (response.status !== 200) throw new Error(`Report ${path} returned ${response.status}: ${await response.text()}`);
        return await response.json();
      };
      for (const path of ['results', 'standings', 'players']) {
        expect((await fetch(`${reportBase}/${path}`)).status).toBe(404);
      }
      const details = { matchNumber: 1, team1Id: a.id, team2Id: b.id, date: '2030-02-01T10:00:00+05:45', venue: 'Ground' };
      expect((await fetch(publicSchedule)).status).toBe(404);
      expect((await fetch(`${origin}${staffSchedule}`)).status).toBe(401);
      expect((await call('PUT', `${staffSchedule}/publish`)).status).toBe(409);
      expect((await call('POST', `${staffSchedule}/fixtures`, { ...details, team2Id: a.id })).status).toBe(400);
      expect((await call('POST', `${staffSchedule}/fixtures`, { ...details, team2Id: foreignTeam.id })).status).toBe(400);
      const temporary = await create(`${staffSchedule}/fixtures`, { ...details, matchNumber: 2 });
      expect((await call('DELETE', `${staffSchedule}/fixtures/${temporary.id}`)).status).toBe(204);
      const { id: fixture } = await create(`${staffSchedule}/fixtures`, details);
      expect((await call('POST', `${staffSchedule}/fixtures`, details)).status).toBe(409);
      expect((await call('PATCH', `${year2}/schedule/fixtures/${fixture}`, { venue: 'Wrong tournament' })).status).toBe(404);
      expect((await call('PATCH', `${staffSchedule}/fixtures/${fixture}`, { venue: 'New Ground' })).status).toBe(204);
      expect((await call('PATCH', `${staffSchedule}/fixtures/${fixture}/status`, { status: 'live' })).status).toBe(409);
      const draftSchedule = await call('GET', staffSchedule);
      expect(await draftSchedule.json()).toMatchObject({ publishedAt: null, data: [{ id: fixture, venue: 'New Ground' }] });
      expect((await fetch(publicSchedule)).status).toBe(404);

      const published = await call('PUT', `${staffSchedule}/publish`);
      expect(published.status).toBe(200);
      const directory = await (await fetch(`${origin}/api/tournaments`)).json() as PublicTournamentPageDto;
      expect(directory.pageSize).toBe(16);
      expect(directory.data).toContainEqual({
        id: first.id, name: 'First', leagueName: 'Roster trial', season: '2026', timezone: 'Asia/Kathmandu',
      });
      expect(directory.data.some((item) => item.id === next.id)).toBe(false);
      expect((await fetch(`${publicSchedule}?status=invalid`)).status).toBe(400);
      expect((await fetch(`${publicSchedule}?order=invalid`)).status).toBe(400);
      expect(await report('results')).toMatchObject({ data: [] });
      expect(await report('standings')).toMatchObject({ data: [
        { rank: 1, team: { id: b.id }, played: 0, points: 0, netRunRate: null },
        { rank: 1, team: { id: a.id }, played: 0, points: 0, netRunRate: null },
      ] });
      expect((await fetch(`${reportBase}/players?category=invalid`)).status).toBe(400);
      const publishedBody = await published.json();
      const repeated = await call('PUT', `${staffSchedule}/publish`);
      expect(await repeated.json()).toEqual(publishedBody);
      const visible = await fetch(publicSchedule);
      expect(visible.status).toBe(200);
      expect(await visible.json()).toMatchObject({
        timezone: 'Asia/Kathmandu',
        data: [{ id: fixture, venue: 'New Ground', date: '2030-02-01T04:15:00.000Z', team1: { id: a.id }, team2: { id: b.id }, status: 'upcoming' }],
      });
      expect((await call('DELETE', `${staffSchedule}/fixtures/${fixture}`)).status).toBe(409);
      expect((await call('PATCH', `${staffSchedule}/fixtures/${fixture}/status`, { status: 'live' })).status).toBe(204);
      expect((await call('PATCH', `${staffSchedule}/fixtures/${fixture}`, { venue: 'Late change' })).status).toBe(409);
      expect((await call('PATCH', `${staffSchedule}/fixtures/${fixture}/status`, { status: 'cancelled' })).status).toBe(204);
      expect((await call('PATCH', `${staffSchedule}/fixtures/${fixture}/status`, { status: 'live' })).status).toBe(409);
      expect(await (await fetch(publicSchedule)).json()).toMatchObject({ data: [{ id: fixture, status: 'cancelled' }] });
      const homePartner = await create(`${base}/players`, { name: 'Home partner', role: 'AR' });
      const awayBowler = await create(`${base}/players`, { name: 'Away bowler', role: 'BWL' });
      const awayKeeper = await create(`${base}/players`, { name: 'Away keeper', role: 'WK' });
      for (const [profile, teamId] of [[homePartner, a.id], [awayBowler, b.id], [awayKeeper, b.id]] as const) {
        expect((await call('PUT', `${year1}/players/${profile.id}`, { teamId })).status).toBe(204);
      }
      const roster = await (await call('GET', `${year1}/players`)).json() as { data: { id: string; playerId: string }[] };
      const registration = (profile: { id: string }) => roster.data.find((row) => row.playerId === profile.id)!.id;
      const ram = registration(player), partner = registration(homePartner);
      const bowler = registration(awayBowler), keeper = registration(awayKeeper);
      const scoredFixture = await create(`${staffSchedule}/fixtures`, { ...details, matchNumber: 3 });
      const staffCard = `${staffSchedule}/fixtures/${scoredFixture.id}/scorecard`;
      const publicCard = `${origin}/api/tournaments/${first.id}/fixtures/${scoredFixture.id}/scorecard`;
      expect((await fetch(publicCard)).status).toBe(404);
      expect((await call('PATCH', `${staffSchedule}/fixtures/${scoredFixture.id}/status`, { status: 'live' })).status).toBe(204);
      const setup = await call('PUT', `${staffCard}/lineups`, { overs: 1, team1: [ram, partner], team2: [bowler, keeper] }, scorerToken);
      expect(setup.status).toBe(200);
      let version = 0;
      const play = async (path: string, data: object, method = 'POST') => {
        const token = path === 'publish' || path === 'correction' ? ownerToken : scorerToken;
        const response = await call(method, `${staffCard}/${path}`, { ...data, version }, token);
        if (response.status !== 200) throw new Error(`${path} failed with ${response.status}: ${await response.text()}`);
        const result = await response.json() as { version: number; revision?: number; winnerTeamId?: string };
        version = result.version;
        return result;
      };
      await play('innings', { teamId: a.id, strikerId: ram, nonStrikerId: partner });
      await play('bowler', { playerId: bowler }, 'PUT');
      const competing = await Promise.all([
        call('POST', `${staffCard}/deliveries`, { version, batRuns: 1 }),
        call('POST', `${staffCard}/deliveries`, { version, batRuns: 1 }),
      ]);
      expect(competing.map((response) => response.status).sort()).toEqual([200, 409]);
      version++;
      const batchPath = `${staffCard}/actions/bulk`;
      const actions = [
        { kind: 'ball', batRuns: 0, extra: 'wide' },
        { kind: 'ball', batRuns: 0, extra: 'no_ball' },
      ];
      const offline = { version, actions, allowReplay: true };
      const sync = (body: object) => call('POST', batchPath, body, scorerToken);
      expect((await sync({ ...offline, allowReplay: 'true' })).status).toBe(400);
      const uploads = await Promise.all([sync(offline), sync(offline)]);
      for (const upload of uploads) {
        expect(upload.status).toBe(200);
        expect(await upload.json()).toEqual({ version: version + actions.length });
      }
      expect((await sync({ version, actions })).status).toBe(409);
      expect((await sync({ ...offline, actions: [...actions].reverse() })).status).toBe(409);
      expect((await call('POST', batchPath, offline, ownerToken)).status).toBe(409);
      version += actions.length;
      const invalidWicket = await call('POST', `${staffCard}/deliveries`, { version, batRuns: 0, dismissal: 'bowled', dismissedPlayerId: partner });
      expect(invalidWicket.status).toBe(400);
      const liveCard = await (await fetch(publicCard)).json();
      expect(liveCard).not.toHaveProperty('version');
      expect(liveCard).not.toHaveProperty('correcting');
      expect(liveCard).toMatchObject({
        team1: { id: a.id, name: 'Home XI', code: 'HOME' },
        team2: { id: b.id, name: 'Away XI', code: 'AWAY' },
        official: null, innings: [{ runs: 3, extras: 2, legalBalls: 1, strikerId: partner, bowlerId: bowler, freeHit: true }],
      });
      const scoredSchedule = async () => (await (await fetch(publicSchedule)).json() as ScheduleDto)
        .data.find(({ id }) => id === scoredFixture.id);
      expect(await scoredSchedule()).toMatchObject({ status: 'live', hasScorecard: true, officialResult: null });
      expect((await call('POST', `${staffCard}/publish`, { version })).status).toBe(409);
      await play('deliveries', { batRuns: 0 });
      expect((await sync(offline)).status).toBe(409);
      await play('deliveries', { batRuns: 0, dismissal: 'caught', dismissedPlayerId: partner, fielderIds: [keeper] });
      await play('innings', { teamId: b.id, strikerId: keeper, nonStrikerId: bowler });
      await play('bowler', { playerId: ram }, 'PUT');
      await play('deliveries', { batRuns: 4, boundary: 4 });
      expect((await call('POST', `${staffCard}/publish`, { version }, scorerToken)).status).toBe(403);
      const result = await play('publish', {});
      expect(result).toMatchObject({ revision: 1, winnerTeamId: b.id, marginRuns: null, marginWickets: 1 });
      expect(await (await fetch(publicCard)).json()).toMatchObject({ status: 'completed', official: { revision: 1, marginWickets: 1 }, innings: [{ runs: 3 }, { runs: 4, closed: true }] });
      expect(await scoredSchedule()).toMatchObject({
        status: 'completed',
        officialResult: {
          outcome: 'team_win', winnerTeamId: b.id, marginRuns: null, marginWickets: 1,
          innings: [
            { number: 1, battingTeamId: a.id, runs: 3, wickets: 1, legalBalls: 3 },
            { number: 2, battingTeamId: b.id, runs: 4, wickets: 0, legalBalls: 1 },
          ],
        },
      });
      expect(await report('standings')).toMatchObject({ data: [
        { rank: 1, team: { id: b.id }, points: 2, netRunRate: 21, netRunRateMatches: 1 },
        { rank: 2, team: { id: a.id }, points: 0, netRunRate: -21, netRunRateMatches: 1 },
      ] });
      await play('correction', {});
      await play('undo', {});
      expect(await (await fetch(publicCard)).json()).toMatchObject({ official: { revision: 1 }, innings: [{ runs: 3 }, { runs: 4 }] });
      expect((await scoredSchedule())?.officialResult?.innings.map(({ runs }) => runs)).toEqual([3, 4]);
      expect(await (await call('GET', staffCard)).json()).toMatchObject({ correcting: true, innings: [{ runs: 3 }, { runs: 0 }] });
      expect(await report('results')).toMatchObject({ data: [{ fixtureId: scoredFixture.id, revision: 1, innings: [{ runs: 3 }, { runs: 4 }] }] });
      await play('deliveries', { batRuns: 6, boundary: 6 });
      expect(await play('publish', {})).toMatchObject({ revision: 2, winnerTeamId: b.id });
      expect((await scoredSchedule())?.officialResult?.innings.map(({ runs }) => runs)).toEqual([3, 6]);
      const revisions = await pool.query('select revision, status, cricket_card from match_stat_revisions where match_id=$1 order by revision', [scoredFixture.id]);
      expect(revisions.rows.map((row) => [row.revision, row.status, row.cricket_card.innings[1].runs])).toEqual([
        [1, 'superseded', 4], [2, 'published', 6],
      ]);
      const stats = await pool.query(`
        select s.value::int as value from player_match_stats s
        join match_stat_revisions r on r.id=s.revision_id
        join stat_definitions d on d.id=s.stat_definition_id
        where r.match_id=$1 and r.status='published' and s.tournament_player_id=$2 and d.key='sixes'
      `, [scoredFixture.id, keeper]);
      expect(stats.rows).toEqual([{ value: 1 }]);

      const returnFixture = await create(`${staffSchedule}/fixtures`, { ...details, matchNumber: 4 });
      const abandonedFixture = await create(`${staffSchedule}/fixtures`, { ...details, matchNumber: 5 });
      const returnRevision = id(), abandonedRevision = id();
      await pool.query('insert into cricket_scoring (match_id,overs) values ($1,1),($2,1)', [returnFixture.id, abandonedFixture.id]);
      await pool.query(
        "insert into match_stat_revisions (id,match_id,tournament_id,revision,status,submitted_by,published_at) values ($1,$2,$3,1,'published',$4,now()),($5,$6,$3,1,'published',$4,now())",
        [returnRevision, returnFixture.id, first.id, userId, abandonedRevision, abandonedFixture.id],
      );
      await pool.query(
        "insert into match_results (revision_id,match_id,tournament_id,outcome,winner_team_id) values ($1,$2,$3,'team_win',$4),($5,$6,$3,'no_result',null)",
        [returnRevision, returnFixture.id, first.id, a.id, abandonedRevision, abandonedFixture.id],
      );
      await pool.query(
        'insert into cricket_innings (revision_id,match_id,tournament_id,number,batting_team_id,bowling_team_id,runs,wickets,legal_balls,extras) values ($1,$2,$3,1,$4,$5,10,0,6,0),($1,$2,$3,2,$5,$4,9,0,6,0),($6,$7,$3,1,$4,$5,100,0,6,0),($6,$7,$3,2,$5,$4,50,0,6,0)',
        [returnRevision, returnFixture.id, first.id, a.id, b.id, abandonedRevision, abandonedFixture.id],
      );
      expect(await report('standings')).toMatchObject({ data: [
        { rank: 1, team: { id: b.id }, played: 3, won: 1, lost: 1, noResult: 1, points: 3, netRunRate: 6.357, netRunRateMatches: 2 },
        { rank: 2, team: { id: a.id }, played: 3, won: 1, lost: 1, noResult: 1, points: 3, netRunRate: -6.357, netRunRateMatches: 2 },
      ] });
      expect(await report('results')).toMatchObject({ data: [
        { fixtureId: abandonedFixture.id, outcome: 'no_result' },
        { fixtureId: returnFixture.id, winnerTeamId: a.id },
        { fixtureId: scoredFixture.id, revision: 2, innings: [{ runs: 3 }, { runs: 6 }] },
      ] });
      expect(await report('players')).toMatchObject({ category: 'batting', data: [
        { registrationId: keeper, matches: 1, rank: 1, metrics: { runs: 6, sixes: 1, fours: 0 }, strikeRate: 600 },
        { registrationId: ram, rank: 2, metrics: { runs: 1 } },
        { registrationId: partner, rank: 3, metrics: { runs: 0, balls_faced: 3 } },
      ] });
      expect(await report('players?category=bowling')).toMatchObject({ data: [
        { registrationId: bowler, rank: 1, metrics: { wickets: 1, balls_bowled: 3 }, economy: 6 },
        { registrationId: ram, rank: 2, metrics: { wickets: 0 }, economy: 36 },
      ] });
      expect(await report('players?category=fielding')).toMatchObject({ data: [
        { registrationId: keeper, rank: 1, metrics: { catches: 1 }, dismissalsInvolved: 1 },
      ] });
      expect(await report('standings?page=2')).toMatchObject({ page: 2, pageSize: 16, data: [] });

      await pool.query('insert into match_players (match_id,tournament_id,tournament_player_id) values ($1,$2,$3)', [fixture, first.id, oldRoster.data[0]!.id]);
      expect((await call('PUT', `${year1}/players/${player.id}`, { teamId: b.id })).status).toBe(409);
      expect((await call('DELETE', `${year1}/players/${player.id}`)).status).toBe(409);
      expect((await call('DELETE', `${year2}/players/${player.id}`)).status).toBe(204);
      expect((await call('DELETE', `${year2}/teams/${b.id}`)).status).toBe(204);
      const legacy = await (await fetch(`${origin}/api/players`)).json() as { data: { id: string }[] };
      expect(legacy.data.some((row) => row.id === player.id)).toBe(false);
      expect(legacy.data.some((row) => row.id === playerA)).toBe(true);
      const publicMatches = await (await fetch(`${origin}/api/matches`)).json() as { data: { id: string }[] };
      expect(publicMatches.data.some((row) => row.id === fixture)).toBe(false);
      expect(publicMatches.data.some((row) => row.id === legacyMatch)).toBe(true);

      await pool.query(`
        insert into matches (tournament_id, match_number, team1_id, team2_id, date, venue, status)
        select $1, n, $2, $3, '2031-01-01', 'Ground',
          (case when n = 36 then 'live' when n = 20 then 'locked' else 'upcoming' end)::match_status
        from generate_series(20,36) n
      `, [first.id, a.id, b.id]);
      const schedule = async (query: string) => (await fetch(`${publicSchedule}?${query}`)).json() as Promise<ScheduleDto>;
      const firstPage = await schedule('page=1');
      expect(firstPage.data).toHaveLength(16);
      expect(firstPage.data.some((item) => item.status === 'live')).toBe(false);
      expect(await schedule('status=all')).toEqual(firstPage);
      expect(await schedule('status=live')).toMatchObject({ page: 1, data: [{ matchNumber: 36 }] });
      expect(await schedule('status=upcoming')).toMatchObject({ data: expect.arrayContaining([
        expect.objectContaining({ matchNumber: 20, status: 'locked' }),
      ]) });
      expect(await schedule('status=completed')).toMatchObject({ data: [{ id: scoredFixture.id }] });
      const ascPages = [...firstPage.data, ...(await schedule('order=asc&page=2')).data];
      const descPages = [...(await schedule('order=desc&page=1')).data, ...(await schedule('order=desc&page=2')).data];
      expect(ascPages.map(({ matchNumber }) => matchNumber)).toEqual([1, 3, 4, 5, ...Array.from({ length: 17 }, (_, i) => i + 20)]);
      expect(descPages.map(({ id }) => id)).toEqual(ascPages.map(({ id }) => id).reverse());
      expect(ascPages.find(({ id }) => id === returnFixture.id)?.officialResult).toMatchObject({
        outcome: 'team_win', winnerTeamId: a.id, marginRuns: null, marginWickets: null,
      });
    } finally {
      for (const table of ['player_match_stats', 'cricket_innings', 'match_results', 'match_stat_revisions']) {
        await pool.query(`delete from ${table} where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))`, [leagueIds]);
      }
      for (const table of ['cricket_plays', 'cricket_scoring']) {
        await pool.query(`delete from ${table} where match_id in (select m.id from matches m join tournaments t on t.id=m.tournament_id where t.league_id=any($1::uuid[]))`, [leagueIds]);
      }
      for (const table of ['match_players', 'matches', 'tournament_rounds', 'tournament_players', 'tournament_teams']) {
        await pool.query(`delete from ${table} where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))`, [leagueIds]);
      }
      await pool.query('delete from tournaments where league_id=any($1::uuid[])', [leagueIds]);
      await pool.query('delete from players where league_id=any($1::uuid[])', [leagueIds]);
      await pool.query('delete from teams where league_id=any($1::uuid[])', [leagueIds]);
      await pool.query('delete from league_members where user_id=$1', [scorerId]);
      await pool.query('delete from leagues where id=any($1::uuid[])', [leagueIds]);
      await pool.query('delete from auth_sessions where id=any($1::uuid[])', [[sessionId, scorerSessionId]]);
      await pool.query('delete from users where id=$1', [scorerId]);
    }
  }, 30000);

  it('carries the latest historical squad version forward without changing the earlier snapshot', async () => {
    const { rows } = await client.query(
      'select id, version, accepted_at from fantasy_squads where entry_id = $1 order by version',
      [entry],
    );
    expect(rows).toEqual([
      { id: squad, version: 1, accepted_at: null },
      { id: laterSquad, version: 2, accepted_at: expect.any(Date) },
    ]);
  });

  it('keeps legacy fixtures unassigned after migration', async () => {
    const { rows } = await client.query('select tournament_id, round_id from matches where id = $1', [legacyMatch]);
    expect(rows[0]).toEqual({ tournament_id: null, round_id: null });
  });

  it('preserves fractional tournament prices', async () => {
    const { rows } = await client.query('select price from tournament_players where id = $1', [rosterA]);
    expect(rows[0].price).toBe('9.50');
  });

  it('rejects a player from a different tournament in a squad', async () => {
    await rejectsSql('23503', 'insert into fantasy_squad_picks (squad_id,tournament_id,tournament_player_id,slot,purchase_price,is_starting) values ($1,$2,$3,2,10,true)', [squad, tournament, otherRoster]);
  });

  it('rejects a fixture using a round from another tournament', async () => {
    await rejectsSql('23503', 'insert into matches (tournament_id,round_id,match_number,team1_id,team2_id,venue,date) values ($1,$2,2,$3,$4,$5,now())', [tournament, otherRound, teamA, teamB, 'Ground']);
  });

  it('rejects two captains in a squad', async () => {
    await rejectsSql('23505', 'insert into fantasy_squad_picks (squad_id,tournament_id,tournament_player_id,slot,purchase_price,is_starting,is_captain) values ($1,$2,$3,2,10,true,true)', [squad, tournament, rosterB]);
  });

  it('rejects a second published stats revision for the same match', async () => {
    await rejectsSql('23505', 'insert into match_stat_revisions (match_id,tournament_id,revision,status,submitted_by,published_at) values ($1,$2,2,$3,$4,now())', [match, tournament, 'published', userId]);
  });

  it('rejects impossible cricket wickets', async () => {
    await rejectsSql('23514', 'update cricket_innings set wickets = 11 where revision_id = $1', [revision]);
  });

  it('rejects duplicate fantasy entries for the same user and tournament', async () => {
    await rejectsSql('23505', 'insert into fantasy_entries (tournament_id,user_id,name) values ($1,$2,$3)', [tournament, userId, 'Duplicate']);
  });

  it('links one tournament entry to multiple private groups and blocks cross-tournament memberships', async () => {
    const { rows } = await client.query('select count(*)::int as groups from fantasy_group_memberships where entry_id = $1 and is_active = true', [entry]);
    expect(rows[0].groups).toBe(2);
    await rejectsSql('23503', 'insert into fantasy_group_memberships (fantasy_league_id,entry_id,tournament_id) values ($1,$2,$3)', [otherFantasy, entry, tournament]);
  });

  it('enforces tournament fantasy config ruleset scope and unbudgeted rules', async () => {
    await rejectsSql('23514', 'insert into tournament_fantasy_configs (tournament_id,is_open) values ($1,true)', [otherTournament]);
    await rejectsSql('23503', 'insert into tournament_fantasy_configs (tournament_id,published_rule_set_id,is_open,opened_at) values ($1,$2,true,now())', [otherTournament, rules]);
    const freeRules = id();
    await client.query('insert into fantasy_rule_sets (id,tournament_id,name,version,squad_size,starting_size,budget,max_per_team,transfer_limit,captain_multiplier,role_limits) values ($1,$2,$3,1,2,2,null,null,3,2,$4)', [freeRules, otherTournament, 'Unbudgeted', '{}']);
    const { rows } = await client.query('select budget, max_per_team from fantasy_rule_sets where id = $1', [freeRules]);
    expect(rows[0]).toEqual({ budget: null, max_per_team: null });
  });

  it('counts transfers across rounds against one tournament allowance and supports multi-swap requests', async () => {
    const req1 = id(), req2 = id(), transferReqId = id();
    await client.query('insert into fantasy_transfer_requests (id,entry_id,tournament_id,round_id,request_id,response_payload) values ($1,$2,$3,$4,$5,$6)', [transferReqId, entry, tournament, round1, req1, '{"ok":true}']);
    await client.query('insert into fantasy_transfers (entry_id,tournament_id,round_id,transfer_request_id,outgoing_player_id,incoming_player_id,sale_price,purchase_price,request_id) values ($1,$2,$3,$4,$5,$6,9.5,8.5,$7),($1,$2,$8,null,$6,$5,null,null,$9)', [entry, tournament, round1, transferReqId, rosterA, rosterB, req1, round2, req2]);
    const { rows } = await client.query('select r.transfer_limit, count(t.id)::int as used from fantasy_entries e join tournament_fantasy_configs c on c.tournament_id=e.tournament_id join fantasy_rule_sets r on r.id=c.published_rule_set_id left join fantasy_transfers t on t.entry_id=e.id where e.id=$1 group by r.transfer_limit', [entry]);
    expect(rows[0]).toEqual({ transfer_limit: 3, used: 2 });
    await rejectsSql('23505', 'insert into fantasy_transfer_requests (entry_id,tournament_id,round_id,request_id) values ($1,$2,$3,$4)', [entry, tournament, round1, req1]);
  });

  it('joins published stats, policy weights and historical captain picks with exact decimals', async () => {
    const { rows } = await client.query('select (s.value * r.points_per_unit * p.captain_multiplier)::numeric(16,4) as points from player_match_stats s join fantasy_scoring_rules r on r.stat_definition_id=s.stat_definition_id join fantasy_rule_sets p on p.id=r.rule_set_id join fantasy_squad_picks pick on pick.tournament_player_id=s.tournament_player_id where s.revision_id=$1 and p.id=$2 and pick.squad_id=$3 and pick.is_captain', [revision, rules, squad]);
    expect(rows[0].points).toBe('100.0000');
    await client.query('insert into fantasy_entry_match_points (run_id,entry_id,squad_id,tournament_id,round_id,points) values ($1,$2,$3,$4,$5,$6)', [run, entry, squad, tournament, round1, rows[0].points]);
  });

  it('rejects two current calculations for the same tournament match', async () => {
    await rejectsSql('23505', 'insert into scoring_runs (tournament_id,match_id,round_id,revision_id,rule_set_id,engine_version,status,is_current,completed_at) values ($1,$2,$3,$4,$5,$6,$7,true,now())', [tournament, match, round1, revision, rules, 'other-engine', 'completed']);
  });

  it('rejects awarding a match to a squad from another round', async () => {
    await rejectsSql('23503', 'insert into fantasy_entry_match_points (run_id,entry_id,squad_id,tournament_id,round_id,points) values ($1,$2,$3,$4,$5,100)', [run, entry, laterSquad, tournament, round1]);
  });

  it('configures fantasy from a published schedule and records the first live transition', async () => {
    const jwt = new JwtService();
    const ownerId = id(), scorerId = id();
    const leagueIds: string[] = [];
    const tokenFor = async (sub: string) => {
      const sid = id();
      await pool.query('insert into auth_sessions (id,user_id,refresh_token_hash,expires_at) values ($1,$2,$3,now()+interval \'1 day\')', [sid, sub, id()]);
      return jwt.signAsync({ sub, sid, tokenUse: 'access' }, { secret: process.env.JWT_SECRET!, issuer: 'local-fantasy-api', audience: 'local-fantasy-clients', algorithm: 'HS256', expiresIn: 900 });
    };
    await pool.query(
      'insert into users (id,username,email,password_hash) values ($1,$2,$3,$4),($5,$6,$7,$8)',
      [ownerId, `f-own-${ownerId.slice(0, 8)}`, `f-own-${ownerId}@example.invalid`, 'test-only', scorerId, `f-scr-${scorerId.slice(0, 8)}`, `f-scr-${scorerId}@example.invalid`, 'test-only'],
    );
    const ownerToken = await tokenFor(ownerId);
    const scorerToken = await tokenFor(scorerId);
    const call = (method: string, path: string, body?: unknown, token = ownerToken) => fetch(`${origin}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

    try {
      const lg = await (await call('POST', '/api/leagues', { name: 'Fantasy Setup League' })).json() as { id: string };
      leagueIds.push(lg.id);
      await call('PUT', `/api/leagues/${lg.id}/staff`, { username: `f-scr-${scorerId.slice(0, 8)}`, role: 'scorer' });
      const tr = await (await call('POST', `/api/leagues/${lg.id}/tournaments`, { name: 'Spring Cup', season: '2030' })).json() as { id: string };
      const tBase = `/api/leagues/${lg.id}/tournaments/${tr.id}`;
      const fBase = `${tBase}/fantasy`;

      const t1 = await (await call('POST', `/api/leagues/${lg.id}/teams`, { name: 'Alpha XI', code: 'ALP' })).json() as { id: string };
      const t2 = await (await call('POST', `/api/leagues/${lg.id}/teams`, { name: 'Beta XI', code: 'BET' })).json() as { id: string };
      await call('PUT', `${tBase}/teams/${t1.id}`);
      await call('PUT', `${tBase}/teams/${t2.id}`);

      const p1 = await (await call('POST', `/api/leagues/${lg.id}/players`, { name: 'Batter One', role: 'BAT' })).json() as { id: string };
      const p2 = await (await call('POST', `/api/leagues/${lg.id}/players`, { name: 'Bowler One', role: 'BWL' })).json() as { id: string };
      const p3 = await (await call('POST', `/api/leagues/${lg.id}/players`, { name: 'Allrounder One', role: 'AR' })).json() as { id: string };
      await call('PUT', `${tBase}/players/${p1.id}`, { teamId: t1.id });
      await call('PUT', `${tBase}/players/${p2.id}`, { teamId: t2.id });
      await call('PUT', `${tBase}/players/${p3.id}`, { teamId: t2.id });
      const roster = await (await call('GET', `${tBase}/players`)).json() as { data: { id: string; playerId: string }[] };
      expect(roster.data).toHaveLength(3);

      const delayed = await (await call('POST', `${tBase}/schedule/fixtures`, { matchNumber: 1, team1Id: t1.id, team2Id: t2.id, venue: 'Main', date: '2020-01-01T10:00:00Z' })).json() as { id: string };
      const tied = await (await call('POST', `${tBase}/schedule/fixtures`, { matchNumber: 3, team1Id: t1.id, team2Id: t2.id, venue: 'Main', date: '2020-01-01T10:00:00Z' })).json() as { id: string };
      const later = await (await call('POST', `${tBase}/schedule/fixtures`, { matchNumber: 2, team1Id: t1.id, team2Id: t2.id, venue: 'Main', date: '2020-01-02T10:00:00Z' })).json() as { id: string };
      const status = `${tBase}/schedule/fixtures/${delayed.id}/status`;
      const navigation = `/api/tournaments/${tr.id}/fantasy/matches/navigation`;
      expect((await call('GET', navigation)).status).toBe(404);

      // Scorer can read setup, cannot write
      expect((await call('GET', fBase, undefined, scorerToken)).status).toBe(200);
      expect((await call('PUT', `${fBase}/rules`, { name: 'Nope', squadSize: 2, startingSize: 2, transferLimit: 2, captainMultiplier: '2.00', scoringRules: [{ statKey: 'runs', pointsPerUnit: '1' }] }, scorerToken)).status).toBe(403);

      // Invalid role limits rejected
      expect((await call('PUT', `${fBase}/rules`, { name: 'Bad', squadSize: 2, startingSize: 2, transferLimit: 2, captainMultiplier: '2.00', roleLimits: { BAT: { min: 3, max: 3 } }, scoringRules: [{ statKey: 'runs', pointsPerUnit: '1' }] })).status).toBe(400);

      // Valid budgeted ruleset
      const rulesRes = await call('PUT', `${fBase}/rules`, {
        name: 'Cup Rules',
        squadSize: 2,
        startingSize: 2,
        budget: '20.00',
        maxPerTeam: 2,
        transferLimit: 5,
        captainMultiplier: '2.00',
        roleLimits: { BAT: { min: 1, max: 2 }, BWL: { min: 1, max: 2 } },
        scoringRules: [
          { statKey: 'runs', pointsPerUnit: '1.0000' },
          { statKey: 'wickets', pointsPerUnit: '25.0000' },
        ],
      });
      expect(rulesRes.status).toBe(200);

      expect((await call('POST', `${fBase}/publish`)).status).toBe(409);
      expect((await call('PUT', `${tBase}/schedule/publish`)).status).toBe(200);
      expect((await call('POST', `${fBase}/publish`, undefined, scorerToken)).status).toBe(403);
      expect((await call('POST', `${fBase}/rounds`, {})).status).toBe(404);
      expect((await call('PATCH', `${fBase}/fixtures/${delayed.id}/round`, {})).status).toBe(404);

      // Publish fails before pricing active players
      expect((await call('POST', `${fBase}/publish`)).status).toBe(409);

      // Price players too high for 20.00 budget -> publish fails
      expect((await call('PATCH', `${fBase}/players`, { players: roster.data.map((r) => ({ registrationId: r.id, price: '15.00' })) })).status).toBe(204);
      expect((await call('POST', `${fBase}/publish`)).status).toBe(409);

      // Valid prices -> publish succeeds (and is idempotent)
      expect((await call('PATCH', `${fBase}/players`, { players: roster.data.map((r, i) => ({ registrationId: r.id, price: i === 0 ? '9.50' : '8.50' })) })).status).toBe(204);
      const pub1 = await call('POST', `${fBase}/publish`);
      expect(pub1.status).toBe(201);
      const pubBody = await pub1.json() as { isOpen: boolean; publishedRuleSetId: string };
      expect(pubBody.isOpen).toBe(true);
      const pub2 = await (await call('POST', `${fBase}/publish`)).json() as { publishedRuleSetId: string };
      expect(pub2.publishedRuleSetId).toBe(pubBody.publishedRuleSetId);

      const defaultNavigation = await call('GET', navigation);
      expect(defaultNavigation.status).toBe(200);
      expect(await defaultNavigation.json()).toMatchObject({
        current: {
          id: delayed.id, matchNumber: 1, status: 'upcoming', date: '2020-01-01T10:00:00.000Z',
          team1: { id: t1.id, name: 'Alpha XI', code: 'ALP' },
          team2: { id: t2.id, name: 'Beta XI', code: 'BET' },
        },
        previous: null,
        next: { id: tied.id, matchNumber: 3 },
      });
      const middleNavigation = await call('GET', `${navigation}?matchId=${tied.id}`);
      expect(middleNavigation.status).toBe(200);
      expect(await middleNavigation.json()).toMatchObject({
        current: { id: tied.id }, previous: { id: delayed.id }, next: { id: later.id, matchNumber: 2 },
      });
      const lastNavigation = await call('GET', `${navigation}?matchId=${later.id}`);
      expect(lastNavigation.status).toBe(200);
      expect(await lastNavigation.json()).toMatchObject({
        current: { id: later.id }, previous: { id: tied.id }, next: null,
      });
      expect((await call('GET', `${navigation}?matchId=${legacyMatch}`)).status).toBe(404);
      expect((await call('GET', `${navigation}?matchId=invalid`)).status).toBe(400);

      // Freeze checks: rules and prices frozen after launch; isActive still allowed
      expect((await call('PUT', `${fBase}/rules`, { name: 'Changed', squadSize: 2, startingSize: 2, transferLimit: 5, captainMultiplier: '2.00', scoringRules: [{ statKey: 'runs', pointsPerUnit: '1' }] })).status).toBe(409);
      expect((await call('PATCH', `${fBase}/players`, { players: [{ registrationId: roster.data[0]!.id, price: '5.00' }] })).status).toBe(409);
      expect((await call('PATCH', `${fBase}/players`, { players: [{ registrationId: roster.data[2]!.id, isActive: false }] })).status).toBe(204);

      const setup = await (await call('GET', fBase)).json() as { isOpen: boolean; isFrozen: boolean; poolSummary: { activeRegistrations: number } };
      expect(setup.isOpen).toBe(true);
      expect(setup.isFrozen).toBe(true);
      expect(setup).not.toHaveProperty('rounds');
      expect(setup.poolSummary.activeRegistrations).toBe(2);

      const schedule = `/api/tournaments/${tr.id}/schedule`;
      const readFixture = async () => {
        const result = await (await call('GET', schedule)).json() as { data: { id: string; startedAt: string | null; status: string }[] };
        return result.data.find(({ id }) => id === delayed.id);
      };
      expect(await readFixture()).toMatchObject({ status: 'upcoming', startedAt: null });
      expect((await call('PATCH', status, { status: 'live' })).status).toBe(204);
      const live = await readFixture();
      expect(live).toMatchObject({ status: 'live', startedAt: expect.any(String) });
      expect((await call('PATCH', status, { status: 'live' })).status).toBe(204);
      expect(await readFixture()).toMatchObject({ startedAt: live!.startedAt });
      expect((await call('PATCH', status, { status: 'cancelled' })).status).toBe(204);
      expect(await readFixture()).toMatchObject({ status: 'cancelled', startedAt: live!.startedAt });
    } finally {
      await pool.query('delete from tournament_fantasy_configs where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))', [leagueIds]);
      await pool.query('delete from fantasy_scoring_rules where rule_set_id in (select id from fantasy_rule_sets where tournament_id in (select id from tournaments where league_id=any($1::uuid[])))', [leagueIds]);
      await pool.query('delete from fantasy_rule_sets where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))', [leagueIds]);
      for (const table of ['matches', 'tournament_rounds', 'tournament_players', 'tournament_teams']) {
        await pool.query(`delete from ${table} where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))`, [leagueIds]);
      }
      await pool.query('delete from tournaments where league_id=any($1::uuid[])', [leagueIds]);
      await pool.query('delete from players where league_id=any($1::uuid[])', [leagueIds]);
      await pool.query('delete from teams where league_id=any($1::uuid[])', [leagueIds]);
      await pool.query('delete from league_members where league_id=any($1::uuid[])', [leagueIds]);
      await pool.query('delete from leagues where id=any($1::uuid[])', [leagueIds]);
      await pool.query('delete from auth_sessions where user_id=any($1::uuid[])', [[ownerId, scorerId]]);
      await pool.query('delete from users where id=any($1::uuid[])', [[ownerId, scorerId]]);
    }
  }, 30000);

  it('creates fantasy entries, validates squads/transfers, enforces idempotency, concurrency, carry-forward, and late entries', async () => {
    const jwt = new JwtService();
    const ownerId = id(), managerA = id(), managerB = id();
    const leagueIds: string[] = [];
    const tokenFor = async (sub: string) => {
      const sid = id();
      await pool.query("insert into auth_sessions (id,user_id,refresh_token_hash,expires_at) values ($1,$2,$3,now()+interval '1 day')", [sid, sub, id()]);
      return jwt.signAsync({ sub, sid, tokenUse: 'access' }, { secret: process.env.JWT_SECRET!, issuer: 'local-fantasy-api', audience: 'local-fantasy-clients', algorithm: 'HS256', expiresIn: 900 });
    };
    await pool.query(
      'insert into users (id,username,email,password_hash) values ($1,$2,$3,$4),($5,$6,$7,$8),($9,$10,$11,$12)',
      [
        ownerId, `fe-own-${ownerId.slice(0, 8)}`, `fe-own-${ownerId}@example.invalid`, 'test-only',
        managerA, `fe-ma-${managerA.slice(0, 8)}`, `fe-ma-${managerA}@example.invalid`, 'test-only',
        managerB, `fe-mb-${managerB.slice(0, 8)}`, `fe-mb-${managerB}@example.invalid`, 'test-only',
      ],
    );
    const ownerToken = await tokenFor(ownerId);
    const tokenA = await tokenFor(managerA);
    const tokenB = await tokenFor(managerB);
    const call = (method: string, path: string, body?: unknown, token = ownerToken) => fetch(`${origin}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

    try {
      const lg = await (await call('POST', '/api/leagues', { name: 'Entry Flow League' })).json() as { id: string };
      leagueIds.push(lg.id);
      const tr = await (await call('POST', `/api/leagues/${lg.id}/tournaments`, { name: 'Entry Cup', season: '2031' })).json() as { id: string };
      const tBase = `/api/leagues/${lg.id}/tournaments/${tr.id}`;
      const fSetup = `${tBase}/fantasy`;
      const fPublic = `/api/tournaments/${tr.id}/fantasy`;

      const t1 = await (await call('POST', `/api/leagues/${lg.id}/teams`, { name: 'North XI', code: 'NOR' })).json() as { id: string };
      const t2 = await (await call('POST', `/api/leagues/${lg.id}/teams`, { name: 'South XI', code: 'SOU' })).json() as { id: string };
      await call('PUT', `${tBase}/teams/${t1.id}`);
      await call('PUT', `${tBase}/teams/${t2.id}`);

      const pBat1 = await (await call('POST', `/api/leagues/${lg.id}/players`, { name: 'Bat Alpha', role: 'BAT' })).json() as { id: string };
      const pBat2 = await (await call('POST', `/api/leagues/${lg.id}/players`, { name: 'Bat Beta', role: 'BAT' })).json() as { id: string };
      const pBwl1 = await (await call('POST', `/api/leagues/${lg.id}/players`, { name: 'Bowl Gamma', role: 'BWL' })).json() as { id: string };
      const pBwl2 = await (await call('POST', `/api/leagues/${lg.id}/players`, { name: 'Bowl Delta', role: 'BWL' })).json() as { id: string };
      await call('PUT', `${tBase}/players/${pBat1.id}`, { teamId: t1.id });
      await call('PUT', `${tBase}/players/${pBat2.id}`, { teamId: t1.id });
      await call('PUT', `${tBase}/players/${pBwl1.id}`, { teamId: t2.id });
      await call('PUT', `${tBase}/players/${pBwl2.id}`, { teamId: t2.id });
      const roster = await (await call('GET', `${tBase}/players`)).json() as { data: { id: string; playerId: string }[] };
      const regByPlayer = new Map(roster.data.map((r) => [r.playerId, r.id]));
      const rBat1 = regByPlayer.get(pBat1.id)!;
      const rBat2 = regByPlayer.get(pBat2.id)!;
      const rBwl1 = regByPlayer.get(pBwl1.id)!;
      const rBwl2 = regByPlayer.get(pBwl2.id)!;

      const fx1 = await (await call('POST', `${tBase}/schedule/fixtures`, { matchNumber: 1, team1Id: t1.id, team2Id: t2.id, venue: 'Stadium', date: '2020-06-01T10:00:00Z' })).json() as { id: string };
      const fx2 = await (await call('POST', `${tBase}/schedule/fixtures`, { matchNumber: 2, team1Id: t1.id, team2Id: t2.id, venue: 'Stadium', date: '2031-06-02T10:00:00Z' })).json() as { id: string };
      await call('PUT', `${fSetup}/rules`, {
        name: 'Entry Rules',
        squadSize: 2,
        startingSize: 2,
        budget: '20.00',
        maxPerTeam: 2,
        transferLimit: 1,
        captainMultiplier: '2.00',
        roleLimits: { BAT: { min: 1, max: 1 }, BWL: { min: 1, max: 1 } },
        scoringRules: [{ statKey: 'runs', pointsPerUnit: '1.0000' }],
      });
      await call('PATCH', `${fSetup}/players`, {
        players: [
          { registrationId: rBat1, price: '9.50' },
          { registrationId: rBat2, price: '12.00' },
          { registrationId: rBwl1, price: '9.00' },
          { registrationId: rBwl2, price: '8.00' },
        ],
      });
      expect((await call('PUT', `${tBase}/schedule/publish`)).status).toBe(200);
      expect((await call('POST', `${fSetup}/publish`)).status).toBe(201);

      // Overview & filtered player pool
      const overview = await (await call('GET', fPublic, undefined, tokenA)).json() as { hasEntry: boolean; editableFixture: { id: string } };
      expect(overview.hasEntry).toBe(false);
      expect(overview.editableFixture.id).toBe(fx1.id);

      const batPool = await (await call('GET', `${fPublic}/players?role=BAT&search=Bat`, undefined, tokenA)).json() as { data: { registrationId: string }[] };
      expect(batPool.data).toHaveLength(2);

      // Budget overflow (12.00 + 9.00 > 20.00) -> 400
      expect((await call('PUT', `${fPublic}/entry/squad`, {
        matchId: fx1.id,
        entryName: 'Too Expensive',
        picks: [
          { tournamentPlayerId: rBat2, slot: 1, isStarting: true, isCaptain: true },
          { tournamentPlayerId: rBwl1, slot: 2, isStarting: true },
        ],
      }, tokenA)).status).toBe(400);

      // Role limit violation (2 BAT, 0 BWL) -> 400
      expect((await call('PUT', `${fPublic}/entry/squad`, {
        matchId: fx1.id,
        entryName: 'Bad Roles',
        picks: [
          { tournamentPlayerId: rBat1, slot: 1, isStarting: true, isCaptain: true },
          { tournamentPlayerId: rBat2, slot: 2, isStarting: true },
        ],
      }, tokenA)).status).toBe(400);

      // First valid save -> creates entry & initial squad (0 transfers spent)
      const save1Res = await call('PUT', `${fPublic}/entry/squad`, {
        matchId: fx1.id,
        entryName: 'Manager A XI',
        picks: [
          { tournamentPlayerId: rBat1, slot: 1, isStarting: true, isCaptain: true },
          { tournamentPlayerId: rBwl1, slot: 2, isStarting: true, isViceCaptain: true },
        ],
      }, tokenA);
      expect(save1Res.status).toBe(200);
      const save1 = await save1Res.json() as { squadId: string; version: number; transfersUsed: number; budgetSpent: string; budgetRemaining: string };
      expect(save1).toMatchObject({ version: 1, transfersUsed: 0, budgetSpent: '18.50', budgetRemaining: '1.50' });

      // Captain-only change -> 0 transfers spent, version increments to 2
      const capEditRes = await call('PUT', `${fPublic}/entry/squad`, {
        matchId: fx1.id,
        expectedVersion: 1,
        picks: [
          { tournamentPlayerId: rBat1, slot: 1, isStarting: true, isViceCaptain: true },
          { tournamentPlayerId: rBwl1, slot: 2, isStarting: true, isCaptain: true },
        ],
      }, tokenA);
      expect(capEditRes.status).toBe(200);
      const capEdit = await capEditRes.json() as { version: number; transfersUsed: number };
      expect(capEdit).toMatchObject({ version: 2, transfersUsed: 0 });

      // Stale version -> 409
      expect((await call('PUT', `${fPublic}/entry/squad`, {
        matchId: fx1.id,
        expectedVersion: 1,
        picks: [
          { tournamentPlayerId: rBat1, slot: 1, isStarting: true, isCaptain: true },
          { tournamentPlayerId: rBwl1, slot: 2, isStarting: true },
        ],
      }, tokenA)).status).toBe(409);

      // Swap without requestId -> 400
      expect((await call('PUT', `${fPublic}/entry/squad`, {
        matchId: fx1.id,
        expectedVersion: 2,
        picks: [
          { tournamentPlayerId: rBat1, slot: 1, isStarting: true, isCaptain: true },
          { tournamentPlayerId: rBwl2, slot: 2, isStarting: true },
        ],
      }, tokenA)).status).toBe(400);

      // Two concurrent swap requests competing for the single remaining transfer (transferLimit = 1)
      const swapReq1 = id(), swapReq2 = id();
      const [swapA, swapB] = await Promise.all([
        call('PUT', `${fPublic}/entry/squad`, {
          matchId: fx1.id,
          expectedVersion: 2,
          requestId: swapReq1,
          picks: [
            { tournamentPlayerId: rBat1, slot: 1, isStarting: true, isCaptain: true },
            { tournamentPlayerId: rBwl2, slot: 2, isStarting: true },
          ],
        }, tokenA),
        call('PUT', `${fPublic}/entry/squad`, {
          matchId: fx1.id,
          expectedVersion: 2,
          requestId: swapReq2,
          picks: [
            { tournamentPlayerId: rBat2, slot: 1, isStarting: true, isCaptain: true },
            { tournamentPlayerId: rBwl2, slot: 2, isStarting: true },
          ],
        }, tokenA),
      ]);
      const statuses = [swapA.status, swapB.status].sort();
      expect(statuses).toEqual([200, 409]);
      const winnerRes = swapA.status === 200 ? swapA : swapB;
      const winnerReqId = swapA.status === 200 ? swapReq1 : swapReq2;
      const winnerBody = await winnerRes.json() as { version: number; transfersUsed: number; transfersRemaining: number };
      expect(winnerBody).toMatchObject({ version: 3, transfersUsed: 1, transfersRemaining: 0 });

      // Idempotent retry of the winning transfer request returns the exact saved response without spending another transfer
      const retryRes = await call('PUT', `${fPublic}/entry/squad`, {
        matchId: fx1.id,
        expectedVersion: 2,
        requestId: winnerReqId,
        picks: [
          { tournamentPlayerId: rBat1, slot: 1, isStarting: true, isCaptain: true },
          { tournamentPlayerId: rBwl2, slot: 2, isStarting: true },
        ],
      }, tokenA);
      expect(retryRes.status).toBe(200);
      expect(await retryRes.json()).toMatchObject({ version: 3, transfersUsed: 1, transfersRemaining: 0 });

      // The transfer ledger remains authoritative after retiring the history route.
      const transfers = await pool.query<{ request_id: string }>(
        'select request_id from fantasy_transfers where tournament_id = $1',
        [tr.id],
      );
      expect(transfers.rows).toEqual([{ request_id: winnerReqId }]);
      expect((await call('GET', `${fPublic}/entry/transfers`, undefined, tokenA)).status).toBe(404);

      // Rescheduling the next fixture changes which editor is valid without locking a lineup.
      expect((await call('PATCH', `${tBase}/schedule/fixtures/${fx1.id}`, { date: '2031-06-03T10:00:00Z' })).status).toBe(204);
      expect((await call('GET', fPublic, undefined, tokenA).then((res) => res.json()))).toMatchObject({ editableFixture: { id: fx2.id } });
      expect((await call('PATCH', `${tBase}/schedule/fixtures/${fx1.id}`, { date: '2031-06-01T10:00:00Z' })).status).toBe(204);

      expect((await call('PATCH', `${tBase}/schedule/fixtures/${fx1.id}/status`, { status: 'live' })).status).toBe(204);
      const current = await (await call('GET', `${fPublic}/entry`, undefined, tokenA)).json() as { version: number; picks: { tournamentPlayerId: string; slot: number; isStarting: boolean }[] };
      expect(current).toMatchObject({ matchId: fx2.id, isLocked: false, version: 3 });
      const newPicks = current.picks.map(({ tournamentPlayerId, slot, isStarting }) => ({
        tournamentPlayerId, slot, isStarting, isCaptain: slot === 2,
      }));
      expect((await call('PUT', `${fPublic}/entry/squad`, {
        matchId: fx1.id, expectedVersion: 3, picks: newPicks,
      }, tokenA)).status).toBe(409);
      const updated = await call('PUT', `${fPublic}/entry/squad`, {
        matchId: fx2.id, expectedVersion: 3, picks: newPicks,
      }, tokenA);
      expect(updated.status).toBe(200);
      expect(await updated.json()).toMatchObject({ matchId: fx2.id, version: 4, transfersUsed: 1 });
      const locked = await (await call('GET', `${fPublic}/entry?matchId=${fx1.id}`, undefined, tokenA)).json();
      expect(locked).toMatchObject({ matchId: fx1.id, version: 3, isLocked: true, lockedAt: expect.any(String) });
      const firstSquad = await pool.query('select version, accepted_at from fantasy_squads where id = $1', [save1.squadId]);
      expect(firstSquad.rows[0]).toMatchObject({ version: 1, accepted_at: expect.any(Date) });

      // A late entry starts with the next fixture and its first squad costs no transfers.
      const lateSave = await call('PUT', `${fPublic}/entry/squad`, {
        matchId: fx2.id, entryName: 'Late Joiners', picks: newPicks,
      }, tokenB);
      expect(lateSave.status).toBe(200);
      expect(await lateSave.json()).toMatchObject({ matchId: fx2.id, version: 1, transfersUsed: 0 });
      expect((await call('GET', `${fPublic}/entry?matchId=${fx1.id}`, undefined, tokenB)).status).toBe(404);

      const [start, racingSave] = await Promise.all([
        call('PATCH', `${tBase}/schedule/fixtures/${fx2.id}/status`, { status: 'live' }),
        call('PUT', `${fPublic}/entry/squad`, {
          matchId: fx2.id, expectedVersion: 4, picks: newPicks,
        }, tokenA),
      ]);
      expect(start.status).toBe(204);
      expect([200, 409]).toContain(racingSave.status);
      const afterStart = await (await call('GET', `${fPublic}/entry?matchId=${fx2.id}`, undefined, tokenA)).json();
      expect(afterStart).toMatchObject({ isLocked: true, version: racingSave.ok ? 5 : 4 });
      expect((await call('PATCH', `${tBase}/schedule/fixtures/${fx2.id}/status`, { status: 'cancelled' })).status).toBe(204);
      expect(await (await call('GET', fPublic, undefined, tokenA)).json()).toMatchObject({ editableFixture: null });
    } finally {
      await pool.query('delete from fantasy_transfers where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))', [leagueIds]);
      await pool.query('delete from fantasy_transfer_requests where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))', [leagueIds]);
      await pool.query('delete from fantasy_squad_picks where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))', [leagueIds]);
      await pool.query('update fantasy_squads set source_squad_id = null where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))', [leagueIds]);
      await pool.query('delete from fantasy_squads where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))', [leagueIds]);
      await pool.query('delete from fantasy_entries where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))', [leagueIds]);
      await pool.query('delete from tournament_fantasy_configs where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))', [leagueIds]);
      await pool.query('delete from fantasy_scoring_rules where rule_set_id in (select id from fantasy_rule_sets where tournament_id in (select id from tournaments where league_id=any($1::uuid[])))', [leagueIds]);
      await pool.query('delete from fantasy_rule_sets where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))', [leagueIds]);
      for (const table of ['matches', 'tournament_rounds', 'tournament_players', 'tournament_teams']) {
        await pool.query(`delete from ${table} where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))`, [leagueIds]);
      }
      await pool.query('delete from tournaments where league_id=any($1::uuid[])', [leagueIds]);
      await pool.query('delete from players where league_id=any($1::uuid[])', [leagueIds]);
      await pool.query('delete from teams where league_id=any($1::uuid[])', [leagueIds]);
      await pool.query('delete from league_members where league_id=any($1::uuid[])', [leagueIds]);
      await pool.query('delete from leagues where id=any($1::uuid[])', [leagueIds]);
      await pool.query('delete from auth_sessions where user_id=any($1::uuid[])', [[ownerId, managerA, managerB]]);
      await pool.query('delete from users where id=any($1::uuid[])', [[ownerId, managerA, managerB]]);
    }
  }, 30000);

  it('scores published matches, handles VC fallback, abandoned matches, lease recovery, and scorecard corrections', async () => {
    const jwt = new JwtService();
    const ownerId = id(), managerA = id(), managerB = id();
    const leagueIds: string[] = [];
    const tokenFor = async (sub: string) => {
      const sid = id();
      await pool.query("insert into auth_sessions (id,user_id,refresh_token_hash,expires_at) values ($1,$2,$3,now()+interval '1 day')", [sid, sub, id()]);
      return jwt.signAsync({ sub, sid, tokenUse: 'access' }, { secret: process.env.JWT_SECRET!, issuer: 'local-fantasy-api', audience: 'local-fantasy-clients', algorithm: 'HS256', expiresIn: 900 });
    };
    await pool.query(
      'insert into users (id,username,email,password_hash) values ($1,$2,$3,$4),($5,$6,$7,$8),($9,$10,$11,$12)',
      [
        ownerId, `fs-own-${ownerId.slice(0, 8)}`, `fs-own-${ownerId}@example.invalid`, 'test-only',
        managerA, `fs-ma-${managerA.slice(0, 8)}`, `fs-ma-${managerA}@example.invalid`, 'test-only',
        managerB, `fs-mb-${managerB.slice(0, 8)}`, `fs-mb-${managerB}@example.invalid`, 'test-only',
      ],
    );
    const ownerToken = await tokenFor(ownerId);
    const tokenA = await tokenFor(managerA);
    const tokenB = await tokenFor(managerB);
    const call = (method: string, path: string, body?: unknown, token = ownerToken) => fetch(`${origin}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

    try {
      const lg = await (await call('POST', '/api/leagues', { name: 'Scoring Pipeline League' })).json() as { id: string };
      leagueIds.push(lg.id);
      const tr = await (await call('POST', `/api/leagues/${lg.id}/tournaments`, { name: 'Points Cup', season: '2032' })).json() as { id: string };
      const tBase = `/api/leagues/${lg.id}/tournaments/${tr.id}`;
      const fSetup = `${tBase}/fantasy`;
      const fPublic = `/api/tournaments/${tr.id}/fantasy`;

      const t1 = await (await call('POST', `/api/leagues/${lg.id}/teams`, { name: 'East XI', code: 'EST' })).json() as { id: string };
      const t2 = await (await call('POST', `/api/leagues/${lg.id}/teams`, { name: 'West XI', code: 'WST' })).json() as { id: string };
      await call('PUT', `${tBase}/teams/${t1.id}`);
      await call('PUT', `${tBase}/teams/${t2.id}`);

      // Create 2 players per team + 1 absent player on Team 1
      const createReg = async (name: string, role: string, teamId: string) => {
        const p = await (await call('POST', `/api/leagues/${lg.id}/players`, { name, role })).json() as { id: string };
        await call('PUT', `${tBase}/players/${p.id}`, { teamId });
        return p.id;
      };
      const pA1 = await createReg('East Opener 1', 'BAT', t1.id);
      const pA2 = await createReg('East Opener 2', 'BAT', t1.id);
      const pA3 = await createReg('East Bench Absent', 'BAT', t1.id);
      const pB1 = await createReg('West Opener 1', 'BWL', t2.id);
      const pB2 = await createReg('West Opener 2', 'BWL', t2.id);

      const roster = await (await call('GET', `${tBase}/players`)).json() as { data: { id: string; playerId: string }[] };
      const regByPlayer = new Map(roster.data.map((r) => [r.playerId, r.id]));
      const rA1 = regByPlayer.get(pA1)!;
      const rA2 = regByPlayer.get(pA2)!;
      const rA3 = regByPlayer.get(pA3)!;
      const rB1 = regByPlayer.get(pB1)!;
      const rB2 = regByPlayer.get(pB2)!;

      const fx1 = await (await call('POST', `${tBase}/schedule/fixtures`, { matchNumber: 1, team1Id: t1.id, team2Id: t2.id, venue: 'Oval', date: '2032-07-01T10:00:00Z' })).json() as { id: string };
      const fx2 = await (await call('POST', `${tBase}/schedule/fixtures`, { matchNumber: 2, team1Id: t1.id, team2Id: t2.id, venue: 'Oval', date: '2032-07-02T10:00:00Z' })).json() as { id: string };
      await call('PUT', `${tBase}/schedule/publish`);

      await call('PUT', `${fSetup}/rules`, {
        name: 'Points Rules',
        squadSize: 3,
        startingSize: 2,
        budget: null,
        maxPerTeam: null,
        transferLimit: 5,
        captainMultiplier: '2.00',
        roleLimits: {},
        scoringRules: [
          { statKey: 'runs', pointsPerUnit: '1.0000' },
          { statKey: 'wickets', pointsPerUnit: '25.0000' },
        ],
      });
      expect((await call('POST', `${fSetup}/publish`)).status).toBe(201);

      // Manager A: rA1 (C, starting), rB1 (VC, starting), rA2 (bench -> 0 pts)
      expect((await call('PUT', `${fPublic}/entry/squad`, {
        matchId: fx1.id,
        entryName: 'Team A',
        picks: [
          { tournamentPlayerId: rA1, slot: 1, isStarting: true, isCaptain: true },
          { tournamentPlayerId: rB1, slot: 2, isStarting: true, isViceCaptain: true },
          { tournamentPlayerId: rA2, slot: 3, isStarting: false },
        ],
      }, tokenA)).status).toBe(200);

      // Manager B: rA3 (C, absent from lineup!), rA1 (VC, starting -> inherits 2x!), rB2 (bench)
      expect((await call('PUT', `${fPublic}/entry/squad`, {
        matchId: fx1.id,
        entryName: 'Team B',
        picks: [
          { tournamentPlayerId: rA3, slot: 1, isStarting: true, isCaptain: true },
          { tournamentPlayerId: rA1, slot: 2, isStarting: true, isViceCaptain: true },
          { tournamentPlayerId: rB2, slot: 3, isStarting: false },
        ],
      }, tokenB)).status).toBe(200);

      // Play & publish fx1 (1-over match): rA1 hits 6 runs (1st ball) then all-out/done -> 6 pts; rB1 takes 1 wicket -> 25 pts
      await call('PATCH', `${tBase}/schedule/fixtures/${fx1.id}/status`, { status: 'live' });
      expect((await call('PUT', `${fPublic}/entry/squad`, {
        matchId: fx2.id,
        expectedVersion: 1,
        requestId: id(),
        picks: [
          { tournamentPlayerId: rA1, slot: 1, isStarting: true },
          { tournamentPlayerId: rB2, slot: 2, isStarting: true, isCaptain: true },
          { tournamentPlayerId: rA2, slot: 3, isStarting: false },
        ],
      }, tokenA)).status).toBe(200);
      expect((await call('PUT', `${fPublic}/entry/squad`, {
        matchId: fx2.id,
        entryName: 'Late scoring entry',
        picks: [
          { tournamentPlayerId: rA1, slot: 1, isStarting: true, isCaptain: true },
          { tournamentPlayerId: rB1, slot: 2, isStarting: true },
          { tournamentPlayerId: rA2, slot: 3, isStarting: false },
        ],
      })).status).toBe(200);
      const sc1 = `${tBase}/schedule/fixtures/${fx1.id}/scorecard`;
      const setL1Res = await call('PUT', `${sc1}/lineups`, { overs: 1, team1: [rA1, rA2], team2: [rB1, rB2] });
      expect(setL1Res.status).toBe(200);
      const setL1 = await setL1Res.json() as { version: number };
      const bulk1Res = await call('POST', `${sc1}/actions/bulk`, {
        version: setL1.version,
        actions: [
          { kind: 'innings', teamId: t1.id, strikerId: rA1, nonStrikerId: rA2 },
          { kind: 'bowler', playerId: rB1 },
          { kind: 'ball', batRuns: 6, boundary: 6 },
          { kind: 'ball', batRuns: 0, dismissal: 'bowled', dismissedPlayerId: rA1 }, // 1 wicket -> all out (2 players in lineup)
          { kind: 'innings', teamId: t2.id, strikerId: rB1, nonStrikerId: rB2 },
          { kind: 'bowler', playerId: rA1 },
          { kind: 'ball', batRuns: 0, dismissal: 'bowled', dismissedPlayerId: rB1 }, // rA1 takes 1 wicket -> 25 pts!
        ],
      });
      if (bulk1Res.status !== 200) throw new Error(`bulk1 failed ${bulk1Res.status}: ${await bulk1Res.text()}`);
      const bulk1 = await bulk1Res.json() as { version: number };
      const pubFx1 = await call('POST', `${sc1}/publish`, { version: bulk1.version });
      if (pubFx1.status !== 200) throw new Error(`pubFx1 failed ${pubFx1.status}: ${await pubFx1.text()}`);
      expect(pubFx1.status).toBe(200);
      expect(await pubFx1.json()).toMatchObject({ winnerTeamId: t1.id, marginRuns: 6, marginWickets: null });

      // Before drain: scoring run is pending and participant sees pointsPending = true
      const prePointsA = await (await call('GET', `${fPublic}/entry/points`, undefined, tokenA)).json() as { totalPoints: string; pointsPending: boolean };
      expect(prePointsA).toMatchObject({ totalPoints: '0.0000', pointsPending: true });

      // Simulate worker crash (running with expired lease) and verify drain recovers it cleanly
      await pool.query(`update scoring_runs set status = 'running', leased_by = 'dead-worker', leased_until = now() - interval '2 minutes' where match_id = $1`, [fx1.id]);

      const drain1 = await (await call('POST', `${fSetup}/scoring-runs/drain`)).json() as { processed: number; completed: number };
      expect(drain1).toMatchObject({ processed: 1, completed: 1 });

      // Verify exact points:
      // rA1 = 6 (runs) + 25 (wicket) = 31.0000; rB1 = 25 (wicket) = 25.0000; rA2 = 0 (bench)
      // Manager A: rA1 (C, 2x) = 62 + rB1 (1x) = 25 -> 87.0000
      const ptsA = await (await call('GET', `${fPublic}/entry/points`, undefined, tokenA)).json() as { totalPoints: string; pointsPending: boolean; matches: { points: string; recalculationPending: boolean }[] };
      expect(ptsA.totalPoints).toBe('87.0000');
      expect(ptsA.pointsPending).toBe(false);
      expect(ptsA.matches[0]!.recalculationPending).toBe(false);

      // Manager B: rA3 (C, absent -> 0), rA1 (VC inherits 2x -> 62.0000) -> 62.0000
      const ptsB = await (await call('GET', `${fPublic}/entry/points`, undefined, tokenB)).json() as { totalPoints: string };
      expect(ptsB.totalPoints).toBe('62.0000');

      // Publish a correction on fx1 (undo nothing, just open correction -> add? Wait: undo last ball? No, open correction, undo 1st delivery? Let's just undo last wicket & re-bowl 4 runs + wicket -> rB1 gets +4 runs = 29 pts -> Manager A goes from 87 to 91!)
      const sc1State = await (await call('GET', sc1)).json() as { version: number };
      const corr = await (await call('POST', `${sc1}/correction`, { version: sc1State.version })).json() as { version: number };
      const undo = await (await call('POST', `${sc1}/undo`, { version: corr.version })).json() as { version: number };
      const corrBulk = await (await call('POST', `${sc1}/actions/bulk`, {
        version: undo.version,
        actions: [
          { kind: 'ball', batRuns: 4, boundary: 4 },
          { kind: 'ball', batRuns: 0, dismissal: 'bowled', dismissedPlayerId: rB1 },
        ],
      })).json() as { version: number };
      expect((await call('POST', `${sc1}/publish`, { version: corrBulk.version })).status).toBe(200);

      // While correction run is pending, Manager A still sees 87.0000 with recalculationPending = true
      const duringCorr = await (await call('GET', `${fPublic}/entry/points`, undefined, tokenA)).json() as { totalPoints: string; pointsPending: boolean; matches: { recalculationPending: boolean }[] };
      expect(duringCorr.totalPoints).toBe('87.0000');
      expect(duringCorr.pointsPending).toBe(true);
      expect(duringCorr.matches[0]!.recalculationPending).toBe(true);

      // Drain correction -> Manager A updates cleanly to 91.0000 without double-counting
      const drain2 = await (await call('POST', `${fSetup}/scoring-runs/drain`)).json() as { completed: number };
      expect(drain2.completed).toBe(1);
      const afterCorr = await (await call('GET', `${fPublic}/entry/points`, undefined, tokenA)).json() as { totalPoints: string; pointsPending: boolean };
      expect(afterCorr).toMatchObject({ totalPoints: '91.0000', pointsPending: false });

      // Abandoned second fixture -> 0.0000 points
      await call('PATCH', `${tBase}/schedule/fixtures/${fx2.id}/status`, { status: 'live' });
      const navigation = `${fPublic}/matches/navigation`;
      const scoredNavigation = await call('GET', navigation, undefined, tokenA);
      expect(scoredNavigation.status).toBe(200);
      expect(await scoredNavigation.json()).toMatchObject({
        current: { id: fx1.id }, previous: null, next: { id: fx2.id, status: 'live' },
      });
      const lateNavigation = await call('GET', navigation);
      expect(lateNavigation.status).toBe(200);
      expect(await lateNavigation.json()).toMatchObject({
        current: { id: fx2.id }, previous: { id: fx1.id }, next: null,
      });
      const sc2 = `${tBase}/schedule/fixtures/${fx2.id}/scorecard`;
      const setL2 = await (await call('PUT', `${sc2}/lineups`, { overs: 1, team1: [rA1, rA2], team2: [rB1, rB2] })).json() as { version: number };
      expect((await call('POST', `${sc2}/publish`, { version: setL2.version, outcome: 'no_result' })).status).toBe(200);
      const abandonedSchedule = await (await fetch(`${origin}/api/tournaments/${tr.id}/schedule?order=desc`)).json();
      expect(abandonedSchedule).toMatchObject({
        data: [
          {
            id: fx2.id, status: 'cancelled', hasScorecard: true,
            officialResult: { outcome: 'no_result', winnerTeamId: null, marginRuns: null, marginWickets: null, innings: [] },
          },
          { id: fx1.id, status: 'completed' },
        ],
      });
      expect((await (await call('POST', `${fSetup}/scoring-runs/drain`)).json() as { completed: number }).completed).toBe(1);

      const finalA = await (await call('GET', `${fPublic}/entry/points`, undefined, tokenA)).json() as { totalPoints: string; matches: { matchId: string; points: string }[] };
      expect(finalA.totalPoints).toBe('91.0000');
      expect(finalA.matches).toHaveLength(2);
      expect(finalA.matches.find((m) => m.matchId === fx2.id)?.points).toBe('0.0000');
      const finalStandings = await (await call('GET', `${fPublic}/standings`, undefined, tokenA)).json();
      expect(finalStandings).toMatchObject({
        latestMatchNumber: 2,
        scoredAt: expect.any(String),
        myStanding: { rank: 1, previousRank: 1, totalPoints: '91.0000', latestMatchPoints: '0.0000' },
      });


      const latePoints = await (await call('GET', `${fPublic}/entry/points`)).json();
      expect(latePoints).toMatchObject({
        totalPoints: '0.0000',
        matches: [{ matchId: fx2.id, points: '0.0000' }],
      });

      const runsList = await (await call('GET', `${fSetup}/scoring-runs`)).json() as { data: { status: string }[] };
      expect(runsList.data.length).toBeGreaterThanOrEqual(3);
    } finally {
      await pool.query('delete from fantasy_entry_match_points where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))', [leagueIds]);
      await pool.query('delete from player_match_points where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))', [leagueIds]);
      await pool.query('delete from scoring_runs where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))', [leagueIds]);
      await pool.query('delete from fantasy_transfers where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))', [leagueIds]);
      await pool.query('delete from fantasy_transfer_requests where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))', [leagueIds]);
      await pool.query('delete from fantasy_squad_picks where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))', [leagueIds]);
      await pool.query('update fantasy_squads set source_squad_id = null where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))', [leagueIds]);
      await pool.query('delete from fantasy_squads where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))', [leagueIds]);
      await pool.query('delete from fantasy_entries where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))', [leagueIds]);
      await pool.query('delete from tournament_fantasy_configs where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))', [leagueIds]);
      await pool.query('delete from fantasy_scoring_rules where rule_set_id in (select id from fantasy_rule_sets where tournament_id in (select id from tournaments where league_id=any($1::uuid[])))', [leagueIds]);
      await pool.query('delete from fantasy_rule_sets where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))', [leagueIds]);
      for (const table of ['player_match_stats', 'cricket_innings', 'match_results', 'match_stat_revisions']) {
        await pool.query(`delete from ${table} where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))`, [leagueIds]);
      }
      for (const table of ['cricket_plays', 'cricket_scoring']) {
        await pool.query(`delete from ${table} where match_id in (select m.id from matches m join tournaments t on t.id=m.tournament_id where t.league_id=any($1::uuid[]))`, [leagueIds]);
      }
      for (const table of ['match_players', 'matches', 'tournament_rounds', 'tournament_players', 'tournament_teams']) {
        await pool.query(`delete from ${table} where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))`, [leagueIds]);
      }
      await pool.query('delete from tournaments where league_id=any($1::uuid[])', [leagueIds]);
      await pool.query('delete from players where league_id=any($1::uuid[])', [leagueIds]);
      await pool.query('delete from teams where league_id=any($1::uuid[])', [leagueIds]);
      await pool.query('delete from league_members where league_id=any($1::uuid[])', [leagueIds]);
      await pool.query('delete from leagues where id=any($1::uuid[])', [leagueIds]);
      await pool.query('delete from auth_sessions where user_id=any($1::uuid[])', [[ownerId, managerA, managerB]]);
      await pool.query('delete from users where id=any($1::uuid[])', [[ownerId, managerA, managerB]]);
    }
  }, 30000);

  it('manages private groups, concurrent invite redemption, access control, and shared-rank standings across multiple groups', async () => {
    const jwt = new JwtService();
    const ownerId = id(), userA = id(), userB = id(), userC = id();
    const leagueIds: string[] = [];
    const tokenFor = async (sub: string) => {
      const sid = id();
      await pool.query("insert into auth_sessions (id,user_id,refresh_token_hash,expires_at) values ($1,$2,$3,now()+interval '1 day')", [sid, sub, id()]);
      return jwt.signAsync({ sub, sid, tokenUse: 'access' }, { secret: process.env.JWT_SECRET!, issuer: 'local-fantasy-api', audience: 'local-fantasy-clients', algorithm: 'HS256', expiresIn: 900 });
    };
    const emailA = `fg-a-${userA}@example.invalid`;
    await pool.query(
      'insert into users (id,username,email,password_hash) values ($1,$2,$3,$4),($5,$6,$7,$8),($9,$10,$11,$12),($13,$14,$15,$16)',
      [
        ownerId, `fg-own-${ownerId.slice(0, 8)}`, `fg-own-${ownerId}@example.invalid`, 'test-only',
        userA, `fg-a-${userA.slice(0, 8)}`, emailA, 'test-only',
        userB, `fg-b-${userB.slice(0, 8)}`, `fg-b-${userB}@example.invalid`, 'test-only',
        userC, `fg-c-${userC.slice(0, 8)}`, `fg-c-${userC}@example.invalid`, 'test-only',
      ],
    );
    const ownerToken = await tokenFor(ownerId);
    const tokenA = await tokenFor(userA);
    const tokenB = await tokenFor(userB);
    const tokenC = await tokenFor(userC);
    const call = (method: string, path: string, body?: unknown, token = ownerToken) => fetch(`${origin}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

    try {
      const lg = await (await call('POST', '/api/leagues', { name: 'Groups League' })).json() as { id: string };
      leagueIds.push(lg.id);
      const tr = await (await call('POST', `/api/leagues/${lg.id}/tournaments`, { name: 'Groups Cup', season: '2033' })).json() as { id: string };
      const tBase = `/api/leagues/${lg.id}/tournaments/${tr.id}`;
      const fSetup = `${tBase}/fantasy`;
      const fPublic = `/api/tournaments/${tr.id}/fantasy`;

      const t1 = await (await call('POST', `/api/leagues/${lg.id}/teams`, { name: 'Red XI', code: 'RED' })).json() as { id: string };
      const t2 = await (await call('POST', `/api/leagues/${lg.id}/teams`, { name: 'Blue XI', code: 'BLU' })).json() as { id: string };
      await call('PUT', `${tBase}/teams/${t1.id}`);
      await call('PUT', `${tBase}/teams/${t2.id}`);

      const createReg = async (name: string, role: string, teamId: string) => {
        const p = await (await call('POST', `/api/leagues/${lg.id}/players`, { name, role })).json() as { id: string };
        await call('PUT', `${tBase}/players/${p.id}`, { teamId });
        return p.id;
      };
      const p1 = await createReg('Red Bat 1', 'BAT', t1.id);
      const p2 = await createReg('Red Bat 2', 'BAT', t1.id);
      const p3 = await createReg('Blue Bowl 1', 'BWL', t2.id);
      const p4 = await createReg('Blue Bowl 2', 'BWL', t2.id);
      const roster = await (await call('GET', `${tBase}/players`)).json() as { data: { id: string; playerId: string }[] };
      const regByPlayer = new Map(roster.data.map((r) => [r.playerId, r.id]));
      const r1 = regByPlayer.get(p1)!, r2 = regByPlayer.get(p2)!, r3 = regByPlayer.get(p3)!, r4 = regByPlayer.get(p4)!;

      const fx1 = await (await call('POST', `${tBase}/schedule/fixtures`, { matchNumber: 1, team1Id: t1.id, team2Id: t2.id, venue: 'Park', date: '2033-08-01T10:00:00Z' })).json() as { id: string };
      await call('PUT', `${tBase}/schedule/publish`);
      await call('PUT', `${fSetup}/rules`, {
        name: 'Groups Rules',
        squadSize: 2,
        startingSize: 2,
        budget: null,
        maxPerTeam: null,
        transferLimit: 5,
        captainMultiplier: '2.00',
        roleLimits: {},
        scoringRules: [{ statKey: 'runs', pointsPerUnit: '1.0000' }],
      });
      expect((await call('POST', `${fSetup}/publish`)).status).toBe(201);

      // User A creates entry and Group 1 + Group 2 (auto-joined in both!)
      expect((await call('PUT', `${fPublic}/entry/squad`, {
        matchId: fx1.id,
        entryName: 'Alpha Squad',
        picks: [
          { tournamentPlayerId: r1, slot: 1, isStarting: true, isCaptain: true },
          { tournamentPlayerId: r3, slot: 2, isStarting: true },
        ],
      }, tokenA)).status).toBe(200);

      const g1 = await (await call('POST', `${fPublic}/groups`, { name: 'Friends Group' }, tokenA)).json() as { id: string; isMember: boolean; memberCount: number };
      const g2 = await (await call('POST', `${fPublic}/groups`, { name: 'Office Group' }, tokenA)).json() as { id: string; isMember: boolean };
      expect(g1).toMatchObject({ isMember: true, memberCount: 1 });
      expect(g2.isMember).toBe(true);

      // Non-member cannot read private group standings
      expect((await call('GET', `${fPublic}/groups/${g1.id}/standings`, undefined, tokenB)).status).toBe(403);

      // Create a 1-use invite for Group 1
      const inv1 = await (await call('POST', `${fPublic}/groups/${g1.id}/invitations`, { maxUses: 1, expiresAt: '2033-09-01T00:00:00Z' }, tokenA)).json() as { id: string; token: string };
      expect(inv1.token.length).toBeGreaterThanOrEqual(32);
      // Listing invitations does not leak token or tokenHash
      const invList = await (await call('GET', `${fPublic}/groups/${g1.id}/invitations`, undefined, tokenA)).json() as { data: Record<string, unknown>[] };
      expect(invList.data[0]).not.toHaveProperty('token');
      expect(invList.data[0]).not.toHaveProperty('tokenHash');

      // Admission flow: User B redeeming before creating squad gets 409
      expect((await call('POST', '/api/fantasy/invitations/redeem', { token: inv1.token }, tokenB)).status).toBe(409);

      // User B & User C create entries (User B ties User A; User C picks 0-point players)
      expect((await call('PUT', `${fPublic}/entry/squad`, {
        matchId: fx1.id,
        entryName: 'Beta Squad',
        picks: [
          { tournamentPlayerId: r1, slot: 1, isStarting: true, isCaptain: true },
          { tournamentPlayerId: r3, slot: 2, isStarting: true },
        ],
      }, tokenB)).status).toBe(200);
      expect((await call('PUT', `${fPublic}/entry/squad`, {
        matchId: fx1.id,
        entryName: 'Gamma Squad',
        picks: [
          { tournamentPlayerId: r2, slot: 1, isStarting: true, isCaptain: true },
          { tournamentPlayerId: r4, slot: 2, isStarting: true },
        ],
      }, tokenC)).status).toBe(200);

      // Concurrent redemption of 1-use invite by User B and User C -> exactly one 200 and one 409!
      const [redB, redC] = await Promise.all([
        call('POST', '/api/fantasy/invitations/redeem', { token: inv1.token }, tokenB),
        call('POST', '/api/fantasy/invitations/redeem', { token: inv1.token }, tokenC),
      ]);
      expect([redB.status, redC.status].sort()).toEqual([200, 409]);
      const joinedToken = redB.status === 200 ? tokenB : tokenC;
      const otherToken = redB.status === 200 ? tokenC : tokenB;

      // Existing member redeeming again returns 200 alreadyMember without consuming another use
      const repeatRedeem = await call('POST', '/api/fantasy/invitations/redeem', { token: inv1.token }, joinedToken);
      expect(repeatRedeem.status).toBe(200);
      expect(await repeatRedeem.json()).toMatchObject({ alreadyMember: true });

      // Two different invites redeemed by the same entry should consume one use.
      const invitePath = `${fPublic}/groups/${g1.id}/invitations`;
      const createInvite = async () => {
        const response = await call('POST', invitePath, { expiresAt: '2033-09-01T00:00:00Z' }, tokenA);
        expect(response.status).toBe(201);
        return await response.json() as { id: string; token: string };
      };
      const invites = [await createInvite(), await createInvite()];
      const redemptions = await Promise.all(invites.map(({ token }) =>
        call('POST', '/api/fantasy/invitations/redeem', { token }, otherToken),
      ));
      expect(redemptions.map(({ status }) => status)).toEqual([200, 200]);
      const results = await Promise.all(redemptions.map((response) =>
        response.json() as Promise<{ entryId: string; alreadyMember: boolean }>,
      ));
      expect(results.map(({ alreadyMember }) => alreadyMember).sort()).toEqual([false, true]);
      expect(results[0]!.entryId).toBe(results[1]!.entryId);
      const inviteList = await (await call('GET', invitePath, undefined, tokenA)).json() as {
        data: { id: string; usesCount: number }[];
      };
      const usesById = new Map(inviteList.data.map(({ id, usesCount }) => [id, usesCount]));
      expect(invites.map(({ id }) => usesById.get(id))).toEqual(
        results.map(({ alreadyMember }) => alreadyMember ? 0 : 1),
      );

      const revInv = await (await call('POST', `${fPublic}/groups/${g1.id}/invitations`, { maxUses: 5, expiresAt: '2033-09-01T00:00:00Z' }, tokenA)).json() as { id: string; token: string };
      expect((await call('DELETE', `${fPublic}/groups/${g1.id}/invitations/${revInv.id}`, undefined, tokenA)).status).toBe(204);
      expect((await call('POST', '/api/fantasy/invitations/redeem', { token: revInv.token }, tokenB)).status).toBe(409);

      const emailInv = await (await call('POST', `${fPublic}/groups/${g2.id}/invitations`, { maxUses: 1, expiresAt: '2033-09-01T00:00:00Z', email: emailA }, tokenA)).json() as { token: string };
      expect((await call('POST', '/api/fantasy/invitations/redeem', { token: emailInv.token }, tokenB)).status).toBe(403);

      // Joining a group grants NO organizer permissions (non-staff sees 404 on league routes)
      expect((await call('POST', `${fSetup}/scoring-runs/drain`, undefined, tokenB)).status).toBe(404);

      // Play & score fx1: r1 scores 6 runs -> Alpha & Beta tie at 12.0000 (rank 1, 1), Gamma has 0.0000 (rank 3)
      await call('PATCH', `${tBase}/schedule/fixtures/${fx1.id}/status`, { status: 'live' });
      const sc1 = `${tBase}/schedule/fixtures/${fx1.id}/scorecard`;
      const setL1 = await (await call('PUT', `${sc1}/lineups`, { overs: 1, team1: [r1, r2], team2: [r3, r4] })).json() as { version: number };
      const bulk1 = await (await call('POST', `${sc1}/actions/bulk`, {
        version: setL1.version,
        actions: [
          { kind: 'innings', teamId: t1.id, strikerId: r1, nonStrikerId: r2 },
          { kind: 'bowler', playerId: r3 },
          { kind: 'ball', batRuns: 6, boundary: 6 },
          { kind: 'ball', batRuns: 0, dismissal: 'bowled', dismissedPlayerId: r1 },
          { kind: 'innings', teamId: t2.id, strikerId: r3, nonStrikerId: r4 },
          { kind: 'bowler', playerId: r1 },
          { kind: 'ball', batRuns: 0, dismissal: 'bowled', dismissedPlayerId: r3 },
        ],
      })).json() as { version: number };
      expect((await call('POST', `${sc1}/publish`, { version: bulk1.version })).status).toBe(200);

      type Standing = { rank: number; userId: string; totalPoints: string };
      const standingsPath = `${fPublic}/standings`;
      const readStandings = async (path = standingsPath) => {
        const response = await call('GET', path, undefined, tokenA);
        expect(response.status).toBe(200);
        return await response.json() as {
          data: Standing[];
          myStanding: Standing | null;
          pointsPending: boolean;
        };
      };
      const beforeDrain = await readStandings();
      expect(beforeDrain).toMatchObject({
        pointsPending: true,
        latestMatchNumber: null,
        scoredAt: null,
        myStanding: { totalPoints: '0.0000', latestMatchPoints: null, previousRank: null },
      });
      const [duringDrain, drain] = await Promise.all([
        readStandings(),
        call('POST', `${fSetup}/scoring-runs/drain`),
      ]);
      expect((await drain.json() as { completed: number }).completed).toBe(1);
      const personalRow = duringDrain.data.find((row) => row.userId === userA);
      expect(duringDrain.myStanding).toEqual(personalRow ?? null);
      expect(duringDrain.myStanding?.totalPoints).toBe(duringDrain.pointsPending ? '0.0000' : '12.0000');

      // Tournament standings & Group 1 standings show shared tie ranks (1, 1, 3)
      const tStandings = await readStandings();
      expect(tStandings.data.map((r) => r.rank)).toEqual([1, 1, 3]);
      expect(tStandings).toMatchObject({
        pointsPending: false,
        latestMatchNumber: 1,
        scoredAt: expect.any(String),
        myStanding: { rank: 1, totalPoints: '12.0000', latestMatchPoints: '12.0000', previousRank: null },
      });
      expect(await readStandings(`${standingsPath}?page=2`)).toMatchObject({
        data: [],
        myStanding: tStandings.myStanding,
        pointsPending: false,
      });

      const g1Standings = await (await call('GET', `${fPublic}/groups/${g1.id}/standings`, undefined, tokenB)).json() as { data: { rank: number; userId: string; totalPoints: string }[]; myStanding: { rank: number; totalPoints: string } };
      expect(g1Standings.data.map((r) => r.rank)).toEqual([1, 1, 3]);
      expect(g1Standings.myStanding).toMatchObject({ rank: 1, totalPoints: '12.0000' });
      expect(g1Standings).toMatchObject({ isOwner: false, latestMatchNumber: 1, scoredAt: expect.any(String) });


      // User A appears with identical 12.0000 points in Group 2 as well
      await pool.query('delete from fantasy_group_memberships where fantasy_league_id = $1', [g2.id]);
      const g2Standings = await (await call('GET', `${fPublic}/groups/${g2.id}/standings`, undefined, tokenA)).json() as { data: { rank: number; userId: string; totalPoints: string }[] };
      expect(g2Standings).toMatchObject({ isOwner: true, myStanding: { rank: 1 } });
      expect(g2Standings.data).toHaveLength(1);
      expect(g2Standings.data[0]).toMatchObject({ rank: 1, userId: userA, totalPoints: '12.0000' });

      // Rank in the list uses the same member set and tie rules as the detailed standings.
      const myGroups = await (await call('GET', `${fPublic}/groups`, undefined, tokenA)).json() as { data: { id: string; memberCount: number; myRank: number | null }[] };
      expect(myGroups.data).toHaveLength(2);
      expect(myGroups.data.find((g) => g.id === g1.id)).toMatchObject({ memberCount: 3, myRank: 1 });
      expect(myGroups.data.find((g) => g.id === g2.id)).toMatchObject({ memberCount: 1, myRank: 1 });
      const thirdPlaceGroups = await (await call('GET', `${fPublic}/groups`, undefined, tokenC)).json();
      expect(thirdPlaceGroups).toMatchObject({ data: [{ id: g1.id, memberCount: 3, myRank: 3 }] });
    } finally {
      await pool.query('delete from fantasy_group_memberships where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))', [leagueIds]);
      await pool.query('delete from fantasy_invitations where fantasy_league_id in (select id from fantasy_leagues where tournament_id in (select id from tournaments where league_id=any($1::uuid[])))', [leagueIds]);
      await pool.query('delete from fantasy_leagues where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))', [leagueIds]);
      await pool.query('delete from fantasy_entry_match_points where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))', [leagueIds]);
      await pool.query('delete from player_match_points where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))', [leagueIds]);
      await pool.query('delete from scoring_runs where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))', [leagueIds]);
      await pool.query('delete from fantasy_transfers where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))', [leagueIds]);
      await pool.query('delete from fantasy_transfer_requests where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))', [leagueIds]);
      await pool.query('delete from fantasy_squad_picks where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))', [leagueIds]);
      await pool.query('update fantasy_squads set source_squad_id = null where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))', [leagueIds]);
      await pool.query('delete from fantasy_squads where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))', [leagueIds]);
      await pool.query('delete from fantasy_entries where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))', [leagueIds]);
      await pool.query('delete from tournament_fantasy_configs where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))', [leagueIds]);
      await pool.query('delete from fantasy_scoring_rules where rule_set_id in (select id from fantasy_rule_sets where tournament_id in (select id from tournaments where league_id=any($1::uuid[])))', [leagueIds]);
      await pool.query('delete from fantasy_rule_sets where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))', [leagueIds]);
      for (const table of ['player_match_stats', 'cricket_innings', 'match_results', 'match_stat_revisions']) {
        await pool.query(`delete from ${table} where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))`, [leagueIds]);
      }
      for (const table of ['cricket_plays', 'cricket_scoring']) {
        await pool.query(`delete from ${table} where match_id in (select m.id from matches m join tournaments t on t.id=m.tournament_id where t.league_id=any($1::uuid[]))`, [leagueIds]);
      }
      for (const table of ['match_players', 'matches', 'tournament_rounds', 'tournament_players', 'tournament_teams']) {
        await pool.query(`delete from ${table} where tournament_id in (select id from tournaments where league_id=any($1::uuid[]))`, [leagueIds]);
      }
      await pool.query('delete from tournaments where league_id=any($1::uuid[])', [leagueIds]);
      await pool.query('delete from players where league_id=any($1::uuid[])', [leagueIds]);
      await pool.query('delete from teams where league_id=any($1::uuid[])', [leagueIds]);
      await pool.query('delete from league_members where league_id=any($1::uuid[])', [leagueIds]);
      await pool.query('delete from leagues where id=any($1::uuid[])', [leagueIds]);
      await pool.query('delete from auth_sessions where user_id=any($1::uuid[])', [[ownerId, userA, userB, userC]]);
      await pool.query('delete from users where id=any($1::uuid[])', [[ownerId, userA, userB, userC]]);
    }
  }, 30000);
});
