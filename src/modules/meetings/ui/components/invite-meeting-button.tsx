"use client";

import { useState } from "react";
import { CheckIcon, CopyIcon, UserPlusIcon } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";

import { MAX_MEETING_PARTICIPANTS } from "../../constants";

interface Props {
    meetingId: string;
    variant?: React.ComponentProps<typeof Button>["variant"];
    size?: React.ComponentProps<typeof Button>["size"];
    className?: string;
    withLabel?: boolean;
}

/**
 * 复制会议邀请链接。
 *
 * 链接指向 /call/<meetingId>，被邀请的人需要先登录再回到这场会议；
 * 人数上限与免费额度都由服务端把关，这里只负责把链接给出去。
 */
export const InviteMeetingButton = ({
    meetingId,
    variant = "outline",
    size,
    className,
    withLabel = true,
}: Props) => {
    const [copied, setCopied] = useState(false);

    const handleCopy = async () => {
        // 用 origin 而不是写死的域名：本地 localhost 和生产域名都能直接用。
        const url = `${window.location.origin}/call/${meetingId}`;

        try {
            await navigator.clipboard.writeText(url);
            setCopied(true);
            toast.success("Invite link copied", {
                description: `Up to ${MAX_MEETING_PARTICIPANTS} people can join this meeting`,
            });
            setTimeout(() => setCopied(false), 2000);
        } catch {
            // 剪贴板可能因为没有 https 或权限被拒，退化成让用户手动复制。
            toast.error("Couldn't copy the link — please copy it manually", {
                description: url,
            });
        }
    };

    const Icon = copied ? CheckIcon : withLabel ? UserPlusIcon : CopyIcon;

    return (
        <Button
            variant={variant}
            size={size}
            className={className}
            onClick={handleCopy}
        >
            <Icon />
            {withLabel && (copied ? "Copied" : "Invite others")}
        </Button>
    );
};
