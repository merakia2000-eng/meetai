/**
 * RAG 阶段 0：基线与成本模型。
 *
 * 它回答三个问题：
 * 1. 现在库里的会议数据到底长什么样（有多少场完成、转写/发言段落库了没有）；
 * 2. 一场 30/45/60 分钟的会议，转写大概多少 token；
 * 3. 三种问法（只喂摘要 / 全量转写 / 检索 top-k）每次提问各花多少钱。
 *
 * 不调 OpenAI：token 用离线分词器算，单价用公开价目表，
 * 所以没有 key 也能跑。真实准确率基线需要调模型，见 docs/rag/baseline.md 的待办。
 *
 * 用法：npm run rag:baseline
 */
import "dotenv/config";

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { neon } from "@neondatabase/serverless";

import {
    formatCny,
    formatUsd,
    estimateCost,
    type ModelName,
} from "./lib/pricing";
import { countTokens, renderTranscript } from "./lib/tokens";

const here = dirname(fileURLToPath(import.meta.url));

/** 一次回答的典型长度：带引用、分点，300 token 够用且不啰嗦。 */
const ANSWER_TOKENS = 300;

/** 现有实现固定带最近 5 条历史消息，这就是"上下文丢失"的真实原因。 */
const HISTORY_MESSAGES = 5;

/** 检索方案取 top-8 段，单段约 40~60 字。 */
const TOP_K = 8;

interface FixtureSegment {
    index: number;
    speaker_id: string;
    speaker_name: string;
    text: string;
    start_ts: number;
    stop_ts: number;
}

function loadFixture() {
    const file = join(here, "fixtures", "meeting-review.jsonl");
    const segments = readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as FixtureSegment);

    const durationMs = segments[segments.length - 1].stop_ts;
    const speakerNames = Object.fromEntries(
        segments.map((segment) => [segment.speaker_id, segment.speaker_name]),
    );

    const rendered = renderTranscript(
        segments.map((segment) => ({
            speaker_id: segment.speaker_id,
            text: segment.text,
            start_ts: segment.start_ts,
            stop_ts: segment.stop_ts,
            source: "stream" as const,
        })),
        speakerNames,
    );

    return { segments, durationMs, rendered };
}

async function auditDatabase() {
    const databaseUrl = process.env.DATABASE_URL;

    if (!databaseUrl) {
        return { available: false as const };
    }

    try {
        const sql = neon(databaseUrl);

        const [totals] = (await sql`
            select
                count(*)::int as meetings,
                count(*) filter (where status = 'completed')::int as completed,
                count(*) filter (where summary is not null)::int as with_summary,
                count(*) filter (where segments is not null)::int as with_segments,
                count(*) filter (where transcript_url is not null)::int as with_transcript_url
            from meetings
        `) as Array<{
            meetings: number;
            completed: number;
            with_summary: number;
            with_segments: number;
            with_transcript_url: number;
        }>;

        return { available: true as const, totals };
    } catch (error) {
        return {
            available: false as const,
            error: error instanceof Error ? error.message : String(error),
        };
    }
}

function perMinute(value: number, durationMs: number) {
    return (value / durationMs) * 60_000;
}

