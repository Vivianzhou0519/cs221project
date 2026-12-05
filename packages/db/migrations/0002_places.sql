ALTER TABLE "runs" ADD COLUMN "address" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "lat" double precision;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "lng" double precision;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "address" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "place_id" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "lat" double precision;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "lng" double precision;