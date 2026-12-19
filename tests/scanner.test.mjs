import assert from "node:assert/strict";
import test from "node:test";
import { BiliError, RiskPacer } from "../extension/core/risk.mjs";
import {
  classifyRowBucket,
  DAY_MS,
  isCancelledAccount,
  runScanFunnel,
  scanWithAutoRecovery
} from "../extension/core/scanner.mjs";
import { createMemoryStorageBackend, createStorage, DEFAULT_SETTINGS } from "../extension/core/storage.mjs";

function instantPacer() {
  return new RiskPacer("conservative", {
    wait: async () => {},
    rng: () => 0.5
  });
}

test("isCancelledAccount accurately detects cancelled accounts without false positives", () => {
  assert.equal(isCancelledAccount({ uname: "账号已注销", face: "" }), true);
  assert.equal(isCancelledAccount({ uname: "", face: "https://i0.hdslb.com/bfs/face/member/noface.jpg" }), true);
  assert.equal(isCancelledAccount({ uname: "普通用户", face: "https://i0.hdslb.com/bfs/face/member/noface.jpg" }), false);
  assert.equal(isCancelledAccount({ uname: "bili_123456", face: "https://i0.hdslb.com/bfs/face/member/noface.jpg" }), false);
});

test("5000-follow four-stage funnel dramatically cuts high-risk space queries", async () => {
  const NOW = Date.parse("2026-12-14T12:00:00Z");
  const nowSec = Math.floor(NOW / 1000);
  const storage = createStorage(createMemoryStorageBackend());
  const snapshot = await storage.resetSnapshot({ uid: "999999", name: "测试主号" });

  // Build 5000 synthetic follows:
  // 1..300: cancelled (300)
  // 301..500: mutual (200)
  // 501..550: special (50)
  // 551..700: in protected tag 200 (150)
  // 701..3500: active in global dynamic feed/portal (2800)
  // 3501..3700: active via low-risk video endpoint (200) -> skips spaceDynamic!
  // 3701..4700: inactive > 180 days (1000)
  // 4701..5000: empty accounts (300)
  const follows = [];
  for (let i = 1; i <= 5000; i++) {
    const mid = String(100000 + i);
    follows.push({
      mid: 100000 + i,
      uname: i <= 300 ? "账号已注销" : `UP主_${i}`,
      face: i <= 300 ? "https://i0.hdslb.com/bfs/face/member/noface.jpg" : "https://i0.hdslb.com/bfs/face/ok.jpg",
      sign: "",
      attribute: i > 300 && i <= 500 ? 6 : 2,
      special: i > 500 && i <= 550 ? 1 : 0,
      tag: i > 550 && i <= 700 ? [200] : [0],
      mtime: nowSec - (5001 - i) * 3600
    });
  }

  // Feed items cover 701..3500 (2800 active UPs across 70 pages of 40 items)
  const feedItems = [];
  for (let i = 701; i <= 3500; i++) {
    feedItems.push({
      type: "DYNAMIC_TYPE_AV",
      mid: 100000 + i,
      published: nowSec - (i - 700) * 600,
      visible: true
    });
  }

  const counters = { follows: 0, feedAll: 0, videos: 0, spaceDynamic: 0 };

  const api = {
    async identify() { return { uid: "999999", name: "测试主号" }; },
    async getTags() {
      return [
        { tagId: -10, name: "特别关注", count: 50 },
        { tagId: 0, name: "默认分组", count: 4800 },
        { tagId: 200, name: "现实朋友", count: 150 }
      ];
    },
    async getFollows(page) {
      counters.follows += 1;
      const start = (page - 1) * 50;
      return { total: follows.length, list: follows.slice(start, start + 50) };
    },
    async getPortal() {
      return { upList: [{ mid: 100701, hasUpdate: true }], liveUsers: [] };
    },
    async getFeedAll(_offset, page) {
      counters.feedAll += 1;
      const start = (page - 1) * 40;
      const slice = feedItems.slice(start, start + 40);
      return {
        hasMore: start + 40 < feedItems.length,
        offset: slice.length ? `off_${page}` : "",
        items: slice
      };
    },
    async getVideos(mid) {
      counters.videos += 1;
      const idx = Number(mid) - 100000;
      if (idx >= 3501 && idx <= 3700) {
        return { total: 5, archives: [{ published: nowSec - 10 * 86400, title: "新视频" }] };
      }
      if (idx >= 3701 && idx <= 4700) {
        return { total: 2, archives: [{ published: nowSec - 400 * 86400, title: "老视频" }] };
      }
      return { total: 0, archives: [] };
    },
    async getSpaceDynamics(mid) {
      counters.spaceDynamic += 1;
      const idx = Number(mid) - 100000;
      if (idx >= 3701 && idx <= 4700) {
        return {
          hasMore: false,
          offset: "",
          items: [{ type: "DYNAMIC_TYPE_WORD", mid: Number(mid), published: nowSec - 380 * 86400, visible: true, pinned: false }]
        };
      }
      return { hasMore: false, offset: "", items: [] };
    }
  };

  const settings = {
    ...DEFAULT_SETTINGS,
    inactiveDays: 180,
    maxFeedPages: 80,
    protectedTagIds: [200],
    sessionScanLimit: 0
  };

  await runScanFunnel({
    api,
    snapshot,
    settings,
    manualWhitelist: new Set(),
    pacer: instantPacer(),
    save: (scan, changed) => storage.saveSnapshot(scan, changed),
    now: () => NOW
  });

  assert.equal(snapshot.scan.phase, "done");
  assert.equal(snapshot.scan.scannedInactiveDays, 180);
  assert.equal(snapshot.scan.scannedCheckMode, "both");
  assert.equal(snapshot.rows.size, 5000);
  assert.equal(counters.follows, 100);
  assert.equal(counters.feedAll, 70);
  // Only 1500 accounts (3501..5000) hit videos endpoint (saved 3500!)
  assert.equal(counters.videos, 1500);
  // 200 active video accounts (3501..3700) short-circuited before spaceDynamic -> only 1300 high-risk space calls out of 5000!
  assert.equal(counters.spaceDynamic, 1300);
  assert.equal(snapshot.scan.savedSpaceRequests, 3500);

  // Verify bucket classifications
  const buckets = { cancelled: 0, protected: 0, active: 0, inactive: 0, empty: 0 };
  for (const row of snapshot.rows.values()) {
    const b = classifyRowBucket(row, settings, new Set(), NOW);
    buckets[b] = (buckets[b] ?? 0) + 1;
  }
  assert.equal(buckets.cancelled, 300);
  assert.equal(buckets.protected, 400); // 200 mutual + 50 special + 150 protected group
  assert.equal(buckets.active, 3000); // 2800 feed pruned + 200 video active
  assert.equal(buckets.inactive, 1000);
  assert.equal(buckets.empty, 300);
});

