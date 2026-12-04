import { z } from "zod";
import JSONL from "jsonl-parse-stringify";
import { TRPCError } from "@trpc/server";
import { and, count, desc, eq, getTableColumns, ilike, inArray, sql } from "drizzle-orm";

import { db } from "@/db";
import { agents, meetings, meetingParticipants, user } from "@/db/schema";
import { generateAvatarUri } from "@/lib/avatar";
import { streamVideo } from "@/lib/stream-video";
import { createTRPCRouter, premiumProcedure, protectedProcedure } from "@/trpc/init";
import { DEFAULT_PAGE, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE, MIN_PAGE_SIZE } from "@/constants";

import { MAX_CALL_MEMBERS, MAX_MEETING_PARTICIPANTS } from "../constants";
import { MeetingStatus, StreamTranscriptItem } from "../types";
import { meetingsInsertSchema, meetingsUpdateSchema } from "../schemas";
import { streamChat } from "@/lib/stream-chat";
import { isOwnerOf, meetingVisibleTo } from "../lib/meeting-access";
import {
    mergeSegments,
    parseSegments,
    summarizeSpeakers,
    type SpeakerInfo,
} from "../lib/transcript-segments";
import { countActiveParticipants, evaluateJoinEligibility } from "./quotas";

/** 从 Stream 响应头拿服务端时间，避开本机时钟偏移导致的 token 被拒。 */
function getServerNow(dateHeader: string | null) {
    return dateHeader
        ? Math.floor(new Date(dateHeader).getTime() / 1000)
        : Math.floor(Date.now() / 1000);
}

/** 把 URL 上的转写文件读成发言段；失败一律返回空数组，不让页面炸掉。 */
async function fetchStreamTranscript(transcriptUrl: string | null) {
    if (!transcriptUrl) return [];

    return fetch(transcriptUrl)
        .then((res) => res.text())
        .then((text) => JSONL.parse<StreamTranscriptItem>(text))
        .catch(() => []);
}

/**
 * "这场会议对我可见"的 SQL 条件：我是创建者，或者我是这场会议的参会者。
 * 受邀者能看到的内容与创建者一致（纪要、转写、发言表、回放、Ask AI），
 * 区别只在权限：受邀者不能编辑、不能删除，只能"退出会议"（见 leave）。
 * 实现放在 lib/meeting-access.ts，自检脚本会复用同一份判定。
 */

