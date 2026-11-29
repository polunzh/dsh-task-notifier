/**
 * 任务通知台 · 宿主侧纯逻辑。
 *
 * 这里只放无 IO、无 ctx 的纯函数，方便单测直接覆盖安全相关的判定：
 * config 归一化、文本/标题净化、AppleScript 转义、请求守卫、状态文件解析。
 * 任何需要文件系统或 ctx 的行为都留在 index.js 里。
 */
import { URL } from "node:url";

export const NS = "dsh-task-notifier";
export const PREFIX = "/task-notifier/api";
export const STATE_VERSION = 1;
export const NOTIF_VERSION = 1;
export const NOTIFICATION_SOURCES = new Set(["task", "account", "plugin"]);
export const NOTIFICATION_TONES = new Set(["default", "success", "warning", "error", "info"]);

export const LIMITS = Object.freeze({
  /** 单次请求体上限。 */
  bodyBytes: 64 * 1024,
  /** 状态文件读取上限，防止损坏/被替换成巨型文件时把进程拖死。 */
  stateFileBytes: 1024 * 1024,
  /** 任务表最多保留的条数。 */
  maxTasks: 300,
  /** 会话标题最大长度（同时用于通知正文，避免 osascript 参数过长）。 */
  maxTitle: 120,
  /** 错误/中断原因最大长度。 */
  maxReason: 160,
  /** 单次请求最多处理的 id 数。 */
  maxIds: 200,
  /** 会话 id 最大长度（uuid 一般 36，留足余量）。 */
  maxIdLength: 128,
  /** 页面心跳有效期。 */
  heartbeatTtlMs: 8_000,
  /** 长轮询上限/下限。 */
  maxWaitMs: 25_000,
  minWaitMs: 500,
  /** 并发长轮询上限，防止被打开大量连接拖住事件循环。 */
  maxConcurrentWaits: 32,
  /** 系统通知自检的冷却时间，防止被反复触发刷屏。 */
  testCooldownMs: 1_500,
  /** /notify 兜底的冷却时间。 */
  notifyCooldownMs: 800,
  /** /publish 滑动窗口限流：避免外部刷屏触发大量 osascript 进程。 */
  publishWindowMs: 5_000,
  publishMaxPerWindow: 10,
  /** 并发 osascript 上限，防止系统通知队列堆积。 */
  maxConcurrentOsascript: 4,
  /** 同一个会话的自动系统通知去重窗口：一条结果可能从多条事件路径抵达。 */
  osNotifyDedupeMs: 2_000,
  /** 去重表最大条目数，超过时按最早插入顺序淘汰。 */
  maxOsNotifyEntries: 500,
  /** 通知中心：持久化条数上限。 */
  maxNotifications: 200,
  /** 通知正文最大长度。 */
  maxBody: 240,
  /** 插件来源显示名最大长度。 */
  maxSourceLabel: 40,
  /** 通知 id 最大长度。 */
  maxNotificationId: 200,
  /** 同一条合并通知的次数上限（展示 "完成 N 次"）。 */
  maxCount: 999,
  /** 同一标题的任务通知在多长时间内合并成一条（后台/自动化会话每轮新起一个会话）。 */
  taskTitleMergeMs: 24 * 60 * 60 * 1000,
});

export const DEFAULTS = Object.freeze({
  osNotify: "auto", // auto | always | off
  sound: true, // 浏览器端合成提示音（client 读取）
  osSound: "Glass", // macOS 系统提示音名
  osTitle: "DeepSeek Harness", // 系统通知标题
});