test("Stage 1 automatically supplements truncated followings list via per-tag API", async () => {
  const storage = createStorage(createMemoryStorageBackend());
  const snapshot = await storage.resetSnapshot({ uid: "1", name: "Owner" });

  const api = {
    async getTags() {
      return [{ tagId: 55, name: "技术", count: 2 }];
    },
    async getFollows(page) {
      if (page === 1) {
        return { total: 3, list: [{ mid: 101, uname: "A", attribute: 2, tag: [0], mtime: 100 }] };
      }
      // Simulates server truncating followings pagination early
      return { total: 3, list: [] };
    },
    async getTagFollows(tagId, page) {
      assert.equal(tagId, 55);
      if (page === 1) {
        return {
          list: [
            { mid: 102, uname: "B", attribute: 2, tag: [55], mtime: 200 },
            { mid: 103, uname: "账号已注销", attribute: 2, tag: [55], mtime: 300 }
          ]
        };
      }
      return { list: [] };
    },
    async getVideos() { return { total: 0, archives: [] }; },
    async getSpaceDynamics() { return { hasMore: false, offset: "", items: [] }; }
  };

  await runScanFunnel({
    api,
    snapshot,
    settings: { ...DEFAULT_SETTINGS, enableFeedPrune: false, checkMode: "videos_only", sessionScanLimit: 0 },
    pacer: instantPacer(),
    save: (scan, changed) => storage.saveSnapshot(scan, changed)
  });

  assert.equal(snapshot.rows.size, 3);
  assert.equal(snapshot.scan.listComplete, true);
  assert.equal(snapshot.rows.get("103").cancelled, true);
});

