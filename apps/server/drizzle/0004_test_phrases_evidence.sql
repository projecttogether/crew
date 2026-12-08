ALTER TABLE "agent_tests" ADD COLUMN "must_say" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_tests" ADD COLUMN "evidence" text;--> statement-breakpoint
ALTER TABLE "test_runs" ADD COLUMN "evidence_total" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "test_runs" ADD COLUMN "evidence_searched" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "test_runs" ADD COLUMN "evidence_found" integer DEFAULT 0 NOT NULL;