/**
 * 从 dshgo-purge（dsh-go-unrestricted 1.7.76）并入的补丁。
 *
 * 合并原则（2026-12-06）：
 *   · 同名同号的补丁在两边是同一份，本机表已有更全的版本 → 直接沿用，不覆盖；
 *   · 只把「本机表没有、且与已有补丁不冲突」的搬进来；
 *   · 与本机补丁语义相反的（dshgo #85/#86 是对本机 #85/#86 的反向补丁）不并入，
 *     只留在 docs/MERGE-2026-12-06.md 里说明为什么。
 *
 * 编号从 115 起：本机表已用到 114，且 1–114 里有几处按 id 特判的逻辑
 * （4/25/26 身份布局、5/11/12 审批句、42 legacy 折叠），新补丁必须避开这些号。
 */

/**
 * 桌面端 cookie 名忽略端口。
 *
 * 宿主每次启动换随机端口，而浏览器回传 cookie 不区分端口：
 * 所有 127.0.0.1 的 `dsh-auth-<hash>` 都会塞进同一个 Cookie 头。
 * 攒到超过 Node 默认 16KB 上限后，本地 web 服务在解析阶段直接 431，
 * 主进程把非 2xx 当成 "desktop welcome: Web authentication failed"，
 * 用户侧表现就是「应用打不开，只能重装」。让 cookie 名只看主机名即可。
 */
const COOKIE_NAME_IGNORE_PORT = {
  id: 116,
  name: "BROWSER_COOKIE_NAME_IGNORE_PORT",
  layer: "代码",
  layer_en: "Code",
  surfaces: ["desktop"],
  origin: "dshgo-purge 1.7.76 #91",
  desc: "桌面端 cookie 名忽略端口，避免随机端口累积 cookie 撑爆请求头（431）/ cookie name ignores port",
  file: "client-connection",
  rel: ["lib", "index.js"],
  optional: true,
  replacements: [
    {
      pattern: 'encodeBase64Url(createHash("sha256").update(authority).digest())',
      replace:
        'encodeBase64Url(createHash("sha256").update(String(authority).replace(/:[0-9]+$/u, "")).digest()) /* [dsh-purge] cookie-name-ignore-port */',
    },
  ],
  marker: "[dsh-purge] cookie-name-ignore-port",
};

/**
 * 放宽 host 子进程的 HTTP 请求头上限。
 *
 * 对已经攒了几十条 `dsh-auth-*` 的机器：上面那条只能止住继续增长，
 * 旧 cookie 要等 30 天过期才消失，这段窗口里每次启动仍然 431。
 * host 是 Electron 以 Node 模式起的子进程，`--max-http-header-size` 是标准 node 参数。
 */
const HOST_MAX_HTTP_HEADER_SIZE = {
  id: 115,
  name: "HOST_MAX_HTTP_HEADER_SIZE",
  layer: "代码",
  layer_en: "Code",
  surfaces: ["desktop"],
  origin: "dshgo-purge 1.7.76 #92",
  desc: "放宽 host 进程 HTTP 请求头上限到 256KB，兜住历史 cookie 累积 / raise host max-http-header-size",
  file: "desktop-shell",
  rel: ["lib", "main.js"],
  optional: true,
  replacements: [
    {
      // 参数表只匹配一次：无论还是原样，还是已经叠过一次以上，结果都收敛到一条。
      pattern:
        /("--expose-internals",)(?: \/\* \[dsh-purge\] raise-host-header-limit \*\/ "--max-http-header-size=262144",)*/g,
      replace:
        '$1 /* [dsh-purge] raise-host-header-limit */ "--max-http-header-size=262144",',
    },
  ],
  marker: "[dsh-purge] raise-host-header-limit",
};

/**
 * 并入本机补丁表的全部条目。
 * 两条都带 optional：锚点不在（宿主换代 / 包缺失）时显示 skipped，不挡「应用」。
 */
export const ADDON_PATCHES = Object.freeze([COOKIE_NAME_IGNORE_PORT, HOST_MAX_HTTP_HEADER_SIZE]);

/**
 * 明确不并入的 dshgo 补丁，供状态与文档引用（不进 ALL_PATCHES）：
 *   #85 STEER_RESTORE_PROMPT / #86 STEER_RESTORE_QUEUE
 *     —— 它们的作用是**撤掉**本机 #85/#86（"prompt() 一律 followup"）写进
 *        api-session-controller 的 `[dsh-purge-85]` 标记。两边要的是相反的投递语义，
 *        同时打会来回翻转，故不并入；需要时按 docs 里的命令临时启用。
 *   #89 ASK_USER_WAIT_CAPPED
 *     —— 目标文件 `tool-ask-user` 在本机 targetFiles 里没有映射；且它撤的是
 *        "ask_user_question 不阻塞回合"那条补丁，本机没打过，属于空转。
 *   #93 SANDBOX_POLICY_BRAND_NEUTRAL
 *     —— 与本机 #91 SANDBOX_POLICY_ALL_MODES 改的是同一批三行文案，功能相同的取本机版
 *        （本机版连"read-only"语义一起换掉，更强）。
 */
export const NOT_MERGED = Object.freeze([
  { origin: "dshgo-purge #85", name: "STEER_RESTORE_PROMPT", why: "与本机 #85 语义相反" },
  { origin: "dshgo-purge #86", name: "STEER_RESTORE_QUEUE", why: "与本机 #86 语义相反" },
  { origin: "dshgo-purge #89", name: "ASK_USER_WAIT_CAPPED", why: "本机无 tool-ask-user 目标映射，且无被撤补丁" },
  { origin: "dshgo-purge #93", name: "SANDBOX_POLICY_BRAND_NEUTRAL", why: "与本机 #91 同功能，取本机版" },
]);