const OS_NOTIFY_MODES = new Set(["auto", "always", "off"]);
export const INTERRUPTED_KINDS = new Set(["process_exit", "quota", "error"]);
/** 任务结果的两种收尾形态；合并 key 只用这两类，避免脏 kind 撑出无数条目。 */
export const TASK_RESULT_KINDS = new Set(["completed", "interrupted"]);
/** 系统提示音名只允许 macOS 自带音名那种形态，杜绝把任意文本塞进 AppleScript。 */
const SAFE_SOUND = /^[A-Za-z][A-Za-z0-9 _-]{0,39}$/;
/** C0/C1 控制字符（保留可打印文本，统一折叠为空格）。 */
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;
/** 同上的非全局版本：带 /g 的正则在 .test() 之间会保留 lastIndex，不能用于判定。 */
const HAS_CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

/** 是否为普通对象。 */
export function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 净化一段用户可见文本：折叠控制字符与空白、去首尾、按码点截断。
 * @param {unknown} value 原始值
 * @param {number} max 最大长度
 * @returns {string} 安全文本（空串表示无内容）
 */
export function sanitizeText(value, max = LIMITS.maxTitle) {
  if (typeof value !== "string") return "";
  const flat = value.replace(CONTROL_CHARS, " ").replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  // 用 Array.from 按码点切，避免把 emoji / 代理对劈成半个字符
  return Array.from(flat).slice(0, max).join("").trim();
}

/**
 * 归一化插件 config：非法值一律回落到默认值，绝不把原始输入透传给 osascript。
 * @param {unknown} config cordis.patch.yml 里的 config
 * @returns {{osNotify: string, sound: boolean, osSound: string, osTitle: string}}
 */
export function normalizeConfig(config) {
  const source = isRecord(config) ? config : {};
  const osNotify = OS_NOTIFY_MODES.has(source.osNotify) ? source.osNotify : DEFAULTS.osNotify;
  const sound = source.sound === undefined ? DEFAULTS.sound : source.sound === true;
  const rawSound = typeof source.osSound === "string" ? source.osSound.trim() : "";
  const osSound = SAFE_SOUND.test(rawSound) ? rawSound : DEFAULTS.osSound;
  const osTitle = sanitizeText(source.osTitle, 64) || DEFAULTS.osTitle;
  return { osNotify, sound, osSound, osTitle };
}

/**
 * 会话 id 归一化：只接受非空字符串，并限制长度。
 * @param {unknown} value 原始 id
 * @returns {string|null}
 */
export function normalizeId(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > LIMITS.maxIdLength) return null;
  if (HAS_CONTROL_CHARS.test(trimmed)) return null;
  return trimmed;
}

/**
 * 归一化 id 列表：去重、限长、限量。
 * @param {unknown} value 请求体里的 ids
 * @param {number} max 最多保留条数
 * @returns {string[]}
 */
