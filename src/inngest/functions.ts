import { eq, inArray } from "drizzle-orm";
import JSONL from "jsonl-parse-stringify";
import OpenAI from "openai";

import { db } from "@/db";
import { agents, meetings, meetingSegments, user } from "@/db/schema";
import { inngest } from "@/inngest/client";
import { realtimeDebug } from "@/lib/realtime-debug-log";

import {
    buildSpeakerNameMap,
    mergeSegments,
    serializeSegments,
    toSegmentRows,
} from "@/modules/meetings/lib/transcript-segments";
import { indexMeetingChunks } from "@/modules/meetings/server/chunk-indexer";
import { StreamTranscriptItem } from "@/modules/meetings/types";

const openaiApiKey = (process.env.OPENAI_API_KEY ?? "").trim();
const openaiClient = new OpenAI({ apiKey: openaiApiKey });

const SUMMARIZER_SYSTEM_PROMPT = `
    You are an expert summarizer. You write readable, concise, simple content. You are given a transcript of a meeting and you need to summarize it.

Use the following markdown structure for every output:

### Overview
Provide a detailed, engaging summary of the session's content. Focus on major features, user workflows, and any key takeaways. Write in a narrative style, using full sentences. Highlight unique or powerful aspects of the product, platform, or discussion.

### Notes
Break down key content into thematic sections with timestamp ranges. Each section should summarize key points, actions, or demos in bullet format.

Example:
#### Section Name
- Main point or demo shown here
- Another key insight or interaction
- Follow-up tool or explanation provided

#### Next Section
- Feature X automatically does Y
- Mention of integration with Z
  `.trim();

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
            ...(errorWithExtras.type !== undefined
                ? { type: errorWithExtras.type }
                : {}),
            ...(errorWithExtras.error !== undefined
                ? { rawError: serializeError(errorWithExtras.error) }
                : {}),
        };
    }

    return error;
}

async function runStep<T>(
    meetingId: string,
    name: string,
    fn: () => Promise<T>,
): Promise<T> {
    try {
        return await fn();
    } catch (error) {
        realtimeDebug("error", "inngest-step-failed", {
            meetingId,
            step: name,
            error: serializeError(error),
        });
        throw error;
    }
}

