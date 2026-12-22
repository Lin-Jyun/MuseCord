import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Copy,
  Download,
  ExternalLink,
  Info,
  Link2,
  ListMusic,
  Music,
  Pause,
  Play,
  RefreshCw,
  Server,
  SkipForward,
  Square,
  Trash2,
  Volume2,
  X,
} from "lucide-react";
import { api, isTauriRuntime } from "../api";
import { copyTextToClipboard } from "../clipboard";
import { TheaterCard } from "./TheaterCard";
import { errorText, resolveMusicConfig } from "../defaults";
import { buildInviteUrl, INVITE_PERMISSIONS_TEXT_VOICE } from "../invite";
import type {
  Config,
  MusicActionResponse,
  MusicDepsProgress,
  MusicDepsStatus,
  MusicState,
  NavTab,
  StatusSnapshot,
} from "../types";

interface MusicPageProps {
  config: Config | null;
  status: StatusSnapshot | null;
  onNavigate: (tab: NavTab) => void;
  onRefresh: () => Promise<void>;
  onToast: (level: "info" | "warn" | "error" | "ok", title: string, body: string) => void;
}

const DEPS_PHASE_LABEL: Record<MusicDepsProgress["phase"], string> = {
  downloading: "下載中",
  verifying: "驗證 SHA-256 中",
  extracting: "解壓縮中",
  done: "完成",
  error: "發生錯誤",
};

const DEPS_ITEM_LABEL: Record<MusicDepsProgress["item"], string> = {
  "yt-dlp": "yt-dlp",
  ffmpeg: "ffmpeg",
  deno: "deno",
  all: "全部元件",
};

function musicStatusMeta(status: string | undefined): { label: string; className: string } {
  switch (status) {
    case "playing":
      return { label: "播放中", className: "badge-ok" };
    case "paused":
      return { label: "已暫停", className: "badge-warn" };
    case "buffering":
      return { label: "緩衝中", className: "badge-info" };
    case "resolving":
      return { label: "解析曲目中", className: "badge-info" };
    case "connecting_voice":
      return { label: "連線語音頻道中", className: "badge-info" };
    case "idle":
      return { label: "待命中", className: "badge-neutral" };
    case "ended":
      return { label: "已播放完畢", className: "badge-neutral" };
    case "deps_missing":
      return { label: "尚未下載音樂元件", className: "badge-warn" };
    case "disabled":
      return { label: "已停用", className: "badge-neutral" };
    case "error":
      return { label: "發生錯誤", className: "badge-err" };
    default:
      return { label: status || "未知", className: "badge-neutral" };
  }
}

