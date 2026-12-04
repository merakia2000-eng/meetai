/**
 * "这场会议对我可见吗"的唯一判定来源。
 *
 * 受邀者能看到的内容与创建者一致（纪要、转写、发言表、回放、Ask AI），
 * 区别只在权限：受邀者不能编辑、不能删除，只能"退出会议"（meetings.leave）。
 *
 * 抽成独立文件的两个理由：
 * 1. getMany / getOne / getTranscript / getSpeakerStats / getParticipants
 *    共用同一条条件，避免"列表里有、点进去 404"这类漂移；
 * 2. 自检脚本（scripts/check-invite-flow.ts）可以直接复用这段 SQL 做回归。
 */
import { and, eq, exists, or, sql, type SQL } from "drizzle-orm";

import { db } from "@/db";
import { meetings, meetingParticipants } from "@/db/schema";

/**
 * 可放进 `where(...)` 的条件：我是创建者，或者我是这场会议的参会者。
 * 注意它引用了 `meetings` 表，所以只能用在以 meetings 为基表的查询里。
 */
export function meetingVisibleTo(userId: string): SQL | undefined {
    return or(
        eq(meetings.userId, userId),
        exists(
            db
                .select({ present: sql`1` })
                .from(meetingParticipants)
                .where(
                    and(
                        eq(meetingParticipants.meetingId, meetings.id),
                        eq(meetingParticipants.userId, userId),
                    ),
                ),
        ),
    );
}

/** 当前用户是不是这场会议的创建者（受邀者为 false）。 */
export function isOwnerOf(userId: string) {
    return sql<boolean>`${meetings.userId} = ${userId}`.as("is_owner");
}
