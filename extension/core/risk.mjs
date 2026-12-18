export const THROTTLE_BACKOFF_MS = [60_000, 180_000, 600_000];

export const RISK_PRESETS = {
  conservative: {
    id: "conservative",
    label: "保守安全（推荐 5000 关注）",
    listDelayMinMs: 450,
    listDelayMaxMs: 850,
    feedDelayMinMs: 650,
    feedDelayMaxMs: 1200,
    readMinMs: 1800,
    readMaxMs: 3500,
    readBatchSize: 25,
    readRestMinMs: 15_000,
    readRestMaxMs: 30_000,
    unfollowMinMs: 2500,
    unfollowMaxMs: 4500,
    unfollowBatchSize: 20,
    unfollowRestMinMs: 15_000,
    unfollowRestMaxMs: 25_000,
    sessionScanLimit: 400
  },
  balanced: {
    id: "balanced",
    label: "均衡模式",
    listDelayMinMs: 300,
    listDelayMaxMs: 600,
    feedDelayMinMs: 500,
    feedDelayMaxMs: 900,
    readMinMs: 1000,
    readMaxMs: 2200,
    readBatchSize: 35,
    readRestMinMs: 8000,
    readRestMaxMs: 15_000,
    unfollowMinMs: 1800,
    unfollowMaxMs: 3200,
    unfollowBatchSize: 25,
    unfollowRestMinMs: 10_000,
    unfollowRestMaxMs: 18_000,
    sessionScanLimit: 800
  },
  fast: {
    id: "fast",
    label: "快速模式（慎用于大批量）",
    listDelayMinMs: 220,
    listDelayMaxMs: 420,
    feedDelayMinMs: 350,
    feedDelayMaxMs: 650,
    readMinMs: 600,
    readMaxMs: 1200,
    readBatchSize: 40,
    readRestMinMs: 5000,
    readRestMaxMs: 8000,
    unfollowMinMs: 1200,
    unfollowMaxMs: 2000,
    unfollowBatchSize: 30,
    unfollowRestMinMs: 6000,
    unfollowRestMaxMs: 10_000,
    sessionScanLimit: 0
  }
};

export const HARD_RISK_CODES = new Set([-352, -401, -412, -688, 22014]);
export const THROTTLE_CODES = new Set([-509, -799, 429, 4128002]);
export const UNAVAILABLE_ACTIVITY_CODES = new Set([404, -404, -403, 4101142, 4101152, 4800021]);

export class BiliError extends Error {
  constructor(message, { kind = "service", code = null, httpStatus = null, retryAt = null, vVoucher = null } = {}) {
    super(message);
    this.name = "BiliError";
    this.kind = kind;
    this.code = code;
    this.httpStatus = httpStatus;
    this.retryAt = retryAt;
    this.vVoucher = vVoucher;
  }
}

/**
 * Triangular-distributed jitter in [min, max] feels closer to human pacing than uniform or fixed timers.
 */
export function triangularRandom(min, max, rng = Math.random) {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  if (hi <= lo) return Math.round(lo);
  const u = (rng() + rng()) / 2;
  return Math.round(lo + u * (hi - lo));
}

export function parseRetryAfter(header, now = Date.now()) {
  if (typeof header !== "string" || !header.trim()) return null;
  const value = header.trim();
  if (/^\d+$/.test(value)) {
    const ms = Number(value) * 1000;
    return Number.isSafeInteger(now + ms) ? now + ms : null;
  }
  if (/^(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)/i.test(value)) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed <= 8.64e15) {
      return Math.max(now, parsed);
    }
  }
  return null;
}

