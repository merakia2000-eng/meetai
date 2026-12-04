/**
 * 只为这个自检脚本准备的 `server-only` 垫片。
 *
 * `src/lib/*.ts` 用了 `server-only` 包，它在 Next 的打包器里由
 * "react-server" 条件解析成空实现；直接用 node/tsx 跑就会抛
 * "This module cannot be imported from a Client Component module"。
 *
 * 这些脚本本来就是服务端脚本，所以这里把它换成空实现，
 * 让测试能跑真实的业务代码（而不是把业务代码改成可测试的样子）。
 *
 * 用 CJS 前置加载：tsx scripts/preload-server-only.cjs ...
 */
const Module = require("node:module");

const EMPTY = "server-only-empty";
const originalResolve = Module._resolveFilename;

Module._resolveFilename = function (request, ...rest) {
    if (request === "server-only" || request === "client-only") {
        return EMPTY;
    }
    return originalResolve.call(this, request, ...rest);
};

Module._cache[EMPTY] = {
    id: EMPTY,
    filename: EMPTY,
    loaded: true,
    exports: {},
    children: [],
    paths: [],
};

// dotenv 也在这里统一加载，省得每个脚本自己 import。
require("dotenv/config");
