import assert from "node:assert/strict";
import test from "node:test";
import {
  BiliError,
  classifyApiResponse,
  estimatePacedDuration,
  estimateTaskEta,
  formatCompactDuration,
  formatEtaRange,
  parseRetryAfter,
  RiskPacer,
  triangularRandom
} from "../extension/core/risk.mjs";

test("triangularRandom stays within bounds", () => {
  for (let i = 0; i < 50; i++) {
    const v = triangularRandom(1000, 2000);
    assert.ok(v >= 1000 && v <= 2000);
  }
  assert.equal(triangularRandom(500, 500), 500);
});

test("parseRetryAfter handles delay seconds and HTTP dates", () => {
  const now = 1_700_000_000_000;
  assert.equal(parseRetryAfter("90", now), now + 90_000);
  const futureDate = new Date(now + 120_000).toUTCString();
  assert.equal(parseRetryAfter(futureDate, now), Math.floor((now + 120_000) / 1000) * 1000);
  assert.equal(parseRetryAfter("invalid", now), null);
});

test("classifyApiResponse separates hard_risk, throttled, unavailable, account, and success", () => {
  // -352 hard risk
  assert.throws(
    () => classifyApiResponse({ status: 200, code: -352, message: "风控校验失败" }, "spaceDynamic"),
    err => err instanceof BiliError && err.kind === "hard_risk" && err.code === -352
  );

  // v_voucher hard risk
  assert.throws(
    () => classifyApiResponse({ status: 200, code: 0, problem: "hard_risk", vVoucher: "voucher_xyz" }, "spaceDynamic"),
    err => err instanceof BiliError && err.kind === "hard_risk" && err.vVoucher === "voucher_xyz"
  );

  // HTTP 412 hard risk
  assert.throws(
    () => classifyApiResponse({ status: 412 }, "videos"),
    err => err instanceof BiliError && err.kind === "hard_risk" && err.httpStatus === 412
  );

  // HTTP 429 throttled with Retry-After
  const now = 1_700_000_000_000;
  assert.throws(
    () => classifyApiResponse({ status: 429, retryAfter: "45" }, "follows", now),
    err => err instanceof BiliError && err.kind === "throttled" && err.retryAt === now + 45_000
  );

  // -799 throttled
  assert.throws(
    () => classifyApiResponse({ status: 200, code: -799, message: "请求过于频繁" }, "videos"),
    err => err instanceof BiliError && err.kind === "throttled"
  );

  // Unavailable activity on space/videos
  assert.throws(
    () => classifyApiResponse({ status: 200, code: 4101142, message: "空间隐私" }, "spaceDynamic"),
    err => err instanceof BiliError && err.kind === "unavailable"
  );

  // Login expired
  assert.throws(
    () => classifyApiResponse({ status: 200, code: -101, message: "账号未登录" }, "nav"),
    err => err instanceof BiliError && err.kind === "account"
  );

  // Valid success
  assert.deepEqual(classifyApiResponse({ status: 200, code: 0, data: { ok: 1 } }, "nav"), { ok: 1 });
});

test("RiskPacer triggers periodic batch rest and supports slowdown & abort", async () => {
  const waits = [];
  const restEvents = [];
  const pacer = new RiskPacer("conservative", {
    wait: async ms => {
      waits.push(ms);
    },
    rng: () => 0.5,
    now: () => 1000,
    onRest: info => restEvents.push(info)
  });

  // 25 reads should trigger 24 normal delays + 1 batch rest on the 25th
  for (let i = 0; i < 25; i++) {
    const res = await pacer.pace("read");
    if (i < 24) assert.equal(res.rested, false);
    else assert.equal(res.rested, true);
  }
  assert.equal(waits.length, 25);
  assert.equal(waits[0], 2650); // midpoint of 1800..3500
  assert.equal(waits[24], 22500); // midpoint of 15000..30000
  assert.equal(restEvents.length, 2); // start + end(null)

  pacer.slowDown();
  const slowed = await pacer.pace("read");
  assert.ok(slowed.delay > 2650);

  const ac = new AbortController();
  ac.abort();
  await assert.rejects(() => pacer.pace("read", ac.signal), /AbortError|aborted/i);
});

