import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { users } from './users';
import { tournaments, tournamentPlayers, tournamentRounds } from './tournaments';
import { matches } from './matches';
import { matchPlayers, matchStatRevisions, statDefinitions } from './statistics';

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
export const squadStatus = pgEnum('squad_status', ['draft', 'locked']);
export const scoringRunStatus = pgEnum('scoring_run_status', ['pending', 'running', 'completed', 'failed', 'superseded']);
export type RoleLimits = Record<string, { min: number; max: number }>;

export const fantasyRuleSets = pgTable('fantasy_rule_sets', {
  id: uuid('id').primaryKey().defaultRandom(),
  tournamentId: uuid('tournament_id').notNull().references(() => tournaments.id),
  name: varchar('name', { length: 100 }).notNull(),
  version: integer('version').notNull(),
  squadSize: integer('squad_size').notNull(),
  startingSize: integer('starting_size').notNull(),
  budget: numeric('budget', { precision: 12, scale: 2 }),
  maxPerTeam: integer('max_per_team'),
  transferLimit: integer('transfer_limit').notNull(),
  captainMultiplier: numeric('captain_multiplier', { precision: 6, scale: 2 }).notNull(),
  roleLimits: jsonb('role_limits').$type<RoleLimits>().notNull(),
  publishedAt: timestamp('published_at', { withTimezone: true }),
  createdAt: createdAt(),
}, (t) => [
  unique('fantasy_rule_sets_version_unique').on(t.tournamentId, t.name, t.version),
  unique('fantasy_rule_sets_scope_unique').on(t.id, t.tournamentId),
  check(
    'fantasy_rule_sets_bounds',
    sql`${t.version} > 0 AND ${t.squadSize} > 0 AND ${t.startingSize} > 0 AND ${t.startingSize} <= ${t.squadSize} AND (${t.budget} IS NULL OR ${t.budget} >= 0) AND (${t.maxPerTeam} IS NULL OR (${t.maxPerTeam} > 0 AND ${t.maxPerTeam} <= ${t.squadSize})) AND ${t.transferLimit} >= 0 AND ${t.captainMultiplier} >= 1`,
  ),
  check('fantasy_rule_sets_roles_object', sql`jsonb_typeof(${t.roleLimits}) = 'object'`),
]);

export const tournamentFantasyConfigs = pgTable('tournament_fantasy_configs', {
  tournamentId: uuid('tournament_id').primaryKey().references(() => tournaments.id),
  publishedRuleSetId: uuid('published_rule_set_id'),
  isOpen: boolean('is_open').notNull().default(false),
  openedAt: timestamp('opened_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  foreignKey({
    name: 'tournament_fantasy_configs_ruleset_fk',
    columns: [t.publishedRuleSetId, t.tournamentId],
    foreignColumns: [fantasyRuleSets.id, fantasyRuleSets.tournamentId],
  }),
  check('tournament_fantasy_configs_open_requires_ruleset', sql`NOT ${t.isOpen} OR (${t.publishedRuleSetId} IS NOT NULL AND ${t.openedAt} IS NOT NULL)`),
]);

export const fantasyScoringRules = pgTable('fantasy_scoring_rules', {
  id: uuid('id').primaryKey().defaultRandom(),
  ruleSetId: uuid('rule_set_id').notNull().references(() => fantasyRuleSets.id),
  statDefinitionId: uuid('stat_definition_id').notNull().references(() => statDefinitions.id),
  pointsPerUnit: numeric('points_per_unit', { precision: 12, scale: 4 }).notNull(),
  minimum: numeric('minimum', { precision: 16, scale: 4 }),
  maximum: numeric('maximum', { precision: 16, scale: 4 }),
}, (t) => [
  index('fantasy_scoring_rules_ruleset_idx').on(t.ruleSetId),
  check('fantasy_scoring_rules_range', sql`${t.minimum} IS NULL OR ${t.maximum} IS NULL OR ${t.maximum} >= ${t.minimum}`),
]);

