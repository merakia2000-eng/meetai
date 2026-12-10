This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

---

# 本地开发（Local Development）

> 这一节是给本地跑项目用的。AI 会议 + 智能体这条链路依赖 **Stream 的 Webhook** 和 **Inngest 队列**，
> 所以本地不是一个 `npm run dev` 就够 —— 按下面三个终端一起跑才是"完整环境"。

## 0. 前置条件

**Node.js 22+**，以及项目根目录下的 `.env`（向团队要，或参照下表自己填）。

| 环境变量 | 作用 |
| --- | --- |
| `DATABASE_URL` | PostgreSQL 连接串（Neon 等），所有会议/参会者/纪要数据都在这 |
| `BETTER_AUTH_SECRET` / `BETTER_AUTH_URL` | 登录鉴权。`BETTER_AUTH_URL=http://localhost:3000` |
| `NEXT_PUBLIC_APP_URL` | 应用自身地址，本地填 `http://localhost:3000` |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | GitHub 第三方登录 |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | Google 第三方登录 |
| `NEXT_PUBLIC_STREAM_VIDEO_API_KEY` | Stream 音视频（通话）公钥，前端也要用 |
| `STREAM_VIDEO_SECRET_KEY` | Stream 音视频私钥，签 token / 校验 Webhook 签名 |
| `NEXT_PUBLIC_STREAM_CHAT_API_KEY` / `STREAM_CHAT_SECRET_KEY` | Stream 聊天（会后 Ask AI） |
| `OPENAI_API_KEY` | 会议纪要总结 + 实时语音智能体（Realtime API） |
| `INNGEST_DEV=1` | 让 Inngest SDK 指向本地 dev server（本地必须打开） |
| `POLAR_ACCESS_TOKEN` | 订阅/付费状态查询（免费额度判定用） |

**国内网络注意**：智能体走的是 OpenAI Realtime（`api.openai.com`），本地跑必须能访问它（挂代理/VPN）。
代理不通时的表现是"智能体不进会议且没有任何报错"——很容易误判成代码问题。

**ngrok（Webhook 隧道）**：Stream 需要从公网回调到你的本机，所以本地必须开隧道。
下载：<https://ngrok.com/download>（Windows 解压后把 `ngrok.exe` 放到 PATH 里的目录，例如 `%APPDATA%\npm\`；
注意 `winget install Ngrok.Ngrok` 在 Windows 上可能因创建符号链接失败而装不上，且自带版本较旧、不支持 `--url`）。
装完执行一次 `ngrok config add-authtoken <你的 token>`，之后 `npm run dev:webhook` 就能直接复用配置。

## 1. 本地必跑的命令

| 命令 | 作用 | 端口 |
| --- | --- | --- |
| `npm run dev` | 启动 Next.js 开发服务器，页面热更新 | 3000 |
| `npm run dev:webhook` | 用 ngrok 把保留域名 `coerce-bouncy-delirium.ngrok-free.dev` 转发到本机 3000 | — |
| `npx inngest-cli@latest dev -u http://localhost:3000/api/inngest` | 启动 Inngest 本地队列，负责会后异步任务（总结纪要、落库发言段、会议状态置为 completed） | 8288 |
| `npm run db:generate` | 改完 `src/db/schema.ts` 后生成增量迁移文件（`drizzle/NNNN_*.sql`），不碰数据库 | — |
| `npm run db:migrate` | 把未执行的迁移应用到 `DATABASE_URL`（带基线认领，可重复执行） | — |
| `npm run db:studio` | 打开 Drizzle Studio，可视化浏览/编辑数据库表 | 4983 |

### 各命令详解

**`npm run dev`** — 唯一的应用进程。
页面、tRPC 接口（`/api/trpc`）、Webhook 入口（`/api/webhook`）、Inngest 入口（`/api/inngest`）都由它提供。
改了代码自动热更新，**但它不处理任何异步/回调逻辑**，那两件事分别由隧道和 Inngest 负责。

**`npm run dev:webhook`** — 本地开发最容易漏的一步。
Stream 的会议事件（`call.session_started`、`call.session_participant_joined`、`call.session_ended`、
`call.transcription_ready` 等）是通过**公网回调**进来的，本机 `localhost` 公网不可达，所以要用 ngrok 开隧道。
它做的事情就是 `ngrok http --url=coerce-bouncy-delirium.ngrok-free.dev 3000`：
把这个固定的保留域名转发到本机 3000 端口。
> 用固定的保留域名（而不是随机域名）是为了不用每次都改 Stream Dashboard 里的地址。
> **必须在 Stream Dashboard → Webhooks 里把地址配置成
> `https://coerce-bouncy-delirium.ngrok-free.dev/api/webhook`**，并且开会全程让这个终端开着。

漏跑它的后果（本次实际踩过）：
- 智能体不会进会议（激活逻辑在 Webhook 里）；
- 会议状态一直停在 `upcoming`，结束后也不会变成 `completed`；
- 没有录制、没有转写、没有纪要，参会名单和发言表都是空的。

**Inngest 本地队列** — 会后处理链路的执行者。
Webhook 收到"转写就绪"后只做一件事：往 Inngest 发一个 `meetings/processing` 事件。
真正的"下载转写 → 归属发言人 → 调 OpenAI 生成纪要 → 落库结构化发言段 → 状态置为 completed"都在 Inngest 函数里，
所以**不跑它，会议会永远卡在 `processing`、纪要永远不出来**（日志里也不会有任何报错）。
它以轮询方式连接 `/api/inngest`，因此要在 `npm run dev` 起来之后再启动。

