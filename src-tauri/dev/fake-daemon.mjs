#!/usr/bin/env node
/**
 * MuseCord — 測試用假 Daemon（符合 docs/CONTRACT.md v2，含 §8 人設／中繼與 §9 Access 模式）
 * 僅供 Tauri 開發期透過 MUSECORD_DAEMON_CMD 整合驗證使用：
 *   set MUSECORD_DAEMON_CMD=node src-tauri\dev\fake-daemon.mjs
 *
 * 注意：stdout 專屬 NDJSON IPC，絕不寫入任何非 JSON 除錯訊息或機密。
 */

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

function parseArgs(argv) {
  let dataDir = path.join(process.env.LOCALAPPDATA || process.cwd(), "com.musecord.app");
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--data-dir" && argv[i + 1]) {
      dataDir = argv[i + 1];
      i++;
    }
  }
  return { dataDir };
}

const { dataDir } = parseArgs(process.argv);
fs.mkdirSync(path.join(dataDir, "logs"), { recursive: true });

const configPath = path.join(dataDir, "config.json");

const BUILTIN_PERSONAS = [
  {
    id: "ai-girl",
    name: "AI 娘",
    emoji: "🌸",
    summary: "活潑親切的 AI 夥伴（內建・非官方同人角色），語氣輕快自然。",
    prompt: "你是一位活潑親切的 AI 娘夥伴，用繁體中文自然互動，簡潔回應問題並保持友善態度。",
    builtin: true,
  },
];

const DEFAULT_CONFIG = {
  version: 1,
  allowed_guild_id: null,
  trusted_sender_ids: [],
  autostart_bot: true,
  api: { port: 0 },
  muse: {
    kind: "mock",
    endpoint: null,
    model: null,
    request_format: "openai_chat",
    auth_scheme: "bearer",
    auth_header_name: "Authorization",
    timeout_ms: 30000,
    max_retries: 2,
  },
  personas: structuredClone(BUILTIN_PERSONAS),
  active_persona_id: null,
  announce_on_switch: true,
  relay: {
    url: null,
    poll_interval_ms: 3000,
    fallback: { enabled: false, friend_name: "朋友", allow_dm: false, collab_guests: false, wait_seconds: 180, daily_limit: 20 },
    files: { enabled: false, allow_guests: false, guest_approval: true, guest_daily_limit: 3, receive: false, storage: false, guest_storage: false },
  },
  access: {
    friends: { enabled: false, user_ids: [] },
    public_channels: { enabled: false, channel_ids: [] },
    user_cooldown_seconds: 30,
    channel_cooldown_seconds: 5,
    daily_limit_per_user: 50,
  },
};

function loadConfig() {
  try {
    const raw = fs.readFileSync(configPath, "utf8");
    const parsed = JSON.parse(raw);
    return {
      ...DEFAULT_CONFIG,
      ...parsed,
      api: { ...DEFAULT_CONFIG.api, ...(parsed.api || {}) },
      muse: { ...DEFAULT_CONFIG.muse, ...(parsed.muse || {}) },
      relay: {
        ...DEFAULT_CONFIG.relay,
        ...(parsed.relay || {}),
        files: { ...DEFAULT_CONFIG.relay.files, ...(parsed.relay?.files || {}) },
      },
      access: {
        ...DEFAULT_CONFIG.access,
        ...(parsed.access || {}),
        friends: {
          ...DEFAULT_CONFIG.access.friends,
          ...(parsed.access?.friends || {}),
        },
        public_channels: {
          ...DEFAULT_CONFIG.access.public_channels,
          ...(parsed.access?.public_channels || {}),
        },
      },
      personas: Array.isArray(parsed.personas)
        ? parsed.personas
        : structuredClone(BUILTIN_PERSONAS),
    };
  } catch {
    return structuredClone(DEFAULT_CONFIG);
  }
}

function saveConfig(cfg) {
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2), "utf8");
}

let config = loadConfig();
let bootstrapped = false;
let secrets = {
  discord_bot_token: null,
  local_api_token: "",
  muse_api_key: null,
  relay_daemon_token: null,
};

