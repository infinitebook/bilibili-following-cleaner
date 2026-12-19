import { normalizeMid } from "./bilibili.mjs";
import { BiliError, THROTTLE_BACKOFF_MS, waitUntilTimestamp } from "./risk.mjs";

export const DAY_MS = 86_400_000;

const IGNORED_DYNAMIC_TYPES = new Set([
  "DYNAMIC_TYPE_NONE",
  "DYNAMIC_TYPE_LIVE",
  "DYNAMIC_TYPE_LIVE_RCMD",
  "DYNAMIC_TYPE_AD",
  "DYNAMIC_TYPE_RECOMMEND"
]);

export function isCancelledAccount(entry) {
  const uname = typeof entry?.uname === "string" ? entry.uname.trim() : "";
  const face = typeof entry?.face === "string" ? entry.face : "";
  if (uname === "账号已注销") return true;
  if (uname === "" && /member\/noface\.jpg/i.test(face)) return true;
  return false;
}

export function getProtectionReason(row, settings, manualWhitelist = new Set()) {
  if (!row) return "";
  if (manualWhitelist.has(row.mid)) return "手动白名单";
  if (settings.protectMutual && row.attribute === 6) return "互关保护";
  if (settings.protectSpecial && row.special === 1) return "特别关注";
  if (Array.isArray(settings.protectedTagIds) && settings.protectedTagIds.length > 0) {
    const protectedSet = new Set(settings.protectedTagIds);
    if ((row.tagIds ?? []).some(id => protectedSet.has(id))) {
      return "分组保护";
    }
  }
  return "";
}

export function daysInactive(row, now = Date.now()) {
  if (!Number.isFinite(row?.lastActiveAt) || row.lastActiveAt <= 0) return null;
  return Math.max(0, Math.floor((now - row.lastActiveAt) / DAY_MS));
}

export function isRowVisible(row) {
  return Boolean(row) && row.removal !== "removed" && row.removal !== "gone";
}

export function classifyRowBucket(row, settings, manualWhitelist = new Set(), now = Date.now()) {
  if (!isRowVisible(row)) return "removed";
  if (row.cancelled) return "cancelled";
  if (getProtectionReason(row, settings, manualWhitelist)) return "protected";

  const inactive = daysInactive(row, now);
  if (inactive !== null && inactive < settings.inactiveDays) return "active";
  if (inactive !== null && inactive >= settings.inactiveDays && (row.status === "checked" || row.status === "active_pruned")) {
    return "inactive";
  }
  if (row.status === "empty") return "empty";
  if (row.status === "unknown") return "unknown";
  return "pending";
}

function parseEpochMs(epochSeconds, maxAllowedMs) {
  const num = Number(epochSeconds);
  if (!Number.isFinite(num) || num <= 0) return null;
  const ms = num * 1000;
  return ms <= maxAllowedMs ? ms : null;
}

function normalizeFollowRow(entry, scanId, ownerUid) {
  const mid = normalizeMid(entry?.mid);
  if (!mid || mid === ownerUid) return null;
  const uname = typeof entry?.uname === "string" ? entry.uname.trim().slice(0, 120) : "";
  const face = typeof entry?.face === "string" ? entry.face.slice(0, 300) : "";
  const cancelled = isCancelledAccount({ uname, face });
  return {
    scanId,
    mid,
    uname: uname || (cancelled ? "账号已注销" : `UID ${mid}`),
    face,
    sign: typeof entry?.sign === "string" ? entry.sign.trim().slice(0, 120) : "",
    attribute: [2, 6].includes(entry?.attribute) ? entry.attribute : null,
    special: entry?.special === 1 ? 1 : 0,
    tagIds: Array.isArray(entry?.tag) ? entry.tag.filter(Number.isInteger) : [],
    mtime: Number.isFinite(Number(entry?.mtime)) && Number(entry?.mtime) > 0 ? Number(entry.mtime) : 0,
    cancelled,
    status: cancelled ? "cancelled" : "pending",
    lastActiveAt: null,
    activeSource: "",
    checkedAt: null,
    removal: null
  };
}

