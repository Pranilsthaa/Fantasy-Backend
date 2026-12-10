import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { and, desc, eq, sql } from "drizzle-orm";
import { createHash, randomBytes } from "node:crypto";
import { DatabaseService } from "../../../database/database.service";
import {
  fantasyEntries,
  fantasyGroupMemberships,
  fantasyInvitations,
  fantasyLeagues,
  tournamentFantasyConfigs,
} from "../../../db/fantasy";
import { users } from "../../../db/users";
import { PAGE_SIZE } from "../pagination";
import type {
  CreateFantasyGroupDto,
  CreateFantasyInvitationDto,
  FantasyGroupSummaryDto,
  FantasyStandingRowDto,
} from "./fantasy-group.dto";

type Db = DatabaseService["db"];
type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Queryable = Db | Transaction;

function hashToken(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

function currentScoringRuns(tournamentId: string) {
  return sql`
    select id, match_id, completed_at
    from scoring_runs
    where tournament_id = ${tournamentId} and is_current = true and status = 'completed'
  `;
}

@Injectable()
export class FantasyGroupService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
  ) {}

  private async dbNow(q: Queryable): Promise<Date> {
    const res = await q.execute(sql`select now() as now`);
    const raw = (res.rows[0] as { now: Date | string }).now;
    return raw instanceof Date ? raw : new Date(raw);
  }

  private async ensureFantasyOpen(q: Queryable, tournamentId: string) {
    const [config] = await q
      .select({ isOpen: tournamentFantasyConfigs.isOpen })
      .from(tournamentFantasyConfigs)
      .where(eq(tournamentFantasyConfigs.tournamentId, tournamentId));
    if (!config?.isOpen) {
      throw new NotFoundException("Fantasy is not open for this tournament");
    }
  }

  private async requireGroupOwner(
    q: Queryable,
    userId: string,
    tournamentId: string,
    groupId: string,
  ) {
    const [group] = await q
      .select()
      .from(fantasyLeagues)
      .where(
        and(
          eq(fantasyLeagues.id, groupId),
          eq(fantasyLeagues.tournamentId, tournamentId),
        ),
      );
    if (!group) throw new NotFoundException("Fantasy group not found");
    if (group.ownerId !== userId) {
      throw new ForbiddenException(
        "Only the group creator can manage invitations",
      );
    }
    return group;
  }

  async createGroup(
    userId: string,
    tournamentId: string,
    input: CreateFantasyGroupDto,
  ) {
    return this.database.db.transaction(async (tx) => {
      await this.ensureFantasyOpen(tx, tournamentId);

      const [group] = await tx
        .insert(fantasyLeagues)
        .values({
          tournamentId,
          ownerId: userId,
          name: input.name,
        })
        .returning();

      const [entry] = await tx
        .select({ id: fantasyEntries.id })
        .from(fantasyEntries)
        .where(
          and(
            eq(fantasyEntries.tournamentId, tournamentId),
            eq(fantasyEntries.userId, userId),
            eq(fantasyEntries.isActive, true),
          ),
        );

      let joined = false;
      if (entry) {
        await tx.insert(fantasyGroupMemberships).values({
          fantasyLeagueId: group!.id,
          entryId: entry.id,
          tournamentId,
          isActive: true,
        });
        joined = true;
      }

      return {
        id: group!.id,
        tournamentId: group!.tournamentId,
        name: group!.name,
        isOwner: true,
        isMember: joined,
        memberCount: joined ? 1 : 0,
        myRank: joined ? 1 : null,
        createdAt: group!.createdAt,
      };
    });
  }

  async listMyGroups(userId: string, tournamentId: string, page: number) {
    await this.ensureFantasyOpen(this.database.db, tournamentId);
    const offset = (page - 1) * PAGE_SIZE;

    const rows = await this.database.db.execute<Pick<FantasyGroupSummaryDto, keyof FantasyGroupSummaryDto>>(sql`
      with my_groups as (
        select fl.id, fl.tournament_id, fl.name, fl.owner_id, fl.created_at, fe.id as my_entry_id
        from fantasy_leagues fl
        left join fantasy_entries fe
          on fe.tournament_id = fl.tournament_id and fe.user_id = ${userId} and fe.is_active
        where fl.tournament_id = ${tournamentId}
          and (fl.owner_id = ${userId} or exists (
            select 1 from fantasy_group_memberships gm
            where gm.fantasy_league_id = fl.id and gm.entry_id = fe.id and gm.is_active
          ))
        order by fl.created_at desc, fl.id
        limit ${PAGE_SIZE} offset ${offset}
      ),
      group_entries as (
        select g.id as group_id, fe.id as entry_id
        from my_groups g
        join fantasy_group_memberships gm on gm.fantasy_league_id = g.id and gm.is_active
        join fantasy_entries fe on fe.id = gm.entry_id and fe.is_active
        union
        select g.id, fe.id
        from my_groups g
        join fantasy_entries fe on fe.tournament_id = g.tournament_id and fe.user_id = g.owner_id and fe.is_active
      ),
      current_runs as (${currentScoringRuns(tournamentId)}),
      entry_totals as (
        select femp.entry_id, sum(femp.points) as points
        from fantasy_entry_match_points femp
        join current_runs cr on cr.id = femp.run_id
        where femp.tournament_id = ${tournamentId}
          and femp.entry_id in (select entry_id from group_entries)
        group by femp.entry_id
      ),
      ranked as (
        select ge.group_id, ge.entry_id,
          rank() over (partition by ge.group_id order by coalesce(et.points, 0) desc)::int as rank
        from group_entries ge
        left join entry_totals et on et.entry_id = ge.entry_id
      ),
      summaries as (
        select r.group_id, count(*)::int as member_count,
          max(r.rank) filter (where r.entry_id = g.my_entry_id) as my_rank
        from ranked r
        join my_groups g on g.id = r.group_id
        group by r.group_id
      )
      select g.id, g.tournament_id as "tournamentId", g.name,
        (g.owner_id = ${userId}) as "isOwner",
        (s.my_rank is not null) as "isMember",
        coalesce(s.member_count, 0) as "memberCount",
        s.my_rank as "myRank",
        g.created_at as "createdAt"
      from my_groups g
      left join summaries s on s.group_id = g.id
      order by g.created_at desc, g.id
    `);

    return { data: rows.rows, page, pageSize: PAGE_SIZE };
  }

  async createInvitation(
    userId: string,
    tournamentId: string,
    groupId: string,
    input: CreateFantasyInvitationDto,
  ) {
    const expiresAt = new Date(input.expiresAt);
    return this.database.db.transaction(async (tx) => {
      await this.ensureFantasyOpen(tx, tournamentId);
      await this.requireGroupOwner(tx, userId, tournamentId, groupId);
      const now = await this.dbNow(tx);
      if (expiresAt.getTime() <= now.getTime()) {
        throw new BadRequestException(
          "Invitation expiry must be in the future",
        );
      }

      const rawToken = randomBytes(32).toString("base64url");
      const tokenHash = hashToken(rawToken);
      const maxUses = input.maxUses ?? 1;

      const [created] = await tx
        .insert(fantasyInvitations)
        .values({
          fantasyLeagueId: groupId,
          tokenHash,
          email: input.email ?? null,
          createdBy: userId,
          maxUses,
          usesCount: 0,
          expiresAt,
        })
        .returning({
          id: fantasyInvitations.id,
          email: fantasyInvitations.email,
          maxUses: fantasyInvitations.maxUses,
          usesCount: fantasyInvitations.usesCount,
          expiresAt: fantasyInvitations.expiresAt,
          revokedAt: fantasyInvitations.revokedAt,
          createdAt: fantasyInvitations.createdAt,
        });

      return { ...created!, token: rawToken };
    });
  }

  async listInvitations(userId: string, tournamentId: string, groupId: string) {
    await this.ensureFantasyOpen(this.database.db, tournamentId);
    await this.requireGroupOwner(
      this.database.db,
      userId,
      tournamentId,
      groupId,
    );

    const data = await this.database.db
      .select({
        id: fantasyInvitations.id,
        email: fantasyInvitations.email,
        maxUses: fantasyInvitations.maxUses,
        usesCount: fantasyInvitations.usesCount,
        expiresAt: fantasyInvitations.expiresAt,
        revokedAt: fantasyInvitations.revokedAt,
        createdAt: fantasyInvitations.createdAt,
      })
      .from(fantasyInvitations)
      .where(eq(fantasyInvitations.fantasyLeagueId, groupId))
      .orderBy(desc(fantasyInvitations.createdAt));

    return { data };
  }

  async revokeInvitation(
    userId: string,
    tournamentId: string,
    groupId: string,
    invitationId: string,
  ) {
    return this.database.db.transaction(async (tx) => {
      await this.ensureFantasyOpen(tx, tournamentId);
      await this.requireGroupOwner(tx, userId, tournamentId, groupId);
      const [inv] = await tx
        .select({
          id: fantasyInvitations.id,
          revokedAt: fantasyInvitations.revokedAt,
        })
        .from(fantasyInvitations)
        .where(
          and(
            eq(fantasyInvitations.id, invitationId),
            eq(fantasyInvitations.fantasyLeagueId, groupId),
          ),
        )
        .for("update");
      if (!inv) throw new NotFoundException("Invitation not found");
      if (!inv.revokedAt) {
        await tx
          .update(fantasyInvitations)
          .set({ revokedAt: sql`now()` })
          .where(eq(fantasyInvitations.id, inv.id));
      }
    });
  }

  async redeemInvitation(userId: string, rawToken: string) {
    const tokenHash = hashToken(rawToken);
    return this.database.db.transaction(async (tx) => {
      // Lock the invitation row to serialize concurrent redemptions cleanly
      const [inv] = await tx
        .select()
        .from(fantasyInvitations)
        .where(eq(fantasyInvitations.tokenHash, tokenHash))
        .for("update");
      if (!inv) {
        throw new NotFoundException("Invitation is invalid or unavailable");
      }

      const now = await this.dbNow(tx);
      if (inv.revokedAt) {
        throw new ConflictException("Invitation has been revoked");
      }
      if (inv.expiresAt.getTime() <= now.getTime()) {
        throw new ConflictException("Invitation has expired");
      }

      const [group] = await tx
        .select()
        .from(fantasyLeagues)
        .where(eq(fantasyLeagues.id, inv.fantasyLeagueId));
      if (!group) {
        throw new NotFoundException("Fantasy group not found");
      }

      await this.ensureFantasyOpen(tx, group.tournamentId);

      if (inv.email) {
        const [user] = await tx
          .select({ email: users.email })
          .from(users)
          .where(eq(users.id, userId));
        if (
          !user ||
          user.email.trim().toLowerCase() !== inv.email.toLowerCase()
        ) {
          throw new ForbiddenException(
            "This invitation is restricted to a different email address",
          );
        }
      }

      // Serialize membership checks for the same entry across different invitations.
      const [entry] = await tx
        .select({ id: fantasyEntries.id })
        .from(fantasyEntries)
        .where(
          and(
            eq(fantasyEntries.tournamentId, group.tournamentId),
            eq(fantasyEntries.userId, userId),
          ),
        )
        .for("no key update");
      if (!entry) {
        if (inv.usesCount >= inv.maxUses) {
          throw new ConflictException(
            "Invitation has reached its maximum uses",
          );
        }
        throw new ConflictException({
          statusCode: 409,
          code: "FANTASY_SQUAD_REQUIRED",
          message:
            "Create your tournament fantasy squad before joining a private group",
          tournamentId: group.tournamentId,
        });
      }

      const [existingMembership] = await tx
        .select()
        .from(fantasyGroupMemberships)
        .where(
          and(
            eq(fantasyGroupMemberships.fantasyLeagueId, group.id),
            eq(fantasyGroupMemberships.entryId, entry.id),
          ),
        )
        .for("update");

      if (existingMembership?.isActive || group.ownerId === userId) {
        return {
          groupId: group.id,
          groupName: group.name,
          tournamentId: group.tournamentId,
          entryId: entry.id,
          alreadyMember: true,
        };
      }

      if (inv.usesCount >= inv.maxUses) {
        throw new ConflictException("Invitation has reached its maximum uses");
      }

      await tx
        .update(fantasyInvitations)
        .set({ usesCount: inv.usesCount + 1 })
        .where(eq(fantasyInvitations.id, inv.id));

      if (existingMembership) {
        await tx
          .update(fantasyGroupMemberships)
          .set({ isActive: true, invitationId: inv.id, joinedAt: now })
          .where(eq(fantasyGroupMemberships.id, existingMembership.id));
      } else {
        await tx.insert(fantasyGroupMemberships).values({
          fantasyLeagueId: group.id,
          entryId: entry.id,
          tournamentId: group.tournamentId,
          invitationId: inv.id,
          isActive: true,
        });
      }

      return {
        groupId: group.id,
        groupName: group.name,
        tournamentId: group.tournamentId,
        entryId: entry.id,
        alreadyMember: false,
      };
    });
  }

  private async queryStandings(
    userId: string,
    tournamentId: string,
    page: number,
    group: { id: string; name: string; ownerId: string } | null,
  ) {
    const offset = (page - 1) * PAGE_SIZE;
    const groupFilter = group
      ? sql`and (fe.user_id = ${group.ownerId} or exists (
          select 1 from fantasy_group_memberships gm
          where gm.entry_id = fe.id and gm.fantasy_league_id = ${group.id} and gm.is_active
        ))`
      : sql``;

    // One statement keeps the rankings and pending status on the same snapshot.
    const {
      rows: [standings],
    } = await this.database.db.execute<{
      data: FantasyStandingRowDto[];
      myStanding: FantasyStandingRowDto | null;
      latestMatchNumber: number | null;
      scoredAt: Date | null;
      pointsPending: boolean;
    }>(sql`
      with current_runs as (${currentScoringRuns(tournamentId)}),
      latest_match as (
        select cr.id as run_id, m.match_number
        from current_runs cr
        join matches m on m.id = cr.match_id
        order by m.date desc, m.match_number desc
        limit 1
      ),
      cur_pts as (
        select femp.entry_id,
          sum(femp.points) as pts,
          max(femp.points) filter (where femp.run_id = (select run_id from latest_match)) as latest_points
        from fantasy_entry_match_points femp
        join current_runs cr on cr.id = femp.run_id
        where femp.tournament_id = ${tournamentId}
        group by femp.entry_id
      ),
      entry_totals as (
        select
          fe.id as entry_id,
          fe.name as entry_name,
          fe.user_id,
          u.username,
          coalesce(cur_pts.pts, 0::numeric(16,4)) as total_points,
          cur_pts.latest_points
        from fantasy_entries fe
        join users u on u.id = fe.user_id
        left join cur_pts on cur_pts.entry_id = fe.id
        where fe.tournament_id = ${tournamentId}
          and fe.is_active = true
          ${groupFilter}
      ),
      ranked as (
        select
          rank() over (order by total_points desc)::int as rank,
          entry_id as "entryId",
          entry_name as "entryName",
          user_id as "userId",
          username,
          total_points::text as "totalPoints",
          latest_points::text as "latestMatchPoints",
          case when (select count(*) from current_runs) > 1
            then rank() over (order by total_points - coalesce(latest_points, 0) desc)::int
          end as "previousRank"
        from entry_totals
      ),
      page_rows as (
        select *
        from ranked
        order by rank, "entryId"
        limit ${PAGE_SIZE} offset ${offset}
      )
      select
        coalesce((
          select jsonb_agg(to_jsonb(p) order by p.rank, p."entryId")
          from page_rows p
        ), '[]'::jsonb) as data,
        (
          select to_jsonb(r)
          from ranked r
          where r."userId" = ${userId}
        ) as "myStanding",
        (select match_number from latest_match) as "latestMatchNumber",
        (select max(completed_at) from current_runs) as "scoredAt",
        exists (
          select 1
          from scoring_runs
          where tournament_id = ${tournamentId}
            and status in ('pending', 'running')
        ) as "pointsPending"
    `);

    return {
      tournamentId,
      groupId: group?.id ?? null,
      groupName: group?.name ?? null,
      isOwner: group?.ownerId === userId,
      ...standings!,
      page,
      pageSize: PAGE_SIZE,
    };
  }

  async getTournamentStandings(
    userId: string,
    tournamentId: string,
    page: number,
  ) {
    await this.ensureFantasyOpen(this.database.db, tournamentId);
    return this.queryStandings(userId, tournamentId, page, null);
  }

  async getGroupStandings(
    userId: string,
    tournamentId: string,
    groupId: string,
    page: number,
  ) {
    await this.ensureFantasyOpen(this.database.db, tournamentId);

    const [group] = await this.database.db
      .select({
        id: fantasyLeagues.id,
        name: fantasyLeagues.name,
        ownerId: fantasyLeagues.ownerId,
      })
      .from(fantasyLeagues)
      .where(
        and(
          eq(fantasyLeagues.id, groupId),
          eq(fantasyLeagues.tournamentId, tournamentId),
        ),
      );
    if (!group) throw new NotFoundException("Fantasy group not found");

    if (group.ownerId !== userId) {
      const [member] = await this.database.db
        .select({ id: fantasyGroupMemberships.id })
        .from(fantasyGroupMemberships)
        .innerJoin(
          fantasyEntries,
          eq(fantasyEntries.id, fantasyGroupMemberships.entryId),
        )
        .where(
          and(
            eq(fantasyGroupMemberships.fantasyLeagueId, groupId),
            eq(fantasyGroupMemberships.isActive, true),
            eq(fantasyEntries.userId, userId),
          ),
        )
        .limit(1);
      if (!member) {
        throw new ForbiddenException(
          "Private group standings are visible to group members only",
        );
      }
    }

    return this.queryStandings(userId, tournamentId, page, {
      id: group.id,
      name: group.name,
      ownerId: group.ownerId,
    });
  }
}
