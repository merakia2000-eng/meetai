import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { dehydrate, HydrationBoundary } from "@tanstack/react-query";

import { auth } from "@/lib/auth";
import { getQueryClient, trpc } from "@/trpc/server";

import { CallView } from "@/modules/call/ui/view/call-view";

interface Props {
    params: Promise<{
        meetingId: string;
    }>;
};

const Page = async ({ params }: Props) => {
    const { meetingId } = await params;

    const session = await auth.api.getSession({
        headers: await headers(),
    });

    if (!session) {
        // 受邀者点开分享链接时先登录，登录后直接回到这场会议。
        redirect(`/sign-in?callbackUrl=/call/${meetingId}`);
    }


    // 预热资格查询（它对所有登录用户都可用），让门禁在 SSR 阶段就出结果。
    // 之前这里预热 meetings.getOne，而 getOne 带 owner 过滤，
    // 受邀者会在服务端就 404，整个邀请链路对非创建者直接断掉。
    const queryClient = getQueryClient();
    void queryClient.prefetchQuery(
        trpc.meetings.getJoinEligibility.queryOptions({ id: meetingId }),
    );

    return (
        <HydrationBoundary state={dehydrate(queryClient)}>
            <CallView meetingId={meetingId} />
        </HydrationBoundary>
    );
};

export default Page;