CREATE TABLE "issue_drafts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"agent_id" uuid,
	"channel_id" text NOT NULL,
	"thread_ts" text NOT NULL,
	"message_ts" text,
	"repository" text NOT NULL,
	"requested_by" text,
	"kind" text NOT NULL,
	"title" text,
	"body" text,
	"status" text DEFAULT 'open' NOT NULL,
	"issue_number" integer,
	"issue_url" text,
	"acted_by" text,
	"error_code" text,
	"text_removed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "thread_watches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"agent_id" uuid NOT NULL,
	"channel_id" text NOT NULL,
	"thread_ts" text NOT NULL,
	"last_message_ts" text NOT NULL,
	"last_activity_at" timestamp with time zone NOT NULL,
	"checked_ts" text,
	"noted_at" timestamp with time zone,
	"claimed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "watch_threads" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "issue_drafts" ADD CONSTRAINT "issue_drafts_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "thread_watches" ADD CONSTRAINT "thread_watches_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_issue_drafts_created" ON "issue_drafts" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "idx_issue_drafts_status" ON "issue_drafts" USING btree ("status");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_thread_watches_thread" ON "thread_watches" USING btree ("agent_id","channel_id","thread_ts");--> statement-breakpoint
CREATE INDEX "idx_thread_watches_activity" ON "thread_watches" USING btree ("last_activity_at");