export function waitWithAbort(ms, signal) {
  if (!(ms > 0)) {
    signal?.throwIfAborted();
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, Math.min(ms, 2_147_483_647));
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function waitUntilTimestamp(timestamp, signal, now = Date.now) {
  while (true) {
    signal?.throwIfAborted();
    const remaining = timestamp - now();
    if (!(remaining > 0)) return;
    await waitWithAbort(Math.min(remaining, 30_000), signal);
  }
}

export function classifyApiResponse(reply, operation, now = Date.now()) {
  if (!reply || reply.problem === "tab") {
    throw new BiliError("请保留已登录的 B 站网页，再回到控制台继续。", { kind: "tab" });
  }
  if (reply.problem === "account") {
    throw new BiliError("当前 B 站登录账号与扫描账号不一致，请切回原账号或重新扫描。", { kind: "account" });
  }
  if (reply.problem === "login" || reply.status === 401 || [-101, -111].includes(reply.code)) {
    throw new BiliError("B 站登录状态已失效，请先在 B 站网页重新登录。", {
      kind: "account",
      code: reply.code ?? null,
      httpStatus: reply.status ?? null
    });
  }
  if (reply.problem === "network") {
    throw new BiliError("连接 B 站超时或网络异常，请检查 B 站页面能否正常访问后继续。", { kind: "network" });
  }

  const code = Number.isInteger(reply.code) && reply.code !== 0 ? reply.code : null;
  const httpStatus = Number.isInteger(reply.status) ? reply.status : null;
  const tag = code !== null ? `（code ${code}）` : httpStatus >= 400 ? `（HTTP ${httpStatus}）` : "";
  const message = typeof reply.message === "string" ? reply.message : "";
  const vVoucher = reply.vVoucher ?? null;

  if (
    reply.problem === "hard_risk" ||
    vVoucher ||
    [403, 412].includes(httpStatus) ||
    HARD_RISK_CODES.has(code) ||
    /风控|验证码|安全验证|安全校验|安全风险|访问被拦截/.test(message)
  ) {
    throw new BiliError(
      `触发 B 站风控校验${tag}，已立即熔断并保存进度。请先在 B 站打开任意 UP 主空间过一下验证，再回来点击「继续扫描」。`,
      { kind: "hard_risk", code, httpStatus, vVoucher }
    );
  }

  const retryAt = parseRetryAfter(reply.retryAfter, now);
  if (
    httpStatus === 429 ||
    THROTTLE_CODES.has(code) ||
    /(?:请求|访问)(?:过于|过|太)频繁|请求过多|频率限制/.test(message) ||
    (httpStatus === 503 && retryAt !== null)
  ) {
    throw new BiliError(`B 站暂时限制了请求频率${tag}，将自动冷却后继续。`, {
      kind: "throttled",
      code,
      httpStatus,
      retryAt
    });
  }

  if (
    ["spaceDynamic", "videos"].includes(operation) &&
    UNAVAILABLE_ACTIVITY_CODES.has(code ?? httpStatus)
  ) {
    throw new BiliError("该账号未公开动态或投稿记录。", {
      kind: "unavailable",
      code,
      httpStatus
    });
  }

  if (reply.code !== 0) {
    const detail = message && message !== "0" ? message.slice(0, 120) : "返回了异常响应";
    throw new BiliError(`B 站接口异常：${detail}${tag}`, {
      kind: "service",
      code,
      httpStatus
    });
  }

  return reply.data;
}

export function getRiskPreset(presetId) {
  return RISK_PRESETS[presetId] ?? RISK_PRESETS.conservative;
}

export function estimatePacedDuration(
  calls,
  {
    minDelayMs = 0,
    maxDelayMs = 0,
    batchSize = 0,
    restMinMs = 0,
    restMaxMs = 0,
    scale = 1,
    avgRttMs = 260,
    spread = 0.1
  } = {}
) {
  const count = Math.max(0, Number(calls) || 0);
  if (count <= 0) return { meanMs: 0, minMs: 0, maxMs: 0 };

  const factor = Math.max(1, Number(scale) || 1);
  const meanDelay = ((minDelayMs + maxDelayMs) / 2) * factor + avgRttMs;
  const meanRest = ((restMinMs + restMaxMs) / 2) * factor + avgRttMs;
  const rests = batchSize > 0 ? Math.floor(count / batchSize) : 0;
  const regular = Math.max(0, count - rests);

  const meanMs = Math.round(regular * meanDelay + rests * meanRest);
  const band = Math.max(0, Number(spread) || 0);
  const minMs = Math.round(meanMs * (1 - band));
  const maxMs = Math.round(meanMs * (1 + band));
  return { meanMs, minMs: Math.max(0, minMs), maxMs: Math.max(minMs, maxMs) };
}

function estimateCalibratedMean(
  remainingItems,
  observed,
  { minDelayMs, maxDelayMs, batchSize = 0, restMinMs = 0, restMaxMs = 0, scale = 1, avgRttMs = 260, maxCallsPerItem = 2.2 }
) {
  const completed = Math.floor(Number(observed?.completedCount) || 0);
  const activeMs = Number(observed?.activeElapsedMs) || 0;
  if (completed < 10 || !(activeMs > 0) || !(remainingItems > 0)) return null;

  const factor = Math.max(1, Number(scale) || 1);
  const meanRegularDelay = ((minDelayMs + maxDelayMs) / 2) * factor;
  const meanSingleActive = meanRegularDelay + avgRttMs;
  const observedPerItem = activeMs / completed;

  // Infer actual average API calls per item so future batch rests are accounted for accurately.
  const estCallsPerItem = Math.max(1, Math.min(maxCallsPerItem, observedPerItem / Math.max(1, meanSingleActive)));
  const futureCalls = remainingItems * estCallsPerItem;
  const futureRests = batchSize > 0 ? Math.floor(futureCalls / batchSize) : 0;
  const meanRestDelay = ((restMinMs + restMaxMs) / 2) * factor;
  const extraRestMs = futureRests * Math.max(0, meanRestDelay - meanRegularDelay);

  return Math.round(remainingItems * observedPerItem + extraRestMs);
}

export function estimateTaskEta({
  mode = "scan",
  phase = "detail",
  remainingItems = 0,
  totalPending = remainingItems,
  settings = {},
  slowdownFactor = 1,
  restRemainingMs = 0,
  cooldownRemainingMs = 0,
  observed = null
} = {}) {
  const p = getRiskPreset(settings?.preset);
  const scale = Math.max(1, Number(slowdownFactor) || 1);
  const extraWait = Math.max(0, Number(restRemainingMs) || 0) + Math.max(0, Number(cooldownRemainingMs) || 0);
  const count = Math.max(0, Math.floor(Number(remainingItems) || 0));
  const totalCount = Math.max(count, Math.floor(Number(totalPending) || 0));
  const completedCount = Math.floor(Number(observed?.completedCount) || 0);
  const isCalibrated = completedCount >= 10 && (Number(observed?.activeElapsedMs) || 0) > 0;
  const blendWeight = isCalibrated ? Math.min(1, (completedCount - 9) / 16) : 0;

  if (mode === "batch") {
    if (count === 0) return { minMs: extraWait, maxMs: extraWait, calibrated: false, label: "本批取关预计" };
    const extraRelRtt = settings?.verifyRelationBeforeUnfollow ? 260 : 0;
    const opts = {
      minDelayMs: p.unfollowMinMs,
      maxDelayMs: p.unfollowMaxMs,
      batchSize: p.unfollowBatchSize,
      restMinMs: p.unfollowRestMinMs,
      restMaxMs: p.unfollowRestMaxMs,
      scale,
      avgRttMs: 260 + extraRelRtt,
      spread: count < 20 ? 0.14 : 0.1
    };
    const prior = estimatePacedDuration(count, opts);
    const empiricalMean = estimateCalibratedMean(count, observed, { ...opts, maxCallsPerItem: 1.2 });
    const meanMs = empiricalMean != null
      ? Math.round(prior.meanMs * (1 - blendWeight) + empiricalMean * blendWeight)
      : prior.meanMs;
    const band = isCalibrated ? 0.1 : opts.spread;
    return {
      minMs: Math.round(meanMs * (1 - band)) + extraWait,
      maxMs: Math.round(meanMs * (1 + band)) + extraWait,
      calibrated: isCalibrated,
      label: "本批取关预计"
    };
  }

  if (phase === "list") {
    if (count === 0) return { minMs: extraWait, maxMs: extraWait, calibrated: false, label: "列表拉取预计" };
    const spread = count < 20 ? 0.15 : 0.1;
    const base = estimatePacedDuration(count, {
      minDelayMs: p.listDelayMinMs,
      maxDelayMs: p.listDelayMaxMs,
      scale,
      spread
    });
    return {
      minMs: base.minMs + extraWait,
      maxMs: base.maxMs + extraWait,
      calibrated: false,
      label: "列表拉取预计"
    };
  }

  if (phase === "prune") {
    if (count === 0) return { minMs: extraWait, maxMs: extraWait, calibrated: false, label: "动态流剪枝预计" };
    const minPages = Math.max(1, Math.ceil(count * 0.45));
    const minBase = estimatePacedDuration(minPages, {
      minDelayMs: p.feedDelayMinMs,
      maxDelayMs: p.feedDelayMaxMs,
      scale,
      spread: 0
    });
    const maxBase = estimatePacedDuration(count, {
      minDelayMs: p.feedDelayMinMs,
      maxDelayMs: p.feedDelayMaxMs,
      scale,
      spread: 0.08
    });
    return {
      minMs: minBase.meanMs + extraWait,
      maxMs: maxBase.maxMs + extraWait,
      calibrated: false,
      label: "动态流剪枝预计"
    };
  }

  if (phase === "detail") {
    if (count === 0) return { minMs: extraWait, maxMs: extraWait, calibrated: false, label: "细筛剩余预计" };
    const videosOnly = settings?.checkMode === "videos_only";
    const readOpts = {
      minDelayMs: p.readMinMs,
      maxDelayMs: p.readMaxMs,
      batchSize: p.readBatchSize,
      restMinMs: p.readRestMinMs,
      restMaxMs: p.readRestMaxMs,
      scale,
      avgRttMs: 260
    };

    const computeForTarget = target => {
      if (videosOnly) {
        const prior = estimatePacedDuration(target, { ...readOpts, spread: 0.1 });
        const empirical = estimateCalibratedMean(target, observed, { ...readOpts, maxCallsPerItem: 1.15 });
        const meanMs = empirical != null
          ? Math.round(prior.meanMs * (1 - blendWeight) + empirical * blendWeight)
          : prior.meanMs;
        const band = isCalibrated ? 0.09 : 0.1;
        return {
          minMs: Math.round(meanMs * (1 - band)),
          maxMs: Math.round(meanMs * (1 + band))
        };
      }

      // Realistic prior for "both" mode: after feed pruning, ~65%-95% of remaining suspects need the 2nd space call.
      const lowRatio = settings?.enableFeedPrune === false ? 1.35 : 1.65;
      const highRatio = settings?.enableFeedPrune === false ? 1.85 : 1.95;
      const priorLow = estimatePacedDuration(target * lowRatio, { ...readOpts, spread: 0 }).meanMs;
      const priorHigh = estimatePacedDuration(target * highRatio, { ...readOpts, spread: 0 }).meanMs;
      const priorMid = Math.round((priorLow + priorHigh) / 2);

      const empirical = estimateCalibratedMean(target, observed, { ...readOpts, maxCallsPerItem: 2.2 });
      if (empirical != null) {
        const meanMs = Math.round(priorMid * (1 - blendWeight) + empirical * blendWeight);
        const band = 0.1 + (1 - blendWeight) * 0.05; // tightens smoothly from ±15% down to ±10%
        return {
          minMs: Math.round(meanMs * (1 - band)),
          maxMs: Math.round(meanMs * (1 + band))
        };
      }

      return { minMs: priorLow, maxMs: priorHigh };
    };

    const sessionEst = computeForTarget(count);
    const isSessionCapped = totalCount > count;
    const out = {
      minMs: sessionEst.minMs + extraWait,
      maxMs: sessionEst.maxMs + extraWait,
      calibrated: isCalibrated,
      isSessionCapped,
      label: isSessionCapped ? "本轮剩余预计" : "细筛剩余预计"
    };
    if (isSessionCapped) {
      const fullEst = computeForTarget(totalCount);
      out.fullMinMs = fullEst.minMs + extraWait;
      out.fullMaxMs = fullEst.maxMs + extraWait;
    }
    return out;
  }

  return { minMs: 0, maxMs: 0, calibrated: false, label: "" };
}

export function formatCompactDuration(ms) {
  if (!(ms > 0)) return "0 秒";
  const totalSec = Math.max(1, Math.ceil(ms / 1000));
  if (totalSec < 60) return `${totalSec} 秒`;
  const totalMin = Math.floor(totalSec / 60);
  const remSec = totalSec % 60;
  if (totalMin < 60) {
    return totalMin < 10 && remSec > 0 ? `${totalMin} 分 ${remSec} 秒` : `${totalMin} 分`;
  }
  const hours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  return remMin > 0 ? `${hours} 小时 ${remMin} 分` : `${hours} 小时`;
}

export function formatEtaRange(minMs, maxMs) {
  if (!(maxMs > 0)) return "";
  const lo = formatCompactDuration(Math.min(minMs, maxMs));
  const hi = formatCompactDuration(Math.max(minMs, maxMs));
  return lo === hi ? `约 ${lo}` : `约 ${lo} ~ ${hi}`;
}

/**
 * Coordinates human-like spacing, batch cooldown rests, and post-throttle slowdown.
 */
export class RiskPacer {
  constructor(presetId = "conservative", {
    wait = waitWithAbort,
    rng = Math.random,
    now = Date.now,
    onRest = null
  } = {}) {
    this.preset = getRiskPreset(presetId);
    this.wait = wait;
    this.rng = rng;
    this.now = now;
    this.onRest = onRest;
    this.slowdownFactor = 1;
    this.readCount = 0;
    this.unfollowCount = 0;
  }

  setPreset(presetId) {
    this.preset = getRiskPreset(presetId);
  }

  slowDown() {
    this.slowdownFactor = Math.min(2.2, Number((this.slowdownFactor * 1.4).toFixed(2)));
  }

  resetBatchCounters() {
    this.readCount = 0;
    this.unfollowCount = 0;
  }

  async pace(category, signal) {
    signal?.throwIfAborted();
    const p = this.preset;
    const scale = this.slowdownFactor;

    if (category === "list") {
      const delay = triangularRandom(p.listDelayMinMs * scale, p.listDelayMaxMs * scale, this.rng);
      await this.wait(delay, signal);
      return { delay, rested: false };
    }

    if (category === "feed") {
      const delay = triangularRandom(p.feedDelayMinMs * scale, p.feedDelayMaxMs * scale, this.rng);
      await this.wait(delay, signal);
      return { delay, rested: false };
    }

    if (category === "read") {
      this.readCount += 1;
      if (p.readBatchSize > 0 && this.readCount >= p.readBatchSize) {
        this.readCount = 0;
        const restMs = triangularRandom(p.readRestMinMs * scale, p.readRestMaxMs * scale, this.rng);
        this.onRest?.({ category: "read", restMs, until: this.now() + restMs });
        try {
          await this.wait(restMs, signal);
        } finally {
          this.onRest?.(null);
        }
        return { delay: restMs, rested: true };
      }
      const delay = triangularRandom(p.readMinMs * scale, p.readMaxMs * scale, this.rng);
      await this.wait(delay, signal);
      return { delay, rested: false };
    }

    if (category === "unfollow") {
      this.unfollowCount += 1;
      if (p.unfollowBatchSize > 0 && this.unfollowCount >= p.unfollowBatchSize) {
        this.unfollowCount = 0;
        const restMs = triangularRandom(p.unfollowRestMinMs * scale, p.unfollowRestMaxMs * scale, this.rng);
        this.onRest?.({ category: "unfollow", restMs, until: this.now() + restMs });
        try {
          await this.wait(restMs, signal);
        } finally {
          this.onRest?.(null);
        }
        return { delay: restMs, rested: true };
      }
      const delay = triangularRandom(p.unfollowMinMs * scale, p.unfollowMaxMs * scale, this.rng);
      await this.wait(delay, signal);
      return { delay, rested: false };
    }

    return { delay: 0, rested: false };
  }
}
