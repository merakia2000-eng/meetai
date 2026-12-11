/**
 * 检索质量评测：`npm run rag:eval`
 *
 * 用 20 条人工标注的评测题（`docs/rag/eval-set.jsonl`）量检索层的好坏 ——
 * 不是"感觉答得不错"，而是「正确答案所在的块，排在第几名」。
 *
 * 指标口径：
 * - **rank**：按融合分数排序后，第一个包含 `must_cite` 发言段的块的位置。
 *   题目标注的是发言段序号（0~32），块记的是 `[startIdx, endIdx]` 区间，
 *   所以一个块覆盖多段，命中即算命中。
 * - **hybrid@k / vector@k**：top-k 里有没有答案块。两个口径分别跑，
 *   用来回答"混合检索到底比纯向量强在哪、强多少"。
 * - 夹具只有 5 个块，@3 很容易全中，所以主指标看 **@1** —— 在只有一块预算时，
 *   排序对不对才是检索层的真实能力。
 *
 * 会消耗约 25 次 embedding 调用（< 1 分钱），跑完清理自己造的数据。
 */
import "dotenv/config";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { eq } from "drizzle-orm";
import { neon } from "@neondatabase/serverless";

import { db } from "../../src/db/index.ts";
import {
    agents,
    meetingChunks,
    meetingSegments,
    meetings,
    user,
} from "../../src/db/schema.ts";
import {
    LOW_CONFIDENCE_SCORE,
    retrieveMeetingContext,
    searchChunksHybrid,
} from "../../src/modules/meetings/server/retrieval.ts";
import { indexMeetingChunks } from "../../src/modules/meetings/server/chunk-indexer.ts";
import { embedTexts, toVectorLiteral } from "../../src/lib/embeddings.ts";

const sqlClient = neon(process.env.DATABASE_URL!);

const suffix = randomUUID().slice(0, 8);
const userId = `eval-user-${suffix}`;
const agentId = `eval-agent-${suffix}`;
const meetingId = `eval-meeting-${suffix}`;

type FixtureSegment = {
    index: number;
    speaker_id: string;
    speaker_name: string;
    text: string;
    start_ts: number;
    stop_ts: number;
};

type EvalItem = {
    id: string;
    type: string;
    question: string;
    expect: { must_cite: number[]; any?: string[]; all?: string[] };
    notes?: string;
};

type ChunkSpan = { chunkIdx: number; startIdx: number; endIdx: number };

function loadJsonl<T>(relative: string): T[] {
    const file = path.join(process.cwd(), relative);
    return fs
        .readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as T);
}

