import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Transform, Type } from "class-transformer";
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsISO8601,
  IsObject,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  Min,
  ValidateIf,
  ValidateNested,
} from "class-validator";
import { player_role_enum } from "../../../db/players";
import { metricNames } from "../scoring/cricket";

const trim = ({ value }: { value: unknown }) =>
  typeof value === "string" ? value.trim() : value;

export const supportedMetricKeys = Object.keys(metricNames) as [
  string,
  ...string[],
];
export const supportedCricketRoles = [...player_role_enum.enumValues];

const decimalPattern = /^(?:0|[1-9]\d{0,9})(?:\.\d{1,2})?$/;
const signedDecimalPattern = /^-?(?:0|[1-9]\d{0,7})(?:\.\d{1,4})?$/;
const multiplierPattern = /^(?:[1-9]\d{0,3})(?:\.\d{1,2})?$/;
const isoWithTz = /T.*(?:Z|[+-]\d{2}:\d{2})$/;

export class ScoringRuleInputDto {
  @ApiProperty({ type: String, enum: supportedMetricKeys, example: "runs" })
  @IsIn(supportedMetricKeys)
  statKey!: string;

  @ApiProperty({ type: String, example: "1.0000" })
  @IsString()
  @Matches(signedDecimalPattern)
  pointsPerUnit!: string;

  @ApiPropertyOptional({ type: String, nullable: true, example: "0.0000" })
  @ValidateIf((_o, value) => value !== undefined && value !== null)
  @IsString()
  @Matches(signedDecimalPattern)
  minimum?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true, example: null })
  @ValidateIf((_o, value) => value !== undefined && value !== null)
  @IsString()
  @Matches(signedDecimalPattern)
  maximum?: string | null;
}

export class UpsertFantasyRulesDto {
  @ApiProperty({ type: String, minLength: 1, maxLength: 100, example: "Standard Cricket Rules" })
  @Transform(trim)
  @IsString()
  @Length(1, 100)
  name!: string;

  @ApiProperty({ type: "integer", minimum: 1, maximum: 50, example: 11 })
  @IsInt()
  @Min(1)
  @Max(50)
  squadSize!: number;

  @ApiProperty({ type: "integer", minimum: 1, maximum: 50, example: 11 })
  @IsInt()
  @Min(1)
  @Max(50)
  startingSize!: number;

  @ApiPropertyOptional({ type: String, nullable: true, example: "100.00" })
  @ValidateIf((_o, value) => value !== undefined && value !== null)
  @IsString()
  @Matches(decimalPattern)
  budget?: string | null;

  @ApiPropertyOptional({ type: "integer", nullable: true, minimum: 1, maximum: 50, example: 7 })
  @ValidateIf((_o, value) => value !== undefined && value !== null)
  @IsInt()
  @Min(1)
  @Max(50)
  maxPerTeam?: number | null;

  @ApiProperty({ type: "integer", minimum: 0, maximum: 500, example: 25 })
  @IsInt()
  @Min(0)
  @Max(500)
  transferLimit!: number;

  @ApiProperty({ type: String, example: "2.00" })
  @IsString()
  @Matches(multiplierPattern)
  captainMultiplier!: string;

  @ApiPropertyOptional({
    type: "object",
    additionalProperties: {
      type: "object",
      required: ["min", "max"],
      properties: {
        min: { type: "integer", minimum: 0 },
        max: { type: "integer", minimum: 0 },
      },
    },
    example: { BAT: { min: 1, max: 6 }, BWL: { min: 1, max: 6 } },
  })
  @ValidateIf((_o, value) => value !== undefined)
  @IsObject()
  roleLimits?: Record<string, { min: number; max: number }>;

