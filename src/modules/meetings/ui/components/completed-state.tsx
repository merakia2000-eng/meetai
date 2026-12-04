import Link from "next/link";
import Markdown from "react-markdown";
import { useState } from "react";
import {
    SparklesIcon,
    FileTextIcon,
    BookOpenTextIcon,
    FileVideoIcon,
    ClockFadingIcon,
    UsersIcon,
} from "lucide-react";
import { format } from "date-fns";


import { ScrollArea, ScrollBar } from "@/components/ui/scroll-area";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

import { MeetingGetOne } from "../../types";
import { Badge } from "@/components/ui/badge";
import { formatDuration } from "@/lib/utils";
import { Transcript } from "./transcript";
import { ChatProvider } from "./chat-provider";
import { GeneratedAvatar } from "@/components/generated-avtar";
import { SpeakerList } from "./speaker-list";
import { ParticipantsList } from "./participants-list";

interface Props {
    data: MeetingGetOne;
}

export const CompletedState = ({ data }: Props) => {
    // 由发言表选中的发言人，转写标签页据此过滤。
    const [speakerId, setSpeakerId] = useState<string | null>(null);

    return (
        <div className="flex flex-col gap-y-4">
            <Tabs defaultValue="summary">
                <div className="bg-white rounded-lg border px-3">
                    <ScrollArea>
                        <TabsList className="p-0 bg-background justify-start rounded-none h-13">
                            <TabsTrigger
                                value="summary"
                                className="text-muted-foreground rounded-none bg-background data-[state=active]:shadow-none border-b-2 border-transparent data-[state=active]:border-b-primary data-[state=active]:text-accent-foreground h-full hover:text-accent-foreground"
                            >
                                <BookOpenTextIcon />
                                Summary
                            </TabsTrigger>
                            <TabsTrigger
                                value="speakers"
                                className="text-muted-foreground rounded-none bg-background data-[state=active]:shadow-none border-b-2 border-transparent data-[state=active]:border-b-primary data-[state=active]:text-accent-foreground h-full hover:text-accent-foreground"
                            >
                                <UsersIcon />
                                Speakers
                            </TabsTrigger>
                            <TabsTrigger
                                value="transcript"
                                className="text-muted-foreground rounded-none bg-background data-[state=active]:shadow-none border-b-2 border-transparent data-[state=active]:border-b-primary data-[state=active]:text-accent-foreground h-full hover:text-accent-foreground"
                            >
                                <FileTextIcon />
                                Transcript
                            </TabsTrigger>
                            <TabsTrigger
                                value="recording"
                                className="text-muted-foreground rounded-none bg-background data-[state=active]:shadow-none border-b-2 border-transparent data-[state=active]:border-b-primary data-[state=active]:text-accent-foreground h-full hover:text-accent-foreground"
                            >
                                <FileVideoIcon />
                                Recording
                            </TabsTrigger>
                            <TabsTrigger
                                value="chat"
                                className="text-muted-foreground rounded-none bg-background data-[state=active]:shadow-none border-b-2 border-transparent data-[state=active]:border-b-primary data-[state=active]:text-accent-foreground h-full hover:text-accent-foreground"
                            >
                                <SparklesIcon />
                                Ask AI
                            </TabsTrigger>
                        </TabsList>
                        <ScrollBar orientation="horizontal" />
                    </ScrollArea>
                </div>
                <TabsContent value="chat">
                    <ChatProvider meetingId={data.id} meetingName={data.name} />
                </TabsContent>
                <TabsContent value="speakers">
                    <div className="flex flex-col gap-y-4 lg:flex-row lg:items-start">
                        <div className="flex-1 flex flex-col gap-y-4">
                            <SpeakerList
                                meetingId={data.id}
                                selectedSpeakerId={speakerId}
                                onSelectSpeaker={setSpeakerId}
                            />
                        </div>
                        <div className="lg:w-80 shrink-0">
                            <ParticipantsList meetingId={data.id} />
                        </div>
                    </div>
                </TabsContent>
                <TabsContent value="transcript">
                    <Transcript meetingId={data.id} speakerId={speakerId} />
                </TabsContent>
                <TabsContent value="recording">
                    <div className="bg-white rounded-lg border px-4 py-5">
                        <video
                            src={data.recordingUrl!}
                            className="w-full rounded-lg"
                            controls
                        />
                    </div>
                </TabsContent>
                <TabsContent value="summary">
                    <div className="bg-white rounded-lg border">
                        <div className="px-4 py-5 gap-y-5 flex flex-col col-span-5">
                            <h2 className="text-2xl font-medium capitalize">{data.name}</h2>
                            <div className="flex gap-x-2 items-center">
                                {/* 受邀者看不到别人的 Agent 详情页（/agents 是 owner 过滤的），
                                    所以对他们只展示名字，不给链接。 */}
                                {data.isOwner ? (
                                    <Link
                                        href={`/agents/${data.agent.id}`}
                                        className="flex items-center gap-x-2 underline underline-offset-4 capitalize"
                                    >
                                        <GeneratedAvatar
                                            variant="botttsNeutral"
                                            seed={data.agent.name}
                                            className="size-5"
                                        />
                                        {data.agent.name}
                                    </Link>
                                ) : (
                                    <span className="flex items-center gap-x-2 capitalize">
                                        <GeneratedAvatar
                                            variant="botttsNeutral"
                                            seed={data.agent.name}
                                            className="size-5"
                                        />
                                        {data.agent.name}
                                    </span>
                                )}{" "}
                                <p>{data.startedAt ? format(data.startedAt, "PPP") : ""}</p>
                            </div>
                            <div className="flex gap-x-2 items-center">
                                <SparklesIcon className="size-4" />
                                <p>General summary</p>
                            </div>
                            <Badge
                                variant="outline"
                                className="flex items-center gap-x-2 [&>svg]:size-4"
                            >
                                <ClockFadingIcon className="text-blue-700" />
                                {data.duration ? formatDuration(data.duration) : "No duration"}
                            </Badge>
                            <div>
                                <Markdown
                                    components={{
                                        h1: (props) => (
                                            <h1 className="text-2xl font-medium mb-6" {...props} />
                                        ),
                                        h2: (props) => (
                                            <h2 className="text-xl font-medium mb-6" {...props} />
                                        ),
                                        h3: (props) => (
                                            <h3 className="text-lg font-medium mb-6" {...props} />
                                        ),
                                        h4: (props) => (
                                            <h4 className="text-base font-medium mb-6" {...props} />
                                        ),
                                        p: (props) => (
                                            <p className="mb-6 leading-relaxed" {...props} />
                                        ),
                                        ul: (props) => (
                                            <ul className="list-disc list-inside mb-6" {...props} />
                                        ),
                                        ol: (props) => (
                                            <ol
                                                className="list-decimal list-inside mb-6"
                                                {...props}
                                            />
                                        ),
                                        li: (props) => <li className="mb-1" {...props} />,
                                        strong: (props) => (
                                            <strong className="font-semibold" {...props} />
                                        ),
                                        code: (props) => (
                                            <code
                                                className="bg-gray-100 px-1 py-0.5 rounded"
                                                {...props}
                                            />
                                        ),
                                        blockquote: (props) => (
                                            <blockquote
                                                className="border-l-4 pl-4 italic my-4"
                                                {...props}
                                            />
                                        ),
                                    }}
                                >
                                    {data.summary}
                                </Markdown>
                            </div>
                        </div>
                    </div>
                </TabsContent>
            </Tabs>
        </div>
    );
};