async function readVideosActivity(api, mid, signal, now) {
  try {
    const data = await api.getVideos(mid, signal);
    const total = Number(data?.total);
    const archives = data?.archives;
    if (total === 0 && (!Array.isArray(archives) || archives.length === 0)) {
      return { latest: null, incomplete: false };
    }
    if (!Array.isArray(archives)) return { latest: null, incomplete: true };
    if (archives.length === 0) return { latest: null, incomplete: total !== 0 };

    let latest = null;
    let incomplete = false;
    const maxAllowed = now() + 5 * 60_000;
    for (const item of archives) {
      const ts = parseEpochMs(item?.published, maxAllowed);
      if (ts) {
        if (!latest || ts > latest.lastAt) {
          latest = { lastAt: ts, source: "视频投稿" };
        }
      } else {
        incomplete = true;
      }
    }
    return { latest, incomplete };
  } catch (error) {
    if (error.kind === "unavailable") {
      return { latest: null, incomplete: true, unavailable: true };
    }
    throw error;
  }
}

async function readSpaceDynamicsActivity(api, mid, signal, now, activeCutoffMs) {
  let latest = null;
  let incomplete = false;
  let offset = "";
  const maxAllowed = now() + 5 * 60_000;

  try {
    for (let page = 0; page < 3; page++) {
      signal?.throwIfAborted();
      const data = await api.getSpaceDynamics(mid, offset, signal);
      if (data?.hasMore !== true && data?.hasMore !== false) {
        return { latest, incomplete: true };
      }
      const items = Array.isArray(data.items) ? data.items : data.hasMore === false ? [] : null;
      if (!items) return { latest, incomplete: true };

      let foundNonPinnedDated = false;
      for (const entry of items) {
        if (IGNORED_DYNAMIC_TYPES.has(entry?.type)) continue;
        const author = normalizeMid(entry?.mid);
        if (author && author !== mid) continue;
        const ts = parseEpochMs(entry?.published, maxAllowed);
        if (!author || !ts || typeof entry.type !== "string" || entry.visible === false) {
          incomplete = true;
          continue;
        }
        const source = entry.type === "DYNAMIC_TYPE_AV" ? "视频投稿" : "空间动态";
        if (!latest || ts > latest.lastAt) {
          latest = { lastAt: ts, source };
        }
        if (!entry.pinned) foundNonPinnedDated = true;
      }

      if ((latest && latest.lastAt >= activeCutoffMs) || foundNonPinnedDated || !data.hasMore) {
        return { latest, incomplete };
      }
      if (!data.offset || data.offset === offset) break;
      offset = data.offset;
    }
    return { latest, incomplete: true };
  } catch (error) {
    if (error.kind === "unavailable") {
      return { latest: null, incomplete: true, unavailable: true };
    }
    throw error;
  }
}

/**
 * Low-risk-first per-account check:
 * 1) Always checks low-risk video endpoint first.
 * 2) If video proves account is active (or checkMode === "videos_only"), skips high-risk space dynamic API completely!
 */
export async function checkSingleAccount(api, row, { settings, pacer, signal, now = Date.now }) {
  const activeCutoffMs = now() - settings.inactiveDays * DAY_MS;
  const existing = row.lastActiveAt ? { lastAt: row.lastActiveAt, source: row.activeSource || "综合动态流" } : null;

  const videoRes = await readVideosActivity(api, row.mid, signal, now);
  let best = existing;
  if (videoRes.latest && (!best || videoRes.latest.lastAt > best.lastAt)) {
    best = videoRes.latest;
  }

  // Short-circuit: already proven active within threshold OR user chose videos-only mode.
  if ((best && best.lastAt >= activeCutoffMs) || settings.checkMode === "videos_only") {
    const checkedAt = now();
    if (best) {
      return { status: "checked", lastActiveAt: best.lastAt, activeSource: best.source, checkedAt };
    }
    if (videoRes.incomplete) {
      return { status: "unknown", lastActiveAt: null, activeSource: "", checkedAt };
    }
    return { status: "empty", lastActiveAt: null, activeSource: "", checkedAt };
  }

  // Need to verify space dynamics as fallback (handles non-video / text / repost UP accounts).
  await pacer.pace("read", signal);
  const dynRes = await readSpaceDynamicsActivity(api, row.mid, signal, now, activeCutoffMs);
  if (dynRes.latest && (!best || dynRes.latest.lastAt > best.lastAt)) {
    best = dynRes.latest;
  }

  const checkedAt = now();
  if (best) {
    return { status: "checked", lastActiveAt: best.lastAt, activeSource: best.source, checkedAt };
  }
  if (videoRes.incomplete && dynRes.incomplete) {
    return { status: "unknown", lastActiveAt: null, activeSource: "", checkedAt };
  }
  if (!videoRes.incomplete && !dynRes.incomplete) {
    return { status: "empty", lastActiveAt: null, activeSource: "", checkedAt };
  }
  return { status: "unknown", lastActiveAt: null, activeSource: "", checkedAt };
}

