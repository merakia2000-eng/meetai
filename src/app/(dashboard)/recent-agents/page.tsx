import { Suspense } from "react";
import { headers } from "next/headers";
import { redirect } from "next/navigation"
import { dehydrate, HydrationBoundary } from "@tanstack/react-query";
import { ErrorBoundary } from "react-error-boundary";

import { auth } from "@/lib/auth";
import { getQueryClient, trpc } from "@/trpc/server";
import {
    RecentAgentsView,
    RecentAgentsViewLoading,
    RecentAgentsViewError,
} from "./recent-agents-view";

const Page = async () => {
    const session = await auth.api.getSession({
        headers: await headers(),
    });

    if (!session) {
        redirect("/sign-in");
    }

    // 服务端直调 prefetch，水合后首屏客户端不再发 /api/trpc
    const queryClient = getQueryClient();
    await queryClient.prefetchQuery(
        trpc.agents.getRecentAgents.queryOptions(),
    );

    return (
        <HydrationBoundary state={dehydrate(queryClient)}>
            <Suspense fallback={<RecentAgentsViewLoading />}>
                <ErrorBoundary fallback={<RecentAgentsViewError />}>
                    <RecentAgentsView />
                </ErrorBoundary>
            </Suspense>
        </HydrationBoundary>
    );
};

export default Page;
