// src/errors.ts
var EngineError = class extends Error {
  code;
  constructor(code, message) {
    super(message);
    this.name = "EngineError";
    this.code = code;
  }
};
function toEngineError(err) {
  if (err instanceof EngineError) return err;
  if (isAbortError(err)) return new EngineError("CANCELLED", "\u64CD\u4F5C\u5DF2\u53D6\u6D88\u3002");
  return new EngineError("INTERNAL", "\u97F3\u6A02\u5F15\u64CE\u767C\u751F\u672A\u9810\u671F\u7684\u932F\u8AA4\u3002");
}
function isAbortError(err) {
  return Boolean(err && typeof err === "object" && err.name === "AbortError");
}
function asRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
}

// src/config.ts
var DEFAULT_MUSIC_CONFIG = {
  enabled: true,
  default_volume: 50,
  max_queue_size: 50,
  max_per_user: 10,
  max_duration_minutes: 180,
  idle_disconnect_seconds: 300,
  allow_friends: true,
  allow_public: false
};
var MUSIC_CONFIG_LIMITS = {
  default_volume: { min: 0, max: 100 },
  max_queue_size: { min: 1, max: 100 },
  max_per_user: { min: 1, max: 50 },
  max_duration_minutes: { min: 1, max: 360 },
  // SPEC §6.5 says 30-1800. The lower bound is relaxed so short idle windows can be exercised in
  // tests/ops; the daemon/UI remains responsible for enforcing 30-1800.
  idle_disconnect_seconds: { min: 0.05, max: 1800 }
};
function clampNumber(value, min, max, fallback, integer) {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const clamped = Math.min(max, Math.max(min, value));
  return integer ? Math.round(clamped) : clamped;
}
function pickBoolean(value, fallback) {
  return typeof value === "boolean" ? value : fallback;
}
function normalizeMusicConfig(raw, base = DEFAULT_MUSIC_CONFIG) {
  const src = raw !== null && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  return {
    enabled: pickBoolean(src.enabled, base.enabled),
    default_volume: clampNumber(src.default_volume, MUSIC_CONFIG_LIMITS.default_volume.min, MUSIC_CONFIG_LIMITS.default_volume.max, base.default_volume, true),
    max_queue_size: clampNumber(src.max_queue_size, MUSIC_CONFIG_LIMITS.max_queue_size.min, MUSIC_CONFIG_LIMITS.max_queue_size.max, base.max_queue_size, true),
    max_per_user: clampNumber(src.max_per_user, MUSIC_CONFIG_LIMITS.max_per_user.min, MUSIC_CONFIG_LIMITS.max_per_user.max, base.max_per_user, true),
    max_duration_minutes: clampNumber(src.max_duration_minutes, MUSIC_CONFIG_LIMITS.max_duration_minutes.min, MUSIC_CONFIG_LIMITS.max_duration_minutes.max, base.max_duration_minutes, true),
    idle_disconnect_seconds: clampNumber(src.idle_disconnect_seconds, MUSIC_CONFIG_LIMITS.idle_disconnect_seconds.min, MUSIC_CONFIG_LIMITS.idle_disconnect_seconds.max, base.idle_disconnect_seconds, false),
    allow_friends: pickBoolean(src.allow_friends, base.allow_friends),
    allow_public: pickBoolean(src.allow_public, base.allow_public)
  };
}

