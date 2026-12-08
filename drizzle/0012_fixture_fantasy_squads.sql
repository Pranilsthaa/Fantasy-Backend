-- Keep recorded round history while using fixture cutoffs for new saves and points.
ALTER TABLE fantasy_squads ALTER COLUMN round_id DROP NOT NULL, ADD COLUMN accepted_at timestamptz;
--> statement-breakpoint
ALTER TABLE fantasy_transfer_requests
  ALTER COLUMN round_id DROP NOT NULL,
  ADD COLUMN match_id uuid,
  ADD CONSTRAINT fantasy_transfer_requests_fixture_fk FOREIGN KEY (match_id, tournament_id) REFERENCES matches (id, tournament_id),
  ADD CONSTRAINT fantasy_transfer_requests_fixture_scope_unique UNIQUE (id, entry_id, tournament_id, match_id),
  ADD CONSTRAINT fantasy_transfer_requests_scope_check CHECK ((round_id IS NULL) <> (match_id IS NULL));
--> statement-breakpoint
ALTER TABLE fantasy_transfers
  ALTER COLUMN round_id DROP NOT NULL,
  ADD COLUMN match_id uuid,
  ADD CONSTRAINT fantasy_transfers_fixture_request_fk FOREIGN KEY (transfer_request_id, entry_id, tournament_id, match_id)
    REFERENCES fantasy_transfer_requests (id, entry_id, tournament_id, match_id),
  ADD CONSTRAINT fantasy_transfers_scope_check CHECK (
    (round_id IS NOT NULL AND match_id IS NULL) OR
    (round_id IS NULL AND match_id IS NOT NULL AND transfer_request_id IS NOT NULL)
  );
--> statement-breakpoint
ALTER TABLE scoring_runs
  ALTER COLUMN round_id DROP NOT NULL,
  ADD CONSTRAINT scoring_runs_fixture_fk FOREIGN KEY (match_id, tournament_id) REFERENCES matches (id, tournament_id),
  ADD CONSTRAINT scoring_runs_tournament_scope_unique UNIQUE (id, tournament_id);
--> statement-breakpoint
ALTER TABLE fantasy_entry_match_points
  ALTER COLUMN round_id DROP NOT NULL,
  ADD CONSTRAINT fantasy_entry_match_points_tournament_run_fk FOREIGN KEY (run_id, tournament_id) REFERENCES scoring_runs (id, tournament_id),
  ADD CONSTRAINT fantasy_entry_match_points_entry_squad_fk FOREIGN KEY (squad_id, entry_id, tournament_id) REFERENCES fantasy_squads (id, entry_id, tournament_id);
--> statement-breakpoint
-- Carry each existing entry's latest saved squad into the new workflow. Its
-- original picks stay available to historical results and it cannot score retroactively.
WITH latest AS (
  SELECT DISTINCT ON (s.entry_id) s.id
  FROM fantasy_squads s
  JOIN tournament_rounds r ON r.id = s.round_id
  ORDER BY s.entry_id, r.number DESC
)
UPDATE fantasy_squads s SET accepted_at = statement_timestamp()
FROM latest WHERE s.id = latest.id;
--> statement-breakpoint
ALTER TABLE fantasy_squads ADD CONSTRAINT fantasy_squads_accepted_at_required CHECK (round_id IS NOT NULL OR accepted_at IS NOT NULL);
--> statement-breakpoint
CREATE UNIQUE INDEX fantasy_squads_accepted_version_unique ON fantasy_squads (entry_id, version) WHERE accepted_at IS NOT NULL;
--> statement-breakpoint
CREATE INDEX fantasy_squads_fixture_lookup_idx ON fantasy_squads (entry_id, accepted_at DESC) WHERE accepted_at IS NOT NULL;
--> statement-breakpoint
ALTER TABLE tournament_fantasy_configs DROP COLUMN fixture_based;
