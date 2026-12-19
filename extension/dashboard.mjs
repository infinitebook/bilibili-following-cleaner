import { connectToBili } from "./core/bilibili.mjs";
import {
  BiliError,
  estimateTaskEta,
  formatEtaRange,
  RiskPacer
} from "./core/risk.mjs";
import {
  classifyRowBucket,
  daysInactive,
  getProtectionReason,
  isRowVisible,
  scanWithAutoRecovery
} from "./core/scanner.mjs";
import {
  createStorage,
  DEFAULT_SETTINGS,
  formatIsoDate,
  rowsToCsv,
  rowsToJson
} from "./core/storage.mjs";
import {
  refollowFromHistory,
  runBatchUnfollow,
  unfollowSingleAccount
} from "./core/unfollower.mjs";

const PAGE_SIZE = 25;
const SETTINGS_EXPANDED_KEY = "bfc-settings-expanded";
const $ = id => document.getElementById(id);
const numFmt = new Intl.NumberFormat("zh-CN");
const dateFmt = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeZone: "Asia/Shanghai" });
const dateTimeFmt = new Intl.DateTimeFormat("zh-CN", {
  dateStyle: "short",
  timeStyle: "short",
  timeZone: "Asia/Shanghai"
});

const storage = createStorage();

const state = {
  account: null,
  connecting: false,
  lastConnectAt: 0,
  settings: { ...DEFAULT_SETTINGS },
  snapshot: { scan: null, rows: new Map() },
  manualWhitelist: new Set(),
  history: [],
  view: "inactive",
  groupFilter: "all",
  sortBy: "inactive_desc",
  search: "",
  page: 1,
  selected: new Set(),
  activeTask: null, // { mode: "scan"|"batch", controller: AbortController }
  activePacer: null,
  detailStartPending: null,
  detailStartedAt: null,
  batchStartedAt: null,
  pausedTimeMs: 0, // accumulated rest/cooldown ms to exclude from active per-item speed
  currentPauseStartAt: null,
  restInfo: null, // { category, until }
  notice: null, // { text, level: "info"|"warning"|"danger", showVerifyLink?: boolean, verifyUrl?: string }
  settingsExpanded: globalThis.localStorage?.getItem(SETTINGS_EXPANDED_KEY) !== "0",
  inlineConfirmMid: null,
  inlineConfirmTimer: null,
  pendingConfirmMids: null,
  logs: [],
  tickTimer: null
};

function clearInlineConfirm() {
  if (state.inlineConfirmTimer) {
    clearTimeout(state.inlineConfirmTimer);
    state.inlineConfirmTimer = null;
  }
  state.inlineConfirmMid = null;
}

function addLog(message) {
  const ts = new Date().toLocaleTimeString("zh-CN", { hour12: false });
  state.logs.push(`[${ts}] ${message}`);
  if (state.logs.length > 250) state.logs.shift();
  const box = $("log-box");
  if (box) {
    box.textContent = state.logs.join("\n");
    box.scrollTop = box.scrollHeight;
  }
}

function setNotice(text, level = "info", showVerifyLink = false, verifyUrl = "https://space.bilibili.com/") {
  state.notice = text ? { text, level, showVerifyLink, verifyUrl } : null;
}

function getNextPendingMid() {
  const scan = activeScan();
  if (!scan) return null;
  let oldest = null;
  for (const row of state.snapshot.rows.values()) {
    if (!isRowVisible(row) || row.cancelled || row.status !== "pending") continue;
    if (getProtectionReason(row, state.settings, state.manualWhitelist)) continue;
    const m = row.mtime > 0 ? row.mtime : Number.MAX_SAFE_INTEGER;
    if (!oldest || m < oldest.m) oldest = { mid: row.mid, m };
  }
  return oldest?.mid ?? null;
}

function activeScan() {
  return state.snapshot.scan?.owner === state.account?.uid ? state.snapshot.scan : null;
}

function getTagMap(scan) {
  const map = new Map();
  for (const tag of scan?.tags ?? []) {
    map.set(tag.tagId, tag.name);
  }
  return map;
}

function cooldownRemainingSeconds(scan) {
  const until = scan?.cooldownUntil;
  if (!Number.isFinite(until)) return 0;
  return Math.max(0, Math.ceil((until - Date.now()) / 1000));
}

function restRemainingSeconds() {
  const until = state.restInfo?.until;
  if (!Number.isFinite(until)) return 0;
  return Math.max(0, Math.ceil((until - Date.now()) / 1000));
}

function formatDuration(sec) {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? `${m} 分 ${s} 秒` : `${s} 秒`;
}

function ensureCountdownTicker() {
  const scan = activeScan();
  const needTick = cooldownRemainingSeconds(scan) > 0 || restRemainingSeconds() > 0;
  if (needTick && !state.tickTimer) {
    state.tickTimer = setInterval(() => {
      const s = activeScan();
      if (cooldownRemainingSeconds(s) === 0 && restRemainingSeconds() === 0) {
        clearInterval(state.tickTimer);
        state.tickTimer = null;
      }
      renderFunnelAndHeader();
    }, 1000);
  } else if (!needTick && state.tickTimer) {
    clearInterval(state.tickTimer);
    state.tickTimer = null;
  }
}

function computeStats(rows) {
  const counts = {
    total: 0,
    cancelled: 0,
    inactive: 0,
    empty: 0,
    unknown: 0,
    protected: 0,
    active: 0,
    pending: 0,
    checked: 0
  };
  const now = Date.now();
  for (const row of rows) {
    if (!isRowVisible(row)) continue;
    counts.total += 1;
    if (row.status !== "pending") counts.checked += 1;
    const bucket = classifyRowBucket(row, state.settings, state.manualWhitelist, now);
    if (bucket in counts) counts[bucket] += 1;
  }
  return counts;
}

function canSelectInCurrentView() {
  if (!state.account || state.activeTask || state.connecting) return false;
  return ["cancelled", "inactive", "empty", "unknown", "all"].includes(state.view);
}

