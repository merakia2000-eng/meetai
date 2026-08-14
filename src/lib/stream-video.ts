import "server-only";

import { StreamClient } from "@stream-io/node-sdk";
import {
  createRealtimeClient,
  type RealtimeAPIModel,
  type RealtimeEventEnvelope,
  type SessionConfig,
} from "@stream-io/openai-realtime-api";
import WebSocket from "ws";
import { realtimeDebug } from "@/lib/realtime-debug-log";

export const streamVideo = new StreamClient(
    process.env.NEXT_PUBLIC_STREAM_VIDEO_API_KEY!,
    process.env.STREAM_VIDEO_SECRET_KEY!,
)

type StreamCall = ReturnType<typeof streamVideo.video.call>;

/**
 * Mirrors StreamVideoClient.connectOpenAi, but backdates the call token that is
 * actually used by the WebSocket connection. The SDK's built-in method already
 * defaults iat to Date.now() - 1s; we keep the same convention while using the
 * Stream server's clock instead of the machine clock.
 */
export async function connectOpenAiAgent(options: {
    call: StreamCall;
    agentUserId: string;
    openAiApiKey: string;
    model?: RealtimeAPIModel;
    serverNow?: number;
    sessionConfig?: SessionConfig;
    onEvent?: (envelope: RealtimeEventEnvelope) => void;
}) {
    const localNow = Math.floor(Date.now() / 1000);
    const now = options.serverNow ?? localNow;
    const iat = now - 1;
    const exp = now + 7200;

    const streamUserToken = streamVideo.generateCallToken({
        user_id: options.agentUserId,
        call_cids: [options.call.cid],
        iat,
        exp,
    });

    const baseUrl = streamVideo.apiClient.apiConfig.baseUrl;
    const model = options.model ?? "gpt-realtime-2.1";
    const tokenPayload = JSON.parse(
        Buffer.from(streamUserToken.split(".")[1], "base64url").toString(),
    );
    realtimeDebug("info", "token-clock", {
        callId: options.call.id,
        agentUserId: options.agentUserId,
        baseUrl,
        model,
        localNow,
        serverNow: now,
        skewSeconds: localNow - now,
        iat,
        exp,
        tokenIat: tokenPayload.iat,
        tokenExp: tokenPayload.exp,
    });

    const realtimeClient = createRealtimeClient({
        baseUrl,
        call: options.call,
        streamApiKey: streamVideo.apiKey,
        streamUserToken,
        openAiApiKey: options.openAiApiKey,
        model,
    });

    if (options.onEvent) {
        const onEvent = options.onEvent;
        realtimeClient.on("realtime.event", (envelope) => {
            onEvent(envelope as RealtimeEventEnvelope);
        });
    }

    if (options.sessionConfig) {
        // 在 connect() 之前合并配置，connect() 内部的第一次
        // session.update 就会带上正确的 turn_detection 等设置。
        realtimeClient.updateSession(options.sessionConfig);
    }

    await realtimeClient.connect();
    return realtimeClient;
}

function buildConnectAgentUrl(
    call: StreamCall,
    model: RealtimeAPIModel,
    baseUrl: string,
) {
    const params = new URLSearchParams({
        call_type: call.type,
        call_id: call.id,
        api_key: streamVideo.apiKey,
        model,
    });
    return `${baseUrl.replace("https://", "wss://")}/video/connect_agent?${params.toString()}`;
}

/**
 * Opens the same connect_agent WebSocket as createRealtimeClient without
 * resolving through the SDK, so diagnostics can compare raw server errors.
 */
export function probeConnectAgent(options: {
    call: StreamCall;
    agentUserId: string;
    openAiApiKey: string;
    model: RealtimeAPIModel;
    serverNow?: number;
}): Promise<{ raw?: string; error?: string }> {
    const now = options.serverNow ?? Math.floor(Date.now() / 1000);
    const streamUserToken = streamVideo.generateCallToken({
        user_id: options.agentUserId,
        call_cids: [options.call.cid],
        iat: now - 1,
        exp: now + 7200,
    });
    const url = buildConnectAgentUrl(
        options.call,
        options.model,
        streamVideo.apiClient.apiConfig.baseUrl,
    );

    return new Promise((resolve) => {
        const ws = new WebSocket(url, [], {
            finishRequest: (request) => {
                request.setHeader(
                    "Authorization",
                    `Bearer ${options.openAiApiKey}`,
                );
                request.setHeader("Stream-Authorization", streamUserToken);
                request.end();
            },
        });

        const timer = setTimeout(() => {
            try {
                ws.terminate();
            } catch {
                // already closed
            }
            resolve({ error: "timeout" });
        }, 10000);

        const settle = (value: { raw?: string; error?: string }) => {
            clearTimeout(timer);
            resolve(value);
        };

        ws.on("message", (data) => {
            try {
                ws.close();
            } catch {
                // already closed
            }
            settle({ raw: data.toString() });
        });
        ws.on("error", (error) => {
            settle({ error: error.message });
        });
        ws.on("close", () => {
            settle({ error: "closed-without-message" });
        });
    });
}
