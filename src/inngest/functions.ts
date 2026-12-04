import { eq, inArray } from "drizzle-orm";
import JSONL from "jsonl-parse-stringify";
import OpenAI from "openai";

import { db } from "@/db";
import { agents, meetings, user } from "@/db/schema";
import { inngest } from "@/inngest/client";
import { realtimeDebug } from "@/lib/realtime-debug-log";

import {
    mergeSegments,
    serializeSegments,
} from "@/modules/meetings/lib/transcript-segments";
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

                realtimeDebug("info", "segments-persisted", {
                    meetingId,
                    segmentCount: segments.length,
                    speakerCount: new Set(segments.map((item) => item.speaker_id)).size,
                });
            }),
        );

        realtimeDebug("info", "inngest-summary-completed", {
            meetingId,
            summaryLength: summary.length,
        });
    },
);
