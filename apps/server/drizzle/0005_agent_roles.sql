ALTER TABLE "agents" ADD COLUMN "role" text DEFAULT 'support' NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "github_repository" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "context_files" text[] DEFAULT '{"docs/VISION.md","CONTEXT.md"}' NOT NULL;