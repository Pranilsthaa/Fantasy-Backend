import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { createHash, randomBytes } from "node:crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { DatabaseService } from "../../../database/database.service";
import {
  fantasyEntries,
  fantasyGroupMemberships,
  fantasyInvitations,
  fantasyLeagues,
  scoringRuns,
  tournamentFantasyConfigs,
} from "../../../db/fantasy";
import { users } from "../../../db/users";
import { PAGE_SIZE } from "../pagination";
import type {
  CreateFantasyGroupDto,
  CreateFantasyInvitationDto,
  FantasyStandingRowDto,
} from "./fantasy-group.dto";

type Db = DatabaseService["db"];
type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Queryable = Db | Transaction;

function hashToken(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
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
        createdAt: group!.createdAt,
      };
    });
  }

  async listMyGroups(userId: string, tournamentId: string, page: number) {
    await this.ensureFantasyOpen(this.database.db, tournamentId);
    const offset = (page - 1) * PAGE_SIZE;

    const rows = await this.database.db.execute(sql`
      select
        fl.id,
        fl.tournament_id as "tournamentId",
        fl.name,
        (fl.owner_id = ${userId}) as "isOwner",
        (coalesce(my_mem.is_active, false) or (fl.owner_id = ${userId} and coalesce(fe.is_active, false))) as "isMember",
        (coalesce(counts.member_count, 0) + case
          when owner_entry.id is not null and owner_membership.id is null then 1 else 0
        end)::int as "memberCount",
        fl.created_at as "createdAt"
      from fantasy_leagues fl
      left join fantasy_entries fe
        on fe.tournament_id = fl.tournament_id and fe.user_id = ${userId}
      left join fantasy_group_memberships my_mem
        on my_mem.fantasy_league_id = fl.id and my_mem.entry_id = fe.id and my_mem.is_active = true
      left join fantasy_entries owner_entry
        on owner_entry.tournament_id = fl.tournament_id and owner_entry.user_id = fl.owner_id and owner_entry.is_active
      left join fantasy_group_memberships owner_membership
        on owner_membership.fantasy_league_id = fl.id and owner_membership.entry_id = owner_entry.id and owner_membership.is_active
      left join (
        select fantasy_league_id, count(*)::int as member_count
        from fantasy_group_memberships
        where is_active = true
        group by fantasy_league_id
      ) counts on counts.fantasy_league_id = fl.id
      where fl.tournament_id = ${tournamentId}
        and (fl.owner_id = ${userId} or my_mem.id is not null)
      order by fl.created_at desc, fl.id asc
      limit ${PAGE_SIZE} offset ${offset}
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
        throw new BadRequestException("Invitation expiry must be in the future");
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

  async listInvitations(
    userId: string,
    tournamentId: string,
    groupId: string,
  ) {
    await this.ensureFantasyOpen(this.database.db, tournamentId);
    await this.requireGroupOwner(this.database.db, userId, tournamentId, groupId);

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
        .select({ id: fantasyInvitations.id, revokedAt: fantasyInvitations.revokedAt })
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
        if (!user || user.email.trim().toLowerCase() !== inv.email.toLowerCase()) {
          throw new ForbiddenException(
            "This invitation is restricted to a different email address",
          );
        }
      }

      const [entry] = await tx
        .select({ id: fantasyEntries.id })
        .from(fantasyEntries)
        .where(
          and(
            eq(fantasyEntries.tournamentId, group.tournamentId),
            eq(fantasyEntries.userId, userId),
          ),
        );
      if (!entry) {
        if (inv.usesCount >= inv.maxUses) {
          throw new ConflictException("Invitation has reached its maximum uses");
        }
        throw new ConflictException({
          statusCode: 409,
          code: "FANTASY_SQUAD_REQUIRED",
          message: "Create your tournament fantasy squad before joining a private group",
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
          select 1 from fantasy_group_memberships fgm
          where fgm.entry_id = fe.id and fgm.fantasy_league_id = ${group.id} and fgm.is_active = true
        ))`
      : sql``;

    const [pageRes, myRes, pendingRuns] = await Promise.all([
      this.database.db.execute(sql`
        with cur_pts as (
          select
            femp.entry_id,
            sum(femp.points)::numeric(16,4) as pts
          from fantasy_entry_match_points femp
          join scoring_runs sr
            on sr.id = femp.run_id
            and sr.is_current = true
            and sr.status = 'completed'
          where femp.tournament_id = ${tournamentId}
          group by femp.entry_id
        ),
        entry_totals as (
          select
            fe.id as entry_id,
            fe.name as entry_name,
            fe.user_id,
            u.username,
            coalesce(cur_pts.pts, 0::numeric(16,4))::numeric(16,4) as total_points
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
            total_points
          from entry_totals
        )
        select rank, "entryId", "entryName", "userId", username, "totalPoints"
        from ranked
        order by total_points desc, "entryId" asc
        limit ${PAGE_SIZE} offset ${offset}
      `),
      this.database.db.execute(sql`
        with cur_pts as (
          select
            femp.entry_id,
            sum(femp.points)::numeric(16,4) as pts
          from fantasy_entry_match_points femp
          join scoring_runs sr
            on sr.id = femp.run_id
            and sr.is_current = true
            and sr.status = 'completed'
          where femp.tournament_id = ${tournamentId}
          group by femp.entry_id
        ),
        entry_totals as (
          select
            fe.id as entry_id,
            fe.name as entry_name,
            fe.user_id,
            u.username,
            coalesce(cur_pts.pts, 0::numeric(16,4))::numeric(16,4) as total_points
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
            total_points::text as "totalPoints"
          from entry_totals
        )
        select rank, "entryId", "entryName", "userId", username, "totalPoints"
        from ranked
        where "userId" = ${userId}
        limit 1
      `),
      this.database.db
        .select({ id: scoringRuns.id })
        .from(scoringRuns)
        .where(
          and(
            eq(scoringRuns.tournamentId, tournamentId),
            inArray(scoringRuns.status, ["pending", "running"]),
          ),
        )
        .limit(1),
    ]);

    return {
      tournamentId,
      groupId: group?.id ?? null,
      groupName: group?.name ?? null,
      isOwner: group?.ownerId === userId,
      pointsPending: pendingRuns.length > 0,
      myStanding: (myRes.rows[0] as unknown as FantasyStandingRowDto | undefined) ?? null,
      data: pageRes.rows as unknown as FantasyStandingRowDto[],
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
