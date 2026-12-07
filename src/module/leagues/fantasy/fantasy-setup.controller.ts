import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
} from "@nestjs/common";
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from "@nestjs/swagger";
import { CurrentUser } from "../../../auth/auth.decorators";
import type { AuthenticatedUser } from "../../../auth/auth.types";
import { ApiErrorDto } from "../../../documentation/response.dto";
import { leagueInput } from "../leagues.dto";
import {
  AssignFixtureRoundDto,
  CreateRoundDto,
  EditRoundDto,
  FantasySetupResponseDto,
  PublishFantasyResponseDto,
  UpdateFantasyPlayersDto,
  UpsertFantasyRulesDto,
} from "./fantasy-setup.dto";
import { FantasySetupService } from "./fantasy-setup.service";
import { FantasyScoringService } from "./fantasy-scoring.service";

const uuid = { type: "string", format: "uuid" } as const;

@ApiTags("Fantasy setup")
@ApiBearerAuth("access-token")
@ApiParam({ name: "leagueId", schema: uuid })
@ApiParam({ name: "tournamentId", schema: uuid })
@ApiResponse({ status: 400, type: ApiErrorDto })
@ApiResponse({ status: 401, type: ApiErrorDto })
@ApiResponse({ status: 403, type: ApiErrorDto })
@ApiResponse({ status: 404, type: ApiErrorDto })
@ApiResponse({ status: 409, type: ApiErrorDto })
@Controller("api/leagues/:leagueId/tournaments/:tournamentId/fantasy")
export class FantasySetupController {
  constructor(
    @Inject(FantasySetupService) private readonly setup: FantasySetupService,
    @Inject(FantasyScoringService) private readonly scoring: FantasyScoringService,
  ) {}

  @Get()
  @ApiOperation({
    summary: "Read tournament fantasy rules, rounds, and player pool summary",
  })
  @ApiResponse({ status: 200, type: FantasySetupResponseDto })
  getSetup(
    @CurrentUser() user: AuthenticatedUser,
    @Param("leagueId", ParseUUIDPipe) leagueId: string,
    @Param("tournamentId", ParseUUIDPipe) tournamentId: string,
  ) {
    return this.setup.getSetup(user.id, leagueId, tournamentId);
  }

  @Put("rules")
  @ApiOperation({
    summary: "Create or update draft fantasy rules and scoring weights",
  })
  @ApiBody({ type: UpsertFantasyRulesDto })
  @ApiResponse({
    status: 200,
    schema: {
      type: "object",
      required: ["id", "version"],
      properties: { id: uuid, version: { type: "integer" } },
    },
  })
  upsertRules(
    @CurrentUser() user: AuthenticatedUser,
    @Param("leagueId", ParseUUIDPipe) leagueId: string,
    @Param("tournamentId", ParseUUIDPipe) tournamentId: string,
    @Body(leagueInput(UpsertFantasyRulesDto)) body: UpsertFantasyRulesDto,
  ) {
    return this.setup.upsertRules(user.id, leagueId, tournamentId, body);
  }

  @Post("rounds")
  @ApiOperation({ summary: "Create a fantasy round with a lock deadline" })
  @ApiBody({ type: CreateRoundDto })
  @ApiResponse({
    status: 201,
    schema: { type: "object", required: ["id"], properties: { id: uuid } },
  })
  createRound(
    @CurrentUser() user: AuthenticatedUser,
    @Param("leagueId", ParseUUIDPipe) leagueId: string,
    @Param("tournamentId", ParseUUIDPipe) tournamentId: string,
    @Body(leagueInput(CreateRoundDto)) body: CreateRoundDto,
  ) {
    return this.setup.createRound(user.id, leagueId, tournamentId, body);
  }

  @Patch("rounds/:roundId")
  @HttpCode(204)
  @ApiOperation({ summary: "Edit an unlocked fantasy round name or deadline" })
  @ApiParam({ name: "roundId", schema: uuid })
  @ApiBody({ type: EditRoundDto })
  @ApiResponse({ status: 204 })
  editRound(
    @CurrentUser() user: AuthenticatedUser,
    @Param("leagueId", ParseUUIDPipe) leagueId: string,
    @Param("tournamentId", ParseUUIDPipe) tournamentId: string,
    @Param("roundId", ParseUUIDPipe) roundId: string,
    @Body(leagueInput(EditRoundDto)) body: EditRoundDto,
  ) {
    return this.setup.editRound(user.id, leagueId, tournamentId, roundId, body);
  }

