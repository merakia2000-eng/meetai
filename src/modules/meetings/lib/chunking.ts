/**
 * 切块：把逐条发言合并成"语义完整、可追溯到具体发言"的检索单元。
 *
 * 三条硬约束决定了它不能按固定字符切：
 *
 * 1. **不能切断一句话**。发言段本身是转写的自然边界，切块必须整段进出，
 *    否则引用会指向半句话，用户点开 chip 看到的是残缺内容。
 * 2. **要能回答"谁说的"**。所以块内保留发言人序列，并记录 `startIdx / endIdx`
 *    指回 `meeting_segments`，引用才能落到某一句。
 * 3. **要能回答"什么时候说的"**。块内保留起止毫秒，渲染时转成 `mm:ss`。
 *
 * 断点策略（软硬结合）：
 * - 硬：超过 `maxTokens` 或超过 `maxSpanMs` 必须断；
 * - 软：已经积累到 `minSplitTokens` 时，遇到**换人**就断 —— 话题切换通常发生在
 *   换人处，比按字数硬切更贴近语义边界。
 */
import { EMBEDDING_DIMENSIONS } from "@/lib/embedding-config";

/** 块内累计的 token 上限（估算值）。500 是检索粒度与上下文完整度的折中。 */
export const CHUNK_MAX_TOKENS = 500;

/**
 * 单块跨越的最大时长。
 *
 * 这个值不能拍脑袋定小：正常对话语速约 200 字/分，500 tokens ≈ 500 字 ≈ 2.5 分钟，
 * 所以 60 秒的上限会让时长先于 token 触发，把块压到 100 tokens 左右 ——
 * 实测 33 段的会议被切成 11 块，检索时块内上下文太薄。
 * 设成 3 分钟，让 token 上限成为主要约束，时长只负责拦住长篇独白。
 */
export const CHUNK_MAX_SPAN_MS = 180_000;

/** 允许在换人处断句的最低积累量，避免碎成一地问答。 */
export const CHUNK_MIN_SPLIT_TOKENS = 200;

export type ChunkableSegment = {
    idx: number;
    speakerId: string;
    speakerName: string;
    startMs: number;
    stopMs: number;
    text: string;
};

export type Chunk = {
    chunkIdx: number;
    startIdx: number;
    endIdx: number;
    /** 块内出现过的发言人（去重、按首次出现排序） */
    speakerIds: string[];
    startMs: number;
    stopMs: number;
    /** 渲染后的可读文本，带 `[mm:ss] 名字:` 前缀，直接喂给模型与 embedding */
    text: string;
    tokenEstimate: number;
    charCount: number;
};

/**
 * 估算 token 数（不调 API、不加载分词表）。
 *
 * 中日韩字符按 1 token/字，其余按 4 字符/token。实测与 o200k_base 的偏差在 ±15% 内，
 * 对"切块阈值"这种用途完全够用。**成本核算不要用它** —— 那里必须用 API 返回的
 * `usage.prompt_tokens`，否则对不上账。
 */
export function estimateTokens(text: string): number {
    let cjk = 0;
    let other = 0;
    for (const char of text) {
        if (/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/.test(char)) {
            cjk += 1;
        } else {
            other += 1;
        }
    }
    return Math.ceil(cjk + other / 4);
}

/** 毫秒偏移 → `mm:ss` / `hh:mm:ss`。 */
export function formatClock(ms: number): string {
    const total = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (n: number) => String(n).padStart(2, "0");
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function renderLine(segment: ChunkableSegment) {
    return `[${formatClock(segment.startMs)}] ${segment.speakerName}: ${segment.text.trim()}`;
}

/**
 * 把发言段合并成块。
 *
 * 不丢段：单段自身超过上限时，它独占一块（宁可块偏大，也不能把一句话劈开）。
 */
export function buildChunks(
    segments: ChunkableSegment[],
    options: {
        maxTokens?: number;
        maxSpanMs?: number;
        minSplitTokens?: number;
    } = {},
): Chunk[] {
    const maxTokens = options.maxTokens ?? CHUNK_MAX_TOKENS;
    const maxSpanMs = options.maxSpanMs ?? CHUNK_MAX_SPAN_MS;
    const minSplitTokens = options.minSplitTokens ?? CHUNK_MIN_SPLIT_TOKENS;

    const chunks: Chunk[] = [];
    let current: ChunkableSegment[] = [];

    const flush = () => {
        if (current.length === 0) return;
        const lines = current.map(renderLine);
        const text = lines.join("\n");
        chunks.push({
            chunkIdx: chunks.length,
            startIdx: current[0].idx,
            endIdx: current[current.length - 1].idx,
            speakerIds: [...new Set(current.map((item) => item.speakerId))],
            startMs: current[0].startMs,
            stopMs: current[current.length - 1].stopMs,
            text,
            tokenEstimate: estimateTokens(text),
            charCount: Array.from(text).length,
        });
        current = [];
    };

    for (const segment of segments) {
        if (!segment.text.trim()) continue;

        if (current.length > 0) {
            const head = current[0];
            const tokensSoFar = estimateTokens(current.map(renderLine).join("\n"));
            const nextTokens = estimateTokens(renderLine(segment));
            const spanMs = segment.stopMs - head.startMs;
            const speakerChanged = segment.speakerId !== current[current.length - 1].speakerId;

            const overTokens = tokensSoFar + nextTokens > maxTokens;
            const overSpan = spanMs > maxSpanMs;
            // 软断点：换人且已积累够多，视为话题边界
            const softBreak = speakerChanged && tokensSoFar >= minSplitTokens;

            if (overTokens || overSpan || softBreak) {
                flush();
            }
        }

        current.push(segment);
    }

    flush();
    return chunks;
}

/**
 * 向量化用的输入：去掉行首的 `[mm:ss]` 时间戳，保留发言人。
 *
 * 时间戳对语义没有贡献，反而会稀释相似度（同一句话在 12 分和 45 分说的应该一样近）；
 * 发言人名字要留，因为"Alice 承诺了什么"这类问题依赖它。
 * 展示与喂模型仍然用带时间戳的 `text`。
 */
export function toEmbeddingInput(chunkText: string): string {
    return chunkText
        .split("\n")
        .map((line) => line.replace(/^\[\d{1,2}:\d{2}(?::\d{2})?\]\s*/, ""))
        .join("\n");
}

/**
 * 向量维度的自检：写库前确认返回的向量与 schema 声明的维度一致。
 *
 * 换模型（例如换成 3072 维的 text-embedding-3-large）却忘了改 schema 时，
 * 这里会立刻报错，而不是等 pgvector 抛出难懂的 `expected 1536 dimensions`。
 */
export function assertEmbeddingDimensions(vectors: number[][]) {
    for (const vector of vectors) {
        if (vector.length !== EMBEDDING_DIMENSIONS) {
            throw new Error(
                `embedding 维度不符：期望 ${EMBEDDING_DIMENSIONS}，实际 ${vector.length}。` +
                    `换模型时请同步修改 src/lib/embedding-config.ts 与 schema 的 vector 列。`,
            );
        }
    }
}
