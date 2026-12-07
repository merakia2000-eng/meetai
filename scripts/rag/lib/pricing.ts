/**
 * OpenAI 单价（USD / 1M tokens），核对于 2026-12-04。
 * 来源：OpenAI 官方定价页。价格会变，做预算前重新核对，别把这里当合同价。
 *
 * 为什么单独抽一个文件：成本模型和评测脚本都要用同一份单价，
 * 分散在脚本里改一处漏一处，算出来的数字就没法互相对照。
 */

export const PRICING = {
    "gpt-4o": { input: 2.5, cachedInput: 1.25, output: 10 },
    "gpt-4o-mini": { input: 0.15, cachedInput: 0.075, output: 0.6 },
    // embedding 没有缓存折扣，也没有输出 token
    "text-embedding-3-small": { input: 0.02, cachedInput: 0.02, output: 0 },
} as const;

export type ModelName = keyof typeof PRICING;

export interface CostInput {
    model: ModelName;
    inputTokens: number;
    outputTokens?: number;
    /**
     * 命中 prompt cache 的输入占比（0~1）。
     * OpenAI 是自动缓存"稳定前缀"，把系统提示 + 转写放最前面就能命中。
     */
    cachedRatio?: number;
}

export interface CostResult {
    usd: number;
    cny: number;
    breakdown: { cachedUsd: number; freshUsd: number; outputUsd: number };
}

const USD_TO_CNY = 7.1;

export function estimateCost({
    model,
    inputTokens,
    outputTokens = 0,
    cachedRatio = 0,
}: CostInput): CostResult {
    const price = PRICING[model];
    const ratio = Math.min(Math.max(cachedRatio, 0), 1);

    const cachedTokens = inputTokens * ratio;
    const freshTokens = inputTokens - cachedTokens;

    const cachedUsd = (cachedTokens / 1_000_000) * price.cachedInput;
    const freshUsd = (freshTokens / 1_000_000) * price.input;
    const outputUsd = (outputTokens / 1_000_000) * price.output;
    const usd = cachedUsd + freshUsd + outputUsd;

    return {
        usd,
        cny: usd * USD_TO_CNY,
        breakdown: { cachedUsd, freshUsd, outputUsd },
    };
}

export function formatUsd(value: number): string {
    if (value === 0) return "$0";
    if (value < 0.001) return `$${value.toFixed(5)}`;
    if (value < 1) return `$${value.toFixed(4)}`;
    return `$${value.toFixed(2)}`;
}

export function formatCny(value: number): string {
    if (value === 0) return "¥0";
    if (value < 0.01) return `¥${value.toFixed(4)}`;
    if (value < 1) return `¥${value.toFixed(3)}`;
    return `¥${value.toFixed(2)}`;
}
