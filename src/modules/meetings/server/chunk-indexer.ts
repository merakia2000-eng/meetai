/**
 * 切块 + 向量化 + 落库。
 *
 * 幂等设计：每次重建都先删掉这场会议的全部块再写入，`(meeting_id, chunk_idx)`
 * 唯一键兜底。Inngest 重试、手动回填、换模型重跑，用的都是同一条路径，
 * 不会出现"块重复、检索命中同一句话两次"。
 *
 * 失败策略：向量化失败时不写半截数据（先算完再写），并让错误抛出，
 * 由 Inngest 重试或由 `npm run rag:index` 补跑。块的文本结构与向量是同一批写入的，
 * 不存在"有块没向量"的中间态 —— 除非 embedding 列本身允许为空（那是为了
 * 后续支持"先建块、再补向量"的增量场景）。
 */
import { asc, eq } from "drizzle-orm";

import { db } from "@/db";
import { meetingChunks, meetingSegments } from "@/db/schema";
import { EMBEDDING_MODEL } from "@/lib/embedding-config";
import { embedTexts } from "@/lib/embeddings";

import {
    assertEmbeddingDimensions,
    buildChunks,
    toEmbeddingInput,
} from "../lib/chunking";

export type IndexResult = {
    chunkCount: number;
    embedded: number;
    totalTokens: number;
};

/** 读取一场会议的发言段，按 idx 排序（切块顺序必须与会议时间线一致）。 */
export async function loadChunkableSegments(meetingId: string) {
    return db
        .select({
            idx: meetingSegments.idx,
            speakerId: meetingSegments.speakerId,
            speakerName: meetingSegments.speakerName,
            startMs: meetingSegments.startMs,
            stopMs: meetingSegments.stopMs,
            text: meetingSegments.text,
        })
        .from(meetingSegments)
        .where(eq(meetingSegments.meetingId, meetingId))
        .orderBy(asc(meetingSegments.idx));
}

/** 重建一场会议的检索块。没有发言段时清空旧块并返回 0。 */
export async function indexMeetingChunks(meetingId: string): Promise<IndexResult> {
    const segments = await loadChunkableSegments(meetingId);
    const chunks = buildChunks(segments);

    if (chunks.length === 0) {
        await db.delete(meetingChunks).where(eq(meetingChunks.meetingId, meetingId));
        return { chunkCount: 0, embedded: 0, totalTokens: 0 };
    }

    const vectors = await embedTexts(chunks.map((chunk) => toEmbeddingInput(chunk.text)));
    assertEmbeddingDimensions(vectors);

    await db.delete(meetingChunks).where(eq(meetingChunks.meetingId, meetingId));

    // 分批插入：单条 SQL 带 100+ 行 × 1536 维参数会撞上参数上限
    const INSERT_BATCH = 20;
    for (let i = 0; i < chunks.length; i += INSERT_BATCH) {
        const slice = chunks.slice(i, i + INSERT_BATCH);
        await db.insert(meetingChunks).values(
            slice.map((chunk, offset) => ({
                meetingId,
                chunkIdx: chunk.chunkIdx,
                startIdx: chunk.startIdx,
                endIdx: chunk.endIdx,
                speakerIds: chunk.speakerIds,
                startMs: chunk.startMs,
                stopMs: chunk.stopMs,
                text: chunk.text,
                tokenEstimate: chunk.tokenEstimate,
                charCount: chunk.charCount,
                embedding: vectors[i + offset],
                embeddingModel: EMBEDDING_MODEL,
            })),
        );
    }

    return {
        chunkCount: chunks.length,
        embedded: vectors.length,
        totalTokens: chunks.reduce((sum, chunk) => sum + chunk.tokenEstimate, 0),
    };
}
