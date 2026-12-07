/**
 * 结构化发言段的合并与聚合。
 *
 * 数据来源有两路：
 * 1. `stream`   —— Stream 的通话转写文件（JSONL），每段自带 `speaker_id`，
 *                  这是"谁说了什么"的权威来源。
 * 2. `realtime` —— OpenAI Realtime 会话里智能体自己的发言（输入转写事件）。
 *                  它主要用于兜底：万一智能体音频没有被 Stream 单独转写，
 *                  智能体的发言仍然能在发言表里出现。
 *
 * 本文件只做纯计算，不碰数据库 / 网络，方便复用与推理。
 */

export type SegmentSource = "stream" | "realtime";

export type SpeakerSegment = {
    speaker_id: string;
    type?: string;
    text: string;
    start_ts: number;
    stop_ts: number;
};

export type MergedSegment = {
    speaker_id: string;
    text: string;
    start_ts: number;
    stop_ts: number;
    source: SegmentSource;
};

export type SpeakerInfo = {
    name: string;
    image?: string | null;
    isAgent?: boolean;
};

export type SpeakerStat = {
    speakerId: string;
    name: string;
    image: string | null;
    isAgent: boolean;
    segmentCount: number;
    totalMs: number;
    firstAt: number;
    lastAt: number;
    /** 占全部发言时长的比例，0~1 */
    share: number;
};

/** 实时转写里常见的"没有说话"占位符，不应进入发言表。 */
const NO_SPEECH_PATTERNS = [
    /^\(?\s*no speech\s*\)?\.?$/i,
    /^\(?\s*silence\s*\)?\.?$/i,
    /^\(?\s*inaudible\s*\)?\.?$/i,
    /^\[?\s*(silence|no speech|inaudible)\s*\]?\.?$/i,
];

function isNoSpeechText(text: string) {
    const trimmed = text.trim();
    if (trimmed.length < 2) return true;
    return NO_SPEECH_PATTERNS.some((pattern) => pattern.test(trimmed));
}

/**
 * 归一化文本用于"是否同一句话"的比较。
 *
 * 标点和空白全部去掉，而不是把空白压成一个空格 —— 中文里
 * "好的，我来补充" 与 "好的 我来补充" 必须归一化到同一个串才能判重。
 * 中日韩标点也显式列出，不依赖引擎对 \p{P} 的支持程度。
 */
export function normalizeText(text: string) {
    return text
        .toLowerCase()
        .replace(/[\p{P}\p{S}]/gu, "")
        .replace(/[，。、！？；：“”‘’（）《》「」【】…—～·]/g, "")
        .replace(/\s+/g, "")
        .trim();
}

function isBlank(text: string) {
    return normalizeText(text).length === 0;
}

/** 两段文本是否"基本是同一句话"（互为子串，容忍转写/实时两路的细微差异）。 */
function isSameUtterance(a: string, b: string) {
    const left = normalizeText(a);
    const right = normalizeText(b);
    if (!left || !right) return false;
    if (left === right) return true;
    const [shorter, longer] = left.length <= right.length ? [left, right] : [right, left];
    // 太短的文本容易误判（"好" / "好的"），要求有一定长度再谈包含关系。
    return shorter.length >= 4 && longer.includes(shorter);
}

const DEDUPE_WINDOW_MS = 3000;

/**
 * 两段发言在时间上是否"挨得够近，可能是同一句"。
 *
 * 必须对任意前后关系都成立：实时的 start/stop 和 Stream 的区间经常是错开的，
 * 不能只用"谁先谁后"来算间隔，否则一句话会被算两次。
 */
function overlaps(a: MergedSegment, b: MergedSegment) {
    // 真正重叠
    const intersects = a.start_ts <= b.stop_ts && b.start_ts <= a.stop_ts;
    if (intersects) return true;

    // 不重叠时，取"一个的结束"到"另一个的开始"的空隙
    const gap =
        a.stop_ts < b.start_ts ? b.start_ts - a.stop_ts : a.start_ts - b.stop_ts;
    return gap <= DEDUPE_WINDOW_MS;
}

function toMs(value: number) {
    return Number.isFinite(value) ? value : 0;
}

/**
 * 合并两路发言段。
 *
 * 规则：
 * - Stream 段是基准，全部保留（它带 speaker_id，是权威归属）。
 * - 实时段只有在**没有**与之对应的 Stream 段时才补进来，避免智能体的话被算两次。
 * - 空文本、"没有声音"占位符、以及过短的段一律丢弃。
 */
export function mergeSegments({
    stream,
    realtime = [],
    agentId,
}: {
    stream: SpeakerSegment[];
    realtime?: SpeakerSegment[];
    /** AI 智能体的用户 id；实时段必然属于它。 */
    agentId?: string;
}): MergedSegment[] {
    const base: MergedSegment[] = stream
        .filter((item) => !!item?.text && !isBlank(item.text) && !isNoSpeechText(item.text))
        .map((item) => ({
            speaker_id: item.speaker_id,
            text: item.text,
            start_ts: toMs(item.start_ts),
            stop_ts: toMs(item.stop_ts),
            source: "stream" as const,
        }));

    const extras: MergedSegment[] = realtime
        .filter((item) => !!item?.text && !isBlank(item.text) && !isNoSpeechText(item.text))
        .map((item) => ({
            speaker_id: item.speaker_id ?? agentId ?? "agent",
            text: item.text,
            start_ts: toMs(item.start_ts),
            stop_ts: toMs(item.stop_ts),
            source: "realtime" as const,
        }))
        .filter(
            (candidate) =>
                !base.some(
                    (existing) =>
                        overlaps(existing, candidate) &&
                        isSameUtterance(existing.text, candidate.text),
                ),
        );

    return [...base, ...extras].sort((a, b) => a.start_ts - b.start_ts);
}

