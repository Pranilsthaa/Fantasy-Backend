import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from "@nestjs/common";
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from "@nestjs/swagger";
import { CurrentUser } from "../../../auth/auth.decorators";
import type { AuthenticatedUser } from "../../../auth/auth.types";
import { ApiErrorDto } from "../../../documentation/response.dto";
import { leagueInput, PageDto } from "../leagues.dto";
import {
  CreatedFantasyInvitationDto,
  CreateFantasyGroupDto,
  CreateFantasyInvitationDto,
  FantasyGroupPageDto,
  FantasyGroupSummaryDto,
  FantasyInvitationSummaryDto,
  FantasyInviteConflictDto,
  FantasyStandingsPageDto,
  RedeemFantasyInvitationDto,
} from "./fantasy-group.dto";
import { FantasyGroupService } from "./fantasy-group.service";

const uuid = { type: "string", format: "uuid" } as const;

@ApiTags("Fantasy groups & leaderboards")
@ApiBearerAuth("access-token")
@ApiParam({ name: "tournamentId", schema: uuid })
@ApiResponse({ status: 400, type: ApiErrorDto })
@ApiResponse({ status: 401, type: ApiErrorDto })
@ApiResponse({ status: 403, type: ApiErrorDto })
@ApiResponse({ status: 404, type: ApiErrorDto })
@ApiResponse({ status: 409, type: ApiErrorDto })
@Controller("api/tournaments/:tournamentId/fantasy")
export class FantasyGroupController {
  constructor(
    @Inject(FantasyGroupService) private readonly groups: FantasyGroupService,
  ) {}

  @Get("standings")
  @ApiOperation({
    summary: "Read paginated tournament-wide fantasy leaderboard with shared tie ranks",
  })
  @ApiQuery({ name: "page", required: false, type: String })
  @ApiResponse({ status: 200, type: FantasyStandingsPageDto })
  tournamentStandings(
    @CurrentUser() user: AuthenticatedUser,
    @Param("tournamentId", ParseUUIDPipe) tournamentId: string,
    @Query(leagueInput(PageDto)) query: PageDto,
  ) {
    return this.groups.getTournamentStandings(
      user.id,
      tournamentId,
      Number(query.page ?? 1),
    );
  }

  @Post("groups")
  @ApiOperation({
    summary: "Create a private fantasy group (auto-links creator's entry if present)",
  })
  @ApiBody({ type: CreateFantasyGroupDto })
  @ApiResponse({ status: 201, type: FantasyGroupSummaryDto })
  createGroup(
    @CurrentUser() user: AuthenticatedUser,
    @Param("tournamentId", ParseUUIDPipe) tournamentId: string,
    @Body(leagueInput(CreateFantasyGroupDto)) body: CreateFantasyGroupDto,
  ) {
    return this.groups.createGroup(user.id, tournamentId, body);
  }

  @Get("groups")
  @ApiOperation({
    summary: "List the signed-in user's owned and joined private fantasy groups",
  })
  @ApiQuery({ name: "page", required: false, type: String })
  @ApiResponse({ status: 200, type: FantasyGroupPageDto })
  listGroups(
    @CurrentUser() user: AuthenticatedUser,
    @Param("tournamentId", ParseUUIDPipe) tournamentId: string,
    @Query(leagueInput(PageDto)) query: PageDto,
  ) {
    return this.groups.listMyGroups(
      user.id,
      tournamentId,
      Number(query.page ?? 1),
    );
  }

  @Get("groups/:groupId/standings")
  @ApiOperation({
    summary: "Read paginated private group standings (members and creator only)",
  })
  @ApiParam({ name: "groupId", schema: uuid })
  @ApiQuery({ name: "page", required: false, type: String })
  @ApiResponse({ status: 200, type: FantasyStandingsPageDto })
  groupStandings(
    @CurrentUser() user: AuthenticatedUser,
    @Param("tournamentId", ParseUUIDPipe) tournamentId: string,
    @Param("groupId", ParseUUIDPipe) groupId: string,
    @Query(leagueInput(PageDto)) query: PageDto,
  ) {
    return this.groups.getGroupStandings(
      user.id,
      tournamentId,
      groupId,
      Number(query.page ?? 1),
    );
  }