let botState = "stopped";
let fatalInfo = null;
let apiPort = null;
let museHealth = { ok: null, detail: null };
let relayHealth = { ok: null, detail: null, last_poll_at: null, pending_inbox: 0 };
let latencyMs = null;

// Seed realistic sample audit records for UI testing
const nowIso = new Date().toISOString();
const auditRecords = [
  {
    source_message_id: "1320000000000000001",
    chunk_index: 0,
    channel_id: "1310000000000000010",
    status: "sent",
    reply_message_id: "1320000000000000002",
    http_status: 200,
    error_code: null,
    created_at: nowIso,
    updated_at: nowIso,
    duration_ms: 312,
  },
  {
    source_message_id: "1320000000000000020",
    chunk_index: 0,
    channel_id: "1310000000000000010",
    status: "unknown",
    reply_message_id: null,
    http_status: null,
    error_code: "timeout",
    created_at: nowIso,
    updated_at: nowIso,
    duration_ms: 15020,
  },
  {
    source_message_id: "1320000000000000020",
    chunk_index: 1,
    channel_id: "1310000000000000010",
    status: "queued",
    reply_message_id: null,
    http_status: null,
    error_code: null,
    created_at: nowIso,
    updated_at: nowIso,
    duration_ms: null,
  },
];

const fileDeliveries = [
  ["sent", 2, 3_460_300, null],
  ["queued", 1, 48_200, null],
  ["sending", 1, 20_971_520, null],
  ["unknown", 1, 512_000, "timeout"],
  ["declined", 1, 120_000, null],
  ["failed", 1, 240_000, "dm_closed"],
  ["failed", 3, 1_048_576, "file_missing"],
  ["failed", 1, 73_000, "file_mismatch"],
  ["failed", 5, 20_000_000, "invalid_files"],
  ["failed", 1, 64_000, "expired"],
  ["awaiting_approval", 1, 310_000, null, true],
  ["approved", 2, 820_000, null, true],
  ["sent", 1, 95_000, null, true],
  ["declined", 1, 95_000, "owner_declined", true],
  ["declined", 1, 95_000, "approval_expired", true],
  ["declined", 1, 95_000, "owner_dm_closed", true],
  ["failed", 1, 95_000, "dm_closed", true],
  ...["pii_secret", "pii_card", "pii_tw_id", "custom_keyword", "gps", "other_person_file"].map((c) => ["blocked", 1, 12_000, c, true]),
  ["sent", 0, 0, null, false, "text"],
  ["sent", 0, 0, null, true, "text"],
  ["blocked", 0, 0, "custom_keyword", true, "text"],
  ["failed", 0, 0, "invalid_text", true, "text"],
].map(([status, file_count, total_bytes, error_code, guest = false, kind = "files"], i) => ({
  source_message_id: String(1320000000000000100n + BigInt(i)),
  guest,
  kind,
  status,
  file_count,
  total_bytes,
  error_code,
  created_at: nowIso,
  updated_at: nowIso,
}));

let fingerprintCount = 12;

