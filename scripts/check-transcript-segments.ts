/**
 * 发言段合并 / 聚合的自检脚本：`npm run check:segments`
 *
 * 这套规则（实时段去重、Guest 回退、占比归一）没法靠类型检查发现错误，
 * 而项目目前没有测试框架，所以用这个零依赖脚本把行为钉住。
 * 依赖 Node 的 --experimental-strip-types（Node 22.6+），因此不能省略 .ts 后缀。
 */
import {
    mergeSegments,
    parseSegments,
    serializeSegments,
    summarizeSpeakers,
} from "../src/modules/meetings/lib/transcript-segments.ts";

let failures = 0;

function check(name: string, condition: boolean, extra?: unknown) {
    if (condition) {
        console.log(`  ok   ${name}`);
    } else {
        failures += 1;
        console.error(`  FAIL ${name}`, extra ?? "");
    }
}

console.log("mergeSegments —— 实时段去重");
{
    const stream = [
        { speaker_id: "user-1", text: "我们先看第一季度的数据。", start_ts: 0, stop_ts: 4000 },
        { speaker_id: "agent-1", text: "好的，我来补充一下。", start_ts: 5000, stop_ts: 8000 },
    ];
    const realtime = [
        // 与 stream 里 agent 那段是同一句话，应该被去重掉
        { speaker_id: "agent-1", text: "好的 我来补充一下", start_ts: 5200, stop_ts: 8100 },
        // 智能体的另一句，stream 里没有，应该保留
        { speaker_id: "agent-1", text: "这是第二季度的结论。", start_ts: 20000, stop_ts: 23000 },
        // 占位符，应该被丢弃
        { speaker_id: "agent-1", text: "(no speech)", start_ts: 30000, stop_ts: 31000 },
        // 过短，应该被丢弃
        { speaker_id: "agent-1", text: "嗯", start_ts: 31000, stop_ts: 31500 },
    ];

    const merged = mergeSegments({ stream, realtime, agentId: "agent-1" });
    check("去重后留 3 段", merged.length === 3, merged.map((s) => s.text));
    check("按时间升序", merged.every((s, i) => i === 0 || merged[i - 1].start_ts <= s.start_ts));
    check(
        "保留了 stream 的归属",
        merged.filter((s) => s.source === "stream").length === 2,
    );
    check(
        "补进了实时独有的一段",
        merged.some((s) => s.source === "realtime" && s.text.includes("第二季度")),
    );
}

console.log("summarizeSpeakers —— 聚合与回退");
{
    const segments = [
        { speaker_id: "user-1", text: "a", start_ts: 0, stop_ts: 10000, source: "stream" as const },
        { speaker_id: "user-1", text: "b", start_ts: 12000, stop_ts: 14000, source: "stream" as const },
        { speaker_id: "agent-1", text: "c", start_ts: 20000, stop_ts: 22000, source: "stream" as const },
        { speaker_id: "ghost", text: "d", start_ts: 25000, stop_ts: 26000, source: "stream" as const },
    ];

    const stats = summarizeSpeakers(segments, {
        "user-1": { name: "张三" },
        "agent-1": { name: "会议助手", isAgent: true },
    });

    const byId = Object.fromEntries(stats.map((s) => [s.speakerId, s]));

    check("时长降序", stats[0].speakerId === "user-1", stats.map((s) => s.speakerId));
    check("user-1 两条共 12 秒", byId["user-1"].segmentCount === 2 && byId["user-1"].totalMs === 12000);
    check("agent 被标记", byId["agent-1"].isAgent === true);
    check("查不到的人回退 Guest", byId["ghost"].name === "Guest", byId["ghost"]);
    check("占比合计为 1", Math.abs(stats.reduce((s, x) => s + x.share, 0) - 1) < 1e-9);
}

console.log("serialize / parse 往返");
{
    const segments = mergeSegments({
        stream: [{ speaker_id: "user-1", text: "round trip", start_ts: 100, stop_ts: 200 }],
    });
    const restored = parseSegments(serializeSegments(segments));
    check("往返一致", JSON.stringify(restored) === JSON.stringify(segments), restored);
    check("坏数据返回空数组", parseSegments("{not json").length === 0);
    check("null 返回空数组", parseSegments(null).length === 0);
    check("脏成员被过滤", parseSegments(JSON.stringify([{ nope: 1 }])).length === 0);
}

console.log(failures === 0 ? "\n全部通过" : `\n${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
