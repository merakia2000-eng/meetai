"use client";

import { useQuery } from "@tanstack/react-query";
import { BotIcon, ClockFadingIcon, MessageSquareIcon } from "lucide-react";

import { useTRPC } from "@/trpc/client";
import { formatDuration } from "@/lib/utils";
import { Avatar, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import { ScrollArea } from "@/components/ui/scroll-area";
import { cn } from "@/lib/utils";

import { generateAvatarUri } from "@/lib/avatar";

interface Props {
    meetingId: string;
    /** 当前被选中的发言人，null 表示"全部"。 */
    selectedSpeakerId?: string | null;
    onSelectSpeaker?: (speakerId: string | null) => void;
}

/**
 * 发言表：每个发言人一行，显示发言时长、条数与占比。
 *
 * 数据来自服务端按转写 speaker_id 聚合的结果；点某一行可以只看那个人的发言。
 */
export const SpeakerList = ({
    meetingId,
    selectedSpeakerId = null,
    onSelectSpeaker,
}: Props) => {
    const trpc = useTRPC();
    const { data, isLoading } = useQuery(
        trpc.meetings.getSpeakerStats.queryOptions({ id: meetingId })
    );

    const speakers = data ?? [];

    return (
        <div className="bg-white rounded-lg border px-4 py-5 flex flex-col gap-y-4">
            <div className="flex items-center justify-between gap-x-2">
                <p className="text-sm font-medium">Speaker stats</p>
                {onSelectSpeaker && selectedSpeakerId && (
                    <button
                        type="button"
                        className="text-xs text-primary hover:underline"
                        onClick={() => onSelectSpeaker(null)}
                    >
                        Show all
                    </button>
                )}
            </div>

            {isLoading && (
                <p className="text-xs text-muted-foreground">
                    Calculating speaking time…
                </p>
            )}

            {!isLoading && speakers.length === 0 && (
                <p className="text-xs text-muted-foreground">
                    No transcript is available for this meeting yet.
                </p>
            )}

            <ScrollArea>
                <div className="flex flex-col gap-y-2">
                    {speakers.map((speaker) => {
                        const isSelected = speaker.speakerId === selectedSpeakerId;
                        const image =
                            speaker.image ??
                            generateAvatarUri({
                                seed: speaker.name,
                                variant: speaker.isAgent ? "botttsNeutral" : "initials",
                            });

                        return (
                            <button
                                key={speaker.speakerId}
                                type="button"
                                onClick={() =>
                                    onSelectSpeaker?.(
                                        isSelected ? null : speaker.speakerId,
                                    )
                                }
                                className={cn(
                                    "flex flex-col gap-y-2 rounded-md border p-3 text-left transition",
                                    onSelectSpeaker && "hover:bg-muted",
                                    isSelected && "border-primary bg-muted",
                                )}
                            >
                                <div className="flex items-center gap-x-2">
                                    <Avatar className="size-7">
                                        <AvatarImage src={image} alt={speaker.name} />
                                    </Avatar>
                                    <span className="text-sm font-medium truncate">
                                        {speaker.name}
                                    </span>
                                    {speaker.isAgent && (
                                        <Badge
                                            variant="outline"
                                            className="gap-x-1 text-[10px]"
                                        >
                                            <BotIcon className="size-3" />
                                            AI
                                        </Badge>
                                    )}
                                    <span className="ml-auto flex items-center gap-x-3 text-xs text-muted-foreground shrink-0">
                                        <span className="flex items-center gap-x-1">
                                            <ClockFadingIcon className="size-3" />
                                            {speaker.totalMs > 0
                                                ? formatDuration(speaker.totalMs / 1000)
                                                : "—"}
                                        </span>
                                        <span className="flex items-center gap-x-1">
                                            <MessageSquareIcon className="size-3" />
                                            {speaker.segmentCount}
                                        </span>
                                    </span>
                                </div>
                                <Progress value={Math.round(speaker.share * 100)} />
                            </button>
                        );
                    })}
                </div>
            </ScrollArea>
        </div>
    );
};
