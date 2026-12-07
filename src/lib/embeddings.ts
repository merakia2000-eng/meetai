/**
 * 批量向量化。
 *
 * 三个细节决定了它能不能在生产里跑稳：
 * - **分批**：一次 64 条，避免单请求过大被限流，也避免一次失败全部重来。
 * - **按 index 归位**：接口返回顺序不保证与输入一致，必须按 `index` 排回来，
 *   否则向量与文本会错位 —— 这种错位不会报错，只会让检索结果莫名其妙。
 * - **重试**：429 与 5xx 退避重试；4xx 的其它错误（例如模型没开权限）直接抛，
 *   重试没有意义，只会把失败拖长。
 */
import OpenAI from "openai";

import {
    EMBEDDING_BATCH_SIZE,
    EMBEDDING_MODEL,
} from "@/lib/embedding-config";

const openaiApiKey = (process.env.OPENAI_API_KEY ?? "").trim();

let client: OpenAI | null = null;

function getClient() {
    if (!client) {
        client = new OpenAI({ apiKey: openaiApiKey });
    }
    return client;
}

function sleep(ms: number) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryable(error: unknown) {
    const status = (error as { status?: number } | null)?.status;
    return status === 429 || (typeof status === "number" && status >= 500);
}

async function embedBatch(texts: string[], attempt = 1): Promise<number[][]> {
    try {
        const response = await getClient().embeddings.create({
            model: EMBEDDING_MODEL,
            input: texts,
        });

        return [...response.data]
            .sort((a, b) => a.index - b.index)
            .map((item) => item.embedding as number[]);
    } catch (error) {
        if (attempt < 3 && isRetryable(error)) {
            await sleep(500 * 2 ** (attempt - 1));
            return embedBatch(texts, attempt + 1);
        }
        throw error;
    }
}

/** 把一批文本向量化；返回顺序与输入严格一致。 */
export async function embedTexts(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];

    const vectors: number[][] = [];
    for (let i = 0; i < texts.length; i += EMBEDDING_BATCH_SIZE) {
        const batch = texts.slice(i, i + EMBEDDING_BATCH_SIZE);
        vectors.push(...(await embedBatch(batch)));
    }
    return vectors;
}

/**
 * pgvector 的文本字面量：`[0.1,0.2,...]`。
 *
 * 走原生 SQL 时必须用它；走 Drizzle 的列类型则直接传数组即可。
 * 之所以留这个函数，是因为批量写入上万条时原生 SQL 比 ORM 快一个数量级。
 */
export function toVectorLiteral(vector: number[]) {
    return `[${vector.join(",")}]`;
}
