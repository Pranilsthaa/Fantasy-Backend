import { Inject, Injectable, NotFoundException } from "@nestjs/common";
import { and, asc, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { DatabaseService } from "../../../database/database.service";
import {
  fantasyEntries,
  fantasyEntryMatchPoints,
  fantasyRuleSets,
  fantasyScoringRules,
  fantasySquadPicks,
  fantasySquads,
  playerMatchPoints,
  scoringRuns,
  tournamentFantasyConfigs,
} from "../../../db/fantasy";
import { matches } from "../../../db/matches";
import { players } from "../../../db/players";
import {
  matchPlayers,
  matchResults,
  matchStatRevisions,
  playerMatchStats,
  statDefinitions,
} from "../../../db/statistics";
import {
  tournamentPlayers,
  tournamentRounds,
} from "../../../db/tournaments";
import { LeaguesService } from "../leagues.service";

export const FANTASY_ENGINE_VERSION = "v1";
const MAX_ATTEMPTS = 5;
const DEFAULT_LEASE_SECONDS = 60;

type Db = DatabaseService["db"];
type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

function parseScaled4(value: string): bigint {
  const neg = value.startsWith("-");
  const raw = neg ? value.slice(1) : value;
  const [whole = "0", frac = ""] = raw.split(".");
  const scaled = BigInt(whole) * 10000n + BigInt(frac.padEnd(4, "0").slice(0, 4));
  return neg ? -scaled : scaled;
}

function formatScaled4(scaled: bigint): string {
  const neg = scaled < 0n;
  const abs = neg ? -scaled : scaled;
  const whole = abs / 10000n;
  const frac = (abs % 10000n).toString().padStart(4, "0");
  return `${neg ? "-" : ""}${whole}.${frac}`;
}

export interface StatRuleInput {
  statDefinitionId: string;
  statKey: string;
  pointsPerUnit: string;
  minimum: string | null;
  maximum: string | null;
}

export interface PlayerStatObservation {
  tournamentPlayerId: string;
  statDefinitionId: string;
  value: string;
}

/**
 * Pure, sport-scoped player points evaluator using exact 4-decimal BigInt math.
 * No-result / abandoned fixtures award 0.0000 to all participating players.
 */
export function evaluatePlayerMatchPoints(
  participantIds: string[],
  outcome: string | null,
  rules: StatRuleInput[],
  observations: PlayerStatObservation[],
): Array<{ tournamentPlayerId: string; points: string; breakdown: Record<string, string> }> {
  if (outcome === "no_result") {
    return participantIds.map((tournamentPlayerId) => ({
      tournamentPlayerId,
      points: "0.0000",
      breakdown: {},
    }));
  }

  const obsByPlayer = new Map<string, Map<string, bigint>>();
  for (const obs of observations) {
    let m = obsByPlayer.get(obs.tournamentPlayerId);
    if (!m) {
      m = new Map();
      obsByPlayer.set(obs.tournamentPlayerId, m);
    }
    m.set(obs.statDefinitionId, parseScaled4(obs.value));
  }

  return participantIds.map((tournamentPlayerId) => {
    const playerStats = obsByPlayer.get(tournamentPlayerId);
    let totalScaled = 0n;
    const breakdown: Record<string, string> = {};

    if (playerStats) {
      for (const rule of rules) {
        const val = playerStats.get(rule.statDefinitionId);
        if (val === undefined) continue;
        if (rule.minimum !== null && val < parseScaled4(rule.minimum)) continue;
        if (rule.maximum !== null && val > parseScaled4(rule.maximum)) continue;

        const ppu = parseScaled4(rule.pointsPerUnit);
        // Both val and ppu are scaled by 10^4 -> product is scaled by 10^8 -> divide by 10^4 (half-away-from-zero)
        const rawProduct = val * ppu;
        const half = rawProduct >= 0n ? 5000n : -5000n;
        const rulePoints = (rawProduct + half) / 10000n;
        if (rulePoints !== 0n) {
          totalScaled += rulePoints;
          const prev = breakdown[rule.statKey]
            ? parseScaled4(breakdown[rule.statKey]!)
            : 0n;
          breakdown[rule.statKey] = formatScaled4(prev + rulePoints);
        }
      }
    }

    return {
      tournamentPlayerId,
      points: formatScaled4(totalScaled),
      breakdown,
    };
  });
}

@Injectable()
export class FantasyScoringService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(LeaguesService) private readonly leagues: LeaguesService,
  ) {}

  /**
   * Called inside ScoringService.publish's transaction when an official scorecard
   * revision commits. A fixture qualifies once it starts after fantasy opens.
   */
  async enqueueForPublishedRevision(
    tx: Transaction,
    params: {
      tournamentId: string;
      matchId: string;
      revisionId: string;
    },
  ): Promise<string | null> {
    const [config] = await tx
      .select({
        ruleSetId: tournamentFantasyConfigs.publishedRuleSetId,
        eligible: sql<boolean>`coalesce(${matches.startedAt} >= ${tournamentFantasyConfigs.openedAt}, false)`,
      })
      .from(tournamentFantasyConfigs)
      .innerJoin(matches, eq(matches.tournamentId, tournamentFantasyConfigs.tournamentId))
      .where(and(
        eq(tournamentFantasyConfigs.tournamentId, params.tournamentId),
        eq(tournamentFantasyConfigs.isOpen, true),
        eq(matches.id, params.matchId),
      ));
    if (!config?.ruleSetId) return null;

    // Corrections to old results use their existing scoring scope.
    const previous = await tx.query.scoringRuns.findFirst({
      columns: { roundId: true, ruleSetId: true, engineVersion: true },
      where: and(eq(scoringRuns.matchId, params.matchId), eq(scoringRuns.tournamentId, params.tournamentId)),
      orderBy: [desc(scoringRuns.isCurrent), desc(scoringRuns.createdAt)],
    });
    if (!previous && !config.eligible) return null;

    const [inserted] = await tx
      .insert(scoringRuns)
      .values({
        tournamentId: params.tournamentId,
        matchId: params.matchId,
        roundId: previous?.roundId ?? null,
        revisionId: params.revisionId,
        ruleSetId: previous?.ruleSetId ?? config.ruleSetId,
        engineVersion: previous?.engineVersion ?? FANTASY_ENGINE_VERSION,
        status: "pending",
        isCurrent: false,
      })
      .onConflictDoNothing()
      .returning({ id: scoringRuns.id });

    const runId = inserted?.id ?? null;

    if (runId) {
      // Supersede any older pending/failed runs for this match (keep any current completed run live!)
      await tx
        .update(scoringRuns)
        .set({ status: "superseded", supersededByRunId: runId })
        .where(
          and(
            eq(scoringRuns.tournamentId, params.tournamentId),
            eq(scoringRuns.matchId, params.matchId),
            ne(scoringRuns.id, runId),
            inArray(scoringRuns.status, ["pending", "failed"]),
          ),
        );
    }

    return runId;
  }

  /**
   * Claims the next eligible pending or lease-expired scoring run using
   * FOR UPDATE SKIP LOCKED so multiple workers can run concurrently.
   */
  async claimNextRun(
    workerId: string,
    tournamentId?: string,
    leaseSeconds = DEFAULT_LEASE_SECONDS,
  ): Promise<string | null> {
    return this.database.db.transaction(async (tx) => {
      const filterSql = tournamentId
        ? sql`and tournament_id = ${tournamentId}`
        : sql``;
      const claimed = await tx.execute(sql`
        with next_run as (
          select id
          from scoring_runs
          where (
            (status = 'pending' and next_attempt_at <= now())
            or (status = 'running' and leased_until <= now())
          )
          ${filterSql}
          order by created_at asc
          for update skip locked
          limit 1
        )
        update scoring_runs sr
        set
          status = 'running',
          attempts = sr.attempts + 1,
          leased_by = ${workerId},
          leased_until = now() + (${leaseSeconds} * interval '1 second'),
          last_error = null
        from next_run
        where sr.id = next_run.id
        returning sr.id
      `);
      const row = claimed.rows[0] as { id: string } | undefined;
      return row?.id ?? null;
    });
  }

  /**
   * Processes a claimed scoring run atomically:
   * - Confirms the source stat revision is still published (aborts as superseded if stale)
   * - Evaluates player_match_points
   * - Resolves immutable squads at the fixture cutoff for all eligible entries
   * - Set-based computes fantasy_entry_match_points (with captain & vice-captain fallback)
   * - Atomically switches is_current to this run
   */
  async processClaimedRun(
    runId: string,
    workerId: string,
  ): Promise<"completed" | "superseded" | "failed" | "skipped"> {
    try {
      return await this.database.db.transaction(async (tx) => {
        const claimed = await tx.query.scoringRuns.findFirst({
          columns: { revisionId: true, status: true, leasedBy: true },
          where: eq(scoringRuns.id, runId),
        });
        if (claimed?.status !== "running" || claimed.leasedBy !== workerId) {
          return "skipped";
        }

        // Match publication takes the revision lock first, then updates queued runs.
        const [rev] = await tx
          .select({ status: matchStatRevisions.status })
          .from(matchStatRevisions)
          .where(eq(matchStatRevisions.id, claimed.revisionId))
          .for("share");
        const [run] = await tx
          .select()
          .from(scoringRuns)
          .where(eq(scoringRuns.id, runId))
          .for("update");
        if (run?.status !== "running" || run.leasedBy !== workerId) {
          return "skipped";
        }

        if (!rev || rev.status !== "published") {
          await tx
            .update(scoringRuns)
            .set({
              status: "superseded",
              leasedBy: null,
              leasedUntil: null,
            })
            .where(eq(scoringRuns.id, run.id));
          return "superseded";
        }

        const round = run.roundId
          ? await tx.query.tournamentRounds.findFirst({
              where: eq(tournamentRounds.id, run.roundId),
            })
          : undefined;
        const [ruleSet] = await tx
          .select()
          .from(fantasyRuleSets)
          .where(eq(fantasyRuleSets.id, run.ruleSetId));
        if (!ruleSet || (run.roundId && !round)) {
          throw new Error("Missing scoring scope or ruleset");
        }

        const resultRow = await tx
          .select({ outcome: matchResults.outcome })
          .from(matchResults)
          .where(eq(matchResults.revisionId, run.revisionId))
          .limit(1);
        const participants = await tx
          .select({ tournamentPlayerId: matchPlayers.tournamentPlayerId })
          .from(matchPlayers)
          .where(
            and(
              eq(matchPlayers.matchId, run.matchId),
              eq(matchPlayers.tournamentId, run.tournamentId),
            ),
          );
        const rules = await tx
          .select({
            statDefinitionId: fantasyScoringRules.statDefinitionId,
            statKey: statDefinitions.key,
            pointsPerUnit: fantasyScoringRules.pointsPerUnit,
            minimum: fantasyScoringRules.minimum,
            maximum: fantasyScoringRules.maximum,
          })
          .from(fantasyScoringRules)
          .innerJoin(
            statDefinitions,
            eq(statDefinitions.id, fantasyScoringRules.statDefinitionId),
          )
          .where(eq(fantasyScoringRules.ruleSetId, run.ruleSetId));
        const observations = await tx
          .select({
            tournamentPlayerId: playerMatchStats.tournamentPlayerId,
            statDefinitionId: playerMatchStats.statDefinitionId,
            value: playerMatchStats.value,
          })
          .from(playerMatchStats)
          .where(eq(playerMatchStats.revisionId, run.revisionId));

        const playerPoints = evaluatePlayerMatchPoints(
          participants.map((p) => p.tournamentPlayerId),
          resultRow[0]?.outcome ?? null,
          rules,
          observations,
        );

        // Idempotent clean-up in case a previous worker crashed mid-flight
        await tx
          .delete(fantasyEntryMatchPoints)
          .where(eq(fantasyEntryMatchPoints.runId, run.id));
        await tx
          .delete(playerMatchPoints)
          .where(eq(playerMatchPoints.runId, run.id));

        if (playerPoints.length > 0) {
          await tx.insert(playerMatchPoints).values(
            playerPoints.map((p) => ({
              runId: run.id,
              matchId: run.matchId,
              tournamentId: run.tournamentId,
              tournamentPlayerId: p.tournamentPlayerId,
              points: p.points,
              breakdown: p.breakdown,
            })),
          );
        }

        // Complete historical jobs and corrections using their original round snapshots.
        if (round) {
          await tx.execute(sql`
            update fantasy_squads
            set status = 'locked', locked_at = ${round.deadline}
            where tournament_id = ${run.tournamentId}
              and round_id = ${run.roundId}
              and status = 'draft'
          `);

          // Step B: Bulk-materialize carried-forward snapshots for all eligible entries in 1 pass
          await tx.execute(sql`
            with missing_carry as (
              select distinct on (fs.entry_id)
                fs.entry_id,
                fs.id as source_squad_id,
                fs.version
              from fantasy_squads fs
              join tournament_rounds tr on tr.id = fs.round_id
              where fs.tournament_id = ${run.tournamentId}
                and tr.number < ${round.number}
                and not exists (
                  select 1 from fantasy_squads cur
                  where cur.entry_id = fs.entry_id
                    and cur.round_id = ${run.roundId}
                )
              order by fs.entry_id, tr.number desc
            ),
            inserted_squads as (
              insert into fantasy_squads (
                entry_id, tournament_id, round_id, version, source_squad_id, status, locked_at
              )
              select
                mc.entry_id, ${run.tournamentId}, ${run.roundId}, mc.version, mc.source_squad_id, 'locked', ${round.deadline}
              from missing_carry mc
              returning id, source_squad_id
            )
            insert into fantasy_squad_picks (
              squad_id, tournament_id, tournament_player_id, slot,
              purchase_price, is_starting, is_captain, is_vice_captain
            )
            select
              ins.id, p.tournament_id, p.tournament_player_id, p.slot,
              p.purchase_price, p.is_starting, p.is_captain, p.is_vice_captain
            from inserted_squads ins
            join fantasy_squad_picks p on p.squad_id = ins.source_squad_id
          `);
        }

        // Resolve the last accepted save before the actual start using PostgreSQL timestamp precision.
        const eligibleSquads = round ? sql`
          select id, entry_id
          from fantasy_squads
          where tournament_id = ${run.tournamentId} and round_id = ${run.roundId} and status = 'locked'
        ` : sql`
          select distinct on (s.entry_id) s.id, s.entry_id
          from fantasy_squads s
          join matches m on m.id = ${run.matchId} and m.tournament_id = s.tournament_id
          where s.tournament_id = ${run.tournamentId} and s.accepted_at < m.started_at
          order by s.entry_id, s.version desc
        `;
        await tx.execute(sql`
          with eligible_squads as (${eligibleSquads}),
          squad_picks as (
            select
              s.id as squad_id,
              s.entry_id,
              p.tournament_player_id,
              p.is_captain,
              p.is_vice_captain,
              pmp.points as base_points,
              (pmp.tournament_player_id is not null) as participated
            from eligible_squads s
            join fantasy_squad_picks p on p.squad_id = s.id and p.is_starting = true
            left join player_match_points pmp
              on pmp.run_id = ${run.id}
              and pmp.tournament_player_id = p.tournament_player_id
          ),
          captain_status as (
            select
              squad_id,
              bool_or(is_captain and participated) as captain_played
            from squad_picks
            group by squad_id
          )
          insert into fantasy_entry_match_points (
            run_id, entry_id, squad_id, tournament_id, round_id, points
          )
          select
            ${run.id},
            sp.entry_id,
            sp.squad_id,
            ${run.tournamentId},
            ${run.roundId},
            coalesce(
              sum(
                coalesce(sp.base_points, 0::numeric(16,4)) *
                case
                  when sp.is_captain then ${ruleSet.captainMultiplier}::numeric(6,2)
                  when sp.is_vice_captain and not cs.captain_played then ${ruleSet.captainMultiplier}::numeric(6,2)
                  else 1::numeric(6,2)
                end
              ),
              0::numeric(16,4)
            )::numeric(16,4)
          from squad_picks sp
          join captain_status cs on cs.squad_id = sp.squad_id
          group by sp.entry_id, sp.squad_id
        `);

        // Step D: Atomically switch current run for (tournament_id, match_id)
        await tx
          .update(scoringRuns)
          .set({ isCurrent: false })
          .where(
            and(
              eq(scoringRuns.tournamentId, run.tournamentId),
              eq(scoringRuns.matchId, run.matchId),
              eq(scoringRuns.isCurrent, true),
            ),
          );

        await tx
          .update(scoringRuns)
          .set({
            status: "completed",
            isCurrent: true,
            completedAt: sql`now()`,
            leasedBy: null,
            leasedUntil: null,
            lastError: null,
          })
          .where(eq(scoringRuns.id, run.id));

        return "completed";
      });
    } catch (error) {
      const message =
        error instanceof Error ? error.message.slice(0, 950) : "Scoring failed";
      await this.database.db.execute(sql`
        update scoring_runs
        set
          status = case when attempts >= ${MAX_ATTEMPTS} then 'failed'::scoring_run_status else 'pending'::scoring_run_status end,
          leased_by = null,
          leased_until = null,
          last_error = ${message},
          next_attempt_at = now() + (least(attempts, 5) * interval '15 seconds')
        where id = ${runId} and leased_by = ${workerId}
      `);
      return "failed";
    }
  }

  async drainPendingRuns(
    workerId: string,
    tournamentId?: string,
    limit = 20,
  ) {
    let processed = 0;
    let completed = 0;
    let superseded = 0;
    let failed = 0;

    for (let i = 0; i < limit; i++) {
      const runId = await this.claimNextRun(workerId, tournamentId);
      if (!runId) break;
      processed++;
      const outcome = await this.processClaimedRun(runId, workerId);
      if (outcome === "completed") completed++;
      else if (outcome === "superseded") superseded++;
      else if (outcome === "failed") failed++;
    }

    return { processed, completed, superseded, failed };
  }

  // Organizer read: recent scoring runs for a tournament
  async listTournamentRuns(
    userId: string,
    leagueId: string,
    tournamentId: string,
  ) {
    await this.leagues.tournament(userId, leagueId, tournamentId);
    const data = await this.database.db
      .select({
        id: scoringRuns.id,
        matchId: scoringRuns.matchId,
        matchNumber: matches.matchNumber,
        roundId: scoringRuns.roundId,
        revisionId: scoringRuns.revisionId,
        ruleSetId: scoringRuns.ruleSetId,
        engineVersion: scoringRuns.engineVersion,
        status: scoringRuns.status,
        isCurrent: scoringRuns.isCurrent,
        attempts: scoringRuns.attempts,
        lastError: scoringRuns.lastError,
        completedAt: scoringRuns.completedAt,
        createdAt: scoringRuns.createdAt,
      })
      .from(scoringRuns)
      .innerJoin(matches, eq(matches.id, scoringRuns.matchId))
      .where(eq(scoringRuns.tournamentId, tournamentId))
      .orderBy(desc(scoringRuns.createdAt))
      .limit(50);
    return { data };
  }

  // Organizer action: manually drain pending scoring runs for a tournament
  async drainForOrganizer(
    userId: string,
    leagueId: string,
    tournamentId: string,
  ) {
    await this.leagues.access(userId, leagueId, true);
    await this.leagues.tournament(userId, leagueId, tournamentId);
    return this.drainPendingRuns(`organizer:${userId}`, tournamentId, 50);
  }

  // Participant read: entry total points, pending state, and per-match/pick breakdowns
  async getEntryPoints(userId: string, tournamentId: string) {
    const [entry] = await this.database.db
      .select({ id: fantasyEntries.id, name: fantasyEntries.name })
      .from(fantasyEntries)
      .where(
        and(
          eq(fantasyEntries.tournamentId, tournamentId),
          eq(fantasyEntries.userId, userId),
        ),
      );
    if (!entry) throw new NotFoundException("Fantasy entry not found");

    const [matchRows, pendingRuns] = await Promise.all([
      this.database.db
        .select({
          runId: fantasyEntryMatchPoints.runId,
          matchId: scoringRuns.matchId,
          matchNumber: matches.matchNumber,
          lockedAt: matches.startedAt,
          squadId: fantasyEntryMatchPoints.squadId,
          points: fantasyEntryMatchPoints.points,
          captainMultiplier: fantasyRuleSets.captainMultiplier,
          completedAt: scoringRuns.completedAt,
        })
        .from(fantasyEntryMatchPoints)
        .innerJoin(
          scoringRuns,
          and(
            eq(scoringRuns.id, fantasyEntryMatchPoints.runId),
            eq(scoringRuns.isCurrent, true),
          ),
        )
        .innerJoin(matches, eq(matches.id, scoringRuns.matchId))
        .innerJoin(
          fantasyRuleSets,
          eq(fantasyRuleSets.id, scoringRuns.ruleSetId),
        )
        .where(
          and(
            eq(fantasyEntryMatchPoints.tournamentId, tournamentId),
            eq(fantasyEntryMatchPoints.entryId, entry.id),
          ),
        )
        .orderBy(asc(matches.date), asc(matches.matchNumber)),
      this.database.db
        .select({ matchId: scoringRuns.matchId })
        .from(scoringRuns)
        .where(
          and(
            eq(scoringRuns.tournamentId, tournamentId),
            inArray(scoringRuns.status, ["pending", "running"]),
          ),
        ),
    ]);

    const pendingMatchIds = new Set(pendingRuns.map((r) => r.matchId));
    const runIds = matchRows.map((m) => m.runId);
    const squadIds = [...new Set(matchRows.map((m) => m.squadId))];

    const [picksRows, pmpRows] = runIds.length
      ? await Promise.all([
          this.database.db
            .select({
              squadId: fantasySquadPicks.squadId,
              tournamentPlayerId: fantasySquadPicks.tournamentPlayerId,
              playerName: players.name,
              slot: fantasySquadPicks.slot,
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
            .where(inArray(fantasySquadPicks.squadId, squadIds))
            .orderBy(asc(fantasySquadPicks.slot)),
          this.database.db
            .select({
              runId: playerMatchPoints.runId,
              tournamentPlayerId: playerMatchPoints.tournamentPlayerId,
              points: playerMatchPoints.points,
              breakdown: playerMatchPoints.breakdown,
            })
            .from(playerMatchPoints)
            .where(inArray(playerMatchPoints.runId, runIds)),
        ])
      : [[], []];

    const picksBySquad = new Map<string, typeof picksRows>();
    for (const p of picksRows) {
      const list = picksBySquad.get(p.squadId) ?? [];
      list.push(p);
      picksBySquad.set(p.squadId, list);
    }

    const pmpByRunPlayer = new Map<string, (typeof pmpRows)[number]>();
    for (const p of pmpRows) {
      pmpByRunPlayer.set(`${p.runId}:${p.tournamentPlayerId}`, p);
    }

    let totalScaled = 0n;
    const matchBreakdowns = matchRows.map((m) => {
      totalScaled += parseScaled4(m.points);
      const squadPicks = picksBySquad.get(m.squadId) ?? [];
      const capPlayed = squadPicks.some(
        (p) =>
          p.isStarting &&
          p.isCaptain &&
          pmpByRunPlayer.has(`${m.runId}:${p.tournamentPlayerId}`),
      );
      const multScaled = parseScaled4(m.captainMultiplier);

      const picks = squadPicks.map((p) => {
        const pmp = pmpByRunPlayer.get(`${m.runId}:${p.tournamentPlayerId}`);
        const participated = pmp !== undefined;
        const basePoints = pmp?.points ?? "0.0000";
        let appliedMult = "1.00";
        let effectiveScaled = 0n;

        if (p.isStarting && pmp) {
          const baseScaled = parseScaled4(pmp.points);
          if (p.isCaptain || (p.isViceCaptain && !capPlayed)) {
            appliedMult = m.captainMultiplier;
            const prod = baseScaled * multScaled;
            const half = prod >= 0n ? 5000n : -5000n;
            effectiveScaled = (prod + half) / 10000n;
          } else {
            effectiveScaled = baseScaled;
          }
        }

        return {
          tournamentPlayerId: p.tournamentPlayerId,
          playerName: p.playerName,
          slot: p.slot,
          isStarting: p.isStarting,
          isCaptain: p.isCaptain,
          isViceCaptain: p.isViceCaptain,
          participated,
          basePoints,
          appliedMultiplier: appliedMult,
          effectivePoints: formatScaled4(effectiveScaled),
          breakdown: pmp?.breakdown ?? {},
        };
      });

      return {
        runId: m.runId,
        matchId: m.matchId,
        matchNumber: m.matchNumber,
        lockedAt: m.lockedAt,
        points: m.points,
        recalculationPending: pendingMatchIds.has(m.matchId),
        completedAt: m.completedAt,
        picks,
      };
    });

    return {
      entryId: entry.id,
      entryName: entry.name,
      tournamentId,
      totalPoints: formatScaled4(totalScaled),
      pointsPending: pendingMatchIds.size > 0,
      matches: matchBreakdowns,
    };
  }
}
