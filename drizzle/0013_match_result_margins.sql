ALTER TABLE "match_results" ADD COLUMN "margin_runs" integer;
--> statement-breakpoint
ALTER TABLE "match_results" ADD COLUMN "margin_wickets" integer;
--> statement-breakpoint
ALTER TABLE "match_results" ADD CONSTRAINT "match_results_margin" CHECK (
  ("margin_runs" IS NULL OR "margin_runs" > 0)
  AND ("margin_wickets" IS NULL OR "margin_wickets" BETWEEN 1 AND 10)
  AND num_nonnulls("margin_runs", "margin_wickets") <= 1
  AND ("outcome" = 'team_win' OR num_nonnulls("margin_runs", "margin_wickets") = 0)
);