export const meetingsRouter = createTRPCRouter({
    /**
     * 判断当前用户此刻能否进入这场会议。
     * UI 靠它提前给出准确提示（额度用尽 / 人数已满 / 会议已结束），
     * generateToken 里会用同一份规则再校验一次。
     *
     * 注意：这个接口**故意不带 owner 过滤** —— 受邀者必须能查到自己
     * 能不能进这场会议。它只返回开会所需的最小信息（会议名 + 状态 +
     * 判定结果），不暴露纪要/转写；那些仍然只有创建者能看（getOne）。
     */
    getJoinEligibility: protectedProcedure
        .input(z.object({ id: z.string() }))
        .query(async ({ input, ctx }) => {
            const [existingMeeting] = await db
                .select({
                    id: meetings.id,
                    name: meetings.name,
                    userId: meetings.userId,
                    agentId: meetings.agentId,
                    status: meetings.status,
                })
                .from(meetings)
                .where(eq(meetings.id, input.id));

            if (!existingMeeting) {
                throw new TRPCError({
                    code: "NOT_FOUND",
                    message: "Meeting not found",
                });
            }

            const eligibility = await evaluateJoinEligibility(
                existingMeeting,
                ctx.auth.user.id,
            );

            return {
                ...eligibility,
                meetingName: existingMeeting.name,
                meetingStatus: existingMeeting.status,
                isOwner: existingMeeting.userId === ctx.auth.user.id,
                maxParticipants: MAX_MEETING_PARTICIPANTS,
                activeParticipants: await countActiveParticipants(existingMeeting),
            };
        }),
    generateChatToken: protectedProcedure.mutation(async ({ ctx }) => {
        const token = streamChat.createToken(ctx.auth.user.id);
        await streamChat.upsertUser({
            id: ctx.auth.user.id,
            role: "admin",
        });

        return token;
    }),
    getTranscript: protectedProcedure
        .input(z.object({ id: z.string() }))
        .query(async ({ input, ctx }) => {
            const [existingMeeting] = await db
                .select()
                .from(meetings)
                .where(
                    and(eq(meetings.id, input.id), meetingVisibleTo(ctx.auth.user.id))
                );

            if (!existingMeeting) {
                throw new TRPCError({
                    code: "NOT_FOUND",
                    message: "Meeting not found",
                });
            }

            if (!existingMeeting.transcriptUrl) {
                return [];
            }

            const transcript = await fetch(existingMeeting.transcriptUrl)
                .then((res) => res.text())
                .then((text) => JSONL.parse<StreamTranscriptItem>(text))
                .catch(() => {
                    return [];
                });

            const speakerIds = [
                ...new Set(transcript.map((item) => item.speaker_id)),
            ];

            const userSpeakers = await db
                .select()
                .from(user)
                .where(inArray(user.id, speakerIds))
                .then((users) =>
                    users.map((user) => ({
                        ...user,
                        image:
                            user.image ??
                            generateAvatarUri({ seed: user.name, variant: "initials" }),
                    }))
                );

            const agentSpeakers = await db
                .select()
                .from(agents)
                .where(inArray(agents.id, speakerIds))
                .then((agents) =>
                    agents.map((agent) => ({
                        ...agent,
                        image: generateAvatarUri({
                            seed: agent.name,
                            variant: "botttsNeutral",
                        }),
                    }))
                );

            const speakers = [...userSpeakers, ...agentSpeakers];

            const transcriptWithSpeakers = transcript.map((item) => {
                const speaker = speakers.find(
                    (speaker) => speaker.id === item.speaker_id
                );

                if (!speaker) {
                    return {
                        ...item,
                        user: {
                            name: "Unknown",
                            image: generateAvatarUri({
                                seed: "Unknown",
                                variant: "initials",
                            }),
                        },
                    };
                }

                return {
                    ...item,
                    user: {
                        name: speaker.name,
                        image: speaker.image,
                    },
                };
            })

            return transcriptWithSpeakers;
        }),
    /**
     * 签发进入通话的 Stream token。
     *
     * 这是多条规则的收口处：会议状态、真人容量、免费额度都在这里兜底，
     * 即使客户端绕过 UI 直接调用也会被拒绝。
     */
    generateToken: protectedProcedure
        .input(z.object({ meetingId: z.string().min(1) }))
        .mutation(async ({ ctx, input }) => {
            const [existingMeeting] = await db
                .select({
                    id: meetings.id,
                    userId: meetings.userId,
                    agentId: meetings.agentId,
                    status: meetings.status,
                })
                .from(meetings)
                .where(eq(meetings.id, input.meetingId));

            if (!existingMeeting) {
                throw new TRPCError({
                    code: "NOT_FOUND",
                    message: "Meeting not found",
                });
            }

            const eligibility = await evaluateJoinEligibility(
                existingMeeting,
                ctx.auth.user.id,
            );

            if (!eligibility.ok) {
                throw new TRPCError({
                    code: "FORBIDDEN",
                    message: eligibility.message,
                });
            }

            const isOwner = existingMeeting.userId === ctx.auth.user.id;

            // 只要创建者是 admin：其他人没有 endCall 权限，
            // 配合 webhook 的"admin 离开即结束"，避免参与者误结束整场会议。
            const upsertResult = await streamVideo.upsertUsers([
                {
                    id: ctx.auth.user.id,
                    name: ctx.auth.user.name,
                    role: isOwner ? "admin" : "user",
                    image:
                        ctx.auth.user.image ??
                        generateAvatarUri({ seed: ctx.auth.user.name, variant: "initials" }),
                },
            ]);

            const serverNow = getServerNow(
                upsertResult.metadata.responseHeaders.get("date"),
            );
            const expirationTime = serverNow + 3600; // 1 hour
            const issuedAt = serverNow - 60;

            const token = streamVideo.generateUserToken({
                user_id: ctx.auth.user.id,
                iat: issuedAt,
                exp: expirationTime,
            });

            // 这里**故意不碰** meetingParticipants：
            // 签发 token 只代表"打开了通话页"，有人会停在 lobby 根本不点加入，
            // 也可能开到一半关掉页面。在会状态（leftAt）的唯一权威是
            // webhook 的 call.session_participant_joined / _left，
            // 在这里清 leftAt 会把这种"幽灵"算成占着一个名额。
            return { token, role: isOwner ? "owner" : "participant" };
        }),
    remove: protectedProcedure
        .input(z.object({ id: z.string() }))
        .mutation(async ({ ctx, input }) => {
            const [removedMeeting] = await db
                .delete(meetings)
                .where(
                    and(
                        eq(meetings.id, input.id),
                        eq(meetings.userId, ctx.auth.user.id),
                    )
                )
                .returning();

            if (!removedMeeting) {
                throw new TRPCError({
                    code: "NOT_FOUND",
                    message: "Meeting not found",
                });
            }

            return removedMeeting;
        }),
    /**
     * 受邀者"退出会议"：只删掉自己那条参会记录。
     *
     * 会议本身（纪要、转写、录制、发言表）属于创建者，这里绝不碰 ——
     * 受邀者退出后这场会议就从他的列表里消失，别人不受影响。
     * 创建者不能用这个接口：他不该"退出"自己的会议，只能结束或删除。
     */
    leave: protectedProcedure
        .input(z.object({ id: z.string() }))
        .mutation(async ({ ctx, input }) => {
            const [existingMeeting] = await db
                .select({ id: meetings.id, userId: meetings.userId })
                .from(meetings)
                .where(eq(meetings.id, input.id));

            if (!existingMeeting) {
                throw new TRPCError({
                    code: "NOT_FOUND",
                    message: "Meeting not found",
                });
            }

            if (existingMeeting.userId === ctx.auth.user.id) {
                throw new TRPCError({
                    code: "FORBIDDEN",
                    message: "The host can't leave their own meeting",
                });
            }

            const [removedParticipation] = await db
                .delete(meetingParticipants)
                .where(
                    and(
                        eq(meetingParticipants.meetingId, existingMeeting.id),
                        eq(meetingParticipants.userId, ctx.auth.user.id),
                    )
                )
                .returning();

            if (!removedParticipation) {
                throw new TRPCError({
                    code: "NOT_FOUND",
                    message: "You are not a participant of this meeting",
                });
            }

            return removedParticipation;
        }),
    update: protectedProcedure
        .input(meetingsUpdateSchema)
        .mutation(async ({ ctx, input }) => {
            const [updatedMeeting] = await db
                .update(meetings)
                .set(input)
                .where(
                    and(
                        eq(meetings.id, input.id),
                        eq(meetings.userId, ctx.auth.user.id),
                    )
                )
                .returning();

            if (!updatedMeeting) {
                throw new TRPCError({
                    code: "NOT_FOUND",
                    message: "Meeting not found",
                });
            }

            return updatedMeeting;
        }),
    create: premiumProcedure("meetings")
        .input(meetingsInsertSchema)
        .mutation(async ({ input, ctx }) => {
            const [createdMeeting] = await db
                .insert(meetings)
                .values({
                    ...input,
                    userId: ctx.auth.user.id,
                })
                .returning();

            const call = streamVideo.video.call("default", createdMeeting.id);
            await call.create({
                data: {
                    created_by_id: ctx.auth.user.id,
                    custom: {
                        meetingId: createdMeeting.id,
                        meetingName: createdMeeting.name
                    },
                    settings_override: {
                        transcription: {
                            language: "en",
                            mode: "auto-on",
                            closed_caption_mode: "auto-on",
                        },
                        recording: {
                            mode: "auto-on",
                            quality: "1080p",
                        },
                        // 最多 20 名真人 + 1 个 AI 智能体。
                        // 这是并发竞态下的硬兜底，应用层的判定在 quotas.ts。
                        limits: {
                            max_participants: MAX_CALL_MEMBERS,
                        },
                    },
                },
            });

            const [existingAgent] = await db
                .select()
                .from(agents)
                .where(eq(agents.id, createdMeeting.agentId));

            if (!existingAgent) {
                throw new TRPCError({
                    code: "NOT_FOUND",
                    message: "Agent not found",
                });
            }

            await streamVideo.upsertUsers([
                {
                    id: existingAgent.id,
                    name: existingAgent.name,
                    role: "user",
                    image: generateAvatarUri({
                        seed: existingAgent.name,
                        variant: "botttsNeutral",
                    }),
                },
            ]);

            // 创建者天然是 owner：只要 owner 离开，webhook 就结束整场会议。
            await db
                .insert(meetingParticipants)
                .values({
                    meetingId: createdMeeting.id,
                    userId: ctx.auth.user.id,
                    role: "owner",
                })
                .onConflictDoNothing();

            return createdMeeting;
        }),
    getOne: protectedProcedure
        .input(z.object({ id: z.string() }))
        .query(async ({ input, ctx }) => {
            const [existingMeeting] = await db
                .select({
                    ...getTableColumns(meetings),
                    agent: agents,
                    // 受邀者也要能看这场会议（纪要/转写/回放），
                    // 是不是创建者交给前端决定显示编辑/删除还是"退出会议"。
                    isOwner: isOwnerOf(ctx.auth.user.id),
                    duration: sql<number>`EXTRACT(EPOCH FROM (ended_at - started_at))`.as("duration"),
                })
                .from(meetings)
                .innerJoin(agents, eq(meetings.agentId, agents.id))
                .where(
                    and(
                        eq(meetings.id, input.id),
                        meetingVisibleTo(ctx.auth.user.id),
                    )
                );

            if (!existingMeeting) {
                throw new TRPCError({ code: "NOT_FOUND", message: "Meeting not found" });
            }

            return existingMeeting;
        }),
    getMany: protectedProcedure
        .input(
            z.object({
                page: z.number().default(DEFAULT_PAGE),
                pageSize: z
                    .number()
                    .min(MIN_PAGE_SIZE)
                    .max(MAX_PAGE_SIZE)
                    .default(DEFAULT_PAGE_SIZE),
                search: z.string().nullish(),
                agentId: z.string().nullish(),
                status: z
                    .enum([
                        MeetingStatus.Upcoming,
                        MeetingStatus.Active,
                        MeetingStatus.Completed,
                        MeetingStatus.Processing,
                        MeetingStatus.Cancelled,
                    ])
                    .nullish(),
            })
        )
        .query(async ({ ctx, input }) => {
            const { search, page, pageSize, status, agentId } = input;

            const data = await db
                .select({
                    ...getTableColumns(meetings),
                    agent: agents,
                    // 列表里混着"我创建的"和"我被邀请参加的"，用这个字段区分。
                    isOwner: isOwnerOf(ctx.auth.user.id),
                    duration: sql<number>`EXTRACT(EPOCH FROM (ended_at - started_at))`.as("duration"),
                })
                .from(meetings)
                .innerJoin(agents, eq(meetings.agentId, agents.id))
                .where(
                    and(
                        meetingVisibleTo(ctx.auth.user.id),
                        search ? ilike(meetings.name, `%${search}%`) : undefined,
                        status ? eq(meetings.status, status) : undefined,
                        agentId ? eq(meetings.agentId, agentId) : undefined,
                    )
                )
                .orderBy(desc(meetings.createdAt), desc(meetings.id))
                .limit(pageSize)
                .offset((page - 1) * pageSize)

            const [total] = await db
                .select({ count: count() })
                .from(meetings)
                .innerJoin(agents, eq(meetings.agentId, agents.id))
                .where(
                    and(
                        meetingVisibleTo(ctx.auth.user.id),
                        search ? ilike(meetings.name, `%${search}%`) : undefined,
                        status ? eq(meetings.status, status) : undefined,
                        agentId ? eq(meetings.agentId, agentId) : undefined,
                    )
                );

            const totalPages = Math.ceil(total.count / pageSize);

            return {
                items: data,
                total: total.count,
                totalPages,
            };
        }),
    /** 参会名单：谁进过这场会议、现在在不在、是不是创建者。 */
    getParticipants: protectedProcedure
        .input(z.object({ id: z.string() }))
        .query(async ({ input, ctx }) => {
            const [existingMeeting] = await db
                .select({ id: meetings.id })
                .from(meetings)
                .where(
                    and(
                        eq(meetings.id, input.id),
                        meetingVisibleTo(ctx.auth.user.id),
                    )
                );

            if (!existingMeeting) {
                throw new TRPCError({
                    code: "NOT_FOUND",
                    message: "Meeting not found",
                });
            }

            const rows = await db
                .select({
                    id: meetingParticipants.id,
                    userId: meetingParticipants.userId,
                    role: meetingParticipants.role,
                    joinedAt: meetingParticipants.joinedAt,
                    leftAt: meetingParticipants.leftAt,
                    name: user.name,
                    image: user.image,
                })
                .from(meetingParticipants)
                .innerJoin(user, eq(meetingParticipants.userId, user.id))
                .where(eq(meetingParticipants.meetingId, existingMeeting.id))
                .orderBy(meetingParticipants.joinedAt);

            return rows.map((row) => ({
                ...row,
                image:
                    row.image ??
                    generateAvatarUri({ seed: row.name, variant: "initials" }),
                isOnline: row.leftAt === null,
            }));
        }),
    /**
     * 发言表：按发言人聚合发言时长与条数。
     *
     * 数据来自 `meetings.segments`（Stream 转写落库的结构化发言段）；
     * 老会议还没落库时回退去现取 transcriptUrl，保证历史会议也能看到发言表。
     */
    getSpeakerStats: protectedProcedure
        .input(z.object({ id: z.string() }))
        .query(async ({ input, ctx }) => {
            const [existingMeeting] = await db
                .select({
                    id: meetings.id,
                    agentId: meetings.agentId,
                    transcriptUrl: meetings.transcriptUrl,
                    segments: meetings.segments,
                })
                .from(meetings)
                .where(
                    and(
                        eq(meetings.id, input.id),
                        meetingVisibleTo(ctx.auth.user.id),
                    )
                );

            if (!existingMeeting) {
                throw new TRPCError({
                    code: "NOT_FOUND",
                    message: "Meeting not found",
                });
            }

            let segments = parseSegments(existingMeeting.segments);

            if (segments.length === 0 && existingMeeting.transcriptUrl) {
                const streamTranscript = await fetchStreamTranscript(
                    existingMeeting.transcriptUrl,
                );
                segments = mergeSegments({
                    stream: streamTranscript,
                    agentId: existingMeeting.agentId,
                });
            }

            // 身份解析顺序：本会议的智能体 → 用户表 → 该用户的智能体表 → Guest。
            // 智能体单独放前面，避免智能体 id 恰好和某个用户 id 撞车时归错人。
            const speakerIds = [...new Set(segments.map((item) => item.speaker_id))];
            const speakers: Record<string, SpeakerInfo> = {};

            if (speakerIds.length > 0) {
                const speakerUsers = await db
                    .select({ id: user.id, name: user.name, image: user.image })
                    .from(user)
                    .where(inArray(user.id, speakerIds));

                for (const speaker of speakerUsers) {
                    speakers[speaker.id] = {
                        name: speaker.name,
                        image:
                            speaker.image ??
                            generateAvatarUri({
                                seed: speaker.name,
                                variant: "initials",
                            }),
                        isAgent: false,
                    };
                }

                const speakerAgents = await db
                    .select({ id: agents.id, name: agents.name })
                    .from(agents)
                    .where(inArray(agents.id, speakerIds));

                for (const speaker of speakerAgents) {
                    speakers[speaker.id] = {
                        name: speaker.name,
                        image: generateAvatarUri({
                            seed: speaker.name,
                            variant: "botttsNeutral",
                        }),
                        isAgent: true,
                    };
                }
            }

            return summarizeSpeakers(segments, speakers);
        }),
});
