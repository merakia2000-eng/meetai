import { and, count, eq, isNull, ne } from "drizzle-orm";

import { db } from "@/db";
import { meetingParticipants, meetings } from "@/db/schema";
import { polarClient } from "@/lib/polar";
import { streamVideo } from "@/lib/stream-video";
import { MAX_FREE_MEETINGS } from "@/modules/premium/constants";

import { MAX_MEETING_PARTICIPANTS, QUOTA_EXCEEDED_PREFIX } from "../constants";

export type JoinBlockReason = "meeting-ended" | "meeting-full" | "quota-exceeded";

export type JoinEligibility =
    | { ok: true }
    | { ok: false; reason: JoinBlockReason; message: string };

type JoinableMeeting = {
    id: string;
    userId: string;
    agentId: string;
    status: "upcoming" | "active" | "completed" | "processing" | "cancelled";
};

async function hasActiveSubscription(userId: string) {
    try {
        const customer = await polarClient.customers.getStateExternal({
            externalId: userId,
        });

        return customer.activeSubscriptions.length > 0;
    } catch (error) {
        // Polar 抖动不应该把用户挡在会议外面：拿不到订阅状态时按"未订阅"处理，
        // 但记日志，方便排查为什么有人被要求升级。
        console.error("[quotas] failed to read subscription state", {
            userId,
            error: error instanceof Error ? error.message : String(error),
        });
        return false;
    }
}

async function countOwnedMeetings(userId: string) {
    const [row] = await db
        .select({ count: count(meetings.id) })
        .from(meetings)
        .where(eq(meetings.userId, userId));

    return row?.count ?? 0;
}

/**
 * 当前在会真人数量（不含智能体）。
 *
 * 以 Stream 的通话参与者列表为准，而不是只数我们自己的表：
 * - Stream 直接知道谁此刻真的连着，天然没有"幽灵占位"
 *   （打开 lobby 没点加入、关掉页面、webhook 丢了都不会算进来）。
 * - 取不到时（API 抖动/超时）退回数据库口径，绝不因为统计失败
 *   就把人放进来或挡在外面 —— 宁可保守，也别让邀请链路整个不可用。
 */
export async function countActiveParticipants(meeting: {
    id: string;
    agentId: string;
}) {
    try {
        const call = streamVideo.video.call("default", meeting.id);
        // 用 call.get() 的当前 session 参与者列表，而不是 queryCallParticipants：
        // 后者要求至少给一个 filter，传空对象会直接报
        // "at least one filter must be provided"。
        const response = await call.get();

        const humanCount = (response.call?.session?.participants ?? []).filter(
            (participant) => participant.user?.id !== meeting.agentId,
        ).length;

        return humanCount;
    } catch (error) {
        console.error("[quotas] live participant lookup failed, falling back to db", {
            meetingId: meeting.id,
            error: error instanceof Error ? error.message : String(error),
        });
    }

    const [row] = await db
        .select({ count: count(meetingParticipants.id) })
        .from(meetingParticipants)
        .where(
            and(
                eq(meetingParticipants.meetingId, meeting.id),
                isNull(meetingParticipants.leftAt),
                ne(meetingParticipants.userId, meeting.agentId),
            ),
        );

    return row?.count ?? 0;
}

/** 该用户在这场比赛里有没有出现记录（决定是否要查额度、是否算占用名额）。 */
async function findParticipation(meetingId: string, userId: string) {
    const [row] = await db
        .select({ id: meetingParticipants.id })
        .from(meetingParticipants)
        .where(
            and(
                eq(meetingParticipants.meetingId, meetingId),
                eq(meetingParticipants.userId, userId),
            ),
        );

    return row ?? null;
}

/**
 * 判断某个用户此刻能否加入这场会议。
 *
 * generateToken 与 getJoinEligibility 共用这一份判定，
 * 避免"UI 说能进、服务端说不给"的漂移。
 *
 * 三条规则，顺序固定：
 * 1. 已结束 / 已取消的会议不能加入。
 * 2. 真人容量上限（不含智能体）；已经在会的人重连不受限。
 * 3. 免费额度：**仅在"这是别人的会议、且我从没参加过"时生效**。
 *    创建者进自己的会议永远放行 —— 会议已存在且已计入他自己的额度，
 *    不该因为额度把自己挡在门外；参加过的人重连也放行，避免断线掉出会议。
 */
export async function evaluateJoinEligibility(
    meeting: JoinableMeeting,
    userId: string,
): Promise<JoinEligibility> {
    if (meeting.status === "completed" || meeting.status === "cancelled") {
        return {
            ok: false,
            reason: "meeting-ended",
            message: "This meeting has ended",
        };
    }

    const participation = await findParticipation(meeting.id, userId);
    const isOwner = meeting.userId === userId;

    if (!participation) {
        const activeCount = await countActiveParticipants({
            id: meeting.id,
            agentId: meeting.agentId,
        });

        if (activeCount >= MAX_MEETING_PARTICIPANTS) {
            return {
                ok: false,
                reason: "meeting-full",
                message: `This meeting is full (${MAX_MEETING_PARTICIPANTS} people max)`,
            };
        }
    }

    if (!isOwner && !participation) {
        const isPremium = await hasActiveSubscription(userId);

        if (!isPremium) {
            const meetingCount = await countOwnedMeetings(userId);

            if (meetingCount >= MAX_FREE_MEETINGS) {
                return {
                    ok: false,
                    reason: "quota-exceeded",
                    message:
                        `${QUOTA_EXCEEDED_PREFIX}You've reached the free meeting limit` +
                        ` (${meetingCount}/${MAX_FREE_MEETINGS}). ` +
                        `Free up a slot to join someone else's meeting: ` +
                        `delete one of your meetings, or upgrade to get more.`,
                };
            }
        }
    }

    return { ok: true };
}