export const meetingsProcessing = inngest.createFunction(
    { id: "meetings/processing" },
    { event: "meetings/processing" },
    async ({ event, step }) => {
        const meetingId = event.data.meetingId;

        realtimeDebug("info", "inngest-summary-started", {
            meetingId,
            transcriptUrl: event.data.transcriptUrl,
        });

        const response = await step.run("fetch-transcript", () =>
            runStep(meetingId, "fetch-transcript", async () => {
                const res = await fetch(event.data.transcriptUrl);
                if (!res.ok) {
                    throw new Error(
                        `transcript fetch failed: ${res.status} ${res.statusText}`,
                    );
                }
                return res.text();
            }),
        );

        // 原文立刻落库，不等后续步骤。
        // Stream CDN 上的转写文件会过期（实测取回 NoSuchKey），而纪要、发言段、
        // 检索索引全都要从这份原文派生 —— 只有把它握在自己库里，
        // 后面的步骤失败（模型超时、额度不足）时才有重跑的依据。
        await step.run("save-transcript-text", () =>
            runStep(meetingId, "save-transcript-text", async () => {
                await db
                    .update(meetings)
                    .set({
                        transcriptText: response,
                        transcriptFetchedAt: new Date(),
                    })
                    .where(eq(meetings.id, meetingId));

                realtimeDebug("info", "transcript-text-persisted", {
                    meetingId,
                    bytes: response.length,
                });
            }),
        );

        const transcript = await step.run("parse-transcript", () =>
            runStep(meetingId, "parse-transcript", async () =>
                JSONL.parse<StreamTranscriptItem>(response),
            ),
        );

        const transcriptWithSpeakers = await step.run("add-speakers", () =>
            runStep(meetingId, "add-speakers", async () => {
                const speakerIds = [
                    ...new Set(transcript.map((item) => item.speaker_id)),
                ];

                const userSpeakers = await db
                    .select()
                    .from(user)
                    .where(inArray(user.id, speakerIds));

                const agentSpeakers = await db
                    .select()
                    .from(agents)
                    .where(inArray(agents.id, speakerIds));

                const speakers = [...userSpeakers, ...agentSpeakers];

                return transcript.map((item) => {
                    const speaker = speakers.find(
                        (speaker) => speaker.id === item.speaker_id,
                    );

                    if (!speaker) {
                        return {
                            ...item,
                            user: {
                                name: "Unknown",
                            },
                        };
                    }

                    return {
                        ...item,
                        user: {
                            name: speaker.name,
                        },
                    };
                });
            }),
        );

        const summary = await step.run("summarize-transcript", () =>
            runStep(meetingId, "summarize-transcript", async () => {
                const completion = await openaiClient.chat.completions.create({
                    model: "gpt-4o-mini",
                    messages: [
                        {
                            role: "system",
                            content: SUMMARIZER_SYSTEM_PROMPT,
                        },
                        {
                            role: "user",
                            content:
                                "Summarize the following transcript: " +
                                JSON.stringify(transcriptWithSpeakers),
                        },
                    ],
                });

                const content = completion.choices[0]?.message.content;
                if (!content) {
                    throw new Error("OpenAI summary returned empty content");
                }
                return content;
            }),
        );

        await step.run("save-summary", () =>
            runStep(meetingId, "save-summary", async () => {
                await db
                    .update(meetings)
                    .set({
                        summary,
                        status: "completed",
                    })
                    .where(eq(meetings.id, meetingId));
            }),
        );

        // 结构化发言段落库：发言表（谁说了多久、说了几句）与逐段发言人归属
        // 都读这一列，避免每次打开纪要页都重新下载并解析一遍转写文件。
        //
        // 同时把每条发言拆成 `meeting_segments` 的行 —— 检索、引用、
        // 按时间窗过滤都需要行级数据，JSON 列只保留给老代码兜底。
        await step.run("persist-segments", () =>
            runStep(meetingId, "persist-segments", async () => {
                const [meeting] = await db
                    .select({ agentId: meetings.agentId })
                    .from(meetings)
                    .where(eq(meetings.id, meetingId));

                const segments = mergeSegments({
                    stream: transcript,
                    agentId: meeting?.agentId,
                });

                await db
                    .update(meetings)
                    .set({ segments: serializeSegments(segments) })
                    .where(eq(meetings.id, meetingId));

                const rows = toSegmentRows(
                    segments,
                    buildSpeakerNameMap(transcriptWithSpeakers),
                );

                // 幂等：先删后插。Inngest 重试会重复进入这一步，
                // `(meeting_id, idx)` 唯一键保证并发下也不会写重。
                await db
                    .delete(meetingSegments)
                    .where(eq(meetingSegments.meetingId, meetingId));

                if (rows.length > 0) {
                    await db.insert(meetingSegments).values(
                        rows.map((row) => ({ ...row, meetingId })),
                    );
                }

                realtimeDebug("info", "segments-persisted", {
                    meetingId,
                    segmentCount: segments.length,
                    rowCount: rows.length,
                    speakerCount: new Set(segments.map((item) => item.speaker_id)).size,
                });
            }),
        );

        // 检索索引：把发言段切成块并向量化。
        // 放在最后一步 —— 纪要、发言段都已落库，即使 embedding 失败（额度、
        // 限流、模型权限），会议本身仍然是完整可用的，索引可以由
        // `npm run rag:index` 单独补跑。
        await step.run("index-chunks", () =>
            runStep(meetingId, "index-chunks", async () => {
                const result = await indexMeetingChunks(meetingId);

                realtimeDebug("info", "chunks-indexed", {
                    meetingId,
                    chunkCount: result.chunkCount,
                    embedded: result.embedded,
                    totalTokens: result.totalTokens,
                });
            }),
        );

        realtimeDebug("info", "inngest-summary-completed", {
            meetingId,
            summaryLength: summary.length,
        });
    },
);