test("estimatePacedDuration uses mean pacing, batch rests, and tight symmetric spread", () => {
  assert.deepEqual(estimatePacedDuration(0, { minDelayMs: 1000, maxDelayMs: 2000 }), {
    meanMs: 0,
    minMs: 0,
    maxMs: 0
  });

  const d = estimatePacedDuration(25, {
    minDelayMs: 1800,
    maxDelayMs: 3500,
    batchSize: 25,
    restMinMs: 15_000,
    restMaxMs: 30_000,
    scale: 1,
    avgRttMs: 260,
    spread: 0.1
  });
  // 24 regular at mean (2650 + 260) + 1 rest at mean (22500 + 260)
  const expectedMean = 24 * 2910 + 22760;
  assert.equal(d.meanMs, expectedMean);
  assert.equal(d.minMs, Math.round(expectedMean * 0.9));
  assert.equal(d.maxMs, Math.round(expectedMean * 1.1));

  const slowed = estimatePacedDuration(25, {
    minDelayMs: 1800,
    maxDelayMs: 3500,
    batchSize: 25,
    restMinMs: 15_000,
    restMaxMs: 30_000,
    scale: 1.4
  });
  assert.ok(slowed.meanMs > d.meanMs);
});

test("estimateTaskEta produces realistic narrow ranges and calibrates after 10 observed items", () => {
  // Stage 4 detail (conservative + both + feed prune): range should be tight (< 1.3x), NOT 4x!
  const priorEst = estimateTaskEta({
    mode: "scan",
    phase: "detail",
    remainingItems: 400,
    totalPending: 1200,
    settings: { preset: "conservative", checkMode: "both", enableFeedPrune: true }
  });
  assert.equal(priorEst.isSessionCapped, true);
  assert.equal(priorEst.calibrated, false);
  assert.ok(priorEst.maxMs / priorEst.minMs < 1.3, `Expected tight ratio, got ${priorEst.maxMs / priorEst.minMs}`);
  assert.ok(priorEst.fullMinMs > priorEst.minMs);

  // Calibrated after 25 fast items (mostly 1-call video short-circuits at 2.9s/item) -> shifts down & stays tight!
  const fastCalibrated = estimateTaskEta({
    mode: "scan",
    phase: "detail",
    remainingItems: 375,
    totalPending: 375,
    settings: { preset: "conservative", checkMode: "both", enableFeedPrune: true },
    observed: { completedCount: 25, activeElapsedMs: 25 * 2900 }
  });
  assert.equal(fastCalibrated.calibrated, true);
  assert.ok(fastCalibrated.maxMs / fastCalibrated.minMs <= 1.25);
  assert.ok(fastCalibrated.maxMs < priorEst.minMs); // Fast observed pace genuinely lowers estimate!

  const videosOnly = estimateTaskEta({
    mode: "scan",
    phase: "detail",
    remainingItems: 400,
    totalPending: 400,
    settings: { preset: "conservative", checkMode: "videos_only" }
  });
  assert.equal(videosOnly.isSessionCapped, false);
  assert.ok(videosOnly.maxMs < priorEst.maxMs);

  // Batch unfollow with verifyRelation adds overhead
  const plainBatch = estimateTaskEta({
    mode: "batch",
    remainingItems: 50,
    settings: { preset: "balanced", verifyRelationBeforeUnfollow: false }
  });
  const verifiedBatch = estimateTaskEta({
    mode: "batch",
    remainingItems: 50,
    settings: { preset: "balanced", verifyRelationBeforeUnfollow: true }
  });
  assert.ok(verifiedBatch.minMs > plainBatch.minMs);
  assert.ok(verifiedBatch.maxMs > plainBatch.maxMs);

  // Formatting sanity
  assert.equal(formatCompactDuration(45_000), "45 秒");
  assert.equal(formatCompactDuration(5 * 60_000 + 20_000), "5 分 20 秒");
  assert.equal(formatCompactDuration(15 * 60_000 + 40_000), "15 分");
  assert.equal(formatCompactDuration(95 * 60_000), "1 小时 35 分");
  assert.equal(formatEtaRange(30_000, 90_000), "约 30 秒 ~ 1 分 30 秒");
});