function formatClock(totalSeconds: number): string {
  const safe =
    Number.isFinite(totalSeconds) && totalSeconds > 0 ? Math.floor(totalSeconds) : 0;
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${minutes}:${ss}`;
}

function progressPercent(progress: number | undefined): number | null {
  if (typeof progress !== "number" || !Number.isFinite(progress)) return null;
  const pct = progress <= 1 ? progress * 100 : progress;
  return Math.max(0, Math.min(100, Math.round(pct)));
}

function clampVolume(value: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function requesterLabel(req: { requester_name?: string | null; requested_by: string }): string {
  const name = req.requester_name?.trim();
  if (name) return name;
  return req.requested_by || "未知";
}

export function MusicPage({
  config,
  status,
  onNavigate,
  onRefresh,
  onToast,
}: MusicPageProps) {
  const tauri = isTauriRuntime();
  const musicConfig = resolveMusicConfig(config?.music);
  const musicEnabled = musicConfig.enabled;

  const [musicState, setMusicState] = useState<MusicState | null>(null);
  const [stateAt, setStateAt] = useState<number>(() => Date.now());
  const [nowTick, setNowTick] = useState<number>(() => Date.now());
  const [stateLoading, setStateLoading] = useState(false);
  const [stateError, setStateError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [volume, setVolume] = useState<number>(() =>
    clampVolume(musicConfig.default_volume, 50)
  );
  const [brokenThumb, setBrokenThumb] = useState<string | null>(null);

  const [deps, setDeps] = useState<MusicDepsStatus | null>(null);
  const [depsChecking, setDepsChecking] = useState(false);
  const [depsError, setDepsError] = useState<string | null>(null);
  const [installing, setInstalling] = useState(false);
  const [depsProgress, setDepsProgress] = useState<MusicDepsProgress | null>(null);

  const volumeTimerRef = useRef<number | null>(null);
  const autoInstallRef = useRef(false);

  const applyMusicState = useCallback((next: MusicState) => {
    setMusicState(next);
    setStateAt(Date.now());
    setNowTick(Date.now());
    setStateError(null);
    if (volumeTimerRef.current === null) {
      setVolume(clampVolume(next.volume, 50));
    }
  }, []);

  const loadMusicState = useCallback(async () => {
    if (!isTauriRuntime()) return;
    setStateLoading(true);
    try {
      const st = await api.getMusicState();
      applyMusicState(st);
    } catch (err) {
      setStateError(errorText(err));
    } finally {
      setStateLoading(false);
    }
  }, [applyMusicState]);

  const installDeps = useCallback(async () => {
    if (!isTauriRuntime()) return;
    setInstalling(true);
    setDepsError(null);
    setDepsProgress(null);
    try {
      const st = await api.installMusicDeps();
      setDeps(st);
      if (st.ready) {
        onToast("ok", "音樂元件已就緒", "yt-dlp、ffmpeg 與 deno 已安裝並通過校驗，現在可以點歌了。");
        void loadMusicState();
      } else {
        onToast(
          "warn",
          "音樂元件尚未完整",
          "安裝流程已結束，但仍有缺少的元件；請查看進度訊息或再試一次。"
        );
      }
      await onRefresh();
    } catch (err) {
      const msg = errorText(err);
      setDepsError(msg);
      onToast("error", "安裝音樂元件失敗", msg);
    } finally {
      setInstalling(false);
    }
  }, [loadMusicState, onRefresh, onToast]);

  // 初始音樂狀態與即時事件
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let cancelled = false;
    let unlistenState: (() => void) | undefined;
    let unlistenDeps: (() => void) | undefined;

    void loadMusicState();

    void api
      .onMusicState((next) => {
        if (cancelled) return;
        applyMusicState(next);
      })
      .then((fn) => {
        if (cancelled) fn();
        else unlistenState = fn;
      });

    void api
      .onMusicDepsProgress((evt) => {
        if (cancelled) return;
        setDepsProgress(evt);
        if (evt.phase === "done") {
          void api
            .getMusicDepsStatus()
            .then((st) => {
              if (cancelled) return;
              setDeps(st);
              setDepsError(null);
            })
            .catch(() => undefined);
        }
      })
      .then((fn) => {
        if (cancelled) fn();
        else unlistenDeps = fn;
      });

    return () => {
      cancelled = true;
      unlistenState?.();
      unlistenDeps?.();
    };
  }, [applyMusicState, loadMusicState]);

  // 首次進入本頁：檢查元件，缺少時自動安裝一次（每次掛載最多一次）
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let cancelled = false;
    async function checkAndMaybeInstall() {
      setDepsChecking(true);
      try {
        const st = await api.getMusicDepsStatus();
        if (cancelled) return;
        setDeps(st);
        setDepsError(null);
        if (!st.ready && !autoInstallRef.current) {
          autoInstallRef.current = true;
          void installDeps();
        }
      } catch (err) {
        if (!cancelled) setDepsError(errorText(err));
      } finally {
        if (!cancelled) setDepsChecking(false);
      }
    }
    void checkAndMaybeInstall();
    return () => {
      cancelled = true;
    };
  }, [installDeps]);

  // 播放中每秒更新本機進度（不等待後端事件）
  useEffect(() => {
    if (musicState?.status !== "playing") return;
    const timer = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [musicState?.status]);

  useEffect(() => {
    return () => {
      if (volumeTimerRef.current !== null) {
        window.clearTimeout(volumeTimerRef.current);
        volumeTimerRef.current = null;
      }
    };
  }, []);

  const current = musicState?.current ?? null;
  const queue = Array.isArray(musicState?.queue) ? musicState.queue : [];
  const engineStatus = musicState?.status ?? status?.music_status ?? "idle";
  const statusMeta = musicStatusMeta(engineStatus);
  const stateUnavailable = stateError !== null && musicState === null;
  const depsBlocked = (deps !== null && !deps.ready) || engineStatus === "deps_missing";
  const controlsDisabled =
    !musicEnabled || installing || depsBlocked || stateUnavailable || musicState === null;
  const isPlaying = engineStatus === "playing";
  const isPaused = engineStatus === "paused";
  const canStop =
    engineStatus !== "idle" &&
    engineStatus !== "ended" &&
    engineStatus !== "deps_missing" &&
    engineStatus !== "disabled";
  const canSkip = Boolean(current) || queue.length > 0;
  const botClientId = status?.bot_user?.id ?? "";
  const voiceInviteUrl = botClientId
    ? buildInviteUrl(botClientId, INVITE_PERMISSIONS_TEXT_VOICE)
    : "";
  const looksLikeVoiceError =
    musicState?.status === "error" &&
    /語音|voice|connect|speak|權限|permission|頻道|channel|join/i.test(
      musicState.error ?? ""
    );

  const currentDuration = current?.duration_seconds ?? null;
  const rawPosition = current?.position_seconds ?? 0;
  const elapsedWhilePlaying =
    musicState?.status === "playing" ? Math.max(0, (nowTick - stateAt) / 1000) : 0;
  let livePosition = Math.max(0, rawPosition + elapsedWhilePlaying);
  if (currentDuration !== null && currentDuration > 0) {
    livePosition = Math.min(currentDuration, livePosition);
  }

  async function runMusicAction(
    key: string,
    actionLabel: string,
    successTitle: string,
    request: () => Promise<MusicActionResponse>
  ): Promise<boolean> {
    if (!isTauriRuntime()) {
      onToast("info", "僅限桌面應用程式", "音樂控制需要 MuseCord 桌面殼層與音樂引擎。");
      return false;
    }
    setActionBusy(key);
    try {
      const res = await request();
      if (res.state) {
        applyMusicState(res.state);
      } else {
        void loadMusicState();
      }
      if (res.ok) {
        onToast("ok", successTitle, res.detail || "背景音樂引擎已受理。");
        return true;
      }
      onToast("warn", `${actionLabel}未完成`, res.detail || "音樂引擎未回傳原因。");
      return false;
    } catch (err) {
      onToast("error", `${actionLabel}失敗`, errorText(err));
      return false;
    } finally {
      setActionBusy(null);
    }
  }

  async function handlePlay(e: React.FormEvent) {
    e.preventDefault();
    const q = query.trim();
    if (!q) {
      onToast("warn", "請先輸入歌名或網址", "可輸入關鍵字，或貼上 YouTube 影片連結。");
      return;
    }
    const ok = await runMusicAction("play", "點歌", "已送出點歌", () => api.playMusic(q));
    if (ok) setQuery("");
  }

  async function handleCopyVoiceInvite() {
    if (!voiceInviteUrl) {
      onToast(
        "warn",
        "尚未取得 Bot Application ID",
        "請先啟動 Bot 並完成連線，才能產生語音邀請連結。"
      );
      return;
    }
    const copied = await copyTextToClipboard(voiceInviteUrl);
    if (copied) {
      onToast(
        "ok",
        "已複製語音邀請連結",
        "已寫入系統剪貼簿，可貼到瀏覽器開啟邀請頁（文字＋語音音樂權限 3214336）。"
      );
    } else {
      onToast("warn", "無法自動複製", "請手動選取卡片中的邀請連結並複製。");
    }
  }

  async function handleOpenVoiceInvite() {
    if (!voiceInviteUrl) {
      onToast(
        "warn",
        "尚未取得 Bot Application ID",
        "請先啟動 Bot 並完成連線，才能產生語音邀請連結。"
      );
      return;
    }
    if (!isTauriRuntime()) {
      onToast(
        "info",
        "僅限桌面應用程式",
        "瀏覽器預覽模式無法直接開啟系統瀏覽器，請使用「複製語音邀請連結」。"
      );
      return;
    }
    try {
      await api.openInviteUrl(voiceInviteUrl);
    } catch (err) {
      onToast("error", "無法開啟語音邀請連結", errorText(err));
    }
  }

  async function handleRecheckDeps() {
    if (!isTauriRuntime()) return;
    setDepsChecking(true);
    setDepsError(null);
    try {
      const st = await api.getMusicDepsStatus();
      setDeps(st);
    } catch (err) {
      setDepsError(errorText(err));
    } finally {
      setDepsChecking(false);
    }
  }

  async function sendVolume(nextVolume: number) {
    if (!isTauriRuntime()) return;
    try {
      const res = await api.setMusicVolume(nextVolume);
      if (res.state) {
        applyMusicState(res.state);
      } else if (res.ok) {
        setMusicState((prev) => (prev ? { ...prev, volume: nextVolume } : prev));
      }
      if (!res.ok) {
        onToast("warn", "調整音量未完成", res.detail || "音樂引擎未回傳原因。");
      }
    } catch (err) {
      onToast("error", "調整音量失敗", errorText(err));
    }
  }

  function handleVolumeChange(nextValue: number) {
    const nextVolume = clampVolume(nextValue, volume);
    setVolume(nextVolume);
    if (volumeTimerRef.current !== null) {
      window.clearTimeout(volumeTimerRef.current);
    }
    volumeTimerRef.current = window.setTimeout(() => {
      volumeTimerRef.current = null;
      void sendVolume(nextVolume);
    }, 350);
  }

  const progressPct = depsProgress ? progressPercent(depsProgress.progress) : null;

  return (
    <section aria-labelledby="music-heading">
      <div className="page-header">
        <div>
          <h1 id="music-heading" className="page-title">
            音樂
          </h1>
          <p className="page-subtitle">
            控制 YouTube 音樂播放、點歌、佇列與音量；音樂引擎獨立於文字 Bot，不影響聊天服務
          </p>
        </div>

        <div className="btn-row">
          <span className={`badge ${statusMeta.className}`}>{statusMeta.label}</span>
          <button
            type="button"
            className="btn btn-sm"
            disabled={!tauri || stateLoading || installing}
            onClick={() => void loadMusicState()}
          >
            <RefreshCw size={14} aria-hidden="true" />
            {stateLoading ? "讀取中…" : "重新整理"}
          </button>
        </div>
      </div>

      {!tauri && (
        <div className="callout callout-warn" role="status">
          <Info size={18} aria-hidden="true" />
          <div className="callout-body">
            <strong>一般瀏覽器預覽模式</strong>
            <div>
              音樂引擎、元件下載與本機音樂狀態僅於 MuseCord
              桌面應用程式可用；預覽模式不會載入或控制任何播放。
            </div>
          </div>
        </div>
      )}

      {!musicEnabled && (
        <div className="callout callout-info" role="status">
          <Info size={18} aria-hidden="true" />
          <div className="callout-body">
            <strong>音樂功能已在設定中停用</strong>
            <div>
              目前 <span className="mono">music.enabled = false</span>
              。可至「權限與連線設定 → 音樂設定」開啟；停用音樂不影響文字 Bot 與其他功能。
            </div>
          </div>
          <button type="button" className="btn btn-sm" onClick={() => onNavigate("settings")}>
            前往音樂設定
          </button>
        </div>
      )}

      {stateError && (
        <div className="callout callout-warn" role="status">
          <AlertTriangle size={18} aria-hidden="true" />
          <div className="callout-body">
            <strong>
              {stateUnavailable ? "無法取得音樂引擎狀態" : "最近一次讀取音樂狀態失敗"}
            </strong>
            <div>{stateError}</div>
          </div>
          <button
            type="button"
            className="btn btn-sm"
            disabled={!tauri || stateLoading}
            onClick={() => void loadMusicState()}
          >
            <RefreshCw size={14} aria-hidden="true" />
            重試
          </button>
        </div>
      )}

      {musicState?.status === "error" && musicState.error && (
        <div className="callout callout-error" role="alert">
          <AlertTriangle size={18} aria-hidden="true" />
          <div className="callout-body">
            <strong>音樂引擎發生錯誤</strong>
            <div>{musicState.error}</div>
            {looksLikeVoiceError && (
              <div className="callout-action-hint">
                可能是 Bot 缺少 <span className="mono">Connect</span>／
                <span className="mono">Speak</span>{" "}
                語音權限、尚未加入語音頻道，或目前沒有可加入的語音頻道。請用下方「語音邀請連結（文字＋語音
                3214336）」重新邀請 Bot，或先確認你所在的語音頻道後再試一次。
              </div>
            )}
          </div>
          {looksLikeVoiceError && voiceInviteUrl && (
            <div className="btn-row">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void handleCopyVoiceInvite()}
              >
                <Copy size={14} aria-hidden="true" />
                複製語音邀請連結
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void handleOpenVoiceInvite()}
              >
                <ExternalLink size={14} aria-hidden="true" />
                在瀏覽器開啟
              </button>
            </div>
          )}
        </div>
      )}

      <article className="card form-stack" aria-labelledby="music-deps-title">
        <div className="card-head-row">
          <h2 id="music-deps-title" className="card-title">
            <Download size={18} aria-hidden="true" />
            音樂元件（yt-dlp / ffmpeg / deno）
          </h2>
          {deps && (
            <span className={`badge ${deps.ready ? "badge-ok" : "badge-warn"}`}>
              {deps.ready ? "已就緒" : "尚未完整"}
            </span>
          )}
        </div>

        {!tauri ? (
          <p className="field-hint">
            一般瀏覽器預覽模式：無法檢查或下載音樂元件，請在 MuseCord 桌面應用程式中操作。
          </p>
        ) : depsChecking && !deps ? (
          <p className="field-hint">正在檢查音樂元件狀態…</p>
        ) : depsError && !deps ? (
          <div className="callout callout-warn" role="status" style={{ marginBlockEnd: 0 }}>
            <div className="callout-body">
              <strong>無法檢查音樂元件</strong>
              <div>{depsError}</div>
            </div>
            <button
              type="button"
              className="btn btn-sm"
              disabled={depsChecking}
              onClick={() => void handleRecheckDeps()}
            >
              重新檢查
            </button>
          </div>
        ) : deps ? (
          <>
            {!deps.ready && (
              <div className="callout callout-warn" role="status" style={{ marginBlockEnd: 0 }}>
                <AlertTriangle size={18} aria-hidden="true" />
                <div className="callout-body">
                  <strong>尚未下載音樂元件</strong>
                  <div>
                    音樂播放需要 yt-dlp、ffmpeg（win64-lgpl）與 deno（實際下載量可能達數百 MB）。首次進入本頁會自動檢查並安裝缺少的元件；若自動安裝失敗或想更新，請按下方按鈕重新安裝。
                  </div>
                </div>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={installing}
                  onClick={() => void installDeps()}
                >
                  {installing ? "安裝中…" : "安裝／更新音樂元件"}
                </button>
              </div>
            )}

            <div className="deps-grid">
              <div className={`deps-item${deps.yt_dlp ? " is-ready" : ""}`}>
                <strong>yt-dlp</strong>
                <span className={`badge ${deps.yt_dlp ? "badge-ok" : "badge-warn"}`}>
                  {deps.yt_dlp ? "已就緒" : "缺少"}
                </span>
              </div>
              <div className={`deps-item${deps.ffmpeg ? " is-ready" : ""}`}>
                <strong>ffmpeg</strong>
                <span className={`badge ${deps.ffmpeg ? "badge-ok" : "badge-warn"}`}>
                  {deps.ffmpeg ? "已就緒" : "缺少"}
                </span>
              </div>
              <div className={`deps-item${deps.deno ? " is-ready" : ""}`}>
                <strong>deno</strong>
                <span className={`badge ${deps.deno ? "badge-ok" : "badge-warn"}`}>
                  {deps.deno ? "已就緒" : "缺少"}
                </span>
              </div>
            </div>
            <span className="field-hint">
              安裝位置：<span className="mono">{deps.bin_dir || "—"}</span>
              ；下載後會執行 SHA-256 校驗再原子替換。
            </span>

            {deps.ready && (
              <div className="btn-row">
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={installing}
                  onClick={() => void installDeps()}
                >
                  <Download size={14} aria-hidden="true" />
                  {installing ? "安裝中…" : "安裝／更新音樂元件"}
                </button>
              </div>
            )}

            {depsError && (
              <div className="callout callout-warn" role="status" style={{ marginBlockEnd: 0 }}>
                <div className="callout-body">
                  <strong>音樂元件操作未完成</strong>
                  <div>{depsError}</div>
                </div>
              </div>
            )}

            {installing && (
              <div className="deps-progress" role="status" aria-live="polite">
                <div className="update-progress-row">
                  <span>
                    {depsProgress
                      ? `${DEPS_ITEM_LABEL[depsProgress.item] ?? depsProgress.item}：${
                          DEPS_PHASE_LABEL[depsProgress.phase] ?? depsProgress.phase
                        }`
                      : "正在準備下載音樂元件…"}
                  </span>
                  {progressPct !== null && <span className="mono">{progressPct}%</span>}
                </div>
                {progressPct !== null ? (
                  <progress
                    className="music-progress"
                    max={100}
                    value={progressPct}
                    aria-label="音樂元件安裝進度"
                  />
                ) : (
                  <progress className="music-progress" aria-label="音樂元件安裝進度（進行中）" />
                )}
                {depsProgress?.message && (
                  <p className="field-hint">{depsProgress.message}</p>
                )}
              </div>
            )}

            {!installing && depsProgress?.phase === "error" && (
              <div className="callout callout-error" role="alert" style={{ marginBlockEnd: 0 }}>
                <div className="callout-body">
                  <strong>音樂元件安裝失敗</strong>
                  <div>{depsProgress.message || "下載或驗證失敗，請再試一次。"}</div>
                </div>
              </div>
            )}
          </>
        ) : null}
      </article>

      <article className="card form-stack" aria-labelledby="music-voice-invite-title">
        <h2 id="music-voice-invite-title" className="card-title">
          <Link2 size={18} aria-hidden="true" />
          語音邀請連結（文字＋語音 3214336）
        </h2>
        <p className="field-hint" style={{ margin: 0 }}>
          若 Bot 無法加入語音頻道、缺少 <span className="mono">Connect</span>／
          <span className="mono">Speak</span> 權限，或剛更新 Bot，請用此連結重新邀請 Bot。
          權限 <span className="mono">3214336</span> 已包含純文字權限（68608）與 CONNECT + SPEAK。
        </p>
        {voiceInviteUrl ? (
          <>
            <div className="code-box mono invite-url">{voiceInviteUrl}</div>
            <div className="btn-row">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void handleCopyVoiceInvite()}
              >
                <Copy size={14} aria-hidden="true" />
                複製語音邀請連結
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => void handleOpenVoiceInvite()}
              >
                <ExternalLink size={14} aria-hidden="true" />
                在瀏覽器開啟邀請頁
              </button>
            </div>
            <span className="field-hint">
              邀請連結自動帶入 Bot 的 Application ID（
              <span className="mono">{botClientId}</span>），並已帶入{" "}
              <span className="mono">scope=bot</span> 與{" "}
              <span className="mono">integration_type=0</span>。
            </span>
          </>
        ) : (
          <div className="callout callout-info" role="status" style={{ marginBlockEnd: 0 }}>
            <Info size={18} aria-hidden="true" />
            <div className="callout-body">
              <strong>尚未取得 Bot Application ID，暫時無法產生語音邀請連結</strong>
              <div>
                請先至「總覽儀表板」啟動 Bot 並完成連線（
                <span className="mono">status.bot_user.id</span>
                ），或到「首次設定精靈」手動填入 Application ID 產生邀請連結。
              </div>
            </div>
          </div>
        )}
      </article>

      <article className="card music-player-card" aria-labelledby="music-now-title">
        <div className="card-head-row">
          <h2 id="music-now-title" className="card-title">
            <Music size={18} aria-hidden="true" />
            目前播放
          </h2>
          <span className={`badge ${statusMeta.className}`}>{statusMeta.label}</span>
        </div>

        {engineStatus === "disabled" && musicEnabled && (
          <div className="callout callout-info" role="status">
            <div className="callout-body">
              <strong>音樂引擎目前停用</strong>
              <div>
                背景服務回報音樂引擎為 disabled（可能是音樂設定已停用或尚未完成初始化）。可至「權限與連線設定
                → 音樂設定」確認 <span className="mono">music.enabled</span>。
              </div>
            </div>
          </div>
        )}

        {engineStatus === "deps_missing" && (
          <div className="callout callout-info" role="status">
            <div className="callout-body">
              <strong>尚未下載音樂元件，音樂功能暫時無法使用</strong>
              <div>
                請依上方「音樂元件」區塊完成安裝（首次進入本頁會自動開始下載）。文字
                Bot 完全不受影響。
              </div>
            </div>
          </div>
        )}

        {current ? (
          <div className="music-now">
            {current.thumbnail_url && brokenThumb !== current.thumbnail_url && (
              <img
                className="music-thumb"
                src={current.thumbnail_url}
                alt={`${current.title} 縮圖`}
                loading="lazy"
                referrerPolicy="no-referrer"
                onError={() => setBrokenThumb(current.thumbnail_url)}
              />
            )}
            <div className="music-now-body">
              <h3 className="music-track-title">{current.title}</h3>
              <div className="music-meta">
                <span>點歌：{requesterLabel(current)}</span>
                {musicState?.guild_name && (
                  <span className="music-meta-item">
                    <Server size={14} aria-hidden="true" />
                    {musicState.guild_name}
                  </span>
                )}
                {musicState?.voice_channel_name && (
                  <span className="music-meta-item">
                    <Volume2 size={14} aria-hidden="true" />
                    語音頻道：{musicState.voice_channel_name}
                  </span>
                )}
                {!musicState?.guild_name && !musicState?.voice_channel_name && (
                  <span className="field-hint">尚未回報所在的伺服器與語音頻道</span>
                )}
              </div>

              <div className="music-progress-block">
                <div className="update-progress-row">
                  <span>
                    {musicState?.status === "paused"
                      ? "已暫停"
                      : musicState?.status === "buffering"
                      ? "緩衝中…"
                      : musicState?.status === "resolving"
                      ? "解析曲目中…"
                      : musicState?.status === "connecting_voice"
                      ? "連線語音頻道中…"
                      : musicState?.status === "ended"
                      ? "已播放完畢"
                      : "播放進度"}
                  </span>
                  <span className="mono">
                    {formatClock(livePosition)}
                    {currentDuration !== null && currentDuration > 0
                      ? ` / ${formatClock(currentDuration)}`
                      : ""}
                  </span>
                </div>
                {currentDuration !== null && currentDuration > 0 ? (
                  <progress
                    className="music-progress"
                    max={currentDuration}
                    value={livePosition}
                    aria-label="目前曲目播放進度"
                  />
                ) : (
                  <progress className="music-progress" aria-label="目前曲目播放進度（長度未知）" />
                )}
              </div>
            </div>
          </div>
        ) : (
          <div className="music-idle-box">
            <Music size={24} aria-hidden="true" />
            <div>
              <strong>
                {engineStatus === "idle" || engineStatus === "ended"
                  ? "目前沒有播放中的曲目"
                  : "尚未開始播放"}
              </strong>
              <p className="field-hint">
                在下方輸入歌名或 YouTube 網址即可點歌；也可在 Discord 白名單伺服器使用{" "}
                <span className="mono">!play</span>、<span className="mono">!點歌</span>{" "}
                指令。
              </p>
            </div>
          </div>
        )}

        <div className="btn-row music-controls">
          <button
            type="button"
            className="btn btn-primary"
            disabled={controlsDisabled || actionBusy !== null || !isPaused}
            onClick={() =>
              void runMusicAction("resume", "繼續播放", "已繼續播放", () => api.resumeMusic())
            }
          >
            <Play size={15} aria-hidden="true" />
            {actionBusy === "resume" ? "處理中…" : "繼續播放"}
          </button>
          <button
            type="button"
            className="btn"
            disabled={controlsDisabled || actionBusy !== null || !isPlaying}
            onClick={() =>
              void runMusicAction("pause", "暫停", "已暫停播放", () => api.pauseMusic())
            }
          >
            <Pause size={15} aria-hidden="true" />
            {actionBusy === "pause" ? "處理中…" : "暫停"}
          </button>
          <button
            type="button"
            className="btn"
            disabled={controlsDisabled || actionBusy !== null || !canSkip}
            onClick={() =>
              void runMusicAction("skip", "跳過目前曲目", "已跳過目前曲目", () => api.skipMusic())
            }
          >
            <SkipForward size={15} aria-hidden="true" />
            {actionBusy === "skip" ? "處理中…" : "跳過"}
          </button>
          <button
            type="button"
            className="btn btn-danger"
            disabled={controlsDisabled || actionBusy !== null || !canStop}
            onClick={() =>
              void runMusicAction(
                "stop",
                "停止播放",
                "已停止播放並離開語音頻道",
                () => api.stopMusic()
              )
            }
          >
            <Square size={14} aria-hidden="true" />
            {actionBusy === "stop" ? "處理中…" : "停止"}
          </button>
        </div>

        <div className="music-volume-row">
          <label htmlFor="music-volume">音量</label>
          <input
            id="music-volume"
            name="music_volume"
            type="range"
            min={0}
            max={100}
            step={1}
            value={volume}
            disabled={controlsDisabled}
            aria-valuetext={`${volume}%`}
            onChange={(e) => handleVolumeChange(Number(e.target.value))}
          />
          <span className="mono music-volume-value">{volume}%</span>
        </div>
        <span className="field-hint">
          拖動音量滑桿後會在停止操作 350 毫秒自動套用；預設音量可於「權限與連線設定 → 音樂設定」調整。
        </span>
      </article>

      <form
        className="card form-stack"
        aria-labelledby="music-request-title"
        onSubmit={handlePlay}
        noValidate
      >
        <h2 id="music-request-title" className="card-title">
          <Music size={18} aria-hidden="true" />
          點歌
        </h2>
        <div className="field">
          <label htmlFor="music-query">關鍵字或 YouTube 網址</label>
          <div className="password-row">
            <input
              id="music-query"
              name="music_query"
              type="text"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              maxLength={500}
              placeholder="輸入歌名，或貼上 YouTube 連結"
              value={query}
              disabled={!musicEnabled || installing}
              onChange={(e) => setQuery(e.target.value)}
            />
            <button
              type="submit"
              className="btn btn-primary"
              disabled={controlsDisabled || installing || actionBusy !== null || query.trim().length === 0}
            >
              <Play size={15} aria-hidden="true" />
              {actionBusy === "play" ? "點歌中…" : "點歌"}
            </button>
          </div>
          <span className="field-hint">
            僅接受 <span className="mono">youtube.com</span> /{" "}
            <span className="mono">youtu.be</span> /{" "}
            <span className="mono">music.youtube.com</span>{" "}
            網址；其他內容會以關鍵字搜尋第一首結果。App 點歌會使用 Owner 目前所在的語音頻道，或接續目前的播放語音房；若顯示找不到語音頻道，請先在 Discord
            加入語音頻道，或在 Discord 使用 <span className="mono">!play</span>{" "}
            加入你所在的語音頻道。佇列與時長上限請見「音樂設定」。
          </span>
        </div>
      </form>

      <article className="card" aria-labelledby="music-queue-title">
        <div className="card-head-row">
          <h2 id="music-queue-title" className="card-title">
            <ListMusic size={18} aria-hidden="true" />
            待播佇列
            <span className="badge badge-neutral">{queue.length}</span>
          </h2>
          <button
            type="button"
            className="btn btn-sm btn-danger"
            disabled={controlsDisabled || actionBusy !== null || queue.length === 0}
            onClick={() =>
              void runMusicAction("clear", "清空佇列", "已清空待播佇列", () =>
                api.clearMusicQueue()
              )
            }
          >
            <Trash2 size={14} aria-hidden="true" />
            {actionBusy === "clear" ? "清空中…" : "清空佇列"}
          </button>
        </div>

        {queue.length === 0 ? (
          <div className="empty-state">
            <p>目前沒有待播曲目。輸入歌名或 YouTube 網址即可點歌。</p>
          </div>
        ) : (
          <ol className="music-queue-list">
            {queue.map((item) => (
              <li key={`${item.index}-${item.title}`} className="music-queue-item">
                <span className="music-queue-index mono">#{item.index}</span>
                <div className="music-queue-main">
                  <strong className="music-queue-title">{item.title}</strong>
                  <span className="field-hint">
                    點歌：{requesterLabel(item)}
                    {item.duration_seconds !== null
                      ? ` · ${formatClock(item.duration_seconds)}`
                      : ""}
                  </span>
                </div>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={controlsDisabled || actionBusy !== null}
                  aria-label={`從佇列移除 ${item.title}`}
                  onClick={() =>
                    void runMusicAction("remove", "移除佇列曲目", "已從佇列移除曲目", () =>
                      api.removeMusicQueueItem(item.index)
                    )
                  }
                >
                  <X size={14} aria-hidden="true" />
                  移除
                </button>
              </li>
            ))}
          </ol>
        )}
      </article>

      <TheaterCard config={config} status={status} onRefresh={onRefresh} onToast={onToast} />
    </section>
  );
}
