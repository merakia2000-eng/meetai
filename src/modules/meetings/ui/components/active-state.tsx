import Link from "next/link"
import { VideoIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { EmptyState } from "@/components/empty-state"

import { InviteMeetingButton } from "./invite-meeting-button"
import { ParticipantsList } from "./participants-list"
import { SpeakerList } from "./speaker-list"

interface Props {
    meetingId: string;
}

export const ActiveState = ({
    meetingId,
}: Props) => {
    return (
        <div className="flex flex-col gap-y-4">
            <div className="bg-white rounded-lg px-4 py-5 flex flex-col gap-y-8 items-center justify-center">
                <EmptyState
                    image="/upcoming.svg"
                    title="Meeting is active"
                    description="Invite others to join — the meeting ends when the host leaves"
                />
                <div className="flex flex-col-reverse lg:flex-row lg:justify-center items-center gap-2 w-full">
                    <InviteMeetingButton
                        meetingId={meetingId}
                        variant="secondary"
                        className="w-full lg:w-auto"
                    />
                    <Button asChild className="w-full lg:w-auto">
                        <Link href={`/call/${meetingId}`}>
                            <VideoIcon />
                            Join meeting
                        </Link>
                    </Button>
                </div>
            </div>
            <ParticipantsList meetingId={meetingId} />
            <SpeakerList meetingId={meetingId} />
        </div>
    )
}
