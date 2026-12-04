/** 一场会议里允许的真人参与者上限（不含 AI 智能体）。 */
export const MAX_MEETING_PARTICIPANTS = 20;

/**
 * Stream 通话层面的硬上限，必须把 AI 智能体也算进去，
 * 否则第 20 个真人加入时会因为智能体已占一个名额而被 Stream 拒绝。
 */
export const MAX_CALL_MEMBERS = MAX_MEETING_PARTICIPANTS + 1;

/**
 * 服务端用它标记"免费额度用尽"这一种 FORBIDDEN，
 * 客户端据此弹出"升级 / 删除旧会议"的引导弹窗；
 * 容量与状态问题只提示原因，不给升级入口。
 *
 * 放在 constants 而不是 server/quotas 里，是因为客户端也要引用它，
 * 而 server 目录会连带引入数据库依赖。
 */
export const QUOTA_EXCEEDED_PREFIX = "QUOTA_EXCEEDED:";
