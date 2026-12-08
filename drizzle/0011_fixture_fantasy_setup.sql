ALTER TABLE "matches" ADD COLUMN "started_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "tournament_fantasy_configs" ADD COLUMN "fixture_based" boolean DEFAULT true NOT NULL;
