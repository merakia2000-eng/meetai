/**
 * 混合检索：把一个问题变成一组「带发言人、带时间戳、可以引用」的会议片段。
 *
 * 为什么不能只用向量：阶段 2 的自检里有个实证——问「灰度比例最后定在多少」，
 * 会上先提「百分之五」、后定「百分之十」，两段字面几乎一样，纯向量把「百分之五」
 * 排在第一。模型看到的是「百分之五」在下、结论在上，很容易答错。向量擅长
 * 「语义相近」，但分不清「提议 / 结论 / 否定」，也抓不住人名、型号、具体数字。
 *
 * 所以这里做三件事：
 *
 * 1. **向量 ∪ 关键词**。向量负责语义召回；关键词分支专门兜「字面必须命中」的东西：
 *    英文名、型号、API 名、数字。两个分支各自排序后在 JS 里融合，
 *    同一个块被两边同时命中时得分叠加——这通常是最可信的候选。
 * 2. **邻居扩展**。命中的块前后各拉一块：会议里答案常常「结论在这一块、
 *    前提在上一块」，只给孤立的一块，模型会因为缺前因而答得含糊。
 * 3. **预算裁剪 + 降级**。按 token 预算从高分往低分装；装不下就丢掉最低分的块。
 *    整场转写本来就短（≤20k tokens，约 1.5 小时会议）时直接全量注入，
 *    检索对短会议是净损失——既多一次 embedding 调用，又可能漏掉上下文。
 *
 * 这里只负责「拿到什么上下文」，不负责「怎么组织答案」。结构化引用在下一阶段。
 */
import { and, asc, eq, ilike, inArray, or, sql } from "drizzle-orm";

import { db } from "@/db";
import { meetingChunks } from "@/db/schema";
import { embedTexts, toVectorLiteral } from "@/lib/embeddings";

import { formatClock } from "../lib/chunking";

/* ------------------------------------------------------------------ *
 * 策略常量
 * ------------------------------------------------------------------ */

/**
 * 转写总量低于这个值时不做检索，直接全量注入。
 *
 * 依据：阶段 0 实测一小时真实语速会议约 13k tokens，占 128k 窗口 10.4%。
 * 全量注入一问约 ¥0.01（gpt-4o-mini + 前缀缓存），比检索更准也更省事。
 * 检索的价值在「两小时以上的会」和「跨会议搜索」，不是单场短会。
 */
export const FULL_INJECTION_MAX_TOKENS = 20_000;

/**
 * 检索置信度低时，能把多少 token 的转写全量塞进去兜底。
 *
 * 问题问得含糊（「你觉得怎么样」）时，向量和关键词都给不出分明的排序，
 * 这时候硬塞 top-6 块反而可能整段跑偏，不如把整场转写交给模型自己找。
 * 上限设 40k：mini 处理 40k tokens 输入约 ¥0.045，仍然可接受。
 */
export const FULL_INJECTION_HARD_CAP_TOKENS = 40_000;

/** 检索模式下注入上下文的 token 预算（约 12 块）。 */
export const RETRIEVAL_TOKEN_BUDGET = 6_000;

/** 向量分支取多少条候选。取 20 是因为一场会议才 26 块左右，基本等于全捞回来再排序。 */
export const VECTOR_TOP_K = 20;

/** 关键词分支取多少条。 */
export const KEYWORD_TOP_K = 10;

/**
 * 硬词命中时给的关键词分。只作为「命中 / 没命中」的标志，
 * 不再直接参与加权 —— 见下面 KEYWORD_BONUS 的说明。
 */
const HARD_TOKEN_SCORE = 1;