test("Session limit pause, 429 auto-recovery, and -352 hard-risk circuit breaker with resume", async () => {
  const NOW = Date.parse("2026-12-14T12:00:00Z");
  const nowSec = Math.floor(NOW / 1000);
  const backend = createMemoryStorageBackend();
  const storage = createStorage(backend);
  let snapshot = await storage.resetSnapshot({ uid: "1", name: "Owner" });

  const allFollows = Array.from({ length: 6 }, (_, i) => ({
    mid: 201 + i,
    uname: `UP_${i + 1}`,
    attribute: 2,
    special: 0,
    tag: [],
    mtime: nowSec - (10 - i) * 86400
  }));

  let videoCalls = 0;
  let injected429 = false;
  let injected352 = false;
  const waitedUntil = [];

  const api = {
    async identify() { return { uid: "1", name: "Owner" }; },
    async getTags() { return []; },
    async getFollows(page) {
      return page === 1 ? { total: 6, list: allFollows } : { total: 6, list: [] };
    },
    async getVideos(mid) {
      videoCalls += 1;
      // Inject 429 on 2nd call -> should auto-recover via cooldown!
      if (!injected429 && videoCalls === 2) {
        injected429 = true;
        throw new BiliError("throttled", { kind: "throttled", retryAt: NOW + 90_000 });
      }
      // Inject -352 on 4th call -> must circuit-break immediately without brute retry!
      if (!injected352 && videoCalls === 4) {
        injected352 = true;
        throw new BiliError("触发风控（-352）", { kind: "hard_risk", code: -352 });
      }
      return { total: 1, archives: [{ published: nowSec - 400 * 86400, title: `old_${mid}` }] };
    }
  };

  const settings = {
    ...DEFAULT_SETTINGS,
    enableFeedPrune: false,
    checkMode: "videos_only",
    sessionScanLimit: 2
  };

  // Run 1: hits 429 (auto-recovers), then stops cleanly at sessionScanLimit = 2
  const res1 = await scanWithAutoRecovery({
    api,
    snapshot,
    settings,
    manualWhitelist: new Set(),
    pacer: instantPacer(),
    save: (scan, changed) => storage.saveSnapshot(scan, changed),
    waitUntil: async ts => { waitedUntil.push(ts); },
    now: () => NOW
  });

  assert.equal(res1.pausedBySessionLimit, true);
  assert.equal(res1.sessionChecked, 2);
  assert.equal(waitedUntil.length, 1);
  assert.equal(waitedUntil[0], NOW + 90_000);

  // Reload fresh snapshot from storage and run again -> hits -352 hard risk and stops immediately
  snapshot = await storage.readSnapshot();
  await assert.rejects(
    () =>
      scanWithAutoRecovery({
        api,
        snapshot,
        settings: { ...settings, sessionScanLimit: 0 },
        manualWhitelist: new Set(),
        pacer: instantPacer(),
        save: (scan, changed) => storage.saveSnapshot(scan, changed),
        waitUntil: async () => {},
        now: () => NOW
      }),
    err => err.kind === "hard_risk" && err.code === -352
  );
  assert.equal(snapshot.scan.lastError.kind, "hard_risk");
  assert.equal(videoCalls, 4); // Did NOT blindly retry after -352!

  // User solves captcha in Bilibili, reloads snapshot, resumes from exact checkpoint and finishes!
  snapshot = await storage.readSnapshot();
  const res3 = await scanWithAutoRecovery({
    api,
    snapshot,
    settings: { ...settings, sessionScanLimit: 0 },
    manualWhitelist: new Set(),
    pacer: instantPacer(),
    save: (scan, changed) => storage.saveSnapshot(scan, changed),
    waitUntil: async () => {},
    now: () => NOW
  });
  assert.equal(res3.pausedBySessionLimit, false);
  assert.equal(snapshot.scan.phase, "done");
  const checkedRows = [...snapshot.rows.values()].filter(r => r.status === "checked");
  assert.equal(checkedRows.length, 6);
  // Confirm oldest-followed were checked without duplicating already-checked rows
  assert.equal(videoCalls, 8); // 6 successes + 1 failed 429 + 1 failed -352
});
