CREATE TABLE "meeting_segments" (
	"id" text PRIMARY KEY NOT NULL,
	"meeting_id" text NOT NULL,
	"idx" integer NOT NULL,
	"speaker_id" text NOT NULL,
	"speaker_name" text NOT NULL,
	"start_ms" integer NOT NULL,
	"stop_ms" integer NOT NULL,
	"text" text NOT NULL,
	"char_count" integer NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "meetings" ADD COLUMN "transcript_text" text;--> statement-breakpoint
ALTER TABLE "meetings" ADD COLUMN "transcript_fetched_at" timestamp;--> statement-breakpoint
ALTER TABLE "meeting_segments" ADD CONSTRAINT "meeting_segments_meeting_id_meetings_id_fk" FOREIGN KEY ("meeting_id") REFERENCES "public"."meetings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "meeting_segments_meeting_idx_unique" ON "meeting_segments" USING btree ("meeting_id","idx");--> statement-breakpoint
CREATE INDEX "meeting_segments_meeting_start_idx" ON "meeting_segments" USING btree ("meeting_id","start_ms");