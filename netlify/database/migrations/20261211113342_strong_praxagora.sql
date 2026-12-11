ALTER TABLE "search_plan_versions" DROP CONSTRAINT "search_plan_versions_batch_size_check";--> statement-breakpoint
ALTER TABLE "research_runs" DROP CONSTRAINT "research_runs_requested_count_check";--> statement-breakpoint
ALTER TABLE "search_plan_versions" ADD CONSTRAINT "search_plan_versions_batch_size_check" CHECK ("search_plan_versions"."batch_size" between 1 and 200);--> statement-breakpoint
ALTER TABLE "research_runs" ADD CONSTRAINT "research_runs_requested_count_check" CHECK ("research_runs"."requested_count" between 1 and 200);