function main() {
    const { segments, durationMs, rendered } = loadFixture();
    const minutes = durationMs / 60_000;

    const chars = segments.reduce((sum, segment) => sum + segment.text.length, 0);
    const tokensPerMinute = perMinute(rendered.tokens, durationMs);
    const charsPerMinute = perMinute(chars, durationMs);

    console.log("\n=== 1. 夹具（10 分钟评审会，3 位真人 + 1 个智能体）===");
    console.log(
        [
            `段落 ${segments.length} 条，时长 ${minutes.toFixed(1)} 分钟`,
            `${chars} 字 → ${rendered.tokens} tokens（含引用标签）`,
            `每分钟：${charsPerMinute.toFixed(0)} 字 / ${tokensPerMinute.toFixed(0)} tokens`,
        ].join("\n"),
    );

    const durations = [30, 45, 60];

    // 夹具是"慢速、无打断"的脚本，107 字/分；真实多人会议大约 200 字/分
    // （中文口语 180~240），所以按两种语速各算一遍，别只看乐观值。
    const RATE_SCENARIOS = [
        { label: "夹具语速", charsPerMinute },
        { label: "真实对话", charsPerMinute: 200 },
    ];
    const tokensPerChar = rendered.tokens / chars;

    console.log("\n=== 2. 按语速外推：不同时长会议的转写体量 ===");
    console.table(
        RATE_SCENARIOS.flatMap((scenario) =>
            durations.map((duration) => {
                const charsAtRate = scenario.charsPerMinute * duration;
                const tokensAtRate = charsAtRate * tokensPerChar;

                return {
                    "语速": `${scenario.label}（${Math.round(scenario.charsPerMinute)} 字/分）`,
                    "会议时长": `${duration} 分钟`,
                    "约合字数": Math.round(charsAtRate).toLocaleString(),
                    "转写 tokens": Math.round(tokensAtRate).toLocaleString(),
                    "占 128k 窗口": `${((tokensAtRate / 128_000) * 100).toFixed(1)}%`,
                };
            }),
        ),
    );

    const summaryTokens = 500;
    const historyTokens = 120;
    const retrievalTokens = 2_000;
    // 成本按"真实语速"算，别用夹具的慢语速自我安慰
    const realisticTokens60 = Math.round(200 * 60 * tokensPerChar);

    const strategies = [
        {
            name: "现状：摘要 + 最近 5 条",
            inputTokens: summaryTokens + historyTokens,
            cachedRatio: 0.4,
        },
        {
            name: "全量转写（60 分钟）",
            inputTokens: realisticTokens60 + 800,
            cachedRatio: 0.85,
        },
        {
            name: `检索 top-${TOP_K}（60 分钟会议）`,
            inputTokens: retrievalTokens,
            cachedRatio: 0.6,
        },
    ] satisfies Array<{ name: string; inputTokens: number; cachedRatio: number }>;

    console.log("\n=== 3. 每次提问成本（60 分钟会议，固定前缀可缓存）===");
    const models: ModelName[] = ["gpt-4o", "gpt-4o-mini"];
    console.table(
        strategies.flatMap((strategy) =>
            models.map((model) => {
                const result = estimateCost({
                    model,
                    inputTokens: strategy.inputTokens,
                    outputTokens: ANSWER_TOKENS,
                    cachedRatio: strategy.cachedRatio,
                });

                return {
                    "方案": strategy.name,
                    "模型": model,
                    "输入 tokens": strategy.inputTokens.toLocaleString(),
                    "缓存命中": `${Math.round(strategy.cachedRatio * 100)}%`,
                    "每次": `${formatUsd(result.usd)} / ${formatCny(result.cny)}`,
                    "10 次问答": `${formatUsd(result.usd * 10)} / ${formatCny(result.cny * 10)}`,
                };
            }),
        ),
    );

    const cheap = estimateCost({
        model: "gpt-4o-mini",
        inputTokens: realisticTokens60 + 800,
        outputTokens: ANSWER_TOKENS,
        cachedRatio: 0.85,
    });
    console.log(
        `结论：全量转写 + mini，一问约 ${formatCny(cheap.cny)}；` +
            `按 10 问/场算，一场会议不到 ${formatCny(cheap.cny * 10)}。`,
    );

    console.log("\n=== 4. 向量化一次性成本（text-embedding-3-small）===");
    const embedding = estimateCost({
        model: "text-embedding-3-small",
        inputTokens: realisticTokens60,
    });
    console.log(
        `一场 60 分钟会议约 ${realisticTokens60.toLocaleString()} tokens，` +
            `向量化成本 ${formatUsd(embedding.usd)} / ${formatCny(embedding.cny)}。`,
    );
}

async function reportAudit() {
    const audit = await auditDatabase();

    console.log("\n=== 0. 现有数据审计 ===");
    if (!audit.available) {
        console.log(
            `跳过：数据库不可用（${"error" in audit ? audit.error : "无 DATABASE_URL"}）`,
        );
        return;
    }

    const t = audit.totals;
    console.log(
        [
            `会议 ${t.meetings} 场：completed ${t.completed} / 有摘要 ${t.with_summary} / ` +
                `有结构化发言段 ${t.with_segments} / 有转写地址 ${t.with_transcript_url}`,
            t.completed > 0 && t.with_segments === 0
                ? "注意：已完成会议里没有结构化发言段 —— 它们在落库逻辑上线之前就跑完了，" +
                  "回填需要重新拿到转写文件（CDN 上的旧文件已过期）。"
                : "",
        ]
            .filter(Boolean)
            .join("\n"),
    );
}

reportAudit()
    .then(main)
    .catch((error) => {
        console.error(error);
        process.exit(1);
    });
