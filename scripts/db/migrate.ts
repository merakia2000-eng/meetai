/**
 * 数据库迁移执行器（替代 `drizzle-kit push`）。
 *
 * 为什么不直接用 `drizzle-kit migrate`：
 * 这个项目的历史表是用 `db:push` 建的，库里没有迁移账本。直接跑 `migrate`
 * 会把 `0000_init.sql` 里的 CREATE TABLE 全部执行一遍，撞上已存在的表。
 *
 * 所以这里做一件标准的事 —— **基线认领（baseline adoption）**：
 *   如果账本是空的、而库里已经有 `public.meetings`，
 *   就把 `0000_init` 记为「已应用」但不执行，之后只跑增量迁移。
 *
 * 空库（新环境）不受影响：账本空 + 没有 meetings 表 → 从头全量执行。
 *
 * 用法：
 *   npm run db:migrate            # 应用所有未执行的迁移
 *   npm run db:migrate -- --dry  # 只打印将要执行什么，不改库
 */
import "dotenv/config";

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { neon } from "@neondatabase/serverless";
import { drizzle } from "drizzle-orm/neon-http";
import { migrate } from "drizzle-orm/neon-http/migrator";

const MIGRATIONS_DIR = path.join(process.cwd(), "drizzle");
const JOURNAL_PATH = path.join(MIGRATIONS_DIR, "meta", "_journal.json");

type JournalEntry = { idx: number; when: number; tag: string };
type Journal = { entries: JournalEntry[] };

function readJournal(): Journal {
    if (!fs.existsSync(JOURNAL_PATH)) {
        throw new Error(`找不到迁移日志：${JOURNAL_PATH}`);
    }
    return JSON.parse(fs.readFileSync(JOURNAL_PATH, "utf8")) as Journal;
}

function hashOf(tag: string) {
    const file = path.join(MIGRATIONS_DIR, `${tag}.sql`);
    return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

async function main() {
    const dryRun = process.argv.includes("--dry");
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL 未设置，无法迁移");

    const journal = readJournal();
    const sql = neon(url);

    await sql`create schema if not exists drizzle`;
    await sql`
        create table if not exists drizzle.__drizzle_migrations (
            id serial primary key,
            hash text not null,
            created_at bigint
        )
    `;

    const applied = (await sql`
        select hash, created_at from drizzle.__drizzle_migrations order by created_at
    `) as Array<{ hash: string; created_at: string | number }>;

    const appliedAt = new Set(applied.map((row) => Number(row.created_at)));
    const pending = journal.entries.filter((entry) => !appliedAt.has(entry.when));

    console.log(`迁移文件 ${journal.entries.length} 个，已应用 ${applied.length} 个`);
    if (pending.length === 0) {
        console.log("没有待执行的迁移。");
        return;
    }

    // ---- 基线认领 ----
    if (applied.length === 0) {
        const [existing] = (await sql`
            select to_regclass('public.meetings') is not null as has_meetings
        `) as Array<{ has_meetings: boolean }>;

        if (existing?.has_meetings) {
            const baseline = journal.entries[0];
            console.log(
                `检测到已有表结构但账本为空 —— 把 ${baseline.tag} 记为已应用（不执行），` +
                    `后续只跑增量。`,
            );
            if (!dryRun) {
                await sql`
                    insert into drizzle.__drizzle_migrations (hash, created_at)
                    values (${hashOf(baseline.tag)}, ${baseline.when})
                `;
            }
            appliedAt.add(baseline.when);
        }
    }

    const toRun = journal.entries.filter((entry) => !appliedAt.has(entry.when));
    for (const entry of toRun) {
        console.log(`  → 待执行 ${entry.tag}`);
    }

    if (dryRun) {
        console.log("\n--dry：未修改数据库。");
        return;
    }

    await migrate(drizzle(url), { migrationsFolder: MIGRATIONS_DIR });

    // ---- 迁移后校验：结构真的到位了吗 ----
    const [check] = (await sql`
        select
            to_regclass('public.meeting_segments') is not null as has_segments_table,
            exists (
                select 1 from information_schema.columns
                where table_schema = 'public'
                  and table_name = 'meetings'
                  and column_name = 'transcript_text'
            ) as has_transcript_text
    `) as Array<{ has_segments_table: boolean; has_transcript_text: boolean }>;

    console.log("\n迁移完成，结构校验：");
    console.log(`  meeting_segments 表      ${check.has_segments_table ? "✓" : "✗"}`);
    console.log(`  meetings.transcript_text ${check.has_transcript_text ? "✓" : "✗"}`);

    if (!check.has_segments_table || !check.has_transcript_text) {
        throw new Error("迁移执行后结构不符合预期，请检查 drizzle/ 下的 SQL");
    }
}

main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
});
