/**
 * Stream webhook 载荷里跟参会者有关的部分。
 *
 * 这个文件存在的唯一理由：`call.session_participant_joined` /
 * `call.session_participant_left` 把用户放在 **`participant.user`** 下面，
 * 而不是顶层 `user`（已对着 node-sdk 的
 * CallSessionParticipantJoinedEvent / CallSessionParticipantLeftEvent 核实；
 * 顶层 `user` 是 message.new 那类事件才有的）。
 *
 * 之前 webhook 读的是顶层 `payload.user?.id`，永远是 undefined，
 * 于是参会者表一条都不会写，"在会人数"恒为 0，20 人上限实际上没生效。
 * 把它单独放出来是为了能写回归测试。
 */

export interface StreamWebhookParticipant {
    role?: string;
    user?: {
        id?: string;
    };
}

export interface StreamWebhookCall {
    id?: string;
    custom?: {
        meetingId?: string;
        meeting_id?: string;
    };
}

/** 只声明我们要读的字段，其余靠索引签名兜住。 */
export interface StreamParticipantEventPayload {
    type?: string;
    created_at?: string;
    call?: StreamWebhookCall;
    call_cid?: string;
    custom?: {
        meetingId?: string;
        meeting_id?: string;
    };
    participant?: StreamWebhookParticipant;
    user?: {
        id?: string;
    };
}

/** 取出发言/离场事件里的用户 id。 */
export function getParticipantUserId(
    payload: StreamParticipantEventPayload,
): string | undefined {
    return payload.participant?.user?.id ?? payload.user?.id;
}

/** 判断这次离场的是不是会议发起人（只有发起人的 token 是 admin）。 */
export function isHostParticipant(
    payload: StreamParticipantEventPayload,
): boolean {
    return payload.participant?.role === "admin";
}
