"use client";

import { MicIcon, MicOffIcon } from "lucide-react";
import {
    SfuModels,
    useCallStateHooks,
    type StreamVideoParticipant,
} from "@stream-io/video-react-sdk";

import { generateAvatarUri } from "@/lib/avatar";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

function hasMicrophoneOn(participant: StreamVideoParticipant) {
    return participant.publishedTracks.includes(SfuModels.TrackType.AUDIO);
}

/**
 * 通话中的在线名单。
 *
 * 这里显示的是"谁在会里、谁正在说话"（来自 Stream 的实时状态）；
 * "谁说了什么"由会后发言表按转写 speaker_id 归属，两者互补。
 */
export const CallParticipants = ({ maxParticipants }: { maxParticipants: number }) => {
    const { useParticipants } = useCallStateHooks();
    const participants = useParticipants();

    return (
        <div className="flex items-center gap-x-3 overflow-x-auto">
            <div className="flex items-center -space-x-2">
                {participants.map((participant) => {
                    const micOn = hasMicrophoneOn(participant);

                    return (
                        <div
                            key={participant.sessionId}
                            className="relative"
                            title={`${participant.name || "Guest"}${
                                participant.isSpeaking ? " (speaking)" : ""
                            }`}
                        >
                            <Avatar
                                className={cn(
                                    "size-8 border-2",
                                    participant.isSpeaking
                                        ? "border-emerald-400"
                                        : "border-[#101213]",
                                )}
                            >
                                <AvatarImage
                                    src={
                                        participant.image ??
                                        generateAvatarUri({
                                            seed: participant.name || participant.userId,
                                            variant: "initials",
                                        })
                                    }
                                    alt={participant.name}
                                />
                                <AvatarFallback>
                                    {(participant.name || "?").slice(0, 1).toUpperCase()}
                                </AvatarFallback>
                            </Avatar>
                            <span
                                className={cn(
                                    "absolute -bottom-1 -right-1 rounded-full p-0.5",
                                    micOn ? "bg-emerald-500" : "bg-neutral-600",
                                )}
                            >
                                {micOn ? (
                                    <MicIcon className="size-2.5 text-white" />
                                ) : (
                                    <MicOffIcon className="size-2.5 text-white" />
                                )}
                            </span>
                        </div>
                    );
                })}
            </div>
            <Badge variant="outline" className="shrink-0 border-white/20 text-white/80">
                {participants.length}/{maxParticipants}
            </Badge>
        </div>
    );
};