/**
 * 按发言人聚合出发言表。
 *
 * `speakers` 以 speaker_id 为键，缺失的身份回退为 "Guest"，
 * 绝不因为查不到人就丢掉一段发言或让页面报错。
 */
export function summarizeSpeakers(
    segments: MergedSegment[],
    speakers?: Record<string, SpeakerInfo>,
): SpeakerStat[] {
    const bySpeaker = new Map<string, SpeakerStat>();

    for (const segment of segments) {
        const duration = Math.max(0, segment.stop_ts - segment.start_ts);
        const known = speakers?.[segment.speaker_id];

        const existing = bySpeaker.get(segment.speaker_id);
        if (existing) {
            existing.segmentCount += 1;
            existing.totalMs += duration;
            existing.firstAt = Math.min(existing.firstAt, segment.start_ts);
            existing.lastAt = Math.max(existing.lastAt, segment.start_ts);
            continue;
        }

        bySpeaker.set(segment.speaker_id, {
            speakerId: segment.speaker_id,
            name: known?.name?.trim() || "Guest",
            image: known?.image ?? null,
            isAgent: known?.isAgent ?? false,
            segmentCount: 1,
            totalMs: duration,
            firstAt: segment.start_ts,
            lastAt: segment.start_ts,
            share: 0,
        });
    }

    const stats = [...bySpeaker.values()];
    const totalMs = stats.reduce((sum, stat) => sum + stat.totalMs, 0);
    const totalSegments = stats.reduce((sum, stat) => sum + stat.segmentCount, 0);

    for (const stat of stats) {
        stat.share = totalMs > 0 ? stat.totalMs / totalMs : 1 / (stats.length || 1);
        // 时长为 0 的发言人（例如只有一次超短应答）用条数占比兜底，
        // 免得进度条全是 0 看起来像没说过话。
        if (totalMs === 0 && totalSegments > 0) {
            stat.share = stat.segmentCount / totalSegments;
        }
    }

    return stats.sort((a, b) => b.totalMs - a.totalMs || b.segmentCount - a.segmentCount);
}

/** 宽容地把数据库里的 JSON 文本解析回发言段。 */
export function parseSegments(value: string | null | undefined): MergedSegment[] {
    if (!value) return [];

    try {
        const parsed = JSON.parse(value);
        if (!Array.isArray(parsed)) return [];

        return parsed
            .filter(
                (item): item is MergedSegment =>
                    !!item && typeof item.speaker_id === "string" && typeof item.text === "string",
            )
            .map<MergedSegment>((item) => ({
                speaker_id: item.speaker_id,
                text: item.text,
                start_ts: toMs(Number(item.start_ts)),
                stop_ts: toMs(Number(item.stop_ts)),
                source: item.source === "realtime" ? "realtime" : "stream",
            }))
            .sort((a, b) => a.start_ts - b.start_ts);
    } catch {
        return [];
    }
}

export function serializeSegments(segments: MergedSegment[]) {
    return JSON.stringify(segments);
}

/**
 * 发言段落库前的行结构。
 *
 * 与 `meeting_segments` 表的列一一对应；放在这里而不是散在 Inngest 步骤里，
 * 是为了让「怎么切段」这件事只有一个实现，回填脚本与写入路径共用。
 */
export type SegmentRow = {
    idx: number;
    speakerId: string;
    speakerName: string;
    startMs: number;
    stopMs: number;
    text: string;
    charCount: number;
};

/** 从带发言人的转写里提取 speaker_id → 名字，供落库时做快照。 */
export function buildSpeakerNameMap(
    items: Array<{ speaker_id: string; user?: { name?: string | null } | null }>,
): Record<string, string> {
    const map: Record<string, string> = {};
    for (const item of items) {
        if (!item?.speaker_id) continue;
        const name = item.user?.name?.trim();
        if (name && !map[item.speaker_id]) {
            map[item.speaker_id] = name;
        }
    }
    return map;
}

/**
 * 把合并后的发言段转成待插入的行。
 *
 * `idx` 就是数组下标 —— 前端引用 chip 与检索结果都用它定位，
 * 因此必须和 `(meeting_id, idx)` 唯一键一样稳定：只要合并逻辑不变，重跑结果一致。
 */
export function toSegmentRows(
    segments: MergedSegment[],
    names: Record<string, string> = {},
): SegmentRow[] {
    return segments.map((segment, idx) => ({
        idx,
        speakerId: segment.speaker_id,
        speakerName: names[segment.speaker_id]?.trim() || "Guest",
        startMs: Math.max(0, Math.round(segment.start_ts)),
        stopMs: Math.max(0, Math.round(segment.stop_ts)),
        text: segment.text,
        charCount: Array.from(segment.text).length,
    }));
}

/** 读回来时还原成合并段结构，让 summarizeSpeakers / 检索逻辑无需区分来源。 */
export function segmentRowsToMerged(
    rows: Array<{
        speakerId: string;
        text: string;
        startMs: number;
        stopMs: number;
    }>,
): MergedSegment[] {
    return rows.map((row) => ({
        speaker_id: row.speakerId,
        text: row.text,
        start_ts: row.startMs,
        stop_ts: row.stopMs,
        source: "stream" as const,
    }));
}