function getFilteredItems(rows) {
  const now = Date.now();
  const query = state.search.trim().toLocaleLowerCase("zh-CN");

  if (state.view === "history") {
    return state.history.filter(item => {
      if (!query) return true;
      return item.uname.toLocaleLowerCase("zh-CN").includes(query) || item.mid.includes(query);
    });
  }

  const out = [];
  for (const row of rows) {
    if (!isRowVisible(row)) continue;
    const bucket = classifyRowBucket(row, state.settings, state.manualWhitelist, now);
    if (state.view === "cancelled" && bucket !== "cancelled") continue;
    if (state.view === "inactive" && bucket !== "inactive") continue;
    if (state.view === "empty" && bucket !== "empty") continue;
    if (state.view === "unknown" && bucket !== "unknown") continue;
    if (state.view === "protected" && bucket !== "protected") continue;

    if (state.groupFilter !== "all") {
      const targetTag = Number(state.groupFilter);
      if (targetTag === 0) {
        if ((row.tagIds ?? []).length > 0 && !row.tagIds.includes(0)) continue;
      } else if (!(row.tagIds ?? []).includes(targetTag)) {
        continue;
      }
    }

    if (query) {
      const hit =
        row.uname.toLocaleLowerCase("zh-CN").includes(query) ||
        row.mid.includes(query) ||
        (row.sign ?? "").toLocaleLowerCase("zh-CN").includes(query);
      if (!hit) continue;
    }

    out.push(row);
  }

  out.sort((a, b) => {
    if (state.sortBy === "inactive_desc") {
      const ta = a.lastActiveAt ?? 0;
      const tb = b.lastActiveAt ?? 0;
      return ta - tb || (a.mtime || 0) - (b.mtime || 0);
    }
    if (state.sortBy === "mtime_asc") {
      return (a.mtime || Number.MAX_SAFE_INTEGER) - (b.mtime || Number.MAX_SAFE_INTEGER);
    }
    if (state.sortBy === "mtime_desc") {
      return (b.mtime || 0) - (a.mtime || 0);
    }
    return a.uname.localeCompare(b.uname, "zh-CN");
  });

  return out;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function buildSettingsSummary(s) {
  const presetLabel = s.preset === "balanced" ? "均衡模式" : s.preset === "fast" ? "快速模式" : "保守安全";
  const modeLabel = s.checkMode === "videos_only" ? "仅查投稿" : "投稿+动态";
  const parts = [
    presetLabel,
    modeLabel,
    s.enableFeedPrune ? `剪枝 ${s.maxFeedPages} 页` : "关闭剪枝",
    s.sessionScanLimit > 0 ? `单轮 ${s.sessionScanLimit} 人` : "单轮不限"
  ];
  const protectedCount = (s.protectedTagIds ?? []).length;
  if (protectedCount > 0) parts.push(`保护 ${protectedCount} 个分组`);
  return parts.join(" · ");
}

function renderThresholdControls() {
  const s = state.settings;
  const scan = activeScan();
  const scanInProgress = Boolean(scan && scan.phase !== "done");
  const criteriaLocked = Boolean(state.activeTask) || scanInProgress;
  const showBar = state.view === "inactive" || !scan;

  const bar = $("threshold-bar");
  bar.hidden = !showBar;
  bar.classList.toggle("is-locked", criteriaLocked);
  $("threshold-lock-badge").hidden = !scanInProgress;

  $("input-custom-days").value = String(s.inactiveDays);
  $("input-custom-days").disabled = criteriaLocked;
  for (const btn of document.querySelectorAll("#days-pills .pill")) {
    const val = Number(btn.dataset.days);
    btn.classList.toggle("is-active", val === s.inactiveDays);
    btn.disabled = criteriaLocked;
  }

  // Warn when user lowers threshold below the threshold used during a finished "both" scan.
  const warnBox = $("threshold-warning");
  const scannedDays = scan?.scannedInactiveDays;
  const loweredAfterScan =
    state.view === "inactive" &&
    scan?.phase === "done" &&
    Number.isFinite(scannedDays) &&
    s.inactiveDays < scannedDays &&
    scan.scannedCheckMode !== "videos_only";

  if (loweredAfterScan) {
    warnBox.hidden = false;
    warnBox.textContent =
      `提示：本次扫描按 ${scannedDays} 天门槛执行，当前调低至 ${s.inactiveDays} 天后结果不完全可信——部分在 ${s.inactiveDays}~${scannedDays} 天内发过视频、近期仅发动态的 UP 主可能被误列入停更名单，清理前请核对或按新门槛「重新扫描」。`;
  } else {
    warnBox.hidden = true;
    warnBox.textContent = "";
  }
}

function renderSettingsControls() {
  const s = state.settings;
  const scan = activeScan();
  const locked = Boolean(state.activeTask);
  const scanInProgress = Boolean(scan && scan.phase !== "done");
  const criteriaLocked = locked || scanInProgress;

  // Accordion header & lock state
  $("settings-panel").classList.toggle("is-locked", locked);
  $("settings-lock-badge").hidden = !locked;
  $("settings-summary").textContent = buildSettingsSummary(s);
  $("settings-body").hidden = !state.settingsExpanded;
  $("btn-toggle-settings").setAttribute("aria-expanded", String(state.settingsExpanded));
  $("settings-toggle-text").textContent = state.settingsExpanded ? "收起" : "展开";

  // Level-1 risk preset option cards
  for (const card of document.querySelectorAll("#preset-options .option-card")) {
    const active = card.dataset.preset === s.preset;
    card.classList.toggle("is-active", active);
    card.setAttribute("aria-checked", String(active));
    card.disabled = locked;
  }

  // Level-1 activity check mode option cards (locked until current scan completes)
  $("check-mode-lock-badge").hidden = !scanInProgress;
  for (const card of document.querySelectorAll("#check-mode-options .option-card")) {
    const active = card.dataset.checkMode === s.checkMode;
    card.classList.toggle("is-active", active);
    card.setAttribute("aria-checked", String(active));
    card.disabled = criteriaLocked;
  }

  $("input-session-limit").value = String(s.sessionScanLimit);
  $("input-session-limit").disabled = locked;
  $("chk-feed-prune").checked = Boolean(s.enableFeedPrune);
  $("chk-feed-prune").disabled = locked;
  $("input-feed-pages").value = String(s.maxFeedPages);
  $("input-feed-pages").disabled = locked || !s.enableFeedPrune;
  $("chk-protect-mutual").checked = Boolean(s.protectMutual);
  $("chk-protect-mutual").disabled = locked;
  $("chk-protect-special").checked = Boolean(s.protectSpecial);
  $("chk-protect-special").disabled = locked;
  $("chk-verify-relation").checked = Boolean(s.verifyRelationBeforeUnfollow);
  $("chk-verify-relation").disabled = locked;

  // Render tag protection chips & group filter dropdown
  const tags = scan?.tags ?? [];
  const wrap = $("protected-tags-wrap");
  const chipsBox = $("protected-tags-chips");
  const groupSelect = $("select-group-filter");

  if (tags.length > 0) {
    wrap.hidden = false;
    chipsBox.replaceChildren();
    const protectedSet = new Set(s.protectedTagIds ?? []);
    for (const tag of tags) {
      if (tag.tagId === -10) continue; // handled by protectSpecial
      const chip = el("button", `tag-chip${protectedSet.has(tag.tagId) ? " is-protected" : ""}`);
      chip.type = "button";
      chip.disabled = locked;
      chip.textContent = `${protectedSet.has(tag.tagId) ? "🛡️ " : ""}${tag.name} (${tag.count})`;
      chip.addEventListener("click", async () => {
        if (state.activeTask) return;
        const next = new Set(state.settings.protectedTagIds ?? []);
        if (next.has(tag.tagId)) next.delete(tag.tagId);
        else next.add(tag.tagId);
        state.settings = await storage.saveSettings({ protectedTagIds: [...next] });
        state.selected.clear();
        render();
      });
      chipsBox.append(chip);
    }
  } else {
    wrap.hidden = true;
  }

  const prevFilter = state.groupFilter;
  groupSelect.replaceChildren(el("option", "", "全部分组"));
  groupSelect.firstElementChild.value = "all";
  for (const tag of tags) {
    const opt = el("option", "", `${tag.name} (${tag.count})`);
    opt.value = String(tag.tagId);
    groupSelect.append(opt);
  }
  groupSelect.value = [...groupSelect.options].some(o => o.value === prevFilter) ? prevFilter : "all";
  state.groupFilter = groupSelect.value;

  renderThresholdControls();
}

function renderFunnelAndHeader() {
  const scan = activeScan();
  const rows = scan ? [...state.snapshot.rows.values()] : [];
  const stats = computeStats(rows);

  // Account pill
  const accBtn = $("btn-account");
  accBtn.classList.toggle("is-connected", Boolean(state.account));
  $("account-label").textContent = state.account
    ? `${state.account.name} (UID ${state.account.uid})`
    : state.connecting
      ? "正在连接 B 站…"
      : "未连接 B 站";

  // Funnel steps state
  const phaseOrder = ["list", "prefilter", "prune", "detail", "done"];
  const currentIdx = scan ? phaseOrder.indexOf(scan.phase) : -1;
  for (const stepEl of document.querySelectorAll("#funnel-steps .step")) {
    const idx = phaseOrder.indexOf(stepEl.dataset.step);
    stepEl.classList.toggle("is-done", currentIdx > idx);
    stepEl.classList.toggle("is-active", currentIdx === idx);
  }

  $("step-list-sub").textContent = scan
    ? `${numFmt.format(rows.length)} / ${scan.totalReported != null ? numFmt.format(scan.totalReported) : "?"}`
    : "~100 次低危请求";
  $("step-prefilter-sub").textContent = scan
    ? `注销 ${stats.cancelled} · 保护 ${stats.protected}`
    : "已注销 + 白名单";
  $("step-prune-sub").textContent = scan
    ? `已翻 ${scan.feedPagesRead ?? 0} 页 · 剪枝 ${scan.feedPrunedCount ?? 0}`
    : "批量排除活跃 UP";
  $("step-detail-sub").textContent = scan
    ? `剩余待查 ${numFmt.format(stats.pending)}`
    : "低敏优先 · 断点续扫";

  // Task title, detail, progress & live ETA
  const coolingSec = cooldownRemainingSeconds(scan);
  const restSec = restRemainingSeconds();
  const slowdownFactor = state.activePacer?.slowdownFactor ?? 1;
  let title = "准备就绪";
  let detail = "打开并登录 B 站网页，再点击「开始扫描」。进度自动保存在本机，可随时暂停续扫。";
  let showProgress = false;
  let progVal = 0;
  let progMax = 1;
  let progLabel = "";
  let progCount = "";
  let etaBoxes = { primary: "", total: "" };

  if (state.activeTask?.mode === "scan" && scan?.phase === "detail" && state.detailStartPending === null) {
    state.detailStartPending = stats.pending;
    state.detailStartedAt = Date.now();
    state.pausedTimeMs = 0;
    state.currentPauseStartAt = null;
  }

  // Track ongoing rest / cooldown pause duration so activeElapsedMs reflects pure per-item speed.
  const isWaitingRestOrCool = Boolean(state.activeTask) && (restSec > 0 || coolingSec > 0);
  if (isWaitingRestOrCool && state.currentPauseStartAt === null) {
    state.currentPauseStartAt = Date.now();
  } else if (!isWaitingRestOrCool && state.currentPauseStartAt !== null) {
    state.pausedTimeMs += Math.max(0, Date.now() - state.currentPauseStartAt);
    state.currentPauseStartAt = null;
  }

  const getActiveElapsedMs = startedAt => {
    if (!startedAt) return 0;
    const livePause = state.currentPauseStartAt ? Math.max(0, Date.now() - state.currentPauseStartAt) : 0;
    return Math.max(0, Date.now() - startedAt - state.pausedTimeMs - livePause);
  };

  const buildDetailEtaBoxes = () => {
    if (stats.pending <= 0) return { primary: "", total: "" };
    const sessionLimit = Number(state.settings.sessionScanLimit) || 0;
    const sessionChecked =
      state.activeTask?.mode === "scan" && state.detailStartPending !== null
        ? Math.max(0, state.detailStartPending - stats.pending)
        : 0;
    const remainingInSession =
      sessionLimit > 0 ? Math.min(stats.pending, Math.max(0, sessionLimit - sessionChecked)) : stats.pending;
    const observed =
      sessionChecked >= 10
        ? { completedCount: sessionChecked, activeElapsedMs: getActiveElapsedMs(state.detailStartedAt) }
        : null;
    const eta = estimateTaskEta({
      mode: "scan",
      phase: "detail",
      remainingItems: remainingInSession,
      totalPending: stats.pending,
      settings: state.settings,
      slowdownFactor,
      restRemainingMs: restSec * 1000,
      cooldownRemainingMs: coolingSec * 1000,
      observed
    });
    const range = formatEtaRange(eta.minMs, eta.maxMs);
    if (!range) return { primary: "", total: "" };
    const tag = eta.calibrated ? " · 实测校准" : "";
    if (eta.isSessionCapped) {
      const fullRange = formatEtaRange(eta.fullMinMs, eta.fullMaxMs);
      return {
        primary: `本轮 ${numFmt.format(remainingInSession)} 人：${range}${tag}`,
        total: `全量 ${numFmt.format(stats.pending)} 人：${fullRange}`
      };
    }
    return {
      primary: `全量 ${numFmt.format(stats.pending)} 人：${range}${tag}`,
      total: ""
    };
  };

  if (state.activeTask?.mode === "single") {
    title = "正在执行单条取关…";
    detail = "正在向 B 站提交取关请求，完成后将自动写入「已取关记录」。";
  } else if (state.activeTask?.mode === "batch") {
    const b = scan?.batch;
    title = state.activeTask.controller.signal.aborted ? "正在停止批量取关…" : "正在可控批量取关";
    detail = b
      ? `成功 ${b.removed} · 跳过 ${b.skipped}${b.pendingName ? ` · 正在处理 ${b.pendingName}` : ""}`
      : "正在核对账号…";
    if (restSec > 0) {
      detail += `（批次防风控休眠中，剩余 ${formatDuration(restSec)}）`;
    }
    if (b) {
      showProgress = true;
      progMax = Math.max(1, b.total);
      progVal = b.removed + b.skipped;
      progLabel = "批量取关进度";
      progCount = `${progVal} / ${b.total}`;
      const rem = Math.max(0, b.total - progVal);
      if (rem > 0) {
        const observed =
          b.removed >= 10
            ? { completedCount: b.removed, activeElapsedMs: getActiveElapsedMs(state.batchStartedAt) }
            : null;
        const eta = estimateTaskEta({
          mode: "batch",
          remainingItems: rem,
          settings: state.settings,
          slowdownFactor,
          restRemainingMs: restSec * 1000,
          observed
        });
        const range = formatEtaRange(eta.minMs, eta.maxMs);
        if (range) {
          etaBoxes = {
            primary: `本批 ${numFmt.format(rem)} 人：${range}${eta.calibrated ? " · 实测校准" : ""}`,
            total: ""
          };
        }
      }
    }
  } else if (state.connecting) {
    title = "正在连接 B 站标签页…";
    detail = "请保持至少一个已登录的 B 站网页处于活跃状态。";
  } else if (!state.account) {
    title = "尚未连接到 B 站";
    detail = "请先在当前浏览器打开并登录 www.bilibili.com，再回来点击「检查登录」。";
  } else if (coolingSec > 0) {
    title = state.activeTask ? "B 站软限流 · 自动冷却续扫中" : "B 站软限流冷却中";
    detail = `已自动降速并保存断点，约 ${formatDuration(coolingSec)} 后${state.activeTask ? "自动继续" : "可手动继续"}。`;
    if (scan?.phase === "detail") {
      showProgress = true;
      const target = Math.max(1, stats.total);
      progMax = target;
      progVal = Math.max(0, target - stats.pending);
      progLabel = "总进度";
      progCount = `${numFmt.format(progVal)} / ${numFmt.format(target)}`;
      etaBoxes = buildDetailEtaBoxes();
    }
  } else if (restSec > 0 && state.activeTask) {
    title = "批次防风控休眠中";
    detail = `为模拟真人浏览节奏、避开 -352 风控，正在休眠 ${formatDuration(restSec)} 后自动继续…`;
    showProgress = true;
    const target = Math.max(1, stats.total);
    progMax = target;
    progVal = Math.max(0, target - stats.pending);
    progLabel = "总进度";
    progCount = `${numFmt.format(progVal)} / ${numFmt.format(target)}`;
    etaBoxes = buildDetailEtaBoxes();
  } else if (!scan) {
    title = "已连接，等待开始扫描";
    detail = "将先零请求揪出「账号已注销」并反向剪枝活跃 UP 主，大幅减少高危请求。";
  } else if (scan.phase === "list") {
    title = state.activeTask ? "阶段 1/4：正在拉取关注列表与分组…" : "关注列表拉取已暂停";
    detail = "读取自己的关注列表与分组元数据（低风控）。";
    showProgress = true;
    progMax = Math.max(1, scan.totalReported ?? rows.length);
    progVal = rows.length;
    progLabel = "拉取关注列表";
    progCount = `${numFmt.format(rows.length)} / ${scan.totalReported != null ? numFmt.format(scan.totalReported) : "?"}`;
    if (scan.totalReported != null && scan.totalReported > rows.length) {
      const remPages = Math.ceil((scan.totalReported - rows.length) / 50);
      const eta = estimateTaskEta({ mode: "scan", phase: "list", remainingItems: remPages, settings: state.settings, slowdownFactor });
      const range = formatEtaRange(eta.minMs, eta.maxMs);
      if (range) etaBoxes = { primary: `列表剩余 ${remPages} 页：${range}`, total: "" };
    }
  } else if (scan.phase === "prune") {
    title = state.activeTask ? "阶段 3/4：正在用综合动态流反向剪枝…" : "动态流剪枝已暂停";
    detail = `已翻 ${scan.feedPagesRead ?? 0} 页动态流，已免查 ${scan.feedPrunedCount ?? 0} 位活跃 UP 主。`;
    showProgress = true;
    progMax = Math.max(1, state.settings.maxFeedPages || 1);
    progVal = Math.min(progMax, scan.feedPagesRead ?? 0);
    progLabel = "综合动态流反向剪枝";
    progCount = `${scan.feedPagesRead ?? 0} / ${state.settings.maxFeedPages} 页`;
    const remPages = Math.max(0, (state.settings.maxFeedPages || 0) - (scan.feedPagesRead ?? 0));
    if (remPages > 0) {
      const eta = estimateTaskEta({ mode: "scan", phase: "prune", remainingItems: remPages, settings: state.settings, slowdownFactor });
      const range = formatEtaRange(eta.minMs, eta.maxMs);
      if (range) etaBoxes = { primary: `动态流最多 ${remPages} 页：${range}`, total: "" };
    }
  } else if (scan.phase === "detail") {
    title = state.activeTask ? "阶段 4/4：正在慢速细筛疑似死号…" : "细筛已暂停（断点已保存）";
    detail = state.activeTask
      ? "优先调用低敏投稿接口并按关注时间从最早查起，可随时暂停，已发现的注销号和停更号可随时查看。"
      : `还剩 ${numFmt.format(stats.pending)} 位疑似账号待查，点「继续扫描」从断点续跑。`;
    showProgress = true;
    const target = Math.max(1, stats.total);
    progMax = target;
    progVal = Math.max(0, target - stats.pending);
    progLabel = "总进度";
    progCount = `${numFmt.format(progVal)} / ${numFmt.format(target)}`;
    etaBoxes = buildDetailEtaBoxes();
  } else if (scan.phase === "done") {
    title = "扫描完成";
    detail = `完成于 ${dateTimeFmt.format(scan.finishedAt ?? Date.now())} · 累计省去 ${numFmt.format(scan.savedSpaceRequests ?? 0)} 次高危空间查询。`;
    showProgress = true;
    progMax = 1;
    progVal = 1;
    progLabel = "全部完成";
    progCount = `${numFmt.format(stats.total)} 位`;
  }

  $("task-title").textContent = title;
  $("task-detail").textContent = detail;
  $("progress-wrap").hidden = !showProgress;
  if (showProgress) {
    $("progress-label").textContent = progLabel;
    $("progress-count").textContent = progCount;
    const hasEta = Boolean(etaBoxes.primary || etaBoxes.total);
    $("progress-eta-group").hidden = !hasEta;
    $("progress-eta-primary").textContent = etaBoxes.primary;
    $("progress-eta-primary").hidden = !etaBoxes.primary;
    $("progress-eta-total").textContent = etaBoxes.total;
    $("progress-eta-total").hidden = !etaBoxes.total;

    const pct = progMax > 0 ? Math.max(0, Math.min(100, (progVal / progMax) * 100)) : 0;
    const track = $("task-progress-track");
    track.setAttribute("aria-valuemax", String(progMax));
    track.setAttribute("aria-valuenow", String(progVal));
    $("task-progress-fill").style.width = `${pct.toFixed(2)}%`;
  }

  // Primary & restart buttons
  const primaryBtn = $("btn-primary-action");
  if (state.activeTask?.mode === "single") {
    primaryBtn.textContent = "处理中…";
    primaryBtn.className = "btn btn-ghost";
    primaryBtn.disabled = true;
  } else if (state.activeTask?.mode === "batch") {
    primaryBtn.textContent = "停止取关";
    primaryBtn.className = "btn btn-danger";
    primaryBtn.disabled = state.activeTask.controller.signal.aborted;
  } else if (state.activeTask?.mode === "scan") {
    primaryBtn.textContent = "暂停扫描";
    primaryBtn.className = "btn btn-warning";
    primaryBtn.disabled = state.activeTask.controller.signal.aborted;
  } else if (!state.account) {
    primaryBtn.textContent = "检查登录";
    primaryBtn.className = "btn btn-primary";
    primaryBtn.disabled = state.connecting;
  } else if (!scan || scan.phase === "done") {
    primaryBtn.textContent = scan?.phase === "done" ? "重新扫描" : "开始扫描";
    primaryBtn.className = "btn btn-primary";
    primaryBtn.disabled = state.connecting;
  } else {
    primaryBtn.textContent = "继续扫描";
    primaryBtn.className = "btn btn-primary";
    primaryBtn.disabled = state.connecting || coolingSec > 0;
  }

  const restartBtn = $("btn-restart");
  restartBtn.hidden = !scan || scan.phase === "done" || Boolean(state.activeTask);
  restartBtn.disabled = state.connecting || coolingSec > 0;

  // Notice banner
  const banner = $("notice-banner");
  const verifyLink = $("notice-verify-link");
  const dismissBtn = $("btn-dismiss-notice");
  if (state.notice) {
    banner.hidden = false;
    banner.className = `notice${state.notice.level === "warning" ? " is-warning" : state.notice.level === "danger" ? " is-danger" : ""}`;
    $("notice-text").textContent = state.notice.text;
    verifyLink.hidden = !state.notice.showVerifyLink;
    if (state.notice.showVerifyLink) {
      verifyLink.href = state.notice.verifyUrl || "https://space.bilibili.com/";
    }
    dismissBtn.hidden = false;
  } else {
    banner.hidden = true;
    $("notice-text").textContent = "";
    verifyLink.hidden = true;
    dismissBtn.hidden = true;
  }

  // KPIs
  $("kpi-total").textContent = numFmt.format(stats.total);
  $("kpi-saved").textContent = numFmt.format(scan?.savedSpaceRequests ?? 0);
  $("kpi-cancelled").textContent = numFmt.format(stats.cancelled);
  $("kpi-inactive").textContent = numFmt.format(stats.inactive);
  $("kpi-empty").textContent = numFmt.format(stats.empty);
  $("kpi-protected").textContent = numFmt.format(stats.protected);

  // Tab counts
  $("count-cancelled").textContent = numFmt.format(stats.cancelled);
  $("count-inactive").textContent = numFmt.format(stats.inactive);
  $("count-empty").textContent = numFmt.format(stats.empty);
  $("count-unknown").textContent = numFmt.format(stats.unknown);
  $("count-protected").textContent = numFmt.format(stats.protected);
  $("count-all").textContent = numFmt.format(stats.total);
  $("count-history").textContent = numFmt.format(state.history.length);

  ensureCountdownTicker();
}

function renderTable() {
  renderThresholdControls();
  const scan = activeScan();
  const rows = scan ? [...state.snapshot.rows.values()] : [];
  const tagMap = getTagMap(scan);
  const items = getFilteredItems(rows);

  // Active tab style
  for (const tab of document.querySelectorAll(".tabs-bar .tab")) {
    tab.classList.toggle("is-active", tab.dataset.view === state.view);
  }

  const hints = {
    cancelled: "「账号已注销」由关注列表零请求直接识别，无需等待扫描即可立刻批量清理，先腾出关注名额。",
    inactive: `显示最近公开投稿或动态距今 ≥ ${state.settings.inactiveDays} 天且未受白名单保护的账号。`,
    empty: "既无公开视频投稿也无可见动态的空号/僵尸号（可直接勾选批量清理，或点进主页核对）。",
    unknown: "因隐私设置或接口未返回可靠时间而未能确认的账号，建议点击主页人工核对后再决定。",
    protected: "受互关、特别关注、分组保护或手动白名单保护的账号，扫描与批量取关会自动跳过。",
    all: "展示当前所有已读取的未取关关注（受保护账号即使误勾也会在取关时被安全跳过）。",
    history: "本扩展执行过的取关记录保存在本机，如有误删可直接点击「重新关注」一键恢复。"
  };
  $("view-hint").textContent = hints[state.view] ?? "";

  const selectable = canSelectInCurrentView();
  $("selection-toolbar").hidden = state.view === "protected" || state.view === "history";
  $("chk-page-all").hidden = state.view === "protected" || state.view === "history";
  $("th-col-3").textContent = state.view === "history" ? "清理原因" : "停更时长";
  $("th-col-4").textContent = state.view === "history" ? "取关时间" : "最近活跃 / 来源";

  const totalPages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
  state.page = Math.min(state.page, totalPages);
  const pageItems = items.slice((state.page - 1) * PAGE_SIZE, state.page * PAGE_SIZE);

  // Prune stale selections not in current items when switching views
  const itemMidSet = new Set(items.map(i => i.mid));
  for (const mid of [...state.selected]) {
    if (!itemMidSet.has(mid)) state.selected.delete(mid);
  }

  const tbody = $("table-body");
  tbody.replaceChildren();

  const now = Date.now();
  for (const item of pageItems) {
    const tr = el("tr");
    const isChecked = state.selected.has(item.mid);
    if (isChecked) tr.classList.add("is-selected");

    // Col 1: Checkbox
    const tdCheck = el("td", `col-check${selectable && state.view !== "protected" && state.view !== "history" ? " is-clickable" : ""}`);
    if (state.view !== "protected" && state.view !== "history") {
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = isChecked;
      cb.disabled = !selectable;
      cb.dataset.mid = item.mid;
      tdCheck.append(cb);
    }

    // Col 2: Person
    const tdPerson = el("td");
    const person = el("div", "person-cell");
    const initial = Array.from(item.uname || "?")[0] ?? "?";
    const avatar = el("span", `avatar-badge${item.cancelled ? " is-cancelled" : ""}`, item.cancelled ? "×" : initial);
    const meta = el("div", "person-meta");
    const link = el("a", "person-link", item.uname);
    link.href = `https://space.bilibili.com/${item.mid}`;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    const subText = item.sign ? `UID ${item.mid} · ${item.sign}` : `UID ${item.mid}`;
    meta.append(link, el("span", "subtext", subText));
    person.append(avatar, meta);
    tdPerson.append(person);

    // Col 3 & Col 4
    const td3 = el("td");
    const td4 = el("td");
    const tdRel = el("td");
    const tdAct = el("td", "col-action");

    if (state.view === "history") {
      td3.append(el("span", "badge", item.reason || "手动清理"));
      td4.textContent = item.unfollowedAt ? dateTimeFmt.format(item.unfollowedAt) : "—";
      tdRel.textContent = item.refollowedAt ? `已于 ${dateTimeFmt.format(item.refollowedAt)} 重关` : "已取关";
      const refollowBtn = el("button", "btn btn-small btn-ghost", item.refollowedAt ? "已重关" : "重新关注");
      refollowBtn.disabled = Boolean(item.refollowedAt) || Boolean(state.activeTask) || !state.account;
      refollowBtn.addEventListener("click", () => handleRefollow(item.mid, item.uname));
      tdAct.append(refollowBtn);
    } else {
      const days = daysInactive(item, now);
      if (item.cancelled) {
        td3.append(el("span", "badge badge-cancelled", "账号已注销"));
      } else if (days !== null) {
        td3.append(el("strong", "", `${numFmt.format(days)} 天`));
      } else if (item.status === "empty") {
        td3.append(el("span", "muted", "无公开内容"));
      } else if (item.status === "unknown") {
        td3.append(el("span", "muted", "待核对"));
      } else {
        td3.append(el("span", "muted", "未扫描"));
      }

      if (item.lastActiveAt) {
        td4.append(el("div", "", dateFmt.format(item.lastActiveAt)), el("span", "subtext", item.activeSource || "已检查"));
      } else if (item.mtime) {
        td4.append(el("span", "subtext", `关注于 ${formatIsoDate(item.mtime * 1000)}`));
      } else {
        td4.textContent = "—";
      }

      if (item.attribute === 6) tdRel.append(el("span", "badge badge-mutual", "互关"));
      else if (item.attribute === 2) tdRel.append(el("span", "badge", "单向"));
      if (item.special === 1) tdRel.append(el("span", "badge badge-special", "特别关注"));
      const protectReason = getProtectionReason(item, state.settings, state.manualWhitelist);
      if (protectReason === "手动白名单") tdRel.append(el("span", "badge badge-tag", "手动白名单"));
      for (const tid of item.tagIds ?? []) {
        if (tid === 0 || tid === -10) continue;
        tdRel.append(el("span", "badge badge-tag", tagMap.get(tid) ?? `分组 ${tid}`));
      }

      const inManual = state.manualWhitelist.has(item.mid);
      const autoProtectReason = !inManual ? getProtectionReason(item, state.settings, state.manualWhitelist) : "";
      const actions = el("div", "row-actions");

      if (inManual) {
        const wlBtn = el("button", "btn btn-small btn-ghost", "移出白名单");
        wlBtn.disabled = Boolean(state.activeTask);
        wlBtn.addEventListener("click", () => toggleManualWhitelist(item.mid, item.uname));
        actions.append(wlBtn);
      } else if (autoProtectReason) {
        const label = el("span", "rule-protect-label", "规则保护");
        label.title = `受「${autoProtectReason}」自动保护，可在上方风控与筛选设置中调整`;
        actions.append(label);
      } else {
        const canInlineUnfollow = ["cancelled", "inactive", "empty"].includes(state.view);
        const confirming = canInlineUnfollow && state.inlineConfirmMid === item.mid;

        if (confirming) {
          // Place "确认取关" on the left and "取消取关" in the original right-side spot of "取关"
          // so accidental double-clicks land safely on "取消取关".
          const confirmBtn = el("button", "btn btn-small btn-inline-confirm", "确认取关");
          confirmBtn.disabled = Boolean(state.activeTask) || !state.account;
          confirmBtn.addEventListener("click", () => {
            if (state.activeTask || !state.account) return;
            clearInlineConfirm();
            void handleSingleUnfollow(item.mid, item.uname);
          });

          const cancelBtn = el("button", "btn btn-small btn-ghost btn-inline-cancel", "取消取关");
          cancelBtn.disabled = Boolean(state.activeTask);
          cancelBtn.addEventListener("click", () => {
            clearInlineConfirm();
            renderTable();
          });

          actions.append(confirmBtn, cancelBtn);
        } else {
          if (!item.cancelled) {
            const wlBtn = el("button", "btn btn-small btn-ghost", "加白名单");
            wlBtn.disabled = Boolean(state.activeTask);
            wlBtn.addEventListener("click", () => toggleManualWhitelist(item.mid, item.uname));
            actions.append(wlBtn);
          }
          if (canInlineUnfollow) {
            const ufBtn = el("button", "btn btn-small btn-inline-unfollow", "取关");
            ufBtn.disabled = Boolean(state.activeTask) || !state.account;
            ufBtn.addEventListener("click", () => {
              if (state.activeTask || !state.account) return;
              clearInlineConfirm();
              state.inlineConfirmMid = item.mid;
              state.inlineConfirmTimer = setTimeout(() => {
                if (state.inlineConfirmMid === item.mid) {
                  state.inlineConfirmMid = null;
                  state.inlineConfirmTimer = null;
                  renderTable();
                }
              }, 6000);
              renderTable();
            });
            actions.append(ufBtn);
          }
        }
      }
      tdAct.append(actions);
    }

    tr.append(tdCheck, tdPerson, td3, td4, tdRel, tdAct);
    tbody.append(tr);
  }

  $("table-wrap").hidden = pageItems.length === 0;
  $("empty-state").hidden = pageItems.length > 0;
  $("pagination").hidden = pageItems.length === 0;

  if (pageItems.length === 0) {
    $("empty-title").textContent = state.search ? "没有匹配的账号" : "当前分类暂无数据";
    $("empty-detail").textContent = state.search
      ? "请尝试修改搜索关键词或切换分组筛选。"
      : !scan
        ? "登录 B 站后点击上方「开始扫描」。"
        : scan.phase !== "done"
          ? "扫描仍在进行或已暂停，可继续扫描发现更多账号。"
          : "可以调整停更天数门槛或切换其他分类页签查看。";
  } else {
    const startIdx = (state.page - 1) * PAGE_SIZE + 1;
    const endIdx = startIdx + pageItems.length - 1;
    $("pagination-info").textContent = `显示第 ${numFmt.format(startIdx)}–${numFmt.format(endIdx)} 条，共 ${numFmt.format(items.length)} 条`;
    $("page-indicator").textContent = `${state.page} / ${totalPages}`;
    $("btn-prev-page").disabled = state.page <= 1;
    $("btn-next-page").disabled = state.page >= totalPages;
  }

  // Selection controls state
  const pageSelectedCount = pageItems.filter(i => state.selected.has(i.mid)).length;
  const pageAll = $("chk-page-all");
  pageAll.disabled = !selectable || pageItems.length === 0;
  pageAll.checked = pageItems.length > 0 && pageSelectedCount === pageItems.length;
  pageAll.indeterminate = pageSelectedCount > 0 && pageSelectedCount < pageItems.length;

  $("btn-select-50").disabled = !selectable || items.length === 0;
  $("btn-select-100").disabled = !selectable || items.length === 0;
  $("btn-select-all").disabled = !selectable || items.length === 0;
  $("btn-clear-select").disabled = !selectable || state.selected.size === 0;

  const batchBtn = $("btn-batch-unfollow");
  batchBtn.disabled = !selectable || state.selected.size === 0;
  batchBtn.textContent = state.selected.size > 0
    ? `批量取关（${numFmt.format(state.selected.size)}）`
    : "批量取关";
}

function render() {
  renderSettingsControls();
  renderFunnelAndHeader();
  renderTable();
}

async function toggleManualWhitelist(mid, uname) {
  if (!state.account) return;
  if (state.manualWhitelist.has(mid)) {
    state.manualWhitelist.delete(mid);
    addLog(`已将 ${uname}（UID ${mid}）移出手动白名单。`);
  } else {
    state.manualWhitelist.add(mid);
    state.selected.delete(mid);
    addLog(`已将 ${uname}（UID ${mid}）加入手动白名单，后续将跳过扫描与取关。`);
  }
  await storage.saveWhitelist(state.account.uid, state.manualWhitelist);
  render();
}

async function refreshConnection() {
  if (state.connecting || state.activeTask) return;
  state.connecting = true;
  render();
  try {
    state.settings = await storage.readSettings();
    state.snapshot = await storage.readSnapshot();
    const { account } = await connectToBili();
    const switched = state.account?.uid !== account.uid;
    state.account = account;
    state.manualWhitelist = await storage.readWhitelist(account.uid);
    state.history = await storage.readHistory(account.uid);
    if (switched) {
      state.selected.clear();
      state.page = 1;
      addLog(`已连接 B 站账号：${account.name}（UID ${account.uid}）。`);
    }
    if (state.notice?.level !== "danger") setNotice(null);
  } catch (error) {
    state.account = null;
    setNotice(error.message, error.kind === "tab" || error.kind === "account" ? "info" : "warning");
  } finally {
    state.connecting = false;
    state.lastConnectAt = Date.now();
    render();
  }
}

async function runExclusiveTask(mode, executor) {
  if (!state.account || state.connecting || state.activeTask) return;
  const expectedUid = state.account.uid;
  const controller = new AbortController();
  state.activeTask = { mode, controller };
  state.activePacer = null;
  state.detailStartPending = null;
  state.detailStartedAt = null;
  state.batchStartedAt = mode === "batch" ? Date.now() : null;
  state.pausedTimeMs = 0;
  state.currentPauseStartAt = null;
  state.restInfo = null;
  setNotice(null);
  render();

  try {
    await navigator.locks.request("bili-follow-cleaner-pro", { ifAvailable: true }, async lock => {
      if (!lock) {
        throw new BiliError("检测到另一个控制台标签页正在执行任务，请回到该页面操作以防请求翻倍。");
      }
      state.snapshot = await storage.readSnapshot();
      const { api, account } = await connectToBili(controller.signal);
      if (account.uid !== expectedUid) {
        state.account = account;
        throw new BiliError("B 站登录账号已切换，任务已取消。请确认当前账号后重试。", { kind: "account" });
      }
      await executor(api, controller.signal);
    });
  } catch (error) {
    if (error.name === "AbortError") {
      const msg = mode === "batch" ? "已手动停止批量取关，已处理的结果均已保存。" : "已暂停扫描，断点已保存，可随时继续。";
      setNotice(msg, "info");
      addLog(msg);
    } else if (error.kind === "hard_risk") {
      const nextMid = getNextPendingMid();
      const verifyUrl = nextMid ? `https://space.bilibili.com/${nextMid}` : "https://space.bilibili.com/";
      setNotice(error.message, "danger", true, verifyUrl);
    } else if (error.kind === "throttled") {
      setNotice(error.message, "warning");
    } else {
      if (["tab", "sleeping", "permission", "account"].includes(error.kind)) {
        state.account = null;
      }
      setNotice(error.message || "执行发生异常，请查看下方日志。", "warning");
      addLog(`异常：${error.message || error}`);
    }
    state.snapshot = await storage.readSnapshot().catch(() => state.snapshot);
    if (state.account) {
      state.history = await storage.readHistory(state.account.uid).catch(() => state.history);
    }
  } finally {
    state.activeTask = null;
    state.activePacer = null;
    state.detailStartPending = null;
    state.detailStartedAt = null;
    state.batchStartedAt = null;
    state.pausedTimeMs = 0;
    state.currentPauseStartAt = null;
    state.restInfo = null;
    state.lastConnectAt = Date.now();
    render();
  }
}

async function startScan(forceReset) {
  state.selected.clear();
  await runExclusiveTask("scan", async (api, signal) => {
    const existing = activeScan();
    if (forceReset || !existing || existing.phase === "done") {
      state.snapshot = await storage.resetSnapshot(state.account);
      addLog("开始新一轮四阶段漏斗扫描…");
    } else {
      addLog(`从断点续扫（当前阶段：${existing.phase}）…`);
    }
    render();

    const pacer = new RiskPacer(state.settings.preset, {
      onRest: info => {
        state.restInfo = info;
        if (info) {
          addLog(`批次防风控休息 ${Math.round(info.restMs / 1000)} 秒…`);
        }
        renderFunnelAndHeader();
      }
    });
    state.activePacer = pacer;

    const result = await scanWithAutoRecovery({
      api,
      snapshot: state.snapshot,
      settings: state.settings,
      manualWhitelist: state.manualWhitelist,
      pacer,
      signal,
      save: (scan, changed) => storage.saveSnapshot(scan, changed),
      onProgress: () => render(),
      onLog: addLog
    });

    if (result?.pausedBySessionLimit) {
      setNotice(
        `本轮已安全扫描 ${result.sessionChecked} 位疑似账号并自动暂停保护。你可以先处理已筛出的结果，稍后再点「继续扫描」。`,
        "info"
      );
    }
  });
}

function openUnfollowConfirm() {
  const scan = activeScan();
  if (!scan || !state.selected.size || !canSelectInCurrentView()) return;

  const chosenRows = [];
  for (const mid of state.selected) {
    const row = state.snapshot.rows.get(mid);
    if (row && isRowVisible(row)) chosenRows.push(row);
  }
  if (!chosenRows.length) return;

  const cancelledCnt = chosenRows.filter(r => r.cancelled).length;
  const emptyCnt = chosenRows.filter(r => !r.cancelled && r.status === "empty").length;
  const otherCnt = chosenRows.length - cancelledCnt - emptyCnt;

  state.pendingConfirmMids = chosenRows.map(r => r.mid);
  $("confirm-summary").textContent =
    `即将逐个取关 ${numFmt.format(chosenRows.length)} 位账号（含已注销 ${cancelledCnt} 位、无公开内容 ${emptyCnt} 位、停更/其他 ${otherCnt} 位）。`;

  const listEl = $("confirm-list");
  listEl.replaceChildren();
  for (const row of chosenRows.slice(0, 120)) {
    const label = row.cancelled ? "已注销" : row.status === "empty" ? "无公开内容" : `UID ${row.mid}`;
    listEl.append(el("li", "", `${row.uname}（${label}）`));
  }
  if (chosenRows.length > 120) {
    listEl.append(el("li", "", `… 等共 ${chosenRows.length} 位`));
  }
  $("btn-confirm-exec").textContent = `确认取关（${numFmt.format(chosenRows.length)}）`;
  const dlg = $("confirm-dialog");
  dlg.returnValue = "";
  dlg.showModal();
}

async function executeConfirmedUnfollow() {
  const mids = state.pendingConfirmMids;
  state.pendingConfirmMids = null;
  if (!mids || $("confirm-dialog").returnValue !== "confirm") return;

  state.selected.clear();
  await runExclusiveTask("batch", async (api, signal) => {
    const pacer = new RiskPacer(state.settings.preset, {
      onRest: info => {
        state.restInfo = info;
        if (info) {
          addLog(`批量取关防风控休息 ${Math.round(info.restMs / 1000)} 秒…`);
        }
        renderFunnelAndHeader();
      }
    });
    state.activePacer = pacer;

    const batch = await runBatchUnfollow({
      api,
      snapshot: state.snapshot,
      mids,
      settings: state.settings,
      manualWhitelist: state.manualWhitelist,
      pacer,
      signal,
      storage,
      onProgress: () => render(),
      onLog: addLog
    });

    state.history = await storage.readHistory(state.account.uid);
    setNotice(
      `本批取关完成：成功 ${batch.removed} 位，跳过 ${batch.skipped} 位。已保存至「已取关记录」支持随时重关。`,
      "info"
    );
  });
}

async function handleSingleUnfollow(mid, uname) {
  await runExclusiveTask("single", async (api, signal) => {
    const res = await unfollowSingleAccount({
      api,
      snapshot: state.snapshot,
      mid,
      settings: state.settings,
      manualWhitelist: state.manualWhitelist,
      signal,
      storage
    });
    if (res.removed) {
      state.selected.delete(mid);
      state.history = res.history;
      addLog(`已取关 ${uname}（UID ${mid}，${res.reason}）。`);
      setNotice(`已取关 ${uname}，可在「已取关记录」页随时重新关注。`, "info");
    } else {
      addLog(`跳过取关 ${uname}（UID ${mid}）：${res.skippedReason}`);
      setNotice(`未取关 ${uname}：${res.skippedReason}`, "warning");
    }
  });
}

async function handleRefollow(mid, uname) {
  await runExclusiveTask("batch", async (api, signal) => {
    state.history = await refollowFromHistory({
      api,
      snapshot: state.snapshot,
      mid,
      storage,
      signal
    });
    addLog(`已重新关注 ${uname}（UID ${mid}）。`);
    setNotice(`已重新关注 ${uname}。`, "info");
  });
}

function downloadText(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function exportRows(rows, format, prefix) {
  const scan = activeScan();
  if (!rows.length) {
    setNotice("当前没有可导出的关注数据。", "info");
    renderFunnelAndHeader();
    return;
  }
  const stamp = formatIsoDate(Date.now());
  if (format === "csv") {
    const csv = rowsToCsv(rows, getTagMap(scan));
    downloadText(`${prefix}-${stamp}.csv`, csv, "text/csv;charset=utf-8");
  } else {
    const json = rowsToJson(rows, { owner: state.account?.uid, ownerName: state.account?.name });
    downloadText(`${prefix}-${stamp}.json`, json, "application/json;charset=utf-8");
  }
  addLog(`已导出 ${rows.length} 条记录（${format.toUpperCase()}）。`);
}

// ---------------- Event Bindings ----------------
$("btn-primary-action").addEventListener("click", () => {
  if (state.activeTask) {
    state.activeTask.controller.abort();
    renderFunnelAndHeader();
  } else if (!state.account) {
    void refreshConnection();
  } else {
    void startScan(false);
  }
});

$("btn-restart").addEventListener("click", () => {
  if (window.confirm("确定丢弃当前扫描进度，重新全量扫描所有关注吗？（不会清空手动白名单和已取关历史）")) {
    void startScan(true);
  }
});

$("btn-account").addEventListener("click", () => {
  const url = state.account
    ? `https://space.bilibili.com/${state.account.uid}/relation/follow`
    : "https://www.bilibili.com/";
  void chrome.tabs.create({ url });
});

$("btn-toggle-settings").addEventListener("click", () => {
  state.settingsExpanded = !state.settingsExpanded;
  try {
    localStorage.setItem(SETTINGS_EXPANDED_KEY, state.settingsExpanded ? "1" : "0");
  } catch {
    // ignore storage quota errors
  }
  renderSettingsControls();
});

$("btn-dismiss-notice").addEventListener("click", () => {
  setNotice(null);
  renderFunnelAndHeader();
});

$("btn-export-csv").addEventListener("click", () => {
  const scan = activeScan();
  exportRows(scan ? [...state.snapshot.rows.values()] : [], "csv", "bilibili-follows-backup");
});

$("btn-export-json").addEventListener("click", () => {
  const scan = activeScan();
  exportRows(scan ? [...state.snapshot.rows.values()] : [], "json", "bilibili-follows-backup");
});

$("btn-export-selected").addEventListener("click", () => {
  const mids = state.pendingConfirmMids ?? [];
  const rows = mids.map(m => state.snapshot.rows.get(m)).filter(Boolean);
  exportRows(rows, "csv", "bilibili-unfollow-plan");
});

// Settings & threshold inputs
for (const btn of document.querySelectorAll("#days-pills .pill")) {
  btn.addEventListener("click", async () => {
    const scan = activeScan();
    if (state.activeTask || (scan && scan.phase !== "done")) return;
    const days = Number(btn.dataset.days);
    state.settings = await storage.saveSettings({ inactiveDays: days });
    state.selected.clear();
    clearInlineConfirm();
    state.page = 1;
    render();
  });
}

$("input-custom-days").addEventListener("change", async e => {
  const scan = activeScan();
  if (state.activeTask || (scan && scan.phase !== "done")) return;
  const val = Math.max(7, Math.min(3650, Math.round(Number(e.target.value) || 180)));
  state.settings = await storage.saveSettings({ inactiveDays: val });
  state.selected.clear();
  clearInlineConfirm();
  state.page = 1;
  render();
});

for (const card of document.querySelectorAll("#preset-options .option-card")) {
  card.addEventListener("click", async () => {
    if (state.activeTask) return;
    state.settings = await storage.saveSettings({ preset: card.dataset.preset });
    render();
  });
}

for (const card of document.querySelectorAll("#check-mode-options .option-card")) {
  card.addEventListener("click", async () => {
    const scan = activeScan();
    if (state.activeTask || (scan && scan.phase !== "done")) return;
    state.settings = await storage.saveSettings({ checkMode: card.dataset.checkMode });
    render();
  });
}

$("input-session-limit").addEventListener("change", async e => {
  const val = Math.max(0, Math.min(5000, Math.round(Number(e.target.value) || 0)));
  state.settings = await storage.saveSettings({ sessionScanLimit: val });
  render();
});

$("chk-feed-prune").addEventListener("change", async e => {
  state.settings = await storage.saveSettings({ enableFeedPrune: e.target.checked });
  render();
});

$("input-feed-pages").addEventListener("change", async e => {
  const val = Math.max(10, Math.min(300, Math.round(Number(e.target.value) || 80)));
  state.settings = await storage.saveSettings({ maxFeedPages: val });
  render();
});

$("chk-protect-mutual").addEventListener("change", async e => {
  state.settings = await storage.saveSettings({ protectMutual: e.target.checked });
  state.selected.clear();
  render();
});

$("chk-protect-special").addEventListener("change", async e => {
  state.settings = await storage.saveSettings({ protectSpecial: e.target.checked });
  state.selected.clear();
  render();
});

$("chk-verify-relation").addEventListener("change", async e => {
  state.settings = await storage.saveSettings({ verifyRelationBeforeUnfollow: e.target.checked });
  render();
});

// Tabs & Filters
for (const tab of document.querySelectorAll(".tabs-bar .tab")) {
  tab.addEventListener("click", () => {
    state.view = tab.dataset.view;
    state.selected.clear();
    clearInlineConfirm();
    state.page = 1;
    renderTable();
  });
}

$("input-search").addEventListener("input", e => {
  state.search = e.target.value;
  state.page = 1;
  renderTable();
});

$("select-group-filter").addEventListener("change", e => {
  state.groupFilter = e.target.value;
  state.selected.clear();
  state.page = 1;
  renderTable();
});

$("select-sort").addEventListener("change", e => {
  state.sortBy = e.target.value;
  state.page = 1;
  renderTable();
});

// Selection & Pagination
$("table-body").addEventListener("change", e => {
  const mid = e.target?.dataset?.mid;
  if (!mid || !canSelectInCurrentView()) return;
  if (e.target.checked) state.selected.add(mid);
  else state.selected.delete(mid);
  renderTable();
});

$("table-body").addEventListener("click", e => {
  if (e.target?.tagName === "INPUT") return;
  const cell = e.target?.closest?.("td.col-check");
  if (!cell || !canSelectInCurrentView()) return;
  const cb = cell.querySelector("input[type='checkbox'][data-mid]");
  if (!cb || cb.disabled) return;
  const mid = cb.dataset.mid;
  if (state.selected.has(mid)) state.selected.delete(mid);
  else state.selected.add(mid);
  renderTable();
});

$("chk-page-all").addEventListener("change", e => {
  if (!canSelectInCurrentView()) return;
  const scan = activeScan();
  const items = getFilteredItems(scan ? [...state.snapshot.rows.values()] : []);
  const pageItems = items.slice((state.page - 1) * PAGE_SIZE, state.page * PAGE_SIZE);
  for (const item of pageItems) {
    if (e.target.checked) state.selected.add(item.mid);
    else state.selected.delete(item.mid);
  }
  renderTable();
});

function selectFirstN(count) {
  if (!canSelectInCurrentView()) return;
  const scan = activeScan();
  const items = getFilteredItems(scan ? [...state.snapshot.rows.values()] : []);
  state.selected.clear();
  const limit = count === Infinity ? items.length : Math.min(count, items.length);
  for (let i = 0; i < limit; i++) {
    state.selected.add(items[i].mid);
  }
  renderTable();
}

$("btn-select-50").addEventListener("click", () => selectFirstN(50));
$("btn-select-100").addEventListener("click", () => selectFirstN(100));
$("btn-select-all").addEventListener("click", () => selectFirstN(Infinity));
$("btn-clear-select").addEventListener("click", () => {
  state.selected.clear();
  renderTable();
});

$("btn-batch-unfollow").addEventListener("click", openUnfollowConfirm);
$("confirm-dialog").addEventListener("close", () => {
  void executeConfirmedUnfollow();
});

$("btn-prev-page").addEventListener("click", () => {
  state.page = Math.max(1, state.page - 1);
  renderTable();
});

$("btn-next-page").addEventListener("click", () => {
  state.page += 1;
  renderTable();
});

$("btn-clear-logs").addEventListener("click", () => {
  state.logs = [];
  $("log-box").textContent = "";
});

window.addEventListener("focus", () => {
  if (Date.now() - state.lastConnectAt >= 2500) {
    void refreshConnection();
  }
});

// Boot
addLog("控制台已就绪。建议先保持 B 站网页处于登录状态。");
void refreshConnection();
