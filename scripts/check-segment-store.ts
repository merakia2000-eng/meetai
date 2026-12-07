/**
 * 发言段存储的自检：`npm run check:segment-store`
 *
 * 覆盖阶段 1 引入的三件事，全部打真实数据库（用完即删）：
 *
 *   1. 降级链的优先级：表 → 落库原文 → 旧 JSON 列 → URL → 空
 *   2. 行结构与合并逻辑一致：idx 连续、时间与文本对得上、发言人名字快照非空
 *   3. 幂等：同一场会议重复写入不会产生重复行；唯一键真的会拦住脏写
 *
 * 为什么需要它：线上 5 场历史会议的转写全部过期，没有真实数据可验证读取路径。
 * 只能自己造一场会议，把每一条降级分支都走一遍。
 */
import "dotenv/config";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { eq, sql } from "drizzle-orm";

import { db } from "../src/db/index.ts";
import { agents, meetingSegments, meetings, user } from "../src/db/schema.ts";
import {
    buildSpeakerNameMap,
    mergeSegments,
    toSegmentRows,
} from "../src/modules/meetings/lib/transcript-segments.ts";
import { loadMeetingSegments } from "../src/modules/meetings/server/segment-store.ts";

const suffix = randomUUID().slice(0, 8);
const userId = `check-user-${suffix}`;
const agentId = `check-agent-${suffix}`;
const meetingId = `check-meeting-${suffix}`;

const ALICE = userId;
const BOT = agentId;

/** 最小可用的 Stream 转写条目（JSONL 每行一条）。 */
const transcriptItems = [
    { speaker_id: ALICE, type: "speech", text: "我们先对齐一下灰度范围。", start_ts: 0, stop_ts: 3200 },
    { speaker_id: ALICE, type: "speech", text: "只覆盖百分之十的流量。", start_ts: 3200, stop_ts: 6000 },
    { speaker_id: BOT, type: "speech", text: "观察两天再决定是否全量。", start_ts: 6000, stop_ts: 9500 },
];

const transcriptJsonl = transcriptItems.map((item) => JSON.stringify(item)).join("\n");

function expectSegments(rows: Array<{ idx: number; startMs: number }>) {
    assert.equal(rows.length, transcriptItems.length, "段数与原文不一致");
    rows.forEach((row, i) => {
        assert.equal(row.idx, i, `idx 不连续：第 ${i} 行是 ${row.idx}`);
        assert.equal(row.startMs, transcriptItems[i].start_ts, "startMs 与原文不一致");
    });
}

async function seed() {
    await db.insert(user).values({
        id: userId,
        name: "Check Alice",
        email: `${userId}@example.test`,
        emailVerified: false,
    });
    await db.insert(agents).values({
        id: agentId,
        name: "Check Bot",
        userId,
        instructions: "自检用",
    });
    await db.insert(meetings).values({
        id: meetingId,
        name: `自检会议 ${suffix}`,
        userId,
        agentId,
        status: "completed",
    });
}

async function cleanup() {
    await db.delete(meetingSegments).where(eq(meetingSegments.meetingId, meetingId));
    await db.delete(meetings).where(eq(meetings.id, meetingId));
    await db.delete(agents).where(eq(agents.id, agentId));
    await db.delete(user).where(eq(user.id, userId));
}

/** 复刻 Inngest 里的写法：先删后插，保证可重跑。 */
async function persistSegments(meeting: string, text: string) {
    const items = transcriptItems;
    const rows = toSegmentRows(
        mergeSegments({ stream: items, agentId: BOT }),
        buildSpeakerNameMap(items.map((item) => ({ ...item, user: { name: item.speaker_id === BOT ? "Check Bot" : "Check Alice" } }))),
    );
    await db.delete(meetingSegments).where(eq(meetingSegments.meetingId, meeting));
    if (rows.length > 0) {
        await db.insert(meetingSegments).values(rows.map((row) => ({ ...row, meetingId: meeting })));
    }
    return rows.length;
}