/**
 * 关键词命中的加分上限。
 *
 * 这里原来写的是「0.7×余弦 + 0.3×硬词分」的加权求和，被评测数据否掉了：
 * 硬词命中固定给 0.85，融合后贡献 0.3×0.85 = 0.255，而实测余弦只在
 * 0.24~0.45 这个窄区间（同一场会议的块彼此都很像，区分度本来就低）。
 * 结果是一场会上问「为什么最后选 10% 而不是 5%」，某个碰巧出现「10」
 * 的排期块（cos 0.244）靠 0.4259 的总分压过真正的答案块（cos 0.338），
 * 把答案挤到第 2 名 —— 混合检索因此在 @1 上输给了纯向量。
 *
 * 根因是两个分支的分数尺度不可比：余弦的可用区间只有 0.2 宽，硬词却是 0~1。
 * 改成「向量分 + 小额 bonus」后，关键词只负责在同分附近做 tie-break，
 * 不足以推翻 0.06 以上的余弦差距 —— 这正是它该有的分量：
 * 字面命中说明「这块提到了这个东西」，但不说明「这块回答了这个问题」。
 */
const KEYWORD_BONUS = 0.06;

/** 邻居块继承父块的分数比例（略低于父块，保证排序上仍在附近）。 */
const NEIGHBOR_SCORE_FACTOR = 0.85;

/** 拿前几名去做邻居扩展。扩得太多会把预算吃光。 */
const EXPAND_SEED_COUNT = 5;

/**
 * 最高分低于此值视为「没检索到什么」，触发全量兜底。
 *
 * 0.28 对应「余弦相似度 ~0.28 且关键词没命中」——因为融合分现在就是
 * 「余弦 + 0~0.06」，不再打 0.7 折。旧版阈值 0.20 在乘以 0.7 后
 * 等价于余弦 0.286，这里保持同一含义，避免改融合模型时行为漂移。
 *
 * text-embedding-3-small 上同话题中文段落的余弦通常在 0.30~0.50，
 * 无关内容在 0.05~0.15，所以只有明显没有相关内容时才会触发。
 * 等阶段 6 有真实长会数据再校准。
 *
 * 实测提醒（别指望这个阈值判断「会议里有没有答案」）：
 * 评测集里 3 道「会议里根本没有」的负样本，top1 分数是 0.34 / 0.36 / 0.47，
 * 全部高于阈值。原因很直接 —— 一场 5 块的短会上，每块都包含会议的大半内容，
 * 任何问题都能找到一个余弦不低的块。「这块语义相关」和「这场会回答了这个
 * 问题」是两件事，后者只能由模型看着转写判断。所以拒答逻辑放在 prompt 里
 * （「转写没提到就直说」），这里的阈值只用来触发全量兜底，不做拒答依据。
 */
export const LOW_CONFIDENCE_SCORE = 0.28;

/* ------------------------------------------------------------------ *
 * 类型
 * ------------------------------------------------------------------ */

export type RetrievedChunk = {
    chunkIdx: number;
    startIdx: number;
    endIdx: number;
    startMs: number;
    stopMs: number;
    speakerIds: string[];
    text: string;
    tokenEstimate: number;
    /** 融合后的最终得分（邻居块为父块分数 × 0.85） */
    score: number;
    /** 余弦相似度；0 表示没有走到向量分支 */
    vectorScore: number;
    /** 关键词分支得分；0 表示没有命中 */
    keywordScore: number;
    via: "vector" | "keyword" | "both" | "neighbor";
};

export type RetrievalResult = {
    /**
     * full  = 整场转写都在下面（短会议或低置信度兜底）
     * hybrid = 只放了检索出的相关片段
     * empty = 这场会议没有可检索内容（转写过期 / 从未产生）
     */
    strategy: "full" | "hybrid" | "empty";
    chunks: RetrievedChunk[];
    /** 直接拼进 prompt 的文本；空字符串表示没有可用转写 */
    contextText: string;
    /** 上下文占用的 token（估算） */
    tokenEstimate: number;
    /** 会议总块数与总 token（用于日志与调试） */
    meetingChunkCount: number;
    meetingTokenEstimate: number;
    stats: {
        vectorHits: number;
        keywordHits: number;
        merged: number;
        neighbors: number;
        /** 因预算被裁掉的块数 */
        dropped: number;
        topScore: number;
        lowConfidence: boolean;
    };
};

