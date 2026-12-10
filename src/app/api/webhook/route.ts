import OpenAI from "openai";
import { createHash } from "node:crypto";
import { request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import { gunzipSync } from "node:zlib";
import { and, eq, not } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";
import { ChatCompletionMessageParam } from "openai/resources/index.mjs";
import type { RealtimeEventEnvelope, SessionConfig } from "@stream-io/openai-realtime-api";

import { db } from "@/db";
import { agents, meetings, meetingParticipants, user } from "@/db/schema";
import {
  connectOpenAiAgent,
  probeConnectAgent,
  streamVideo,
} from "@/lib/stream-video";
import { inngest } from "@/inngest/client";
import { generateAvatarUri } from "@/lib/avatar";
import { streamChat } from "@/lib/stream-chat";
import { realtimeDebug } from "@/lib/realtime-debug-log";
import {
  getParticipantUserId as readParticipantUserId,
  isHostParticipant,
} from "@/modules/meetings/lib/stream-webhook-payload";
import { retrieveMeetingContext } from "@/modules/meetings/server/retrieval";

// trim() 防止 .env / Vercel 环境变量里的尾部换行符(\r\n)导致 key 无效
const openaiApiKey = (process.env.OPENAI_API_KEY ?? "").trim();
const openaiClient = new OpenAI({ apiKey: openaiApiKey });

// "gpt-realtime" is deprecated; "gpt-realtime-2.1" is the current GA model.
// Override via OPENAI_REALTIME_MODEL if your account differs.
const realtimeModel = process.env.OPENAI_REALTIME_MODEL ?? "gpt-realtime-2.1";
const STREAM_VIDEO_BASE_URL = "https://video.stream-io-api.com";

// api.openai.com currently resolves through Cloudflare. Hardcoding the
// anycast IPs lets the diagnostic bypass polluted local DNS.
const OPENAI_API_IPS = ["162.159.140.245", "172.66.0.243"];

realtimeDebug("info", "diagnostics-version", {
    iatMode: "serverNow - 1",
    invalidKeyProbe: true,
    ipProbe: true,
});

// Stream retries webhooks that answer too slowly. A second agent join for the
// same user makes Stream boot the first connection, so guard per meeting.
const activeAgentConnections = new Set<string>();
const recordingStartedForMeeting = new Set<string>();
let invalidKeyProbeInFlight = false;

type StreamWebhookPayload = Record<string, unknown> & {
    type?: string;
    created_at?: string;
    call?: {
        id?: string;
        custom?: {
            meetingId?: string;
            meeting_id?: string;
        };
    };
    call_cid?: string;
    custom?: {
        meetingId?: string;
        meeting_id?: string;
    };
    channel_id?: string;
    user?: {
        id?: string;
    };
    participant?: {
        role?: string;
        user?: {
            id?: string;
        };
    };
    message?: {
        text?: string;
    };
    call_transcription?: {
        url?: string;
    };
    call_recording?: {
        url?: string;
    };
};

function verifySignatureWithSDK(body: string | Buffer, signature: string): boolean {
    return streamVideo.verifyWebhook(body, signature);
}

function fingerprint(value?: string): string {
    if (!value) return "missing";

    return createHash("sha256")
        .update(value)
        .digest("hex")
        .slice(0, 10);
}

function getMeetingId(payload: StreamWebhookPayload): string | undefined {
    return (
        payload.call?.custom?.meetingId ??
        payload.call?.custom?.meeting_id ??
        payload.custom?.meetingId ??
        payload.custom?.meeting_id ??
        payload.call?.id ??
        payload.call_cid?.split(":")[1]
    );
}

function getEventTimestamp(payload: StreamWebhookPayload): Date {
    const createdAt = payload.created_at;
    if (typeof createdAt === "string") {
        const parsed = new Date(createdAt);
        if (!Number.isNaN(parsed.getTime())) {
            return parsed;
        }
    }
    return new Date();
}

/**
 * 参会者事件的用户 id：call.session_participant_joined / _left
 * 把用户放在 `participant.user` 下面，不是顶层 `user`。
 * 实现在 lib 里，方便写回归测试 —— 这个字段读错会让
 * "在会人数"恒为 0，20 人上限静默失效。
 */
const getParticipantUserId = readParticipantUserId;

/** 用 Stream 的响应头时间对齐时钟，避开本机时钟偏移。 */
function getServerNow(dateHeader: string | null) {
    return dateHeader
        ? Math.floor(new Date(dateHeader).getTime() / 1000)
        : Math.floor(Date.now() / 1000);
}

/**
 * 多人会议下给智能体的补充指令。
 *
 * 刻意"追加"而不是"替换"用户自己写的 instructions —— 用户的设定优先级更高。
 * 注意这里不能承诺"能听出是谁在说话"：Realtime 会话拿到的是混音音频，
 * 说话人区分靠的是 Stream 转写的 speaker_id（见发言表）。
 */
function buildRealtimeInstructions(
    agentInstructions: string,
    participantNames: string[],
) {
    const roster =
        participantNames.length > 0
            ? `\n\nPeople in this meeting: ${participantNames.join(", ")}.`
            : "";

    const multiplayerPolicy = `

--- Multi-party meeting rules ---
1. This may be a multi-party meeting: people can join or leave at any time, and several people may speak at once.
2. Keep answers short and reply to the person who spoke last; if several people talk at the same time, ask them to take turns.
3. Do not respond to every single remark — only speak when you are asked, or when the topic is directly relevant to you.
4. You hear mixed audio and may not be able to tell who is speaking. If you are unsure, simply ask "who is speaking?", and never guess or pretend to know.
5. If you cannot hear clearly or get interrupted, politely ask the person to repeat — never make content up.${roster}`;

    return `${agentInstructions}${multiplayerPolicy}`;
}

function decodeWebhookBody(rawBody: Buffer, contentEncoding?: string | null) {
    const isGzip =
        contentEncoding?.toLowerCase().includes("gzip") ||
        (rawBody[0] === 0x1f && rawBody[1] === 0x8b);

    return isGzip ? gunzipSync(rawBody).toString("utf8") : rawBody.toString("utf8");
}

function serializeError(error: unknown): unknown {
    if (error instanceof Error) {
        const errorWithExtras = error as Error & {
            type?: unknown;
            error?: unknown;
        };

        return {
            name: error.name,
            message: error.message,
            stack: error.stack,
            ...errorWithExtras.type !== undefined
                ? { type: errorWithExtras.type }
                : {},
            ...errorWithExtras.error !== undefined
                ? { rawError: serializeError(errorWithExtras.error) }
                : {},
        };
    }

    return error;
}

function truncateText(value: unknown, max = 200): string {
    if (typeof value !== "string") return "";
    return value.length > max ? `${value.slice(0, max)}…` : value;
}

function summarizeRealtimeEvent(event: { type?: string; [key: string]: unknown }) {
    const type = event.type ?? "unknown";
    const summary: Record<string, unknown> = { type };

    switch (type) {
        case "error": {
            summary.error = event.error ?? event;
            break;
        }
        case "session.created":
        case "session.updated": {
            const session = event.session as Record<string, unknown> | undefined;
            const audio = session?.audio as Record<string, unknown> | undefined;
            const input = audio?.input as Record<string, unknown> | undefined;
            const output = audio?.output as Record<string, unknown> | undefined;
            summary.instructionsLength =
                typeof session?.instructions === "string"
                    ? session.instructions.length
                    : undefined;
            summary.turnDetection = input?.turn_detection ?? null;
            summary.inputTranscription = input?.transcription ?? null;
            summary.outputVoice = output?.voice ?? null;
            summary.outputModalities = session?.output_modalities ?? undefined;
            break;
        }
        case "input_audio_buffer.speech_started":
        case "input_audio_buffer.speech_stopped": {
            summary.audioStartMs = event.audio_start_ms;
            summary.audioEndMs = event.audio_end_ms;
            break;
        }
        case "conversation.item.created":
        case "conversation.item.completed": {
            const item = event.item as Record<string, unknown> | undefined;
            summary.itemId = item?.id ?? undefined;
            summary.itemType = item?.type ?? undefined;
            summary.role = item?.role ?? undefined;
            const content = item?.content;
            if (Array.isArray(content)) {
                const textParts = content
                    .map((part) => {
                        const p = part as Record<string, unknown>;
                        return typeof p.text === "string" ? p.text : "";
                    })
                    .filter(Boolean);
                summary.textPreview = truncateText(textParts.join(" "));
            }
            break;
        }
        case "conversation.item.input_audio_transcription.completed": {
            summary.transcript = truncateText(event.transcript);
            summary.itemId = event.item_id;
            break;
        }
        case "response.created":
        case "response.done":
        case "response.completed": {
            const response = event.response as Record<string, unknown> | undefined;
            summary.responseId = response?.id ?? event.response_id ?? undefined;
            summary.status = response?.status ?? undefined;
            if (Array.isArray(response?.output)) {
                summary.outputCount = response.output.length;
            }
            break;
        }
        case "output_audio_buffer.started":
        case "output_audio_buffer.stopped": {
            summary.responseId = event.response_id ?? undefined;
            summary.itemId = event.item_id ?? undefined;
            break;
        }
        default:
            break;
    }

    return summary;
}

function logRealtimeEvent(
    meetingId: string,
    agentUserId: string,
    envelope: RealtimeEventEnvelope,
) {
    const event = envelope.event ?? {};
    const type = event.type ?? "unknown";

    // 音频增量事件带 base64 数据，只记录类型和长度，避免日志爆炸
    if (
        type === "response.audio.delta" ||
        type === "input_audio_buffer.audio_transcription.delta"
    ) {
        realtimeDebug("info", "realtime-audio-delta", {
            meetingId,
            agentUserId,
            type,
            bytes: typeof event.delta === "string" ? event.delta.length : undefined,
            responseId: event.response_id ?? undefined,
        });
        return;
    }

    if (type === "response.audio_transcript.delta") {
        realtimeDebug("info", "realtime-transcript-delta", {
            meetingId,
            agentUserId,
            delta: truncateText(event.delta, 120),
            responseId: event.response_id ?? undefined,
        });
        return;
    }

    const summary = summarizeRealtimeEvent(event);
    const level = type === "error" ? "error" : "info";
    realtimeDebug(level, type === "error" ? "server-error-event" : "realtime-event", {
        meetingId,
        agentUserId,
        ...summary,
    });
}

// Temporary diagnostic: verifies whether OPENAI_API_KEY can create a Realtime
// session. Remove once the code 42 issue is resolved.
async function diagnoseOpenAiRealtime() {
    const requestBody = JSON.stringify({
        session: {
            type: "realtime",
            model: realtimeModel,
        },
    });

    try {
        realtimeDebug("info", "openai-diagnostic", {
            keyFingerprint: openaiApiKey
                ? openaiApiKey.substring(0, 3) +
                  "..." +
                  openaiApiKey.slice(-4) +
                  " length:" +
                  openaiApiKey.length
                : "undefined",
        });
        const response = await fetch("https://api.openai.com/v1/realtime/client_secrets", {
            method: "POST",
            headers: {
                Authorization: `Bearer ${openaiApiKey}`,
                "Content-Type": "application/json",
            },
            body: requestBody,
        });
        const text = await response.text();
        realtimeDebug("info", "openai-diagnostic", {
            status: response.status,
            body: text.slice(0, 500),
        });
    } catch (error) {
        realtimeDebug("error", "openai-diagnostic", {
            error: serializeError(error),
        });
    }

    for (const ip of OPENAI_API_IPS) {
        try {
            const result = await postRealtimeClientSecrets(ip, requestBody);
            realtimeDebug("info", "openai-diagnostic-ip", {
                ip,
                status: result.status,
                body: result.body.slice(0, 500),
            });
            return;
        } catch (error) {
            realtimeDebug("error", "openai-diagnostic-ip", {
                ip,
                error: serializeError(error),
            });
        }
    }
}

function postRealtimeClientSecrets(
    ip: string,
    requestBody: string,
): Promise<{ status?: number; body: string }> {
    const lookup: LookupFunction = (_hostname, _options, callback) => {
        callback(null, ip, 4);
    };

    return new Promise((resolve, reject) => {
        const req = httpsRequest(
            {
                hostname: ip,
                servername: "api.openai.com",
                path: "/v1/realtime/client_secrets",
                method: "POST",
                headers: {
                    Authorization: `Bearer ${openaiApiKey}`,
                    "Content-Type": "application/json",
                    "Content-Length": Buffer.byteLength(requestBody),
                },
                lookup,
            },
            (res) => {
                let text = "";
                res.setEncoding("utf8");
                res.on("data", (chunk) => {
                    text += chunk;
                });
                res.on("end", () => {
                    resolve({ status: res.statusCode, body: text });
                });
            },
        );

        req.setTimeout(15000, () => {
            req.destroy(new Error("OpenAI diagnostic timeout"));
        });
        req.on("error", reject);
        req.write(requestBody);
        req.end();
    });
}

async function probeInvalidOpenAiKey(meetingId: string) {
    if (invalidKeyProbeInFlight) {
        return;
    }
    invalidKeyProbeInFlight = true;

    try {
        const probeUserId = "azlrdl_probe_invalid_key";
        const upsertResult = await streamVideo.upsertUsers([
            {
                id: probeUserId,
                name: "AI Probe",
                role: "user",
            },
        ]);
        const dateHeader = upsertResult.metadata.responseHeaders.get("date");
        const serverNow = dateHeader
            ? Math.floor(new Date(dateHeader).getTime() / 1000)
            : Math.floor(Date.now() / 1000);
        const call = streamVideo.video.call("default", meetingId);
        const result = await probeConnectAgent({
            call,
            agentUserId: probeUserId,
            openAiApiKey: "sk-invalid-differential-probe",
            model: realtimeModel,
            serverNow,
        });

        realtimeDebug("info", "openai-key-differential", {
            meetingId,
            invalidKey: "sk-invalid-differential-probe",
            ...result,
        });
    } catch (error) {
        realtimeDebug("error", "openai-key-differential", {
            meetingId,
            error: serializeError(error),
        });
    } finally {
        invalidKeyProbeInFlight = false;
    }
}

// 用 SDK 0.4.2 官方方法 connectOpenAi,内部应已修复 clock-skew 问题。
// 之前手动 bypass(createRealtimeClient)可能漏了 SDK 内部必要步骤,导致 code 42。
async function joinRealtimeAgent(
    meetingId: string,
    agentId: string,
    agentName: string,
    agentInstructions: string,
    participantNames: string[],
) {
    if (activeAgentConnections.has(meetingId)) {
        realtimeDebug("info", "join-skipped", {
            meetingId,
        });
        return;
    }
    activeAgentConnections.add(meetingId);

    try {
        const call = streamVideo.video.call("default", meetingId);

        // 确保 agent 用户在 Stream 里存在。
        // 名字必须是真实的智能体名：Stream 的转写按 speaker_id 归属说话人，
        // 这里写死 "AI Agent" 会让发言表认不出智能体是谁。
        const upsertResult = await streamVideo.upsertUsers([{
            id: agentId,
            name: agentName,
            role: "user",
            image: generateAvatarUri({
                seed: agentName,
                variant: "botttsNeutral",
            }),
        }]);

        // Use Stream's response Date header as the authoritative clock, then
        // backdate iat so a fast machine clock cannot trigger code 42.
        const streamServerNow = getServerNow(
            upsertResult.metadata.responseHeaders.get("date"),
        );

        // 会话配置在 connect() 之前合并，第一次 session.update 就会带上
        // server_vad 轮转检测和输入转录，用来确认模型是否听到用户声音。
        const sessionConfig: SessionConfig = {
            instructions: buildRealtimeInstructions(
                agentInstructions,
                participantNames,
            ),
            turn_detection: { type: "server_vad" },
            input_audio_transcription: { model: "gpt-4o-mini-transcribe" },
        };

        realtimeDebug("info", "session-config-intent", {
            meetingId,
            agentUserId: agentId,
            model: realtimeModel,
            turnDetection: sessionConfig.turn_detection?.type ?? null,
            inputTranscription: sessionConfig.input_audio_transcription?.model ?? null,
            instructionsLength: agentInstructions.length,
        });

        const connectedAt = Date.now();

        const realtimeClient = await connectOpenAiAgent({
            call,
            agentUserId: agentId,
            openAiApiKey: openaiApiKey,
            model: realtimeModel,
            serverNow: streamServerNow,
            sessionConfig,
            onEvent: (envelope) => logRealtimeEvent(meetingId, agentId, envelope),
        });

        realtimeDebug("info", "session-configured", {
            meetingId,
            agentUserId: agentId,
            turnDetection: realtimeClient.getTurnDetectionType(),
            inputTranscription: sessionConfig.input_audio_transcription?.model ?? null,
            instructionsLength: agentInstructions.length,
        });

        realtimeClient.on("close", (info) => {
            realtimeDebug("warn", "closed", {
                meetingId,
                agentUserId: agentId,
                uptimeSeconds: Math.round((Date.now() - connectedAt) / 1000),
                info,
            });
            activeAgentConnections.delete(meetingId);
        });

        realtimeDebug("info", "connected", {
            meetingId,
            agentUserId: agentId,
            turnDetection: realtimeClient.getTurnDetectionType(),
        });
    } catch (error) {
        activeAgentConnections.delete(meetingId);
        realtimeDebug("error", "failed-to-connect", {
            meetingId,
            agentUserId: agentId,
            error: serializeError(error),
        });
        await diagnoseOpenAiRealtime();
        await probeInvalidOpenAiKey(meetingId);
    }
}

/** 记录某人进入会议；智能体自身不进参会名单。 */
async function markParticipantJoined(meetingId: string, userId: string) {
    const [existingMeeting] = await db
        .select({ id: meetings.id, agentId: meetings.agentId, userId: meetings.userId })
        .from(meetings)
        .where(eq(meetings.id, meetingId));

    if (!existingMeeting) return;
    if (existingMeeting.agentId === userId) return;

    await db
        .insert(meetingParticipants)
        .values({
            meetingId: existingMeeting.id,
            userId,
            role: existingMeeting.userId === userId ? "owner" : "participant",
        })
        .onConflictDoUpdate({
            target: [meetingParticipants.meetingId, meetingParticipants.userId],
            set: { leftAt: null },
        });

    realtimeDebug("info", "participant-joined", { meetingId, userId });
}

/** 记录某人离开会议。 */
async function markParticipantLeft(meetingId: string, userId: string) {
    await db
        .update(meetingParticipants)
        .set({ leftAt: new Date() })
        .where(
            and(
                eq(meetingParticipants.meetingId, meetingId),
                eq(meetingParticipants.userId, userId),
            ),
        );

    realtimeDebug("info", "participant-left", { meetingId, userId });
}

/** 已知参会者姓名，注入给智能体当花名册。 */
async function getParticipantNames(meetingId: string) {
    try {
        const rows = await db
            .select({ name: user.name })
            .from(meetingParticipants)
            .innerJoin(user, eq(meetingParticipants.userId, user.id))
            .where(eq(meetingParticipants.meetingId, meetingId));

        return [...new Set(rows.map((row) => row.name).filter(Boolean))];
    } catch (error) {
        console.error("[webhook] failed to read participant names", {
            meetingId,
            error: serializeError(error),
        });
        return [];
    }
}

async function startCallRecording(meetingId: string) {
    if (recordingStartedForMeeting.has(meetingId)) {
        return;
    }
    recordingStartedForMeeting.add(meetingId);

    try {
        const call = streamVideo.video.call("default", meetingId);
        await call.startRecording({ recording_type: "composite" });
        console.log("[webhook] recording started", { meetingId });
    } catch (error) {
        recordingStartedForMeeting.delete(meetingId);
        console.error("[webhook] failed to start recording", {
            meetingId,
            error: serializeError(error),
        });
    }
}

async function activateMeetingAgent(meetingId: string, eventTimestamp: Date) {
    try {
        const [existingMeeting] = await db
            .select()
            .from(meetings)
            .where(
                and(
                    eq(meetings.id, meetingId),
                    not(eq(meetings.status, "completed")),
                    not(eq(meetings.status, "active")),
                    not(eq(meetings.status, "cancelled")),
                ),
            );

        if (!existingMeeting) {
            console.log("[webhook] meeting not available for agent activation", {
                meetingId,
            });
            return;
        }

        realtimeDebug("info", "activating-agent", { meetingId });

        await db
            .update(meetings)
            .set({
                status: "active",
                startedAt: existingMeeting.startedAt ?? eventTimestamp,
                endedAt: null,
            })
            .where(eq(meetings.id, existingMeeting.id));

        const [existingAgent] = await db
            .select()
            .from(agents)
            .where(eq(agents.id, existingMeeting.agentId));

        if (!existingAgent) {
            console.error("[webhook] agent not found for activation", {
                meetingId,
                agentId: existingMeeting.agentId,
            });
            return;
        }

        const participantNames = await getParticipantNames(meetingId);

        await Promise.all([
            startCallRecording(meetingId),
            joinRealtimeAgent(
                meetingId,
                existingAgent.id,
                existingAgent.name,
                existingAgent.instructions,
                participantNames,
            ),
        ]);
    } catch (error) {
        console.error("[webhook] failed to activate meeting agent", {
            meetingId,
            error: serializeError(error),
        });
    }
}

export async function POST(req: NextRequest) {
    const signature = req.headers.get("x-signature");
    const apiKey = req.headers.get("x-api-key");

    if (!signature || !apiKey) {
        return NextResponse.json(
            { error: "Missing signature or API key" },
            { status: 400 },
        );
    }

    if (apiKey !== process.env.NEXT_PUBLIC_STREAM_VIDEO_API_KEY) {
        console.error("[webhook] invalid API key", {
            apiKeyFingerprint: fingerprint(apiKey),
            configuredApiKeyFingerprint: fingerprint(
                process.env.NEXT_PUBLIC_STREAM_VIDEO_API_KEY,
            ),
        });
        return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const rawBody = Buffer.from(await req.arrayBuffer());
    const body = decodeWebhookBody(rawBody, req.headers.get("content-encoding"));

    let payload: StreamWebhookPayload;
    try {
        payload = JSON.parse(body) as StreamWebhookPayload;
    } catch {
        console.error("[webhook] invalid JSON", {
            bodyLen: body.length,
            rawBodyLen: rawBody.length,
            contentType: req.headers.get("content-type"),
            contentEncoding: req.headers.get("content-encoding"),
            userAgent: req.headers.get("user-agent"),
            bodyPreview: body.slice(0, 120),
        });

        return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
    }

    const eventType = payload.type;

    realtimeDebug("info", "webhook", {
        eventType,
        meetingId: getMeetingId(payload),
    });

    console.log("[webhook] received", {
        eventType,
        bodyLen: body.length,
        rawBodyLen: rawBody.length,
        signatureLen: signature.length,
        apiKeyMatches:
            apiKey === process.env.NEXT_PUBLIC_STREAM_VIDEO_API_KEY,
        apiKeyFingerprint: fingerprint(apiKey),
        configuredApiKeyFingerprint: fingerprint(
            process.env.NEXT_PUBLIC_STREAM_VIDEO_API_KEY,
        ),
        configuredSecretFingerprint: fingerprint(
            process.env.STREAM_VIDEO_SECRET_KEY,
        ),
    });

    let verified = verifySignatureWithSDK(rawBody, signature) ||
        verifySignatureWithSDK(body, signature);
    if (!verified) {
        console.warn("[webhook] first signature verification failed; retrying", {
            bodyLen: body.length,
            rawBodyLen: rawBody.length,
            sigLen: signature.length,
            secretLen: process.env.STREAM_VIDEO_SECRET_KEY?.length,
        });
        await new Promise((resolve) => setTimeout(resolve, 500));
        verified = verifySignatureWithSDK(rawBody, signature) ||
            verifySignatureWithSDK(body, signature);
    }

    if (!verified) {
        console.error("[webhook] signature verification failed", {
            bodyLen: body.length,
            rawBodyLen: rawBody.length,
            sigLen: signature.length,
            secretLen: process.env.STREAM_VIDEO_SECRET_KEY?.length,
            eventType,
        });
        return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
    }

    console.log("[webhook] signature verified", { eventType });

    if (eventType === "call.session_started" || eventType === "call.live_started") {
        const meetingId = getMeetingId(payload);

        if (!meetingId) {
            return NextResponse.json({ error: "Missing meetingId" }, { status: 400 });
        }

        // ACK Stream immediately; the DB lookups and realtime handshake can
        // take longer than Stream waits. A slow ACK triggers retries that
        // duplicate the agent join and kick the first connection.
        void activateMeetingAgent(meetingId, getEventTimestamp(payload));
        // 续命：activateMeetingAgent 是 void 出去的，里面的 OpenAI Realtime
        // 握手（国内走 VPN，实测要 5~7 秒）必须等它跑完。本地 next dev 进程
        // 常驻还好，一旦部署到 serverless，响应一发出去实例就可能被冻结，
        // 握手会被中途掐断 —— 而且不会抛错，表现就是"智能体没进会议也没报错"。
        // 代价：webhook 响应被拖 20 秒，Stream 会因此重试（重试由
        // activeAgentConnections / 会议状态双重去重兜住）。
        console.log("⏳ 正在为函数续命 20 秒，观察 AI 表现...");
        await new Promise((resolve) => setTimeout(resolve, 20000));
        return NextResponse.json({ status: "ok" });
    } else if (eventType === "call.session_participant_joined") {
        const meetingId = getMeetingId(payload);
        const userId = getParticipantUserId(payload);

        if (!meetingId) {
            return NextResponse.json({ error: "Missing meetingId" }, { status: 400 });
        }

        if (userId) {
            await markParticipantJoined(meetingId, userId).catch((error) => {
                console.error("[webhook] failed to record participant join", {
                    meetingId,
                    userId,
                    error: serializeError(error),
                });
            });
        }

        return NextResponse.json({ status: "ok" });
    } else if (eventType === "call.session_participant_left") {
        const meetingId = getMeetingId(payload);
        const userId = getParticipantUserId(payload);

        if (!meetingId) {
            return NextResponse.json({ error: "Missing meetingId" }, { status: 400 });
        }

        if (userId) {
            await markParticipantLeft(meetingId, userId).catch((error) => {
                console.error("[webhook] failed to record participant leave", {
                    meetingId,
                    userId,
                    error: serializeError(error),
                });
            });
        }

        // 发起人（admin）离开即结束整场会议；其他人离开只影响自己。
        // 智能体连接失败/断开也会触发 participant_left，但它不是 admin，
        // 这里再额外排除一次，避免将来它被配置成 admin 时误结束会议。
        try {
            const [existingMeeting] = await db
                .select({ agentId: meetings.agentId })
                .from(meetings)
                .where(eq(meetings.id, meetingId));

            const isAgentLeaving = !!userId && existingMeeting?.agentId === userId;

            if (isHostParticipant(payload) && !isAgentLeaving) {
                const call = streamVideo.video.call("default", meetingId);
                await call.end().catch((error) => {
                    console.error("[webhook] failed to end call after host left", {
                        meetingId,
                        error: serializeError(error),
                    });
                });
            }
        } catch (error) {
            console.error("[webhook] failed to evaluate host leave", {
                meetingId,
                userId,
                error: serializeError(error),
            });
        }

        // 同上：参与者离场会连带结束通话，这里同样给后台收尾留出时间。
        console.log("⏳ 正在为函数续命 20 秒，观察 AI 表现...");
        await new Promise((resolve) => setTimeout(resolve, 20000));
        return NextResponse.json({ status: "ok" });
    } else if (eventType === "call.session_ended") {
        const meetingId = getMeetingId(payload);

        if (!meetingId) {
            return NextResponse.json({ error: "Missing meetingId" }, { status: 400 });
        }

        await db
            .update(meetings)
            .set({
                status: "processing",
                endedAt: new Date(),
            })
            .where(and(eq(meetings.id, meetingId), eq(meetings.status, "active")));
    } else if (eventType === "call.transcription_ready") {
        const meetingId = getMeetingId(payload);

        if (!meetingId) {
            return NextResponse.json({ error: "Missing meetingId" }, { status: 400 });
        }

        const [updatedMeeting] = await db
            .update(meetings)
            .set({
                transcriptUrl: payload.call_transcription?.url,
            })
            .where(eq(meetings.id, meetingId))
            .returning();

        if (!updatedMeeting) {
            return NextResponse.json({ error: "Meeting not found" }, { status: 404 });
        }

        await inngest.send({
            name: "meetings/processing",
            data: {
                meetingId: updatedMeeting.id,
                transcriptUrl: updatedMeeting.transcriptUrl,
            },
        });
    } else if (eventType === "call.recording_ready") {
        const meetingId = getMeetingId(payload);

        if (!meetingId) {
            return NextResponse.json({ error: "Missing meetingId" }, { status: 400 });
        }

        await db
            .update(meetings)
            .set({
                recordingUrl: payload.call_recording?.url,
            })
            .where(eq(meetings.id, meetingId));
    } else if (eventType === "message.new") {
        const userId = payload.user?.id;
        const channelId = payload.channel_id;
        const text = payload.message?.text;

        if (!userId || !channelId || !text) {
            return NextResponse.json(
                { error: "Missing required fields" },
                { status: 400 },
            );
        }

        const [existingMeeting] = await db
            .select()
            .from(meetings)
            .where(and(eq(meetings.id, channelId), eq(meetings.status, "completed")));

        if (!existingMeeting) {
            return NextResponse.json({ error: "Meeting not found" }, { status: 404 });
        }

        const [existingAgent] = await db
            .select()
            .from(agents)
            .where(eq(agents.id, existingMeeting.agentId));

        if (!existingAgent) {
            return NextResponse.json({ error: "Agent not found" }, { status: 404 });
        }

        if (userId !== existingAgent.id) {
            // 先取上下文，再拼 prompt。检索失败（embedding 报错、网络抖动）不该让
            // 整个问答挂掉：降级成"只依据纪要回答"，与这一版之前的行为一致。
            const retrieval = await retrieveMeetingContext({
                meetingId: existingMeeting.id,
                query: text,
            }).catch((error) => {
                realtimeDebug("error", "chat-retrieval-failed", {
                    meetingId: existingMeeting.id,
                    message: error instanceof Error ? error.message : String(error),
                });
                return null;
            });

            realtimeDebug("info", "chat-retrieval", {
                meetingId: existingMeeting.id,
                strategy: retrieval?.strategy ?? "failed",
                chunks: retrieval?.chunks.length ?? 0,
                contextTokens: retrieval?.tokenEstimate ?? 0,
                topScore: retrieval?.stats.topScore ?? 0,
                lowConfidence: retrieval?.stats.lowConfidence ?? false,
            });

            const hasTranscript = Boolean(retrieval?.contextText);

            const instructions = `
      You are an AI assistant helping the user revisit a recently completed meeting.

      ## Meeting summary
      Generated from the transcript; use it to understand the meeting as a whole and to
      answer questions about what was discussed, decided, or assigned.

      ${existingMeeting.summary}

      ## Transcript excerpts
      ${
          hasTranscript
              ? `The following is ${retrieval!.strategy === "full" ? "the complete transcript" : "the parts of the transcript most relevant to the current question"}, with timestamps and speaker names:

      ${retrieval!.contextText}`
              : `No transcript is available for this meeting (it may have expired). Answer from the summary alone, and tell the user when a detail is not covered by the summary.`
      }

      ## Your original instructions from the live meeting assistant
      Keep following these behavioral guidelines:

      ${existingAgent.instructions}

      ## How to answer
      - Base every factual claim on the summary or the transcript above. Never invent details,
        numbers, names, or decisions.
      - When a claim comes from the transcript, cite it inline as \`[mm:ss · Speaker]\`,
        using the timestamp and name shown on that line.
      - If the transcripts do not contain the answer, say so plainly instead of guessing.
      - Prefer the transcript over the summary when they disagree: the summary is compressed
        and may have dropped a qualification.
      - The user may ask follow-up questions; keep continuity with the recent conversation.
      - Be concise. Answer in the user's language.
      `;

            const channel = streamChat.channel("messaging", channelId);
            await channel.watch();

            const previousMessages = channel.state.messages
                .slice(-5)
                .filter((message) => message.text && message.text.trim() !== "")
                .map<ChatCompletionMessageParam>((message) => ({
                    role: message.user?.id === existingAgent.id ? "assistant" : "user",
                    content: message.text || "",
                }));

            const GPTResponse = await openaiClient.chat.completions.create({
                messages: [
                    { role: "system", content: instructions },
                    ...previousMessages,
                    { role: "user", content: text },
                ],
                // 主答用 mini：一场 1 小时会议全量注入约 13k tokens，mini 一问约 ¥0.01，
                // 4o 是它的 17 倍。质量差距在"读给定材料并复述要点"这类任务上不明显，
                // 阶段 6 的评测会用数据复核这个选择。
                model: "gpt-4o-mini",
            });

            const GPTResponseText = GPTResponse.choices[0].message.content;

            if (!GPTResponseText) {
                return NextResponse.json(
                    { error: "No response from GPT" },
                    { status: 400 },
                );
            }

            const avatarUrl = generateAvatarUri({
                seed: existingAgent.name,
                variant: "botttsNeutral",
            });

            streamChat.upsertUser({
                id: existingAgent.id,
                name: existingAgent.name,
                image: avatarUrl,
            });

            channel.sendMessage({
                text: GPTResponseText,
                user: {
                    id: existingAgent.id,
                    name: existingAgent.name,
                    image: avatarUrl,
                },
            });
        }
    }
    // 同上：其余事件（转写/录制就绪、聊天消息等）也保持到响应发出为止。
    console.log("⏳ 正在为函数续命 20 秒，观察 AI 表现...");
    await new Promise((resolve) => setTimeout(resolve, 20000));
    return NextResponse.json({ status: "ok" });
}

// 在原来的 POST 函数下面，增加这一段
export async function GET() {
    return NextResponse.json({
        message: "Webhook endpoint is alive. Please send a POST request."
    });
}
