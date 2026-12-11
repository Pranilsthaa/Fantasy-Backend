import { PAGE_SIZE } from "./pagination";
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { and, asc, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { DatabaseService } from "../../database/database.service";
import { cricketScoring } from "../../db/cricket-scoring";
import { matches } from "../../db/matches";
import { cricketInnings, matchPlayers, matchResults, matchStatRevisions } from "../../db/statistics";
import { leagues, tournaments, tournamentTeams } from "../../db/tournaments";
import { LeaguesService } from "./leagues.service";
import type {
  CreateFixtureDto,
  EditFixtureDto,
  FixtureStatusDto,
  OfficialFixtureResultDto,
  ScheduleFilter,
  ScheduleOrder,
} from "./schedule.dto";

type Db = DatabaseService["db"];
type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

@Injectable()
export class ScheduleService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(LeaguesService) private readonly leagues: LeaguesService,
  ) {}

  private async write<T>(
    userId: string,
    leagueId: string,
    tournamentId: string,
    action: (
      tx: Transaction,
      tournament: typeof tournaments.$inferSelect,
    ) => Promise<T>,
  ) {
    await this.leagues.access(userId, leagueId, true);
    try {
      return await this.database.db.transaction(async (tx) => {
        // Share the tournament lock with roster edits and other schedule writes.
        const [tournament] = await tx
          .select()
          .from(tournaments)
          .where(
            and(
              eq(tournaments.id, tournamentId),
              eq(tournaments.leagueId, leagueId),
            ),
          )
          .for("update");
        if (!tournament) throw new NotFoundException("Tournament not found");
        if (
          tournament.status === "completed" ||
          tournament.status === "archived"
        ) {
          throw new ConflictException("This tournament is closed");
        }
        return action(tx, tournament);
      });
    } catch (error) {
      const failure = error as { code?: string; cause?: { code?: string } };
      const code = failure.cause?.code ?? failure.code;
      if (code === "23505")
        throw new ConflictException(
          "This tournament already has that match number",
        );
      if (code === "23503")
        throw new ConflictException(
          "The fixture is referenced or an enrolled team is no longer available",
        );
      throw error;
    }
  }

  private async checkTeams(
    tx: Transaction,
    tournamentId: string,
    team1Id: string,
    team2Id: string,
  ) {
    if (team1Id.toLowerCase() === team2Id.toLowerCase())
      throw new BadRequestException("Select two different teams");
    const enrolled = await tx
      .select({ id: tournamentTeams.teamId })
      .from(tournamentTeams)
      .where(
        and(
          eq(tournamentTeams.tournamentId, tournamentId),
          inArray(tournamentTeams.teamId, [team1Id, team2Id]),
        ),
      );
    if (enrolled.length !== 2)
      throw new BadRequestException(
        "Both teams must be enrolled in this tournament",
      );
  }

  private async getFixture(
    tx: Transaction,
    tournamentId: string,
    fixtureId: string,
  ) {
    const [fixture] = await tx
      .select()
      .from(matches)
      .where(
        and(eq(matches.id, fixtureId), eq(matches.tournamentId, tournamentId)),
      )
      .for("update");
    if (!fixture) throw new NotFoundException("Fixture not found");
    return fixture;
  }

  private async fixtures(
    tournament: typeof tournaments.$inferSelect,
    page: number,
    status: ScheduleFilter = "all",
    order: ScheduleOrder = "asc",
  ) {
    let statusCondition;
    if (status === "upcoming") {
      statusCondition = inArray(matches.status, ["upcoming", "locked"]);
    } else if (status !== "all") {
      statusCondition = eq(matches.status, status);
    }
    const columns = { id: true, name: true, code: true, logo: true } as const;
    const sort = order === "desc" ? desc : asc;
    const fixtures = await this.database.db.query.matches.findMany({
      where: and(eq(matches.tournamentId, tournament.id), statusCondition),
      columns: {
        id: true,
        date: true,
        matchNumber: true,
        venue: true,
        roundId: true,
        startedAt: true,
        status: true,
      },
      with: { team1: { columns }, team2: { columns } },
      orderBy: [sort(matches.date), sort(matches.matchNumber)],
      limit: PAGE_SIZE,
      offset: (page - 1) * PAGE_SIZE,
    });
    const fixtureIds = fixtures.map(({ id }) => id);
    const [scorecards, officialResults] = fixtureIds.length
      ? await Promise.all([
          this.database.db.select({ matchId: cricketScoring.matchId })
            .from(cricketScoring)
            .where(inArray(cricketScoring.matchId, fixtureIds)),
          this.officialResults(tournament.id, fixtureIds),
        ])
      : [[], new Map<string, OfficialFixtureResultDto>()] as const;
    const scoredMatchIds = new Set(scorecards.map(({ matchId }) => matchId));
    const data = fixtures.map((fixture) => ({
      ...fixture,
      hasScorecard: scoredMatchIds.has(fixture.id),
      officialResult: officialResults.get(fixture.id) ?? null,
    }));
    return {
      tournamentId: tournament.id,
      name: tournament.name,
      timezone: tournament.timezone,
      publishedAt: tournament.schedulePublishedAt,
      data,
      page,
      pageSize: PAGE_SIZE,
    };
  }

  private async officialResults(tournamentId: string, fixtureIds: string[]) {
    const rows = await this.database.db
      .select({
        matchId: matchResults.matchId,
        outcome: matchResults.outcome,
        winnerTeamId: matchResults.winnerTeamId,
        marginRuns: matchResults.marginRuns,
        marginWickets: matchResults.marginWickets,
        innings: {
          number: cricketInnings.number,
          battingTeamId: cricketInnings.battingTeamId,
          runs: cricketInnings.runs,
          wickets: cricketInnings.wickets,
          legalBalls: cricketInnings.legalBalls,
        },
      })
      .from(matchStatRevisions)
      .innerJoin(matchResults, eq(matchResults.revisionId, matchStatRevisions.id))
      .leftJoin(cricketInnings, eq(cricketInnings.revisionId, matchStatRevisions.id))
      .where(and(
        eq(matchStatRevisions.status, "published"),
        eq(matchStatRevisions.tournamentId, tournamentId),
        inArray(matchStatRevisions.matchId, fixtureIds),
      ))
      .orderBy(asc(cricketInnings.number));
    const results = new Map<string, OfficialFixtureResultDto>();
    for (const { matchId, innings, ...result } of rows) {
      const existing = results.get(matchId);
      if (!existing) results.set(matchId, { ...result, innings: innings ? [innings] : [] });
      else if (innings) existing.innings.push(innings);
    }
    return results;
  }

  async staffList(
    userId: string,
    leagueId: string,
    tournamentId: string,
    page: number,
  ) {
    const tournament = await this.leagues.tournament(
      userId,
      leagueId,
      tournamentId,
    );
    return this.fixtures(tournament, page);
  }

  async publicTournaments(page: number) {
    const data = await this.database.db
      .select({
        id: tournaments.id,
        name: tournaments.name,
        leagueName: leagues.name,
        season: tournaments.season,
        timezone: tournaments.timezone,
      })
      .from(tournaments)
      .innerJoin(leagues, eq(leagues.id, tournaments.leagueId))
      .where(isNotNull(tournaments.schedulePublishedAt))
      .orderBy(desc(tournaments.schedulePublishedAt), asc(tournaments.id))
      .limit(PAGE_SIZE)
      .offset((page - 1) * PAGE_SIZE);
    return { data, page, pageSize: PAGE_SIZE };
  }

  async publicList(tournamentId: string, page: number, status?: ScheduleFilter, order?: ScheduleOrder) {
    const tournament = await this.database.db.query.tournaments.findFirst({
      where: and(
        eq(tournaments.id, tournamentId),
        isNotNull(tournaments.schedulePublishedAt),
      ),
    });
    if (!tournament)
      throw new NotFoundException("Published schedule not found");
    return this.fixtures(tournament, page, status, order);
  }

  async create(
    userId: string,
    leagueId: string,
    tournamentId: string,
    input: CreateFixtureDto,
  ) {
    return this.write(userId, leagueId, tournamentId, async (tx) => {
      await this.checkTeams(tx, tournamentId, input.team1Id, input.team2Id);
      const [fixture] = await tx
        .insert(matches)
        .values({
          tournamentId,
          matchNumber: input.matchNumber,
          team1_id: input.team1Id,
          team2_id: input.team2Id,
          date: new Date(input.date),
          venue: input.venue,
        })
        .returning({ id: matches.id });
      return fixture;
    });
  }

  async edit(
    userId: string,
    leagueId: string,
    tournamentId: string,
    fixtureId: string,
    input: EditFixtureDto,
  ) {
    if (!Object.keys(input).length)
      throw new BadRequestException("At least one field is required");
    return this.write(userId, leagueId, tournamentId, async (tx) => {
      const fixture = await this.getFixture(tx, tournamentId, fixtureId);
      if (fixture.status !== "upcoming")
        throw new ConflictException("Only upcoming fixtures can be edited");
      const participant = await tx.query.matchPlayers.findFirst({
        where: eq(matchPlayers.matchId, fixtureId),
        columns: { matchId: true },
      });
      if (participant)
        throw new ConflictException("This fixture has recorded participants");
      const team1Id = input.team1Id ?? fixture.team1_id;
      const team2Id = input.team2Id ?? fixture.team2_id;
      await this.checkTeams(tx, tournamentId, team1Id, team2Id);
      const nextDate =
        input.date === undefined ? undefined : new Date(input.date);
      await tx
        .update(matches)
        .set({
          team1_id: team1Id,
          team2_id: team2Id,
          matchNumber: input.matchNumber,
          venue: input.venue,
          date: nextDate,
        })
        .where(eq(matches.id, fixtureId));
    });
  }

  async remove(
    userId: string,
    leagueId: string,
    tournamentId: string,
    fixtureId: string,
  ) {
    return this.write(
      userId,
      leagueId,
      tournamentId,
      async (tx, tournament) => {
        const fixture = await this.getFixture(tx, tournamentId, fixtureId);
        if (tournament.schedulePublishedAt || fixture.status !== "upcoming") {
          throw new ConflictException(
            "Only upcoming fixtures on unpublished schedules can be deleted",
          );
        }
        await tx.delete(matches).where(eq(matches.id, fixtureId));
      },
    );
  }

  async publish(userId: string, leagueId: string, tournamentId: string) {
    return this.write(
      userId,
      leagueId,
      tournamentId,
      async (tx, tournament) => {
        if (tournament.schedulePublishedAt)
          return { publishedAt: tournament.schedulePublishedAt };
        const fixture = await tx.query.matches.findFirst({
          where: eq(matches.tournamentId, tournamentId),
          columns: { id: true },
        });
        if (!fixture)
          throw new ConflictException(
            "Add a fixture before publishing the schedule",
          );
        const publishedAt = new Date();
        await tx
          .update(tournaments)
          .set({ schedulePublishedAt: publishedAt })
          .where(eq(tournaments.id, tournamentId));
        return { publishedAt };
      },
    );
  }

  async setStatus(
    userId: string,
    leagueId: string,
    tournamentId: string,
    fixtureId: string,
    status: FixtureStatusDto["status"],
  ) {
    return this.write(
      userId,
      leagueId,
      tournamentId,
      async (tx, tournament) => {
        if (!tournament.schedulePublishedAt)
          throw new ConflictException(
            "Publish the schedule before changing a fixture status",
          );
        const fixture = await this.getFixture(tx, tournamentId, fixtureId);
        if (fixture.status === status) return;
        if (
          fixture.status !== "upcoming" &&
          !(fixture.status === "live" && status === "cancelled")
        ) {
          throw new ConflictException("Invalid fixture status transition");
        }
        await tx
          .update(matches)
          .set({
            status,
            // Record the first live transition after acquiring the tournament lock.
            startedAt: status === "live" ? sql`clock_timestamp()` : undefined,
          })
          .where(eq(matches.id, fixtureId));
      },
    );
  }
}