const CHUNK_COLUMNS = {
    chunkIdx: meetingChunks.chunkIdx,
    startIdx: meetingChunks.startIdx,
    endIdx: meetingChunks.endIdx,
    startMs: meetingChunks.startMs,
    stopMs: meetingChunks.stopMs,
    speakerIds: meetingChunks.speakerIds,
    text: meetingChunks.text,
    tokenEstimate: meetingChunks.tokenEstimate,
};

/* ------------------------------------------------------------------ *
 * 关键词抽取
 * ------------------------------------------------------------------ */

/**
 * 从问题里抽出「必须字面命中」的词。
 *
 * 只抽两类，都是向量模型容易糊掉的东西：
 * - 拉丁字母开头：人名（Alice）、产品/技术名（Redis、Stream）、型号（P99、v2.1）
 * - 数字：阈值（99、800）、比例（30）、金额（45）
 *
 * 中文词不抽：没有分词器时，字面相似度（pg_trgm）实测会把无关块排到前面，
 * 原因见下方 hardTokenSearch 上方的记录。中文语义交给向量分支。
 */
export function extractHardTokens(query: string): string[] {
    const tokens = new Set<string>();

    for (const match of query.matchAll(/[A-Za-z][A-Za-z0-9._+#-]{1,}/g)) {
        const token = match[0];
        // 两字母的小写词基本是单位或虚词（ms、ok、vs），当子串匹配只会命中
        // items / systems 这类无关词。缩写（AI、UI）和带数字的型号（P99）保留。
        if (token.length < 3 && !/[A-Z0-9]/.test(token)) continue;
        tokens.add(token);
    }

    for (const match of query.matchAll(/\d+(?:\.\d+)?/g)) {
        if (match[0].length >= 2) tokens.add(match[0]);
    }

    return [...tokens].slice(0, 8);
}

/* ------------------------------------------------------------------ *
 * 各分支
 * ------------------------------------------------------------------ */

async function loadMeetingStats(meetingId: string) {
    const [row] = await db
        .select({
            chunkCount: sql<number>`count(*)::int`,
            totalTokens: sql<number>`coalesce(sum(${meetingChunks.tokenEstimate}), 0)::int`,
        })
        .from(meetingChunks)
        .where(eq(meetingChunks.meetingId, meetingId));

    return {
        chunkCount: row?.chunkCount ?? 0,
        totalTokens: row?.totalTokens ?? 0,
    };
}

async function loadAllChunks(meetingId: string): Promise<RetrievedChunk[]> {
    const rows = await db
        .select(CHUNK_COLUMNS)
        .from(meetingChunks)
        .where(eq(meetingChunks.meetingId, meetingId))
        .orderBy(asc(meetingChunks.chunkIdx));

    return rows.map((row) => ({
        ...row,
        score: 1,
        vectorScore: 1,
        keywordScore: 0,
        via: "vector" as const,
    }));
}

async function vectorSearch(meetingId: string, queryVector: number[]) {
    const literal = toVectorLiteral(queryVector);

    const rows = await db
        .select({
            ...CHUNK_COLUMNS,
            distance: sql<number>`${meetingChunks.embedding} <=> ${literal}::vector`,
        })
        .from(meetingChunks)
        .where(
            and(
                eq(meetingChunks.meetingId, meetingId),
                sql`${meetingChunks.embedding} is not null`,
            ),
        )
        .orderBy(sql`${meetingChunks.embedding} <=> ${literal}::vector`)
        .limit(VECTOR_TOP_K);

    return rows.map((row) => ({ ...row, score: 1 - Number(row.distance) }));
}

/**
 * trigram 分支：**已经放弃**，这里留个记录，免得以后有人重新踩一遍。
 *
 * 一开始用 pg_trgm 的 `word_similarity(问题, 块文本)` 兜中文关键词，实测不可用：
 * 用真实会议文本试「灰度比例最后定的是多少？观察多久？」，讲灰度的那块得 0.118，
 * 完全无关的移动端排期那块得 0.148 —— 因为 word_similarity 按「最相似的子串」
 * 归一化，长块里偶然命中的两个常用字就能拿高分。中文没有分词器时，
 * 字面相似度这条路只会引入噪声，不如让向量分支独自负责语义。
 *
 * 关键词分支因此收缩成单一职责：只兜「必须字面命中」的标识符与数字。
 */

/** 硬词分支：块文本里只要出现这些字面，就算强命中。 */
async function hardTokenSearch(meetingId: string, tokens: string[]) {
    if (tokens.length === 0) return [];

    const rows = await db
        .select(CHUNK_COLUMNS)
        .from(meetingChunks)
        .where(
            and(
                eq(meetingChunks.meetingId, meetingId),
                // token 都做过过滤，不含 % 与 _，可以直接当子串用
                or(...tokens.map((token) => ilike(meetingChunks.text, `%${token}%`))),
            ),
        )
        .orderBy(asc(meetingChunks.chunkIdx))
        .limit(KEYWORD_TOP_K);

    return rows.map((row) => ({ ...row, score: HARD_TOKEN_SCORE }));
}

/* ------------------------------------------------------------------ *
 * 融合
 * ------------------------------------------------------------------ */

/** 某个分支捞回来的候选：块本身 + 该分支给出的分数（还没融合）。 */
type BranchHit = Omit<RetrievedChunk, "via" | "score" | "vectorScore" | "keywordScore"> & {
    score: number;
};

type Candidate = Omit<RetrievedChunk, "via">;

/**
 * 两个分支合并成一张表，按块序号去重：向量分定序，关键词命中做小额加分。
 *
 * 不用 RRF 的原因：块数只有几十，RRF 的 1/(60+rank) 会把「明显更相关」
 * 和「勉强沾边」压成几乎一样的分数，反而失去排序分辨力。
 *
 * 也不用「0.7/0.3 加权」：两个分支的分数尺度差一个数量级
 * （余弦 0.24~0.45，硬词 0/1），加权等价于让关键词主导排序。
 * 现在的形式可以直读：「0.42 分」= 语义余弦 0.42，且没命中硬词；
 * 「0.48 分」= 余弦 0.42 + 命中了 P99 这类标识符。
 */
function mergeCandidates(vectorHits: BranchHit[], keywordHits: BranchHit[]) {
    const table = new Map<number, Candidate>();

    for (const hit of vectorHits) {
        // 余弦相似度可能为负（方向相反），这里截到 0：负相关不该被当成"有点相关"
        const vectorScore = Math.max(0, hit.score);
        table.set(hit.chunkIdx, {
            chunkIdx: hit.chunkIdx,
            startIdx: hit.startIdx,
            endIdx: hit.endIdx,
            startMs: hit.startMs,
            stopMs: hit.stopMs,
            speakerIds: hit.speakerIds,
            text: hit.text,
            tokenEstimate: hit.tokenEstimate,
            vectorScore,
            keywordScore: 0,
            score: vectorScore,
        });
    }

    for (const hit of keywordHits) {
        const existing = table.get(hit.chunkIdx);
        const keywordScore = Math.max(0, hit.score);

        if (existing) {
            existing.keywordScore = Math.max(existing.keywordScore, keywordScore);
            existing.score =
                existing.vectorScore + (existing.keywordScore > 0 ? KEYWORD_BONUS : 0);
        } else {
            // 只在关键词分支出现、向量 top-k 都没捞到的块：语义上与问题无关，
            // 只给 bonus 本身的分值，让它排在所有向量候选之后，作为兜底保留。
            table.set(hit.chunkIdx, {
                chunkIdx: hit.chunkIdx,
                startIdx: hit.startIdx,
                endIdx: hit.endIdx,
                startMs: hit.startMs,
                stopMs: hit.stopMs,
                speakerIds: hit.speakerIds,
                text: hit.text,
                tokenEstimate: hit.tokenEstimate,
                vectorScore: 0,
                keywordScore,
                score: KEYWORD_BONUS,
            });
        }
    }

    return [...table.values()].map<RetrievedChunk>((item) => ({
        ...item,
        via:
            item.vectorScore > 0 && item.keywordScore > 0
                ? "both"
                : item.vectorScore > 0
                  ? "vector"
                  : "keyword",
    }));
}

/** 拉取命中块的前后各一块，补齐前因后果。 */
async function expandNeighbors(
    meetingId: string,
    seeds: RetrievedChunk[],
    known: Set<number>,
) {
    const wanted = new Set<number>();
    for (const seed of seeds) {
        if (seed.chunkIdx > 0) wanted.add(seed.chunkIdx - 1);
        wanted.add(seed.chunkIdx + 1);
    }
    for (const idx of known) wanted.delete(idx);

    if (wanted.size === 0) return [];

    const rows = await db
        .select(CHUNK_COLUMNS)
        .from(meetingChunks)
        .where(
            and(
                eq(meetingChunks.meetingId, meetingId),
                inArray(meetingChunks.chunkIdx, [...wanted]),
            ),
        );

    return rows.map<RetrievedChunk>((row) => {
        const parent = seeds.find(
            (seed) => Math.abs(seed.chunkIdx - row.chunkIdx) === 1,
        );
        return {
            ...row,
            score: (parent?.score ?? 0.1) * NEIGHBOR_SCORE_FACTOR,
            vectorScore: 0,
            keywordScore: 0,
            via: "neighbor",
        };
    });
}

/** 按 token 预算从高分到低分装，装不下的丢掉（会计入 stats.dropped）。 */
function applyBudget(candidates: RetrievedChunk[], budget: number) {
    const sorted = [...candidates].sort(
        (a, b) => b.score - a.score || a.chunkIdx - b.chunkIdx,
    );

    const kept: RetrievedChunk[] = [];
    let used = 0;
    for (const item of sorted) {
        if (used + item.tokenEstimate > budget && kept.length > 0) continue;
        kept.push(item);
        used += item.tokenEstimate;
    }

    return {
        kept: kept.sort((a, b) => a.chunkIdx - b.chunkIdx),
        dropped: sorted.length - kept.length,
        used,
    };
}

function renderContext(
    chunks: RetrievedChunk[],
    strategy: "full" | "hybrid",
    meetingChunkCount: number,
) {
    const header =
        strategy === "full"
            ? `以下是这场会议的完整转写（共 ${chunks.length} 个片段，已按时间顺序）。`
            : `以下是这场会议中与提问最相关的 ${chunks.length} 个片段` +
              `（全会有 ${meetingChunkCount} 个片段，其余未展示，已按时间顺序）。`;

    const body = chunks
        .map(
            (chunk) =>
                `【片段 #${chunk.chunkIdx} | ${formatClock(chunk.startMs)}–${formatClock(
                    chunk.stopMs,
                )}】\n${chunk.text}`,
        )
        .join("\n\n");

    return `${header}\n\n${body}`;
}

/* ------------------------------------------------------------------ *
 * 对外入口
 * ------------------------------------------------------------------ */

/**
 * 只做检索，不做策略选择与预算裁剪 —— 评测脚本用它来量排序质量。
 * 返回按分数降序排列的候选（含邻居块）。
 */
export async function searchChunksHybrid(options: {
    meetingId: string;
    query: string;
}): Promise<RetrievedChunk[]> {
    const tokens = extractHardTokens(options.query);
    const [queryVector] = await embedTexts([options.query]);

    const [vectorHits, hardHits] = await Promise.all([
        vectorSearch(options.meetingId, queryVector),
        hardTokenSearch(options.meetingId, tokens),
    ]);

    const merged = mergeCandidates(vectorHits, hardHits);
    const ranked = merged.sort(
        (a, b) => b.score - a.score || a.chunkIdx - b.chunkIdx,
    );

    // 关键词分支的两种命中方式对同一个块可能重复计分，这里已经用 max 合过了
    if (ranked.length === 0) return [];

    const neighbors = await expandNeighbors(
        options.meetingId,
        ranked.slice(0, EXPAND_SEED_COUNT),
        new Set(ranked.map((item) => item.chunkIdx)),
    );

    return [...ranked, ...neighbors].sort(
        (a, b) => b.score - a.score || a.chunkIdx - b.chunkIdx,
    );
}

/**
 * Ask AI 的上下文入口。
 *
 * 三级策略，从便宜到贵：
 * 1. 没有块（转写过期 / 从未产生）→ empty，调用方只拿纪要回答，行为与旧版一致；
 * 2. 转写总量 ≤ 20k tokens → 全量注入，最准也最省事；
 * 3. 否则混合检索 + 预算裁剪；若最高分过低（问题太含糊），放宽到 40k 兜底。
 *
 * embedding 调用失败会抛出，由调用方决定降级方式 —— 这里是"检索挂了"，
 * 不是"会议没内容"，两者不该混为一谈。
 */
export async function retrieveMeetingContext(options: {
    meetingId: string;
    query: string;
    tokenBudget?: number;
    /**
     * 覆盖"短会议直接全量注入"的阈值。
     *
     * 生产不用传。评测需要它：夹具只有 1k tokens，不覆盖就会一直走全量分支，
     * 检索层永远测不到。阶段 6 的「全量 vs 检索」对比也靠它跑同一场会议。
     */
    fullInjectionMaxTokens?: number;
}): Promise<RetrievalResult> {
    const { meetingId, query } = options;
    const tokenBudget = options.tokenBudget ?? RETRIEVAL_TOKEN_BUDGET;
    const fullInjectionMaxTokens =
        options.fullInjectionMaxTokens ?? FULL_INJECTION_MAX_TOKENS;
    const stats = await loadMeetingStats(meetingId);

    if (stats.chunkCount === 0) {
        return {
            strategy: "empty",
            chunks: [],
            contextText: "",
            tokenEstimate: 0,
            meetingChunkCount: 0,
            meetingTokenEstimate: 0,
            stats: {
                vectorHits: 0,
                keywordHits: 0,
                merged: 0,
                neighbors: 0,
                dropped: 0,
                topScore: 0,
                lowConfidence: false,
            },
        };
    }

    if (stats.totalTokens <= fullInjectionMaxTokens) {
        const chunks = await loadAllChunks(meetingId);
        return {
            strategy: "full",
            chunks,
            contextText: renderContext(chunks, "full", chunks.length),
            tokenEstimate: stats.totalTokens,
            meetingChunkCount: stats.chunkCount,
            meetingTokenEstimate: stats.totalTokens,
            stats: {
                vectorHits: 0,
                keywordHits: 0,
                merged: 0,
                neighbors: 0,
                dropped: 0,
                topScore: 1,
                lowConfidence: false,
            },
        };
    }

    const tokens = extractHardTokens(query);
    const [queryVector] = await embedTexts([query]);

    const [vectorHits, hardHits] = await Promise.all([
        vectorSearch(meetingId, queryVector),
        hardTokenSearch(meetingId, tokens),
    ]);

    const merged = mergeCandidates(vectorHits, hardHits);
    const ranked = merged.sort(
        (a, b) => b.score - a.score || a.chunkIdx - b.chunkIdx,
    );

    const topScore = ranked[0]?.score ?? 0;
    const lowConfidence = topScore < LOW_CONFIDENCE_SCORE;

    const seeds = ranked.slice(0, EXPAND_SEED_COUNT);
    const neighbors = await expandNeighbors(
        meetingId,
        seeds,
        new Set(ranked.map((item) => item.chunkIdx)),
    );

    const budget =
        lowConfidence && stats.totalTokens <= FULL_INJECTION_HARD_CAP_TOKENS
            ? Math.max(tokenBudget, stats.totalTokens)
            : tokenBudget;

    const { kept, dropped } = applyBudget([...ranked, ...neighbors], budget);

    return {
        strategy: "hybrid",
        chunks: kept,
        contextText: renderContext(kept, "hybrid", stats.chunkCount),
        tokenEstimate: kept.reduce((sum, chunk) => sum + chunk.tokenEstimate, 0),
        meetingChunkCount: stats.chunkCount,
        meetingTokenEstimate: stats.totalTokens,
        stats: {
            vectorHits: vectorHits.length,
            keywordHits: hardHits.length,
            merged: merged.length,
            neighbors: neighbors.length,
            dropped,
            topScore: Number(topScore.toFixed(3)),
            lowConfidence,
        },
    };
}