  @Post("groups/:groupId/invitations")
  @ApiOperation({
    summary: "Create a shareable invite token for a private fantasy group",
  })
  @ApiParam({ name: "groupId", schema: uuid })
  @ApiBody({ type: CreateFantasyInvitationDto })
  @ApiResponse({ status: 201, type: CreatedFantasyInvitationDto })
  createInvitation(
    @CurrentUser() user: AuthenticatedUser,
    @Param("tournamentId", ParseUUIDPipe) tournamentId: string,
    @Param("groupId", ParseUUIDPipe) groupId: string,
    @Body(leagueInput(CreateFantasyInvitationDto))
    body: CreateFantasyInvitationDto,
  ) {
    return this.groups.createInvitation(user.id, tournamentId, groupId, body);
  }

  @Get("groups/:groupId/invitations")
  @ApiOperation({
    summary: "List invitations created for a private fantasy group (creator only)",
  })
  @ApiParam({ name: "groupId", schema: uuid })
  @ApiResponse({
    status: 200,
    schema: {
      type: "object",
      properties: {
        data: {
          type: "array",
          items: { $ref: "#/components/schemas/FantasyInvitationSummaryDto" },
        },
      },
    },
  })
  listInvitations(
    @CurrentUser() user: AuthenticatedUser,
    @Param("tournamentId", ParseUUIDPipe) tournamentId: string,
    @Param("groupId", ParseUUIDPipe) groupId: string,
  ) {
    return this.groups.listInvitations(user.id, tournamentId, groupId);
  }

  @Delete("groups/:groupId/invitations/:invitationId")
  @HttpCode(204)
  @ApiOperation({ summary: "Revoke a private fantasy group invitation" })
  @ApiParam({ name: "groupId", schema: uuid })
  @ApiParam({ name: "invitationId", schema: uuid })
  @ApiResponse({ status: 204 })
  revokeInvitation(
    @CurrentUser() user: AuthenticatedUser,
    @Param("tournamentId", ParseUUIDPipe) tournamentId: string,
    @Param("groupId", ParseUUIDPipe) groupId: string,
    @Param("invitationId", ParseUUIDPipe) invitationId: string,
  ) {
    return this.groups.revokeInvitation(
      user.id,
      tournamentId,
      groupId,
      invitationId,
    );
  }
}

@ApiTags("Fantasy groups & leaderboards")
@ApiBearerAuth("access-token")
@ApiResponse({ status: 400, type: ApiErrorDto })
@ApiResponse({ status: 401, type: ApiErrorDto })
@ApiResponse({ status: 403, type: ApiErrorDto })
@ApiResponse({ status: 404, type: ApiErrorDto })
@ApiResponse({ status: 409, type: ApiErrorDto })
@Controller("api/fantasy/invitations")
export class FantasyInvitationController {
  constructor(
    @Inject(FantasyGroupService) private readonly groups: FantasyGroupService,
  ) {}

  @Post("redeem")
  @HttpCode(200)
  @ApiOperation({
    summary: "Redeem a private fantasy group invite token using the user's tournament entry",
  })
  @ApiBody({ type: RedeemFantasyInvitationDto })
  @ApiResponse({ status: 409, type: FantasyInviteConflictDto })
  @ApiResponse({
    status: 200,
    schema: {
      type: "object",
      required: ["groupId", "groupName", "tournamentId", "entryId", "alreadyMember"],
      properties: {
        groupId: uuid,
        groupName: { type: "string" },
        tournamentId: uuid,
        entryId: uuid,
        alreadyMember: { type: "boolean" },
      },
    },
  })
  redeem(
    @CurrentUser() user: AuthenticatedUser,
    @Body(leagueInput(RedeemFantasyInvitationDto))
    body: RedeemFantasyInvitationDto,
  ) {
    return this.groups.redeemInvitation(user.id, body.token);
  }
}