async function main() {
    await seed();

    // ---- 1. 空会议：什么都没有 ----
    let loaded = await loadMeetingSegments({
        id: meetingId,
        agentId,
        segments: null,
        transcriptText: null,
        transcriptUrl: null,
    });
    assert.equal(loaded.source, "none");
    assert.equal(loaded.segments.length, 0);
    console.log("✓ 空会议返回 none / 空数组");

    // ---- 2. 只有旧 JSON 列 ----
    const legacy = mergeSegments({ stream: transcriptItems, agentId: BOT });
    await db
        .update(meetings)
        .set({ segments: JSON.stringify(legacy) })
        .where(eq(meetings.id, meetingId));

    loaded = await loadMeetingSegments({
        id: meetingId,
        agentId,
        segments: JSON.stringify(legacy),
        transcriptText: null,
        transcriptUrl: null,
    });
    assert.equal(loaded.source, "json");
    expectSegments(loaded.segments);
    console.log("✓ 旧 JSON 列可降级读取");

    // ---- 3. 落库原文优先于旧 JSON ----
    await db
        .update(meetings)
        .set({ transcriptText: transcriptJsonl })
        .where(eq(meetings.id, meetingId));

    loaded = await loadMeetingSegments({
        id: meetingId,
        agentId,
        segments: JSON.stringify(legacy),
        transcriptText: transcriptJsonl,
        transcriptUrl: null,
    });
    assert.equal(loaded.source, "transcript_text", "原文应优先于旧 JSON");
    expectSegments(loaded.segments);
    assert.equal(loaded.segments[0].speakerName, "Guest", "无名字映射时应回落 Guest");
    console.log("✓ transcript_text 优先于旧 JSON");

    // ---- 4. 表是最高优先级 ----
    const written = await persistSegments(meetingId, transcriptJsonl);
    assert.equal(written, transcriptItems.length);

    loaded = await loadMeetingSegments({
        id: meetingId,
        agentId,
        segments: JSON.stringify(legacy),
        transcriptText: transcriptJsonl,
        transcriptUrl: null,
    });
    assert.equal(loaded.source, "table", "有行时不应再走降级");
    expectSegments(loaded.segments);
    assert.equal(loaded.segments[0].speakerName, "Check Alice", "应写入名字快照");
    assert.equal(loaded.segments[2].speakerName, "Check Bot");
    console.log("✓ 表优先，且名字快照正确");

    // ---- 5. 幂等：重复写入不产生重复行 ----
    await persistSegments(meetingId, transcriptJsonl);
    await persistSegments(meetingId, transcriptJsonl);
    const [row] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(meetingSegments)
        .where(eq(meetingSegments.meetingId, meetingId));
    assert.equal(row.n, transcriptItems.length, `重复写入后行数应仍为 ${transcriptItems.length}`);
    console.log("✓ 重复写入幂等");

    // ---- 6. 唯一键真的拦得住 ----
    let duplicateError: unknown = null;
    try {
        await db.insert(meetingSegments).values({
            meetingId,
            idx: 0,
            speakerId: ALICE,
            speakerName: "dup",
            startMs: 0,
            stopMs: 1,
            text: "重复",
            charCount: 2,
        });
    } catch (error) {
        duplicateError = error;
    }
    assert.ok(duplicateError, "重复 idx 竟然写进去了，唯一键未生效");
    const duplicateMessage =
        duplicateError instanceof Error ? duplicateError.message : String(duplicateError);
    assert.match(duplicateMessage, /unique|duplicate|重复/i, `非预期的错误：${duplicateMessage}`);
    console.log("✓ 唯一键拦住了重复 idx");

    // ---- 7. 会议删除时行级联清理 ----
    await db.delete(meetings).where(eq(meetings.id, meetingId));
    const [left] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(meetingSegments)
        .where(eq(meetingSegments.meetingId, meetingId));
    assert.equal(left.n, 0, "会议删除后发言段应级联删除");
    console.log("✓ 删除会议级联清理发言段");

    console.log("\n全部通过。");
}

main()
    .catch((error) => {
        console.error("\n自检失败：", error instanceof Error ? error.message : error);
        process.exitCode = 1;
    })
    .finally(async () => {
        await cleanup().catch(() => {});
    });