export async function runScanFunnel({
  api,
  snapshot,
  settings,
  manualWhitelist = new Set(),
  pacer,
  signal,
  save,
  sessionCounter = { checked: 0 },
  onProgress = () => {},
  onLog = () => {},
  now = Date.now
}) {
  const { scan, rows } = snapshot;

  // Record the criteria locked in for this scan pass so post-scan threshold changes can detect potential inaccuracy.
  if (!Number.isFinite(scan.scannedInactiveDays)) {
    scan.scannedInactiveDays = settings.inactiveDays;
    scan.scannedCheckMode = settings.checkMode;
    await save(scan);
  }

  // ---------------- Stage 1: Pull followings list & tag metadata ----------------
  if (scan.phase === "list") {
    if (!Array.isArray(scan.tags) || scan.tags.length === 0) {
      try {
        const tags = await api.getTags(signal);
        if (Array.isArray(tags)) {
          scan.tags = tags;
          await save(scan);
          onLog(`已读取 ${tags.length} 个关注分组。`);
        }
      } catch (error) {
        if (error.kind === "hard_risk" || error.kind === "account" || error.name === "AbortError") {
          throw error;
        }
        onLog(`读取关注分组失败（忽略并继续）：${error.message}`);
      }
    }

    while (scan.phase === "list") {
      signal?.throwIfAborted();
      const pageData = await api.getFollows(scan.listPage, signal);
      if (!Number.isSafeInteger(pageData?.total) || pageData.total < 0) {
        throw new BiliError("B 站关注列表返回结构异常，无法继续读取。", { kind: "service" });
      }

      const added = [];
      for (const item of pageData.list ?? []) {
        const row = normalizeFollowRow(item, scan.id, scan.owner);
        if (!row || rows.has(row.mid)) continue;
        rows.set(row.mid, row);
        added.push(row);
      }

      scan.totalReported = pageData.total;
      scan.listPage += 1;
      await save(scan, added);
      onProgress();

      const reachedEnd = rows.size >= scan.totalReported || (pageData.list?.length ?? 0) === 0 || added.length === 0;
      if (reachedEnd) {
        // Fallback: if API paginated fewer than totalReported, supplement via per-tag endpoint!
        if (rows.size < scan.totalReported && !scan.tagSupplementDone && scan.tags.length > 0) {
          onLog(`主列表读到 ${rows.size}/${scan.totalReported} 人，尝试按关注分组补充遗漏账号…`);
          for (const tag of scan.tags) {
            if (!tag.count || tag.count <= 0) continue;
            let tagPage = 1;
            const maxTagPages = Math.ceil(tag.count / 50) + 1;
            while (tagPage <= maxTagPages) {
              signal?.throwIfAborted();
              await pacer.pace("list", signal);
              let tagData;
              try {
                tagData = await api.getTagFollows(tag.tagId, tagPage, signal);
              } catch (error) {
                if (error.kind === "hard_risk" || error.kind === "account" || error.name === "AbortError") {
                  throw error;
                }
                break;
              }
              const list = tagData?.list ?? [];
              if (!list.length) break;
              const supplemented = [];
              for (const item of list) {
                const row = normalizeFollowRow(item, scan.id, scan.owner);
                if (!row) continue;
                if (!rows.has(row.mid)) {
                  if (!row.tagIds.includes(tag.tagId) && tag.tagId !== 0) {
                    row.tagIds.push(tag.tagId);
                  }
                  rows.set(row.mid, row);
                  supplemented.push(row);
                }
              }
              if (supplemented.length) {
                await save(scan, supplemented);
                onProgress();
              }
              if (list.length < 50) break;
              tagPage += 1;
            }
          }
          scan.tagSupplementDone = true;
        }

        scan.listComplete = rows.size >= scan.totalReported;
        scan.phase = "prefilter";
        await save(scan);
        onLog(`阶段 1 完成：共拉取 ${rows.size} 位关注（B 站报告 ${scan.totalReported} 位）。`);
        onProgress();
        break;
      }

      await pacer.pace("list", signal);
    }
  }

  // ---------------- Stage 2: Zero-request local prefilter ----------------
  if (scan.phase === "prefilter") {
    const changed = [];
    let cancelledCount = 0;
    let protectedCount = 0;
    const stamp = now();

    for (const row of rows.values()) {
      if (isCancelledAccount(row)) {
        if (!row.cancelled || row.status !== "cancelled") {
          row.cancelled = true;
          row.status = "cancelled";
          row.checkedAt = stamp;
          changed.push(row);
        }
        cancelledCount += 1;
      } else if (getProtectionReason(row, settings, manualWhitelist)) {
        protectedCount += 1;
      }
    }

    scan.savedSpaceRequests = cancelledCount + protectedCount;
    scan.phase = settings.enableFeedPrune ? "prune" : "detail";
    await save(scan, changed);
    onLog(
      `阶段 2 零请求初筛完成：直接识别 ${cancelledCount} 位「账号已注销」、${protectedCount} 位白名单保护对象，直接省去 ${scan.savedSpaceRequests} 次高危空间查询。`
    );
    onProgress();
  }

  // ---------------- Stage 3: Global dynamic feed reverse pruning ----------------
  if (scan.phase === "prune") {
    const activeCutoffMs = now() - settings.inactiveDays * DAY_MS;
    const maxPages = Math.max(0, Number(settings.maxFeedPages) || 0);

    // 3a. Portal quick check (1 low-risk request for has_update + live users)
    if (scan.feedPage === 1 && !scan.feedOffset) {
      try {
        const portal = await api.getPortal(signal);
        const touched = [];
        const stamp = now();
        const activeMids = new Set();
        for (const item of portal?.upList ?? []) {
          if (item?.hasUpdate) {
            const m = normalizeMid(item.mid);
            if (m) activeMids.add(m);
          }
        }
        for (const item of portal?.liveUsers ?? []) {
          const m = normalizeMid(item.mid);
          if (m) activeMids.add(m);
        }
        for (const mid of activeMids) {
          const row = rows.get(mid);
          if (!row || row.cancelled) continue;
          if (!row.lastActiveAt || stamp > row.lastActiveAt) {
            row.lastActiveAt = stamp;
            row.activeSource = "动态更新/直播";
            row.status = "active_pruned";
            row.checkedAt = stamp;
            touched.push(row);
          }
        }
        if (touched.length) {
          await save(scan, touched);
          onLog(`动态页 Portal 快速剪枝：直接确认 ${touched.length} 位活跃 UP 主。`);
          onProgress();
        }
      } catch (error) {
        if (error.kind === "hard_risk" || error.kind === "account" || error.name === "AbortError") {
          throw error;
        }
        onLog(`动态 Portal 跳过（${error.message}），继续综合动态流剪枝。`);
      }
    }

    // 3b. Reverse-prune via user's own feed/all timeline
    let stopReason = "";
    const maxAllowed = now() + 5 * 60_000;
    while (scan.feedPagesRead < maxPages) {
      signal?.throwIfAborted();
      let feed;
      try {
        feed = await api.getFeedAll(scan.feedOffset, scan.feedPage, signal);
      } catch (error) {
        if (error.kind === "hard_risk" || error.kind === "account" || error.name === "AbortError") {
          throw error;
        }
        stopReason = `动态流提前结束（${error.message}），保留已剪枝结果并进入细筛`;
        break;
      }

      const items = feed?.items ?? [];
      const touched = [];
      let oldestTsOnPage = Infinity;

      for (const item of items) {
        if (IGNORED_DYNAMIC_TYPES.has(item?.type) || item?.visible === false) continue;
        const mid = normalizeMid(item?.mid);
        const ts = parseEpochMs(item?.published, maxAllowed);
        if (ts && ts < oldestTsOnPage) oldestTsOnPage = ts;
        if (!mid || !ts) continue;

        const row = rows.get(mid);
        if (!row || row.cancelled) continue;
        if (!row.lastActiveAt || ts > row.lastActiveAt) {
          row.lastActiveAt = ts;
          row.activeSource = item.type === "DYNAMIC_TYPE_AV" ? "动态流·视频" : "动态流·动态";
          if (ts >= activeCutoffMs && row.status === "pending") {
            row.status = "active_pruned";
            row.checkedAt = now();
          }
          touched.push(row);
        }
      }

      scan.feedPagesRead += 1;
      scan.feedPage += 1;
      scan.feedOffset = feed?.offset ?? "";

      // Recompute pruned count accurately
      let prunedCount = 0;
      for (const r of rows.values()) {
        if (r.status === "active_pruned") prunedCount += 1;
      }
      scan.feedPrunedCount = prunedCount;
      await save(scan, touched);
      onProgress();

      if (!feed?.hasMore || !scan.feedOffset || items.length === 0) {
        stopReason = "综合动态流已翻到底部";
        break;
      }
      if (oldestTsOnPage !== Infinity && oldestTsOnPage < activeCutoffMs) {
        stopReason = `动态流时间已早于 ${settings.inactiveDays} 天门槛，提前完成反向剪枝`;
        break;
      }

      await pacer.pace("feed", signal);
    }

    let cancelledAndProtected = 0;
    let prunedCount = 0;
    for (const r of rows.values()) {
      if (r.cancelled || getProtectionReason(r, settings, manualWhitelist)) cancelledAndProtected += 1;
      else if (r.status === "active_pruned") prunedCount += 1;
    }
    scan.feedPrunedCount = prunedCount;
    scan.savedSpaceRequests = cancelledAndProtected + prunedCount;
    scan.feedDone = true;
    scan.phase = "detail";
    await save(scan);
    onLog(
      `阶段 3 动态流反向剪枝完成（共翻 ${scan.feedPagesRead} 页，${stopReason || "达到页数上限"}）：成功排除 ${prunedCount} 位活跃 UP 主，累计已省去 ${scan.savedSpaceRequests} 次高危空间查询！`
    );
    onProgress();
  }

  // ---------------- Stage 4: Slow, low-risk-first check for remaining suspects ----------------
  if (scan.phase === "detail") {
    const candidates = [];
    for (const row of rows.values()) {
      if (!isRowVisible(row)) continue;
      if (row.cancelled) continue;
      if (getProtectionReason(row, settings, manualWhitelist)) continue;
      // Skip already completed rows (including active_pruned that are still within inactiveDays)
      if (row.status === "active_pruned") {
        const inactive = daysInactive(row, now());
        if (inactive !== null && inactive < settings.inactiveDays) continue;
      } else if (row.status !== "pending") {
        continue;
      }
      candidates.push(row);
    }

    // Prioritize oldest-followed accounts first (mtime ascending; 0 at end).
    candidates.sort((a, b) => {
      const ma = a.mtime > 0 ? a.mtime : Number.MAX_SAFE_INTEGER;
      const mb = b.mtime > 0 ? b.mtime : Number.MAX_SAFE_INTEGER;
      return ma - mb;
    });

    const sessionLimit = Number(settings.sessionScanLimit) || 0;
    onLog(`阶段 4 疑似死号细筛启动：待查 ${candidates.length} 位（按关注时间从最早开始${sessionLimit > 0 ? `，本轮上限 ${sessionLimit} 位` : ""}）。`);

    for (const row of candidates) {
      signal?.throwIfAborted();
      if (sessionLimit > 0 && sessionCounter.checked >= sessionLimit) {
        onLog(`已达到本轮安全配额上限（${sessionLimit} 位），自动暂停以保护账号。可稍后点「继续扫描」从断点续扫。`);
        return { pausedBySessionLimit: true, sessionChecked: sessionCounter.checked };
      }

      await pacer.pace("read", signal);
      const outcome = await checkSingleAccount(api, row, { settings, pacer, signal, now });
      row.status = outcome.status;
      row.lastActiveAt = outcome.lastActiveAt;
      row.activeSource = outcome.activeSource;
      row.checkedAt = outcome.checkedAt;
      sessionCounter.checked += 1;

      await save(scan, [row]);
      onProgress();
    }

    scan.phase = "done";
    scan.finishedAt = now();
    await save(scan);
    onLog(`全部扫描完成！共处理 ${rows.size} 位关注，累计省去 ${scan.savedSpaceRequests} 次高危空间查询。`);
    onProgress();
  }

  return { pausedBySessionLimit: false, sessionChecked: sessionCounter.checked };
}

