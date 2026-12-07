/**
 * 转写文本的 token 计量与渲染。
 *
 * 用 o200k_base（gpt-4o / gpt-4o-mini 的分词器）离线计数，
 * 不调 API 也能把成本算准 —— 否则每次改一次切块策略就要花一次钱验证。
 */
import { getEncoding, type Tiktoken } from "js-tiktoken";

import type { MergedSegment } from "../../../src/modules/meetings/lib/transcript-segments";

let encoder: Tiktoken | null = null;

function tokenizer(): Tiktoken {
    // 懒加载：编码表不小，基线脚本里只在大批量计算时才需要
    encoder ??= getEncoding("o200k_base");
    return encoder;
}

export function countTokens(text: string): number {
    if (!text) return 0;
    return tokenizer().encode(text).length;
}

/** 毫秒 → mm:ss（超过一小时显示 h:mm:ss）。 */
export function formatTimestamp(ms: number): string {
    const totalSeconds = Math.max(0, Math.round(ms / 1000));
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;

    const pad = (value: number) => value.toString().padStart(2, "0");

    return hours > 0
        ? `${hours}:${pad(minutes)}:${pad(seconds)}`
        : `${pad(minutes)}:${pad(seconds)}`;
}

/**
 * 引用标签，形如 `[S12 | 03:42 | Alice]`。
 *
 * 这个前缀有两个作用：
 * 1. 让模型在回答里能精确指回某一段（引用 id 是段落在会议内的序号）；
 * 2. 让引用可校验 —— 服务端拿 segmentId 一查就知道存不存在，
 *    不依赖模型自己复述时间，避免编造时间戳。
 */
export function segmentLabel(
    index: number,
    speaker: string,
    startTs: number,
): string {
    return `[S${index} | ${formatTimestamp(startTs)} | ${speaker}]`;
}

export interface RenderedTranscript {
    text: string;
    tokens: number;
    segmentCount: number;
}

/**
 * 把发言段渲染成"带引用标签的纯文本"，这是喂给模型的主要形态。
 *
 * 不渲染成 JSON：同样的信息，JSON 的括号和字段名要多花 20%~40% 的 token，
 * 而且模型在长 JSON 里定位某一段反而更差。
 */
export function renderTranscript(
    segments: MergedSegment[],
    speakerNames: Record<string, string> = {},
    options: { startIndex?: number } = {},
): RenderedTranscript {
    const startIndex = options.startIndex ?? 0;

    const lines = segments.map((segment, offset) => {
        const index = startIndex + offset;
        const speaker = speakerNames[segment.speaker_id] ?? segment.speaker_id;
        return `${segmentLabel(index, speaker, segment.start_ts)} ${segment.text.trim()}`;
    });

    const text = lines.join("\n");

    return {
        text,
        tokens: countTokens(text),
        segmentCount: segments.length,
    };
}
