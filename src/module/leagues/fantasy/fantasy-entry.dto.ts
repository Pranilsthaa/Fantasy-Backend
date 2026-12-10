import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Transform, Type } from "class-transformer";
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsString,
  IsUUID,
  Length,
  Max,
  Min,
  ValidateIf,
  ValidateNested,
} from "class-validator";
import { matchStatusEnum } from "../../../db/matches";
import { PageDto } from "../leagues.dto";
import { supportedCricketRoles } from "./fantasy-setup.dto";

const trim = ({ value }: { value: unknown }) =>
  typeof value === "string" ? value.trim() : value;

export class FantasyPoolQueryDto extends PageDto {
  @ApiPropertyOptional({ type: String, format: "uuid" })
  @ValidateIf((_o, value) => value !== undefined)
  @IsUUID()
  teamId?: string;

  @ApiPropertyOptional({ type: String, enum: supportedCricketRoles })
  @ValidateIf((_o, value) => value !== undefined)
  @IsIn(supportedCricketRoles)
  role?: string;

  @ApiPropertyOptional({ type: String, maxLength: 50 })
  @ValidateIf((_o, value) => value !== undefined)
  @Transform(trim)
  @IsString()
  @Length(0, 50)
  search?: string;
}

export class FantasyEntryQueryDto {
  @ApiPropertyOptional({ type: String, format: "uuid" })
  @ValidateIf((_o, value) => value !== undefined)
  @IsUUID()
  matchId?: string;
}

export class SquadPickInputDto {
  @ApiProperty({ type: String, format: "uuid" })
  @IsUUID()
  @Transform(({ value }) => typeof value === "string" ? value.toLowerCase() : value)
  tournamentPlayerId!: string;

  @ApiProperty({ type: "integer", minimum: 1, maximum: 50, example: 1 })
  @IsInt()
  @Min(1)
  @Max(50)
  slot!: number;

  @ApiProperty({ type: Boolean, example: true })
  @IsBoolean()
  isStarting!: boolean;

  @ApiPropertyOptional({ type: Boolean, default: false })
  @ValidateIf((_o, value) => value !== undefined)
  @IsBoolean()
  isCaptain?: boolean;

  @ApiPropertyOptional({ type: Boolean, default: false })
  @ValidateIf((_o, value) => value !== undefined)
  @IsBoolean()
  isViceCaptain?: boolean;
}

export class SaveSquadDto {
  @ApiPropertyOptional({
    type: String,
    minLength: 1,
    maxLength: 100,
    description: "Required when creating a new tournament entry; optional on edits.",
    example: "Kathmandu Kings",
  })
  @ValidateIf((_o, value) => value !== undefined)
  @Transform(trim)
  @IsString()
  @Length(1, 100)
  entryName?: string;

  @ApiProperty({
    type: String,
    format: "uuid",
    description: "Next upcoming fixture shown when opening the squad editor.",
  })
  @IsUUID()
  matchId!: string;

  @ApiPropertyOptional({
    type: "integer",
    minimum: 0,
    description: "Expected squad version for optimistic concurrency on edits.",
    example: 1,
  })
  @ValidateIf((_o, value) => value !== undefined)
  @IsInt()
  @Min(0)
  expectedVersion?: number;

  @ApiPropertyOptional({
    type: String,
    format: "uuid",
    description: "Client-generated idempotency key. Required when swapping players.",
  })
  @ValidateIf((_o, value) => value !== undefined)
  @IsUUID()
  requestId?: string;

