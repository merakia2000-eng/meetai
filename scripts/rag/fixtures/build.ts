/**
 * 把 meeting-review.source.ts 展开成带时间轴的 JSONL。
 *
 * 时间轴统一由这里累加生成，而不是手写 start_ts —— 手写一定会错一位，
 * 而评测集里的引用断言依赖"第几段 = 哪一句"，错一位就全错。
 *
 * 用法：npm run rag:fixture
 */
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { SCRIPT, SPEAKER_NAMES } from "./meeting-review.source";

const here = dirname(fileURLToPath(import.meta.url));
const outFile = join(here, "meeting-review.jsonl");

let cursor = 0;

const rows = SCRIPT.map(([speaker, seconds, text], index) => {
    const start_ts = cursor;
    const stop_ts = cursor + seconds * 1000;
    cursor = stop_ts;

    return {
        index,
        speaker_id: speaker,
        speaker_name: SPEAKER_NAMES[speaker],
        text,
        start_ts,
        stop_ts,
    };
});

writeFileSync(
    outFile,
    rows.map((row) => JSON.stringify(row)).join("\n") + "\n",
    "utf8",
);

const totalSeconds = Math.round(cursor / 1000);
const chars = rows.reduce((sum, row) => sum + row.text.length, 0);

console.log(
    `wrote ${rows.length} segments → ${outFile}\n` +
        `duration ${Math.floor(totalSeconds / 60)}m${totalSeconds % 60}s, ${chars} chars`,
);
