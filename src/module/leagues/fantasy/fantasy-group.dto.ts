import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { ApiErrorDto } from "../../../documentation/response.dto";
import { Transform } from "class-transformer";
import {
  IsEmail,
  IsInt,
  IsISO8601,
  IsString,
  Length,
  Matches,
  Max,
  Min,
  ValidateIf,
} from "class-validator";

const trim = ({ value }: { value: unknown }) =>
  typeof value === "string" ? value.trim() : value;

const isoWithTz = /T.*(?:Z|[+-]\d{2}:\d{2})$/;

export class CreateFantasyGroupDto {
  @ApiProperty({ type: String, minLength: 1, maxLength: 150, example: "Office League" })
  @Transform(trim)
  @IsString()
  @Length(1, 150)
  name!: string;
}

export class CreateFantasyInvitationDto {
  @ApiPropertyOptional({ type: "integer", minimum: 1, maximum: 1000, default: 1 })
  @ValidateIf((_o, value) => value !== undefined)
  @IsInt()
  @Min(1)
  @Max(1000)
  maxUses?: number;

  @ApiProperty({
    type: String,
    format: "date-time",
    description: "ISO timestamp with explicit timezone.",
  })
  @IsISO8601({ strict: true })
  @Matches(isoWithTz)
  expiresAt!: string;

  @ApiPropertyOptional({
    type: String,
    format: "email",
    nullable: true,
    description: "Optional email restriction for this invitation.",
  })
  @ValidateIf((_o, value) => value !== undefined && value !== null)
  @Transform(({ value }) =>
    typeof value === "string" ? value.trim().toLowerCase() : value,
  )
  @IsEmail()
  @Length(3, 255)
  email?: string | null;
}

export class RedeemFantasyInvitationDto {
  @ApiProperty({
    type: String,
    minLength: 16,
    maxLength: 200,
    writeOnly: true,
    description: "Raw invite token issued when the invitation was created.",
  })
  @Transform(trim)
  @IsString()
  @Length(16, 200)
  token!: string;
}

export class FantasyInviteConflictDto extends ApiErrorDto {
  @ApiPropertyOptional({ type: String, enum: ["FANTASY_SQUAD_REQUIRED"] })
  code?: "FANTASY_SQUAD_REQUIRED";

  @ApiPropertyOptional({ type: String, format: "uuid" })
  tournamentId?: string;
}

export class FantasyGroupSummaryDto {
  @ApiProperty({ type: String, format: "uuid" }) id!: string;
  @ApiProperty({ type: String, format: "uuid" }) tournamentId!: string;
  @ApiProperty({ type: String }) name!: string;
  @ApiProperty({ type: Boolean }) isOwner!: boolean;
  @ApiProperty({ type: Boolean }) isMember!: boolean;
  @ApiProperty({ type: "integer" }) memberCount!: number;
  @ApiProperty({ type: "integer", nullable: true }) myRank!: number | null;
  @ApiProperty({ type: String, format: "date-time" }) createdAt!: Date;
}

export class FantasyGroupPageDto {
  @ApiProperty({ type: () => [FantasyGroupSummaryDto] })
  data!: FantasyGroupSummaryDto[];
  @ApiProperty({ type: "integer" }) page!: number;
  @ApiProperty({ type: "integer" }) pageSize!: number;
}

export class FantasyInvitationSummaryDto {
  @ApiProperty({ type: String, format: "uuid" }) id!: string;
  @ApiProperty({ type: String, nullable: true }) email!: string | null;
  @ApiProperty({ type: "integer" }) maxUses!: number;
  @ApiProperty({ type: "integer" }) usesCount!: number;
  @ApiProperty({ type: String, format: "date-time" }) expiresAt!: Date;
  @ApiProperty({ type: String, format: "date-time", nullable: true })
  revokedAt!: Date | null;
  @ApiProperty({ type: String, format: "date-time" }) createdAt!: Date;
}

export class CreatedFantasyInvitationDto extends FantasyInvitationSummaryDto {
  @ApiProperty({
    type: String,
    description: "Raw token returned once at creation time; not stored in plaintext.",
  })
  token!: string;
}

export class FantasyStandingRowDto {
  @ApiProperty({ type: "integer" }) rank!: number;
  @ApiProperty({ type: String, format: "uuid" }) entryId!: string;
  @ApiProperty({ type: String }) entryName!: string;
  @ApiProperty({ type: String, format: "uuid" }) userId!: string;
  @ApiProperty({ type: String }) username!: string;
  @ApiProperty({ type: String }) totalPoints!: string;
  @ApiProperty({ type: String, nullable: true }) latestMatchPoints!: string | null;
  @ApiProperty({
    type: "integer",
    nullable: true,
    description: "Rank in the current league with the latest match's points excluded. Null before a second match is scored.",
  })
  previousRank!: number | null;
}

export class FantasyStandingsPageDto {
  @ApiProperty({ type: String, format: "uuid" }) tournamentId!: string;
  @ApiProperty({ type: String, format: "uuid", nullable: true })
  groupId!: string | null;
  @ApiProperty({ type: String, nullable: true }) groupName!: string | null;
  @ApiProperty({ type: Boolean }) isOwner!: boolean;
  @ApiProperty({ type: Boolean }) pointsPending!: boolean;
  @ApiProperty({ type: "integer", nullable: true }) latestMatchNumber!: number | null;
  @ApiProperty({ type: String, format: "date-time", nullable: true }) scoredAt!: Date | null;
  @ApiProperty({ type: () => FantasyStandingRowDto, nullable: true })
  myStanding!: FantasyStandingRowDto | null;
  @ApiProperty({ type: () => [FantasyStandingRowDto] })
  data!: FantasyStandingRowDto[];
  @ApiProperty({ type: "integer" }) page!: number;
  @ApiProperty({ type: "integer" }) pageSize!: number;
}
