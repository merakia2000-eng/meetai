import Link from "next/link";

import { Button } from "@/components/ui/button";

interface Props {
    /** self = 自己主动离开；remote = 发起人结束了整场会议。 */
    reason?: "self" | "remote";
    isOwner?: boolean;
};

export const CallEnded = ({ reason = "self", isOwner = false }: Props) => {
    const title =
        reason === "remote"
            ? "The host ended this meeting"
            : isOwner
              ? "You ended this meeting"
              : "You left the meeting";

    const description =
        reason === "remote"
            ? "The summary will appear in the meeting details shortly."
            : "A summary will be generated once everyone has left.";

    return (
        <div className="flex flex-col items-center justify-center h-full bg-radial from-sidebar-accent to-sidebar">
            <div className="py-4 px-8 flex flex-1 items-center justify-center">
                <div className="flex flex-col items-center justify-center gap-y-6 bg-background rounded-lg p-10 shadow-sm">
                    <div className="flex flex-col gap-y-2 text-center">
                        <h6 className="text-lg font-medium">{title}</h6>
                        <p className="text-sm">{description}</p>
                    </div>
                    <Button asChild>
                        <Link href="/meetings">Back to meetings</Link>
                    </Button>
                </div>
            </div>
        </div>
    );
};
