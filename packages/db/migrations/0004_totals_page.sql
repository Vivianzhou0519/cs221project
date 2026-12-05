ALTER TABLE "run_members" ADD COLUMN "paid_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "totals_token" text;--> statement-breakpoint
CREATE UNIQUE INDEX "runs_totals_token_uq" ON "runs" USING btree ("totals_token");