import {
  Body,
  Controller,
  Get,
  Inject,
  Param,
  ParseUUIDPipe,
  Put,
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
  FantasyEntryQueryDto,
  FantasyEntrySquadResponseDto,
  FantasyMatchNavigationDto,
  FantasyPoolPageDto,
  FantasyPoolQueryDto,
  FantasyTournamentOverviewDto,
  FantasyTransferPageDto,
  SaveSquadDto,
} from "./fantasy-entry.dto";
import { FantasyEntryService } from "./fantasy-entry.service";
import { FantasyScoringService } from "./fantasy-scoring.service";

const uuid = { type: "string", format: "uuid" } as const;

@ApiTags("Fantasy")
@ApiBearerAuth("access-token")
@ApiParam({ name: "tournamentId", schema: uuid })
@ApiResponse({ status: 400, type: ApiErrorDto })
@ApiResponse({ status: 401, type: ApiErrorDto })
@ApiResponse({ status: 404, type: ApiErrorDto })
@ApiResponse({ status: 409, type: ApiErrorDto })
@Controller("api/tournaments/:tournamentId/fantasy")
export class FantasyEntryController {
  constructor(
    @Inject(FantasyEntryService) private readonly entries: FantasyEntryService,
    @Inject(FantasyScoringService) private readonly scoring: FantasyScoringService,
  ) {}

  @Get()
  @ApiOperation({
    summary: "Read tournament fantasy availability, rules, next editable fixture, and entry status",
  })
  @ApiResponse({ status: 200, type: FantasyTournamentOverviewDto })
  getOverview(
    @CurrentUser() user: AuthenticatedUser,
    @Param("tournamentId", ParseUUIDPipe) tournamentId: string,
  ) {
    return this.entries.getOverview(user.id, tournamentId);
  }

  @Get("matches/navigation")
  @ApiOperation({
    summary: "Read the selected fantasy match and its schedule neighbors",
  })
  @ApiQuery({
    name: "matchId",
    required: false,
    schema: uuid,
    description: "Defaults to the latest fixture with points for the user's entry when available.",
  })
  @ApiResponse({ status: 200, type: FantasyMatchNavigationDto })
  getMatchNavigation(
    @CurrentUser() user: AuthenticatedUser,
    @Param("tournamentId", ParseUUIDPipe) tournamentId: string,
    @Query(leagueInput(FantasyEntryQueryDto)) query: FantasyEntryQueryDto,
  ) {
    return this.entries.getMatchNavigation(user.id, tournamentId, query.matchId);
  }

  @Get("players")
  @ApiOperation({
    summary: "List paginated active fantasy player pool with optional filters",
  })
  @ApiQuery({ name: "page", required: false, type: String })
  @ApiQuery({ name: "teamId", required: false, type: String })
  @ApiQuery({ name: "role", required: false, type: String })
  @ApiQuery({ name: "search", required: false, type: String })
  @ApiResponse({ status: 200, type: FantasyPoolPageDto })
  listPool(
    @Param("tournamentId", ParseUUIDPipe) tournamentId: string,
    @Query(leagueInput(FantasyPoolQueryDto)) query: FantasyPoolQueryDto,
  ) {
    return this.entries.listPool(tournamentId, query);
  }

  @Get("entry")
  @ApiOperation({
    summary: "Read the signed-in user's tournament entry and squad as of fixture start",
  })
  @ApiQuery({ name: "matchId", required: false, type: String })
  @ApiResponse({ status: 200, type: FantasyEntrySquadResponseDto })
  getEntry(
    @CurrentUser() user: AuthenticatedUser,
    @Param("tournamentId", ParseUUIDPipe) tournamentId: string,
    @Query(leagueInput(FantasyEntryQueryDto)) query: FantasyEntryQueryDto,
  ) {
    return this.entries.getEntry(user.id, tournamentId, query.matchId);
  }

  @Put("entry/squad")
  @ApiOperation({
    summary: "Create initial entry/squad or save versioned edits and transfers",
  })
  @ApiBody({ type: SaveSquadDto })
  @ApiResponse({ status: 200, type: FantasyEntrySquadResponseDto })
  saveSquad(
    @CurrentUser() user: AuthenticatedUser,
    @Param("tournamentId", ParseUUIDPipe) tournamentId: string,
    @Body(leagueInput(SaveSquadDto)) body: SaveSquadDto,
  ) {
    return this.entries.saveSquad(user.id, tournamentId, body);
  }

  @Get("entry/transfers")
  @ApiOperation({
    summary: "List paginated tournament-wide transfer history for the user's entry",
  })
  @ApiQuery({ name: "page", required: false, type: String })
  @ApiResponse({ status: 200, type: FantasyTransferPageDto })
  listTransfers(
    @CurrentUser() user: AuthenticatedUser,
    @Param("tournamentId", ParseUUIDPipe) tournamentId: string,
    @Query(leagueInput(PageDto)) query: PageDto,
  ) {
    return this.entries.listTransfers(
      user.id,
      tournamentId,
      Number(query.page ?? 1),
    );
  }

  @Get("entry/points")
  @ApiOperation({
    summary: "Read tournament fantasy points, pending status, and per-match breakdowns",
  })
  @ApiResponse({
    status: 200,
    schema: {
      type: "object",
      required: ["entryId", "entryName", "tournamentId", "totalPoints", "pointsPending", "matches"],
      properties: {
        entryId: uuid,
        entryName: { type: "string" },
        tournamentId: uuid,
        totalPoints: { type: "string" },
        pointsPending: { type: "boolean" },
        matches: { type: "array", items: { type: "object" } },
      },
    },
  })
  getPoints(
    @CurrentUser() user: AuthenticatedUser,
    @Param("tournamentId", ParseUUIDPipe) tournamentId: string,
  ) {
    return this.scoring.getEntryPoints(user.id, tournamentId);
  }
}