export const fantasyLeagues = pgTable('fantasy_leagues', {
  id: uuid('id').primaryKey().defaultRandom(),
  tournamentId: uuid('tournament_id').notNull().references(() => tournaments.id),
  ownerId: uuid('owner_id').notNull().references(() => users.id),
  name: varchar('name', { length: 150 }).notNull(),
  createdAt: createdAt(),
}, (t) => [
  unique('fantasy_leagues_scope_unique').on(t.id, t.tournamentId),
  index('fantasy_leagues_tournament_idx').on(t.tournamentId),
  index('fantasy_leagues_owner_idx').on(t.ownerId),
]);

export const fantasyInvitations = pgTable('fantasy_invitations', {
  id: uuid('id').primaryKey().defaultRandom(),
  fantasyLeagueId: uuid('fantasy_league_id').notNull().references(() => fantasyLeagues.id),
  tokenHash: varchar('token_hash', { length: 64 }).notNull().unique(),
  email: varchar('email', { length: 255 }),
  createdBy: uuid('created_by').notNull().references(() => users.id),
  maxUses: integer('max_uses').notNull().default(1),
  usesCount: integer('uses_count').notNull().default(0),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  createdAt: createdAt(),
}, (t) => [
  unique('fantasy_invitations_scope_unique').on(t.id, t.fantasyLeagueId),
  check('fantasy_invitations_max_uses_positive', sql`${t.maxUses} > 0`),
  check('fantasy_invitations_uses_bounds', sql`${t.usesCount} >= 0 AND ${t.usesCount} <= ${t.maxUses}`),
  check('fantasy_invitations_expiry', sql`${t.expiresAt} > ${t.createdAt}`),
  index('fantasy_invitations_league_idx').on(t.fantasyLeagueId),
]);

export const fantasyEntries = pgTable('fantasy_entries', {
  id: uuid('id').primaryKey().defaultRandom(),
  tournamentId: uuid('tournament_id').notNull().references(() => tournaments.id),
  userId: uuid('user_id').notNull().references(() => users.id),
  name: varchar('name', { length: 100 }).notNull(),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: createdAt(),
}, (t) => [
  unique('fantasy_entries_user_unique').on(t.tournamentId, t.userId),
  unique('fantasy_entries_scope_unique').on(t.id, t.tournamentId),
  index('fantasy_entries_user_idx').on(t.userId),
  index('fantasy_entries_tournament_idx').on(t.tournamentId),
]);