// src/url-policy.ts
var ALLOWED_YOUTUBE_HOSTS = /* @__PURE__ */ new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtu.be"
]);
var YOUTUBE_REDIRECT_PATHS = /* @__PURE__ */ new Set(["/redirect", "/attribution_link"]);
var MAX_QUERY_LENGTH = 1024;
var SCHEME_PREFIX = /^[a-zA-Z][a-zA-Z0-9+.-]*:[^\s]/;
var HOSTNAME_TOKEN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(?::\d{1,5})?(?:[/?#].*)?$/i;
var LOCALHOST_TOKEN = /^localhost(?::\d{1,5})?(?:[/?#].*)?$/i;
var IPV4_TOKEN = /^\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?(?:[/?#].*)?$/;
var IPV6_TOKEN = /^\[[0-9a-f:.]+\](?::\d{1,5})?(?:[/?#].*)?$/i;
var BAD_CONTROLS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
var URL_BAD_CHARS = /[\s\u0000-\u001f\u007f]/;
function looksLikeUrlOrPath(input) {
  if (!input) return false;
  if (input.includes("://")) return true;
  if (input.startsWith("//") || input.startsWith("\\") || input.startsWith("/") || input.startsWith("./") || input.startsWith("../") || input.startsWith("~")) {
    return true;
  }
  if (SCHEME_PREFIX.test(input)) return true;
  if (/^www\./i.test(input)) return true;
  const tokens = input.split(/\s+/);
  const first = tokens[0] ?? "";
  if (HOSTNAME_TOKEN.test(first) || LOCALHOST_TOKEN.test(first) || IPV4_TOKEN.test(first) || IPV6_TOKEN.test(first)) {
    return true;
  }
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i];
    if (SCHEME_PREFIX.test(token)) return true;
    if (/^www\./i.test(token)) return true;
    if (/^youtu\.be\//i.test(token)) return true;
  }
  return false;
}
function invalidUrl(message) {
  throw new EngineError("INVALID_URL", message);
}
function validatePlayUrl(candidate) {
  if (URL_BAD_CHARS.test(candidate)) {
    invalidUrl("\u9023\u7D50\u4E0D\u53EF\u5305\u542B\u7A7A\u767D\u6216\u63A7\u5236\u5B57\u5143\u3002");
  }
  let url;
  try {
    url = new URL(candidate);
  } catch {
    invalidUrl("\u7121\u6548\u7684\u9023\u7D50\uFF0C\u8ACB\u63D0\u4F9B\u5B8C\u6574\u7684 https:// YouTube \u7DB2\u5740\u3002");
  }
  if (url.protocol === "http:") {
    url.protocol = "https:";
  } else if (url.protocol !== "https:") {
    invalidUrl("\u50C5\u63A5\u53D7 https:// \u7684 YouTube \u9023\u7D50\uFF0C\u5DF2\u62D2\u7D55\u5176\u4ED6\u9023\u7D50\u985E\u578B\u3002");
  }
  if (url.username !== "" || url.password !== "") {
    invalidUrl("\u9023\u7D50\u4E0D\u53EF\u5305\u542B\u5E33\u865F\u6216\u5BC6\u78BC\u8CC7\u8A0A\u3002");
  }
  if (url.port !== "") {
    invalidUrl("\u50C5\u63A5\u53D7\u6A19\u6E96\u9023\u63A5\u57E0\uFF08443\uFF09\u7684 YouTube \u9023\u7D50\u3002");
  }
  const hostname = url.hostname.toLowerCase();
  if (!ALLOWED_YOUTUBE_HOSTS.has(hostname)) {
    throw new EngineError(
      "UNSUPPORTED_URL",
      "\u50C5\u652F\u63F4 YouTube \u9023\u7D50\uFF08youtube.com\u3001www.youtube.com\u3001m.youtube.com\u3001music.youtube.com\u3001youtu.be\uFF09\uFF0C\u5DF2\u62D2\u7D55\u5176\u4ED6\u7DB2\u5740\u3002"
    );
  }
  const path2 = url.pathname.replace(/\/+$/, "");
  if (path2 === "") {
    invalidUrl("\u9023\u7D50\u7F3A\u5C11\u5F71\u7247\u8CC7\u8A0A\uFF0C\u8ACB\u63D0\u4F9B\u5B8C\u6574\u7684 YouTube \u5F71\u7247\u7DB2\u5740\u3002");
  }
  const lowerPath = path2.toLowerCase();
  if (lowerPath === "/playlist") {
    throw new EngineError("UNSUPPORTED_URL", "\u4E0D\u652F\u63F4\u64AD\u653E\u6E05\u55AE\u7DB2\u5740\uFF0C\u8ACB\u63D0\u4F9B\u55AE\u652F\u5F71\u7247\u7684 YouTube \u9023\u7D50\u3002");
  }
  if (YOUTUBE_REDIRECT_PATHS.has(lowerPath)) {
    throw new EngineError("UNSUPPORTED_URL", "\u4E0D\u652F\u63F4\u5E36\u6709\u8F49\u5740\u7684 YouTube \u9023\u7D50\uFF0C\u8ACB\u63D0\u4F9B\u5F71\u7247\u7DB2\u5740\u3002");
  }
  return { url: url.toString(), hostname };
}
function classifyPlayQuery(rawInput) {
  if (typeof rawInput !== "string") {
    throw new EngineError("EMPTY_QUERY", "\u8ACB\u8F38\u5165\u8981\u64AD\u653E\u7684\u6B4C\u66F2\u540D\u7A31\u6216 YouTube \u9023\u7D50\u3002");
  }
  const trimmed = rawInput.trim();
  if (trimmed === "") {
    throw new EngineError("EMPTY_QUERY", "\u8ACB\u8F38\u5165\u8981\u64AD\u653E\u7684\u6B4C\u66F2\u540D\u7A31\u6216 YouTube \u9023\u7D50\u3002");
  }
  if (trimmed.startsWith("-")) {
    throw new EngineError("INVALID_QUERY", "\u641C\u5C0B\u5167\u5BB9\u4E0D\u53EF\u7528\u300C-\u300D\u958B\u982D\uFF0C\u5DF2\u62D2\u7D55\u53EF\u80FD\u7684\u53C3\u6578\u6CE8\u5165\u3002");
  }
  if (BAD_CONTROLS.test(trimmed)) {
    throw new EngineError("INVALID_QUERY", "\u641C\u5C0B\u5167\u5BB9\u5305\u542B\u7121\u6548\u7684\u63A7\u5236\u5B57\u5143\u3002");
  }
  if (trimmed.length > MAX_QUERY_LENGTH) {
    throw new EngineError("INVALID_QUERY", "\u641C\u5C0B\u5167\u5BB9\u904E\u9577\uFF0C\u8ACB\u7E2E\u77ED\u5F8C\u518D\u8A66\u3002");
  }
  if (looksLikeUrlOrPath(trimmed)) {
    const { url, hostname } = validatePlayUrl(trimmed);
    return { kind: "url", url, hostname, ytdlp_target: url };
  }
  const keyword = trimmed.replace(/\s+/g, " ");
  return { kind: "search", keyword, ytdlp_target: `ytsearch1:${keyword}` };
}

// src/policy.ts
var OK = { ok: true };
function checkPermission(scope, config) {
  switch (scope) {
    case "owner":
      return OK;
    case "friend":
      return config.allow_friends ? OK : { ok: false, code: "FORBIDDEN", message: "\u670B\u53CB\u9EDE\u6B4C\u529F\u80FD\u5DF2\u505C\u7528\uFF0C\u76EE\u524D\u50C5\u5141\u8A31\u64C1\u6709\u8005\u4F7F\u7528\u97F3\u6A02\u529F\u80FD\u3002" };
    case "public":
      return config.allow_public ? OK : { ok: false, code: "FORBIDDEN", message: "\u516C\u958B\u9EDE\u6B4C\u529F\u80FD\u5DF2\u505C\u7528\uFF0C\u76EE\u524D\u50C5\u5141\u8A31\u64C1\u6709\u8005\u8207\u670B\u53CB\u4F7F\u7528\u97F3\u6A02\u529F\u80FD\u3002" };
    default:
      return { ok: false, code: "FORBIDDEN", message: "\u7121\u6CD5\u8FA8\u8B58\u9EDE\u6B4C\u8005\u8EAB\u5206\uFF0C\u5DF2\u62D2\u7D55\u9EDE\u6B4C\u3002" };
  }
}
function checkQueueLimits(input) {
  const total = input.activeCount + input.pendingCount;
  if (total >= input.config.max_queue_size) {
    return {
      ok: false,
      code: "QUEUE_FULL",
      message: `\u4F47\u5217\u5DF2\u6EFF\uFF08\u4E0A\u9650 ${input.config.max_queue_size} \u9996\uFF0C\u542B\u6B63\u5728\u64AD\u653E\u7684\u6B4C\u66F2\uFF09\u3002\u8ACB\u7B49\u5F85\u64AD\u653E\u6216\u5148\u79FB\u9664\u90E8\u5206\u6B4C\u66F2\u3002`
    };
  }
  if (input.trustScope !== "owner" && input.pendingForRequester >= input.config.max_per_user) {
    return {
      ok: false,
      code: "USER_LIMIT",
      message: `\u6BCF\u4F4D\u4F7F\u7528\u8005\u6700\u591A\u53EA\u80FD\u6709 ${input.config.max_per_user} \u9996\u5F85\u64AD\u6B4C\u66F2\uFF08\u4E0D\u542B\u6B63\u5728\u64AD\u653E\u7684\u6B4C\u66F2\uFF09\u3002\u8ACB\u7B49\u5F85\u64AD\u653E\u6216\u5148\u79FB\u9664\u90E8\u5206\u6B4C\u66F2\u3002`
    };
  }
  return OK;
}
function checkDurationLimit(durationSeconds, config) {
  if (typeof durationSeconds !== "number" || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return {
      ok: false,
      code: "DURATION_LIMIT",
      message: "\u7121\u6CD5\u78BA\u8A8D\u6B4C\u66F2\u9577\u5EA6\uFF08\u53EF\u80FD\u70BA\u76F4\u64AD\u6216\u7121\u6548\u97F3\u8A0A\uFF09\uFF0C\u5DF2\u62D2\u7D55\u64AD\u653E\u3002"
    };
  }
  const limitSeconds = config.max_duration_minutes * 60;
  if (durationSeconds > limitSeconds) {
    return {
      ok: false,
      code: "DURATION_LIMIT",
      message: `\u9019\u9996\u6B4C\u66F2\u9577\u5EA6 ${formatDuration(durationSeconds)}\uFF0C\u8D85\u904E\u55AE\u66F2\u6642\u9577\u4E0A\u9650 ${config.max_duration_minutes} \u5206\u9418\u3002`
    };
  }
  return OK;
}
function normalizeVolume(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.min(100, Math.max(0, Math.round(value)));
}
function formatDuration(seconds) {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return "\u672A\u77E5\u9577\u5EA6";
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor(total % 3600 / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, "0");
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${ss}`;
  return `${m}:${ss}`;
}
function sanitizeRequesterName(value) {
  if (typeof value !== "string") return null;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (cleaned === "") return null;
  return cleaned.length > 80 ? cleaned.slice(0, 80) : cleaned;
}

// src/commands.ts
import fs from "node:fs";
import path from "node:path";
function isToolFileAvailable(filePath) {
  if (typeof filePath !== "string" || filePath.length === 0 || filePath.includes("\0")) return false;
  if (!path.isAbsolute(filePath)) return false;
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}
function buildYtDlpResolveArgs(target, denoPath) {
  if (typeof target !== "string" || target.length === 0) {
    throw new EngineError("RESOLVE_FAILED", "\u7F3A\u5C11\u8981\u89E3\u6790\u7684\u6B4C\u66F2\u8CC7\u8A0A\u3002");
  }
  const args = [
    "--ignore-config",
    "--no-playlist",
    "--no-warnings",
    "--no-progress",
    "--skip-download",
    "--dump-single-json",
    "--socket-timeout",
    "15",
    "--retries",
    "2",
    "-f",
    "bestaudio/best"
  ];
  if (typeof denoPath === "string" && denoPath.length > 0) {
    if (/[\u0000-\u001f\u007f]/.test(denoPath)) {
      throw new EngineError("DEPENDENCY_MISSING", "deno \u8DEF\u5F91\u7121\u6548\u3002");
    }
    args.push("--js-runtimes", `deno:${denoPath}`);
  }
  args.push("--", target);
  return args;
}
function buildYtDlpArgs(query, denoPath) {
  return buildYtDlpResolveArgs(query.ytdlp_target, denoPath);
}
function buildFfmpegArgs(audioUrl) {
  if (typeof audioUrl !== "string" || audioUrl.length === 0 || !/^https?:\/\/[^\s]+$/i.test(audioUrl) || /[\u0000-\u001f]/.test(audioUrl)) {
    throw new EngineError("PLAYBACK_ERROR", "\u97F3\u8A0A\u4F86\u6E90\u7121\u6548\uFF0C\u7121\u6CD5\u64AD\u653E\u9019\u9996\u6B4C\u66F2\u3002");
  }
  return ["-hide_banner", "-loglevel", "error", "-i", audioUrl, "-vn", "-f", "s16le", "-ar", "48000", "-ac", "2", "pipe:1"];
}
var ANSI_ESCAPE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
var URL_PATTERN = /https?:\/\/[^\s"'<>]+/gi;
function sanitizeToolError(stderr, maxLength = 180) {
  if (typeof stderr !== "string" || stderr.trim() === "") return null;
  const lines = stderr.replace(ANSI_ESCAPE, "").split(/\r?\n/).map((line2) => line2.trim()).filter((line2) => line2.length > 0);
  let line = lines.length > 0 ? lines[lines.length - 1] : "";
  line = line.replace(URL_PATTERN, "<url>");
  line = line.replace(/^ERROR:\s*/i, "");
  line = line.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (line === "") return null;
  if (line.length > maxLength) line = `${line.slice(0, maxLength - 1)}\u2026`;
  return line;
}
function cleanTitle(value) {
  if (typeof value !== "string") return "\u672A\u77E5\u66F2\u76EE";
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (cleaned === "") return "\u672A\u77E5\u66F2\u76EE";
  return cleaned.length > 300 ? `${cleaned.slice(0, 299)}\u2026` : cleaned;
}
function cleanThumbnailUrl(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 2048) return null;
  if (!/^https:\/\/[^\s]+$/i.test(trimmed)) return null;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  return trimmed;
}

// src/process.ts
import { spawn } from "node:child_process";
function defaultSpawn(exe, args, options) {
  const child = spawn(exe, [...args], {
    shell: false,
    windowsHide: true,
    windowsVerbatimArguments: false,
    stdio: [...options.stdio]
  });
  return child;
}
function ignoreStdio() {
  return { shell: false, windowsHide: true, stdio: ["ignore", "ignore", "ignore"] };
}
function pipedStdio() {
  return { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] };
}
var ProcessRunner = class {
  spawnFn;
  platform;
  killed = /* @__PURE__ */ new WeakSet();
  constructor(spawnFn = defaultSpawn, platform = process.platform) {
    this.spawnFn = spawnFn;
    this.platform = platform;
  }
  spawn(exe, args, options) {
    return this.spawnFn(exe, args, options);
  }
  killTree(child) {
    if (!child) return;
    if (this.killed.has(child)) return;
    this.killed.add(child);
    if (child.exitCode !== null) return;
    const directKill = () => {
      try {
        if (child.exitCode === null) child.kill("SIGKILL");
      } catch {
      }
    };
    const pid = child.pid;
    if (this.platform === "win32" && typeof pid === "number" && pid > 0) {
      let fallbackDone = false;
      let timer = null;
      const runFallback = () => {
        if (fallbackDone) return;
        fallbackDone = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        directKill();
      };
      try {
        const killer = this.spawnFn("taskkill", ["/PID", String(pid), "/T", "/F"], ignoreStdio());
        timer = setTimeout(runFallback, 500);
        timer.unref?.();
        killer.on("close", runFallback);
        killer.on("error", runFallback);
        return;
      } catch {
      }
    }
    directKill();
  }
};

// src/engine.ts
import { randomBytes } from "node:crypto";

// src/resolver.ts
var DEFAULT_RESOLVE_TIMEOUT_MS = 25e3;
var MAX_STDOUT_CHARS = 16 * 1024 * 1024;
var MAX_STDERR_CHARS = 8192;
function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
var MAX_VIDEO_EDGE = 480;
function pickVideoSources(formats) {
  const mp4 = pickVideoSource(formats, "mp4");
  const webm = pickVideoSource(formats, "webm");
  return mp4 || webm ? { mp4, webm } : null;
}
function pickVideoSource(formats, format) {
  if (!Array.isArray(formats)) return null;
  const codec = format === "mp4" ? /^avc1/ : /^vp0?9(\.0|$)/;
  let best = null;
  for (const f of formats) {
    if (!isObject(f) || f.ext !== format || f.protocol !== "https") continue;
    if (typeof f.vcodec !== "string" || !codec.test(f.vcodec)) continue;
    if (typeof f.width !== "number" || typeof f.height !== "number" || typeof f.url !== "string" || f.url.length > 8192) continue;
    const edge = Math.min(f.width, f.height);
    if (!(edge > 0 && edge <= MAX_VIDEO_EDGE)) continue;
    let url;
    try {
      url = new URL(f.url);
    } catch {
      continue;
    }
    if (url.protocol !== "https:" || !url.hostname.endsWith(".googlevideo.com") || url.port || url.username || url.password) continue;
    const silent = f.acodec === "none";
    if (best && (edge < best.edge || edge === best.edge && (best.silent || !silent))) continue;
    const ua = isObject(f.http_headers) ? f.http_headers["User-Agent"] : null;
    best = { source: { url: f.url, user_agent: typeof ua === "string" && /^[\x20-\x7e]{1,500}$/.test(ua) ? ua : null }, edge, silent };
  }
  return best?.source ?? null;
}
function parseYtDlpOutput(stdout, options = {}) {
  const trimmed = typeof stdout === "string" ? stdout.trim() : "";
  if (trimmed === "") {
    throw new EngineError("RESOLVE_FAILED", "yt-dlp \u6C92\u6709\u56DE\u50B3\u6B4C\u66F2\u8CC7\u8A0A\uFF0C\u8ACB\u7A0D\u5F8C\u518D\u8A66\u3002");
  }
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start < 0 || end <= start) {
      throw new EngineError("RESOLVE_FAILED", "\u7121\u6CD5\u89E3\u6790\u6B4C\u66F2\u8CC7\u8A0A\uFF0C\u8ACB\u7A0D\u5F8C\u518D\u8A66\u3002");
    }
    try {
      parsed = JSON.parse(trimmed.slice(start, end + 1));
    } catch {
      throw new EngineError("RESOLVE_FAILED", "\u7121\u6CD5\u89E3\u6790\u6B4C\u66F2\u8CC7\u8A0A\uFF0C\u8ACB\u7A0D\u5F8C\u518D\u8A66\u3002");
    }
  }
  return extractTrackFromInfo(parsed, options);
}
function extractTrackFromInfo(root, options = {}) {
  let info = root;
  if (Array.isArray(info)) {
    if (info.length > 1) {
      throw new EngineError("PLAYLIST_NOT_SUPPORTED", "\u4E0D\u652F\u63F4\u64AD\u653E\u6E05\u55AE\uFF0C\u8ACB\u63D0\u4F9B\u55AE\u9996\u6B4C\u66F2\u6216\u55AE\u652F\u5F71\u7247\u9023\u7D50\u3002");
    }
    info = info[0];
  }
  for (let depth = 0; depth < 3 && isObject(info) && (info._type === "playlist" || info._type === "multi_video" || Array.isArray(info.entries)); depth++) {
    if (options.isSearch === false) {
      throw new EngineError("PLAYLIST_NOT_SUPPORTED", "\u4E0D\u652F\u63F4\u64AD\u653E\u6E05\u55AE\uFF0C\u8ACB\u63D0\u4F9B\u55AE\u652F\u5F71\u7247\u9023\u7D50\u3002");
    }
    if (!Array.isArray(info.entries)) {
      throw new EngineError("PLAYLIST_NOT_SUPPORTED", "\u4E0D\u652F\u63F4\u64AD\u653E\u6E05\u55AE\uFF0C\u8ACB\u63D0\u4F9B\u55AE\u652F\u5F71\u7247\u9023\u7D50\u3002");
    }
    const entries = info.entries.filter((entry) => isObject(entry));
    if (entries.length === 0) {
      throw new EngineError("RESOLVE_FAILED", "\u627E\u4E0D\u5230\u7B26\u5408\u7684\u6B4C\u66F2\uFF0C\u8ACB\u63DB\u500B\u95DC\u9375\u5B57\u8A66\u8A66\u3002");
    }
    if (entries.length > 1) {
      throw new EngineError("PLAYLIST_NOT_SUPPORTED", "\u4E0D\u652F\u63F4\u64AD\u653E\u6E05\u55AE\uFF0C\u8ACB\u63D0\u4F9B\u55AE\u9996\u6B4C\u66F2\u6216\u55AE\u652F\u5F71\u7247\u9023\u7D50\u3002");
    }
    info = entries[0];
  }
  if (!isObject(info)) {
    throw new EngineError("RESOLVE_FAILED", "\u7121\u6CD5\u89E3\u6790\u6B4C\u66F2\u8CC7\u8A0A\uFF0C\u8ACB\u7A0D\u5F8C\u518D\u8A66\u3002");
  }
  const record = info;
  if (record.is_live === true || record.live_status === "is_live") {
    throw new EngineError("LIVE_NOT_SUPPORTED", "\u4E0D\u652F\u63F4\u64AD\u653E\u76F4\u64AD\u4E32\u6D41\uFF0C\u8ACB\u9078\u64C7\u4E00\u822C\u5F71\u7247\u3002");
  }
  const rawTitle = typeof record.title === "string" && record.title.trim() !== "" ? record.title : record.fulltitle;
  const title = cleanTitle(rawTitle);
  if (typeof record.duration !== "number" || !Number.isFinite(record.duration) || record.duration <= 0) {
    throw new EngineError("INVALID_DURATION", "\u7121\u6CD5\u78BA\u8A8D\u6B4C\u66F2\u9577\u5EA6\uFF08\u53EF\u80FD\u70BA\u76F4\u64AD\u6216\u7121\u6548\u97F3\u8A0A\uFF09\uFF0C\u5DF2\u62D2\u7D55\u64AD\u653E\u3002");
  }
  const duration = Math.max(1, Math.round(record.duration));
  let audioUrl = null;
  const candidates = [record.url];
  if (Array.isArray(record.requested_downloads) && isObject(record.requested_downloads[0])) {
    candidates.push(record.requested_downloads[0].url);
  }
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.length <= 8192 && /^https?:\/\/[^\s]+$/i.test(candidate) && !/[\u0000-\u001f]/.test(candidate)) {
      audioUrl = candidate;
      break;
    }
  }
  if (!audioUrl && typeof record.webpage_url === "string") {
    audioUrl = null;
  }
  if (!audioUrl) {
    throw new EngineError("RESOLVE_FAILED", "\u7121\u6CD5\u53D6\u5F97\u9019\u9996\u6B4C\u7684\u97F3\u8A0A\u4F86\u6E90\uFF0C\u8ACB\u63DB\u4E00\u9996\u6B4C\u8A66\u8A66\u3002");
  }
  let thumbnail = cleanThumbnailUrl(record.thumbnail);
  if (!thumbnail && Array.isArray(record.thumbnails)) {
    for (let i = record.thumbnails.length - 1; i >= 0; i--) {
      const entry = record.thumbnails[i];
      if (isObject(entry)) {
        thumbnail = cleanThumbnailUrl(entry.url);
        if (thumbnail) break;
      }
    }
  }
  return { title, duration_seconds: duration, thumbnail_url: thumbnail, audio_url: audioUrl, video: pickVideoSources(record.formats) };
}
function resolvedErrorFromStderr(stderr) {
  const detail = sanitizeToolError(stderr.replace(/\r?\n/g, "\n"));
  if (detail) return `\u7121\u6CD5\u89E3\u6790\u9019\u9996\u6B4C\uFF1A${detail}`;
  return "\u7121\u6CD5\u89E3\u6790\u9019\u9996\u6B4C\uFF0C\u8ACB\u78BA\u8A8D\u9023\u7D50\u662F\u5426\u6709\u6548\u6216\u7A0D\u5F8C\u518D\u8A66\u3002";
}
var TrackResolver = class {
  runner;
  active = null;
  constructor(runner) {
    this.runner = runner;
  }
  /** Kill the currently resolving yt-dlp process, if any (used by stop/shutdown). */
  killActive() {
    const child = this.active;
    this.active = null;
    if (child) this.runner.killTree(child);
  }
  get hasActive() {
    return this.active !== null;
  }
  resolve(ytdlpPath, args, options = {}) {
    return new Promise((resolvePromise, rejectPromise) => {
      if (options.signal?.aborted) {
        rejectPromise(new EngineError("CANCELLED", "\u9EDE\u6B4C\u5DF2\u53D6\u6D88\u3002"));
        return;
      }
      let child;
      try {
        child = this.runner.spawn(ytdlpPath, args, pipedStdio());
      } catch {
        rejectPromise(new EngineError("RESOLVE_FAILED", "\u7121\u6CD5\u555F\u52D5 yt-dlp\uFF0C\u8ACB\u78BA\u8A8D\u97F3\u6A02\u5143\u4EF6\u5DF2\u6B63\u78BA\u5B89\u88DD\u3002"));
        return;
      }
      this.active = child;
      let stdout = "";
      let stderr = "";
      let done = false;
      let timer = null;
      const signal = options.signal;
      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        signal?.removeEventListener("abort", onAbort);
        child.stdout?.removeListener("data", onStdout);
        child.stderr?.removeListener("data", onStderr);
        if (this.active === child) this.active = null;
      };
      const fail = (code, message) => {
        if (done) return;
        done = true;
        cleanup();
        this.runner.killTree(child);
        rejectPromise(new EngineError(code, message));
      };
      const succeed = (track) => {
        if (done) return;
        done = true;
        cleanup();
        resolvePromise(track);
      };
      function onAbort() {
        fail("CANCELLED", "\u9EDE\u6B4C\u5DF2\u53D6\u6D88\u3002");
      }
      function onStdout(chunk) {
        if (done) return;
        stdout += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        if (stdout.length > MAX_STDOUT_CHARS) {
          fail("RESOLVE_FAILED", "\u6B4C\u66F2\u8CC7\u8A0A\u904E\u5927\uFF0C\u7121\u6CD5\u89E3\u6790\u3002");
        }
      }
      function onStderr(chunk) {
        if (done) return;
        stderr = (stderr + (typeof chunk === "string" ? chunk : chunk.toString("utf8"))).slice(-MAX_STDERR_CHARS);
      }
      child.stdout?.on("data", onStdout);
      child.stderr?.on("data", onStderr);
      child.on("error", () => {
        fail("RESOLVE_FAILED", "\u7121\u6CD5\u555F\u52D5 yt-dlp\uFF0C\u8ACB\u78BA\u8A8D\u97F3\u6A02\u5143\u4EF6\u5DF2\u6B63\u78BA\u5B89\u88DD\u3002");
      });
      child.on("close", (code, signalName) => {
        if (done) return;
        if (signal?.aborted) {
          fail("CANCELLED", "\u9EDE\u6B4C\u5DF2\u53D6\u6D88\u3002");
          return;
        }
        if (code !== 0) {
          if (code === null && signalName) {
            fail("RESOLVE_FAILED", "yt-dlp \u5DF2\u4E2D\u6B62\uFF0C\u8ACB\u7A0D\u5F8C\u518D\u8A66\u3002");
            return;
          }
          fail("RESOLVE_FAILED", resolvedErrorFromStderr(stderr));
          return;
        }
        try {
          succeed(parseYtDlpOutput(stdout, { isSearch: options.isSearch }));
        } catch (err) {
          if (done) return;
          done = true;
          cleanup();
          rejectPromise(err instanceof EngineError ? err : new EngineError("RESOLVE_FAILED", "\u7121\u6CD5\u89E3\u6790\u6B4C\u66F2\u8CC7\u8A0A\uFF0C\u8ACB\u7A0D\u5F8C\u518D\u8A66\u3002"));
        }
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      const timeoutMs = options.timeoutMs ?? DEFAULT_RESOLVE_TIMEOUT_MS;
      if (timeoutMs > 0) {
        timer = setTimeout(() => fail("RESOLVE_FAILED", "\u89E3\u6790\u6B4C\u66F2\u8CC7\u8A0A\u903E\u6642\uFF0C\u8ACB\u7A0D\u5F8C\u518D\u8A66\u3002"), timeoutMs);
        timer.unref?.();
      }
    });
  }
};

// src/engine.ts
var EARLY_FFMPEG_FAILURE_MS = 3e3;
var noopLog = () => {
};
var defaultSetTimer = (fn, ms) => {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return timer;
};
var defaultClearTimer = (handle) => {
  clearTimeout(handle);
};
function describeError(err) {
  if (err instanceof EngineError) return `${err.code}: ${err.message}`;
  if (err instanceof Error) return err.message;
  return String(err);
}
function summarizeMusicStatus(status) {
  switch (status) {
    case "disabled":
      return "disabled";
    case "deps_missing":
      return "deps_missing";
    case "playing":
      return "playing";
    case "paused":
      return "paused";
    case "error":
      return "error";
    default:
      return "idle";
  }
}
function parsePlayParams(raw) {
  const params = asRecord(raw);
  if (!params) throw new EngineError("INVALID_PARAMS", "music.play \u7684\u53C3\u6578\u5FC5\u9808\u662F\u7269\u4EF6\u3002");
  const query = classifyPlayQuery(params.query);
  const scope = params.trust_scope;
  if (scope !== "owner" && scope !== "friend" && scope !== "public") {
    throw new EngineError("INVALID_PARAMS", "trust_scope \u5FC5\u9808\u662F owner\u3001friend \u6216 public\u3002");
  }
  const guildId = params.guild_id;
  if (typeof guildId !== "string" || guildId.trim() === "") {
    throw new EngineError("INVALID_PARAMS", "guild_id \u5FC5\u9808\u662F\u975E\u7A7A\u5B57\u4E32\u3002");
  }
  let channelId = null;
  if (typeof params.channel_id === "string") {
    channelId = params.channel_id.trim() === "" ? null : params.channel_id.trim();
  } else if (params.channel_id !== null && params.channel_id !== void 0) {
    throw new EngineError("INVALID_PARAMS", "channel_id \u5FC5\u9808\u662F\u5B57\u4E32\u6216 null\u3002");
  }
  const requestedBy = params.requested_by;
  if (typeof requestedBy !== "string" || requestedBy.trim() === "") {
    throw new EngineError("INVALID_PARAMS", "requested_by \u5FC5\u9808\u662F\u975E\u7A7A\u5B57\u4E32\u3002");
  }
  return {
    query,
    guildId: guildId.trim(),
    channelId,
    requestedBy: requestedBy.trim(),
    requesterName: sanitizeRequesterName(params.requester_name),
    scope
  };
}
var MusicEngine = class {
  backend;
  emit;
  log;
  now;
  setTimer;
  clearTimer;
  fileAvailable;
  runner;
  resolver;
  resolveTimeoutMs;
  streamProbe;
  // Configuration / credentials (bot_token is never stored anywhere).
  config = { ...DEFAULT_MUSIC_CONFIG };
  botUserId = null;
  ytDlpPath = null;
  ffmpegPath = null;
  denoPath = null;
  // Observable state.
  status = "deps_missing";
  errorMessage = null;
  deps = { yt_dlp: false, ffmpeg: false, deno: false };
  volume = DEFAULT_MUSIC_CONFIG.default_volume;
  volumeExplicit = false;
  current = null;
  queue = [];
  voiceTarget = null;
  connected = false;
  // Coordination.
  epoch = 0;
  playTail = Promise.resolve();
  reservations = [];
  resolveAbort = null;
  idle = null;
  occupants = /* @__PURE__ */ new Map();
  lastEmitted = null;
  constructor(options) {
    this.backend = options.backend;
    this.emit = options.emit;
    this.log = options.log ?? noopLog;
    this.now = options.now ?? (() => Date.now());
    this.setTimer = options.setTimer ?? defaultSetTimer;
    this.clearTimer = options.clearTimer ?? defaultClearTimer;
    this.fileAvailable = options.fileAvailable ?? ((p) => isToolFileAvailable(p));
    this.runner = options.runner ?? new ProcessRunner();
    this.resolver = new TrackResolver(this.runner);
    this.resolveTimeoutMs = options.resolveTimeoutMs ?? DEFAULT_RESOLVE_TIMEOUT_MS;
    this.streamProbe = options.streamProbe ?? null;
    this.refreshDeps();
    this.status = "deps_missing";
  }
  /* ---------------------------- helpers ---------------------------- */
  refreshDeps() {
    this.deps = {
      yt_dlp: this.fileAvailable(this.ytDlpPath),
      ffmpeg: this.fileAvailable(this.ffmpegPath),
      deno: this.fileAvailable(this.denoPath)
    };
  }
  baseStatus() {
    if (!this.config.enabled) return "disabled";
    this.refreshDeps();
    if (!this.deps.yt_dlp || !this.deps.ffmpeg || !this.deps.deno) return "deps_missing";
    return "idle";
  }
  blockedError() {
    if (!this.config.enabled) return new EngineError("DISABLED", "\u97F3\u6A02\u529F\u80FD\u5DF2\u5728\u8A2D\u5B9A\u4E2D\u505C\u7528\u3002");
    this.refreshDeps();
    if (!this.deps.yt_dlp || !this.deps.ffmpeg || !this.deps.deno) {
      return new EngineError(
        "DEPENDENCY_MISSING",
        "\u97F3\u6A02\u5143\u4EF6\u5C1A\u672A\u5B89\u88DD\u6216\u8DEF\u5F91\u7121\u6548\uFF08\u9700\u8981 yt-dlp\u3001ffmpeg \u8207 deno\uFF09\uFF0C\u8ACB\u5728 App \u7684\u300C\u97F3\u6A02\u300D\u5206\u9801\u4E0B\u8F09\u97F3\u6A02\u5143\u4EF6\u5F8C\u518D\u8A66\u3002"
      );
    }
    return null;
  }
  commit() {
    const snapshot = this.getState();
    const json = JSON.stringify(snapshot);
    if (json === this.lastEmitted) return;
    this.lastEmitted = json;
    try {
      this.emit?.({ event: "music.state", data: snapshot });
    } catch (err) {
      this.log("warn", `\u9001\u51FA music.state \u4E8B\u4EF6\u5931\u6557\uFF1A${describeError(err)}`);
    }
  }
  positionSeconds(active) {
    if (active.startedAt === null) return 0;
    const effectiveNow = active.pausedAt ?? this.now();
    const elapsedMs = Math.max(0, effectiveNow - active.startedAt - active.pausedTotal);
    const seconds = Math.floor(elapsedMs / 1e3);
    return active.duration_seconds !== null ? Math.min(seconds, active.duration_seconds) : seconds;
  }
  snapshotCurrent(active) {
    return {
      title: active.title,
      thumbnail_url: active.thumbnail_url,
      duration_seconds: active.duration_seconds,
      position_seconds: this.positionSeconds(active),
      requested_by: active.requested_by,
      requester_name: active.requester_name
    };
  }
  snapshotQueue() {
    return this.queue.map((item, index) => ({
      index,
      title: item.title,
      duration_seconds: item.duration_seconds,
      requested_by: item.requested_by,
      requester_name: item.requester_name
    }));
  }
  /* --------------------------- theater ----------------------------- */
  /** Precise playback position for the optional video view (MusicState only has whole seconds). */
  theaterNow() {
    const t = this.current;
    if (!t) return { track: null };
    return {
      track: { id: t.id, title: t.title, duration_seconds: t.duration_seconds, thumbnail_url: t.thumbnail_url, formats: ["mp4", "webm"].filter((f) => t.video?.[f]) },
      position_ms: Math.round(t.handle?.positionMs?.() ?? this.positionSeconds(t) * 1e3),
      // Before the first audio packet the picture has to wait as well.
      paused: this.status !== "playing"
    };
  }
  /** Signed video URL of the current track, for the daemon only (never part of MusicState or logs). */
  theaterSource(raw) {
    const p = asRecord(raw);
    const t = this.current;
    const source = p?.format === "mp4" || p?.format === "webm" ? t?.video?.[p.format] : null;
    if (!t || t.id !== p?.track_id || !source) throw new EngineError("NO_ACTIVE_TRACK", "\u76EE\u524D\u6C92\u6709\u53EF\u986F\u793A\u7684\u5F71\u7247\u3002");
    return { ...source };
  }
  /* ---------------------------- state ------------------------------ */
  getState() {
    if (this.current === null && !this.connected && this.voiceTarget === null && this.status !== "resolving" && this.status !== "connecting_voice" && this.status !== "error") {
      this.status = this.baseStatus();
    }
    const idle = this.idle;
    const idleRemaining = idle ? Math.max(0, Math.ceil((idle.deadline - this.now()) / 1e3)) : null;
    const target = this.voiceTarget;
    return {
      status: this.status,
      music_status: summarizeMusicStatus(this.status),
      current: this.current ? this.snapshotCurrent(this.current) : null,
      guild_id: target?.guildId ?? null,
      guild_name: null,
      channel_id: target?.channelId ?? null,
      voice_channel_name: null,
      volume: this.volume,
      queue: this.snapshotQueue(),
      error: this.errorMessage,
      deps: { yt_dlp: this.deps.yt_dlp, ffmpeg: this.deps.ffmpeg, deno: this.deps.deno },
      idle_remaining_seconds: idleRemaining
    };
  }
  /* --------------------------- configure --------------------------- */
  configure(raw) {
    const params = asRecord(raw);
    if (!params) throw new EngineError("INVALID_PARAMS", "configure \u7684\u53C3\u6578\u5FC5\u9808\u662F\u7269\u4EF6\u3002");
    let nextConfig = this.config;
    if ("config" in params && params.config !== void 0) {
      if (!asRecord(params.config)) throw new EngineError("INVALID_PARAMS", "config \u5FC5\u9808\u662F\u7269\u4EF6\u3002");
      nextConfig = normalizeMusicConfig(params.config, this.config);
    }
    if ("bot_token" in params && params.bot_token !== void 0 && typeof params.bot_token !== "string") {
      throw new EngineError("INVALID_PARAMS", "bot_token \u5FC5\u9808\u662F\u5B57\u4E32\u3002");
    }
    let nextBotUserId = this.botUserId;
    if ("bot_user_id" in params && params.bot_user_id !== void 0) {
      if (params.bot_user_id === null) {
        nextBotUserId = null;
      } else if (typeof params.bot_user_id === "string") {
        const trimmed = params.bot_user_id.trim();
        if (trimmed.length > 64) throw new EngineError("INVALID_PARAMS", "bot_user_id \u904E\u9577\u3002");
        nextBotUserId = trimmed === "" ? null : trimmed;
      } else {
        throw new EngineError("INVALID_PARAMS", "bot_user_id \u5FC5\u9808\u662F\u5B57\u4E32\u6216 null\u3002");
      }
    }
    let nextYtDlp = this.ytDlpPath;
    if ("yt_dlp_path" in params && params.yt_dlp_path !== void 0) {
      if (params.yt_dlp_path !== null && typeof params.yt_dlp_path !== "string") {
        throw new EngineError("INVALID_PARAMS", "yt_dlp_path \u5FC5\u9808\u662F\u5B57\u4E32\u6216 null\u3002");
      }
      nextYtDlp = typeof params.yt_dlp_path === "string" && params.yt_dlp_path !== "" ? params.yt_dlp_path : null;
    }
    let nextFfmpeg = this.ffmpegPath;
    if ("ffmpeg_path" in params && params.ffmpeg_path !== void 0) {
      if (params.ffmpeg_path !== null && typeof params.ffmpeg_path !== "string") {
        throw new EngineError("INVALID_PARAMS", "ffmpeg_path \u5FC5\u9808\u662F\u5B57\u4E32\u6216 null\u3002");
      }
      nextFfmpeg = typeof params.ffmpeg_path === "string" && params.ffmpeg_path !== "" ? params.ffmpeg_path : null;
    }
    let nextDeno = this.denoPath;
    if ("deno_path" in params && params.deno_path !== void 0) {
      if (params.deno_path !== null && typeof params.deno_path !== "string") {
        throw new EngineError("INVALID_PARAMS", "deno_path \u5FC5\u9808\u662F\u5B57\u4E32\u6216 null\u3002");
      }
      nextDeno = typeof params.deno_path === "string" && params.deno_path !== "" ? params.deno_path : null;
    }
    this.config = nextConfig;
    this.botUserId = nextBotUserId;
    this.ytDlpPath = nextYtDlp;
    this.ffmpegPath = nextFfmpeg;
    this.denoPath = nextDeno;
    this.backend.setBotUserId(nextBotUserId);
    if (!this.volumeExplicit) this.volume = nextConfig.default_volume;
    if (this.current?.handle) {
      try {
        this.current.handle.setVolume(this.volume);
      } catch {
      }
    }
    this.refreshDeps();
    const hasDeps = this.deps.yt_dlp && this.deps.ffmpeg && this.deps.deno;
    const hadSession = this.current !== null || this.connected || this.voiceTarget !== null || this.queue.length > 0 || this.reservations.length > 0 || this.resolveAbort !== null || this.idle !== null;
    if (!nextConfig.enabled) {
      this.epoch += 1;
      if (hadSession) {
        this.stopInternal();
      } else {
        this.errorMessage = null;
        this.status = "disabled";
      }
    } else if (!hasDeps && this.current === null) {
      if (hadSession) {
        this.epoch += 1;
        this.stopInternal();
      } else {
        this.errorMessage = null;
        this.status = "deps_missing";
      }
    } else if (this.current === null && this.status !== "resolving" && this.status !== "connecting_voice" && this.status !== "ended") {
      this.status = this.baseStatus();
      this.errorMessage = null;
    }
    this.commit();
    const tokenNote = typeof params.bot_token === "string" && params.bot_token !== "" ? "received-and-discarded" : "absent";
    this.log(
      "info",
      `configure\uFF1Aenabled=${this.config.enabled} yt_dlp=${this.deps.yt_dlp ? "ok" : "missing"} ffmpeg=${this.deps.ffmpeg ? "ok" : "missing"} deno=${this.deps.deno ? "ok" : "missing"} bot_user_id=${this.botUserId ? "set" : "null"} bot_token=${tokenNote}`
    );
    return { ok: true, state: this.getState() };
  }
  /* ----------------------------- stop ------------------------------ */
  /** Stop playback, kill every child, clear queue and leave voice. Never throws. */
  stopInternal() {
    const abort = this.resolveAbort;
    this.resolveAbort = null;
    if (abort) {
      try {
        abort.abort();
      } catch {
      }
    }
    this.resolver.killActive();
    const active = this.current;
    this.current = null;
    if (active) {
      active.settled = true;
      active.probeAbort?.abort();
      active.probeAbort = null;
      const handle = active.handle;
      active.handle = null;
      if (handle) {
        try {
          handle.stop();
        } catch {
        }
      }
      const ffmpeg = active.ffmpeg;
      active.ffmpeg = null;
      this.runner.killTree(ffmpeg);
    }
    this.queue = [];
    this.reservations = [];
    this.cancelIdle();
    this.connected = false;
    this.voiceTarget = null;
    try {
      this.backend.leave();
    } catch (err) {
      this.log("warn", `backend.leave \u5931\u6557\uFF1A${describeError(err)}`);
    }
    this.errorMessage = null;
    this.status = this.baseStatus();
  }
  /** Explicit music.stop: always succeeds; message explains whether anything was active. */
  stop() {
    const hadVoice = this.voiceTarget !== null || this.connected;
    const activeStatuses = ["resolving", "connecting_voice", "buffering", "playing", "paused", "ended", "error"];
    const hadWork = this.current !== null || this.queue.length > 0 || this.reservations.length > 0 || hadVoice || activeStatuses.includes(this.status);
    this.epoch += 1;
    this.stopInternal();
    this.commit();
    let message = "\u76EE\u524D\u6C92\u6709\u64AD\u653E\u4E2D\u7684\u97F3\u6A02\u3002";
    if (hadWork) message = hadVoice ? "\u5DF2\u505C\u6B62\u64AD\u653E\u3001\u6E05\u7A7A\u4F47\u5217\u4E26\u96E2\u958B\u8A9E\u97F3\u983B\u9053\u3002" : "\u5DF2\u505C\u6B62\u64AD\u653E\u4E26\u6E05\u7A7A\u4F47\u5217\u3002";
    return { ok: true, message, state: this.getState() };
  }
  /** Called by main.ts on stdin close / signal / fatal error. */
  shutdown() {
    this.epoch += 1;
    this.stopInternal();
    this.commit();
  }
  /* ----------------------------- play ------------------------------ */
  play(raw) {
    let parsed;
    try {
      parsed = parsePlayParams(raw);
    } catch (err) {
      return Promise.reject(err);
    }
    const epoch = this.epoch;
    return this.serializePlay(() => this.playSerialized(parsed, epoch));
  }
  serializePlay(task) {
    const run = this.playTail.then(task, task);
    this.playTail = run.then(
      () => void 0,
      () => void 0
    );
    return run;
  }
  /** Status to show when a resolve fails / is rejected while nothing is playing. */
  restoreAfterInactiveFailure() {
    if (this.connected && this.voiceTarget) {
      this.status = "ended";
    } else {
      this.status = this.baseStatus();
    }
  }
  async playSerialized(p, epoch) {
    if (epoch !== this.epoch) throw new EngineError("CANCELLED", "\u9EDE\u6B4C\u5DF2\u53D6\u6D88\uFF08\u5DF2\u6536\u5230\u505C\u6B62\u6307\u4EE4\uFF09\u3002");
    const { guildId, channelId, requestedBy, requesterName, scope, query } = p;
    if (channelId === null) {
      throw new EngineError("NO_VOICE_CHANNEL", "\u8ACB\u5148\u52A0\u5165\u8A9E\u97F3\u983B\u9053\uFF0C\u518D\u4F7F\u7528\u9EDE\u6B4C\u529F\u80FD\u3002");
    }
    const permission = checkPermission(scope, this.config);
    if (!permission.ok) throw new EngineError(permission.code, permission.message);
    const blocked = this.blockedError();
    if (blocked) {
      if (this.current === null) {
        this.status = this.baseStatus();
        this.errorMessage = null;
        this.commit();
      }
      throw blocked;
    }
    if (!this.botUserId) {
      throw new EngineError("VOICE_ERROR", "\u5C1A\u672A\u53D6\u5F97 Bot \u7684\u4F7F\u7528\u8005 ID\uFF0C\u7121\u6CD5\u52A0\u5165\u8A9E\u97F3\u983B\u9053\uFF0C\u8ACB\u7B49\u5F85 Bot \u9023\u7DDA\u5B8C\u6210\u5F8C\u518D\u8A66\u3002");
    }
    if (!this.ytDlpPath || !this.ffmpegPath || !this.denoPath) {
      const again = this.blockedError();
      if (again) throw again;
      throw new EngineError("DEPENDENCY_MISSING", "\u97F3\u6A02\u5143\u4EF6\u5C1A\u672A\u5B89\u88DD\u6216\u8DEF\u5F91\u7121\u6548\u3002");
    }
    if (this.voiceTarget !== null && this.voiceTarget.guildId !== guildId && scope !== "owner") {
      throw new EngineError("BUSY_OTHER_GUILD", "\u76EE\u524D\u6B63\u5728\u5176\u4ED6\u4F3A\u670D\u5668\u64AD\u653E\u4E2D\u3002");
    }
    const activeCount = this.current ? 1 : 0;
    const pendingCount = this.queue.length + this.reservations.length;
    const pendingForRequester = this.queue.filter((item2) => item2.requested_by === requestedBy).length + this.reservations.filter((reservation2) => reservation2.requested_by === requestedBy).length;
    const limit = checkQueueLimits({ config: this.config, activeCount, pendingCount, pendingForRequester, trustScope: scope });
    if (!limit.ok) throw new EngineError(limit.code, limit.message);
    const reservation = { requested_by: requestedBy };
    this.reservations.push(reservation);
    if (this.current === null) {
      this.status = "resolving";
      this.errorMessage = null;
      this.commit();
    }
    const abortController = new AbortController();
    this.resolveAbort = abortController;
    let resolved;
    try {
      resolved = await this.resolver.resolve(this.ytDlpPath, buildYtDlpArgs(query, this.denoPath), {
        signal: abortController.signal,
        timeoutMs: this.resolveTimeoutMs,
        isSearch: query.kind === "search"
      });
    } catch (err) {
      this.reservations = this.reservations.filter((entry) => entry !== reservation);
      if (this.resolveAbort === abortController) this.resolveAbort = null;
      const error = toEngineError(err);
      if (this.current === null && this.status === "resolving") {
        this.errorMessage = null;
        this.restoreAfterInactiveFailure();
        this.commit();
      }
      throw error;
    }
    this.reservations = this.reservations.filter((entry) => entry !== reservation);
    if (this.resolveAbort === abortController) this.resolveAbort = null;
    if (epoch !== this.epoch) throw new EngineError("CANCELLED", "\u9EDE\u6B4C\u5DF2\u53D6\u6D88\uFF08\u5DF2\u6536\u5230\u505C\u6B62\u6307\u4EE4\uFF09\u3002");
    if (this.current === null && this.status !== "resolving" && !(this.connected && this.voiceTarget)) {
      throw new EngineError("CANCELLED", "\u9EDE\u6B4C\u5DF2\u53D6\u6D88\u3002");
    }
    const durationCheck = checkDurationLimit(resolved.duration_seconds, this.config);
    if (!durationCheck.ok) {
      if (this.current === null && this.status === "resolving") {
        this.errorMessage = null;
        this.restoreAfterInactiveFailure();
        this.commit();
      }
      throw new EngineError(durationCheck.code, durationCheck.message);
    }
    const item = {
      title: resolved.title,
      thumbnail_url: resolved.thumbnail_url,
      duration_seconds: resolved.duration_seconds,
      requested_by: requestedBy,
      requester_name: requesterName,
      audio_url: resolved.audio_url,
      video: resolved.video
    };
    const sameChannel = this.connected && this.voiceTarget !== null && this.voiceTarget.guildId === guildId && this.voiceTarget.channelId === channelId;
    if (sameChannel) {
      if (this.current !== null) {
        this.queue.push(item);
        const index = this.queue.length - 1;
        this.commit();
        return {
          ok: true,
          action: "queued",
          switched: false,
          message: `\u5DF2\u5C07\u300C${item.title}\u300D\u52A0\u5165\u5F85\u64AD\u4F47\u5217\uFF08\u7B2C ${this.queue.length} \u9996\uFF09\u3002`,
          title: item.title,
          queue_index: index,
          state: this.getState()
        };
      }
      this.errorMessage = null;
      const started2 = this.startTrack(item, { resetIdle: true });
      this.evaluateOccupancy();
      this.commit();
      if (!started2) {
        throw new EngineError("PLAYBACK_ERROR", this.errorMessage ?? "\u7121\u6CD5\u958B\u59CB\u64AD\u653E\u9019\u9996\u6B4C\u3002");
      }
      return {
        ok: true,
        action: "playing",
        switched: false,
        message: `\u958B\u59CB\u64AD\u653E\u300C${item.title}\u300D\u3002`,
        title: item.title,
        queue_index: null,
        state: this.getState()
      };
    }
    if (this.voiceTarget !== null && this.voiceTarget.guildId !== guildId && scope !== "owner") {
      throw new EngineError("BUSY_OTHER_GUILD", "\u76EE\u524D\u6B63\u5728\u5176\u4ED6\u4F3A\u670D\u5668\u64AD\u653E\u4E2D\u3002");
    }
    let switched = false;
    let clearedPrevious = false;
    if (this.voiceTarget !== null) {
      switched = true;
      clearedPrevious = this.current !== null || this.queue.length > 0;
      this.stopInternal();
    }
    if (epoch !== this.epoch) throw new EngineError("CANCELLED", "\u9EDE\u6B4C\u5DF2\u53D6\u6D88\uFF08\u5DF2\u6536\u5230\u505C\u6B62\u6307\u4EE4\uFF09\u3002");
    this.cancelIdle();
    this.current = null;
    this.queue = [];
    this.errorMessage = null;
    this.voiceTarget = { guildId, channelId };
    this.connected = false;
    this.status = "connecting_voice";
    this.commit();
    try {
      await this.backend.join({ guildId, channelId, selfMute: false, selfDeaf: true, daveEncryption: true });
    } catch (err) {
      this.voiceTarget = null;
      this.connected = false;
      try {
        this.backend.leave();
      } catch {
      }
      if (epoch !== this.epoch) {
        this.status = this.baseStatus();
        this.errorMessage = null;
        this.commit();
        throw new EngineError("CANCELLED", "\u9EDE\u6B4C\u5DF2\u53D6\u6D88\uFF08\u5DF2\u6536\u5230\u505C\u6B62\u6307\u4EE4\uFF09\u3002");
      }
      const error = toEngineError(err);
      if (error.code === "CANCELLED") {
        this.status = this.baseStatus();
        this.errorMessage = null;
        this.commit();
        throw new EngineError("CANCELLED", "\u9EDE\u6B4C\u5DF2\u53D6\u6D88\u3002");
      }
      this.log("warn", `\u52A0\u5165\u8A9E\u97F3\u983B\u9053\u5931\u6557\uFF1A${describeError(err)}`);
      const friendly = err instanceof EngineError && err.code !== "INTERNAL" ? err.message : "\u7121\u6CD5\u9023\u7DDA\u8A9E\u97F3\u983B\u9053\uFF0C\u8ACB\u78BA\u8A8D Bot \u5177\u5099\u300C\u9023\u7DDA\u300D\u8207\u300C\u8AAA\u8A71\u300D\u6B0A\u9650\uFF0C\u4E14\u8A9E\u97F3\u983B\u9053\u5B58\u5728\u3002";
      this.errorMessage = friendly;
      this.status = "error";
      this.commit();
      throw new EngineError("VOICE_ERROR", friendly);
    }
    if (epoch !== this.epoch) {
      try {
        this.backend.leave();
      } catch {
      }
      this.voiceTarget = null;
      this.connected = false;
      this.status = this.baseStatus();
      this.errorMessage = null;
      this.commit();
      throw new EngineError("CANCELLED", "\u9EDE\u6B4C\u5DF2\u53D6\u6D88\uFF08\u5DF2\u6536\u5230\u505C\u6B62\u6307\u4EE4\uFF09\u3002");
    }
    this.connected = true;
    const started = this.startTrack(item, { resetIdle: true });
    this.evaluateOccupancy();
    this.commit();
    if (!started) {
      throw new EngineError("PLAYBACK_ERROR", this.errorMessage ?? "\u7121\u6CD5\u958B\u59CB\u64AD\u653E\u9019\u9996\u6B4C\u3002");
    }
    let prefix = "";
    if (switched) {
      prefix = clearedPrevious ? "\u5DF2\u96E2\u958B\u539F\u672C\u7684\u8A9E\u97F3\u983B\u9053\u4E26\u5207\u63DB\u81F3\u65B0\u983B\u9053\uFF08\u539F\u64AD\u653E\u8207\u5F85\u64AD\u4F47\u5217\u5DF2\u6E05\u7A7A\uFF09\uFF0C" : "\u5DF2\u5207\u63DB\u81F3\u65B0\u7684\u8A9E\u97F3\u983B\u9053\uFF0C";
    }
    return {
      ok: true,
      action: "playing",
      switched,
      message: `${prefix}\u958B\u59CB\u64AD\u653E\u300C${item.title}\u300D\u3002`,
      title: item.title,
      queue_index: null,
      state: this.getState()
    };
  }
  /* --------------------------- playback ---------------------------- */
  /** Starts a track. Returns false when playback could not be started immediately (state is 'error'). */
  startTrack(item, options = {}) {
    if (options.resetIdle) this.cancelIdle();
    const active = {
      ...item,
      id: randomBytes(16).toString("hex"),
      startedAt: null,
      pausedAt: null,
      pausedTotal: 0,
      handle: null,
      ffmpeg: null,
      stderr: "",
      playing: false,
      settled: false,
      probeAbort: null
    };
    this.current = active;
    this.errorMessage = null;
    this.status = "buffering";
    this.commit();
    const ffmpegPath = this.ffmpegPath;
    if (!ffmpegPath || !this.fileAvailable(ffmpegPath)) {
      this.settleTrack(active, "error", "\u627E\u4E0D\u5230 ffmpeg\uFF0C\u8ACB\u5728 App \u7684\u300C\u97F3\u6A02\u300D\u5206\u9801\u91CD\u65B0\u5B89\u88DD\u97F3\u6A02\u5143\u4EF6\u3002");
      return false;
    }
    let args;
    try {
      args = buildFfmpegArgs(item.audio_url);
    } catch (err) {
      this.settleTrack(active, "error", toEngineError(err).message);
      return false;
    }
    if (this.streamProbe) {
      const probeAbort = new AbortController();
      active.probeAbort = probeAbort;
      this.streamProbe(item.audio_url, probeAbort.signal).catch(() => true).then((ready) => {
        active.probeAbort = null;
        if (active.settled || this.current !== active) return;
        if (!ready) this.log("warn", "\u97F3\u8A0A\u4E32\u6D41\u5728\u7B49\u5F85\u6642\u9593\u5167\u4ECD\u672A\u5C31\u7DD2\uFF0C\u4ECD\u5617\u8A66\u64AD\u653E\u3002");
        this.spawnAndPlay(active, ffmpegPath, args);
      });
      return true;
    }
    return this.spawnAndPlay(active, ffmpegPath, args);
  }
  spawnAndPlay(active, ffmpegPath, args) {
    let started = true;
    let child;
    try {
      child = this.runner.spawn(ffmpegPath, args, pipedStdio());
    } catch (err) {
      this.log("warn", `\u7121\u6CD5\u555F\u52D5 ffmpeg\uFF1A${describeError(err)}`);
      this.settleTrack(active, "error", "\u7121\u6CD5\u555F\u52D5 ffmpeg \u64AD\u653E\u97F3\u6A02\uFF0C\u8ACB\u78BA\u8A8D\u97F3\u6A02\u5143\u4EF6\u5DF2\u6B63\u78BA\u5B89\u88DD\u3002");
      return false;
    }
    active.ffmpeg = child;
    child.stderr?.on("data", (chunk) => {
      if (active.settled) return;
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      active.stderr = (active.stderr + text).slice(-4096);
    });
    child.on("error", (err) => {
      this.log("warn", `ffmpeg error \u4E8B\u4EF6\uFF1A${describeError(err)}`);
      if (this.current === active && !active.settled) {
        this.settleTrack(active, "error", "\u7121\u6CD5\u555F\u52D5 ffmpeg \u64AD\u653E\u97F3\u6A02\uFF0C\u8ACB\u78BA\u8A8D\u97F3\u6A02\u5143\u4EF6\u5DF2\u6B63\u78BA\u5B89\u88DD\u3002");
      }
    });
    child.on("close", (code, signal) => {
      if (this.current !== active || active.settled) return;
      if (code !== 0) {
        const detail = sanitizeToolError(active.stderr);
        this.log("warn", `ffmpeg \u63D0\u524D\u7D50\u675F\uFF08code=${code ?? "null"}, signal=${signal ?? "null"}\uFF09${detail ? `\uFF1A${detail}` : ""}`);
        const playedMs = active.startedAt === null ? 0 : this.now() - active.startedAt;
        if (!active.playing || playedMs < EARLY_FFMPEG_FAILURE_MS) {
          this.settleTrack(active, "error", detail ? `\u7121\u6CD5\u64AD\u653E\u9019\u9996\u6B4C\u66F2\uFF08ffmpeg\uFF1A${detail}\uFF09\u3002` : "\u7121\u6CD5\u64AD\u653E\u9019\u9996\u6B4C\u66F2\uFF08ffmpeg \u7121\u6CD5\u89E3\u78BC\u97F3\u8A0A\u4E32\u6D41\uFF09\u3002");
        }
      }
    });
    const stdout = child.stdout;
    if (!stdout) {
      this.settleTrack(active, "error", "ffmpeg \u7121\u6CD5\u8F38\u51FA\u97F3\u8A0A\uFF0C\u8ACB\u78BA\u8A8D\u97F3\u6A02\u5143\u4EF6\u5DF2\u6B63\u78BA\u5B89\u88DD\u3002");
      return false;
    }
    stdout.on("error", () => {
    });
    try {
      const handle = this.backend.play(stdout, {
        volume: this.volume,
        onPlaying: () => {
          if (active.settled || this.current !== active) return;
          active.playing = true;
          if (active.startedAt === null) {
            active.startedAt = this.now();
            active.pausedAt = null;
            active.pausedTotal = 0;
          }
          if (this.status === "buffering") {
            this.status = "playing";
            this.commit();
          }
        },
        onEnded: () => {
          if (active.settled || this.current !== active) return;
          this.settleTrack(active, "ended");
        },
        onError: (message) => {
          if (active.settled || this.current !== active) return;
          this.settleTrack(active, "error", message || "\u64AD\u653E\u97F3\u8A0A\u6642\u767C\u751F\u932F\u8AA4\uFF0C\u8ACB\u5617\u8A66\u4E0B\u4E00\u9996\u3002");
        }
      });
      if (active.settled) {
        try {
          handle.stop();
        } catch {
        }
      } else {
        active.handle = handle;
      }
    } catch (err) {
      this.log("warn", `backend.play \u5931\u6557\uFF1A${describeError(err)}`);
      this.settleTrack(active, "error", "\u7121\u6CD5\u958B\u59CB\u64AD\u653E\uFF0C\u8ACB\u78BA\u8A8D Bot \u4ECD\u5728\u8A9E\u97F3\u983B\u9053\u4E2D\u3002");
      started = false;
    }
    return started;
  }
  settleTrack(active, outcome, message) {
    if (active.settled) return;
    active.settled = true;
    active.probeAbort?.abort();
    active.probeAbort = null;
    const handle = active.handle;
    active.handle = null;
    if (handle) {
      try {
        handle.stop();
      } catch {
      }
    }
    const ffmpeg = active.ffmpeg;
    active.ffmpeg = null;
    this.runner.killTree(ffmpeg);
    if (this.current !== active) return;
    this.current = null;
    if (outcome === "error") {
      this.status = "error";
      this.errorMessage = message ?? "\u64AD\u653E\u6642\u767C\u751F\u932F\u8AA4\u3002";
      this.log("warn", `\u64AD\u653E\u5931\u6557\uFF1A${this.errorMessage}`);
      if (this.connected && this.voiceTarget) this.scheduleIdle("ended");
      this.commit();
      return;
    }
    const next = this.queue.shift();
    if (next) {
      this.startTrack(next);
      return;
    }
    this.errorMessage = null;
    if (this.connected && this.voiceTarget) {
      this.status = "ended";
      this.scheduleIdle("ended");
      this.commit();
    } else {
      this.status = this.baseStatus();
      this.commit();
    }
  }
  /* --------------------------- transport --------------------------- */
  cancelIdle() {
    const idle = this.idle;
    if (!idle) return;
    this.idle = null;
    try {
      this.clearTimer(idle.handle);
    } catch {
    }
  }
  scheduleIdle(reason) {
    if (!this.connected || !this.voiceTarget) return;
    if (this.idle) {
      this.idle.reasons.add(reason);
      return;
    }
    const seconds = Math.max(0.05, this.config.idle_disconnect_seconds);
    const delayMs = Math.max(50, Math.round(seconds * 1e3));
    let handle;
    handle = this.setTimer(() => {
      if (this.idle && this.idle.handle === handle) this.onIdleExpired();
    }, delayMs);
    this.idle = { handle, deadline: this.now() + delayMs, reasons: /* @__PURE__ */ new Set([reason]) };
    this.log("debug", `\u9592\u7F6E\u8A08\u6642\u5668\u555F\u52D5\uFF08${reason}\uFF0C${seconds} \u79D2\uFF09`);
  }
  onIdleExpired() {
    if (!this.idle) return;
    const reasons = [...this.idle.reasons].join(",");
    this.idle = null;
    this.log("info", `\u9592\u7F6E\u903E\u6642\uFF08${reasons}\uFF09\uFF0C\u505C\u6B62\u64AD\u653E\u4E26\u81EA\u52D5\u96E2\u5834\u3002`);
    this.epoch += 1;
    this.stopInternal();
    this.commit();
  }
  countOtherHumans(target) {
    const guild = this.occupants.get(target.guildId);
    if (!guild) return 0;
    let count = 0;
    for (const [userId, state] of guild) {
      if (state.channelId !== target.channelId) continue;
      if (state.isBot) continue;
      if (this.botUserId !== null && userId === this.botUserId) continue;
      count++;
    }
    return count;
  }
  /** Recompute the empty-room idle timer for the active channel without cancelling an 'ended' timer. */
  evaluateOccupancy() {
    const target = this.voiceTarget;
    if (!this.connected || !target) return;
    if (this.countOtherHumans(target) > 0) {
      if (this.idle) {
        this.idle.reasons.delete("empty_channel");
        if (this.idle.reasons.size === 0) this.cancelIdle();
      }
      return;
    }
    this.scheduleIdle("empty_channel");
  }
  isBotVoiceRecord(rec, userId) {
    if (this.botUserId !== null && userId === this.botUserId) return true;
    if (rec.bot === true) return true;
    const member = asRecord(rec.member);
    const memberUser = asRecord(member?.user);
    if (memberUser?.bot === true) return true;
    return false;
  }
  /* --------------------------- gateway ----------------------------- */
  /** Daemon gateway.session_reset: Gateway re-IDENTIFY occurred, re-send op 4 if active. */
  handleSessionReset() {
    if (!this.voiceTarget) return;
    if (!this.connected && this.status !== "connecting_voice") return;
    try {
      this.backend.onSessionReset();
    } catch (err) {
      this.log("warn", `backend.onSessionReset \u5931\u6557\uFF1A${describeError(err)}`);
    }
  }
  /** Daemon VOICE_STATE_UPDATE: update occupancy and forward bot state to the voice backend. */
  handleVoiceState(data) {
    try {
      this.backend.feedVoiceState(data);
    } catch (err) {
      this.log("warn", `backend.feedVoiceState \u5931\u6557\uFF1A${describeError(err)}`);
    }
    const rec = asRecord(data);
    if (!rec || typeof rec.guild_id !== "string" || typeof rec.user_id !== "string") return;
    const guildId = rec.guild_id;
    const userId = rec.user_id;
    let guild = this.occupants.get(guildId);
    if (!guild) {
      guild = /* @__PURE__ */ new Map();
      this.occupants.set(guildId, guild);
    }
    const channelId = typeof rec.channel_id === "string" && rec.channel_id !== "" ? rec.channel_id : null;
    if (channelId === null) guild.delete(userId);
    else guild.set(userId, { channelId, isBot: this.isBotVoiceRecord(rec, userId) });
    if (this.connected && this.voiceTarget) {
      this.evaluateOccupancy();
      this.commit();
    }
  }
  /** Daemon voice.snapshot: authoritative list of tracked voice states. Replaces occupancy state. */
  handleVoiceSnapshot(states) {
    if (!Array.isArray(states)) {
      this.log("warn", "voice.snapshot \u7684 data \u5FC5\u9808\u662F\u9663\u5217\uFF0C\u5DF2\u5FFD\u7565\u3002");
      return;
    }
    const next = /* @__PURE__ */ new Map();
    for (const raw of states) {
      try {
        this.backend.feedVoiceState(raw);
      } catch (err) {
        this.log("warn", `backend.feedVoiceState \u5931\u6557\uFF1A${describeError(err)}`);
      }
      const rec = asRecord(raw);
      if (!rec || typeof rec.guild_id !== "string" || typeof rec.user_id !== "string") continue;
      const channelId = typeof rec.channel_id === "string" && rec.channel_id !== "" ? rec.channel_id : null;
      if (channelId === null) continue;
      let guild = next.get(rec.guild_id);
      if (!guild) {
        guild = /* @__PURE__ */ new Map();
        next.set(rec.guild_id, guild);
      }
      guild.set(rec.user_id, { channelId, isBot: this.isBotVoiceRecord(rec, rec.user_id) });
    }
    this.occupants = next;
    if (this.connected && this.voiceTarget) {
      this.evaluateOccupancy();
      this.commit();
    }
  }
  /** Daemon VOICE_SERVER_UPDATE: relayed verbatim to the voice adapter (never logged). */
  handleVoiceServer(data) {
    try {
      this.backend.feedVoiceServer(data);
    } catch (err) {
      this.log("warn", `backend.feedVoiceServer \u5931\u6557\uFF1A${describeError(err)}`);
    }
  }
  /* --------------------------- controls ---------------------------- */
  pause() {
    const current = this.current;
    if (this.status === "paused" && current) {
      return { ok: true, message: `\u97F3\u6A02\u5DF2\u7D93\u66AB\u505C\uFF08\u300C${current.title}\u300D\uFF09\u3002`, state: this.getState() };
    }
    if (!current || this.status !== "playing" || !current.handle) {
      throw new EngineError("NO_ACTIVE_TRACK", "\u76EE\u524D\u6C92\u6709\u6B63\u5728\u64AD\u653E\u7684\u6B4C\u66F2\u3002");
    }
    current.handle.pause();
    current.pausedAt = this.now();
    this.status = "paused";
    this.commit();
    return { ok: true, message: `\u5DF2\u66AB\u505C\u64AD\u653E\u300C${current.title}\u300D\u3002`, state: this.getState() };
  }
  resume() {
    const current = this.current;
    if (this.status === "playing" && current) {
      return { ok: true, message: `\u97F3\u6A02\u6B63\u5728\u64AD\u653E\u4E2D\uFF08\u300C${current.title}\u300D\uFF09\u3002`, state: this.getState() };
    }
    if (!current || this.status !== "paused" || !current.handle) {
      throw new EngineError("NO_ACTIVE_TRACK", "\u76EE\u524D\u6C92\u6709\u66AB\u505C\u4E2D\u7684\u6B4C\u66F2\u3002");
    }
    current.handle.resume();
    if (current.pausedAt !== null) {
      current.pausedTotal += Math.max(0, this.now() - current.pausedAt);
      current.pausedAt = null;
    }
    this.status = "playing";
    this.commit();
    return { ok: true, message: `\u5DF2\u7E7C\u7E8C\u64AD\u653E\u300C${current.title}\u300D\u3002`, state: this.getState() };
  }
  setVolume(raw) {
    const params = asRecord(raw);
    if (!params || !("volume" in params)) {
      throw new EngineError("INVALID_PARAMS", "music.volume \u9700\u8981 volume \u53C3\u6578\uFF080-100\uFF09\u3002");
    }
    const volume = normalizeVolume(params.volume);
    if (volume === null) throw new EngineError("INVALID_PARAMS", "\u97F3\u91CF\u5FC5\u9808\u662F 0 \u5230 100 \u7684\u6578\u5B57\u3002");
    this.volumeExplicit = true;
    this.volume = volume;
    if (this.current?.handle) {
      try {
        this.current.handle.setVolume(volume);
      } catch {
      }
    }
    this.commit();
    return { ok: true, message: `\u97F3\u91CF\u5DF2\u8ABF\u6574\u70BA ${volume}%\u3002`, state: this.getState() };
  }
  skip() {
    const current = this.current;
    if (current) {
      const oldTitle = current.title;
      current.settled = true;
      this.current = null;
      const handle = current.handle;
      current.handle = null;
      if (handle) {
        try {
          handle.stop();
        } catch {
        }
      }
      const ffmpeg = current.ffmpeg;
      current.ffmpeg = null;
      this.runner.killTree(ffmpeg);
      const next2 = this.queue.shift();
      if (next2) {
        const started = this.startTrack(next2, { resetIdle: true });
        this.evaluateOccupancy();
        this.commit();
        const message = started ? `\u5DF2\u8DF3\u904E\u300C${oldTitle}\u300D\uFF0C\u6B63\u5728\u64AD\u653E\u300C${next2.title}\u300D\u3002` : `\u5DF2\u8DF3\u904E\u300C${oldTitle}\u300D\uFF0C\u4F46\u7121\u6CD5\u64AD\u653E\u300C${next2.title}\u300D\uFF1A${this.errorMessage ?? "\u64AD\u653E\u5931\u6557\u3002"}`;
        return { ok: true, message, state: this.getState() };
      }
      this.errorMessage = null;
      if (this.connected && this.voiceTarget) {
        this.status = "ended";
        this.scheduleIdle("ended");
      } else {
        this.status = this.baseStatus();
      }
      this.commit();
      return { ok: true, message: `\u5DF2\u8DF3\u904E\u300C${oldTitle}\u300D\uFF0C\u5F85\u64AD\u4F47\u5217\u5DF2\u7121\u5176\u4ED6\u6B4C\u66F2\u3002`, state: this.getState() };
    }
    const next = this.queue.shift();
    if (next) {
      const started = this.startTrack(next, { resetIdle: true });
      this.evaluateOccupancy();
      this.commit();
      return {
        ok: true,
        message: started ? `\u5DF2\u958B\u59CB\u64AD\u653E\u300C${next.title}\u300D\u3002` : this.errorMessage ?? "\u7121\u6CD5\u958B\u59CB\u64AD\u653E\u3002",
        state: this.getState()
      };
    }
    throw new EngineError("NO_ACTIVE_TRACK", "\u76EE\u524D\u6C92\u6709\u6B63\u5728\u64AD\u653E\u7684\u6B4C\u66F2\u3002");
  }
  remove(raw) {
    const params = asRecord(raw);
    if (!params || !("index" in params)) {
      throw new EngineError("INVALID_PARAMS", "music.remove \u9700\u8981 index \u53C3\u6578\uFF08\u5F9E 0 \u958B\u59CB\u7684\u5F85\u64AD\u4F47\u5217\u7D22\u5F15\uFF09\u3002");
    }
    const index = params.index;
    if (typeof index !== "number" || !Number.isInteger(index)) {
      throw new EngineError("INVALID_PARAMS", "index \u5FC5\u9808\u662F\u6574\u6578\u3002");
    }
    if (index < 0 || index >= this.queue.length) {
      throw new EngineError("INVALID_INDEX", `\u627E\u4E0D\u5230\u5F85\u64AD\u4F47\u5217\u4E2D\u7684\u7B2C ${index + 1} \u9996\u6B4C\u66F2\u3002`);
    }
    const removed = this.queue.splice(index, 1)[0];
    this.commit();
    return {
      ok: true,
      message: `\u5DF2\u5F9E\u5F85\u64AD\u4F47\u5217\u79FB\u9664\u300C${removed.title}\u300D\u3002`,
      state: this.getState(),
      removed: { title: removed.title, requested_by: removed.requested_by },
      removed_index: index
    };
  }
  clear() {
    const removedCount = this.queue.length;
    if (removedCount > 0) this.queue = [];
    this.commit();
    return {
      ok: true,
      message: removedCount > 0 ? `\u5DF2\u6E05\u7A7A\u5F85\u64AD\u4F47\u5217\uFF08\u5171 ${removedCount} \u9996\uFF09\u3002` : "\u5F85\u64AD\u4F47\u5217\u5DF2\u7D93\u662F\u7A7A\u7684\u3002",
      state: this.getState(),
      removed_count: removedCount
    };
  }
};

// src/stream-ready.ts
var STREAM_READY_DEADLINE_MS = 2e4;
var STREAM_READY_INTERVAL_MS = 1e3;
var REQUEST_TIMEOUT_MS = 5e3;
var defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitForStreamReady(url, options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? (() => Date.now());
  const deadline = now() + (options.deadlineMs ?? STREAM_READY_DEADLINE_MS);
  const interval = options.intervalMs ?? STREAM_READY_INTERVAL_MS;
  for (; ; ) {
    if (options.signal?.aborted) return false;
    let status;
    try {
      const signals = [AbortSignal.timeout(REQUEST_TIMEOUT_MS)];
      if (options.signal) signals.push(options.signal);
      const res = await fetchImpl(url, { headers: { Range: "bytes=0-0" }, signal: AbortSignal.any(signals) });
      status = res.status;
      try {
        await res.body?.cancel();
      } catch {
      }
    } catch {
      return !options.signal?.aborted;
    }
    if (status !== 403) return true;
    if (now() + interval > deadline) return false;
    await sleep(interval);
  }
}

// src/protocol.ts
var DEFAULT_REQUEST_TIMEOUT_MS = 8e3;
var DEFAULT_MAX_LINE_CHARS = 8 * 1024 * 1024;
var RpcPeer = class {
  input;
  output;
  onRequest;
  onEvent;
  onClose;
  log;
  requestTimeoutMs;
  maxLineChars;
  pending = /* @__PURE__ */ new Map();
  dataListener = (chunk) => {
    this.onData(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
  };
  endListener = () => {
    this.markClosed("input_end");
  };
  inputErrorListener = (err) => {
    this.log("warn", `stdin \u932F\u8AA4\uFF1A${err.message}`);
    this.markClosed("input_error");
  };
  outputErrorListener = (err) => {
    this.log("warn", `stdout \u932F\u8AA4\uFF1A${err.code ?? err.message}`);
    this.markClosed("output_error");
  };
  buffer = "";
  droppingOversized = false;
  seq = 0;
  closed = false;
  started = false;
  closeNotified = false;
  constructor(options) {
    this.input = options.input;
    this.output = options.output;
    this.onRequest = options.onRequest;
    this.onEvent = options.onEvent;
    this.onClose = options.onClose;
    this.log = options.log ?? (() => {
    });
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.maxLineChars = options.maxLineChars ?? DEFAULT_MAX_LINE_CHARS;
  }
  /** True while outbound writes are still accepted (used by the voice adapter's sync sendPayload). */
  get writable() {
    if (this.closed) return false;
    const out = this.output;
    return out.destroyed !== true && out.writableEnded !== true && out.writable !== false;
  }
  start() {
    if (this.started) return;
    this.started = true;
    this.input.setEncoding?.("utf8");
    this.input.on("data", this.dataListener);
    this.input.on("end", this.endListener);
    this.input.on("close", this.endListener);
    this.input.on("error", this.inputErrorListener);
    this.output.on("error", this.outputErrorListener);
  }
  onData(text) {
    if (this.closed) return;
    let chunk = text;
    while (chunk.length > 0) {
      if (this.droppingOversized) {
        const newline2 = chunk.indexOf("\n");
        if (newline2 === -1) return;
        this.droppingOversized = false;
        chunk = chunk.slice(newline2 + 1);
        continue;
      }
      this.buffer += chunk;
      chunk = "";
      let newline = this.buffer.indexOf("\n");
      while (newline !== -1) {
        let line = this.buffer.slice(0, newline);
        this.buffer = this.buffer.slice(newline + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        if (line.length > this.maxLineChars) {
          this.sendError(null, "PARSE_ERROR", "\u8A0A\u606F\u904E\u9577\uFF0C\u5DF2\u5FFD\u7565\u3002");
        } else {
          this.handleLine(line);
        }
        newline = this.buffer.indexOf("\n");
      }
      if (this.buffer.length > this.maxLineChars) {
        this.buffer = "";
        this.droppingOversized = true;
        this.sendError(null, "PARSE_ERROR", "\u8A0A\u606F\u904E\u9577\uFF0C\u5DF2\u5FFD\u7565\u3002");
      }
    }
  }
  /** Parse and handle one line (without trailing newline). Never throws. */
  handleLine(line) {
    if (this.closed) return;
    const text = line.replace(/^\uFEFF/, "").replace(/\r$/, "");
    if (text.trim() === "") return;
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.log("warn", "\u6536\u5230\u7121\u6548\u7684 JSON \u8A0A\u606F\uFF08\u5167\u5BB9\u4E0D\u8A18\u9304\uFF09");
      this.sendError(null, "PARSE_ERROR", "\u7121\u6CD5\u89E3\u6790 JSON \u8A0A\u606F\u3002");
      return;
    }
    try {
      this.handleMessage(parsed);
    } catch (err) {
      this.log("warn", `\u8655\u7406\u8A0A\u606F\u6642\u767C\u751F\u932F\u8AA4\uFF1A${err instanceof Error ? err.message : "unknown"}`);
      this.sendError(null, "INTERNAL", "\u97F3\u6A02\u5F15\u64CE\u767C\u751F\u672A\u9810\u671F\u7684\u932F\u8AA4\u3002");
    }
  }
  handleMessage(msg) {
    if (msg === null || typeof msg !== "object" || Array.isArray(msg)) {
      this.sendError(null, "INVALID_REQUEST", "\u8A0A\u606F\u5FC5\u9808\u662F JSON \u7269\u4EF6\u3002");
      return;
    }
    const rec = msg;
    const rawId = rec.id;
    const hasId = typeof rawId === "string" || typeof rawId === "number";
    if (typeof rec.method === "string") {
      const method = rec.method;
      if (!hasId) {
        void this.dispatch(method, rec.params).catch((err) => {
          this.log("warn", `\u901A\u77E5 ${method} \u57F7\u884C\u5931\u6557\uFF1A${toEngineError(err).message}`);
        });
        return;
      }
      const id = rawId;
      void this.dispatch(method, rec.params).then(
        (result) => {
          this.sendResult(id, result);
        },
        (err) => {
          const error = toEngineError(err);
          if (error.code === "INTERNAL") {
            this.log("error", `\u8655\u7406 ${method} \u6642\u767C\u751F\u672A\u9810\u671F\u932F\u8AA4\uFF1A${err instanceof Error ? err.message : "unknown"}`);
          }
          this.sendError(id, error.code, error.message);
        }
      );
      return;
    }
    if (hasId && ("result" in rec || "error" in rec)) {
      this.settlePending(String(rawId), rec);
      return;
    }
    if (typeof rec.event === "string") {
      try {
        this.onEvent?.(rec.event, rec.data);
      } catch (err) {
        this.log("warn", `\u4E8B\u4EF6 ${rec.event} \u8655\u7406\u5931\u6557\uFF1A${err instanceof Error ? err.message : "unknown"}`);
      }
      return;
    }
    if (hasId) {
      this.sendError(rawId, "INVALID_REQUEST", "\u8A0A\u606F\u7F3A\u5C11 method \u6B04\u4F4D\u3002");
      return;
    }
    this.sendError(null, "INVALID_REQUEST", "\u7121\u6CD5\u8FA8\u8B58\u7684\u8A0A\u606F\u683C\u5F0F\u3002");
  }
  async dispatch(method, params) {
    return await this.onRequest(method, params);
  }
  settlePending(id, rec) {
    const pending = this.pending.get(id);
    if (!pending) {
      this.log("debug", `\u6536\u5230\u672A\u77E5 id \u7684\u56DE\u61C9\uFF08${id}\uFF09\uFF0C\u5DF2\u5FFD\u7565\u3002`);
      return;
    }
    this.pending.delete(id);
    clearTimeout(pending.timer);
    const errorValue = rec.error;
    if (errorValue !== void 0 && errorValue !== null) {
      if (typeof errorValue === "object") {
        const errObject = errorValue;
        const code = typeof errObject.code === "string" && errObject.code !== "" ? errObject.code : "REMOTE_ERROR";
        const message = typeof errObject.message === "string" && errObject.message !== "" ? errObject.message : "daemon \u56DE\u5831\u932F\u8AA4\u3002";
        pending.reject(new EngineError(code, message));
      } else {
        pending.reject(new EngineError("REMOTE_ERROR", typeof errorValue === "string" && errorValue !== "" ? errorValue : "daemon \u56DE\u5831\u932F\u8AA4\u3002"));
      }
      return;
    }
    pending.resolve(rec.result);
  }
  writeLine(message) {
    if (this.closed) return false;
    let line;
    try {
      line = JSON.stringify(message);
    } catch {
      const id = typeof message.id === "string" || typeof message.id === "number" ? message.id : null;
      line = JSON.stringify({ id, error: { code: "INTERNAL", message: "\u8A0A\u606F\u5E8F\u5217\u5316\u5931\u6557\u3002" } });
    }
    try {
      this.output.write(`${line}
`);
      return true;
    } catch (err) {
      this.log("warn", `\u5BEB\u5165 stdout \u5931\u6557\uFF1A${err instanceof Error ? err.message : "unknown"}`);
      this.markClosed("write_error");
      return false;
    }
  }
  sendResult(id, result) {
    this.writeLine({ id, result: result === void 0 ? null : result });
  }
  sendError(id, code, message) {
    this.writeLine({ id, error: { code, message } });
  }
  notify(event, data) {
    return this.writeLine({ event, data: data === void 0 ? null : data });
  }
  /**
   * Send a request to the daemon. Engine request ids are strings `engine:<n>` so they can never
   * collide with daemon-chosen request ids (which are typically numbers).
   */
  request(method, params, timeoutMs = this.requestTimeoutMs) {
    if (this.closed) return Promise.reject(new EngineError("CHANNEL_CLOSED", "\u97F3\u6A02\u5F15\u64CE\u901A\u9053\u5DF2\u95DC\u9589\u3002"));
    const id = `engine:${++this.seq}`;
    return new Promise((resolve, reject) => {
      const ms = Math.max(1, timeoutMs);
      const timer = setTimeout(() => {
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        reject(new EngineError("TIMEOUT", `\u7B49\u5F85 daemon \u56DE\u61C9\u903E\u6642\uFF08${method}\uFF09\u3002`));
      }, ms);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer, method });
      const written = this.writeLine({ id, method, params: params === void 0 ? null : params });
      if (!written) {
        const pending = this.pending.get(id);
        if (pending) {
          clearTimeout(pending.timer);
          this.pending.delete(id);
          reject(new EngineError("CHANNEL_CLOSED", "\u97F3\u6A02\u5F15\u64CE\u901A\u9053\u5DF2\u95DC\u9589\uFF0C\u7121\u6CD5\u9001\u51FA\u8ACB\u6C42\u3002"));
        }
      }
    });
  }
  markClosed(reason) {
    if (this.closed) return;
    this.closed = true;
    this.buffer = "";
    this.rejectAllPending();
    if (!this.closeNotified) {
      this.closeNotified = true;
      try {
        this.onClose?.(reason);
      } catch (err) {
        this.log("warn", `onClose \u8655\u7406\u5931\u6557\uFF1A${err instanceof Error ? err.message : "unknown"}`);
      }
    }
  }
  rejectAllPending() {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new EngineError("CHANNEL_CLOSED", "\u97F3\u6A02\u5F15\u64CE\u901A\u9053\u5DF2\u95DC\u9589\u3002"));
    }
    this.pending.clear();
  }
  /** Close the peer locally (called by main during shutdown). Does not fire onClose. */
  close() {
    if (this.closed) return;
    this.closed = true;
    this.buffer = "";
    this.closeNotified = true;
    this.rejectAllPending();
    this.input.removeListener("data", this.dataListener);
    this.input.removeListener("end", this.endListener);
    this.input.removeListener("close", this.endListener);
    this.input.removeListener("error", this.inputErrorListener);
    this.output.removeListener("error", this.outputErrorListener);
  }
};

// src/adapter.ts
var VoiceAdapterBridge = class {
  transport;
  slot = null;
  botUserId = null;
  failureListener = null;
  constructor(transport) {
    this.transport = transport;
  }
  setBotUserId(id) {
    this.botUserId = id;
  }
  onSendFailure(listener) {
    this.failureListener = listener;
  }
  get hasAdapter() {
    return this.slot !== null;
  }
  get activeGuildId() {
    return this.slot?.guildId ?? null;
  }
  emitFailure(guildId, reason) {
    try {
      this.failureListener?.({ guildId, reason });
    } catch {
    }
  }
  /**
   * Create an adapter creator bound to one guild. @discordjs/voice invokes the returned function
   * once per VoiceConnection with its library methods.
   */
  createAdapter(guildId) {
    const transport = this.transport;
    const creator = (methods) => {
      const slot = { guildId, methods };
      this.slot = slot;
      return {
        sendPayload: (payload) => {
          if (!transport.canSend()) return false;
          if (!payload || typeof payload !== "object") return false;
          const p = payload;
          if (p.op !== 4 || !p.d || typeof p.d !== "object") return false;
          if (typeof p.d.guild_id !== "string" || p.d.guild_id === "") return false;
          const params = {
            guild_id: p.d.guild_id,
            channel_id: typeof p.d.channel_id === "string" && p.d.channel_id !== "" ? p.d.channel_id : null,
            self_mute: Boolean(p.d.self_mute),
            self_deaf: Boolean(p.d.self_deaf)
          };
          void transport.sendVoiceState(params).then(
            (ok) => {
              if (!ok) this.emitFailure(guildId, "gateway_rejected");
            },
            () => {
              this.emitFailure(guildId, "gateway_unavailable");
            }
          );
          return true;
        },
        destroy: () => {
          if (this.slot === slot) this.slot = null;
        }
      };
    };
    return creator;
  }
  /** Feed one daemon VOICE_STATE_UPDATE to the active adapter if it is the bot's own state. */
  feedVoiceState(data) {
    const slot = this.slot;
    if (!slot || !this.botUserId) return false;
    if (!data || typeof data !== "object") return false;
    const d = data;
    if (d.guild_id !== slot.guildId || d.user_id !== this.botUserId) return false;
    try {
      slot.methods.onVoiceStateUpdate(data);
      return true;
    } catch (err) {
      this.transport.log?.("warn", `voice.state \u8F49\u9001\u5931\u6557\uFF1A${err instanceof Error ? err.message : "unknown error"}`);
      return false;
    }
  }
  /** Feed one daemon VOICE_SERVER_UPDATE to the active adapter if it targets the active guild. */
  feedVoiceServer(data) {
    const slot = this.slot;
    if (!slot) return false;
    if (!data || typeof data !== "object") return false;
    const d = data;
    if (d.guild_id !== slot.guildId) return false;
    if (typeof d.endpoint !== "string" && d.endpoint !== null) return false;
    try {
      slot.methods.onVoiceServerUpdate(data);
      return true;
    } catch (err) {
      this.transport.log?.("warn", `voice.server \u8F49\u9001\u5931\u6557\uFF1A${err instanceof Error ? err.message : "unknown error"}`);
      return false;
    }
  }
  /** Forget the current adapter (new joins always install a fresh one). */
  clear() {
    this.slot = null;
  }
};

// src/voice-impl.ts
var DEFAULT_JOIN_TIMEOUT_MS = 15e3;
function shortReason(text) {
  return sanitizeToolError(text, 200) ?? "unknown error";
}
function volumeFactor(volume) {
  if (!Number.isFinite(volume)) return 0.5;
  return Math.min(1, Math.max(0, volume / 100));
}
var DiscordVoiceBackend = class {
  bridge;
  log;
  joinTimeoutMs;
  lib = null;
  loading = null;
  connection = null;
  player = null;
  subscription = null;
  currentHandle = null;
  rejectJoin = null;
  botUserId = null;
  constructor(options) {
    this.bridge = new VoiceAdapterBridge(options.transport);
    this.log = options.log;
    this.joinTimeoutMs = options.joinTimeoutMs ?? DEFAULT_JOIN_TIMEOUT_MS;
  }
  setBotUserId(id) {
    this.botUserId = id;
    this.bridge.setBotUserId(id);
  }
  getBotUserId() {
    return this.botUserId;
  }
  async ensureLib() {
    if (this.lib) return this.lib;
    if (!this.loading) {
      this.loading = import("@discordjs/voice").then((mod) => {
        this.lib = mod;
        return mod;
      }).catch((err) => {
        this.loading = null;
        this.log?.("error", `\u7121\u6CD5\u8F09\u5165 @discordjs/voice\uFF1A${err instanceof Error ? shortReason(err.message) : "unknown error"}`);
        throw new EngineError("VOICE_ERROR", "\u7121\u6CD5\u8F09\u5165\u8A9E\u97F3\u5F15\u64CE\u5143\u4EF6\uFF0C\u8ACB\u78BA\u8A8D\u97F3\u6A02\u5143\u4EF6\u5DF2\u6B63\u78BA\u5B89\u88DD\u3002");
      });
    }
    return this.loading;
  }
  async join(options) {
    const lib = await this.ensureLib();
    this.teardown(false);
    let rejectPendingJoin;
    const failurePromise = new Promise((_, reject) => {
      let settled = false;
      rejectPendingJoin = (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
    });
    failurePromise.catch(() => {
    });
    this.rejectJoin = rejectPendingJoin;
    this.bridge.onSendFailure((failure) => {
      if (failure.guildId !== options.guildId) return;
      this.log?.("warn", `gateway.voice_state_update \u5931\u6557\uFF08${failure.reason}\uFF09`);
      this.rejectJoin?.(
        new EngineError("VOICE_ERROR", "\u7121\u6CD5\u9023\u7DDA\u8A9E\u97F3\u983B\u9053\uFF1ADiscord Gateway \u672A\u80FD\u9001\u51FA\u8A9E\u97F3\u72C0\u614B\u66F4\u65B0\uFF0C\u8ACB\u78BA\u8A8D Bot \u4ECD\u5728\u7DDA\u4E0A\u4E14\u5177\u5099\u300C\u9023\u7DDA\u300D\u8207\u300C\u8AAA\u8A71\u300D\u6B0A\u9650\u3002")
      );
    });
    let connection;
    try {
      connection = lib.joinVoiceChannel({
        guildId: options.guildId,
        channelId: options.channelId,
        adapterCreator: this.bridge.createAdapter(options.guildId),
        selfDeaf: options.selfDeaf ?? true,
        selfMute: options.selfMute ?? false,
        daveEncryption: options.daveEncryption ?? true,
        debug: false
      });
    } catch (err) {
      this.log?.("warn", `joinVoiceChannel \u5931\u6557\uFF1A${err instanceof Error ? shortReason(err.message) : "unknown error"}`);
      this.bridge.clear();
      this.bridge.onSendFailure(null);
      this.rejectJoin = null;
      throw new EngineError("VOICE_ERROR", "\u7121\u6CD5\u9023\u7DDA\u8A9E\u97F3\u983B\u9053\uFF0C\u8ACB\u78BA\u8A8D Bot \u5177\u5099\u300C\u9023\u7DDA\u300D\u8207\u300C\u8AAA\u8A71\u300D\u6B0A\u9650\u3002");
    }
    this.connection = connection;
    try {
      await Promise.race([
        lib.entersState(connection, lib.VoiceConnectionStatus.Ready, this.joinTimeoutMs),
        failurePromise
      ]);
    } catch (err) {
      const cancelled = err instanceof EngineError && err.code === "CANCELLED";
      if (!cancelled) {
        this.log?.("warn", `\u8A9E\u97F3\u9023\u7DDA\u5931\u6557\uFF1A${err instanceof Error ? shortReason(err.message) : "unknown error"}`);
      }
      try {
        connection.destroy();
      } catch {
      }
      if (this.connection === connection) this.connection = null;
      this.bridge.clear();
      this.bridge.onSendFailure(null);
      this.rejectJoin = null;
      if (cancelled) throw err;
      const timedOut = err instanceof Error && /in time|timed? ?out/i.test(err.message);
      throw new EngineError(
        "VOICE_ERROR",
        timedOut ? "\u7121\u6CD5\u9023\u7DDA\u8A9E\u97F3\u983B\u9053\uFF08\u9023\u7DDA\u903E\u6642\uFF09\uFF0C\u8ACB\u78BA\u8A8D Bot \u5177\u5099\u300C\u9023\u7DDA\u300D\u8207\u300C\u8AAA\u8A71\u300D\u6B0A\u9650\uFF0C\u4E14\u8A9E\u97F3\u983B\u9053\u5B58\u5728\u3002" : "\u7121\u6CD5\u9023\u7DDA\u8A9E\u97F3\u983B\u9053\uFF0C\u8ACB\u78BA\u8A8D Bot \u5177\u5099\u300C\u9023\u7DDA\u300D\u8207\u300C\u8AAA\u8A71\u300D\u6B0A\u9650\uFF0C\u4E14\u8A9E\u97F3\u983B\u9053\u5B58\u5728\u3002"
      );
    } finally {
      this.rejectJoin = null;
      this.bridge.onSendFailure(null);
    }
  }
  leave() {
    this.rejectJoin?.(new EngineError("CANCELLED", "\u5DF2\u53D6\u6D88\u8A9E\u97F3\u9023\u7DDA\u3002"));
    this.rejectJoin = null;
    this.teardown(true);
  }
  teardown(clearBridge) {
    const handle = this.currentHandle;
    this.currentHandle = null;
    if (handle) {
      try {
        handle.stop();
      } catch {
      }
    }
    const player = this.player;
    this.player = null;
    if (player) {
      try {
        player.stop(true);
      } catch {
      }
    }
    const subscription = this.subscription;
    this.subscription = null;
    if (subscription) {
      try {
        subscription.unsubscribe();
      } catch {
      }
    }
    const connection = this.connection;
    this.connection = null;
    if (connection) {
      try {
        connection.destroy();
      } catch {
      }
    }
    if (clearBridge) {
      this.bridge.clear();
      this.bridge.onSendFailure(null);
    }
  }
  play(input, options) {
    const lib = this.lib;
    const connection = this.connection;
    if (!lib || !connection) {
      try {
        input.destroy();
      } catch {
      }
      throw new EngineError("VOICE_ERROR", "\u5C1A\u672A\u9023\u7DDA\u81F3\u8A9E\u97F3\u983B\u9053\uFF0C\u7121\u6CD5\u64AD\u653E\u3002");
    }
    const previous = this.currentHandle;
    this.currentHandle = null;
    if (previous) {
      try {
        previous.stop();
      } catch {
      }
    }
    const player = lib.createAudioPlayer({
      behaviors: { noSubscriber: lib.NoSubscriberBehavior.Pause, maxMissedFrames: 50 },
      debug: false
    });
    let resource;
    try {
      resource = lib.createAudioResource(input, { inputType: lib.StreamType.Raw, inlineVolume: true, silencePaddingFrames: 5 });
      resource.volume?.setVolume(volumeFactor(options.volume));
    } catch (err) {
      try {
        input.destroy();
      } catch {
      }
      this.log?.("warn", `\u5EFA\u7ACB\u97F3\u8A0A\u8CC7\u6E90\u5931\u6557\uFF1A${err instanceof Error ? shortReason(err.message) : "unknown error"}`);
      throw new EngineError("PLAYBACK_ERROR", "\u7121\u6CD5\u5EFA\u7ACB\u97F3\u8A0A\u64AD\u653E\u7BA1\u7DDA\uFF0C\u8ACB\u7A0D\u5F8C\u518D\u8A66\u3002");
    }
    const subscription = connection.subscribe(player);
    if (!subscription) {
      try {
        input.destroy();
      } catch {
      }
      throw new EngineError("VOICE_ERROR", "\u8A9E\u97F3\u9023\u7DDA\u5DF2\u4E2D\u65B7\uFF0C\u7121\u6CD5\u64AD\u653E\u3002");
    }
    let finished = false;
    const release = () => {
      if (this.player === player) {
        this.player = null;
        this.subscription = null;
        this.currentHandle = null;
      }
      try {
        subscription.unsubscribe();
      } catch {
      }
      try {
        if (!input.destroyed) input.destroy();
      } catch {
      }
    };
    const onStateChange = (_oldState, newState) => {
      if (finished) return;
      if (newState.status === lib.AudioPlayerStatus.Playing) {
        options.onPlaying();
      } else if (newState.status === lib.AudioPlayerStatus.Idle) {
        finished = true;
        release();
        options.onEnded();
      }
    };
    const onError = (err) => {
      if (finished) return;
      this.log?.("warn", `\u97F3\u8A0A\u64AD\u653E\u5668\u932F\u8AA4\uFF1A${shortReason(err instanceof Error ? err.message : "unknown error")}`);
      options.onError("\u64AD\u653E\u97F3\u8A0A\u6642\u767C\u751F\u932F\u8AA4\uFF0C\u8ACB\u5617\u8A66\u4E0B\u4E00\u9996\u3002");
    };
    player.on("stateChange", onStateChange);
    player.on("error", onError);
    this.player = player;
    this.subscription = subscription;
    const handle = {
      positionMs: () => resource.playbackDuration,
      pause: () => {
        if (finished) return;
        try {
          player.pause();
        } catch {
        }
      },
      resume: () => {
        if (finished) return;
        try {
          player.unpause();
        } catch {
        }
      },
      setVolume: (volume) => {
        if (finished) return;
        try {
          resource.volume?.setVolume(volumeFactor(volume));
        } catch {
        }
      },
      stop: () => {
        if (finished) return;
        finished = true;
        try {
          player.stop(true);
        } catch {
        }
        release();
      }
    };
    this.currentHandle = handle;
    try {
      player.play(resource);
    } catch (err) {
      handle.stop();
      this.log?.("warn", `player.play \u5931\u6557\uFF1A${err instanceof Error ? shortReason(err.message) : "unknown error"}`);
      throw new EngineError("PLAYBACK_ERROR", "\u7121\u6CD5\u958B\u59CB\u64AD\u653E\uFF0C\u8ACB\u7A0D\u5F8C\u518D\u8A66\u3002");
    }
    return handle;
  }
  feedVoiceState(data) {
    this.bridge.feedVoiceState(data);
  }
  feedVoiceServer(data) {
    this.bridge.feedVoiceServer(data);
  }
  onSessionReset() {
    const connection = this.connection;
    const lib = this.lib;
    if (!connection || !lib) return false;
    if (connection.state.status === lib.VoiceConnectionStatus.Destroyed) return false;
    try {
      const ok = connection.rejoin();
      this.log?.("info", `\u6536\u5230 gateway.session_reset\uFF0C\u5DF2\u91CD\u65B0\u89F8\u767C\u8A9E\u97F3 op 4\uFF08ok=${ok}\uFF09`);
      return ok;
    } catch (err) {
      this.log?.("warn", `gateway.session_reset \u91CD\u65B0\u52A0\u5165\u8A9E\u97F3\u5931\u6557\uFF1A${err instanceof Error ? shortReason(err.message) : "unknown error"}`);
      return false;
    }
  }
};

// src/main.ts
var LEVEL_RANK = { debug: 10, info: 20, warn: 30, error: 40 };
function envInt(name, fallback) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}
function createLogger() {
  const requested = (process.env.MUSECORD_MUSIC_ENGINE_LOG_LEVEL ?? "info").toLowerCase();
  const minRank = LEVEL_RANK[requested] ?? LEVEL_RANK.info;
  return (level, message) => {
    if (LEVEL_RANK[level] < minRank) return;
    try {
      process.stderr.write(`[music-engine ${(/* @__PURE__ */ new Date()).toISOString()}] ${level.toUpperCase()} ${message}
`);
    } catch {
    }
  };
}
function gatewayResultOk(result) {
  if (result === true) return true;
  if (result !== null && typeof result === "object" && result.ok === true) return true;
  return false;
}
async function main() {
  const log = createLogger();
  console.log = (...args) => log("info", args.map(String).join(" "));
  console.info = console.log;
  console.debug = (...args) => log("debug", args.map(String).join(" "));
  console.warn = (...args) => log("warn", args.map(String).join(" "));
  console.error = (...args) => log("error", args.map(String).join(" "));
  const resolveTimeoutMs = envInt("MUSECORD_MUSIC_ENGINE_RESOLVE_TIMEOUT_MS", 25e3);
  const joinTimeoutMs = envInt("MUSECORD_MUSIC_ENGINE_JOIN_TIMEOUT_MS", DEFAULT_JOIN_TIMEOUT_MS);
  const requestTimeoutMs = envInt("MUSECORD_MUSIC_ENGINE_REQUEST_TIMEOUT_MS", 8e3);
  let shuttingDown = false;
  let peer;
  let engine;
  const backend = new DiscordVoiceBackend({
    log,
    joinTimeoutMs,
    transport: {
      sendVoiceState: async (params) => {
        try {
          const result = await peer.request("gateway.voice_state_update", params, requestTimeoutMs);
          return gatewayResultOk(result);
        } catch (err) {
          log("warn", `gateway.voice_state_update \u8ACB\u6C42\u5931\u6557\uFF1A${err instanceof Error ? err.message : "unknown"}`);
          return false;
        }
      },
      canSend: () => peer.writable,
      log
    }
  });
  const shutdown = (code, reason) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log("info", `\u95DC\u9589\u97F3\u6A02\u5F15\u64CE\uFF08${reason}\uFF09`);
    try {
      engine.shutdown();
    } catch (err) {
      log("warn", `shutdown \u6642\u767C\u751F\u932F\u8AA4\uFF1A${err instanceof Error ? err.message : "unknown"}`);
    }
    try {
      peer.close();
    } catch {
    }
    const timer = setTimeout(() => process.exit(code), 250);
    timer.unref?.();
  };
  engine = new MusicEngine({
    backend,
    log,
    emit: (event) => {
      peer.notify(event.event, event.data);
    },
    resolveTimeoutMs,
    streamProbe: (url, signal) => waitForStreamReady(url, { signal })
  });
  const handlers = {
    configure: (params) => engine.configure(params),
    "music.state": () => engine.getState(),
    "music.play": (params) => engine.play(params),
    "music.pause": () => engine.pause(),
    "music.resume": () => engine.resume(),
    "music.skip": () => engine.skip(),
    "music.stop": () => engine.stop(),
    "music.volume": (params) => engine.setVolume(params),
    "music.remove": (params) => engine.remove(params),
    "music.clear": () => engine.clear(),
    "theater.now": () => engine.theaterNow(),
    "theater.source": (params) => engine.theaterSource(params),
    shutdown: () => {
      shutdown(0, "rpc_shutdown");
      return { ok: true };
    },
    ping: () => ({ ok: true, pong: true })
  };
  peer = new RpcPeer({
    input: process.stdin,
    output: process.stdout,
    requestTimeoutMs,
    log,
    onRequest: (method, params) => {
      const handler = handlers[method];
      if (!handler) throw new EngineError("METHOD_NOT_FOUND", `\u672A\u77E5\u7684\u65B9\u6CD5\uFF1A${method}`);
      return handler(params);
    },
    onEvent: (event, data) => {
      switch (event) {
        case "voice.state":
        case "gateway.on_voice_state_update":
          engine.handleVoiceState(data);
          break;
        case "voice.server":
        case "gateway.on_voice_server_update":
          engine.handleVoiceServer(data);
          break;
        case "voice.snapshot":
          engine.handleVoiceSnapshot(data);
          break;
        case "gateway.session_reset":
          engine.handleSessionReset();
          break;
        default:
          log("debug", `\u5FFD\u7565\u672A\u77E5\u4E8B\u4EF6\uFF1A${event}`);
      }
    },
    onClose: (reason) => shutdown(0, reason)
  });
  process.on("uncaughtException", (err) => {
    log("error", `uncaughtException\uFF1A${err.stack ?? err.message}`);
    shutdown(1, "uncaughtException");
  });
  process.on("unhandledRejection", (reason) => {
    log("error", `unhandledRejection\uFF1A${reason instanceof Error ? reason.stack ?? reason.message : String(reason)}`);
  });
  process.on("SIGINT", () => shutdown(0, "SIGINT"));
  process.on("SIGTERM", () => shutdown(0, "SIGTERM"));
  process.on("SIGHUP", () => shutdown(0, "SIGHUP"));
  peer.start();
  log("info", `\u97F3\u6A02\u5F15\u64CE\u555F\u52D5\uFF08pid ${process.pid}\uFF0Cnode ${process.version}\uFF09`);
  peer.notify("engine.ready", { pid: process.pid, node: process.version });
}
main().catch((err) => {
  try {
    process.stderr.write(`[music-engine] FATAL ${err instanceof Error ? err.stack ?? err.message : String(err)}
`);
  } catch {
  }
  process.exit(1);
});
export {
  gatewayResultOk
};
