import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { DatabaseService } from "../../../database/database.service";
import {
  fantasyRuleSets,
  fantasyScoringRules,
  tournamentFantasyConfigs,
  type RoleLimits,
} from "../../../db/fantasy";
import { matches } from "../../../db/matches";
import { statDefinitions } from "../../../db/statistics";
import {
  tournamentPlayers,
  tournaments,
} from "../../../db/tournaments";
import { LeaguesService } from "../leagues.service";
import { metricNames } from "../scoring/cricket";
import {
  supportedCricketRoles,
  type UpdateFantasyPlayersDto,
  type UpsertFantasyRulesDto,
} from "./fantasy-setup.dto";

type Db = DatabaseService["db"];
type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

function parseScaledDecimal(value: string, scale: number): bigint {
  const negative = value.startsWith("-");
  const raw = negative ? value.slice(1) : value;
  const [whole = "0", frac = ""] = raw.split(".");
  if (frac.length > scale) {
    throw new BadRequestException(`Decimal value exceeds ${scale} decimal places`);
  }
  const padded = frac.padEnd(scale, "0");
  const result = BigInt(whole) * BigInt(10 ** scale) + BigInt(padded);
  return negative ? -result : result;
}

@Injectable()
export class FantasySetupService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(LeaguesService) private readonly leagues: LeaguesService,
  ) {}

  private async dbNow(tx: Transaction): Promise<Date> {
    const result = await tx.execute(sql`select clock_timestamp() as now`);
    const raw = (result.rows[0] as { now: Date | string }).now;
    return raw instanceof Date ? raw : new Date(raw);
  }

  private async write<T>(
    userId: string,
    leagueId: string,
    tournamentId: string,
    action: (
      tx: Transaction,
      tournament: typeof tournaments.$inferSelect,
      now: Date,
    ) => Promise<T>,
  ): Promise<T> {
    await this.leagues.access(userId, leagueId, true);
    try {
      return await this.database.db.transaction(async (tx) => {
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
        const now = await this.dbNow(tx);
        return action(tx, tournament, now);
      });
    } catch (error) {
      const failure = error as { code?: string; cause?: { code?: string } };
      const code = failure.cause?.code ?? failure.code;
      if (code === "23505") {
        throw new ConflictException(
          "A conflicting fantasy setup record already exists",
        );
      }
      if (code === "23503") {
        throw new ConflictException(
          "This fantasy record is referenced by existing entries, fixtures, or scoring runs",
        );
      }
      throw error;
    }
  }

  private validateRoleLimits(
    roleLimits: Record<string, { min: number; max: number }> | undefined,
    squadSize: number,
  ): RoleLimits {
    if (!roleLimits) return {};
    const validRoles = new Set<string>(supportedCricketRoles);
    const normalized: RoleLimits = {};
    let minSum = 0;
    let maxSum = 0;

    for (const [role, bounds] of Object.entries(roleLimits)) {
      if (!validRoles.has(role)) {
        throw new BadRequestException(`Unsupported cricket role: ${role}`);
      }
      if (
        !bounds ||
        typeof bounds !== "object" ||
        !Number.isInteger(bounds.min) ||
        !Number.isInteger(bounds.max) ||
        bounds.min < 0 ||
        bounds.max < bounds.min ||
        bounds.max > squadSize
      ) {
        throw new BadRequestException(`Invalid min/max bounds for role ${role}`);
      }
      normalized[role] = { min: bounds.min, max: bounds.max };
      minSum += bounds.min;
      maxSum += bounds.max;
    }

    if (minSum > squadSize) {
      throw new BadRequestException(
        "Sum of minimum role limits cannot exceed squad size",
      );
    }
    if (
      Object.keys(normalized).length === supportedCricketRoles.length &&
      maxSum < squadSize
    ) {
      throw new BadRequestException(
        "Sum of maximum role limits must be at least squad size",
      );
    }
    return normalized;
  }

  private async ensureCricketStatDefinitions(tx: Transaction) {
    const metrics = Object.entries(metricNames).map(([key, name]) => ({
      sport: "cricket",
      key,
      name,
    }));
    await tx.insert(statDefinitions).values(metrics).onConflictDoNothing();
    const rows = await tx
      .select({ id: statDefinitions.id, key: statDefinitions.key })
      .from(statDefinitions)
      .where(
        and(
          eq(statDefinitions.sport, "cricket"),
          inArray(statDefinitions.key, Object.keys(metricNames)),
        ),
      );
    return new Map(rows.map((r) => [r.key, r.id]));
  }

  async getSetup(userId: string, leagueId: string, tournamentId: string) {
    await this.leagues.tournament(userId, leagueId, tournamentId);

    const [config] = await this.database.db
      .select()
      .from(tournamentFantasyConfigs)
      .where(eq(tournamentFantasyConfigs.tournamentId, tournamentId));

    const [ruleSet] = config?.publishedRuleSetId
      ? await this.database.db
          .select()
          .from(fantasyRuleSets)
          .where(eq(fantasyRuleSets.id, config.publishedRuleSetId))
      : await this.database.db
          .select()
          .from(fantasyRuleSets)
          .where(eq(fantasyRuleSets.tournamentId, tournamentId))
          .orderBy(desc(fantasyRuleSets.version), desc(fantasyRuleSets.createdAt))
          .limit(1);

    const scoringRules = ruleSet
      ? await this.database.db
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
          .orderBy(asc(statDefinitions.key))
      : [];

    const [pool] = await this.database.db
      .select({
        totalRegistrations: sql<number>`count(*)::int`,
        activeRegistrations: sql<number>`count(*) filter (where ${tournamentPlayers.isActive})::int`,
        pricedActiveRegistrations: sql<number>`count(*) filter (where ${tournamentPlayers.isActive} and ${tournamentPlayers.price} is not null)::int`,
      })
      .from(tournamentPlayers)
      .where(eq(tournamentPlayers.tournamentId, tournamentId));

    return {
      tournamentId,
      isOpen: config?.isOpen ?? false,
      openedAt: config?.openedAt ?? null,
      publishedRuleSetId: config?.publishedRuleSetId ?? null,
      isFrozen: config?.openedAt != null,
      ruleSet: ruleSet
        ? {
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
            publishedAt: ruleSet.publishedAt,
            scoringRules,
          }
        : null,
      supportedMetrics: Object.entries(metricNames).map(([key, name]) => ({
        key,
        name,
      })),
      supportedRoles: supportedCricketRoles,
      poolSummary: pool ?? {
        totalRegistrations: 0,
        activeRegistrations: 0,
        pricedActiveRegistrations: 0,
      },
    };
  }

  async upsertRules(
    userId: string,
    leagueId: string,
    tournamentId: string,
    input: UpsertFantasyRulesDto,
  ) {
    if (input.startingSize > input.squadSize) {
      throw new BadRequestException("Starting size cannot exceed squad size");
    }
    if (
      input.maxPerTeam !== undefined &&
      input.maxPerTeam !== null &&
      input.maxPerTeam > input.squadSize
    ) {
      throw new BadRequestException("Max per team cannot exceed squad size");
    }
    if (parseScaledDecimal(input.captainMultiplier, 2) < 100n) {
      throw new BadRequestException("Captain multiplier must be at least 1.00");
    }
    const roleLimits = this.validateRoleLimits(input.roleLimits, input.squadSize);

    for (const rule of input.scoringRules) {
      if (
        rule.minimum !== undefined &&
        rule.minimum !== null &&
        rule.maximum !== undefined &&
        rule.maximum !== null
      ) {
        if (
          parseScaledDecimal(rule.maximum, 4) <
          parseScaledDecimal(rule.minimum, 4)
        ) {
          throw new BadRequestException(
            `Maximum cannot be less than minimum for ${rule.statKey}`,
          );
        }
      }
    }

    return this.write(userId, leagueId, tournamentId, async (tx) => {
      const [config] = await tx
        .select()
        .from(tournamentFantasyConfigs)
        .where(eq(tournamentFantasyConfigs.tournamentId, tournamentId))
        .for("update");
      if (config?.openedAt) {
        throw new ConflictException(
          "Fantasy rules are frozen after entries have opened",
        );
      }

      const statIds = await this.ensureCricketStatDefinitions(tx);
      const [existing] = await tx
        .select()
        .from(fantasyRuleSets)
        .where(eq(fantasyRuleSets.tournamentId, tournamentId))
        .orderBy(desc(fantasyRuleSets.version), desc(fantasyRuleSets.createdAt))
        .limit(1);

      let ruleSetId: string;
      let version: number;

      if (existing && !existing.publishedAt) {
        ruleSetId = existing.id;
        version = existing.version;
        await tx
          .update(fantasyRuleSets)
          .set({
            name: input.name,
            squadSize: input.squadSize,
            startingSize: input.startingSize,
            budget: input.budget ?? null,
            maxPerTeam: input.maxPerTeam ?? null,
            transferLimit: input.transferLimit,
            captainMultiplier: input.captainMultiplier,
            roleLimits,
          })
          .where(eq(fantasyRuleSets.id, existing.id));
        await tx
          .delete(fantasyScoringRules)
          .where(eq(fantasyScoringRules.ruleSetId, existing.id));
      } else {
        version = existing ? existing.version + 1 : 1;
        const [created] = await tx
          .insert(fantasyRuleSets)
          .values({
            tournamentId,
            name: input.name,
            version,
            squadSize: input.squadSize,
            startingSize: input.startingSize,
            budget: input.budget ?? null,
            maxPerTeam: input.maxPerTeam ?? null,
            transferLimit: input.transferLimit,
            captainMultiplier: input.captainMultiplier,
            roleLimits,
          })
          .returning({ id: fantasyRuleSets.id });
        ruleSetId = created!.id;
      }

      await tx.insert(fantasyScoringRules).values(
        input.scoringRules.map((rule) => ({
          ruleSetId,
          statDefinitionId: statIds.get(rule.statKey)!,
          pointsPerUnit: rule.pointsPerUnit,
          minimum: rule.minimum ?? null,
          maximum: rule.maximum ?? null,
        })),
      );

      if (!config) {
        await tx.insert(tournamentFantasyConfigs).values({
          tournamentId,
          isOpen: false,
        });
      }

      return { id: ruleSetId, version };
    });
  }

  async updatePlayers(
    userId: string,
    leagueId: string,
    tournamentId: string,
    input: UpdateFantasyPlayersDto,
  ) {
    const ids = input.players.map((p) => p.registrationId);
    if (new Set(ids).size !== ids.length) {
      throw new BadRequestException("Duplicate registrationId in request");
    }
    for (const item of input.players) {
      if (item.price === undefined && item.isActive === undefined) {
        throw new BadRequestException(
          "Each player update must include price or isActive",
        );
      }
    }

    return this.write(userId, leagueId, tournamentId, async (tx) => {
      const [config] = await tx
        .select()
        .from(tournamentFantasyConfigs)
        .where(eq(tournamentFantasyConfigs.tournamentId, tournamentId))
        .for("update");
      const hasPriceEdit = input.players.some((p) => p.price !== undefined);
      if (config?.openedAt && hasPriceEdit) {
        throw new ConflictException(
          "Fantasy player prices are frozen after entries have opened",
        );
      }

      const existing = await tx
        .select({ id: tournamentPlayers.id })
        .from(tournamentPlayers)
        .where(
          and(
            eq(tournamentPlayers.tournamentId, tournamentId),
            inArray(tournamentPlayers.id, ids),
          ),
        );
      if (existing.length !== ids.length) {
        throw new NotFoundException(
          "One or more tournament player registrations were not found",
        );
      }

      for (const item of input.players) {
        const updates: Partial<typeof tournamentPlayers.$inferInsert> = {};
        if (item.price !== undefined) updates.price = item.price;
        if (item.isActive !== undefined) updates.isActive = item.isActive;
        await tx
          .update(tournamentPlayers)
          .set(updates)
          .where(
            and(
              eq(tournamentPlayers.id, item.registrationId),
              eq(tournamentPlayers.tournamentId, tournamentId),
            ),
          );
      }
    });
  }

  async publish(userId: string, leagueId: string, tournamentId: string) {
    return this.write(userId, leagueId, tournamentId, async (tx, tournament, now) => {
      const [config] = await tx
        .select()
        .from(tournamentFantasyConfigs)
        .where(eq(tournamentFantasyConfigs.tournamentId, tournamentId))
        .for("update");
      if (config?.isOpen && config.publishedRuleSetId && config.openedAt) {
        return {
          tournamentId,
          publishedRuleSetId: config.publishedRuleSetId,
          isOpen: true,
          openedAt: config.openedAt,
        };
      }

      const [ruleSet] = await tx
        .select()
        .from(fantasyRuleSets)
        .where(eq(fantasyRuleSets.tournamentId, tournamentId))
        .orderBy(desc(fantasyRuleSets.version), desc(fantasyRuleSets.createdAt))
        .limit(1);
      if (!ruleSet) {
        throw new ConflictException(
          "Configure fantasy rules before opening fantasy entries",
        );
      }

      const scoringRules = await tx
        .select({ id: fantasyScoringRules.id })
        .from(fantasyScoringRules)
        .where(eq(fantasyScoringRules.ruleSetId, ruleSet.id));
      if (!scoringRules.length) {
        throw new ConflictException(
          "Add at least one scoring rule before opening fantasy entries",
        );
      }

      if (!tournament.schedulePublishedAt) {
        throw new ConflictException("Publish the schedule before opening fixture-based fantasy");
      }
      const upcoming = await tx.query.matches.findFirst({
        columns: { id: true },
        where: and(
          eq(matches.tournamentId, tournamentId),
          eq(matches.status, "upcoming"),
          isNull(matches.startedAt),
        ),
      });
      if (!upcoming) {
        throw new ConflictException("Add an upcoming fixture before opening fantasy");
      }

      const activePool = await tx
        .select({
          id: tournamentPlayers.id,
          teamId: tournamentPlayers.teamId,
          role: tournamentPlayers.role,
          price: tournamentPlayers.price,
        })
        .from(tournamentPlayers)
        .where(
          and(
            eq(tournamentPlayers.tournamentId, tournamentId),
            eq(tournamentPlayers.isActive, true),
          ),
        );

      if (activePool.length < ruleSet.squadSize) {
        throw new ConflictException(
          `At least ${ruleSet.squadSize} active players are required to open fantasy`,
        );
      }

      const byRole = new Map<string, number>();
      const byTeam = new Map<string, number>();
      for (const p of activePool) {
        byRole.set(p.role, (byRole.get(p.role) ?? 0) + 1);
        byTeam.set(p.teamId, (byTeam.get(p.teamId) ?? 0) + 1);
      }

      for (const [role, bounds] of Object.entries(ruleSet.roleLimits)) {
        if ((byRole.get(role) ?? 0) < bounds.min) {
          throw new ConflictException(
            `Not enough active ${role} players to satisfy minimum role limit (${bounds.min})`,
          );
        }
      }

      if (ruleSet.maxPerTeam !== null) {
        let maxConstructible = 0;
        for (const count of byTeam.values()) {
          maxConstructible += Math.min(count, ruleSet.maxPerTeam);
        }
        if (maxConstructible < ruleSet.squadSize) {
          throw new ConflictException(
            "Active player distribution across teams cannot form a valid squad under maxPerTeam",
          );
        }
      }

      if (ruleSet.budget !== null) {
        const unpriced = activePool.filter((p) => p.price === null);
        if (unpriced.length > 0) {
          throw new ConflictException(
            "All active players must have a price before opening a budgeted fantasy tournament",
          );
        }
        const sortedPrices = activePool
          .map((p) => parseScaledDecimal(p.price!, 2))
          .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        const minSquadCost = sortedPrices
          .slice(0, ruleSet.squadSize)
          .reduce((acc, v) => acc + v, 0n);
        const budgetScaled = parseScaledDecimal(ruleSet.budget, 2);
        if (minSquadCost > budgetScaled) {
          throw new ConflictException(
            "Tournament budget is too low to afford any valid squad from the priced player pool",
          );
        }
      }

      await tx
        .update(fantasyRuleSets)
        .set({ publishedAt: now })
        .where(eq(fantasyRuleSets.id, ruleSet.id));

      await tx
        .insert(tournamentFantasyConfigs)
        .values({
          tournamentId,
          publishedRuleSetId: ruleSet.id,
          isOpen: true,
          openedAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: tournamentFantasyConfigs.tournamentId,
          set: {
            publishedRuleSetId: ruleSet.id,
            isOpen: true,
            openedAt: now,
            updatedAt: now,
          },
        });

      return {
        tournamentId,
        publishedRuleSetId: ruleSet.id,
        isOpen: true,
        openedAt: now,
      };
    });
  }
}
