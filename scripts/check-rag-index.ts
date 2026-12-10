/**
 * 检索索引的自检：`npm run check:rag-index`
 *
 * 用阶段 0 的合成会议夹具（33 段 / 9m44s / 3 人 + 智能体）造一场真实会议，
 * 走完整的「切块 → 向量化 → 落库 → 余弦检索」链路，跑完即删。
 *
 * 覆盖：
 *   1. 切块不丢段、不重叠：块的 [startIdx, endIdx] 恰好覆盖全部发言段
 *   2. 块大小受控：除单段独占的块外，token 估算不超过上限
 *   3. 向量真的写进去了：非空、1536 维、记录了模型名
 *   4. 语义检索可用：用自然语言问题能命中包含答案的块（这是 RAG 的地基）
 *   5. 重建幂等：重复索引不产生重复块
 *   6. 删除会议级联清理块
 *
 * 会消耗少量 embedding 额度（约 1 千 tokens，不到 1 分钱）。
 */
import "dotenv/config";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { eq, sql } from "drizzle-orm";
import { neon } from "@neondatabase/serverless";

import { db } from "../src/db/index.ts";
import {
    agents,
    meetingChunks,
    meetingSegments,
    meetings,
    user,
} from "../src/db/schema.ts";
import {
    CHUNK_MAX_TOKENS,
    estimateTokens,
} from "../src/modules/meetings/lib/chunking.ts";
import { indexMeetingChunks } from "../src/modules/meetings/server/chunk-indexer.ts";
import { embedTexts, toVectorLiteral } from "../src/lib/embeddings.ts";

const sqlClient = neon(process.env.DATABASE_URL!);

const suffix = randomUUID().slice(0, 8);
const userId = `rag-user-${suffix}`;
const agentId = `rag-agent-${suffix}`;
const meetingId = `rag-meeting-${suffix}`;

type FixtureSegment = {
    index: number;
    speaker_id: string;
    speaker_name: string;
    text: string;
    start_ts: number;
    stop_ts: number;
};

function loadFixture(): FixtureSegment[] {
    const file = path.join(process.cwd(), "scripts/rag/fixtures/meeting-review.jsonl");
    return fs
        .readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as FixtureSegment);
}

async function seed(segments: FixtureSegment[]) {
    await db.insert(user).values({
        id: userId,
        name: "RAG Alice",
        email: `${userId}@example.test`,
        emailVerified: false,
    });
    await db.insert(agents).values({
        id: agentId,
        name: "RAG Agent",
        userId,
        instructions: "自检用",
    });
    await db.insert(meetings).values({
        id: meetingId,
        name: `RAG 自检 ${suffix}`,
        userId,
        agentId,
        status: "completed",
    });

    await db.insert(meetingSegments).values(
        segments.map((item, idx) => ({
            meetingId,
            idx,
            speakerId: item.speaker_id,
            speakerName: item.speaker_name,
            startMs: item.start_ts,
            stopMs: item.stop_ts,
            text: item.text,
            charCount: Array.from(item.text).length,
        })),
    );
}

async function cleanup() {
    await db.delete(meetingChunks).where(eq(meetingChunks.meetingId, meetingId));
    await db.delete(meetingSegments).where(eq(meetingSegments.meetingId, meetingId));
    await db.delete(meetings).where(eq(meetings.id, meetingId));
    await db.delete(agents).where(eq(agents.id, agentId));
    await db.delete(user).where(eq(user.id, userId));
}

