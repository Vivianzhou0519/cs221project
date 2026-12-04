CREATE TYPE "public"."run_member_status" AS ENUM('joined', 'left');--> statement-breakpoint
CREATE TYPE "public"."run_status" AS ENUM('open', 'closed', 'canceled', 'settled');--> statement-breakpoint
CREATE TABLE "run_members" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"items_json" jsonb NOT NULL,
	"approval_hash" text,
	"status" "run_member_status" DEFAULT 'joined' NOT NULL,
	"share_cents" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slug" text NOT NULL,
	"store" text NOT NULL,
	"building" text NOT NULL,
	"note" text,
	"cutoff_at" timestamp with time zone NOT NULL,
	"min_members" integer DEFAULT 2 NOT NULL,
	"status" "run_status" DEFAULT 'open' NOT NULL,
	"organizer_user_id" uuid NOT NULL,
	"fees_cents" integer,
	"line_prices_json" jsonb,
	"reminder_sent_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"settled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "building" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "venmo" text;--> statement-breakpoint
ALTER TABLE "run_members" ADD CONSTRAINT "run_members_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_members" ADD CONSTRAINT "run_members_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_organizer_user_id_users_id_fk" FOREIGN KEY ("organizer_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "run_members_active_uq" ON "run_members" USING btree ("run_id","user_id") WHERE "run_members"."status" = 'joined';--> statement-breakpoint
CREATE INDEX "run_members_user_idx" ON "run_members" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "runs_slug_uq" ON "runs" USING btree ("slug");--> statement-breakpoint
CREATE INDEX "runs_status_cutoff_idx" ON "runs" USING btree ("status","cutoff_at");