export function normalizeIds(value, max = LIMITS.maxIds) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const seen = new Set();
  for (const item of value) {
    if (out.length >= max) break;
    const id = normalizeId(item);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * 把文本转成 AppleScript 字符串字面量（含引号）。
 *
 * 先净化（去掉控制字符与换行），再按 AppleScript 规则转义反斜杠与双引号。
 * 顺序不能反，否则净化会吃掉转义出来的反斜杠。
 * @param {unknown} text 原始文本
 * @param {number} max 最大长度
 * @returns {string} 形如 `"已完成"` 的字面量
 */
export function appleScriptQuote(text, max = LIMITS.maxTitle) {
  const safe = sanitizeText(text, max);
  const escaped = safe.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `"${escaped}"`;
}

/**
 * 构造 `display notification` 脚本。
 * @param {{body: unknown, title: unknown, sound: unknown}} parts 通知正文/标题/提示音
 * @returns {string} 可直接交给 `osascript -e` 的脚本
 */
export function notificationScript(parts) {
  const body = appleScriptQuote(parts?.body ?? "", LIMITS.maxTitle);
  const title = appleScriptQuote(parts?.title ?? DEFAULTS.osTitle, 64);
  const sound = appleScriptQuote(parts?.sound ?? DEFAULTS.osSound, 40);
  return `display notification ${body} with title ${title} sound name ${sound}`;
}

/**
 * 从 URL 中解析出插件路由名。
 * @param {string} rawUrl 请求的原始 URL（可含 query）
 * @returns {string|null} `""` 表示路由根，`null` 表示不归本插件管
 */
export function routeOf(rawUrl) {
  let pathname;
  try {
    pathname = new URL(rawUrl ?? "/", "http://localhost").pathname;
  } catch {
    return null;
  }
  const normalized = pathname.replace(/\/+$/, "");
  if (normalized === PREFIX) return "";
  if (normalized.startsWith(`${PREFIX}/`)) return normalized.slice(PREFIX.length + 1);
  return null;
}

/**
 * 判定一个请求是否可以被本插件处理。
 *
 * 宿主 `connection.requestRejection()` 已经做了 Host/Origin fence + 鉴权（缺失时返回
 * 403/401）。这里的职责是**在守卫缺失时 fail-closed**：拿不到守卫就拒绝，而不是放行。
 * 另外对写操作要求 JSON Content-Type —— 跨站表单只能发简单请求（text/plain），
 * 这样即使将来守卫回退，也不会被简单请求打到写接口。
 * @param {unknown} connection ctx.connection 服务
 * @param {{method?: string, headers?: Record<string, unknown>}} request 原生请求
 * @returns {{ok: true} | {ok: false, status: number, reason: string}}
 */
export function requestAdmission(connection, request) {
  const guard = connection && typeof connection.requestRejection === "function" ? connection : null;
  if (!guard) return { ok: false, status: 503, reason: "no-connection-guard" };
  let rejection;
  try {
    rejection = guard.requestRejection(request);
  } catch {
    return { ok: false, status: 403, reason: "guard-error" };
  }
  if (rejection !== undefined) {
    return { ok: false, status: typeof rejection === "number" ? rejection : 403, reason: "rejected" };
  }
  const method = String(request?.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    const contentType = String(request?.headers?.["content-type"] ?? "").toLowerCase();
    if (!contentType.startsWith("application/json")) {
      return { ok: false, status: 415, reason: "unsupported-media-type" };
    }
  }
  return { ok: true };
}

/**
 * 解析持久化状态文件内容。
 * @param {unknown} raw 已 JSON.parse 的值
 * @returns {Array<{id: string, title: string|null, completedAt: number, unread: boolean, changeAt: number, interrupted?: boolean, interruptedKind?: string|null, interruptedMessage?: string|null, parentId?: string|null, depth?: number, origin?: string|null}>|null}
 */
export function parseState(raw) {
  if (!isRecord(raw) || raw.version !== STATE_VERSION || !Array.isArray(raw.tasks)) return null;
  const out = [];
  for (const task of raw.tasks) {
    if (!isRecord(task)) continue;
    const id = normalizeId(task.id);
    if (!id) continue;
    const interrupted = task.interrupted === true;
    const rawKind = typeof task.interruptedKind === "string" ? task.interruptedKind.trim() : null;
    const interruptedKind = interrupted && rawKind && INTERRUPTED_KINDS.has(rawKind) ? rawKind : null;
    const interruptedMessage = interrupted ? sanitizeText(task.interruptedMessage, LIMITS.maxReason) || null : null;
    // 谱系：父会话 id + 委派深度 + 来源，用来在面板里还原「会话 / 子代理」任务树。
    const parentId = normalizeId(task.parentId);
    const rawDepth = Number.isFinite(task.depth) ? Math.trunc(task.depth) : 0;
    const depth = rawDepth > 0 ? Math.min(rawDepth, 8) : 0;
    const rawOrigin = typeof task.origin === "string" ? task.origin.trim() : "";
    const origin = rawOrigin ? sanitizeText(rawOrigin, 24) || null : null;
    out.push({
      id,
      title: sanitizeText(task.title, LIMITS.maxTitle) || null,
      completedAt: Number.isFinite(task.completedAt) ? task.completedAt : 0,
      unread: task.unread === true,
      changeAt: Number.isFinite(task.changeAt) ? task.changeAt : 0,
      interrupted,
      interruptedKind,
      interruptedMessage,
      parentId: parentId || null,
      depth,
      origin,
    });
  }
  return out;
}

/**
 * 任务状态转移：运行状态翻转时推进时间戳并标记未读。
 *
 * 一次运行状态的翻转意味着上一轮已经收口：任何挂在旧轮次上的「等待用户输入」
 * 都不再可信，必须一起清掉，否则会留下永远不亮的死状态。
 * 当任务重新开始运行（running=true）时，清空之前的中断状态。
 * @param {{running: boolean, needsInput?: boolean, inputKind?: string|null, startedAt: number, completedAt: number, unread: boolean, changeAt: number, interrupted?: boolean, interruptedKind?: string|null, interruptedMessage?: string|null}} task 任务
 * @param {boolean} running 事件里的运行状态
 * @param {number} now 当前时间
 * @returns {{changed: boolean, completed: boolean}}
 */
export function transitionTask(task, running, now) {
  const isRunning = running === true;
  if (task.running === isRunning) return { changed: false, completed: false };
  task.running = isRunning;
  task.needsInput = false;
  task.inputKind = null;
  if (isRunning) {
    task.startedAt = now;
    task.completedAt = 0;
    task.changeAt = now;
    task.interrupted = false;
    task.interruptedKind = null;
    task.interruptedMessage = null;
    return { changed: true, completed: false };
  }
  task.completedAt = now;
  task.unread = true;
  task.changeAt = now;
  return { changed: true, completed: true };
}

/**
 * 识别错误详情是否为配额/欠费耗尽。
 * 适配 DeepSeek 及各模型提供方的常见额度耗尽提示。
 * @param {unknown} detail 错误代码或错误消息文本
 * @returns {boolean}
 */
export function isQuotaError(detail) {
  if (typeof detail !== "string") return false;
  return (
    /\binsufficient[\s_-]+(?:quota|balance|credits?)\b/i.test(detail) ||
    /\b(?:quota|usage[\s_-]+limit)[\s_-]+(?:exceeded|exhausted|reached)\b/i.test(detail) ||
    /\bexceed(?:ed|s)?[\s_-]+(?:(?:your|the)[\s_-]+)?(?:current[\s_-]+)?quota\b/i.test(detail) ||
    /\b(?:balance|credits?)[\s_-]+(?:exhausted|depleted)\b/i.test(detail) ||
    /\bout[\s_-]+of[\s_-]+(?:credits?|budget)\b/i.test(detail) ||
    /(?:余额不足|额度不足|欠费|超出配额|配额超限|无可用额度)/.test(detail)
  );
}

/**
 * 从 turn/end 的 reason 判定是否属于中断或报错。
 *
 * 三类收尾要区分：
 *  - `interrupted`：崩溃恢复补写的收尾（进程在轮次中途退出）；
 *  - `aborted` + disposed/parent：进程/父会话结束时级联取消，同样算「退出中断」；
 *  - `aborted` + hook：插件主动取消（例如账号退出），按报错算；
 *  - `error`：模型或工具失败，其中额度耗尽单独归类为欠费。
 * 用户自己点停止（aborted + user）是有意为之，不算中断，按正常收尾。
 * @param {unknown} reason turn/end 的 reason 字段
 * @returns {{interrupted: true, kind: "process_exit"|"quota"|"error", message: string|null}|null}
 */
export function classifyTurnEnd(reason) {
  if (!isRecord(reason)) return null;
  const kind = reason.kind;
  if (kind === "interrupted") {
    return { interrupted: true, kind: "process_exit", message: null };
  }
  if (kind === "aborted") {
    const cause = isRecord(reason.reason) ? reason.reason : {};
    if (cause.kind === "disposed" || cause.kind === "parent") {
      return { interrupted: true, kind: "process_exit", message: null };
    }
    if (cause.kind === "hook") {
      return {
        interrupted: true,
        kind: "error",
        message: sanitizeText(cause.reason, LIMITS.maxReason) || null,
      };
    }
    return null;
  }
  if (kind === "error") {
    const error = isRecord(reason.error) ? reason.error : {};
    const code = typeof error.code === "string" ? error.code.trim().toUpperCase() : "";
    const rawMsg = typeof error.message === "string" ? error.message : "";
    const detail = `${code} ${rawMsg}`.trim();
    if (code === "QUOTA" || code === "ACCOUNT_QUOTA" || isQuotaError(detail)) {
      return {
        interrupted: true,
        kind: "quota",
        message: sanitizeText(rawMsg || code, LIMITS.maxReason) || null,
      };
    }
    return {
      interrupted: true,
      kind: "error",
      message: sanitizeText(rawMsg || code || "UNKNOWN", LIMITS.maxReason) || null,
    };
  }
  return null;
}

/**
 * 面板/长轮询返回的 JSON 体。
 * @param {{rev: number, now: number, settings: object, tasks: object[]}} input 输入
 * @returns {object}
 */
export function statePayload(input) {
  return {
    rev: input.rev,
    now: input.now,
    settings: input.settings,
    tasks: input.tasks,
    notifications: Array.isArray(input.notifications) ? input.notifications : [],
  };
}

/* ------------------------------------------------------------------ */
/* 通知中心：归一化 / 持久化解析                                       */
/* ------------------------------------------------------------------ */

/**
 * 归一化一条通知。任何进入持久化、面板或系统通知的文本都先净化与限长。
 * @param {unknown} input 原始条目
 * @param {number} now 兜底时间戳
 * @returns {null | {id: string, source: "task"|"account"|"plugin", sourceLabel: string|null, kind: string, title: string, body: string|null, tone: string, ts: number, read: boolean, sessionId: string|null, actionLabel: string|null, sticky: boolean}}
 */
export function normalizeNotificationEntry(input, now = Date.now()) {
  if (!isRecord(input)) return null;
  const id = normalizeId(input.id);
  if (!id) return null;
  const source = NOTIFICATION_SOURCES.has(input.source) ? input.source : null;
  if (!source) return null;
  const title = sanitizeText(input.title, LIMITS.maxTitle);
  if (!title) return null;
  const kind = sanitizeText(input.kind, 32) || "info";
  const body = sanitizeText(input.body, LIMITS.maxBody) || null;
  const tone = NOTIFICATION_TONES.has(input.tone) ? input.tone : "default";
  const ts = Number.isFinite(input.ts) ? input.ts : now;
  const sessionId = normalizeId(input.sessionId);
  const actionLabel = sanitizeText(input.actionLabel, 40) || null;
  const sourceLabel = sanitizeText(input.sourceLabel, LIMITS.maxSourceLabel) || null;
  // count 只表达「同一会话同一种结果发生了多少次」，脏值回落 1。
  const count = Number.isFinite(input.count)
    ? Math.max(1, Math.min(LIMITS.maxCount, Math.trunc(input.count)))
    : 1;
  const rawInterruptedKind = typeof input.interruptedKind === "string" ? input.interruptedKind.trim() : null;
  const interruptedKind = rawInterruptedKind && INTERRUPTED_KINDS.has(rawInterruptedKind) ? rawInterruptedKind : null;
  return {
    id,
    source,
    sourceLabel,
    kind,
    title,
    body,
    tone,
    ts,
    read: input.read === true,
    sessionId: sessionId || null,
    actionLabel,
    sticky: input.sticky === true,
    count,
    interruptedKind,
    interruptedMessage: interruptedKind ? sanitizeText(input.interruptedMessage, LIMITS.maxReason) || null : null,
  };
}

/**
 * 任务结果的稳定条目 id：同一会话 + 同一种结果合并成同一条。
 * 旧版本用 `task:<sessionId>:<completedAt>`，读取时会折叠到这里。
 * @param {unknown} sessionId 会话 id
 * @param {unknown} kind `completed` | `interrupted`
 * @returns {string|null}
 */
export function taskEntryKey(sessionId, kind) {
  const id = normalizeId(sessionId);
  if (!id) return null;
  return `task:${id}:${TASK_RESULT_KINDS.has(kind) ? kind : "completed"}`;
}

/**
 * 把同一会话同一种结果的任务条目折叠成一条：`count` 累加、`ts` 取最近、
 * 任一条未读则保持未读。其它来源的条目原样保留。
 * @param {Array<object>} list 归一化后的条目
 * @returns {Array<object>}
 */
export function coalesceTaskEntries(list) {
  const out = [];
  const merged = new Map();
  for (const entry of list) {
    if (entry?.source !== "task" || !entry.sessionId) {
      out.push(entry);
      continue;
    }
    const key = taskEntryKey(entry.sessionId, entry.kind);
    if (!key) {
      out.push(entry);
      continue;
    }
    const existing = merged.get(key);
    if (!existing) {
      const copy = { ...entry, id: key };
      merged.set(key, copy);
      out.push(copy);
      continue;
    }
    const count = Math.min(LIMITS.maxCount, (existing.count ?? 1) + (entry.count ?? 1));
    const latest = (entry.ts ?? 0) >= (existing.ts ?? 0) ? entry : existing;
    Object.assign(existing, latest, {
      id: key,
      count,
      ts: Math.max(existing.ts ?? 0, entry.ts ?? 0),
      read: existing.read === true && entry.read === true,
    });
  }
  return out;
}

/**
 * 任务通知的同标题键：后台任务（定时巡检、自动化流水线）每轮起一个新会话、
 * 标题相同，靠会话 id 去重不起作用，只能按标题收拢。
 * @param {unknown} title 通知标题
 * @returns {string} 归一化后的标题键
 */
export function taskTitleKey(title) {
  return sanitizeText(title, LIMITS.maxTitle).toLowerCase();
}

/**
 * 找同一标题、同一种结果、落在窗口内的一条任务通知；找不到返回 null。
 * @param {Iterable<object>} entries 现有通知
 * @param {{title: unknown, kind: string, at: number, windowMs?: number}} query
 * @returns {object|null}
 */
export function findTaskTwin(entries, query) {
  const key = taskTitleKey(query?.title);
  const at = Number.isFinite(query?.at) ? query.at : 0;
  const windowMs = Number.isFinite(query?.windowMs) ? query.windowMs : LIMITS.taskTitleMergeMs;
  if (!key) return null;
  let best = null;
  for (const entry of entries) {
    if (entry?.source !== "task" || entry.kind !== query.kind) continue;
    if (taskTitleKey(entry.title) !== key) continue;
    if (Math.abs(at - (entry.ts ?? 0)) > windowMs) continue;
    if (!best || (entry.ts ?? 0) > (best.ts ?? 0)) best = entry;
  }
  return best;
}

/**
 * 把同一标题、同一种结果、窗口内的任务条目折叠成一条（升级前留下的重复后台通知）。
 * @param {Array<object>} list 已归一化的条目
 * @param {number} [windowMs] 合并窗口
 * @returns {Array<object>}
 */
export function coalesceTaskTitles(list, windowMs = LIMITS.taskTitleMergeMs) {
  const kept = [];
  const byKey = new Map();
  for (const entry of [...list].sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0))) {
    if (entry?.source !== "task") {
      kept.push(entry);
      continue;
    }
    const titleKey = taskTitleKey(entry.title);
    const key = `${entry.kind}::${titleKey}`;
    const twin = titleKey ? byKey.get(key) : null;
    if (twin && Math.abs((twin.ts ?? 0) - (entry.ts ?? 0)) <= windowMs) {
      twin.count = Math.min(LIMITS.maxCount, (twin.count ?? 1) + (entry.count ?? 1));
      twin.read = twin.read === true && entry.read === true;
      twin.ts = Math.max(twin.ts ?? 0, entry.ts ?? 0);
      continue;
    }
    const copy = { ...entry };
    kept.push(copy);
    if (titleKey) byKey.set(key, copy);
  }
  return kept;
}