  @ApiProperty({ type: () => [ScoringRuleInputDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => ScoringRuleInputDto)
  scoringRules!: ScoringRuleInputDto[];
}

export class CreateRoundDto {
  @ApiProperty({ type: "integer", minimum: 1, maximum: 500, example: 1 })
  @IsInt()
  @Min(1)
  @Max(500)
  number!: number;

  @ApiProperty({ type: String, minLength: 1, maxLength: 100, example: "Round 1" })
  @Transform(trim)
  @IsString()
  @Length(1, 100)
  name!: string;

  @ApiProperty({
    type: String,
    format: "date-time",
    description: "ISO timestamp with explicit timezone.",
  })
  @IsISO8601({ strict: true })
  @Matches(isoWithTz)
  deadline!: string;
}

export class EditRoundDto {
  @ApiPropertyOptional({ type: String, minLength: 1, maxLength: 100 })
  @ValidateIf((_o, value) => value !== undefined)
  @Transform(trim)
  @IsString()
  @Length(1, 100)
  name?: string;

  @ApiPropertyOptional({
    type: String,
    format: "date-time",
    description: "ISO timestamp with explicit timezone.",
  })
  @ValidateIf((_o, value) => value !== undefined)
  @IsISO8601({ strict: true })
  @Matches(isoWithTz)
  deadline?: string;
}

export class AssignFixtureRoundDto {
  @ApiProperty({ type: String, format: "uuid", nullable: true })
  @ValidateIf((_o, value) => value !== null)
  @IsUUID()
  roundId!: string | null;
}

export class FantasyPlayerPricingItemDto {
  @ApiProperty({ type: String, format: "uuid" })
  @IsUUID()
  registrationId!: string;

  @ApiPropertyOptional({ type: String, nullable: true, example: "9.50" })
  @ValidateIf((_o, value) => value !== undefined && value !== null)
  @IsString()
  @Matches(decimalPattern)
  price?: string | null;

  @ApiPropertyOptional({ type: Boolean })
  @ValidateIf((_o, value) => value !== undefined)
  @IsBoolean()
  isActive?: boolean;
}

export class UpdateFantasyPlayersDto {
  @ApiProperty({ type: () => [FantasyPlayerPricingItemDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => FantasyPlayerPricingItemDto)
  players!: FantasyPlayerPricingItemDto[];
}

export class FantasyScoringRuleResponseDto {
  @ApiProperty({ type: String }) statKey!: string;
  @ApiProperty({ type: String }) statName!: string;
  @ApiProperty({ type: String }) pointsPerUnit!: string;
  @ApiProperty({ type: String, nullable: true }) minimum!: string | null;
  @ApiProperty({ type: String, nullable: true }) maximum!: string | null;
}

export class FantasyRuleSetResponseDto {
  @ApiProperty({ type: String, format: "uuid" }) id!: string;
  @ApiProperty({ type: String }) name!: string;
  @ApiProperty({ type: "integer" }) version!: number;
  @ApiProperty({ type: "integer" }) squadSize!: number;
  @ApiProperty({ type: "integer" }) startingSize!: number;
  @ApiProperty({ type: String, nullable: true }) budget!: string | null;
  @ApiProperty({ type: "integer", nullable: true }) maxPerTeam!: number | null;
  @ApiProperty({ type: "integer" }) transferLimit!: number;
  @ApiProperty({ type: String }) captainMultiplier!: string;
  @ApiProperty({ type: "object", additionalProperties: true })
  roleLimits!: Record<string, { min: number; max: number }>;
  @ApiProperty({ type: String, format: "date-time", nullable: true })
  publishedAt!: Date | null;
  @ApiProperty({ type: () => [FantasyScoringRuleResponseDto] })
  scoringRules!: FantasyScoringRuleResponseDto[];
}

export class FantasyRoundResponseDto {
  @ApiProperty({ type: String, format: "uuid" }) id!: string;
  @ApiProperty({ type: "integer" }) number!: number;
  @ApiProperty({ type: String }) name!: string;
  @ApiProperty({ type: String, format: "date-time" }) deadline!: Date;
  @ApiProperty({ type: Boolean }) isLocked!: boolean;
  @ApiProperty({ type: "integer" }) fixtureCount!: number;
}

export class FantasyMetricDto {
  @ApiProperty({ type: String }) key!: string;
  @ApiProperty({ type: String }) name!: string;
}

export class FantasyPoolSummaryDto {
  @ApiProperty({ type: "integer" }) totalRegistrations!: number;
  @ApiProperty({ type: "integer" }) activeRegistrations!: number;
  @ApiProperty({ type: "integer" }) pricedActiveRegistrations!: number;
}

export class FantasySetupResponseDto {
  @ApiProperty({ type: String, format: "uuid" }) tournamentId!: string;
  @ApiProperty({ type: Boolean }) isOpen!: boolean;
  @ApiProperty({ type: String, format: "date-time", nullable: true })
  openedAt!: Date | null;
  @ApiProperty({ type: String, format: "uuid", nullable: true })
  publishedRuleSetId!: string | null;
  @ApiProperty({ type: Boolean }) isFrozen!: boolean;
  @ApiProperty({ type: () => FantasyRuleSetResponseDto, nullable: true })
  ruleSet!: FantasyRuleSetResponseDto | null;
  @ApiProperty({ type: () => [FantasyMetricDto] })
  supportedMetrics!: FantasyMetricDto[];
  @ApiProperty({ type: [String] }) supportedRoles!: string[];
  @ApiProperty({ type: () => [FantasyRoundResponseDto] })
  rounds!: FantasyRoundResponseDto[];
  @ApiProperty({ type: () => FantasyPoolSummaryDto })
  poolSummary!: FantasyPoolSummaryDto;
}

export class PublishFantasyResponseDto {
  @ApiProperty({ type: String, format: "uuid" }) tournamentId!: string;
  @ApiProperty({ type: String, format: "uuid" }) publishedRuleSetId!: string;
  @ApiProperty({ type: Boolean }) isOpen!: boolean;
  @ApiProperty({ type: String, format: "date-time" }) openedAt!: Date;
}
