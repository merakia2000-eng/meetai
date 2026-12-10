/**
 * Embedding 相关的常量（不引入任何依赖）。
 *
 * 单独成文件的原因：`src/db/schema.ts` 需要 `EMBEDDING_DIMENSIONS` 来声明
 * `vector(1536)` 列，而 drizzle-kit 生成迁移时会加载 schema —— 如果常量写在
 * 带 OpenAI SDK 的文件里，每次生成迁移都要连带打包一遍 SDK。
 */

/** 当前使用的向量模型。换模型意味着换维度，必须同时改 `EMBEDDING_DIMENSIONS` 并重跑全量向量化。 */
export const EMBEDDING_MODEL = "text-embedding-3-small";

/** text-embedding-3-small 的默认维度。 */
export const EMBEDDING_DIMENSIONS = 1536;

/** 单次请求最多带多少条文本。64 条 × 500 tokens 远低于 8192 的单条上限与批量上限。 */
export const EMBEDDING_BATCH_SIZE = 64;
