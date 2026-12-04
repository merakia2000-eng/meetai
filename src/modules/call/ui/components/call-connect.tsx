"use client";

import { LoaderIcon } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import {
    Call,
    CallingState,
    StreamCall,
    StreamVideo,
    StreamVideoClient,
} from "@stream-io/video-react-sdk";

import { useTRPC } from "@/trpc/client";
import { ErrorState } from "@/components/error-state";

import "@stream-io/video-react-sdk/dist/css/styles.css";
import { CallUI } from "./call-ui";

interface Props {
    meetingId: string;
    meetingName: string;
    userId: string;
    userName: string;
    userImage: string;
    isOwner: boolean;
};

export const CallConnect = ({
    meetingId,
    meetingName,
    userId,
    userName,
    userImage,
    isOwner,
}: Props) => {
    const trpc = useTRPC();
    const [tokenError, setTokenError] = useState<string | null>(null);

    const { mutateAsync: generateToken } = useMutation(
        trpc.meetings.generateToken.mutationOptions({
            onError: (error) => {
                // 资格查询通过之后额度/容量仍可能刚好被抢掉（或者会话过期）。
                // tokenProvider 自己会把错误抛给 SDK，这里额外留一份，
                // 免得用户只看到一个转不完的圈。
                setTokenError(error.message);
            },
        }),
    );

    // tokenProvider 不接受参数，所以这里把 meetingId 包进去；
    // SDK 只认 token 字符串，服务端返回的 role 在这里用不上。
    // 服务端会在这一步再次校验会议状态、人数上限与免费额度。
    const tokenProvider = useCallback(
        async () => (await generateToken({ meetingId })).token,
        [generateToken, meetingId],
    );

    const [client, setClient] = useState<StreamVideoClient>();
    useEffect(() => {
        if (tokenError) return;

        const _client = new StreamVideoClient({
            apiKey: process.env.NEXT_PUBLIC_STREAM_VIDEO_API_KEY!,
            user: {
                id: userId,
                name: userName,
                image: userImage,
            },
            tokenProvider,
        });

        setClient(_client);

        return () => {
            _client.disconnectUser();
            setClient(undefined);
        };
    }, [userId, userName, userImage, tokenProvider, tokenError]);

    const [call, setCall] = useState<Call>();
    useEffect(() => {
        if (!client) return;

        const _call = client.call("default", meetingId);
        _call.camera.disable();
        _call.microphone.disable();
        setCall(_call);

        return () => {
            if (_call.state.callingState !== CallingState.LEFT) {
                // 只离开，不结束会议：结束会议只能由发起人显式触发，
                // 服务端 webhook 再按"发起人离开"统一收口。
                _call.leave().catch(() => {
                    // 通话可能已被发起人结束，这里静默即可。
                });
                setCall(undefined);
            }
        };
    }, [client, meetingId]);

    if (tokenError) {
        return (
            <div className="flex h-screen items-center justify-center bg-radial from-sidebar-accent to-sidebar">
                <ErrorState title="Unable to join the meeting" description={tokenError} />
            </div>
        );
    }

    if (!client || !call) {
        return (
            <div className="flex h-screen items-center justify-center bg-radial from-sidebar-accent to-sidebar">
                <LoaderIcon className="size-6 animate-spin text-white" />
            </div>
        );
    }

    return (
        <StreamVideo client={client}>
            <StreamCall call={call}>
                <CallUI meetingName={meetingName} isOwner={isOwner} />
            </StreamCall>
        </StreamVideo>
    );
};
