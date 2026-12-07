# RAG 阶段 1：可检索的数据层

日期：2026-12-07　分支：`54-rag-index`

## 为什么先做这一层

阶段 0 的基线审计发现两件事，都比"上不上向量库"更急：

1. **Stream CDN 上的转写文件会过期**。库里 5 场会议，2 场有 `transcript_url`，
   现在全部取回 `NoSuchKey`。也就是说：只存 URL 等于把唯一的原始内容寄托在别人的
   存储策略上，过期后**永久不可恢复** —— 那场会议再也没有转写、没有发言表、
   没有可检索内容。
2. **发言段只有一坨 JSON**（`meetings.segments`），渲染发言表够用，
   但没法建索引、没法按时间窗过滤、更没法做向量检索。

所以这一层不碰检索算法，只解决"数据在不在、能不能按行查"。

## 做了什么

### 1. 转写原文落库

`meetings` 新增两列：

| 列 | 用途 |
| --- | --- |
| `transcript_text` | Stream 的 JSONL 全量原文（1 小时会议约 40KB） |
| `transcript_fetched_at` | 取回时间，用来判断这份原文有多旧 |

写入点在 Inngest 的 `save-transcript-text` 步骤，**紧跟在下载之后、任何模型调用之前**。
这样即使后面摘要失败、额度耗尽、OpenAI 挂掉，原文也已经安全落地，可以随时重跑。

### 2. `meeting_segments` 行表

| 列 | 说明 |
| --- | --- |
| `idx` | 在合并后发言序列里的序号，从 0 开始。引用 chip、检索结果都用它定位 |
| `speaker_id` / `speaker_name` | 前者用于关联用户/智能体，后者是**写入时的名字快照** |
| `start_ms` / `stop_ms` | 相对会议开始的毫秒偏移 |
| `text` / `char_count` | 发言文本与字符数（CJK 下字符数≈token 数的量级参考） |

索引：

- `unique (meeting_id, idx)` —— 幂等的支点。重跑向量化/回填不会写重复行。
- `(meeting_id, start_ms)` —— 按时间窗取上下文（"往前 2 分钟说了什么"）。

**为什么 `speaker_name` 要快照**：用户后来改名，历史会议里的归属不该跟着变。
读取时仍然优先查实时名字（改名后页面上跟着变），查不到才回落到快照 —— 两边都兼顾。

### 3. 读取收敛成一条降级链

新增 `src/modules/meetings/server/segment-store.ts`，`getTranscript` 与 `getSpeakerStats`
都改走它，不再各自去 fetch Stream：

| 优先级 | 来源 | 说明 |
| --- | --- | --- |
| 1 | `meeting_segments` 表 | 目标形态，可索引可检索 |
| 2 | `meetings.transcript_text` | 自己落库的原文，重新合并一遍，不依赖外网 |
| 3 | `meetings.segments` JSON | 早期版本写的合并结果，直接拆行 |
| 4 | `meetings.transcript_url` | Stream CDN，可能已过期，仅最后兜底 |
| 5 | 空 | 返回空数组，页面显示空状态 |

顺带修掉一个显示问题：以前查不到发言人会显示 `Unknown`，现在回落到快照名或 `Guest`。

### 4. 迁移从 `db:push` 换成迁移文件

- `drizzle/0000_init.sql`：**改动前**用当前 schema 生成的基线（7 张表）。
- `drizzle/0001_meeting_segments.sql`：本次增量（建表 + 两个新列 + 索引 + 外键）。
- `scripts/db/migrate.ts`（`npm run db:migrate`）：带**基线认领**。

基线认领是必须的：这个库的历史表是 `db:push` 建的，没有迁移账本。
直接 `drizzle-kit migrate` 会把 `0000_init` 里的 `CREATE TABLE` 全跑一遍，撞上已存在的表。
脚本的逻辑是「账本空 + 库里已有 `meetings` → 把 `0000_init` 记为已应用但不执行，只跑增量」，
空库（新环境）则从头全量执行。迁移完成后会回查 `information_schema` 确认结构真的到位。

## 回填结果：0 / 5

`npm run rag:backfill` 在现有库上的结果：

| 会议 | 处理 |
| --- | --- |
| AMZ TJH `JMUToXZz` | ✗ 转写已失效，无法回填 |
| mockmeet `8pAZm6HG` | ✗ 转写已失效，无法回填 |
| 其余 3 场 | 无任何转写来源 |

**这不是脚本的问题，是数据已经不存在了。** 结论写在这里是为了留证：
从今天起新会议都会有 `transcript_text`，不会再出现这种"过期即永久丢失"。

## 验证

`npm run check:segment-store`（连真实库，造一场会议跑完即删）7 项全过：

```
✓ 空会议返回 none / 空数组
✓ 旧 JSON 列可降级读取
✓ transcript_text 优先于旧 JSON
✓ 表优先，且名字快照正确
✓ 重复写入幂等
✓ 唯一键拦住了重复 idx
✓ 删除会议级联清理发言段
```

> 踩到的坑：`assert.rejects(() => db.insert(...).values(...))` 判不出唯一键冲突 ——
> Drizzle 的 builder 是自定义 thenable，Node 的 `isPromise` 不认，断言会走错分支。
> 改成 `try/catch` 捕获后再断言错误信息才准。

## 已知阻塞：embedding 不可用

新 key 能调 `gpt-4o` / `gpt-4o-mini` / `gpt-realtime-*`，但 `/v1/models` 只返回 4 个模型，
`text-embedding-3-small` 直接 `model_not_found`。**阶段 2（向量化）因此暂时做不了。**

可选出路（按推荐排序）：

1. **在 OpenAI 后台给这个 key 所属项目开通 embedding 模型权限**（最省事，维度 1536 与 pgvector 现成方案一致）；
2. 换一个 embedding 供应商（Voyage / Cohere / Jina），维度不同，schema 与检索代码要按供应商参数化；
3. 自建本地模型（bge-m3 等），需要额外部署，MVP 阶段不建议。

数据库侧已确认可用：`pg_available_extensions` 里 `vector 0.8.7` 与 `pg_trgm 1.6` 都在，
只是还没 `CREATE EXTENSION`（等阶段 2 确定维度后一起做，避免建了 1536 维又改）。

## 下一步（阶段 2 的前置）

1. 解决 embedding 权限（见上）。
2. `CREATE EXTENSION vector` + `0002` 迁移：`meeting_chunks` 表（检索单元）+ `vector(1536)` + HNSW 索引。
   切块规则：**同一发言人合并 + 累计约 500 tokens 或 60 秒断开**，保留起止时间与发言人，
   通过 `start_idx / end_idx` 指回 `meeting_segments`，引用才能落到具体某句话。
3. 向量化放进 Inngest 新 step，幂等键用 `(meeting_id, chunk_idx)`。