function sendFrame(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function getActivePersonaSummary() {
  if (!config.active_persona_id) return null;
  const p = config.personas.find((x) => x.id === config.active_persona_id);
  if (!p) return null;
  return { id: p.id, name: p.name, emoji: p.emoji };
}

function getStatusSnapshot() {
  const unknownPending = auditRecords.filter((r) => r.status === "unknown").length;
  const failedCount = auditRecords.filter((r) => r.status === "failed").length;
  const sentCount = auditRecords.filter((r) => r.status === "sent").length;
  return {
    daemon_version: "0.2.0-fake",
    bot: botState,
    fatal: fatalInfo,
    latency_ms: botState === "ready" ? latencyMs : null,
    guild_count: botState === "ready" && config.allowed_guild_id ? 1 : 0,
    target_guild_ready: botState === "ready" && Boolean(config.allowed_guild_id),
    bot_user: botState === "ready" ? { id: "1300000000000000000", username: "MuseCord-Dev" } : null,
    configured: {
      has_token: Boolean(secrets.discord_bot_token),
      has_guild: Boolean(config.allowed_guild_id),
      has_trusted_sender:
        Array.isArray(config.trusted_sender_ids) && config.trusted_sender_ids.length > 0,
    },
    muse: {
      kind: config.muse.kind,
      ok: museHealth.ok,
      detail: museHealth.detail,
    },
    api: { port: apiPort },
    counters: {
      accepted: 3,
      dropped: 5,
      replies_sent: sentCount,
      unknown_pending: unknownPending,
      failed: failedCount,
      rate_limited: 1,
      accepted_by_scope: { owner: 2, friend: 1, public: 0 },
    },
    music_status: "disabled",
    busy: false,
    persona: getActivePersonaSummary(),
    relay: {
      configured: Boolean(config.relay.url && secrets.relay_daemon_token),
      ok: relayHealth.ok,
      detail: relayHealth.detail,
      last_poll_at: relayHealth.last_poll_at,
      pending_inbox: relayHealth.pending_inbox,
      friend: { supported: true, collab: true, token_set: true, last_seen_at: null },
      files: { supported: true, guests: true, receive: true, storage: true, collab: true },
    },
  };
}

function emitStatus() {
  sendFrame({ event: "status", data: getStatusSnapshot() });
}

function isConfigured() {
  return (
    Boolean(secrets.discord_bot_token) &&
    Boolean(config.allowed_guild_id) &&
    Array.isArray(config.trusted_sender_ids) &&
    config.trusted_sender_ids.length > 0
  );
}

function missingConfigMessage() {
  const missing = [];
  if (!secrets.discord_bot_token) missing.push("Discord Bot Token");
  if (!config.allowed_guild_id) missing.push("允許的伺服器 ID");
  if (!config.trusted_sender_ids.length) missing.push("受信任傳送者 ID");
  return `設定尚未完成，缺少：${missing.join("、")}`;
}

function startBot() {
  if (!isConfigured()) {
    return { error: { code: "not_configured", message: missingConfigMessage() } };
  }
  fatalInfo = null;
  botState = "connecting";
  emitStatus();
  setTimeout(() => {
    if (botState !== "connecting") return;
    botState = "ready";
    latencyMs = 42;
    emitStatus();
  }, 450);
  return { result: { ok: true } };
}

function stopBot() {
  botState = "stopped";
  latencyMs = null;
  emitStatus();
  return { result: { ok: true } };
}

const SNOWFLAKE_RE = /^\d{17,20}$/;
const PERSONA_ID_RE = /^[a-z0-9-]{1,32}$/;

function validateAndMergeConfig(patch) {
  if (!patch || typeof patch !== "object") {
    return { error: { code: "invalid_params", message: "config 參數格式無效。" } };
  }
  const next = structuredClone(config);

  if ("allowed_guild_id" in patch) {
    if (patch.allowed_guild_id === null || patch.allowed_guild_id === "") {
      next.allowed_guild_id = null;
    } else if (
      typeof patch.allowed_guild_id === "string" &&
      SNOWFLAKE_RE.test(patch.allowed_guild_id)
    ) {
      next.allowed_guild_id = patch.allowed_guild_id;
    } else {
      return {
        error: {
          code: "invalid_params",
          message: "allowed_guild_id 必須為 17–20 位數字的 Discord Snowflake。",
        },
      };
    }
  }

  if ("trusted_sender_ids" in patch) {
    if (!Array.isArray(patch.trusted_sender_ids)) {
      return { error: { code: "invalid_params", message: "trusted_sender_ids 必須為陣列。" } };
    }
    for (const id of patch.trusted_sender_ids) {
      if (typeof id !== "string" || !SNOWFLAKE_RE.test(id)) {
        return { error: { code: "invalid_params", message: `無效的使用者 ID：${id}` } };
      }
    }
    next.trusted_sender_ids = [...new Set(patch.trusted_sender_ids)];
  }

  if ("autostart_bot" in patch) {
    next.autostart_bot = Boolean(patch.autostart_bot);
  }

  if ("announce_on_switch" in patch) {
    next.announce_on_switch = Boolean(patch.announce_on_switch);
  }

  if (patch.api && typeof patch.api === "object" && "port" in patch.api) {
    const port = Number(patch.api.port);
    if (!Number.isInteger(port) || (port !== 0 && (port < 1024 || port > 65535))) {
      return {
        error: {
          code: "invalid_params",
          message: "本機 API 埠號須為 0（隨機）或 1024–65535。",
        },
      };
    }
    next.api.port = port;
  }

  if (patch.muse && typeof patch.muse === "object") {
    const m = { ...next.muse, ...patch.muse };
    if (!["mock", "http_api", "http_web", "relay"].includes(m.kind)) {
      return { error: { code: "invalid_params", message: "不支援的 Muse Adapter 類型。" } };
    }
    if (m.endpoint !== null && m.endpoint !== "") {
      const okUrl =
        /^https:\/\//i.test(m.endpoint) ||
        /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(m.endpoint);
      if (!okUrl) {
        return {
          error: {
            code: "invalid_params",
            message: "Muse Endpoint 僅允許 https:// 或 http://127.0.0.1 / http://localhost。",
          },
        };
      }
    } else {
      m.endpoint = null;
    }
    if (!["openai_chat", "simple"].includes(m.request_format)) {
      return { error: { code: "invalid_params", message: "request_format 無效。" } };
    }
    if (!["bearer", "header", "none"].includes(m.auth_scheme)) {
      return { error: { code: "invalid_params", message: "auth_scheme 無效。" } };
    }
    const timeoutMs = Number(m.timeout_ms);
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 300000) {
      return {
        error: { code: "invalid_params", message: "timeout_ms 須介於 1000 與 300000 之間。" },
      };
    }
    const maxRetries = Number(m.max_retries);
    if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 5) {
      return { error: { code: "invalid_params", message: "max_retries 須介於 0 與 5 之間。" } };
    }
    m.timeout_ms = timeoutMs;
    m.max_retries = maxRetries;
    next.muse = m;
  }

  if ("personas" in patch) {
    if (!Array.isArray(patch.personas)) {
      return { error: { code: "invalid_params", message: "personas 必須為陣列。" } };
    }
    const seen = new Set();
    for (const p of patch.personas) {
      if (!p || typeof p !== "object") {
        return { error: { code: "invalid_params", message: "人設項目格式無效。" } };
      }
      if (typeof p.id !== "string" || !PERSONA_ID_RE.test(p.id) || seen.has(p.id)) {
        return { error: { code: "invalid_params", message: `人設 ID 無效或重複：${p.id}` } };
      }
      seen.add(p.id);
      if (typeof p.name !== "string" || !p.name.trim() || p.name.length > 32) {
        return { error: { code: "invalid_params", message: "人設名稱無效（1–32 字）。" } };
      }
      if (typeof p.emoji !== "string" || p.emoji.length > 8) {
        return { error: { code: "invalid_params", message: "Emoji 不可超過 8 字元。" } };
      }
      if (typeof p.summary !== "string" || p.summary.length > 300) {
        return { error: { code: "invalid_params", message: "簡介不可超過 300 字。" } };
      }
      if (typeof p.prompt !== "string" || !p.prompt.trim() || p.prompt.length > 4000) {
        return { error: { code: "invalid_params", message: "角色指示無效（1–4000 字）。" } };
      }
    }
    for (const b of BUILTIN_PERSONAS) {
      if (!seen.has(b.id)) {
        return { error: { code: "invalid_params", message: `內建人設「${b.id}」不可刪除。` } };
      }
    }
    next.personas = patch.personas.map((p) => ({
      id: p.id,
      name: p.name.trim(),
      emoji: p.emoji,
      summary: p.summary,
      prompt: p.prompt,
      builtin: BUILTIN_PERSONAS.some((b) => b.id === p.id),
    }));
    if (next.active_persona_id && !seen.has(next.active_persona_id)) {
      next.active_persona_id = null;
    }
  }

  if ("active_persona_id" in patch) {
    if (patch.active_persona_id === null) {
      next.active_persona_id = null;
    } else if (
      typeof patch.active_persona_id === "string" &&
      next.personas.some((p) => p.id === patch.active_persona_id)
    ) {
      next.active_persona_id = patch.active_persona_id;
    } else {
      return { error: { code: "invalid_params", message: "找不到指定的 active_persona_id。" } };
    }
  }

  if (patch.relay && typeof patch.relay === "object") {
    const r = {
      ...next.relay,
      ...patch.relay,
      fallback: { ...next.relay.fallback, ...patch.relay.fallback },
      files: { ...next.relay.files, ...patch.relay.files },
    };
    for (const key of ["enabled", "allow_guests", "guest_approval", "receive", "storage", "guest_storage"]) {
      if (typeof r.files[key] !== "boolean") {
        return { error: { code: "invalid_params", message: `relay.files.${key} 必須為布林值。` } };
      }
    }
    const guestLimit = r.files.guest_daily_limit;
    if (!Number.isInteger(guestLimit) || guestLimit < 1 || guestLimit > 20) {
      return { error: { code: "invalid_params", message: "guest_daily_limit 須為 1–20。" } };
    }
    if (r.url !== null && r.url !== "") {
      if (typeof r.url !== "string" || !/^https:\/\/.+/i.test(r.url)) {
        return {
          error: { code: "invalid_params", message: "Relay Worker URL 必須為 https:// 網址。" },
        };
      }
    } else {
      r.url = null;
    }
    const poll = Number(r.poll_interval_ms);
    if (!Number.isInteger(poll) || poll < 1000 || poll > 60000) {
      return {
        error: {
          code: "invalid_params",
          message: "poll_interval_ms 須介於 1000 與 60000 之間。",
        },
      };
    }
    r.poll_interval_ms = poll;
    next.relay = r;
  }

  if (patch.access && typeof patch.access === "object") {
    const a = {
      ...next.access,
      ...patch.access,
      friends: { ...next.access.friends, ...(patch.access.friends || {}) },
      public_channels: {
        ...next.access.public_channels,
        ...(patch.access.public_channels || {}),
      },
    };
    if (!Array.isArray(a.friends.user_ids) || a.friends.user_ids.length > 100) {
      return { error: { code: "invalid_params", message: "朋友白名單最多 100 個使用者 ID。" } };
    }
    for (const id of a.friends.user_ids) {
      if (typeof id !== "string" || !SNOWFLAKE_RE.test(id)) {
        return { error: { code: "invalid_params", message: `無效的朋友 ID：${id}` } };
      }
    }
    if (!Array.isArray(a.public_channels.channel_ids) || a.public_channels.channel_ids.length > 20) {
      return { error: { code: "invalid_params", message: "公開頻道最多 20 個頻道 ID。" } };
    }
    for (const id of a.public_channels.channel_ids) {
      if (typeof id !== "string" || !SNOWFLAKE_RE.test(id)) {
        return { error: { code: "invalid_params", message: `無效的頻道 ID：${id}` } };
      }
    }
    const uCd = Number(a.user_cooldown_seconds);
    const cCd = Number(a.channel_cooldown_seconds);
    const dLim = Number(a.daily_limit_per_user);
    if (!Number.isInteger(uCd) || uCd < 0 || uCd > 3600) {
      return { error: { code: "invalid_params", message: "user_cooldown_seconds 須為 0–3600。" } };
    }
    if (!Number.isInteger(cCd) || cCd < 0 || cCd > 600) {
      return { error: { code: "invalid_params", message: "channel_cooldown_seconds 須為 0–600。" } };
    }
    if (!Number.isInteger(dLim) || dLim < 0 || dLim > 1000) {
      return { error: { code: "invalid_params", message: "daily_limit_per_user 須為 0–1000。" } };
    }
    a.friends.enabled = Boolean(a.friends.enabled);
    a.friends.user_ids = [...new Set(a.friends.user_ids)];
    a.public_channels.enabled = Boolean(a.public_channels.enabled);
    a.public_channels.channel_ids = [...new Set(a.public_channels.channel_ids)];
    a.user_cooldown_seconds = uCd;
    a.channel_cooldown_seconds = cCd;
    a.daily_limit_per_user = dLim;
    next.access = a;
  }

  config = next;
  saveConfig(config);
  emitStatus();
  return { result: config };
}

