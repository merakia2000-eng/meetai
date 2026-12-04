"use client";

import { useQuery } from "@tanstack/react-query";

import { useTRPC } from "@/trpc/client";
import { JoinLimitDialog } from "@/modules/meetings/ui/components/join-limit-dialog";
import { QUOTA_EXCEEDED_PREFIX } from "@/modules/meetings/constants";

import { CallProvider } from "../components/call-provider";

interface Props {
    meetingId: string;
};

export const CallView = ({
    meetingId
}: Props) => {
    const trpc = useTRPC();

    // 这里**不能**用 meetings.getOne：它有 owner 过滤，受邀者会直接
    // NOT_FOUND，连门禁都走不到。资格查询才是这个页面的入口，
    // 它本身就带了会议名与状态，够用来渲染通话界面。
    const { data: eligibility, isLoading } = useQuery(
        trpc.meetings.getJoinEligibility.queryOptions({ id: meetingId })
    );

    if (isLoading) {
        return (
            <div className="flex h-screen items-center justify-center text-sm text-white/70">
                Checking meeting status…
            </div>
        );
    }

    // 会议不存在、或者被拒绝加入：给出明确原因。
    // 配额用尽时弹窗还提供"升级 / 删除旧会议"的出路。
    if (!eligibility || !eligibility.ok) {
        return (
            <div className="flex h-screen items-center justify-center">
                <JoinLimitDialog
                    meetingId={meetingId}
                    open
                    reason={eligibility?.reason ?? "meeting-ended"}
                    message={(eligibility?.message ?? "This meeting doesn't exist or has been deleted").split(
                        QUOTA_EXCEEDED_PREFIX,
                    ).join("")}
                />
            </div>
        );
    }

    return (
        <CallProvider
            meetingId={meetingId}
            meetingName={eligibility.meetingName}
            isOwner={eligibility.isOwner}
        />
    );
};
