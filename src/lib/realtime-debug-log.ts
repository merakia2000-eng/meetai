import { appendFile } from "node:fs/promises";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const LOG_DIR = join(process.cwd(), "logs");
const LOG_FILE = join(LOG_DIR, "realtime-debug.log");

mkdirSync(LOG_DIR, { recursive: true });

let writeQueue: Promise<void> = Promise.resolve();

export type DebugLevel = "info" | "warn" | "error";

export function realtimeDebug(
    level: DebugLevel,
    scope: string,
    data: Record<string, unknown>,
) {
    const record = {
        time: new Date().toISOString(),
        level,
        scope,
        ...data,
    };
    const line = JSON.stringify(record);
    const output =
        level === "error"
            ? console.error
            : level === "warn"
              ? console.warn
              : console.log;

    output(`[debug-log] ${line}`);

    writeQueue = writeQueue
        .then(() => appendFile(LOG_FILE, line + "\n", "utf8"))
        .catch((error) => {
            console.error("[debug-log] write failed", {
                error: error instanceof Error ? error.message : String(error),
            });
        });
}
