import Link from "next/link";
import Image from "next/image";
import {
    CallControls,
    SpeakerLayout,
} from "@stream-io/video-react-sdk";

import { MAX_MEETING_PARTICIPANTS } from "@/modules/meetings/constants";

import { CallParticipants } from "./call-participants";

interface Props {
    onLeave: () => void;
    meetingName: string;
    isOwner: boolean;
};

export const CallActive = ({ onLeave, meetingName, isOwner }: Props) => {
    return (
        <div className="flex flex-col justify-between p-4 h-full text-white">
            <div className="bg-[#101213] rounded-2xl px-4 py-3 flex items-center gap-4 justify-between">
                <div className="flex items-center gap-4 min-w-0">
                    <Link href="/" className="flex items-center justify-center p-1 bg-white/10 rounded-full w-fit shrink-0">
                        <Image src="/logo.svg" width={22} height={22} alt="Logo" />
                    </Link>
                    <h4 className="text-base truncate">
                        {meetingName}
                    </h4>
                    {isOwner && (
                        <span className="text-xs text-white/50 shrink-0">
                            You&apos;re the host — leaving ends the meeting
                        </span>
                    )}
                </div>
                <CallParticipants maxParticipants={MAX_MEETING_PARTICIPANTS} />
            </div>
            <SpeakerLayout />
            <div className="bg-[#101213] rounded-full px-4">
                <CallControls onLeave={onLeave} />
            </div>
        </div>
    );
};