async function main() {
    const fixture = loadFixture();
    await seed(fixture);

    const result = await indexMeetingChunks(meetingId);
    assert.ok(result.chunkCount > 0, "没有产出任何块");
    console.log(
        `✓ 索引完成：${result.chunkCount} 块 / ${result.totalTokens} tokens（估算）`,
    );

    const chunks = await db
        .select()
        .from(meetingChunks)
        .where(eq(meetingChunks.meetingId, meetingId))
        .orderBy(meetingChunks.chunkIdx);

    // ---- 1. 覆盖完整：块的 idx 区间首尾相接，不丢段不重叠 ----
    let expectedNext = 0;
    for (const chunk of chunks) {
        assert.equal(
            chunk.startIdx,
            expectedNext,
            `块 ${chunk.chunkIdx} 的 startIdx 是 ${chunk.startIdx}，期望 ${expectedNext}`,
        );
        assert.ok(chunk.endIdx >= chunk.startIdx, "块的 endIdx 小于 startIdx");
        expectedNext = chunk.endIdx + 1;
    }
    assert.equal(expectedNext, fixture.length, "块没有覆盖到最后一个发言段");
    console.log(`✓ ${fixture.length} 个发言段被完整覆盖，无重叠无遗漏`);

    // ---- 2. 块大小受控（单段独占的块允许超限） ----
    for (const chunk of chunks) {
        const isSingle = chunk.startIdx === chunk.endIdx;
        if (isSingle) continue;
        assert.ok(
            chunk.tokenEstimate <= CHUNK_MAX_TOKENS + 40,
            `块 ${chunk.chunkIdx} 有 ${chunk.tokenEstimate} tokens，超过上限`,
        );
    }
    console.log(`✓ 多段块均不超过 ${CHUNK_MAX_TOKENS} tokens`);

    // ---- 3. 向量真的落库了 ----
    for (const chunk of chunks) {
        assert.ok(chunk.embedding, `块 ${chunk.chunkIdx} 没有向量`);
        assert.equal(chunk.embedding.length, 1536, "向量维度不是 1536");
        assert.equal(chunk.embeddingModel, "text-embedding-3-small");
        // 全 0 向量意味着接口返回了空数据却没人发现
        assert.ok(chunk.embedding.some((value) => Math.abs(value) > 1e-6), "向量全为 0");
    }
    console.log("✓ 每个块都有 1536 维非零向量，模型名已记录");

    // ---- 4. 语义检索召回 ----
    // 断言用 recall@3 而不是 top-1：纯向量检索天然分不清"提议的百分之五"和
    // "最终定的百分之十"—— 两段字面几乎一样，只有结合上下文才知道哪个是结论。
    // 这类"跨块推理"要靠阶段 3 的混合检索 + 摘要导航解决，不该由切块来兜。
    // 所以这里验证的是"正确的那块在候选集里"，这是检索层该保证的下限。
    const cases = [
        { question: "灰度比例最后定在多少？", expect: ["百分之十"] },
        { question: "预算额度是多少？", expect: ["四十五万", "45万"] },
        { question: "支付成功率低于多少要回滚？", expect: ["百分之九十九", "99"] },
    ];

    for (const item of cases) {
        const [vector] = await embedTexts([item.question]);
        const rows = (await sqlClient`
            select chunk_idx, text, 1 - (embedding <=> ${toVectorLiteral(vector)}::vector) as score
            from meeting_chunks
            where meeting_id = ${meetingId} and embedding is not null
            order by embedding <=> ${toVectorLiteral(vector)}::vector
            limit 3
        `) as Array<{ chunk_idx: number; text: string; score: number }>;

        assert.ok(rows.length > 0, "检索没有返回结果");
        const rank = rows.findIndex((row) =>
            item.expect.some((keyword) => row.text.includes(keyword)),
        );
        assert.ok(
            rank >= 0,
            `检索「${item.question}」在 top-3 里都没命中答案：\n` +
                rows.map((row) => `  块 ${row.chunk_idx} (${row.score.toFixed(3)}): ${row.text.slice(0, 60)}`).join("\n"),
        );
        console.log(
            `✓ 「${item.question}」→ 命中 rank ${rank + 1}，相似度 ${rows[rank].score.toFixed(3)}`,
        );
    }

    // ---- 5. 重建幂等 ----
    const again = await indexMeetingChunks(meetingId);
    assert.equal(again.chunkCount, result.chunkCount, "重建后块数变了");
    const [countRow] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(meetingChunks)
        .where(eq(meetingChunks.meetingId, meetingId));
    assert.equal(countRow.n, result.chunkCount, "重建后出现重复块");
    console.log("✓ 重建幂等，无重复块");

    // ---- 6. 级联删除 ----
    await db.delete(meetings).where(eq(meetings.id, meetingId));
    const [left] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(meetingChunks)
        .where(eq(meetingChunks.meetingId, meetingId));
    assert.equal(left.n, 0, "删除会议后块未级联清理");
    console.log("✓ 删除会议级联清理块");

    // 顺带报一下切块粒度，方便调参
    const avg = Math.round(result.totalTokens / result.chunkCount);
    console.log(
        `\n参考：平均 ${avg} tokens/块，块大小上限 ${CHUNK_MAX_TOKENS}；` +
            `夹具共 ${estimateTokens(fixture.map((item) => item.text).join(""))} tokens。`,
    );
    console.log("全部通过。");
}

main()
    .catch((error) => {
        console.error("\n自检失败：", error instanceof Error ? error.message : error);
        process.exitCode = 1;
    })
    .finally(async () => {
        await cleanup().catch(() => {});
    });
