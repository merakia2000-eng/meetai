"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { CalendarIcon, TrashIcon, TriangleAlertIcon, UsersIcon } from "lucide-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";

import { useTRPC } from "@/trpc/client";
import { useConfirm } from "@/hooks/use-confirm";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
} from "@/components/ui/dialog";

import { MAX_FREE_MEETINGS } from "@/modules/premium/constants";
import { MAX_MEETING_PARTICIPANTS } from "@/modules/meetings/constants";
import { MAX_PAGE_SIZE } from "@/constants";

export type JoinBlockReason = "meeting-ended" | "meeting-full" | "quota-exceeded";

interface Props {
    meetingId: string;
    open: boolean;
    reason: JoinBlockReason;
    /** 服务端给的原因说明（已去掉客户端用的前缀）。 */
    message: string;
}

const TITLES: Record<JoinBlockReason, string> = {
    "quota-exceeded": "Free meeting limit reached",
    "meeting-full": "Meeting is full",
    "meeting-ended": "Meeting has ended",
};

/**
 * 无法加入会议时的说明弹窗。
 *
 * 只有"额度用尽"才给升级和删除旧会议两条出路；
 * 人数已满 / 会议已结束是容量和状态问题，付钱也解决不了，
 * 所以不给升级入口，避免误导用户。
 */
export const JoinLimitDialog = ({ meetingId, open, reason, message }: Props) => {
    const trpc = useTRPC();
    const router = useRouter();
    const queryClient = useQueryClient();

    const isQuota = reason === "quota-exceeded";

    const { data: usage } = useQuery({
        ...trpc.premium.getFreeUsage.queryOptions(),
        enabled: open && isQuota,
    });

    const { data: meetings, isLoading } = useQuery({
        // 列表里混着受邀会议，取满一页（100 条）再按 isOwner 过滤，
        // 免得受邀会议把可删除的自建会议挤出分页。
        ...trpc.meetings.getMany.queryOptions({ pageSize: MAX_PAGE_SIZE }),
        enabled: open && isQuota,
    });

    const [RemoveConfirmation, confirmRemove] = useConfirm(
        "Are you sure?",
        "This will permanently remove the meeting and free up one slot right away.",
    );

    const removeMeeting = useMutation(
        trpc.meetings.remove.mutationOptions({
            onSuccess: async () => {
                // 删掉一场会议后额度立刻释放，资格查询需要重新跑一遍，
                // 这样弹窗会自己变成"可以加入"，不用用户手动刷新。
                await Promise.all([
                    queryClient.invalidateQueries(trpc.premium.getFreeUsage.queryOptions()),
                    queryClient.invalidateQueries(trpc.meetings.getMany.queryOptions({})),
                    queryClient.invalidateQueries(
                        trpc.meetings.getJoinEligibility.queryOptions({ id: meetingId }),
                    ),
                ]);
            },
        }),
    );

    const handleRemove = async (id: string) => {
        const ok = await confirmRemove();

        if (!ok) return;

        await removeMeeting.mutateAsync({ id });
    };

    // 只有自己创建的会议能删（受邀的会议属于别人，删不掉也不该出现在这里），
    // 排除当前这场，避免"删了自己正在尝试加入的会议"。
    const otherMeetings = (meetings?.items ?? []).filter(
        (meeting) => meeting.isOwner && meeting.id !== meetingId,
    );

    return (
        <>
            <RemoveConfirmation />
            <Dialog open={open}>
                <DialogContent className="sm:max-w-lg" showCloseButton={false}>
                    <DialogHeader>
                        <DialogTitle className="flex items-center gap-x-2">
                            <TriangleAlertIcon className="size-4 text-amber-500" />
                            {TITLES[reason]}
                        </DialogTitle>
                        <DialogDescription>{message}</DialogDescription>
                    </DialogHeader>

                    {isQuota && (
                        <div className="flex flex-col gap-y-4">
                            <div className="flex flex-col gap-y-2">
                                <p className="text-xs text-muted-foreground">
                                    You&apos;ve created {usage?.meetingCount ?? 0}/
                                    {MAX_FREE_MEETINGS} meetings, so the free limit is used
                                    up and you can&apos;t join someone else&apos;s meeting yet.
                                </p>
                                <Progress
                                    value={Math.min(
                                        100,
                                        ((usage?.meetingCount ?? 0) / MAX_FREE_MEETINGS) * 100,
                                    )}
                                />
                            </div>

                            <div className="flex flex-col gap-y-2">
                                <p className="text-sm font-medium">
                                    Delete an existing meeting to free up a slot
                                </p>
                                <ScrollArea className="max-h-56">
                                    <div className="flex flex-col gap-y-2 pr-2">
                                        {isLoading && (
                                            <p className="text-xs text-muted-foreground">
                                                Loading…
                                            </p>
                                        )}
                                        {!isLoading && otherMeetings.length === 0 && (
                                            <p className="text-xs text-muted-foreground">
                                                No other meetings to delete — please upgrade
                                                instead.
                                            </p>
                                        )}
                                        {otherMeetings.map((meeting) => (
                                            <div
                                                key={meeting.id}
                                                className="flex items-center justify-between gap-x-2 rounded-md border px-3 py-2"
                                            >
                                                <div className="flex flex-col min-w-0">
                                                    <span className="text-sm font-medium truncate">
                                                        {meeting.name}
                                                    </span>
                                                    <span className="text-xs text-muted-foreground flex items-center gap-x-2">
                                                        <CalendarIcon className="size-3" />
                                                        {meeting.status}
                                                    </span>
                                                </div>
                                                <Button
                                                    variant="ghost"
                                                    size="icon"
                                                    disabled={removeMeeting.isPending}
                                                    onClick={() => handleRemove(meeting.id)}
                                                >
                                                    <TrashIcon className="size-4 text-destructive" />
                                                </Button>
                                            </div>
                                        ))}
                                    </div>
                                </ScrollArea>
                            </div>
                        </div>
                    )}

                    {reason === "meeting-full" && (
                        <div className="flex items-center gap-x-2 rounded-md border px-3 py-2 text-sm text-muted-foreground">
                            <UsersIcon className="size-4" />
                            This meeting holds up to {MAX_MEETING_PARTICIPANTS} people — try
                            again after someone leaves.
                        </div>
                    )}

                    <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                        <Button variant="outline" onClick={() => router.push("/meetings")}>
                            Back to meetings
                        </Button>
                        {isQuota && (
                            <Button asChild>
                                <Link href="/upgrade">Upgrade plan</Link>
                            </Button>
                        )}
                    </div>
                </DialogContent>
            </Dialog>
        </>
    );
};