async function seed(segments: FixtureSegment[]) {
    await db.insert(user).values({
        id: userId,
        name: "Eval Alice",
        email: `${userId}@example.test`,
        emailVerified: false,
    });
    await db.insert(agents).values({
        id: agentId,
        name: "Eval Agent",
        userId,
        instructions: "评测用",
    });
    await db.insert(meetings).values({
        id: meetingId,
        name: `RAG 评测 ${suffix}`,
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

/** 第一个覆盖任一 must_cite 段的块排第几（1-based，0 表示没找到）。 */
function firstHitRank(chunks: ChunkSpan[], mustCite: number[]) {
    const index = chunks.findIndex((chunk) =>
        mustCite.some((cite) => cite >= chunk.startIdx && cite <= chunk.endIdx),
    );
    return index < 0 ? 0 : index + 1;
}

async function vectorOnlyRank(question: string, mustCite: number[], topK: number) {
    const [vector] = await embedTexts([question]);
    const literal = toVectorLiteral(vector);
    const rows = (await sqlClient`
        select chunk_idx, start_idx, end_idx
        from meeting_chunks
        where meeting_id = ${meetingId} and embedding is not null
        order by embedding <=> ${literal}::vector
        limit ${topK}
    `) as Array<{ chunk_idx: number; start_idx: number; end_idx: number }>;

    return firstHitRank(
        rows.map((row) => ({
            chunkIdx: row.chunk_idx,
            startIdx: row.start_idx,
            endIdx: row.end_idx,
        })),
        mustCite,
    );
}

async function main() {
    const fixture = loadJsonl<FixtureSegment>("scripts/rag/fixtures/meeting-review.jsonl");
    const items = loadJsonl<EvalItem>("docs/rag/eval-set.jsonl");

    // 预检：embedding 调不通时给一句人话，而不是让 20 道题各自超时一次
    try {
        await embedTexts(["预检"]);
    } catch (error) {
        throw new Error(
            `OpenAI embedding 不可达，评测无法进行：${
                error instanceof Error ? error.message : String(error)
            }\n` +
                "常见原因：代理/网络中断、OPENAI_API_KEY 失效。恢复后重跑 npm run rag:eval。",
        );
    }

    await seed(fixture);
    const indexed = await indexMeetingChunks(meetingId);
    console.log(
        `夹具已索引：${indexed.chunkCount} 块 / ${indexed.totalTokens} tokens ` +
            `（${fixture.length} 个发言段）\n`,
    );

    // 短会议走全量注入：这条分支必须优先于检索，否则等于白花一次 embedding
    const sanity = await retrieveMeetingContext({
        meetingId,
        query: "灰度比例最后定的是多少？",
    });
    console.log(
        `策略判定：${sanity.strategy}（${sanity.meetingTokenEstimate} tokens ` +
            `< 全量阈值 20000）→ 应当为 full\n`,
    );

    const rows: Array<{
        题号: string;
        类型: string;
        问题: string;
        "hybrid@1": string;
        "hybrid@3": string;
        "vector@1": string;
        "vector@3": string;
        关键词贡献: string;
    }> = [];

    const agg = {
        hybrid1: 0,
        hybrid3: 0,
        vector1: 0,
        vector3: 0,
        keywordHelp: 0,
        missed: [] as string[],
        /** 正向题（标注了答案位置）的题数 —— @k 的分母 */
        positive: 0,
        /** 负样本：会议里根本没有答案，正确行为是「检索不到」 */
        negatives: 0,
        /** 负样本里 top1 分数低于置信阈值的（可以据此拒答） */
        negativeRejected: 0,
    };

    for (const item of items) {
        const hybrid = await searchChunksHybrid({
            meetingId,
            query: item.question,
        });

        // 负样本：`must_cite` 为空表示「这题会议里没有答案」。
        // 用 @1/@3 去评价它是错的 —— 它压根没有正确答案块可以命中，
        // 正确的判据是「top1 分数够不够低」，也就是模型能不能据此拒答。
        if (item.expect.must_cite.length === 0) {
            agg.negatives += 1;
            const top1 = hybrid[0]?.score ?? 0;
            const rejected = top1 < LOW_CONFIDENCE_SCORE;
            if (rejected) agg.negativeRejected += 1;
            rows.push({
                题号: item.id,
                类型: item.type,
                问题: item.question.length > 22 ? `${item.question.slice(0, 22)}…` : item.question,
                "hybrid@1": "—",
                "hybrid@3": "—",
                "vector@1": "—",
                "vector@3": "—",
                关键词贡献: rejected ? `top1 ${top1.toFixed(2)} ✓可拒答` : `top1 ${top1.toFixed(2)} 偏高`,
            });
            continue;
        }

        agg.positive += 1;
        const vectorRank = await vectorOnlyRank(item.question, item.expect.must_cite, 5);
        const hybridRank = firstHitRank(hybrid, item.expect.must_cite);
        if (hybridRank === 1) agg.hybrid1 += 1;
        if (hybridRank > 0 && hybridRank <= 3) agg.hybrid3 += 1;
        if (vectorRank === 1) agg.vector1 += 1;
        if (vectorRank > 0 && vectorRank <= 3) agg.vector3 += 1;
        if (hybridRank === 0) agg.missed.push(item.id);

        const hitChunk = hybrid.find((chunk) =>
            item.expect.must_cite.some(
                (cite) => cite >= chunk.startIdx && cite <= chunk.endIdx,
            ),
        );
        const keywordUsed = hitChunk ? hitChunk.keywordScore > 0 : false;
        if (keywordUsed) agg.keywordHelp += 1;

        rows.push({
            题号: item.id,
            类型: item.type,
            问题: item.question.length > 22 ? `${item.question.slice(0, 22)}…` : item.question,
            "hybrid@1": hybridRank === 1 ? "✓" : hybridRank > 0 ? `#${hybridRank}` : "✗",
            "hybrid@3": hybridRank > 0 && hybridRank <= 3 ? "✓" : "✗",
            "vector@1": vectorRank === 1 ? "✓" : vectorRank > 0 ? `#${vectorRank}` : "✗",
            "vector@3": vectorRank > 0 && vectorRank <= 3 ? "✓" : "✗",
            关键词贡献: keywordUsed ? "有" : "—",
        });
    }

    console.table(rows);

    const pct = (n: number, d: number) => (d === 0 ? "—" : `${((n / d) * 100).toFixed(0)}%`);
    const p = agg.positive;
    console.log(
        `\n正向题 ${p} 题（有标注答案位置，@k 的分母）：\n` +
            `  hybrid@1 ${agg.hybrid1}/${p} (${pct(agg.hybrid1, p)})  ` +
            `hybrid@3 ${agg.hybrid3}/${p} (${pct(agg.hybrid3, p)})\n` +
            `  vector@1 ${agg.vector1}/${p} (${pct(agg.vector1, p)})  ` +
            `vector@3 ${agg.vector3}/${p} (${pct(agg.vector3, p)})\n` +
            `  关键词分支参与命中：${agg.keywordHelp} 题\n` +
            `  hybrid 未进前 3：${agg.missed.length === 0 ? "无" : agg.missed.join(", ")}\n\n` +
            `负样本 ${agg.negatives} 题（会议里没有答案，正确行为是检索不到）：\n` +
            `  top1 低于 ${LOW_CONFIDENCE_SCORE} 可拒答：` +
            `${agg.negativeRejected}/${agg.negatives}`,
    );

    if (sanity.strategy !== "full") {
        throw new Error(`短会议没有走全量注入，实际策略为 ${sanity.strategy}`);
    }

    // 无块的会议必须返回 empty，调用方据此退化成"只拿纪要回答"
    const empty = await retrieveMeetingContext({
        meetingId: `no-such-meeting-${suffix}`,
        query: "随便问问",
    });
    if (empty.strategy !== "empty" || empty.contextText !== "") {
        throw new Error("无内容会议没有返回 empty");
    }
    console.log("✓ 无发言段的会议返回 empty，不会抛错也不会塞空字符串进 prompt");
}

main()
    .catch((error) => {
        console.error("\n评测失败：", error instanceof Error ? error.message : error);
        process.exitCode = 1;
    })
    .finally(async () => {
        await cleanup().catch(() => {});
    });
