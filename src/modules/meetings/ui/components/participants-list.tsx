"use client";

import { useQuery } from "@tanstack/react-query";
import { format } from "date-fns";
import { CircleIcon } from "lucide-react";

import { useTRPC } from "@/trpc/client";
import { Avatar, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { ScrollArea } from "@/components/ui/scroll-area";

interface Props {
    meetingId: string;
}

/** 参会名单：谁进过这场会议、谁是创建者、谁还在会里。 */
export const ParticipantsList = ({ meetingId }: Props) => {
    const trpc = useTRPC();
    const { data, isLoading } = useQuery(
        trpc.meetings.getParticipants.queryOptions({ id: meetingId })
    );

    const participants = data ?? [];

    return (
        <div className="bg-white rounded-lg border px-4 py-5 flex flex-col gap-y-4">
            <p className="text-sm font-medium">Participants ({participants.length})</p>

            {isLoading && (
                <p className="text-xs text-muted-foreground">Loading…</p>
            )}

            {!isLoading && participants.length === 0 && (
                <p className="text-xs text-muted-foreground">
                    No one has joined this meeting yet.
                </p>
            )}

            <ScrollArea>
                <div className="flex flex-col gap-y-2">
                    {participants.map((participant) => (
                        <div
                            key={participant.id}
                            className="flex items-center gap-x-3 rounded-md border px-3 py-2"
                        >
                            <Avatar className="size-7">
                                <AvatarImage
                                    src={participant.image}
                                    alt={participant.name}
                                />
                            </Avatar>
                            <div className="flex flex-col min-w-0">
                                <span className="text-sm font-medium truncate">
                                    {participant.name}
                                </span>
                                <span className="text-xs text-muted-foreground">
                                    {participant.joinedAt
                                        ? format(participant.joinedAt, "PPp")
                                        : ""}
                                </span>
                            </div>
                            <div className="ml-auto flex items-center gap-x-2 shrink-0">
                                {participant.role === "owner" && (
                                    <Badge variant="outline" className="text-[10px]">
                                        Host
                                    </Badge>
                                )}
                                {participant.isOnline ? (
                                    <span className="flex items-center gap-x-1 text-xs text-emerald-600">
                                        <CircleIcon className="size-2 fill-emerald-600" />
                                        In call
                                    </span>
                                ) : (
                                    <span className="text-xs text-muted-foreground">
                                        Left
                                    </span>
                                )}
                            </div>
                        </div>
                    ))}
                </div>
            </ScrollArea>
        </div>
    );
};

export const ParticipantsListFallback = () => {
    return (
        <div className="bg-white rounded-lg border px-4 py-5">
            <p className="text-xs text-muted-foreground">Loading participants…</p>
        </div>
    );
};