const PRE_BOOTSTRAP_ALLOWED = new Set(["bootstrap", "config.get", "config.set", "status.get", "audit.list"]);

function handleRequest(req) {
  const { id, method, params = {} } = req;

  if (!bootstrapped && !PRE_BOOTSTRAP_ALLOWED.has(method)) {
    return sendFrame({
      id,
      error: { code: "not_bootstrapped", message: "背景服務尚未完成 bootstrap 初始化。" },
    });
  }

  switch (method) {
    case "bootstrap": {
      if (!params.secrets || !params.secrets.local_api_token) {
        return sendFrame({
          id,
          error: { code: "invalid_params", message: "bootstrap 缺少 local_api_token。" },
        });
      }
      secrets = {
        discord_bot_token: params.secrets.discord_bot_token ?? null,
        local_api_token: params.secrets.local_api_token,
        muse_api_key: params.secrets.muse_api_key ?? null,
        relay_daemon_token: params.secrets.relay_daemon_token ?? null,
      };
      bootstrapped = true;
      apiPort = config.api.port || 48721;
      sendFrame({ id, result: { ok: true, version: "0.2.0-fake" } });
      if (config.autostart_bot && isConfigured()) {
        startBot();
      } else {
        emitStatus();
      }
      return;
    }

    case "secrets.update": {
      const patch = params.secrets || {};
      const tokenChanged =
        "discord_bot_token" in patch && patch.discord_bot_token !== secrets.discord_bot_token;
      if ("discord_bot_token" in patch) secrets.discord_bot_token = patch.discord_bot_token ?? null;
      if ("muse_api_key" in patch) secrets.muse_api_key = patch.muse_api_key ?? null;
      if ("relay_daemon_token" in patch) {
        secrets.relay_daemon_token = patch.relay_daemon_token ?? null;
      }
      if ("local_api_token" in patch && patch.local_api_token) {
        secrets.local_api_token = patch.local_api_token;
      }
      sendFrame({ id, result: { ok: true } });
      if (tokenChanged && (botState === "ready" || botState === "connecting")) {
        stopBot();
        if (isConfigured()) startBot();
      } else {
        emitStatus();
      }
      return;
    }

    case "config.get":
      return sendFrame({ id, result: config });

    case "config.set": {
      const res = validateAndMergeConfig(params.config);
      if (res.error) return sendFrame({ id, error: res.error });
      return sendFrame({ id, result: res.result });
    }

    case "persona.activate": {
      const targetId = params.id ?? null;
      let persona = null;
      if (targetId !== null) {
        persona = config.personas.find((p) => p.id === targetId) ?? null;
        if (!persona) {
          return sendFrame({
            id,
            error: { code: "invalid_params", message: `找不到人設：${targetId}` },
          });
        }
      }
      config.active_persona_id = targetId;
      saveConfig(config);
      const announce =
        typeof params.announce === "boolean" ? params.announce : config.announce_on_switch;
      emitStatus();
      return sendFrame({
        id,
        result: { ok: true, persona, announced: Boolean(announce && botState === "ready") },
      });
    }

    case "persona.reset": {
      const builtin = BUILTIN_PERSONAS.find((b) => b.id === params.id);
      if (!builtin) {
        return sendFrame({
          id,
          error: { code: "invalid_params", message: `找不到內建人設：${params.id}` },
        });
      }
      config.personas = config.personas.map((p) =>
        p.id === builtin.id ? structuredClone(builtin) : p
      );
      saveConfig(config);
      emitStatus();
      return sendFrame({ id, result: config });
    }

    case "relay.test": {
      const start = Date.now();
      if (!config.relay.url) {
        relayHealth = {
          ok: false,
          detail: "尚未設定 Relay Worker 網址",
          last_poll_at: new Date().toISOString(),
          pending_inbox: 0,
        };
      } else if (!secrets.relay_daemon_token) {
        relayHealth = {
          ok: false,
          detail: "尚未產生中繼金鑰（DAEMON_TOKEN）",
          last_poll_at: new Date().toISOString(),
          pending_inbox: 0,
        };
      } else {
        relayHealth = {
          ok: true,
          detail: `模擬中繼連線正常（${config.relay.url}）`,
          last_poll_at: new Date().toISOString(),
          pending_inbox: 0,
        };
      }
      const latency = Math.max(15, Date.now() - start + 22);
      emitStatus();
      return sendFrame({
        id,
        result: { ok: Boolean(relayHealth.ok), detail: relayHealth.detail, latency_ms: latency },
      });
    }

    case "bot.start": {
      const res = startBot();
      if (res.error) return sendFrame({ id, error: res.error });
      return sendFrame({ id, result: res.result });
    }

    case "bot.stop": {
      const res = stopBot();
      return sendFrame({ id, result: res.result });
    }

    case "bot.restart": {
      stopBot();
      const res = startBot();
      if (res.error) return sendFrame({ id, error: res.error });
      return sendFrame({ id, result: res.result });
    }

    case "status.get":
      return sendFrame({ id, result: getStatusSnapshot() });

    case "muse.test": {
      const start = Date.now();
      if (config.muse.kind === "mock") {
        museHealth = { ok: true, detail: "Mock Adapter 回應正常（開發測試模式）" };
      } else if (config.muse.kind === "relay") {
        museHealth =
          config.relay.url && secrets.relay_daemon_token
            ? { ok: true, detail: `Relay Adapter 就緒（${config.relay.url}）` }
            : { ok: false, detail: "請先設定 Relay Worker 網址並產生中繼金鑰" };
      } else if (!config.muse.endpoint) {
        museHealth = { ok: false, detail: "尚未填寫 Muse Endpoint URL" };
      } else {
        museHealth = { ok: true, detail: `已模擬連線至 ${config.muse.endpoint}` };
      }
      const latency = Math.max(12, Date.now() - start + 18);
      emitStatus();
      return sendFrame({
        id,
        result: { ok: Boolean(museHealth.ok), detail: museHealth.detail, latency_ms: latency },
      });
    }

    case "files.clear_fingerprints": {
      const deleted = fingerprintCount;
      fingerprintCount = 0;
      return sendFrame({ id, result: { ok: true, deleted } });
    }

    case "audit.list": {
      const limit = Math.min(500, Math.max(1, Number(params.limit) || 100));
      let list = auditRecords;
      if (params.status) {
        list = list.filter((r) => r.status === params.status);
      }
      return sendFrame({ id, result: { records: list.slice(0, limit), file_deliveries: fileDeliveries.slice(0, limit) } });
    }

    case "audit.resolve": {
      const { source_message_id, chunk_index, action } = params;
      const rec = auditRecords.find(
        (r) => r.source_message_id === source_message_id && r.chunk_index === chunk_index
      );
      if (!rec) {
        return sendFrame({ id, error: { code: "invalid_params", message: "找不到對應的紀錄。" } });
      }
      if (rec.status !== "unknown" && rec.status !== "failed") {
        return sendFrame({
          id,
          error: { code: "invalid_params", message: "僅允許操作狀態為 unknown 或 failed 的紀錄。" },
        });
      }
      const ts = new Date().toISOString();
      if (action === "mark_handled") {
        rec.status = "failed";
        rec.error_code = "manually_resolved";
        rec.updated_at = ts;
        for (const other of auditRecords) {
          if (
            other.source_message_id === source_message_id &&
            other.chunk_index > chunk_index &&
            other.status === "queued"
          ) {
            other.status = "failed";
            other.error_code = "cancelled";
            other.updated_at = ts;
          }
        }
      } else if (action === "retry") {
        rec.status = "sent";
        rec.http_status = 200;
        rec.error_code = null;
        rec.reply_message_id = String(Date.now());
        rec.duration_ms = 215;
        rec.updated_at = ts;
        for (const other of auditRecords) {
          if (
            other.source_message_id === source_message_id &&
            other.chunk_index > chunk_index &&
            other.status === "queued"
          ) {
            other.status = "sent";
            other.http_status = 200;
            other.reply_message_id = String(Date.now() + other.chunk_index);
            other.duration_ms = 180;
            other.updated_at = ts;
          }
        }
      } else {
        return sendFrame({ id, error: { code: "invalid_params", message: "不支援的操作類型。" } });
      }
      emitStatus();
      return sendFrame({ id, result: { ok: true, record: rec } });
    }

    case "shutdown": {
      sendFrame({ id, result: { ok: true } });
      setTimeout(() => process.exit(0), 50);
      return;
    }

    default:
      return sendFrame({
        id,
        error: { code: "unknown_method", message: `未知的方法：${method}` },
      });
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const req = JSON.parse(trimmed);
    handleRequest(req);
  } catch {
    // Ignore malformed lines
  }
});

rl.on("close", () => {
  process.exit(0);
});