  @ApiProperty({ type: () => [SquadPickInputDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => SquadPickInputDto)
  picks!: SquadPickInputDto[];
}

export class FantasyPoolPlayerDto {
  @ApiProperty({ type: String, format: "uuid" }) registrationId!: string;
  @ApiProperty({ type: String, format: "uuid" }) playerId!: string;
  @ApiProperty({ type: String }) name!: string;
  @ApiProperty({ type: String }) role!: string;
  @ApiProperty({ type: String, format: "uuid" }) teamId!: string;
  @ApiProperty({ type: String }) teamName!: string;
  @ApiProperty({ type: String }) teamCode!: string;
  @ApiProperty({ type: String, nullable: true }) price!: string | null;
}

export class FantasyPoolPageDto {
  @ApiProperty({ type: () => [FantasyPoolPlayerDto] })
  data!: FantasyPoolPlayerDto[];
  @ApiProperty({ type: "integer" }) page!: number;
  @ApiProperty({ type: "integer" }) pageSize!: number;
}

export class SquadPickResponseDto {
  @ApiProperty({ type: String, format: "uuid" }) tournamentPlayerId!: string;
  @ApiProperty({ type: String, format: "uuid" }) playerId!: string;
  @ApiProperty({ type: String }) playerName!: string;
  @ApiProperty({ type: String }) role!: string;
  @ApiProperty({ type: String, format: "uuid" }) teamId!: string;
  @ApiProperty({ type: String }) teamCode!: string;
  @ApiProperty({ type: "integer" }) slot!: number;
  @ApiProperty({ type: String, nullable: true }) purchasePrice!: string | null;
  @ApiProperty({ type: Boolean }) isStarting!: boolean;
  @ApiProperty({ type: Boolean }) isCaptain!: boolean;
  @ApiProperty({ type: Boolean }) isViceCaptain!: boolean;
}

export class FantasyEntrySquadResponseDto {
  @ApiProperty({ type: String, format: "uuid" }) entryId!: string;
  @ApiProperty({ type: String }) entryName!: string;
  @ApiProperty({ type: String, format: "uuid" }) tournamentId!: string;
  @ApiProperty({ type: String, format: "uuid", nullable: true }) matchId!: string | null;
  @ApiProperty({ type: "integer", nullable: true }) matchNumber!: number | null;
  @ApiProperty({ type: String, format: "date-time", nullable: true }) lockedAt!: Date | null;
  @ApiProperty({ type: Boolean }) isLocked!: boolean;
  @ApiProperty({ type: String, format: "uuid" }) squadId!: string;
  @ApiProperty({ type: "integer" }) version!: number;
  @ApiProperty({ type: "integer" }) transferLimit!: number;
  @ApiProperty({ type: "integer" }) transfersUsed!: number;
  @ApiProperty({ type: "integer" }) transfersRemaining!: number;
  @ApiProperty({ type: String, nullable: true }) budget!: string | null;
  @ApiProperty({ type: String, nullable: true }) budgetSpent!: string | null;
  @ApiProperty({ type: String, nullable: true }) budgetRemaining!: string | null;
  @ApiProperty({ type: () => [SquadPickResponseDto] })
  picks!: SquadPickResponseDto[];
}

export class FantasyOverviewFixtureDto {
  @ApiProperty({ type: String, format: "uuid" }) id!: string;
  @ApiProperty({ type: "integer" }) matchNumber!: number;
  @ApiProperty({ type: String, format: "date-time" }) date!: Date;
}

export class FantasyPoolTeamDto {
  @ApiProperty({ type: String, format: "uuid" }) id!: string;
  @ApiProperty({ type: String }) name!: string;
  @ApiProperty({ type: String }) code!: string;
}

export class FantasyNavigationFixtureDto extends FantasyOverviewFixtureDto {
  @ApiProperty({ enum: matchStatusEnum.enumValues })
  status!: (typeof matchStatusEnum.enumValues)[number];
  @ApiProperty({ type: () => FantasyPoolTeamDto }) team1!: FantasyPoolTeamDto;
  @ApiProperty({ type: () => FantasyPoolTeamDto }) team2!: FantasyPoolTeamDto;
}

export class FantasyMatchNavigationDto {
  @ApiProperty({ type: () => FantasyNavigationFixtureDto, nullable: true })
  current!: FantasyNavigationFixtureDto | null;
  @ApiProperty({ type: () => FantasyNavigationFixtureDto, nullable: true })
  previous!: FantasyNavigationFixtureDto | null;
  @ApiProperty({ type: () => FantasyNavigationFixtureDto, nullable: true })
  next!: FantasyNavigationFixtureDto | null;
}

export class FantasyTournamentOverviewDto {
  @ApiProperty({ type: String, format: "uuid" }) tournamentId!: string;
  @ApiProperty({ type: String }) tournamentName!: string;
  @ApiProperty({ type: String }) timezone!: string;
  @ApiProperty({ type: Boolean }) isOpen!: boolean;
  @ApiProperty({ type: String, format: "date-time", nullable: true })
  openedAt!: Date | null;
  @ApiProperty({ type: Boolean }) hasEntry!: boolean;
  @ApiProperty({ type: String, format: "uuid", nullable: true })
  entryId!: string | null;
  @ApiProperty({ type: String, nullable: true }) entryName!: string | null;
  @ApiProperty({ type: () => FantasyOverviewFixtureDto, nullable: true })
  editableFixture!: FantasyOverviewFixtureDto | null;
  @ApiProperty({ type: () => [FantasyPoolTeamDto] })
  poolTeams!: FantasyPoolTeamDto[];
  @ApiProperty({ type: "object", additionalProperties: true })
  ruleSet!: Record<string, unknown>;
}

export class FantasyTransferItemDto {
  @ApiProperty({ type: String, format: "uuid" }) id!: string;
  @ApiProperty({ type: String, format: "uuid", nullable: true }) matchId!: string | null;
  @ApiProperty({ type: "integer", nullable: true }) matchNumber!: number | null;
  @ApiProperty({ type: String, format: "uuid" }) outgoingPlayerId!: string;
  @ApiProperty({ type: String }) outgoingPlayerName!: string;
  @ApiProperty({ type: String, format: "uuid" }) incomingPlayerId!: string;
  @ApiProperty({ type: String }) incomingPlayerName!: string;
  @ApiProperty({ type: String, nullable: true }) salePrice!: string | null;
  @ApiProperty({ type: String, nullable: true }) purchasePrice!: string | null;
  @ApiProperty({ type: String, format: "uuid" }) requestId!: string;
  @ApiProperty({ type: String, format: "date-time" }) createdAt!: Date;
}

export class FantasyTransferPageDto {
  @ApiProperty({ type: () => [FantasyTransferItemDto] })
  data!: FantasyTransferItemDto[];
  @ApiProperty({ type: "integer" }) page!: number;
  @ApiProperty({ type: "integer" }) pageSize!: number;
}
