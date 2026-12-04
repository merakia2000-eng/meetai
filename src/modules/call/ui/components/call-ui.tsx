import { useEffect, useRef, useState } from "react";
import { StreamTheme, useCall, useCallStateHooks } from "@stream-io/video-react-sdk";

import { CallLobby } from "./call-lobby";
import { CallActive } from "./call-active";
import { CallEnded } from "./call-ended";

interface Props {
    meetingName: string;
    /** 只有会议发起人能结束整场会议，其他人离开只影响自己。 */
    isOwner: boolean;
};

export const CallUI = ({ meetingName, isOwner }: Props) => {
    const call = useCall();
    const { useCallEndedAt } = useCallStateHooks();
    const endedAt = useCallEndedAt();

    const [show, setShow] = useState<"lobby" | "call" | "ended">("lobby");
    const [endedReason, setEndedReason] = useState<"self" | "remote">("self");
    // 主动点"离开"时，远端随后到达的 call.ended 不应该覆盖我们的文案。
    const leftIntentionallyRef = useRef(false);

    // 发起人离开后，服务端 webhook 会结束整场会议，其余人通过这个事件得知。
    useEffect(() => {
        if (!endedAt || leftIntentionallyRef.current) return;

        setEndedReason("remote");
        setShow("ended");
    }, [endedAt]);

    const handleJoin = async () => {
        if (!call) return;

        await call.join();

        setShow("call");
    };

    const handleLeave = () => {
        if (!call) return;

        leftIntentionallyRef.current = true;

        if (isOwner) {
            // 发起人离开 = 结束整场会议。
            call.endCall().catch(() => {
                // 服务端 webhook 也会结束通话，这里的失败不影响最终结果。
            });
        } else {
            call.leave().catch(() => {
                // 通话可能刚好被发起人结束，静默即可。
            });
        }

        setShow("ended");
    };

    return (
        <StreamTheme className="h-full">
            {show === "lobby" && <CallLobby onJoin={handleJoin} />}
            {show === "call" && (
                <CallActive
                    onLeave={handleLeave}
                    meetingName={meetingName}
                    isOwner={isOwner}
                />
            )}
            {show === "ended" && <CallEnded reason={endedReason} isOwner={isOwner} />}
        </StreamTheme>
    )
};