**数据库命令** — 项目用 Drizzle ORM，**改 schema 走迁移文件，不再用 `db:push`**。
流程是：改 `src/db/schema.ts` → `npm run db:generate`（生成 `drizzle/NNNN_*.sql`）→ 看一眼生成的 SQL
→ `npm run db:migrate`。`db:migrate` 带基线认领：库里的表是早期 `db:push` 建的、没有迁移账本，
它会把 `0000_init` 记为"已应用"而不重复建表，只执行增量，所以对现有库和新库都安全。
`npm run db:studio` 是可视化面板，排查"这场会议为什么没有参会记录"这类问题很好用。
两者都直接操作 `DATABASE_URL` 指向的库，**别把生产库的 URL 填进去**。

## 2. 完整跑通一场会议（三个终端）

```bash
# 终端 A —— 应用
npm run dev

# 终端 B —— Webhook 隧道（开会全程保持运行）
npm run dev:webhook

# 终端 C —— 会后处理队列
npx inngest-cli@latest dev -u http://localhost:3000/api/inngest
```

然后：登录 → 新建会议 → 进入 `/call/<meetingId>`。
**期望看到的顺序**（终端 A 的控制台）：

```
[webhook] ...            ← 收到并校验通过 Stream 事件
activating-agent         ← 开始激活智能体
participant-joined       ← 有人进场
session-configured
connected                ← 智能体接入成功（国内走代理大约 5~8 秒）
```

发起人离开后：会议状态 `active → processing`，Inngest 生成纪要与发言段，最终变成 `completed`。

## 3. 自检脚本

| 命令 | 检查内容 |
| --- | --- |
| `npm run check:invite` | 受邀者链路：会议可见性（创建者/受邀者/陌生人）、加入门禁三条规则、容量与额度边界、退出会议、Webhook 载荷字段。直接连真实数据库，跑完清理自己造的数据 |
| `npm run check:segments` | 转写发言段的合并/去重/发言人聚合逻辑（纯计算，不连库） |
| `npm run check:segment-store` | 发言段行表的读取降级链（表 → 落库原文 → 旧 JSON 列 → 空）、名字快照、重复写入幂等、唯一键与级联删除。直接连真实数据库，跑完清理自己造的数据 |
| `npm run check:rag-index` | 切块 + 向量化链路：段覆盖完整性、块大小上限、1536 维非零向量、语义检索召回、重建幂等、级联删除。会消耗约 1 千 tokens 的 embedding 额度 |
| `npm run rag:baseline` | RAG 阶段 0：审计库里会议的数据完整度，按两种语速估算转写 tokens 与三种问答方案（摘要 / 全量 / 检索）的单次成本 |
| `npm run rag:fixture` | 重建评测用合成会议夹具 `scripts/rag/fixtures/meeting-review.jsonl`（33 段，10 分钟，3 人 + 智能体） |
| `npm run rag:backfill` | 把历史会议的发言段补进 `meeting_segments` 行表（原文 → 旧 JSON → CDN 三级来源，幂等；`-- --dry` 只报告） |
| `npm run rag:index` | 切块并向量化写入 `meeting_chunks`（`-- --force` 全部重建，换 embedding 模型后必须用；`-- --dry` 只报告不调接口） |
| `npm run rag:eval` | 用 `docs/rag/eval-set.jsonl` 的 20 道题量检索质量：正确答案所在块的排名（hybrid vs 纯向量）；会调 embedding 接口 |

改完相关逻辑后跑一下这两个脚本，比手点页面快。

## 4. 常见问题

| 现象 | 先查什么 |
| --- | --- |
| 智能体不进会议，且日志里没有报错 | 终端 B（ngrok）是否在跑；Stream Dashboard 的 Webhook 地址是否指向当前隧道域名 |
| 会议结束后状态还是 `upcoming` | Webhook 没进来（同上）；状态只由 Webhook 驱动 |
| 状态停在 `processing`、没有纪要 | 终端 C（Inngest dev）是否在跑 |
| 受邀者点开邀请链接进不去 | 页面走的是 `getJoinEligibility`；确认隧道正常、以及他是否被免费额度/人数上限拦下（界面会给出具体原因） |
| 受邀者在会议列表里看不到这场会议 | 受邀者需要**真的进过一次会议**（Webhook 写入参会记录）后才会出现在列表里 |

---

## Learn More

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn) - an interactive Next.js tutorial.
- [Next.js GitHub repository](https://github.com/vercel/next.js)

## Deploy on Vercel

The easiest way to deploy your Next.js app is to use the [Vercel Platform](https://vercel.com/new).
Check out the [Next.js deployment documentation](https://nextjs.org/docs/app/building-your-application/deploying) for more details.

> 部署到 Vercel 时注意三点：
> 1. 生产环境不要把 `INNGEST_DEV` 设为 `1`（那是本地开发用的），Webhook 地址要指向正式域名，不再需要 ngrok；
> 2. `logs/` 目录只用于本地调试（`realtimeDebug` 写文件），在 Serverless 上文件系统只读，日志要看平台控制台；
> 3. **自动部署目前是关闭的**（`vercel.json` 里 `git.deploymentEnabled: false`），
>    push 到任何分支都不会触发部署。需要上线时把该值改为 `true` 再推一次，
>    或在本地执行 `npx vercel --prod` 手动发布 —— 开发期请保持关闭，避免半成品覆盖线上演示地址。