  @Delete("rounds/:roundId")
  @HttpCode(204)
  @ApiOperation({
    summary: "Delete an unlocked fantasy round with no assigned fixtures",
  })
  @ApiParam({ name: "roundId", schema: uuid })
  @ApiResponse({ status: 204 })
  deleteRound(
    @CurrentUser() user: AuthenticatedUser,
    @Param("leagueId", ParseUUIDPipe) leagueId: string,
    @Param("tournamentId", ParseUUIDPipe) tournamentId: string,
    @Param("roundId", ParseUUIDPipe) roundId: string,
  ) {
    return this.setup.deleteRound(user.id, leagueId, tournamentId, roundId);
  }

  @Patch("fixtures/:fixtureId/round")
  @HttpCode(204)
  @ApiOperation({
    summary: "Assign or unassign an upcoming fixture to a fantasy round",
  })
  @ApiParam({ name: "fixtureId", schema: uuid })
  @ApiBody({ type: AssignFixtureRoundDto })
  @ApiResponse({ status: 204 })
  assignFixtureRound(
    @CurrentUser() user: AuthenticatedUser,
    @Param("leagueId", ParseUUIDPipe) leagueId: string,
    @Param("tournamentId", ParseUUIDPipe) tournamentId: string,
    @Param("fixtureId", ParseUUIDPipe) fixtureId: string,
    @Body(leagueInput(AssignFixtureRoundDto)) body: AssignFixtureRoundDto,
  ) {
    return this.setup.assignFixtureRound(
      user.id,
      leagueId,
      tournamentId,
      fixtureId,
      body.roundId,
    );
  }

  @Patch("players")
  @HttpCode(204)
  @ApiOperation({
    summary: "Update fantasy eligibility and prices for registered players",
  })
  @ApiBody({ type: UpdateFantasyPlayersDto })
  @ApiResponse({ status: 204 })
  updatePlayers(
    @CurrentUser() user: AuthenticatedUser,
    @Param("leagueId", ParseUUIDPipe) leagueId: string,
    @Param("tournamentId", ParseUUIDPipe) tournamentId: string,
    @Body(leagueInput(UpdateFantasyPlayersDto)) body: UpdateFantasyPlayersDto,
  ) {
    return this.setup.updatePlayers(user.id, leagueId, tournamentId, body);
  }

  @Post("publish")
  @ApiOperation({
    summary: "Validate and publish fantasy rules, opening tournament entries",
  })
  @ApiResponse({ status: 201, type: PublishFantasyResponseDto })
  publish(
    @CurrentUser() user: AuthenticatedUser,
    @Param("leagueId", ParseUUIDPipe) leagueId: string,
    @Param("tournamentId", ParseUUIDPipe) tournamentId: string,
  ) {
    return this.setup.publish(user.id, leagueId, tournamentId);
  }

  @Get("scoring-runs")
  @ApiOperation({
    summary: "List recent fantasy scoring runs and queue status for a tournament",
  })
  @ApiResponse({ status: 200, schema: { type: "object", properties: { data: { type: "array", items: { type: "object" } } } } })
  listScoringRuns(
    @CurrentUser() user: AuthenticatedUser,
    @Param("leagueId", ParseUUIDPipe) leagueId: string,
    @Param("tournamentId", ParseUUIDPipe) tournamentId: string,
  ) {
    return this.scoring.listTournamentRuns(user.id, leagueId, tournamentId);
  }

  @Post("scoring-runs/drain")
  @ApiOperation({
    summary: "Process pending fantasy scoring runs for this tournament",
  })
  @ApiResponse({
    status: 201,
    schema: {
      type: "object",
      required: ["processed", "completed", "superseded", "failed"],
      properties: {
        processed: { type: "integer" },
        completed: { type: "integer" },
        superseded: { type: "integer" },
        failed: { type: "integer" },
      },
    },
  })
  drainScoringRuns(
    @CurrentUser() user: AuthenticatedUser,
    @Param("leagueId", ParseUUIDPipe) leagueId: string,
    @Param("tournamentId", ParseUUIDPipe) tournamentId: string,
  ) {
    return this.scoring.drainForOrganizer(user.id, leagueId, tournamentId);
  }
}
