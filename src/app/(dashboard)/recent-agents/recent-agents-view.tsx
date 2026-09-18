"use client";

import Link from "next/link";
import { useSuspenseQuery } from "@tanstack/react-query";
import { VideoIcon } from "lucide-react";

import { useTRPC } from "@/trpc/client";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/empty-state";
import { ErrorState } from "@/components/error-state";
import { GeneratedAvatar } from "@/components/generated-avtar";
import { LoadingState } from "@/components/loading-state";

export const RecentAgentsView = () => {
    const trpc = useTRPC();

    const { data } = useSuspenseQuery(
        trpc.agents.getRecentAgents.queryOptions(),
    );

    if (data.length === 0) {
        return (
            <EmptyState
                title="No recent agents"
                description="Agents created in the last 24 hours will appear here."
            />
        );
    }

    return (
        <div className="flex-1 px-4 md:px-8 pb-4">
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {data.map((agent) => (
                    <Link
                        key={agent.id}
                        href={`/agents/${agent.id}`}
                        className="group rounded-lg border bg-background p-4 shadow-sm transition-colors hover:border-primary/50"
                    >
                        <div className="flex items-center gap-x-3">
                            <GeneratedAvatar
                                variant="botttsNeutral"
                                seed={agent.name}
                                className="size-9"
                            />
                            <div className="min-w-0">
                                <p className="truncate font-semibold capitalize">
                                    {agent.name}
                                </p>
                                <p className="truncate text-sm text-muted-foreground">
                                    {agent.instructions}
                                </p>
                            </div>
                        </div>
                        <div className="mt-4 flex items-center justify-between gap-x-3">
                            <Badge variant="outline" className="gap-1.5">
                                <VideoIcon className="text-blue-700" />
                                {agent.meetingCount}{" "}
                                {agent.meetingCount === 1 ? "meeting" : "meetings"}
                            </Badge>
                            <span className="text-xs text-muted-foreground">
                                Created{" "}
                                {new Date(agent.createdAt).toLocaleDateString()}
                            </span>
                        </div>
                    </Link>
                ))}
            </div>
        </div>
    );
};

export const RecentAgentsViewLoading = () => (
    <LoadingState
        title="Loading recent agents"
        description="This may take a few seconds"
    />
);

export const RecentAgentsViewError = () => (
    <ErrorState
        title="Error loading recent agents"
        description="Something went wrong"
    />
);
