/**
 * 检索索引回填：`npm run rag:index`
 *
 * 对每场"有发言段但还没有块"的会议执行切块 + 向量化。
 *
 * 为什么需要单独一条命令：Inngest 里的 `index-chunks` 只在会议处理流程里跑，
 * 阶段 1 之前产生的会议、以及 embedding 失败过的会议，都只能靠这个补。
 *
 * 幂等：`indexMeetingChunks` 内部先删后插，重复执行结果一致。
 *
 * 用法：
 *   npm run rag:index                 # 补齐所有缺块的会议
 *   npm run rag:index -- --force      # 全部重建（换模型后必须用这个）
 *   npm run rag:index -- --dry        # 只报告，不调用 embedding
 */
import "dotenv/config";

import { eq, sql } from "drizzle-orm";

import { db } from "../../src/db/index.ts";
import { meetingChunks, meetingSegments, meetings } from "../../src/db/schema.ts";
import { buildChunks } from "../../src/modules/meetings/lib/chunking.ts";
import {
    indexMeetingChunks,
    loadChunkableSegments,
} from "../../src/modules/meetings/server/chunk-indexer.ts";

const force = process.argv.includes("--force");
const dryRun = process.argv.includes("--dry");

async function main() {
    const all = await db
        .select({ id: meetings.id, name: meetings.name, status: meetings.status })
        .from(meetings)
        .orderBy(meetings.createdAt);

    console.log(
        `会议 ${all.length} 场${dryRun ? "（dry-run，不调用 embedding）" : ""}` +
            `${force ? "，强制重建" : ""}\n`,
    );

    const rows: Array<Record<string, string | number>> = [];
    let totalChunks = 0;
    let totalTokens = 0;
    let called = 0;

    for (const meeting of all) {
        const [segmentCount] = await db
            .select({ n: sql<number>`count(*)::int` })
            .from(meetingSegments)
            .where(eq(meetingSegments.meetingId, meeting.id));

        const [chunkCount] = await db
            .select({ n: sql<number>`count(*)::int` })
            .from(meetingChunks)
            .where(eq(meetingChunks.meetingId, meeting.id));

        const label = `${meeting.name.slice(0, 18)} [${meeting.id.slice(0, 8)}]`;

        if (segmentCount.n === 0) {
            rows.push({ 会议: label, 处理: "跳过（无发言段）", 块: 0, tokens: 0 });
            continue;
        }

        if (chunkCount.n > 0 && !force) {
            rows.push({ 会议: label, 处理: "跳过（已有块）", 块: chunkCount.n, tokens: 0 });
            continue;
        }

        if (dryRun) {
            const segments = await loadChunkableSegments(meeting.id);
            const chunks = buildChunks(segments);
            const tokens = chunks.reduce((sum, chunk) => sum + chunk.tokenEstimate, 0);
            rows.push({
                会议: label,
                处理: "将切块",
                块: chunks.length,
                tokens,
            });
            totalChunks += chunks.length;
            totalTokens += tokens;
            continue;
        }

        const result = await indexMeetingChunks(meeting.id);
        called += 1;
        totalChunks += result.chunkCount;
        totalTokens += result.totalTokens;
        rows.push({
            会议: label,
            处理: chunkCount.n > 0 ? "已重建" : "已索引",
            块: result.chunkCount,
            tokens: result.totalTokens,
        });
    }

    console.table(rows);
    console.log(
        `\n合计 ${totalChunks} 块 / ${totalTokens.toLocaleString()} tokens（估算），` +
            `实际调用 embedding ${called} 次会议。`,
    );
    if (dryRun) console.log("--dry：未调用 embedding，未写库。");
}

main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
});
