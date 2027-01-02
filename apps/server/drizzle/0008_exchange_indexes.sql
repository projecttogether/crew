CREATE INDEX "idx_exchanges_outcome" ON "exchanges" USING btree ("outcome","created_at");--> statement-breakpoint
CREATE INDEX "idx_exchanges_feedback" ON "exchanges" USING btree ("feedback","created_at") WHERE "exchanges"."feedback" <> 0;--> statement-breakpoint
CREATE INDEX "idx_exchanges_texts" ON "exchanges" USING btree ("created_at") WHERE "exchanges"."text_removed_at" is null;