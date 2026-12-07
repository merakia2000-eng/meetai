/**
 * 发言段回填：`npm run rag:backfill`
 *
 * 把历史会议已有的数据补进 `meeting_segments` 行表。三条来源，按可信度取：
 *
 *   1. `meetings.transcript_text` —— 已落库的原文，最可靠，重新合并一遍
 *   2. `meetings.segments`       —— 早期版本写的合并结果 JSON，直接拆行
 *   3. `meetings.transcript_url` —— Stream CDN，可能已过期（会明确报出来）
 *
 * 幂等：每场会议先清空自己的行再写入，重复跑结果一致。
 * 只读 + 只补数据，不改业务字段（`transcript_text` 仅在从 URL 成功取回时补写）。
 *
 * 用法：
 *   npm run rag:backfill            # 实际写入
 *   npm run rag:backfill -- --dry   # 只报告会做什么
 */
import "dotenv/config";

import { eq, sql } from "drizzle-orm";

import { db } from "../../src/db/index.ts";
import { meetingSegments, meetings } from "../../src/db/schema.ts";
import {
    buildSpeakerNameMap,
    mergeSegments,
    parseSegments,
    toSegmentRows,
} from "../../src/modules/meetings/lib/transcript-segments.ts";
import JSONL from "jsonl-parse-stringify";
import type { StreamTranscriptItem } from "../../src/modules/meetings/types.ts";

const dryRun = process.argv.includes("--dry");

type Report = {
    meeting: string;
    name: string;
    action: string;
    rows: number;
};

async function countRows(meetingId: string) {
    const [row] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(meetingSegments)
        .where(eq(meetingSegments.meetingId, meetingId));
    return row?.n ?? 0;
}

async function writeRows(
    meetingId: string,
    rows: ReturnType<typeof toSegmentRows>,
) {
    if (dryRun) return;
    await db
        .delete(meetingSegments)
        .where(eq(meetingSegments.meetingId, meetingId));
    if (rows.length > 0) {
        await db
            .insert(meetingSegments)
            .values(rows.map((row) => ({ ...row, meetingId })));
    }
}

async function main() {
    const all = await db
        .select({
            id: meetings.id,
            name: meetings.name,
            status: meetings.status,
            agentId: meetings.agentId,
            segments: meetings.segments,
            transcriptText: meetings.transcriptText,
            transcriptUrl: meetings.transcriptUrl,
        })
        .from(meetings);

    console.log(`会议 ${all.length} 场${dryRun ? "（dry-run，不写库）" : ""}\n`);
    const report: Report[] = [];

    for (const meeting of all) {
        const existing = await countRows(meeting.id);
        const label = `${meeting.name.slice(0, 20)} [${meeting.id.slice(0, 8)}]`;

        if (existing > 0) {
            report.push({
                meeting: meeting.id,
                name: label,
                action: "跳过（表里已有行）",
                rows: existing,
            });
            continue;
        }

        // 1. 落库原文
        if (meeting.transcriptText) {
            const items = JSONL.parse<StreamTranscriptItem>(meeting.transcriptText);
            const rows = toSegmentRows(
                mergeSegments({ stream: items, agentId: meeting.agentId }),
                buildSpeakerNameMap(items),
            );
            await writeRows(meeting.id, rows);
            report.push({
                meeting: meeting.id,
                name: label,
                action: "来自 transcript_text",
                rows: rows.length,
            });
            continue;
        }

        // 2. 旧 JSON 列
        const legacy = parseSegments(meeting.segments);
        if (legacy.length > 0) {
            const rows = toSegmentRows(legacy);
            await writeRows(meeting.id, rows);
            report.push({
                meeting: meeting.id,
                name: label,
                action: "来自 segments JSON（无发言人名字快照）",
                rows: rows.length,
            });
            continue;
        }

        // 3. Stream CDN
        if (meeting.transcriptUrl) {
            const text = await fetch(meeting.transcriptUrl)
                .then((res) => (res.ok ? res.text() : ""))
                .catch(() => "");

            if (!text.trim()) {
                report.push({
                    meeting: meeting.id,
                    name: label,
                    action: "✗ 转写已失效，无法回填（需重新开会生成）",
                    rows: 0,
                });
                continue;
            }

            const items = JSONL.parse<StreamTranscriptItem>(text);
            const rows = toSegmentRows(
                mergeSegments({ stream: items, agentId: meeting.agentId }),
                buildSpeakerNameMap(items),
            );
            if (!dryRun) {
                await db
                    .update(meetings)
                    .set({ transcriptText: text, transcriptFetchedAt: new Date() })
                    .where(eq(meetings.id, meeting.id));
            }
            await writeRows(meeting.id, rows);
            report.push({
                meeting: meeting.id,
                name: label,
                action: "来自 transcript_url（已顺带落库原文）",
                rows: rows.length,
            });
            continue;
        }

        report.push({
            meeting: meeting.id,
            name: label,
            action: "无任何转写来源",
            rows: 0,
        });
    }

    console.table(report.map(({ name, action, rows }) => ({ 会议: name, 处理: action, 行数: rows })));

    const filled = report.filter((item) => item.rows > 0).length;
    const failed = report.filter((item) => item.action.startsWith("✗")).length;
    console.log(
        `\n完成：${filled} 场有发言段，${failed} 场因转写失效无法回填，` +
            `共 ${report.reduce((sum, item) => sum + item.rows, 0)} 行。`,
    );
    if (dryRun) console.log("--dry：未写入数据库。");
}

main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
});