export const fantasyGroupMemberships = pgTable('fantasy_group_memberships', {
  id: uuid('id').primaryKey().defaultRandom(),
  fantasyLeagueId: uuid('fantasy_league_id').notNull(),
  entryId: uuid('entry_id').notNull(),
  tournamentId: uuid('tournament_id').notNull(),
  invitationId: uuid('invitation_id'),
  isActive: boolean('is_active').notNull().default(true),
  joinedAt: timestamp('joined_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique('fantasy_group_memberships_unique').on(t.fantasyLeagueId, t.entryId),
  foreignKey({
    name: 'fantasy_group_memberships_group_fk',
    columns: [t.fantasyLeagueId, t.tournamentId],
    foreignColumns: [fantasyLeagues.id, fantasyLeagues.tournamentId],
  }),
  foreignKey({
    name: 'fantasy_group_memberships_entry_fk',
    columns: [t.entryId, t.tournamentId],
    foreignColumns: [fantasyEntries.id, fantasyEntries.tournamentId],
  }),
  foreignKey({
    name: 'fantasy_group_memberships_invite_fk',
    columns: [t.invitationId, t.fantasyLeagueId],
    foreignColumns: [fantasyInvitations.id, fantasyInvitations.fantasyLeagueId],
  }),
  index('fantasy_group_memberships_group_idx').on(t.fantasyLeagueId, t.isActive),
  index('fantasy_group_memberships_entry_idx').on(t.entryId, t.isActive),
  index('fantasy_group_memberships_invite_idx').on(t.invitationId),
]);

export const fantasySquads = pgTable('fantasy_squads', {
  id: uuid('id').primaryKey().defaultRandom(),
  entryId: uuid('entry_id').notNull(),
  tournamentId: uuid('tournament_id').notNull(),
  roundId: uuid('round_id'),
  version: integer('version').notNull().default(1),
  acceptedAt: timestamp('accepted_at', { withTimezone: true }),
  sourceSquadId: uuid('source_squad_id'),
  status: squadStatus('status').notNull().default('draft'),
  lockedAt: timestamp('locked_at', { withTimezone: true }),
  createdAt: createdAt(),
}, (t) => [
  unique('fantasy_squads_entry_round_unique').on(t.entryId, t.roundId),
  unique('fantasy_squads_scope_unique').on(t.id, t.tournamentId),
  unique('fantasy_squads_entry_scope_unique').on(t.id, t.entryId, t.tournamentId),
  unique('fantasy_squads_result_scope_unique').on(t.id, t.entryId, t.tournamentId, t.roundId),
  foreignKey({
    name: 'fantasy_squads_entry_fk',
    columns: [t.entryId, t.tournamentId],
    foreignColumns: [fantasyEntries.id, fantasyEntries.tournamentId],
  }),
  foreignKey({
    name: 'fantasy_squads_round_fk',
    columns: [t.roundId, t.tournamentId],
    foreignColumns: [tournamentRounds.id, tournamentRounds.tournamentId],
  }),
  foreignKey({
    name: 'fantasy_squads_source_fk',
    columns: [t.sourceSquadId, t.entryId, t.tournamentId],
    foreignColumns: [t.id as AnyPgColumn, t.entryId as AnyPgColumn, t.tournamentId as AnyPgColumn],
  }),
  check('fantasy_squads_lock_time', sql`(${t.status} = 'locked') = (${t.lockedAt} IS NOT NULL)`),
  check('fantasy_squads_version_positive', sql`${t.version} > 0`),
  check('fantasy_squads_source_distinct', sql`${t.sourceSquadId} IS NULL OR ${t.sourceSquadId} <> ${t.id}`),
  check('fantasy_squads_accepted_at_required', sql`${t.roundId} IS NOT NULL OR ${t.acceptedAt} IS NOT NULL`),
  uniqueIndex('fantasy_squads_accepted_version_unique').on(t.entryId, t.version).where(sql`${t.acceptedAt} IS NOT NULL`),
  index('fantasy_squads_fixture_lookup_idx').on(t.entryId, t.acceptedAt.desc()).where(sql`${t.acceptedAt} IS NOT NULL`),
  index('fantasy_squads_round_idx').on(t.roundId, t.tournamentId),
]);

export const fantasySquadPicks = pgTable('fantasy_squad_picks', {
  squadId: uuid('squad_id').notNull(),
  tournamentId: uuid('tournament_id').notNull(),
  tournamentPlayerId: uuid('tournament_player_id').notNull(),
  slot: integer('slot').notNull(),
  purchasePrice: numeric('purchase_price', { precision: 12, scale: 2 }),
  isStarting: boolean('is_starting').notNull(),
  isCaptain: boolean('is_captain').notNull().default(false),
  isViceCaptain: boolean('is_vice_captain').notNull().default(false),
}, (t) => [
  primaryKey({ name: 'fantasy_squad_picks_pk', columns: [t.squadId, t.tournamentPlayerId] }),
  unique('fantasy_squad_picks_slot_unique').on(t.squadId, t.slot),
  foreignKey({ name: 'fantasy_squad_picks_scope_1_fk', columns: [t.squadId, t.tournamentId], foreignColumns: [fantasySquads.id, fantasySquads.tournamentId] }),
  foreignKey({ name: 'fantasy_squad_picks_scope_2_fk', columns: [t.tournamentPlayerId, t.tournamentId], foreignColumns: [tournamentPlayers.id, tournamentPlayers.tournamentId] }),
  uniqueIndex('fantasy_squad_picks_one_captain').on(t.squadId).where(sql`${t.isCaptain}`),
  uniqueIndex('fantasy_squad_picks_one_vice_captain').on(t.squadId).where(sql`${t.isViceCaptain}`),
  check(
    'fantasy_squad_picks_valid',
    sql`${t.slot} > 0 AND (${t.purchasePrice} IS NULL OR ${t.purchasePrice} >= 0) AND NOT (${t.isCaptain} AND ${t.isViceCaptain}) AND (NOT (${t.isCaptain} OR ${t.isViceCaptain}) OR ${t.isStarting})`,
  ),
  index('fantasy_squad_picks_player_idx').on(t.tournamentPlayerId, t.tournamentId),
]);

export const fantasyTransferRequests = pgTable('fantasy_transfer_requests', {
  id: uuid('id').primaryKey().defaultRandom(),
  entryId: uuid('entry_id').notNull(),
  tournamentId: uuid('tournament_id').notNull(),
  matchId: uuid('match_id'),
  roundId: uuid('round_id'),
  requestId: uuid('request_id').notNull(),
  responsePayload: jsonb('response_payload').$type<Record<string, unknown>>(),
  createdAt: createdAt(),
}, (t) => [
  unique('fantasy_transfer_requests_idempotency_unique').on(t.entryId, t.requestId),
  unique('fantasy_transfer_requests_scope_unique').on(t.id, t.entryId, t.tournamentId, t.roundId),
  unique('fantasy_transfer_requests_fixture_scope_unique').on(t.id, t.entryId, t.tournamentId, t.matchId),
  foreignKey({ name: 'fantasy_transfer_requests_fixture_fk', columns: [t.matchId, t.tournamentId], foreignColumns: [matches.id, matches.tournamentId] }),
  check('fantasy_transfer_requests_scope_check', sql`(${t.roundId} IS NULL) <> (${t.matchId} IS NULL)`),
  foreignKey({
    name: 'fantasy_transfer_requests_entry_fk',
    columns: [t.entryId, t.tournamentId],
    foreignColumns: [fantasyEntries.id, fantasyEntries.tournamentId],
  }),
  foreignKey({
    name: 'fantasy_transfer_requests_round_fk',
    columns: [t.roundId, t.tournamentId],
    foreignColumns: [tournamentRounds.id, tournamentRounds.tournamentId],
  }),
]);

export const fantasyTransfers = pgTable('fantasy_transfers', {
  id: uuid('id').primaryKey().defaultRandom(),
  entryId: uuid('entry_id').notNull(),
  tournamentId: uuid('tournament_id').notNull(),
  matchId: uuid('match_id'),
  roundId: uuid('round_id'),
  transferRequestId: uuid('transfer_request_id'),
  outgoingPlayerId: uuid('outgoing_player_id').notNull(),
  incomingPlayerId: uuid('incoming_player_id').notNull(),
  salePrice: numeric('sale_price', { precision: 12, scale: 2 }),
  purchasePrice: numeric('purchase_price', { precision: 12, scale: 2 }),
  requestId: uuid('request_id').notNull(),
  createdAt: createdAt(),
}, (t) => [
  unique('fantasy_transfers_request_outgoing_unique').on(t.entryId, t.requestId, t.outgoingPlayerId),
  unique('fantasy_transfers_request_incoming_unique').on(t.entryId, t.requestId, t.incomingPlayerId),
  foreignKey({
    name: 'fantasy_transfers_entry_fk',
    columns: [t.entryId, t.tournamentId],
    foreignColumns: [fantasyEntries.id, fantasyEntries.tournamentId],
  }),
  foreignKey({
    name: 'fantasy_transfers_round_fk',
    columns: [t.roundId, t.tournamentId],
    foreignColumns: [tournamentRounds.id, tournamentRounds.tournamentId],
  }),
  foreignKey({
    name: 'fantasy_transfers_request_fk',
    columns: [t.transferRequestId, t.entryId, t.tournamentId, t.roundId],
    foreignColumns: [
      fantasyTransferRequests.id,
      fantasyTransferRequests.entryId,
      fantasyTransferRequests.tournamentId,
      fantasyTransferRequests.roundId,
    ],
  }),
  foreignKey({
    name: 'fantasy_transfers_fixture_request_fk',
    columns: [t.transferRequestId, t.entryId, t.tournamentId, t.matchId],
    foreignColumns: [fantasyTransferRequests.id, fantasyTransferRequests.entryId, fantasyTransferRequests.tournamentId, fantasyTransferRequests.matchId],
  }),
  check('fantasy_transfers_scope_check', sql`(${t.roundId} IS NOT NULL AND ${t.matchId} IS NULL) OR (${t.roundId} IS NULL AND ${t.matchId} IS NOT NULL AND ${t.transferRequestId} IS NOT NULL)`),
  foreignKey({
    name: 'fantasy_transfers_outgoing_fk',
    columns: [t.outgoingPlayerId, t.tournamentId],
    foreignColumns: [tournamentPlayers.id, tournamentPlayers.tournamentId],
  }),
  foreignKey({
    name: 'fantasy_transfers_incoming_fk',
    columns: [t.incomingPlayerId, t.tournamentId],
    foreignColumns: [tournamentPlayers.id, tournamentPlayers.tournamentId],
  }),
  check(
    'fantasy_transfers_valid',
    sql`${t.outgoingPlayerId} <> ${t.incomingPlayerId} AND (${t.salePrice} IS NULL OR ${t.salePrice} >= 0) AND (${t.purchasePrice} IS NULL OR ${t.purchasePrice} >= 0)`,
  ),
  index('fantasy_transfers_usage_idx').on(t.entryId, t.createdAt),
]);

export const scoringRuns = pgTable('scoring_runs', {
  id: uuid('id').primaryKey().defaultRandom(),
  tournamentId: uuid('tournament_id').notNull(),
  matchId: uuid('match_id').notNull(),
  roundId: uuid('round_id'),
  revisionId: uuid('revision_id').notNull(),
  ruleSetId: uuid('rule_set_id').notNull(),
  engineVersion: varchar('engine_version', { length: 50 }).notNull(),
  status: scoringRunStatus('status').notNull().default('pending'),
  isCurrent: boolean('is_current').notNull().default(false),
  attempts: integer('attempts').notNull().default(0),
  leasedBy: varchar('leased_by', { length: 120 }),
  leasedUntil: timestamp('leased_until', { withTimezone: true }),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
  lastError: varchar('last_error', { length: 1000 }),
  supersededByRunId: uuid('superseded_by_run_id'),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  createdAt: createdAt(),
}, (t) => [
  uniqueIndex('scoring_runs_one_current').on(t.tournamentId, t.matchId).where(sql`${t.isCurrent}`),
  check('scoring_runs_current_completed', sql`NOT ${t.isCurrent} OR ${t.status} = 'completed'`),
  check('scoring_runs_completion_time', sql`(${t.status} = 'completed') = (${t.completedAt} IS NOT NULL)`),
  check('scoring_runs_attempts_nonnegative', sql`${t.attempts} >= 0`),
  unique('scoring_runs_calculation_unique').on(t.tournamentId, t.matchId, t.revisionId, t.ruleSetId, t.engineVersion),
  unique('scoring_runs_match_scope_unique').on(t.id, t.matchId, t.tournamentId),
  unique('scoring_runs_entry_scope_unique').on(t.id, t.tournamentId, t.roundId),
  unique('scoring_runs_tournament_scope_unique').on(t.id, t.tournamentId),
  foreignKey({ name: 'scoring_runs_fixture_fk', columns: [t.matchId, t.tournamentId], foreignColumns: [matches.id, matches.tournamentId] }),
  foreignKey({
    name: 'scoring_runs_ruleset_fk',
    columns: [t.ruleSetId, t.tournamentId],
    foreignColumns: [fantasyRuleSets.id, fantasyRuleSets.tournamentId],
  }),
  foreignKey({
    name: 'scoring_runs_match_fk',
    columns: [t.matchId, t.tournamentId, t.roundId],
    foreignColumns: [matches.id, matches.tournamentId, matches.roundId],
  }),
  foreignKey({
    name: 'scoring_runs_revision_fk',
    columns: [t.revisionId, t.matchId, t.tournamentId],
    foreignColumns: [matchStatRevisions.id, matchStatRevisions.matchId, matchStatRevisions.tournamentId],
  }),
  index('scoring_runs_queue_idx').on(t.status, t.nextAttemptAt),
  index('scoring_runs_tournament_current_idx').on(t.tournamentId, t.isCurrent, t.matchId),
]);

export const playerMatchPoints = pgTable('player_match_points', {
  runId: uuid('run_id').notNull(),
  matchId: uuid('match_id').notNull(),
  tournamentId: uuid('tournament_id').notNull(),
  tournamentPlayerId: uuid('tournament_player_id').notNull(),
  points: numeric('points', { precision: 16, scale: 4 }).notNull(),
  breakdown: jsonb('breakdown').$type<Record<string, string>>().notNull(),
}, (t) => [
  primaryKey({ name: 'player_match_points_pk', columns: [t.runId, t.tournamentPlayerId] }),
  foreignKey({ name: 'player_match_points_scope_1_fk', columns: [t.runId, t.matchId, t.tournamentId], foreignColumns: [scoringRuns.id, scoringRuns.matchId, scoringRuns.tournamentId] }),
  foreignKey({ name: 'player_match_points_scope_2_fk', columns: [t.matchId, t.tournamentPlayerId, t.tournamentId], foreignColumns: [matchPlayers.matchId, matchPlayers.tournamentPlayerId, matchPlayers.tournamentId] }),
]);

export const fantasyEntryMatchPoints = pgTable('fantasy_entry_match_points', {
  runId: uuid('run_id').notNull(),
  entryId: uuid('entry_id').notNull(),
  squadId: uuid('squad_id').notNull(),
  tournamentId: uuid('tournament_id').notNull(),
  roundId: uuid('round_id'),
  points: numeric('points', { precision: 16, scale: 4 }).notNull(),
}, (t) => [
  primaryKey({ name: 'fantasy_entry_match_points_pk', columns: [t.runId, t.entryId] }),
  foreignKey({ name: 'fantasy_entry_match_points_tournament_run_fk', columns: [t.runId, t.tournamentId], foreignColumns: [scoringRuns.id, scoringRuns.tournamentId] }),
  foreignKey({ name: 'fantasy_entry_match_points_entry_squad_fk', columns: [t.squadId, t.entryId, t.tournamentId], foreignColumns: [fantasySquads.id, fantasySquads.entryId, fantasySquads.tournamentId] }),
  foreignKey({
    name: 'fantasy_entry_match_points_run_fk',
    columns: [t.runId, t.tournamentId, t.roundId],
    foreignColumns: [scoringRuns.id, scoringRuns.tournamentId, scoringRuns.roundId],
  }),
  foreignKey({
    name: 'fantasy_entry_match_points_squad_fk',
    columns: [t.squadId, t.entryId, t.tournamentId, t.roundId],
    foreignColumns: [fantasySquads.id, fantasySquads.entryId, fantasySquads.tournamentId, fantasySquads.roundId],
  }),
  index('fantasy_entry_match_points_entry_idx').on(t.entryId),
  index('fantasy_entry_match_points_tournament_entry_idx').on(t.tournamentId, t.entryId),
]);
