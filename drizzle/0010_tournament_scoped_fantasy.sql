ALTER TYPE "public"."scoring_run_status" ADD VALUE IF NOT EXISTS 'running';--> statement-breakpoint
ALTER TYPE "public"."scoring_run_status" ADD VALUE IF NOT EXISTS 'superseded';--> statement-breakpoint
CREATE TABLE "tournament_fantasy_configs" (
	"tournament_id" uuid PRIMARY KEY NOT NULL,
	"published_rule_set_id" uuid,
	"is_open" boolean DEFAULT false NOT NULL,
	"opened_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tournament_fantasy_configs_open_requires_ruleset" CHECK (NOT "tournament_fantasy_configs"."is_open" OR ("tournament_fantasy_configs"."published_rule_set_id" IS NOT NULL AND "tournament_fantasy_configs"."opened_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "fantasy_group_memberships" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"fantasy_league_id" uuid NOT NULL,
	"entry_id" uuid NOT NULL,
	"tournament_id" uuid NOT NULL,
	"invitation_id" uuid,
	"is_active" boolean DEFAULT true NOT NULL,
	"joined_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fantasy_group_memberships_unique" UNIQUE("fantasy_league_id","entry_id")
);
--> statement-breakpoint
CREATE TABLE "fantasy_transfer_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"entry_id" uuid NOT NULL,
	"tournament_id" uuid NOT NULL,
	"round_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"response_payload" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fantasy_transfer_requests_idempotency_unique" UNIQUE("entry_id","request_id"),
	CONSTRAINT "fantasy_transfer_requests_scope_unique" UNIQUE("id","entry_id","tournament_id","round_id")
);
--> statement-breakpoint
ALTER TABLE "fantasy_rule_sets" ALTER COLUMN "budget" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "fantasy_rule_sets" ALTER COLUMN "max_per_team" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "fantasy_rule_sets" DROP CONSTRAINT "fantasy_rule_sets_bounds";--> statement-breakpoint
ALTER TABLE "fantasy_rule_sets" ADD CONSTRAINT "fantasy_rule_sets_bounds" CHECK ("fantasy_rule_sets"."version" > 0 AND "fantasy_rule_sets"."squad_size" > 0 AND "fantasy_rule_sets"."starting_size" > 0 AND "fantasy_rule_sets"."starting_size" <= "fantasy_rule_sets"."squad_size" AND ("fantasy_rule_sets"."budget" IS NULL OR "fantasy_rule_sets"."budget" >= 0) AND ("fantasy_rule_sets"."max_per_team" IS NULL OR ("fantasy_rule_sets"."max_per_team" > 0 AND "fantasy_rule_sets"."max_per_team" <= "fantasy_rule_sets"."squad_size")) AND "fantasy_rule_sets"."transfer_limit" >= 0 AND "fantasy_rule_sets"."captain_multiplier" >= 1);--> statement-breakpoint
ALTER TABLE "fantasy_invitations" ADD COLUMN "uses_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
UPDATE "fantasy_invitations" fi
SET "uses_count" = counts.used
FROM (
	SELECT "invitation_id", count(*)::integer AS used
	FROM "fantasy_entries"
	WHERE "invitation_id" IS NOT NULL
	GROUP BY "invitation_id"
) counts
WHERE fi."id" = counts."invitation_id";--> statement-breakpoint
ALTER TABLE "fantasy_invitations" ADD CONSTRAINT "fantasy_invitations_uses_bounds" CHECK ("fantasy_invitations"."uses_count" >= 0 AND "fantasy_invitations"."uses_count" <= "fantasy_invitations"."max_uses");--> statement-breakpoint
INSERT INTO "tournament_fantasy_configs" ("tournament_id", "published_rule_set_id", "is_open")
SELECT DISTINCT ON ("tournament_id") "tournament_id", "rule_set_id", false
FROM "fantasy_leagues"
ORDER BY "tournament_id", "created_at" ASC
ON CONFLICT ("tournament_id") DO NOTHING;--> statement-breakpoint
INSERT INTO "fantasy_group_memberships" ("fantasy_league_id", "entry_id", "tournament_id", "invitation_id", "is_active", "joined_at")
SELECT "fantasy_league_id", "id", "tournament_id", "invitation_id", "is_active", "created_at"
FROM "fantasy_entries"
ON CONFLICT ("fantasy_league_id", "entry_id") DO NOTHING;--> statement-breakpoint
ALTER TABLE "fantasy_entry_match_points" DROP CONSTRAINT "fantasy_entry_match_points_scope_1_fk";--> statement-breakpoint
ALTER TABLE "fantasy_entry_match_points" DROP CONSTRAINT "fantasy_entry_match_points_scope_2_fk";--> statement-breakpoint
ALTER TABLE "fantasy_entry_match_points" DROP COLUMN "fantasy_league_id";--> statement-breakpoint
DROP INDEX "scoring_runs_one_current";--> statement-breakpoint
DROP INDEX "scoring_runs_leaderboard_idx";--> statement-breakpoint
ALTER TABLE "scoring_runs" DROP CONSTRAINT "scoring_runs_scope_1_fk";--> statement-breakpoint
ALTER TABLE "scoring_runs" DROP CONSTRAINT "scoring_runs_scope_2_fk";--> statement-breakpoint
ALTER TABLE "scoring_runs" DROP CONSTRAINT "scoring_runs_scope_3_fk";--> statement-breakpoint
ALTER TABLE "scoring_runs" DROP CONSTRAINT "scoring_runs_calculation_unique";--> statement-breakpoint
ALTER TABLE "scoring_runs" DROP CONSTRAINT "scoring_runs_entry_scope_unique";--> statement-breakpoint
ALTER TABLE "scoring_runs" DROP COLUMN "fantasy_league_id";--> statement-breakpoint
ALTER TABLE "scoring_runs" ADD COLUMN "attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "scoring_runs" ADD COLUMN "leased_by" varchar(120);--> statement-breakpoint
ALTER TABLE "scoring_runs" ADD COLUMN "leased_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "scoring_runs" ADD COLUMN "next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "scoring_runs" ADD COLUMN "last_error" varchar(1000);--> statement-breakpoint
ALTER TABLE "scoring_runs" ADD COLUMN "superseded_by_run_id" uuid;--> statement-breakpoint
ALTER TABLE "fantasy_transfers" DROP CONSTRAINT "fantasy_transfers_scope_1_fk";--> statement-breakpoint
ALTER TABLE "fantasy_transfers" DROP CONSTRAINT "fantasy_transfers_scope_2_fk";--> statement-breakpoint
ALTER TABLE "fantasy_transfers" DROP CONSTRAINT "fantasy_transfers_scope_3_fk";--> statement-breakpoint
ALTER TABLE "fantasy_transfers" DROP CONSTRAINT "fantasy_transfers_scope_4_fk";--> statement-breakpoint
ALTER TABLE "fantasy_transfers" DROP CONSTRAINT "fantasy_transfers_request_unique";--> statement-breakpoint
ALTER TABLE "fantasy_transfers" DROP CONSTRAINT "fantasy_transfers_valid";--> statement-breakpoint
ALTER TABLE "fantasy_transfers" DROP COLUMN "fantasy_league_id";--> statement-breakpoint
ALTER TABLE "fantasy_transfers" ADD COLUMN "transfer_request_id" uuid;--> statement-breakpoint
ALTER TABLE "fantasy_transfers" ALTER COLUMN "sale_price" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "fantasy_transfers" ALTER COLUMN "purchase_price" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "fantasy_squad_picks" DROP CONSTRAINT "fantasy_squad_picks_valid";--> statement-breakpoint
ALTER TABLE "fantasy_squad_picks" ALTER COLUMN "purchase_price" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "fantasy_squad_picks" ADD CONSTRAINT "fantasy_squad_picks_valid" CHECK ("fantasy_squad_picks"."slot" > 0 AND ("fantasy_squad_picks"."purchase_price" IS NULL OR "fantasy_squad_picks"."purchase_price" >= 0) AND NOT ("fantasy_squad_picks"."is_captain" AND "fantasy_squad_picks"."is_vice_captain") AND (NOT ("fantasy_squad_picks"."is_captain" OR "fantasy_squad_picks"."is_vice_captain") OR "fantasy_squad_picks"."is_starting"));--> statement-breakpoint
ALTER TABLE "fantasy_squads" DROP CONSTRAINT "fantasy_squads_scope_1_fk";--> statement-breakpoint
ALTER TABLE "fantasy_squads" DROP CONSTRAINT "fantasy_squads_scope_2_fk";--> statement-breakpoint
ALTER TABLE "fantasy_squads" DROP CONSTRAINT "fantasy_squads_result_scope_unique";--> statement-breakpoint
ALTER TABLE "fantasy_squads" DROP COLUMN "fantasy_league_id";--> statement-breakpoint
ALTER TABLE "fantasy_squads" ADD COLUMN "version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "fantasy_squads" ADD COLUMN "source_squad_id" uuid;--> statement-breakpoint
DROP INDEX "fantasy_entries_invitation_idx";--> statement-breakpoint
ALTER TABLE "fantasy_entries" DROP CONSTRAINT "fantasy_entries_scope_1_fk";--> statement-breakpoint
ALTER TABLE "fantasy_entries" DROP CONSTRAINT "fantasy_entries_scope_2_fk";--> statement-breakpoint
ALTER TABLE "fantasy_entries" DROP CONSTRAINT "fantasy_entries_user_unique";--> statement-breakpoint
ALTER TABLE "fantasy_entries" DROP CONSTRAINT "fantasy_entries_scope_unique";--> statement-breakpoint
ALTER TABLE "fantasy_entries" DROP COLUMN "fantasy_league_id";--> statement-breakpoint
ALTER TABLE "fantasy_entries" DROP COLUMN "invitation_id";--> statement-breakpoint
ALTER TABLE "fantasy_leagues" DROP CONSTRAINT "fantasy_leagues_scope_1_fk";--> statement-breakpoint
ALTER TABLE "fantasy_leagues" DROP CONSTRAINT "fantasy_leagues_policy_unique";--> statement-breakpoint
ALTER TABLE "fantasy_leagues" DROP COLUMN "rule_set_id";--> statement-breakpoint
ALTER TABLE "tournament_fantasy_configs" ADD CONSTRAINT "tournament_fantasy_configs_tournament_id_tournaments_id_fk" FOREIGN KEY ("tournament_id") REFERENCES "public"."tournaments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tournament_fantasy_configs" ADD CONSTRAINT "tournament_fantasy_configs_ruleset_fk" FOREIGN KEY ("published_rule_set_id","tournament_id") REFERENCES "public"."fantasy_rule_sets"("id","tournament_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fantasy_entries" ADD CONSTRAINT "fantasy_entries_tournament_id_tournaments_id_fk" FOREIGN KEY ("tournament_id") REFERENCES "public"."tournaments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fantasy_entries" ADD CONSTRAINT "fantasy_entries_user_unique" UNIQUE("tournament_id","user_id");--> statement-breakpoint
ALTER TABLE "fantasy_entries" ADD CONSTRAINT "fantasy_entries_scope_unique" UNIQUE("id","tournament_id");--> statement-breakpoint
CREATE INDEX "fantasy_entries_tournament_idx" ON "fantasy_entries" USING btree ("tournament_id");--> statement-breakpoint
ALTER TABLE "fantasy_group_memberships" ADD CONSTRAINT "fantasy_group_memberships_group_fk" FOREIGN KEY ("fantasy_league_id","tournament_id") REFERENCES "public"."fantasy_leagues"("id","tournament_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fantasy_group_memberships" ADD CONSTRAINT "fantasy_group_memberships_entry_fk" FOREIGN KEY ("entry_id","tournament_id") REFERENCES "public"."fantasy_entries"("id","tournament_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fantasy_group_memberships" ADD CONSTRAINT "fantasy_group_memberships_invite_fk" FOREIGN KEY ("invitation_id","fantasy_league_id") REFERENCES "public"."fantasy_invitations"("id","fantasy_league_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "fantasy_group_memberships_group_idx" ON "fantasy_group_memberships" USING btree ("fantasy_league_id","is_active");--> statement-breakpoint
CREATE INDEX "fantasy_group_memberships_entry_idx" ON "fantasy_group_memberships" USING btree ("entry_id","is_active");--> statement-breakpoint
CREATE INDEX "fantasy_group_memberships_invite_idx" ON "fantasy_group_memberships" USING btree ("invitation_id");--> statement-breakpoint
ALTER TABLE "fantasy_squads" ADD CONSTRAINT "fantasy_squads_entry_scope_unique" UNIQUE("id","entry_id","tournament_id");--> statement-breakpoint
ALTER TABLE "fantasy_squads" ADD CONSTRAINT "fantasy_squads_result_scope_unique" UNIQUE("id","entry_id","tournament_id","round_id");--> statement-breakpoint
ALTER TABLE "fantasy_squads" ADD CONSTRAINT "fantasy_squads_entry_fk" FOREIGN KEY ("entry_id","tournament_id") REFERENCES "public"."fantasy_entries"("id","tournament_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fantasy_squads" ADD CONSTRAINT "fantasy_squads_round_fk" FOREIGN KEY ("round_id","tournament_id") REFERENCES "public"."tournament_rounds"("id","tournament_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fantasy_squads" ADD CONSTRAINT "fantasy_squads_source_fk" FOREIGN KEY ("source_squad_id","entry_id","tournament_id") REFERENCES "public"."fantasy_squads"("id","entry_id","tournament_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fantasy_squads" ADD CONSTRAINT "fantasy_squads_version_positive" CHECK ("fantasy_squads"."version" > 0);--> statement-breakpoint
ALTER TABLE "fantasy_squads" ADD CONSTRAINT "fantasy_squads_source_distinct" CHECK ("fantasy_squads"."source_squad_id" IS NULL OR "fantasy_squads"."source_squad_id" <> "fantasy_squads"."id");--> statement-breakpoint
ALTER TABLE "fantasy_transfer_requests" ADD CONSTRAINT "fantasy_transfer_requests_entry_fk" FOREIGN KEY ("entry_id","tournament_id") REFERENCES "public"."fantasy_entries"("id","tournament_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fantasy_transfer_requests" ADD CONSTRAINT "fantasy_transfer_requests_round_fk" FOREIGN KEY ("round_id","tournament_id") REFERENCES "public"."tournament_rounds"("id","tournament_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fantasy_transfers" ADD CONSTRAINT "fantasy_transfers_request_outgoing_unique" UNIQUE("entry_id","request_id","outgoing_player_id");--> statement-breakpoint
ALTER TABLE "fantasy_transfers" ADD CONSTRAINT "fantasy_transfers_request_incoming_unique" UNIQUE("entry_id","request_id","incoming_player_id");--> statement-breakpoint
ALTER TABLE "fantasy_transfers" ADD CONSTRAINT "fantasy_transfers_entry_fk" FOREIGN KEY ("entry_id","tournament_id") REFERENCES "public"."fantasy_entries"("id","tournament_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fantasy_transfers" ADD CONSTRAINT "fantasy_transfers_round_fk" FOREIGN KEY ("round_id","tournament_id") REFERENCES "public"."tournament_rounds"("id","tournament_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fantasy_transfers" ADD CONSTRAINT "fantasy_transfers_request_fk" FOREIGN KEY ("transfer_request_id","entry_id","tournament_id","round_id") REFERENCES "public"."fantasy_transfer_requests"("id","entry_id","tournament_id","round_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fantasy_transfers" ADD CONSTRAINT "fantasy_transfers_outgoing_fk" FOREIGN KEY ("outgoing_player_id","tournament_id") REFERENCES "public"."tournament_players"("id","tournament_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fantasy_transfers" ADD CONSTRAINT "fantasy_transfers_incoming_fk" FOREIGN KEY ("incoming_player_id","tournament_id") REFERENCES "public"."tournament_players"("id","tournament_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fantasy_transfers" ADD CONSTRAINT "fantasy_transfers_valid" CHECK ("fantasy_transfers"."outgoing_player_id" <> "fantasy_transfers"."incoming_player_id" AND ("fantasy_transfers"."sale_price" IS NULL OR "fantasy_transfers"."sale_price" >= 0) AND ("fantasy_transfers"."purchase_price" IS NULL OR "fantasy_transfers"."purchase_price" >= 0));--> statement-breakpoint
ALTER TABLE "scoring_runs" ADD CONSTRAINT "scoring_runs_calculation_unique" UNIQUE("tournament_id","match_id","revision_id","rule_set_id","engine_version");--> statement-breakpoint
ALTER TABLE "scoring_runs" ADD CONSTRAINT "scoring_runs_entry_scope_unique" UNIQUE("id","tournament_id","round_id");--> statement-breakpoint
ALTER TABLE "scoring_runs" ADD CONSTRAINT "scoring_runs_attempts_nonnegative" CHECK ("scoring_runs"."attempts" >= 0);--> statement-breakpoint
ALTER TABLE "scoring_runs" ADD CONSTRAINT "scoring_runs_ruleset_fk" FOREIGN KEY ("rule_set_id","tournament_id") REFERENCES "public"."fantasy_rule_sets"("id","tournament_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scoring_runs" ADD CONSTRAINT "scoring_runs_match_fk" FOREIGN KEY ("match_id","tournament_id","round_id") REFERENCES "public"."matches"("id","tournament_id","round_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scoring_runs" ADD CONSTRAINT "scoring_runs_revision_fk" FOREIGN KEY ("revision_id","match_id","tournament_id") REFERENCES "public"."match_stat_revisions"("id","match_id","tournament_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "scoring_runs_one_current" ON "scoring_runs" USING btree ("tournament_id","match_id") WHERE "scoring_runs"."is_current";--> statement-breakpoint
CREATE INDEX "scoring_runs_queue_idx" ON "scoring_runs" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE INDEX "scoring_runs_tournament_current_idx" ON "scoring_runs" USING btree ("tournament_id","is_current","match_id");--> statement-breakpoint
ALTER TABLE "fantasy_entry_match_points" ADD CONSTRAINT "fantasy_entry_match_points_run_fk" FOREIGN KEY ("run_id","tournament_id","round_id") REFERENCES "public"."scoring_runs"("id","tournament_id","round_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fantasy_entry_match_points" ADD CONSTRAINT "fantasy_entry_match_points_squad_fk" FOREIGN KEY ("squad_id","entry_id","tournament_id","round_id") REFERENCES "public"."fantasy_squads"("id","entry_id","tournament_id","round_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "fantasy_entry_match_points_tournament_entry_idx" ON "fantasy_entry_match_points" USING btree ("tournament_id","entry_id");
