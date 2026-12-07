import { FantasyGroupController, FantasyInvitationController } from "./fantasy/fantasy-group.controller";
import { FantasyGroupService } from "./fantasy/fantasy-group.service";
import { FantasyScoringService } from "./fantasy/fantasy-scoring.service";
import { FantasyEntryController } from "./fantasy/fantasy-entry.controller";
import { FantasyEntryService } from "./fantasy/fantasy-entry.service";
import { FantasySetupController } from "./fantasy/fantasy-setup.controller";
import { FantasySetupService } from "./fantasy/fantasy-setup.service";
import { ReportsController } from "./reports/reports.controller";
import { ReportsService } from "./reports/reports.service";
import { PublicScorecardController, ScoringController } from "./scoring/scoring.controller";
import { ScoringService } from "./scoring/scoring.service";
import { PublicScheduleController, ScheduleController } from "./schedule.controller";
import { ScheduleService } from "./schedule.service";
import { CatalogueController } from "./catalogue.controller";
import { CatalogueService } from "./catalogue.service";
import { Module } from "@nestjs/common";
import { DatabaseModule } from "../../database/database.module";
import { LeaguesController } from "./leagues.controller";
import { LeaguesService } from "./leagues.service";

@Module({
  imports: [DatabaseModule],
  controllers: [LeaguesController, CatalogueController, ScheduleController, PublicScheduleController, ScoringController, PublicScorecardController, ReportsController, FantasySetupController, FantasyEntryController, FantasyGroupController, FantasyInvitationController],
  providers: [LeaguesService, CatalogueService, ScheduleService, ScoringService, ReportsService, FantasySetupService, FantasyEntryService, FantasyScoringService, FantasyGroupService],
})
export class LeaguesModule {}
