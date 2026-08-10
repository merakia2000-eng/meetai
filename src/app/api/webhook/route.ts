import OpenAI from "openai";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { and, eq, not } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";
import { ChatCompletionMessageParam } from "openai/resources/index.mjs";

import { db } from "@/db";
import { agents, meetings } from "@/db/schema";
import { streamVideo } from "@/lib/stream-video";
import { inngest } from "@/inngest/client";
import { generateAvatarUri } from "@/lib/avatar";
import { streamChat } from "@/lib/stream-chat";

// trim() 防止 .env / Vercel 环境变量里的尾部换行符(\r\n)导致 key 无效
const openaiApiKey = (process.env.OPENAI_API_KEY ?? "").trim();
const openaiClient = new OpenAI({ apiKey: openaiApiKey });

// OpenAI retired the realtime preview models; "gpt-realtime" is the current
// GA model. Override via OPENAI_REALTIME_MODEL if your account differs.
const realtimeModel = process.env.OPENAI_REALTIME_MODEL ?? "gpt-realtime";
const STREAM_VIDEO_BASE_URL = "https://video.stream-io-api.com";

// Stream retries webhooks that answer too slowly. A second agent join for the
// same user makes Stream boot the first connection, so guard per meeting.
const activeAgentConnections = new Set<string>();
const recordingStartedForMeeting = new Set<string>();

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

function decodeWebhookBody(rawBody: Buffer, contentEncoding?: string | null) {
    const isGzip =
        contentEncoding?.toLowerCase().includes("gzip") ||
        (rawBody[0] === 0x1f && rawBody[1] === 0x8b);

    return isGzip ? gunzipSync(rawBody).toString("utf8") : rawBody.toString("utf8");
}

function serializeError(error: unknown) {
    if (error instanceof Error) {
        return {
            name: error.name,
            message: error.message,
            stack: error.stack,
        };
    }

    return error;
}

// Temporary diagnostic: verifies whether OPENAI_API_KEY can create a Realtime
// session. Remove once the code 42 issue is resolved.
async function diagnoseOpenAiRealtime() {
    try {
        console.log("[diagnostic] openai key fingerprint:",
            openaiApiKey
                ? openaiApiKey.substring(0, 3) + "..." + openaiApiKey.slice(-4) + " length:" + openaiApiKey.length
                : "undefined");
        const response = await fetch("https://api.openai.com/v1/realtime/sessions", {
            method: "POST",
            headers: {
                Authorization: `Bearer ${openaiApiKey}`,
                "Content-Type": "application/json",
                "OpenAI-Beta": "realtime=v1",
            },
            body: JSON.stringify({ model: realtimeModel }),
        });
        const text = await response.text();
        console.log("[diagnostic] OpenAI realtime session", {
            status: response.status,
            body: text.slice(0, 500),
        });
    } catch (error) {
        console.error("[diagnostic] OpenAI realtime session request failed", {
            error: serializeError(error),
        });
    }
}

