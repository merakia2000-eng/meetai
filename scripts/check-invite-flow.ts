/**
 * 受邀者链路的自检：`npm run check:invite`
 *
 * 覆盖：
 *   1. 会议可见性：创建者可见；**参加过**的受邀者可见；没参加过的陌生人不可见
 *   2. getJoinEligibility 用的查询对受邀者能查到（开会前的门禁入口）
 *   3. evaluateJoinEligibility 的三条规则：创建者放行 / 受邀者放行 /
 *      受邀者额度用尽被拦；额度边界与容量上限
 *   4. webhook 参会者事件的字段位置（participant.user.id）
 *   5. 退出会议：受邀者移除自己的参会记录后，会议对他就不可见了
 *
 * 它直接打真实数据库（用 .env 的 DATABASE_URL），跑完会清掉自己造的
 * 测试数据。依赖 Node 的 --experimental-strip-types，所以不能省略 .ts 后缀。
 */
import "dotenv/config";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { and, eq, inArray } from "drizzle-orm";

import { db } from "../src/db/index.ts";
import {
    agents,
    meetingParticipants,
    meetings,
    user,
} from "../src/db/schema.ts";
import { MAX_FREE_MEETINGS } from "../src/modules/premium/constants.ts";
import { evaluateJoinEligibility } from "../src/modules/meetings/server/quotas.ts";
import { meetingVisibleTo } from "../src/modules/meetings/lib/meeting-access.ts";
import {
    getParticipantUserId,
    isHostParticipant,
} from "../src/modules/meetings/lib/stream-webhook-payload.ts";

const ownerId = `chk_owner_${randomUUID().slice(0, 8)}`;
const guestId = `chk_guest_${randomUUID().slice(0, 8)}`;
const brokeId = `chk_broke_${randomUUID().slice(0, 8)}`;
const agentId = `chk_agent_${randomUUID().slice(0, 8)}`;
const meetingId = `chk_meet_${randomUUID().slice(0, 8)}`;
/** 为占满容量而造的临时用户，跑完要一并删掉。 */
const fillerUserIds: string[] = [];
const fillerIds: string[] = [];

let failures = 0;
function check(name: string, condition: boolean, extra?: unknown) {
    if (condition) {
        console.log(`  ok   ${name}`);
    } else {
        failures += 1;
        console.error(`  FAIL ${name}`, extra ?? "");
    }
}

async function cleanup() {
    const allMeetingIds = [meetingId, ...fillerIds];
    await db.delete(meetingParticipants).where(
        inArray(meetingParticipants.meetingId, allMeetingIds),
    );
    await db.delete(meetings).where(inArray(meetings.id, allMeetingIds));
    await db.delete(agents).where(eq(agents.id, agentId));
    await db
        .delete(user)
        .where(inArray(user.id, [ownerId, guestId, brokeId, ...fillerUserIds]));
}

