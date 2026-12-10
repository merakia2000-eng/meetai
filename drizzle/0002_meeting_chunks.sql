-- pgvector：向量类型 + 距离算子（<=> 余弦）+ HNSW 索引
-- pg_trgm：三元组索引，给阶段 3 的混合检索做关键词兜底（人名、数字、专有名词）
-- 手写在迁移开头，因为 drizzle-kit 不管理 extension，而 vector 类型必须先存在。
CREATE EXTENSION IF NOT EXISTS vector;--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS pg_trgm;--> statement-breakpoint
CREATE TABLE "meeting_chunks" (
	"id" text PRIMARY KEY NOT NULL,
	"meeting_id" text NOT NULL,
	"chunk_idx" integer NOT NULL,
	"start_idx" integer NOT NULL,
	"end_idx" integer NOT NULL,
	"speaker_ids" text[] NOT NULL,
	"start_ms" integer NOT NULL,
	"stop_ms" integer NOT NULL,
	"text" text NOT NULL,
	"token_estimate" integer NOT NULL,
	"char_count" integer NOT NULL,
	"embedding" vector(1536),
	"embedding_model" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "meeting_chunks" ADD CONSTRAINT "meeting_chunks_meeting_id_meetings_id_fk" FOREIGN KEY ("meeting_id") REFERENCES "public"."meetings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "meeting_chunks_meeting_idx_unique" ON "meeting_chunks" USING btree ("meeting_id","chunk_idx");--> statement-breakpoint
CREATE INDEX "meeting_chunks_embedding_hnsw" ON "meeting_chunks" USING hnsw ("embedding" vector_cosine_ops);