/**
 * 解析持久化的通知文件。
 * @param {unknown} raw 已 JSON.parse 的值
 * @returns {Array<object>|null}
 */
export function parseNotifications(raw) {
  if (!isRecord(raw) || raw.version !== NOTIF_VERSION || !Array.isArray(raw.notifications)) return null;
  const out = [];
  for (const item of raw.notifications) {
    const entry = normalizeNotificationEntry(item, 0);
    if (entry) out.push(entry);
  }
  // 旧文件里同一次会话可能有多条完成记录，读进来先折叠，避免升级后新旧 id 并存；
  // 再按标题折叠一次，把升级前后台任务留下的重复行收成一条。
  return coalesceTaskTitles(coalesceTaskEntries(out));
}

/**
 * 按时间倒序裁剪通知列表，最多保留 max 条（未读优先保留）。
 * @param {Array<object>} list 通知列表
 * @param {number} max 上限
 * @returns {Array<object>}
 */
export function trimNotifications(list, max = LIMITS.maxNotifications) {
  const sorted = [...list].sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0));
  if (sorted.length <= max) return sorted;
  const unread = sorted.filter((item) => !item.read);
  const read = sorted.filter((item) => item.read);
  return [...unread, ...read].slice(0, max).sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0));
}

/* ------------------------------------------------------------------ */
/* 宿主侧文案（系统通知兜底用，跟随页面语言）                          */
/* ------------------------------------------------------------------ */

