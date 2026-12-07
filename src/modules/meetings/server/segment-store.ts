/**
 * 发言段的读取入口 —— 单一数据源，带降级链。
 *
 * 历史上发言段有三处副本，各自为政：`meetings.segments`（JSON 列）、
 * Stream 的转写 URL、以及后来的 `meeting_segments` 表。页面到底读哪个
 * 取决于当时写了哪段代码，于是出现「发言表有数据、转写页空白」这类漂移。
 *
 * 这里统一成一条降级链，按可信度与稳定性排序：
 *
 *   1. table            —— `meeting_segments`，行级、可索引、可检索（目标形态）
 *   2. transcript_text  —— 自己落库的原文，不依赖外网（新会议一定有）
 *   3. json             —— `meetings.segments`，早期版本写的合并结果
 *   4. transcript_url   —— Stream CDN，可能已过期（仅作最后兜底）
 *
 * 任何一层失败都继续往下走，不抛错；全空就返回空数组，让页面显示空状态。
 */
import { asc, eq } from "drizzle-orm";
import JSONL from "jsonl-parse-stringify";

import { db } from "@/db";
import { meetingSegments } from "@/db/schema";

import {
    buildSpeakerNameMap,
    mergeSegments,
    parseSegments,
    toSegmentRows,
} from "../lib/transcript-segments";
import { StreamTranscriptItem } from "../types";

export type StoredSegment = {
    idx: number;
    speakerId: string;
    speakerName: string;
    startMs: number;
    stopMs: number;
    text: string;
};

export type SegmentSource =
    | "table"
    | "transcript_text"
    | "json"
    | "transcript_url"
    | "none";

export type LoadedSegments = {
    segments: StoredSegment[];
    source: SegmentSource;
};

/** 读取一场会议的全部发言段（已按时间排序、idx 连续）。 */
export async function loadMeetingSegments(meeting: {
    id: string;
    agentId: string;
    segments?: string | null;
    transcriptText?: string | null;
    transcriptUrl?: string | null;
}): Promise<LoadedSegments> {
    const rows = await db
        .select({
            idx: meetingSegments.idx,
            speakerId: meetingSegments.speakerId,
            speakerName: meetingSegments.speakerName,
            startMs: meetingSegments.startMs,
            stopMs: meetingSegments.stopMs,
            text: meetingSegments.text,
        })
        .from(meetingSegments)
        .where(eq(meetingSegments.meetingId, meeting.id))
        .orderBy(asc(meetingSegments.idx));

    if (rows.length > 0) {
        return { segments: rows, source: "table" };
    }

    if (meeting.transcriptText) {
        const fromText = parseTranscriptText(meeting.transcriptText, meeting.agentId);
        if (fromText.length > 0) {
            return { segments: fromText, source: "transcript_text" };
        }
    }

    const legacy = parseSegments(meeting.segments);
    if (legacy.length > 0) {
        return {
            segments: toSegmentRows(legacy).map((row) => ({
                idx: row.idx,
                speakerId: row.speakerId,
                speakerName: row.speakerName,
                startMs: row.startMs,
                stopMs: row.stopMs,
                text: row.text,
            })),
            source: "json",
        };
    }

    if (meeting.transcriptUrl) {
        const text = await fetch(meeting.transcriptUrl)
            .then((res) => (res.ok ? res.text() : ""))
            .catch(() => "");
        const fromUrl = parseTranscriptText(text, meeting.agentId);
        if (fromUrl.length > 0) {
            return { segments: fromUrl, source: "transcript_url" };
        }
    }

    return { segments: [], source: "none" };
}

/** 把 JSONL 原文合并成发言段，并带上发言人名字快照。 */
export function parseTranscriptText(text: string, agentId?: string): StoredSegment[] {
    if (!text.trim()) return [];

    let items: StreamTranscriptItem[];
    try {
        items = JSONL.parse<StreamTranscriptItem>(text);
    } catch {
        return [];
    }
    if (!Array.isArray(items) || items.length === 0) return [];

    const merged = mergeSegments({ stream: items, agentId });
    return toSegmentRows(merged, buildSpeakerNameMap(items));
}
