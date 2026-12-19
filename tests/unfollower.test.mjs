import assert from "node:assert/strict";
import test from "node:test";
import { RiskPacer } from "../extension/core/risk.mjs";
import {
  createMemoryStorageBackend,
  createStorage,
  DEFAULT_SETTINGS,
  rowsToCsv,
  rowsToJson
} from "../extension/core/storage.mjs";
import {
  refollowFromHistory,
  runBatchUnfollow,
  unfollowSingleAccount
} from "../extension/core/unfollower.mjs";

function instantPacer() {
  return new RiskPacer("conservative", {
    wait: async () => {},
    rng: () => 0.5
  });
}

test("runBatchUnfollow protects whitelist/mutuals, skips redundant reads on cancelled, and supports refollow", async () => {
  const storage = createStorage(createMemoryStorageBackend());
  const snapshot = await storage.resetSnapshot({ uid: "1", name: "Owner" });
  const scanId = snapshot.scan.id;

  const makeRow = (mid, overrides = {}) => ({
    scanId,
    mid,
    uname: `User_${mid}`,
    face: "",
    sign: "",
    attribute: 2,
    special: 0,
    tagIds: [],
    mtime: 1_700_000_000,
    cancelled: false,
    status: "checked",
    lastActiveAt: 1_600_000_000_000,
    activeSource: "视频投稿",
    checkedAt: 1_700_000_000_000,
    removal: null,
    ...overrides
  });

  snapshot.rows.set("10", makeRow("10", { uname: "账号已注销", cancelled: true, status: "cancelled" }));
  snapshot.rows.set("11", makeRow("11", { attribute: 6 })); // mutual -> should be skipped!
  snapshot.rows.set("12", makeRow("12")); // manual whitelist -> should be skipped!
  snapshot.rows.set("13", makeRow("13")); // newly became mutual on live relation check -> skipped!
  snapshot.rows.set("14", makeRow("14")); // valid unfollow!

  const calls = { relation: [], unfollow: [], refollow: [] };
  const api = {
    owner: "1",
    async getRelation(mid) {
      calls.relation.push(mid);
      if (mid === "13") return { attribute: 6, special: 0, tag: [] };
      return { attribute: 2, special: 0, tag: [] };
    },
    async unfollow(mid) {
      calls.unfollow.push(mid);
    },
    async refollow(mid) {
      calls.refollow.push(mid);
    }
  };

  const batch = await runBatchUnfollow({
    api,
    snapshot,
    mids: ["10", "11", "12", "13", "14"],
    settings: { ...DEFAULT_SETTINGS, verifyRelationBeforeUnfollow: true },
    manualWhitelist: new Set(["12"]),
    pacer: instantPacer(),
    storage,
    now: () => 1_750_000_000_000
  });

  assert.equal(batch.removed, 2); // 10 (cancelled) & 14
  assert.equal(batch.skipped, 3); // 11 (mutual), 12 (manual), 13 (live mutual)
  assert.deepEqual(calls.relation, ["13", "14"]); // Cancelled "10" did NOT waste a relation read!
  assert.deepEqual(calls.unfollow, ["10", "14"]);
  assert.equal(snapshot.rows.get("10").removal, "removed");
  assert.equal(snapshot.rows.get("14").removal, "removed");

  const history = await storage.readHistory("1");
  assert.equal(history.length, 2);
  assert.equal(history[0].mid, "14");
  assert.equal(history[1].mid, "10");

  // Undo unfollow via refollowFromHistory
  const updatedHistory = await refollowFromHistory({
    api,
    snapshot,
    mid: "14",
    storage,
    now: () => 1_750_000_010_000
  });
  assert.deepEqual(calls.refollow, ["14"]);
  assert.equal(snapshot.rows.get("14").removal, null);
  assert.equal(updatedHistory.find(h => h.mid === "14").refollowedAt, 1_750_000_010_000);
});

test("unfollowSingleAccount unfollows single target, respects whitelist, and logs history", async () => {
  const storage = createStorage(createMemoryStorageBackend());
  const snapshot = await storage.resetSnapshot({ uid: "1", name: "Owner" });
  const scanId = snapshot.scan.id;

  snapshot.rows.set("20", {
    scanId,
    mid: "20",
    uname: "停更UP",
    attribute: 2,
    special: 0,
    tagIds: [],
    cancelled: false,
    status: "checked",
    removal: null
  });
  snapshot.rows.set("21", {
    scanId,
    mid: "21",
    uname: "互关好友",
    attribute: 6,
    special: 0,
    tagIds: [],
    cancelled: false,
    status: "checked",
    removal: null
  });

  const unfollowed = [];
  const api = {
    async unfollow(mid) { unfollowed.push(mid); }
  };

  // Protected mutual must be skipped
  const skipped = await unfollowSingleAccount({
    api,
    snapshot,
    mid: "21",
    settings: DEFAULT_SETTINGS,
    manualWhitelist: new Set(),
    storage
  });
  assert.equal(skipped.removed, false);
  assert.equal(skipped.skippedReason, "互关保护");
  assert.deepEqual(unfollowed, []);

  // Valid single unfollow
  const ok = await unfollowSingleAccount({
    api,
    snapshot,
    mid: "20",
    settings: DEFAULT_SETTINGS,
    manualWhitelist: new Set(),
    storage,
    now: () => 1_760_000_000_000
  });
  assert.equal(ok.removed, true);
  assert.deepEqual(unfollowed, ["20"]);
  assert.equal(snapshot.rows.get("20").removal, "removed");
  assert.equal(ok.history.length, 1);
  assert.equal(ok.history[0].mid, "20");
});

test("rowsToCsv and rowsToJson export valid, UTF-8 BOM and escaped backups", () => {
  const rows = [
    {
      mid: "12345",
      uname: 'UP主,"测试"',
      cancelled: false,
      attribute: 2,
      special: 0,
      tagIds: [100],
      mtime: 1_700_000_000,
      status: "checked",
      lastActiveAt: 1_710_000_000_000,
      activeSource: "视频投稿"
    }
  ];
  const csv = rowsToCsv(rows, new Map([[100, "科技区"]]));
  assert.ok(csv.startsWith("\uFEFFUID,昵称"));
  assert.ok(csv.includes('"UP主,""测试"""'));
  assert.ok(csv.includes("科技区"));

  const json = JSON.parse(rowsToJson(rows, { owner: "1" }));
  assert.equal(json.count, 1);
  assert.equal(json.items[0].mid, "12345");
  assert.equal(json.items[0].url, "https://space.bilibili.com/12345");
});
