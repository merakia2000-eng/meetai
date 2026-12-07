import { pgTable, text, timestamp, boolean, index, integer, uniqueIndex, pgEnum, vector } from "drizzle-orm/pg-core";
import { nanoid } from "nanoid";

import { EMBEDDING_DIMENSIONS } from "@/lib/embedding-config";

export const user = pgTable("user", {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    email: text("email").notNull().unique(),
    emailVerified: boolean("email_verified").default(false).notNull(),
    image: text("image"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
        .defaultNow()
        .$onUpdate(() => /* @__PURE__ */ new Date())
        .notNull(),
});

export const session = pgTable("session", {
    id: text("id").primaryKey(),
    expiresAt: timestamp("expires_at").notNull(),
    token: text("token").notNull().unique(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
        .$onUpdate(() => /* @__PURE__ */ new Date())
        .notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
        .notNull()
        .references(() => user.id, { onDelete: "cascade" }),
},
    (table) => [index("session_userId_idx").on(table.userId)],
);

export const account = pgTable("account", {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
        .notNull()
        .references(() => user.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at"),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at"),
    scope: text("scope"),
    password: text("password"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
        .$onUpdate(() => /* @__PURE__ */ new Date())
        .notNull(),
},
    (table) => [index("account_userId_idx").on(table.userId)],
);

export const verification = pgTable("verification", {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
        .defaultNow()
        .$onUpdate(() => /* @__PURE__ */ new Date())
        .notNull(),
},
    (table) => [index("verification_identifier_idx").on(table.identifier)],
);


export const agents = pgTable("agents", {
    id: text("id")
        .primaryKey()
        .$defaultFn(() => nanoid()),
    name: text("name").notNull(),
    userId: text("user_id")
        .notNull()
        .references(() => user.id, { onDelete: "cascade" }),
    instructions: text("instructions").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
})

export const meetingStatus = pgEnum("meeting_status", [
    "upcoming",
    "active",
    "completed",
    "processing",
    "cancelled"
])
export const meetings = pgTable("meetings", {
    id: text("id")
        .primaryKey()
        .$defaultFn(() => nanoid()),
    name: text("name").notNull(),
    userId: text("user_id")
        .notNull()
        .references(() => user.id, { onDelete: "cascade" }),
    agentId: text("agent_id")
        .notNull()
        .references(() => agents.id, { onDelete: "cascade" }),
    status: meetingStatus("status").notNull().default("upcoming"),
    startedAt: timestamp("started_at"),
    endedAt: timestamp("ended_at"),
    transcriptUrl: text("transcript_url"),
    /**
     * 转写原文（Stream 的 JSONL 全量文本）。
     *
     * 必须自己落库：Stream CDN 上的转写文件会过期（实测取回 `NoSuchKey`），
     * 只存 `transcriptUrl` 等于把唯一的会议原始内容寄托在别人的存储策略上。
     * 一场 1 小时会议约 40KB，存库成本可忽略。
     */
    transcriptText: text("transcript_text"),
    transcriptFetchedAt: timestamp("transcript_fetched_at"),
    recordingUrl: text("recording_url"),
    summary: text("summary"),
    // JSON string of MergedSegment[] — see src/modules/meetings/lib/transcript-segments.ts
    segments: text("segments"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
})

export const participantRole = pgEnum("participant_role", [
    "owner",
    "participant",
])

export const meetingParticipants = pgTable("meeting_participants", {
    id: text("id")
        .primaryKey()
        .$defaultFn(() => nanoid()),
    meetingId: text("meeting_id")
        .notNull()
        .references(() => meetings.id, { onDelete: "cascade" }),
    userId: text("user_id")
        .notNull()
        .references(() => user.id, { onDelete: "cascade" }),
    role: participantRole("role").notNull().default("participant"),
    joinedAt: timestamp("joined_at").notNull().defaultNow(),
    leftAt: timestamp("left_at"),
},
    (table) => [
        index("meeting_participants_meetingId_idx").on(table.meetingId),
        uniqueIndex("meeting_participants_meeting_user_idx").on(
            table.meetingId,
            table.userId,
        ),
    ],
)

/**
 * 逐条发言段（检索与引用的最小单位）。
 *
 * `meetings.segments` 是一坨 JSON，只够渲染发言表；要做检索就必须把它拆成行，
 * 才能建索引、做向量化、按时间窗过滤。两边的关系是「表是权威、JSON 列保留兼容」。
 *
 * `(meeting_id, idx)` 唯一：向量化/回填任务可重复执行而不会写重复数据。
 * `speaker_name` 是写入时的快照 —— 用户后来改名，历史转写里的归属也不该跟着变。
 */
export const meetingSegments = pgTable("meeting_segments", {
    id: text("id")
        .primaryKey()
        .$defaultFn(() => nanoid()),
    meetingId: text("meeting_id")
        .notNull()
        .references(() => meetings.id, { onDelete: "cascade" }),
    /** 在合并后发言序列里的序号，从 0 开始，前端引用 chip 用它定位 */
    idx: integer("idx").notNull(),
    speakerId: text("speaker_id").notNull(),
    speakerName: text("speaker_name").notNull(),
    /** 相对会议开始的毫秒偏移 */
    startMs: integer("start_ms").notNull(),
    stopMs: integer("stop_ms").notNull(),
    text: text("text").notNull(),
    charCount: integer("char_count").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
},
    (table) => [
        uniqueIndex("meeting_segments_meeting_idx_unique").on(
            table.meetingId,
            table.idx,
        ),
        index("meeting_segments_meeting_start_idx").on(
            table.meetingId,
            table.startMs,
        ),
    ],
)

/**
 * 检索单元（块）。
 *
 * 一条发言太碎、整场会议太大，切块是两者的中间层：块内是若干条连续发言，
 * `start_idx / end_idx` 指回 `meeting_segments`，引用才能落到"哪句话"。
 *
 * `embedding` 允许为空：向量化失败或尚未跑完时，块结构仍然先落库，
 * 之后可以只补向量而不必重新切块。
 */
export const meetingChunks = pgTable("meeting_chunks", {
    id: text("id")
        .primaryKey()
        .$defaultFn(() => nanoid()),
    meetingId: text("meeting_id")
        .notNull()
        .references(() => meetings.id, { onDelete: "cascade" }),
    chunkIdx: integer("chunk_idx").notNull(),
    startIdx: integer("start_idx").notNull(),
    endIdx: integer("end_idx").notNull(),
    speakerIds: text("speaker_ids").array().notNull(),
    startMs: integer("start_ms").notNull(),
    stopMs: integer("stop_ms").notNull(),
    /** 带 `[mm:ss] 名字:` 前缀的渲染文本，直接用于 embedding 与喂给模型 */
    text: text("text").notNull(),
    tokenEstimate: integer("token_estimate").notNull(),
    charCount: integer("char_count").notNull(),
    embedding: vector("embedding", { dimensions: EMBEDDING_DIMENSIONS }),
    embeddingModel: text("embedding_model"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
},
    (table) => [
        uniqueIndex("meeting_chunks_meeting_idx_unique").on(
            table.meetingId,
            table.chunkIdx,
        ),
        // HNSW + 余弦距离：块数在十万级以内查询都在毫秒级，
        // 且不需要像 IVFFlat 那样先有数据再建索引。
        index("meeting_chunks_embedding_hnsw").using(
            "hnsw",
            table.embedding.op("vector_cosine_ops"),
        ),
    ],
)