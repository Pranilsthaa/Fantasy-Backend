import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { and, asc, desc, eq, ilike, inArray, isNotNull, isNull, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { DatabaseService } from "../../../database/database.service";
import {
  fantasyEntries,
  fantasyEntryMatchPoints,
  fantasyRuleSets,
  fantasyScoringRules,
  fantasySquadPicks,
  fantasySquads,
  fantasyTransferRequests,
  fantasyTransfers,
  scoringRuns,
  tournamentFantasyConfigs,
} from "../../../db/fantasy";
import { matches } from "../../../db/matches";
import { players } from "../../../db/players";
import { statDefinitions } from "../../../db/statistics";
import { teams } from "../../../db/teams";
import {
  tournamentPlayers,
  tournaments,
} from "../../../db/tournaments";
import { PAGE_SIZE } from "../pagination";
import type {
  FantasyEntrySquadResponseDto,
  FantasyMatchNavigationDto,
  FantasyPoolQueryDto,
  SaveSquadDto,
  SquadPickResponseDto,
} from "./fantasy-entry.dto";

type Db = DatabaseService["db"];
type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Queryable = Db | Transaction;

const navigationTeamColumns = { id: true, name: true, code: true } as const;
const navigationFixture = {
  columns: { id: true, matchNumber: true, date: true, status: true },
  with: {
    team1: { columns: navigationTeamColumns },
    team2: { columns: navigationTeamColumns },
  },
} as const;

function parseCents(value: string): bigint {
  const [whole = "0", frac = ""] = value.split(".");
  return BigInt(whole) * 100n + BigInt(frac.padEnd(2, "0").slice(0, 2));
}

function formatCents(cents: bigint): string {
  const neg = cents < 0n;
  const abs = neg ? -cents : cents;
  const whole = abs / 100n;
  const frac = (abs % 100n).toString().padStart(2, "0");
  return `${neg ? "-" : ""}${whole}.${frac}`;
}

function escapePrefix(value: string): string {
  return `${value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`;
}

@Injectable()
export class FantasyEntryService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
  ) {}

  private async loadOpenTournament(q: Queryable, tournamentId: string) {
    const [row] = await q
      .select({
        tournamentId: tournaments.id,
        tournamentName: tournaments.name,
        timezone: tournaments.timezone,
        schedulePublishedAt: tournaments.schedulePublishedAt,
        tournamentStatus: tournaments.status,
        isOpen: tournamentFantasyConfigs.isOpen,
        openedAt: tournamentFantasyConfigs.openedAt,
        publishedRuleSetId: tournamentFantasyConfigs.publishedRuleSetId,
      })
      .from(tournaments)
      .innerJoin(
        tournamentFantasyConfigs,
        eq(tournamentFantasyConfigs.tournamentId, tournaments.id),
      )
      .where(eq(tournaments.id, tournamentId));

    if (!row || !row.isOpen || !row.openedAt || !row.publishedRuleSetId || !row.schedulePublishedAt) {
      throw new NotFoundException("Fantasy is not open for this tournament");
    }

    const [ruleSet] = await q
      .select()
      .from(fantasyRuleSets)
      .where(eq(fantasyRuleSets.id, row.publishedRuleSetId));
    if (!ruleSet) {
      throw new NotFoundException("Published fantasy ruleset not found");
    }

    return { config: row, ruleSet };
  }

  private async loadSquadPicksWithDetails(
    q: Queryable,
    squadId: string,
  ): Promise<SquadPickResponseDto[]> {
    const rows = await q
      .select({
        tournamentPlayerId: fantasySquadPicks.tournamentPlayerId,
        playerId: players.id,
        playerName: players.name,
        role: tournamentPlayers.role,
        teamId: teams.id,
        teamCode: teams.code,
        slot: fantasySquadPicks.slot,
        purchasePrice: fantasySquadPicks.purchasePrice,
        isStarting: fantasySquadPicks.isStarting,
        isCaptain: fantasySquadPicks.isCaptain,
        isViceCaptain: fantasySquadPicks.isViceCaptain,
      })
      .from(fantasySquadPicks)
      .innerJoin(
        tournamentPlayers,
        eq(tournamentPlayers.id, fantasySquadPicks.tournamentPlayerId),
      )
      .innerJoin(players, eq(players.id, tournamentPlayers.playerId))
      .innerJoin(teams, eq(teams.id, tournamentPlayers.teamId))
      .where(eq(fantasySquadPicks.squadId, squadId))
      .orderBy(asc(fantasySquadPicks.slot));

    return rows;
  }

  private computeBudgetSummary(
    budget: string | null,
    picks: Array<{ purchasePrice: string | null }>,
  ) {
    if (budget === null) {
      return { budget: null, budgetSpent: null, budgetRemaining: null };
    }
    const spentCents = picks.reduce(
      (acc, p) => acc + (p.purchasePrice !== null ? parseCents(p.purchasePrice) : 0n),
      0n,
    );
    const budgetCents = parseCents(budget);
    return {
      budget,
      budgetSpent: formatCents(spentCents),
      budgetRemaining: formatCents(budgetCents - spentCents),
    };
  }

  private async nextFixture(q: Queryable, tournamentId: string) {
    const [fixture] = await q
      .select({ id: matches.id, matchNumber: matches.matchNumber, date: matches.date })
      .from(matches)
      .where(and(
        eq(matches.tournamentId, tournamentId),
        eq(matches.status, "upcoming"),
        isNull(matches.startedAt),
      ))
      .orderBy(asc(matches.date), asc(matches.matchNumber))
      .limit(1);
    return fixture ?? null;
  }

  private async latestScoredMatchId(q: Queryable, userId: string, tournamentId: string) {
    const [latest] = await q
      .select({ id: matches.id })
      .from(fantasyEntries)
      .innerJoin(
        fantasyEntryMatchPoints,
        and(
          eq(fantasyEntryMatchPoints.entryId, fantasyEntries.id),
          eq(fantasyEntryMatchPoints.tournamentId, tournamentId),
        ),
      )
      .innerJoin(
        scoringRuns,
        and(eq(scoringRuns.id, fantasyEntryMatchPoints.runId), eq(scoringRuns.isCurrent, true)),
      )
      .innerJoin(matches, eq(matches.id, scoringRuns.matchId))
      .where(and(eq(fantasyEntries.userId, userId), eq(fantasyEntries.tournamentId, tournamentId)))
      .orderBy(desc(matches.date), desc(matches.matchNumber))
      .limit(1);
    return latest?.id;
  }

  async getMatchNavigation(
    userId: string,
    tournamentId: string,
    matchId?: string,
  ): Promise<FantasyMatchNavigationDto> {
    return this.database.db.transaction(async (tx) => {
      const { config } = await this.loadOpenTournament(tx, tournamentId);
      const scope = eq(matches.tournamentId, tournamentId);
      const firstFixture = (filter?: SQL, reverse = false) => {
        const order = reverse ? desc : asc;
        return tx.query.matches.findFirst({
          ...navigationFixture,
          where: and(scope, filter),
          orderBy: [order(matches.date), order(matches.matchNumber)],
        });
      };

      const anchorId = matchId ?? await this.latestScoredMatchId(tx, userId, tournamentId);
      const closed = config.tournamentStatus === "completed" || config.tournamentStatus === "archived";
      const current = anchorId
        ? await firstFixture(eq(matches.id, anchorId))
        : (await firstFixture(eq(matches.status, "live"))) ??
          (await firstFixture(eq(matches.status, "completed"), true)) ??
          (closed ? undefined : await firstFixture(and(eq(matches.status, "upcoming"), isNull(matches.startedAt)))) ??
          (await firstFixture());
      if (!current) {
        if (matchId) throw new NotFoundException("Fixture not found");
        return { current: null, previous: null, next: null };
      }

      // Compare stored timestamps so fixtures inside the same millisecond still sort correctly.
      const cursor = tx.select({ date: matches.date, matchNumber: matches.matchNumber })
        .from(matches)
        .where(eq(matches.id, current.id));
      const position = sql`(${matches.date}, ${matches.matchNumber})`;
      const previous = await firstFixture(sql`${position} < (${cursor})`, true);
      const next = await firstFixture(sql`${position} > (${cursor})`);
      return { current, previous: previous ?? null, next: next ?? null };
    }, { isolationLevel: "repeatable read", accessMode: "read only" });
  }

  private async response(
    q: Queryable,
    entry: { id: string; name: string; tournamentId: string },
    squad: { id: string; version: number },
    fixture: { id: string; matchNumber: number; startedAt?: Date | null } | null,
    ruleSet: { budget: string | null; transferLimit: number },
    isLocked: boolean,
  ): Promise<FantasyEntrySquadResponseDto> {
    const picks = await this.loadSquadPicksWithDetails(q, squad.id);
    const [used] = await q
      .select({ count: sql<number>`count(*)::int` })
      .from(fantasyTransfers)
      .where(eq(fantasyTransfers.entryId, entry.id));
    const transfersUsed = used?.count ?? 0;

    return {
      entryId: entry.id,
      entryName: entry.name,
      tournamentId: entry.tournamentId,
      matchId: fixture?.id ?? null,
      matchNumber: fixture?.matchNumber ?? null,
      lockedAt: fixture?.startedAt ?? null,
      isLocked,
      squadId: squad.id,
      version: squad.version,
      transferLimit: ruleSet.transferLimit,
      transfersUsed,
      transfersRemaining: Math.max(0, ruleSet.transferLimit - transfersUsed),
      ...this.computeBudgetSummary(ruleSet.budget, picks),
      picks,
    };
  }

  async getOverview(userId: string, tournamentId: string) {
    const { config, ruleSet } = await this.loadOpenTournament(
      this.database.db,
      tournamentId,
    );
    const closed = config.tournamentStatus === "completed" || config.tournamentStatus === "archived";
    const [editableFixture, scoringRules, entryRows, poolTeams] = await Promise.all([
      closed ? null : this.nextFixture(this.database.db, tournamentId),
      this.database.db
        .select({
          statKey: statDefinitions.key,
          statName: statDefinitions.name,
          pointsPerUnit: fantasyScoringRules.pointsPerUnit,
          minimum: fantasyScoringRules.minimum,
          maximum: fantasyScoringRules.maximum,
        })
        .from(fantasyScoringRules)
        .innerJoin(
          statDefinitions,
          eq(statDefinitions.id, fantasyScoringRules.statDefinitionId),
        )
        .where(eq(fantasyScoringRules.ruleSetId, ruleSet.id))
        .orderBy(asc(statDefinitions.key)),
      this.database.db
        .select({ id: fantasyEntries.id, name: fantasyEntries.name })
        .from(fantasyEntries)
        .where(
          and(
            eq(fantasyEntries.tournamentId, tournamentId),
            eq(fantasyEntries.userId, userId),
          ),
        )
        .limit(1),
      this.database.db
        .selectDistinct({ id: teams.id, name: teams.name, code: teams.code })
        .from(tournamentPlayers)
        .innerJoin(teams, eq(teams.id, tournamentPlayers.teamId))
        .where(and(
          eq(tournamentPlayers.tournamentId, tournamentId),
          eq(tournamentPlayers.isActive, true),
        ))
        .orderBy(asc(teams.name), asc(teams.id)),
    ]);

    const entry = entryRows[0] ?? null;

    return {
      tournamentId: config.tournamentId,
      tournamentName: config.tournamentName,
      timezone: config.timezone,
      isOpen: config.isOpen,
      openedAt: config.openedAt,
      hasEntry: entry !== null,
      entryId: entry?.id ?? null,
      entryName: entry?.name ?? null,
      editableFixture,
      poolTeams,
      ruleSet: {
        id: ruleSet.id,
        name: ruleSet.name,
        version: ruleSet.version,
        squadSize: ruleSet.squadSize,
        startingSize: ruleSet.startingSize,
        budget: ruleSet.budget,
        maxPerTeam: ruleSet.maxPerTeam,
        transferLimit: ruleSet.transferLimit,
        captainMultiplier: ruleSet.captainMultiplier,
        roleLimits: ruleSet.roleLimits,
        scoringRules,
      },
    };
  }

  async listPool(tournamentId: string, query: FantasyPoolQueryDto) {
    await this.loadOpenTournament(this.database.db, tournamentId);
    const page = Number(query.page ?? 1);
    const filters = [
      eq(tournamentPlayers.tournamentId, tournamentId),
      eq(tournamentPlayers.isActive, true),
    ];
    if (query.teamId) filters.push(eq(tournamentPlayers.teamId, query.teamId));
    if (query.role) filters.push(eq(tournamentPlayers.role, query.role));
    if (query.search) {
      filters.push(ilike(players.name, escapePrefix(query.search)));
    }

    const data = await this.database.db
      .select({
        registrationId: tournamentPlayers.id,
        playerId: players.id,
        name: players.name,
        role: tournamentPlayers.role,
        teamId: teams.id,
        teamName: teams.name,
        teamCode: teams.code,
        price: tournamentPlayers.price,
      })
      .from(tournamentPlayers)
      .innerJoin(players, eq(players.id, tournamentPlayers.playerId))
      .innerJoin(teams, eq(teams.id, tournamentPlayers.teamId))
      .where(and(...filters))
      .orderBy(asc(players.name), asc(tournamentPlayers.id))
      .limit(PAGE_SIZE)
      .offset((page - 1) * PAGE_SIZE);

    return { data, page, pageSize: PAGE_SIZE };
  }

  async getEntry(
    userId: string,
    tournamentId: string,
    matchId?: string,
  ): Promise<FantasyEntrySquadResponseDto> {
    return this.database.db.transaction(async (tx) => {
      const { config, ruleSet } = await this.loadOpenTournament(tx, tournamentId);
      const entry = await tx.query.fantasyEntries.findFirst({
        where: and(eq(fantasyEntries.tournamentId, tournamentId), eq(fantasyEntries.userId, userId)),
      });
      if (!entry) throw new NotFoundException("Fantasy entry not found");

      const fixture = matchId
        ? await tx.query.matches.findFirst({
            columns: { id: true, matchNumber: true, status: true, startedAt: true },
            where: and(eq(matches.tournamentId, tournamentId), eq(matches.id, matchId)),
          })
        : await this.nextFixture(tx, tournamentId);
      if (matchId && !fixture) throw new NotFoundException("Fixture not found");

      // Previously scored matches keep the original lineup, including historical round results.
      if (matchId) {
        const result = await tx.execute<{ id: string; version: number }>(sql`
          select s.id, s.version
          from fantasy_entry_match_points p
          join scoring_runs r on r.id = p.run_id and r.is_current
          join fantasy_squads s on s.id = p.squad_id
          where r.match_id = ${matchId} and p.entry_id = ${entry.id}
        `);
        const recorded = result.rows[0];
        if (recorded) return this.response(tx, entry, recorded, fixture ?? null, ruleSet, true);
      }

      const started = fixture && "startedAt" in fixture && fixture.startedAt;
      if (fixture && "status" in fixture && fixture.status !== "upcoming" && !started) {
        throw new NotFoundException("This fixture has no fantasy lineup");
      }
      const [squad] = await tx
        .select({ id: fantasySquads.id, version: fantasySquads.version })
        .from(fantasySquads)
        .where(and(
          eq(fantasySquads.entryId, entry.id),
          isNotNull(fantasySquads.acceptedAt),
          started
            ? sql`${fantasySquads.acceptedAt} < (select started_at from matches where id = ${fixture.id})`
            : undefined,
        ))
        .orderBy(desc(fantasySquads.version))
        .limit(1);
      if (!squad) throw new NotFoundException("No squad exists for this fixture");

      const closed = config.tournamentStatus === "completed" || config.tournamentStatus === "archived";
      return this.response(tx, entry, squad, fixture ?? null, ruleSet, Boolean(started) || !fixture || closed);
    }, { isolationLevel: "repeatable read", accessMode: "read only" });
  }

  async saveSquad(
    userId: string,
    tournamentId: string,
    input: SaveSquadDto,
  ): Promise<FantasyEntrySquadResponseDto> {
    try {
      return await this.database.db.transaction(async (tx) => {
        // Share the schedule lock so a fixture cannot start, move or be cancelled during a save.
        await tx.select({ id: tournaments.id }).from(tournaments)
          .where(eq(tournaments.id, tournamentId)).for("share");
        const { config, ruleSet } = await this.loadOpenTournament(
          tx,
          tournamentId,
        );
        let [entry] = await tx
          .select()
          .from(fantasyEntries)
          .where(
            and(
              eq(fantasyEntries.tournamentId, tournamentId),
              eq(fantasyEntries.userId, userId),
            ),
          )
          .for("update");

        // Idempotent retry fast path for existing entries
        if (entry && input.requestId) {
          const [existingReq] = await tx
            .select({ responsePayload: fantasyTransferRequests.responsePayload })
            .from(fantasyTransferRequests)
            .where(
              and(
                eq(fantasyTransferRequests.entryId, entry.id),
                eq(fantasyTransferRequests.requestId, input.requestId),
                isNotNull(fantasyTransferRequests.matchId),
              ),
            );
          if (existingReq?.responsePayload) {
            return existingReq.responsePayload as unknown as FantasyEntrySquadResponseDto;
          }
        }

        if (
          config.tournamentStatus === "completed" ||
          config.tournamentStatus === "archived"
        ) {
          throw new ConflictException("This tournament is closed");
        }

        const fixture = await this.nextFixture(tx, tournamentId);
        if (fixture?.id !== input.matchId.toLowerCase()) {
          throw new ConflictException("The editable fixture changed. Reload before saving your squad");
        }

        // Structural pick validation
        if (input.picks.length !== ruleSet.squadSize) {
          throw new BadRequestException(
            `Squad must contain exactly ${ruleSet.squadSize} players`,
          );
        }
        const playerIds = new Set<string>();
        const slots = new Set<number>();
        let startingCount = 0;
        let captainCount = 0;
        let viceCaptainCount = 0;

        for (const pick of input.picks) {
          if (playerIds.has(pick.tournamentPlayerId)) {
            throw new BadRequestException("Duplicate player in squad");
          }
          playerIds.add(pick.tournamentPlayerId);

          if (pick.slot < 1 || pick.slot > ruleSet.squadSize || slots.has(pick.slot)) {
            throw new BadRequestException(
              `Slots must be unique integers between 1 and ${ruleSet.squadSize}`,
            );
          }
          slots.add(pick.slot);

          const isCap = Boolean(pick.isCaptain);
          const isVc = Boolean(pick.isViceCaptain);
          if (isCap && isVc) {
            throw new BadRequestException(
              "A player cannot be both captain and vice-captain",
            );
          }
          if ((isCap || isVc) && !pick.isStarting) {
            throw new BadRequestException(
              "Captain and vice-captain must be in the starting lineup",
            );
          }
          if (pick.isStarting) startingCount++;
          if (isCap) captainCount++;
          if (isVc) viceCaptainCount++;
        }

        if (startingCount !== ruleSet.startingSize) {
          throw new BadRequestException(
            `Starting lineup must contain exactly ${ruleSet.startingSize} players`,
          );
        }
        if (captainCount !== 1) {
          throw new BadRequestException("Exactly one captain is required");
        }
        if (viceCaptainCount > 1) {
          throw new BadRequestException("At most one vice-captain is allowed");
        }

        // Single batch lookup for all submitted players (zero N+1)
        const poolRows = await tx
          .select({
            id: tournamentPlayers.id,
            teamId: tournamentPlayers.teamId,
            role: tournamentPlayers.role,
            price: tournamentPlayers.price,
            isActive: tournamentPlayers.isActive,
          })
          .from(tournamentPlayers)
          .where(
            and(
              eq(tournamentPlayers.tournamentId, tournamentId),
              inArray(tournamentPlayers.id, [...playerIds]),
            ),
          );

        if (poolRows.length !== input.picks.length) {
          throw new BadRequestException(
            "One or more selected players are not registered in this tournament",
          );
        }
        const poolById = new Map(poolRows.map((p) => [p.id, p]));

        // Check active eligibility, team caps, role limits, and exact-decimal budget
        const roleCounts = new Map<string, number>();
        const teamCounts = new Map<string, number>();
        let totalCostCents = 0n;

        for (const p of poolRows) {
          if (!p.isActive) {
            throw new BadRequestException(
              "Selected squad contains an inactive player",
            );
          }
          roleCounts.set(p.role, (roleCounts.get(p.role) ?? 0) + 1);
          teamCounts.set(p.teamId, (teamCounts.get(p.teamId) ?? 0) + 1);
          if (ruleSet.budget !== null) {
            if (p.price === null) {
              throw new ConflictException(
                "Selected player does not have a configured price",
              );
            }
            totalCostCents += parseCents(p.price);
          }
        }

        if (ruleSet.maxPerTeam !== null) {
          for (const count of teamCounts.values()) {
            if (count > ruleSet.maxPerTeam) {
              throw new BadRequestException(
                `At most ${ruleSet.maxPerTeam} players can be selected from one team`,
              );
            }
          }
        }

        for (const [role, bounds] of Object.entries(ruleSet.roleLimits)) {
          const count = roleCounts.get(role) ?? 0;
          if (count < bounds.min || count > bounds.max) {
            throw new BadRequestException(
              `Role ${role} count (${count}) must be between ${bounds.min} and ${bounds.max}`,
            );
          }
        }

        if (ruleSet.budget !== null && totalCostCents > parseCents(ruleSet.budget)) {
          throw new BadRequestException("Squad cost exceeds tournament budget");
        }

        const baseline = entry
          ? await tx.query.fantasySquads.findFirst({
              columns: { id: true, version: true },
              where: and(eq(fantasySquads.entryId, entry.id), isNotNull(fantasySquads.acceptedAt)),
              orderBy: desc(fantasySquads.version),
            })
          : undefined;
        const currentVersion = baseline?.version ?? 0;
        if ((input.expectedVersion ?? 0) !== currentVersion) {
          throw new ConflictException(`Stale squad version: expected ${currentVersion}`);
        }

        const baselinePicks = baseline
          ? await tx.select({
              tournamentPlayerId: fantasySquadPicks.tournamentPlayerId,
              purchasePrice: fantasySquadPicks.purchasePrice,
            }).from(fantasySquadPicks).where(eq(fantasySquadPicks.squadId, baseline.id))
          : [];
        const baselineMap = new Map(baselinePicks.map((p) => [p.tournamentPlayerId, p.purchasePrice]));
        const outgoing = baselinePicks.filter((p) => !playerIds.has(p.tournamentPlayerId))
          .map((p) => p.tournamentPlayerId);
        const incoming = [...playerIds].filter((id) => !baselineMap.has(id));
        if (outgoing.length) {
          if (!input.requestId) {
            throw new BadRequestException("requestId is required when making player transfers");
          }
          const [used] = await tx.select({ count: sql<number>`count(*)::int` })
            .from(fantasyTransfers)
            .where(eq(fantasyTransfers.entryId, entry!.id));
          if ((used?.count ?? 0) + outgoing.length > ruleSet.transferLimit) {
            throw new ConflictException("Tournament transfer limit exceeded");
          }
        }

        if (!entry) {
          if (!input.entryName) {
            throw new BadRequestException("entryName is required when creating a fantasy entry");
          }
          const [created] = await tx.insert(fantasyEntries)
            .values({ tournamentId, userId, name: input.entryName }).returning();
          entry = created!;
        }

        const [squad] = await tx.insert(fantasySquads).values({
          entryId: entry.id,
          tournamentId,
          version: currentVersion + 1,
          acceptedAt: sql`clock_timestamp()`,
        }).returning({ id: fantasySquads.id, version: fantasySquads.version });
        const squadId = squad!.id;

        if (input.entryName && input.entryName !== entry.name) {
          await tx
            .update(fantasyEntries)
            .set({ name: input.entryName })
            .where(eq(fantasyEntries.id, entry.id));
          entry = { ...entry, name: input.entryName };
        }

        await tx.insert(fantasySquadPicks).values(
          input.picks.map((pick) => ({
            squadId,
            tournamentId,
            tournamentPlayerId: pick.tournamentPlayerId,
            slot: pick.slot,
            purchasePrice:
              ruleSet.budget !== null
                ? (baselineMap.get(pick.tournamentPlayerId) ??
                    poolById.get(pick.tournamentPlayerId)!.price)
                : null,
            isStarting: pick.isStarting,
            isCaptain: Boolean(pick.isCaptain),
            isViceCaptain: Boolean(pick.isViceCaptain),
          })),
        );

        let transferRequestId: string | null = null;
        if (input.requestId) {
          const [reqRow] = await tx
            .insert(fantasyTransferRequests)
            .values({
              entryId: entry.id,
              tournamentId,
              matchId: fixture.id,
              requestId: input.requestId,
            })
            .returning({ id: fantasyTransferRequests.id });
          transferRequestId = reqRow!.id;
        }

        if (outgoing.length > 0) {
          await tx.insert(fantasyTransfers).values(
            outgoing.map((outId, index) => {
              const inId = incoming[index]!;
              return {
                entryId: entry.id,
                tournamentId,
                matchId: fixture.id,
                transferRequestId,
                outgoingPlayerId: outId,
                incomingPlayerId: inId,
                salePrice:
                  ruleSet.budget !== null
                    ? (baselineMap.get(outId) ?? null)
                    : null,
                purchasePrice:
                  ruleSet.budget !== null
                    ? (poolById.get(inId)!.price ?? null)
                    : null,
                requestId: input.requestId!,
              };
            }),
          );
        }

        const response = await this.response(tx, entry, squad!, fixture, ruleSet, false);

        if (transferRequestId) {
          await tx
            .update(fantasyTransferRequests)
            .set({
              responsePayload: response as unknown as Record<string, unknown>,
            })
            .where(eq(fantasyTransferRequests.id, transferRequestId));
        }

        return response;
      });
    } catch (error) {
      const failure = error as { code?: string; cause?: { code?: string } };
      const code = failure.cause?.code ?? failure.code;
      if (code === "23505") {
        throw new ConflictException(
          "Concurrent entry or transfer conflict; reload and retry",
        );
      }
      throw error;
    }
  }

  async listTransfers(userId: string, tournamentId: string, page: number) {
    await this.loadOpenTournament(this.database.db, tournamentId);
    const [entry] = await this.database.db
      .select({ id: fantasyEntries.id })
      .from(fantasyEntries)
      .where(
        and(
          eq(fantasyEntries.tournamentId, tournamentId),
          eq(fantasyEntries.userId, userId),
        ),
      );
    if (!entry) throw new NotFoundException("Fantasy entry not found");

    const outReg = alias(tournamentPlayers, "out_reg");
    const inReg = alias(tournamentPlayers, "in_reg");
    const outPlayer = alias(players, "out_player");
    const inPlayer = alias(players, "in_player");

    const data = await this.database.db
      .select({
        id: fantasyTransfers.id,
        matchId: fantasyTransfers.matchId,
        matchNumber: matches.matchNumber,
        outgoingPlayerId: fantasyTransfers.outgoingPlayerId,
        outgoingPlayerName: outPlayer.name,
        incomingPlayerId: fantasyTransfers.incomingPlayerId,
        incomingPlayerName: inPlayer.name,
        salePrice: fantasyTransfers.salePrice,
        purchasePrice: fantasyTransfers.purchasePrice,
        requestId: fantasyTransfers.requestId,
        createdAt: fantasyTransfers.createdAt,
      })
      .from(fantasyTransfers)
      .leftJoin(matches, eq(matches.id, fantasyTransfers.matchId))
      .innerJoin(outReg, eq(outReg.id, fantasyTransfers.outgoingPlayerId))
      .innerJoin(outPlayer, eq(outPlayer.id, outReg.playerId))
      .innerJoin(inReg, eq(inReg.id, fantasyTransfers.incomingPlayerId))
      .innerJoin(inPlayer, eq(inPlayer.id, inReg.playerId))
      .where(eq(fantasyTransfers.entryId, entry.id))
      .orderBy(desc(fantasyTransfers.createdAt), desc(fantasyTransfers.id))
      .limit(PAGE_SIZE)
      .offset((page - 1) * PAGE_SIZE);

    return { data, page, pageSize: PAGE_SIZE };
  }
}