const HOST_MESSAGES = Object.freeze({
  zh: {
    unnamed: "未命名会话",
    completed: (title) => `${title} 已完成`,
    interrupted: (title, kind) =>
      kind === "quota"
        ? `${title} 已中断：额度不足或欠费`
        : kind === "error"
          ? `${title} 已中断：执行出错`
          : `${title} 已中断：Harness 退出`,
    test: (title) => `测试通知 · 看到「${title}」说明系统通知已连通`,
    testTitle: "任务通知台自检",
  },
  en: {
    unnamed: "Untitled session",
    completed: (title) => `${title} — done`,
    interrupted: (title, kind) =>
      kind === "quota"
        ? `${title} — interrupted: quota or balance exhausted`
        : kind === "error"
          ? `${title} — interrupted: execution error`
          : `${title} — interrupted: the Harness exited`,
    test: (title) => `Test notification · seeing "${title}" means system notifications work`,
    testTitle: "Task Notifier self-test",
  },
});

/**
 * 归一化语言标签：只支持本插件提供文案的 zh / en。
 * @param {unknown} value 语言标签
 * @returns {"zh"|"en"}
 */
export function normalizeLocale(value) {
  const tag = typeof value === "string" ? value.trim().toLowerCase() : "";
  return tag.startsWith("en") ? "en" : "zh";
}

/**
 * 取宿主侧文案表。
 * @param {unknown} locale 语言标签
 * @returns {{unnamed: string, completed: (title: string) => string, interrupted: (title: string, kind: string|null|undefined) => string, test: (title: string) => string, testTitle: string}}
 */
export function hostMessages(locale) {
  return HOST_MESSAGES[normalizeLocale(locale)];
}

/**
 * 清理时间戳去重表：删除超过 ttlMs 的过期条目，并在超出 maxSize 时淘汰最早插入的条目。
 * @param {Map<string, number>} map
 * @param {number} now
 * @param {number} ttlMs
 * @param {number} maxSize
 * @returns {number} 删除的条目数
 */
export function pruneTimestampMap(map, now, ttlMs, maxSize) {
  let removed = 0;
  for (const [key, ts] of map) {
    if (now - ts >= ttlMs) {
      map.delete(key);
      removed += 1;
    }
  }
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
    removed += 1;
  }
  return removed;
}
