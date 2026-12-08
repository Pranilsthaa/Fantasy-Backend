import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { and, asc, desc, eq, ilike, inArray, lt, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { DatabaseService } from "../../../database/database.service";
import {
  fantasyEntries,
  fantasyRuleSets,
  fantasyScoringRules,
  fantasySquadPicks,
  fantasySquads,
  fantasyTransferRequests,
  fantasyTransfers,
  tournamentFantasyConfigs,
} from "../../../db/fantasy";
import { players } from "../../../db/players";
import { statDefinitions } from "../../../db/statistics";
import { teams } from "../../../db/teams";
import {
  tournamentPlayers,
  tournamentRounds,
  tournaments,
} from "../../../db/tournaments";
import { PAGE_SIZE } from "../pagination";
import type {
  FantasyEntrySquadResponseDto,
  FantasyPoolQueryDto,
  SaveSquadDto,
  SquadPickResponseDto,
} from "./fantasy-entry.dto";

type Db = DatabaseService["db"];
type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Queryable = Db | Transaction;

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

  private async dbNow(q: Queryable): Promise<Date> {
    const res = await q.execute(sql`select now() as now`);
    const raw = (res.rows[0] as { now: Date | string }).now;
    return raw instanceof Date ? raw : new Date(raw);
  }

  private async loadOpenTournament(q: Queryable, tournamentId: string) {
    const [row] = await q
      .select({
        tournamentId: tournaments.id,
        tournamentName: tournaments.name,
        timezone: tournaments.timezone,
        tournamentStatus: tournaments.status,
        isOpen: tournamentFantasyConfigs.isOpen,
        fixtureBased: tournamentFantasyConfigs.fixtureBased,
        openedAt: tournamentFantasyConfigs.openedAt,
        publishedRuleSetId: tournamentFantasyConfigs.publishedRuleSetId,
      })
      .from(tournaments)
      .innerJoin(
        tournamentFantasyConfigs,
        eq(tournamentFantasyConfigs.tournamentId, tournaments.id),
      )
      .where(eq(tournaments.id, tournamentId));

    if (!row || !row.isOpen || row.fixtureBased || !row.publishedRuleSetId) {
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

  /**
   * Idempotently materializes a locked round snapshot for an entry if it was
   * eligible before the round deadline (used lazily on reads/edits and by scoring).
   * Returns null if the user joined after this round locked (no retroactive points).
   */
  async materializeRoundSnapshot(
    tx: Transaction,
    entryId: string,
    tournamentId: string,
    targetRound: { id: string; number: number; deadline: Date },
  ): Promise<string | null> {
    const [existing] = await tx
      .select({ id: fantasySquads.id, status: fantasySquads.status })
      .from(fantasySquads)
      .where(
        and(
          eq(fantasySquads.entryId, entryId),
          eq(fantasySquads.roundId, targetRound.id),
        ),
      )
      .for("update");

    if (existing) {
      if (existing.status === "draft") {
        await tx
          .update(fantasySquads)
          .set({ status: "locked", lockedAt: targetRound.deadline })
          .where(eq(fantasySquads.id, existing.id));
      }
      return existing.id;
    }

    const [source] = await tx
      .select({
        id: fantasySquads.id,
        version: fantasySquads.version,
      })
      .from(fantasySquads)
      .innerJoin(
        tournamentRounds,
        eq(tournamentRounds.id, fantasySquads.roundId),
      )
      .where(
        and(
          eq(fantasySquads.entryId, entryId),
          eq(fantasySquads.tournamentId, tournamentId),
          lt(tournamentRounds.number, targetRound.number),
        ),
      )
      .orderBy(desc(tournamentRounds.number))
      .limit(1);

    if (!source) return null;

    const [created] = await tx
      .insert(fantasySquads)
      .values({
        entryId,
        tournamentId,
        roundId: targetRound.id,
        version: source.version,
        sourceSquadId: source.id,
        status: "locked",
        lockedAt: targetRound.deadline,
      })
      .returning({ id: fantasySquads.id });

    // Single set-based SQL copy — zero N+1 round trips
    await tx.execute(sql`
      insert into fantasy_squad_picks (
        squad_id, tournament_id, tournament_player_id, slot,
        purchase_price, is_starting, is_captain, is_vice_captain
      )
      select
        ${created!.id}, tournament_id, tournament_player_id, slot,
        purchase_price, is_starting, is_captain, is_vice_captain
      from fantasy_squad_picks
      where squad_id = ${source.id}
    `);

    return created!.id;
  }

  async getOverview(userId: string, tournamentId: string) {
    const { config, ruleSet } = await this.loadOpenTournament(
      this.database.db,
      tournamentId,
    );
    const now = await this.dbNow(this.database.db);

    const [rounds, scoringRules, entryRows, poolTeams] = await Promise.all([
      this.database.db
        .select({
          id: tournamentRounds.id,
          number: tournamentRounds.number,
          name: tournamentRounds.name,
          deadline: tournamentRounds.deadline,
        })
        .from(tournamentRounds)
        .where(eq(tournamentRounds.tournamentId, tournamentId))
        .orderBy(asc(tournamentRounds.number)),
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

    const mappedRounds = rounds.map((r) => ({
      ...r,
      isLocked: r.deadline.getTime() <= now.getTime(),
    }));
    const closed = config.tournamentStatus === "completed" || config.tournamentStatus === "archived";
    const editableRound = closed ? null : mappedRounds.find((r) => !r.isLocked) ?? null;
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
      editableRound,
      rounds: mappedRounds,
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
    roundId?: string,
  ): Promise<FantasyEntrySquadResponseDto> {
    const { ruleSet } = await this.loadOpenTournament(
      this.database.db,
      tournamentId,
    );
    const now = await this.dbNow(this.database.db);

    const [entry] = await this.database.db
      .select()
      .from(fantasyEntries)
      .where(
        and(
          eq(fantasyEntries.tournamentId, tournamentId),
          eq(fantasyEntries.userId, userId),
        ),
      );
    if (!entry) throw new NotFoundException("Fantasy entry not found");

    const rounds = await this.database.db
      .select()
      .from(tournamentRounds)
      .where(eq(tournamentRounds.tournamentId, tournamentId))
      .orderBy(asc(tournamentRounds.number));

    const targetRound = roundId
      ? rounds.find((r) => r.id === roundId)
      : rounds.find((r) => r.deadline.getTime() > now.getTime()) ??
        rounds[rounds.length - 1];

    if (!targetRound) {
      throw new NotFoundException("Tournament round not found");
    }

    const [resolved] = await this.database.db
      .select({
        id: fantasySquads.id,
        roundId: fantasySquads.roundId,
        version: fantasySquads.version,
        status: fantasySquads.status,
      })
      .from(fantasySquads)
      .innerJoin(
        tournamentRounds,
        eq(tournamentRounds.id, fantasySquads.roundId),
      )
      .where(
        and(
          eq(fantasySquads.entryId, entry.id),
          eq(fantasySquads.tournamentId, tournamentId),
          sql`${tournamentRounds.number} <= ${targetRound.number}`,
        ),
      )
      .orderBy(desc(tournamentRounds.number))
      .limit(1);

    if (!resolved) {
      throw new NotFoundException(
        "No squad exists for this round (late entry starts on a later round)",
      );
    }

    const [picks, transferCountRows] = await Promise.all([
      this.loadSquadPicksWithDetails(this.database.db, resolved.id),
      this.database.db
        .select({ count: sql<number>`count(*)::int` })
        .from(fantasyTransfers)
        .where(eq(fantasyTransfers.entryId, entry.id)),
    ]);

    const transfersUsed = transferCountRows[0]?.count ?? 0;
    const budgetSummary = this.computeBudgetSummary(ruleSet.budget, picks);

    return {
      entryId: entry.id,
      entryName: entry.name,
      tournamentId,
      roundId: targetRound.id,
      roundNumber: targetRound.number,
      roundName: targetRound.name,
      roundDeadline: targetRound.deadline,
      isLocked:
        (resolved.roundId === targetRound.id && resolved.status === "locked") ||
        targetRound.deadline.getTime() <= now.getTime(),
      squadId: resolved.id,
      version: resolved.version,
      isCarriedForward: resolved.roundId !== targetRound.id,
      transferLimit: ruleSet.transferLimit,
      transfersUsed,
      transfersRemaining: Math.max(0, ruleSet.transferLimit - transfersUsed),
      ...budgetSummary,
      picks,
    };
  }

  async saveSquad(
    userId: string,
    tournamentId: string,
    input: SaveSquadDto,
  ): Promise<FantasyEntrySquadResponseDto> {
    try {
      return await this.database.db.transaction(async (tx) => {
        const { config, ruleSet } = await this.loadOpenTournament(
          tx,
          tournamentId,
        );
        if (
          config.tournamentStatus === "completed" ||
          config.tournamentStatus === "archived"
        ) {
          throw new ConflictException("This tournament is closed");
        }

        // Lock ONLY this user's entry row (never the tournament row!) for high concurrency.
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
              ),
            );
          if (existingReq?.responsePayload) {
            return existingReq.responsePayload as unknown as FantasyEntrySquadResponseDto;
          }
        }

        // Authoritative DB time AFTER acquiring entry lock
        const now = await this.dbNow(tx);

        const rounds = await tx
          .select()
          .from(tournamentRounds)
          .where(eq(tournamentRounds.tournamentId, tournamentId))
          .orderBy(asc(tournamentRounds.number));

        const targetRound = input.roundId
          ? rounds.find((r) => r.id === input.roundId)
          : rounds.find((r) => r.deadline.getTime() > now.getTime());

        if (!targetRound) {
          throw new ConflictException(
            "No open round is available for squad edits",
          );
        }
        if (targetRound.deadline.getTime() <= now.getTime()) {
          throw new ConflictException("This round deadline has passed");
        }
        // Only allow editing the next open round so rounds stay sequential
        const nextOpenRound = rounds.find(
          (r) => r.deadline.getTime() > now.getTime(),
        );
        if (!nextOpenRound || nextOpenRound.id !== targetRound.id) {
          throw new ConflictException(
            "Only the next upcoming open round can be edited",
          );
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

        // Case A: First valid save -> create entry + initial squad (0 transfers spent)
        if (!entry) {
          const entryName = input.entryName?.trim();
          if (!entryName) {
            throw new BadRequestException(
              "entryName is required when creating a fantasy entry",
            );
          }
          const [createdEntry] = await tx
            .insert(fantasyEntries)
            .values({
              tournamentId,
              userId,
              name: entryName,
            })
            .returning();
          entry = createdEntry!;

          const [createdSquad] = await tx
            .insert(fantasySquads)
            .values({
              entryId: entry.id,
              tournamentId,
              roundId: targetRound.id,
              version: 1,
              status: "draft",
            })
            .returning();

          await tx.insert(fantasySquadPicks).values(
            input.picks.map((pick) => ({
              squadId: createdSquad!.id,
              tournamentId,
              tournamentPlayerId: pick.tournamentPlayerId,
              slot: pick.slot,
              purchasePrice:
                ruleSet.budget !== null
                  ? poolById.get(pick.tournamentPlayerId)!.price
                  : null,
              isStarting: pick.isStarting,
              isCaptain: Boolean(pick.isCaptain),
              isViceCaptain: Boolean(pick.isViceCaptain),
            })),
          );

          const picksWithDetails = await this.loadSquadPicksWithDetails(
            tx,
            createdSquad!.id,
          );
          const response: FantasyEntrySquadResponseDto = {
            entryId: entry.id,
            entryName: entry.name,
            tournamentId,
            roundId: targetRound.id,
            roundNumber: targetRound.number,
            roundName: targetRound.name,
            roundDeadline: targetRound.deadline,
            isLocked: false,
            squadId: createdSquad!.id,
            version: 1,
            isCarriedForward: false,
            transferLimit: ruleSet.transferLimit,
            transfersUsed: 0,
            transfersRemaining: ruleSet.transferLimit,
            ...this.computeBudgetSummary(ruleSet.budget, picksWithDetails),
            picks: picksWithDetails,
          };

          if (input.requestId) {
            await tx.insert(fantasyTransferRequests).values({
              entryId: entry.id,
              tournamentId,
              roundId: targetRound.id,
              requestId: input.requestId,
              responsePayload: response as unknown as Record<string, unknown>,
            });
          }

          return response;
        }

        // Case B: Existing entry -> resolve baseline squad (current round or carry-forward)
        const [latestSquad] = await tx
          .select({
            id: fantasySquads.id,
            roundId: fantasySquads.roundId,
            roundNumber: tournamentRounds.number,
            roundDeadline: tournamentRounds.deadline,
            version: fantasySquads.version,
            status: fantasySquads.status,
          })
          .from(fantasySquads)
          .innerJoin(
            tournamentRounds,
            eq(tournamentRounds.id, fantasySquads.roundId),
          )
          .where(
            and(
              eq(fantasySquads.entryId, entry.id),
              eq(fantasySquads.tournamentId, tournamentId),
              sql`${tournamentRounds.number} <= ${targetRound.number}`,
            ),
          )
          .orderBy(desc(tournamentRounds.number))
          .limit(1);

        if (!latestSquad) {
          throw new ConflictException("Entry has no baseline squad");
        }

        if (
          input.expectedVersion !== undefined &&
          input.expectedVersion !== latestSquad.version
        ) {
          throw new ConflictException(
            `Stale squad version: expected ${latestSquad.version}`,
          );
        }

        // Opportunistically lock a past round's draft squad before carrying forward
        if (
          latestSquad.roundId !== targetRound.id &&
          latestSquad.status === "draft" &&
          latestSquad.roundDeadline.getTime() <= now.getTime()
        ) {
          await tx
            .update(fantasySquads)
            .set({ status: "locked", lockedAt: latestSquad.roundDeadline })
            .where(eq(fantasySquads.id, latestSquad.id));
        }

        const baselinePicks = await tx
          .select({
            tournamentPlayerId: fantasySquadPicks.tournamentPlayerId,
            purchasePrice: fantasySquadPicks.purchasePrice,
          })
          .from(fantasySquadPicks)
          .where(eq(fantasySquadPicks.squadId, latestSquad.id));

        const baselineMap = new Map(
          baselinePicks.map((p) => [p.tournamentPlayerId, p.purchasePrice]),
        );
        const outgoing = baselinePicks
          .filter((p) => !playerIds.has(p.tournamentPlayerId))
          .map((p) => p.tournamentPlayerId);
        const incoming = [...playerIds].filter((id) => !baselineMap.has(id));

        // Count transfers already used across the whole tournament
        const [usedRow] = await tx
          .select({ count: sql<number>`count(*)::int` })
          .from(fantasyTransfers)
          .where(eq(fantasyTransfers.entryId, entry.id));
        const usedBefore = usedRow?.count ?? 0;

        if (outgoing.length > 0) {
          if (!input.requestId) {
            throw new BadRequestException(
              "requestId is required when making player transfers",
            );
          }
          if (usedBefore + outgoing.length > ruleSet.transferLimit) {
            throw new ConflictException(
              `Transfer limit exceeded (${usedBefore} used, ${outgoing.length} requested, limit ${ruleSet.transferLimit})`,
            );
          }
        }

        const nextVersion = latestSquad.version + 1;
        let squadId: string;

        if (latestSquad.roundId === targetRound.id) {
          if (latestSquad.status === "locked") {
            throw new ConflictException("Squad for this round is already locked");
          }
          squadId = latestSquad.id;
          await tx
            .update(fantasySquads)
            .set({ version: nextVersion })
            .where(eq(fantasySquads.id, squadId));
          await tx
            .delete(fantasySquadPicks)
            .where(eq(fantasySquadPicks.squadId, squadId));
        } else {
          const [createdSquad] = await tx
            .insert(fantasySquads)
            .values({
              entryId: entry.id,
              tournamentId,
              roundId: targetRound.id,
              version: nextVersion,
              sourceSquadId: latestSquad.id,
              status: "draft",
            })
            .returning({ id: fantasySquads.id });
          squadId = createdSquad!.id;
        }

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
              roundId: targetRound.id,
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
                roundId: targetRound.id,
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

        const transfersUsed = usedBefore + outgoing.length;
        const picksWithDetails = await this.loadSquadPicksWithDetails(
          tx,
          squadId,
        );
        const response: FantasyEntrySquadResponseDto = {
          entryId: entry.id,
          entryName: entry.name,
          tournamentId,
          roundId: targetRound.id,
          roundNumber: targetRound.number,
          roundName: targetRound.name,
          roundDeadline: targetRound.deadline,
          isLocked: false,
          squadId,
          version: nextVersion,
          isCarriedForward: false,
          transferLimit: ruleSet.transferLimit,
          transfersUsed,
          transfersRemaining: Math.max(0, ruleSet.transferLimit - transfersUsed),
          ...this.computeBudgetSummary(ruleSet.budget, picksWithDetails),
          picks: picksWithDetails,
        };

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
        roundId: fantasyTransfers.roundId,
        roundNumber: tournamentRounds.number,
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
      .innerJoin(
        tournamentRounds,
        eq(tournamentRounds.id, fantasyTransfers.roundId),
      )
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