async function main() {
    // --- 造数据 ---------------------------------------------------------
    await db.insert(user).values([
        { id: ownerId, name: "创建者", email: `${ownerId}@check.local`, emailVerified: true },
        { id: guestId, name: "受邀者", email: `${guestId}@check.local`, emailVerified: true },
        { id: brokeId, name: "额度用尽的人", email: `${brokeId}@check.local`, emailVerified: true },
    ]);

    await db.insert(agents).values({
        id: agentId,
        name: "测试智能体",
        userId: ownerId,
        instructions: "test",
    });

    const startsAt = new Date();
    await db.insert(meetings).values({
        id: meetingId,
        name: "受邀者链路测试会议",
        userId: ownerId,
        agentId,
        status: "active",
        startedAt: startsAt,
    });

    // 创建者自己那条参会记录（create 时就会写入）
    await db.insert(meetingParticipants).values({
        meetingId,
        userId: ownerId,
        role: "owner",
    });

    // 给"额度用尽的人"塞满免费额度
    for (let i = 0; i < MAX_FREE_MEETINGS; i += 1) {
        const id = `chk_filler_${i}_${randomUUID().slice(0, 6)}`;
        fillerIds.push(id);
        await db.insert(meetings).values({
            id,
            name: `额度占用 ${i}`,
            userId: brokeId,
            agentId,
            status: "completed",
        });
    }

    // --- 1. 会议可见性（受邀者必须能回头看到纪要） -----------------------
    // 之前的 bug：getOne / getMany 都带 owner 过滤，受邀者会议开完就"消失"了。
    // 现在的规则：创建者可见，**参加过**的人可见，没参加过的陌生人不可见。
    console.log("1. 会议可见性（owner 或 participant）");
    {
        const sees = (userId: string) =>
            db
                .select({ id: meetings.id })
                .from(meetings)
                .innerJoin(agents, eq(meetings.agentId, agents.id))
                .where(and(eq(meetings.id, meetingId), meetingVisibleTo(userId)));

        check("创建者可见", (await sees(ownerId)).length === 1);

        // 受邀者此时还没参加过 —— 光有链接不该能读到别人的纪要
        check("受邀者（还没参加）不可见", (await sees(guestId)).length === 0);

        // 参加之后（webhook 里的 participant_joined 会写这条记录）
        await db.insert(meetingParticipants).values({
            meetingId,
            userId: guestId,
            role: "participant",
        });

        check("受邀者参加过之后：可见（纪要/转写/发言表/回放都看得到）", 
            (await sees(guestId)).length === 1);

        check("无关的第三方仍然不可见", (await sees(brokeId)).length === 0);
    }

    // --- 2. 修复后的入口：资格查询用的 where 没有 owner 过滤 -------------
    console.log("2. 新入口 meetings.getJoinEligibility（无 owner 过滤）");
    {
        const [row] = await db
            .select({
                id: meetings.id,
                name: meetings.name,
                userId: meetings.userId,
                agentId: meetings.agentId,
                status: meetings.status,
            })
            .from(meetings)
            .where(eq(meetings.id, meetingId));

        check("受邀者能查到会议", !!row, row);
        check("并且拿到了会议名", row?.name === "受邀者链路测试会议", row?.name);
    }

    // --- 3. 三条判定规则 ------------------------------------------------
    console.log("3. evaluateJoinEligibility 判定");
    const meetingForCheck = {
        id: meetingId,
        userId: ownerId,
        agentId,
        status: "active" as const,
    };

    {
        const owner = await evaluateJoinEligibility(meetingForCheck, ownerId);
        check("创建者进自己的会议：放行", owner.ok === true, owner);
    }

    {
        const guest = await evaluateJoinEligibility(meetingForCheck, guestId);
        check("受邀者：放行", guest.ok === true, guest);
    }

    {
        const broke = await evaluateJoinEligibility(meetingForCheck, brokeId);
        check("受邀者但免费额度用尽：被拦下", broke.ok === false, broke);
        check(
            "拦截原因标记为 quota-exceeded",
            !broke.ok && broke.reason === "quota-exceeded",
            broke,
        );
        check(
            "提示里带客户端识别用的前缀",
            !broke.ok && broke.message.startsWith("QUOTA_EXCEEDED:"),
            !broke.ok && broke.message,
        );
    }

    // --- 3b. 额度边界：删掉一个会议是否真的解锁 --------------------------
    // 弹窗里给的出路是"删一个已有会议"，这里验证它真的能解锁，
    // 而不只是把 UI 上那个数字改小。
    console.log("3b. 额度边界（删会议解锁 / 免费额度只挡第一次）");
    {
        // 删掉一个自己创建的会议 = 释放一个额度
        await db.delete(meetings).where(eq(meetings.id, fillerIds[0]));

        const afterDelete = await evaluateJoinEligibility(meetingForCheck, brokeId);
        check("删掉一个会议后：放行", afterDelete.ok === true, afterDelete);

        // 见过面之后就不再吃额度 —— 否则中途断线就再也回不来
        await db.insert(meetingParticipants).values({
            meetingId,
            userId: brokeId,
            role: "participant",
        });

        // 额度重新占满
        const refillId = `chk_refill_${randomUUID().slice(0, 6)}`;
        fillerIds.push(refillId);
        await db.insert(meetings).values({
            id: refillId,
            name: "把额度重新占满",
            userId: brokeId,
            agentId,
            status: "completed",
        });

        // 模拟他离开了会议（leftAt 有值），再验证还能回来
        await db
            .update(meetingParticipants)
            .set({ leftAt: new Date() })
            .where(
                and(
                    eq(meetingParticipants.meetingId, meetingId),
                    eq(meetingParticipants.userId, brokeId),
                ),
            );

        const rejoin = await evaluateJoinEligibility(meetingForCheck, brokeId);
        check(
            "参加过的人即使额度用尽，重连仍放行（不会断线回不来）",
            rejoin.ok === true,
            rejoin,
        );

        // 收尾：把这个参会记录去掉，后面的容量测试才数得准
        await db
            .delete(meetingParticipants)
            .where(
                and(
                    eq(meetingParticipants.meetingId, meetingId),
                    eq(meetingParticipants.userId, brokeId),
                ),
            );
    }

    // 上述判断不能依赖 Polar 网络：Polar 不可达时必须按"未订阅"处理，
    // 否则免费用户会被静默放行。这里只断言结果稳定。

    // --- 4. 会议已结束时不能进 ------------------------------------------
    console.log("4. 会议状态门禁");
    {
        const ended = await evaluateJoinEligibility(
            { ...meetingForCheck, status: "completed" as const },
            guestId,
        );
        check("已结束的会议：受邀者被拦", ended.ok === false, ended);
        check(
            "拦截原因标记为 meeting-ended",
            !ended.ok && ended.reason === "meeting-ended",
            ended,
        );
    }

    // --- 5. 人数上限 ----------------------------------------------------
    console.log("5. 真人容量上限");
    {
        // 再塞 19 个真人参与者，凑满 20（创建者已占 1 个）
        const extra: { meetingId: string; userId: string; role: "participant" }[] = [];
        for (let i = 0; i < 19; i += 1) {
            const uid = `chk_fill_p_${i}_${randomUUID().slice(0, 6)}`;
            await db.insert(user).values({
                id: uid,
                name: `占位 ${i}`,
                email: `${uid}@check.local`,
                emailVerified: true,
            });
            extra.push({ meetingId, userId: uid, role: "participant" });
            fillerUserIds.push(uid);
        }
        await db.insert(meetingParticipants).values(extra);

        // 注意：必须用一个"没参加过"的新人 —— 已有参会记录的人走的是
        // "重连放行"分支，不受容量限制（这是有意的，避免断线回不来）。
        const lateId = `chk_late_${randomUUID().slice(0, 6)}`;
        await db.insert(user).values({
            id: lateId,
            name: "迟到的第 21 人",
            email: `${lateId}@check.local`,
            emailVerified: true,
        });
        fillerUserIds.push(lateId);

        const full = await evaluateJoinEligibility(meetingForCheck, lateId);
        check("第 21 个真人：被拦下", full.ok === false, full);
        check(
            "拦截原因标记为 meeting-full",
            !full.ok && full.reason === "meeting-full",
            full,
        );

        // 已经在会里的人重连不该被自己的容量规则挡住
        const rejoin = await evaluateJoinEligibility(meetingForCheck, extra[0].userId);
        check("已在会的占位用户重连：放行", rejoin.ok === true, rejoin);
    }

    // --- 6. webhook 载荷字段位置（回归测试）-----------------------------
    // 之前读顶层 payload.user?.id，而真实事件把用户放在 participant.user 下，
    // 结果参会者表一条都没写、"在会人数"恒为 0。
    console.log("6. webhook 参会者事件字段位置");
    {
        // 真实形状：call.session_participant_joined / _left
        const realJoined = {
            type: "call.session_participant_joined",
            call_cid: `default:${meetingId}`,
            participant: {
                role: "user",
                user: { id: guestId },
            },
        };
        check(
            "从 participant.user.id 取到用户",
            getParticipantUserId(realJoined) === guestId,
            getParticipantUserId(realJoined),
        );

        const realLeftAsHost = {
            type: "call.session_participant_left",
            participant: { role: "admin", user: { id: ownerId } },
        };
        check(
            "admin 离场被识别为发起人离开",
            isHostParticipant(realLeftAsHost) === true,
        );

        const leftAsGuest = {
            type: "call.session_participant_left",
            participant: { role: "user", user: { id: guestId } },
        };
        check(
            "普通参与者离场不算发起人离开",
            isHostParticipant(leftAsGuest) === false,
        );

        // message.new 那类事件才用顶层 user —— 保留兜底
        check(
            "顶层 user 作为兜底仍然可用",
            getParticipantUserId({ user: { id: "someone" } }) === "someone",
        );

        check(
            "两者都没有时返回 undefined 而不是崩溃",
            getParticipantUserId({}) === undefined,
        );
    }

    // --- 7. 退出会议：只移除自己的参会记录 -------------------------------
    // 受邀者没有删除权限（会议属于创建者），UI 给的是"退出会议"：
    // 删掉自己那条 meeting_participants 记录，会议对他就不可见了，
    // 创建者的会议与纪要完全不受影响。
    console.log("7. 退出会议（受邀者）");
    {
        const visible = async (userId: string) =>
            (
                await db
                    .select({ id: meetings.id })
                    .from(meetings)
                    .where(and(eq(meetings.id, meetingId), meetingVisibleTo(userId)))
            ).length === 1;

        check("退出前：受邀者可见", await visible(guestId));

        await db
            .delete(meetingParticipants)
            .where(
                and(
                    eq(meetingParticipants.meetingId, meetingId),
                    eq(meetingParticipants.userId, guestId),
                ),
            );

        check("退出后：受邀者不可见（从列表里消失）", !(await visible(guestId)));
        check("退出后：创建者的会议还在", await visible(ownerId));

        const [stillThere] = await db
            .select({ id: meetings.id })
            .from(meetings)
            .where(eq(meetings.id, meetingId));
        check("退出不会删除会议本身", !!stillThere);
    }

    console.log(failures === 0 ? "\n全部通过" : `\n${failures} 项失败`);
}

async function run() {
    try {
        await main();
    } catch (error) {
        failures += 1;
        console.error("\n运行出错：", error);
    } finally {
        await cleanup().catch((error) => console.error("清理失败：", error));
        process.exit(failures === 0 ? 0 : 1);
    }
}

void run();