// Bypasses streamVideo.video.connectOpenAi(): that helper generates the call
// token internally with iat backdated only 1 second, which can fail with a JWT
// clock-skew rejection on Vercel (wrapped by Stream as code 42). Replicate its
// steps with a token backdated 60 seconds instead.
async function joinRealtimeAgent(
    meetingId: string,
    agentId: string,
    agentInstructions: string,
) {
    if (activeAgentConnections.has(meetingId)) {
        console.log("[realtime agent] join skipped: already connecting/connected", {
            meetingId,
        });
        return;
    }
    activeAgentConnections.add(meetingId);

    try {
        const call = streamVideo.video.call("default", meetingId);

        // 确保 agent 用户在 Stream 里存在,否则 connect_agent 会被拒(code 42)
        await streamVideo.upsertUsers([{
            id: agentId,
            name: "AI Agent",
            role: "user",
        }]);

        let createRealtimeClient: typeof import("@stream-io/openai-realtime-api").createRealtimeClient;
        try {
            ({ createRealtimeClient } = await import("@stream-io/openai-realtime-api"));
        } catch {
            throw new Error(
                "Cannot create Realtime API client. Is @stream-io/openai-realtime-api installed?",
            );
        }

        const nowInSeconds = Math.floor(Date.now() / 1000);
        const agentToken = streamVideo.generateCallToken({
            user_id: agentId,
            call_cids: [call.cid],
            iat: nowInSeconds - 60,
            exp: nowInSeconds + 3600,
        });

        const realtimeClient = createRealtimeClient({
            baseUrl: STREAM_VIDEO_BASE_URL,
            call: { type: call.type, id: call.id },
            streamApiKey: process.env.NEXT_PUBLIC_STREAM_VIDEO_API_KEY!,
            streamUserToken: agentToken,
            openAiApiKey: openaiApiKey,
            model: realtimeModel,
        });
        await realtimeClient.connect();

        realtimeClient.updateSession({
            instructions: agentInstructions,
            // The wrapper's default session disables turn detection, so the
            // agent would never notice the user speaking.
            turn_detection: { type: "server_vad" },
        });

        const rt = realtimeClient as unknown as {
            on: (event: string, cb: (e: unknown) => void) => void;
            createResponse: () => void;
            realtime?: { on: (event: string, cb: (e: unknown) => void) => void };
        };
        rt.on("error", (e) => {
            console.error("[realtime agent] error", { meetingId, error: e });
        });
        rt.on("realtime.event", (e: unknown) => {
            const { source, event } = e as {
                source: string;
                event: {
                    type: string;
                    response?: { status?: string; status_details?: unknown };
                };
            };
            if (source !== "server") return;
            if (event.type === "error") {
                console.error("[realtime agent] server error", { meetingId, event });
            } else if (event.type === "input_audio_buffer.speech_started") {
                console.log("[realtime agent] user speech detected", { meetingId });
            } else if (event.type === "response.created") {
                console.log("[realtime agent] response started", { meetingId });
            } else if (event.type === "response.done") {
                console.log("[realtime agent] response done", {
                    meetingId,
                    status: event.response?.status,
                    statusDetails: event.response?.status_details,
                });
            }
        });
        rt.realtime?.on("close", () => {
            console.log("[realtime agent] connection closed", { meetingId });
            activeAgentConnections.delete(meetingId);
        });

        // Greet so the audio path is exercised immediately instead of waiting
        // silently for the user to speak.
        setTimeout(() => {
            try {
                rt.createResponse();
            } catch (error) {
                console.error("[realtime agent] greeting failed", {
                    meetingId,
                    error: serializeError(error),
                });
            }
        }, 1500);

        console.log("[realtime agent] connected", { meetingId, agentUserId: agentId });
    } catch (error) {
        activeAgentConnections.delete(meetingId);
        console.error("[realtime agent] failed to connect", {
            meetingId,
            agentUserId: agentId,
            error: serializeError(error),
        });
        await diagnoseOpenAiRealtime();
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

        await Promise.all([
            startCallRecording(meetingId),
            joinRealtimeAgent(meetingId, existingAgent.id, existingAgent.instructions),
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

        return NextResponse.json({ status: "ok" });
    } else if (eventType === "call.session_participant_left") {
        const meetingId = getMeetingId(payload);

        if (!meetingId) {
            return NextResponse.json({ error: "Missing meetingId" }, { status: 400 });
        }

        // End the call only when the host (admin) leaves. A failed agent join
        // also fires participant_left and must not kill the whole call.
        if (payload.participant?.role === "admin") {
            const call = streamVideo.video.call("default", meetingId);
            await call.end().catch((error) => {
                console.error("[webhook] failed to end call after host left", {
                    meetingId,
                    error: serializeError(error),
                });
            });
        }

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
            const instructions = `
      You are an AI assistant helping the user revisit a recently completed meeting.
      Below is a summary of the meeting, generated from the transcript:

      ${existingMeeting.summary}

      The following are your original instructions from the live meeting assistant. Please continue to follow these behavioral guidelines as you assist the user:

      ${existingAgent.instructions}

      The user may ask questions about the meeting, request clarifications, or ask for follow-up actions.
      Always base your responses on the meeting summary above.

      You also have access to the recent conversation history between you and the user. Use the context of previous messages to provide relevant, coherent, and helpful responses. If the user's question refers to something discussed earlier, make sure to take that into account and maintain continuity in the conversation.

      If the summary does not contain enough information to answer a question, politely let the user know.

      Be concise, helpful, and focus on providing accurate information from the meeting and the ongoing conversation.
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
                model: "gpt-4o",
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

    return NextResponse.json({ status: "ok" });
}

// 在原来的 POST 函数下面，增加这一段
export async function GET() {
    return NextResponse.json({
        message: "你好！我是 Webhook 接口，我正活着呢。请用 POST 方法给我发信！"
    });
}