export async function scanWithAutoRecovery({
  api,
  snapshot,
  settings,
  manualWhitelist,
  pacer,
  signal,
  save,
  waitUntil = waitUntilTimestamp,
  onProgress = () => {},
  onLog = () => {},
  now = Date.now
}) {
  const { scan } = snapshot;
  let throttleAttempts = 0;
  const sessionCounter = { checked: 0 };

  while (true) {
    if (scan.cooldownUntil && scan.cooldownUntil > now()) {
      onLog(`处于限流冷却中，等待至 ${new Date(scan.cooldownUntil).toLocaleTimeString("zh-CN", { hour12: false })} 后自动续扫…`);
      await waitUntil(scan.cooldownUntil, signal, now);
      signal?.throwIfAborted();
      scan.cooldownUntil = null;
      await save(scan);
      pacer.slowDown();
      onProgress();

      const account = await api.identify(signal);
      if (account.uid !== scan.owner) {
        throw new BiliError("冷却恢复时检测到 B 站已切换账号，请切回原账号后再继续。", { kind: "account" });
      }
    }

    try {
      scan.lastError = null;
      const result = await runScanFunnel({
        api,
        snapshot,
        settings,
        manualWhitelist,
        pacer,
        signal,
        save,
        sessionCounter,
        onProgress: () => {
          throttleAttempts = 0;
          onProgress();
        },
        onLog,
        now
      });
      return result;
    } catch (error) {
      if (error.name === "AbortError") throw error;

      // Hard risk (-352 / 412 / v_voucher): circuit-break immediately, never brute retry!
      if (error.kind === "hard_risk") {
        scan.lastError = { kind: "hard_risk", message: error.message, at: now() };
        await save(scan);
        onLog(`【风控熔断】${error.message}`);
        onProgress();
        throw error;
      }

      // Soft rate limit (429 / -799 / -509): exponential backoff and auto-resume.
      if (error.kind === "throttled") {
        const backoff = THROTTLE_BACKOFF_MS[throttleAttempts];
        if (backoff === undefined) {
          if (error.retryAt && error.retryAt > now()) {
            scan.cooldownUntil = error.retryAt;
          }
          scan.lastError = { kind: "throttled", message: "连续 3 次限流未恢复，已暂停并保存断点。", at: now() };
          await save(scan);
          onLog("连续 3 次退避后 B 站仍在限流，已保存进度并暂停，建议 15~30 分钟后继续。");
          onProgress();
          throw new BiliError("B 站持续限流，已保存进度并自动暂停。建议稍后再点「继续扫描」。", {
            kind: "throttled",
            retryAt: scan.cooldownUntil
          });
        }

        throttleAttempts += 1;
        scan.cooldownUntil = Math.max(now() + backoff, error.retryAt ?? 0);
        await save(scan);
        onLog(`触发软限流（第 ${throttleAttempts}/3 次），自动降速并冷却 ${Math.round((scan.cooldownUntil - now()) / 1000)} 秒后续扫…`);
        onProgress();
        continue;
      }

      scan.lastError = { kind: error.kind ?? "service", message: error.message, at: now() };
      await save(scan);
      onProgress();
      throw error;
    }
  }
}
