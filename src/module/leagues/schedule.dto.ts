import { PageDto } from "./leagues.dto";
import { PAGE_SIZE } from "./pagination";
import { ApiProperty, PartialType } from "@nestjs/swagger";
import { Transform } from "class-transformer";
import {
  IsIn,
  IsInt,
  IsISO8601,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  Min,
  ValidateIf,
} from "class-validator";

export class CreateFixtureDto {
  @ApiProperty({ type: "integer", minimum: 1 })
  @IsInt()
  @Min(1)
  @Max(2147483647)
  matchNumber!: number;

  @ApiProperty({ type: String, format: "uuid" })
  @IsUUID()
  team1Id!: string;

  @ApiProperty({ type: String, format: "uuid" })
  @IsUUID()
  team2Id!: string;

  @ApiProperty({ type: String, maxLength: 50 })
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  @IsString()
  @Length(1, 50)
  venue!: string;

  @ApiProperty({
    type: String,
    format: "date-time",
    description: "Timestamp with explicit timezone.",
  })
  @IsISO8601({ strict: true })
  @Matches(/T.*(?:Z|[+-]\d{2}:\d{2})$/)
  date!: string;
}

export class EditFixtureDto extends PartialType(CreateFixtureDto, {
  skipNullProperties: false,
}) {}

export class FixtureStatusDto {
  @ApiProperty({ type: String, enum: ["live", "cancelled"] })
  @IsIn(["live", "cancelled"])
  status!: "live" | "cancelled";
}

export const scheduleFilters = ["all", "upcoming", "live", "completed"] as const;
export type ScheduleFilter = (typeof scheduleFilters)[number];
export const scheduleOrders = ["asc", "desc"] as const;
export type ScheduleOrder = (typeof scheduleOrders)[number];

export class PublicScheduleQueryDto extends PageDto {
  @ValidateIf((_object, value) => value !== undefined)
  @IsIn(scheduleFilters)
  status?: ScheduleFilter;

  @ValidateIf((_object, value) => value !== undefined)
  @IsIn(scheduleOrders)
  order?: ScheduleOrder;
}

class PublicTournamentDto {
  @ApiProperty({ type: String, format: "uuid" }) id!: string;
  @ApiProperty({ type: String }) name!: string;
  @ApiProperty({ type: String }) leagueName!: string;
  @ApiProperty({ type: String }) season!: string;
  @ApiProperty({ type: String }) timezone!: string;
}

export class PublicTournamentPageDto {
  @ApiProperty({ type: Number }) page!: number;
  @ApiProperty({ type: Number, example: PAGE_SIZE }) pageSize!: number;
  @ApiProperty({ type: () => PublicTournamentDto, isArray: true }) data!: PublicTournamentDto[];
}

export class FixtureTeamDto {
  @ApiProperty({ type: String, format: "uuid" }) id!: string;
  @ApiProperty({ type: String }) name!: string;
  @ApiProperty({ type: String }) code!: string;
  @ApiProperty({ type: String, nullable: true }) logo!: string | null;
}

export class FixtureResultDto {
  @ApiProperty({ type: String, enum: ["team_win", "tie", "no_result", "draw"] })
  outcome!: string;
  @ApiProperty({ type: String, format: "uuid", nullable: true }) winnerTeamId!: string | null;
  @ApiProperty({ type: "integer", nullable: true }) marginRuns!: number | null;
  @ApiProperty({ type: "integer", nullable: true }) marginWickets!: number | null;
}

class FixtureInningsDto {
  @ApiProperty({ type: "integer" }) number!: number;
  @ApiProperty({ type: String, format: "uuid" }) battingTeamId!: string;
  @ApiProperty({ type: "integer" }) runs!: number;
  @ApiProperty({ type: "integer" }) wickets!: number;
  @ApiProperty({ type: "integer" }) legalBalls!: number;
}

export class OfficialFixtureResultDto extends FixtureResultDto {
  @ApiProperty({ type: () => FixtureInningsDto, isArray: true }) innings!: FixtureInningsDto[];
}

export class FixtureDto {
  @ApiProperty({ type: String, format: "uuid", nullable: true }) roundId!: string | null;
  @ApiProperty({ type: String, format: "uuid" }) id!: string;
  @ApiProperty({ type: Number }) matchNumber!: number;
  @ApiProperty({ type: String }) venue!: string;
  @ApiProperty({ type: String, format: "date-time" }) date!: string;
  @ApiProperty({
    type: String,
    enum: ["upcoming", "locked", "live", "completed", "cancelled"],
  })
  status!: string;
  @ApiProperty({ type: String, format: "date-time", nullable: true })
  startedAt!: Date | null;
  @ApiProperty({ type: Boolean }) hasScorecard!: boolean;
  @ApiProperty({ type: () => OfficialFixtureResultDto, nullable: true })
  officialResult!: OfficialFixtureResultDto | null;
  @ApiProperty({ type: () => FixtureTeamDto }) team1!: FixtureTeamDto;
  @ApiProperty({ type: () => FixtureTeamDto }) team2!: FixtureTeamDto;
}

export class ScheduleDto {
  @ApiProperty({ type: String, format: "uuid" }) tournamentId!: string;
  @ApiProperty({ type: String }) name!: string;
  @ApiProperty({ type: String }) timezone!: string;
  @ApiProperty({ type: String, format: "date-time", nullable: true })
  publishedAt!: string | null;
  @ApiProperty({ type: Number }) page!: number;
  @ApiProperty({ type: Number, example: PAGE_SIZE }) pageSize!: number;
  @ApiProperty({ type: () => FixtureDto, isArray: true }) data!: FixtureDto[];
}

export class StaffFixtureDto extends FixtureDto {}

export class StaffScheduleDto extends ScheduleDto {
  @ApiProperty({ type: () => StaffFixtureDto, isArray: true }) declare data: StaffFixtureDto[];
}

export class PublishedScheduleDto {
  @ApiProperty({ type: String, format: "date-time" }) publishedAt!: string;
}
