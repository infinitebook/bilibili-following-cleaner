export const SCAN_META_KEY = "scan-meta-v1";
export const ROW_KEY_PREFIX = "row-v1-";
export const SETTINGS_KEY = "settings-v1";
export const WHITELIST_KEY_PREFIX = "whitelist-v1-";
export const HISTORY_KEY_PREFIX = "history-v1-";

export const DEFAULT_SETTINGS = {
  preset: "conservative",
  inactiveDays: 180,
  checkMode: "both", // "both" | "videos_only"
  enableFeedPrune: true,
  maxFeedPages: 80,
  protectMutual: true,
  protectSpecial: true,
  protectedTagIds: [],
  verifyRelationBeforeUnfollow: false,
  sessionScanLimit: 400
};

function defaultBackend() {
  return globalThis.chrome?.storage?.local;
}

export function createMemoryStorageBackend(initial = {}) {
  const store = new Map(Object.entries(structuredClone(initial)));
  return {
    async get(keys) {
      if (keys === null || keys === undefined) {
        return Object.fromEntries(Array.from(store.entries(), ([k, v]) => [k, structuredClone(v)]));
      }
      const list = Array.isArray(keys) ? keys : [keys];
      const out = {};
      for (const k of list) {
        if (store.has(k)) out[k] = structuredClone(store.get(k));
      }
      return out;
    },
    async set(items) {
      for (const [k, v] of Object.entries(items)) {
        store.set(k, structuredClone(v));
      }
    },
    async remove(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) store.delete(k);
    }
  };
}

export function createStorage(backend = defaultBackend()) {
  if (!backend) {
    throw new Error("Storage backend is not available.");
  }

  return {
    async readSettings() {
      const res = await backend.get(SETTINGS_KEY);
      return { ...DEFAULT_SETTINGS, ...(res[SETTINGS_KEY] ?? {}) };
    },

    async saveSettings(partial) {
      const current = await this.readSettings();
      const next = { ...current, ...partial };
      await backend.set({ [SETTINGS_KEY]: next });
      return next;
    },

    async readSnapshot() {
      const all = await backend.get(null);
      const scan = all[SCAN_META_KEY] ?? null;
      const rows = new Map();
      if (scan) {
        for (const [key, value] of Object.entries(all)) {
          if (key.startsWith(ROW_KEY_PREFIX) && value?.scanId === scan.id) {
            rows.set(value.mid, value);
          }
        }
      }
      return { scan, rows };
    },

    async resetSnapshot(account) {
      const all = await backend.get(null);
      const oldRowKeys = Object.keys(all).filter(k => k.startsWith(ROW_KEY_PREFIX));
      if (oldRowKeys.length) {
        await backend.remove(oldRowKeys);
      }
      const scan = {
        id: globalThis.crypto?.randomUUID?.() ?? `scan-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        owner: account.uid,
        ownerName: account.name ?? "",
        startedAt: Date.now(),
        finishedAt: null,
        phase: "list",
        listPage: 1,
        totalReported: null,
        listComplete: false,
        tagSupplementDone: false,
        tags: [],
        feedOffset: "",
        feedPage: 1,
        feedPagesRead: 0,
        feedPrunedCount: 0,
        feedDone: false,
        savedSpaceRequests: 0,
        cooldownUntil: null,
        lastError: null,
        batch: null,
        scannedInactiveDays: null,
        scannedCheckMode: null
      };
      await backend.set({ [SCAN_META_KEY]: scan });
      return { scan, rows: new Map() };
    },

    async saveSnapshot(scan, changedRows = []) {
      const update = { [SCAN_META_KEY]: scan };
      for (const row of changedRows) {
        update[ROW_KEY_PREFIX + row.mid] = row;
      }
      await backend.set(update);
    },

    async readWhitelist(ownerUid) {
      if (!ownerUid) return new Set();
      const key = WHITELIST_KEY_PREFIX + ownerUid;
      const res = await backend.get(key);
      return new Set(Array.isArray(res[key]) ? res[key] : []);
    },

    async saveWhitelist(ownerUid, midSet) {
      if (!ownerUid) return;
      const key = WHITELIST_KEY_PREFIX + ownerUid;
      await backend.set({ [key]: [...midSet] });
    },

    async readHistory(ownerUid) {
      if (!ownerUid) return [];
      const key = HISTORY_KEY_PREFIX + ownerUid;
      const res = await backend.get(key);
      return Array.isArray(res[key]) ? res[key] : [];
    },

    async appendHistory(ownerUid, entry) {
      if (!ownerUid) return [];
      const list = await this.readHistory(ownerUid);
      list.unshift(entry);
      const trimmed = list.slice(0, 5000);
      await backend.set({ [HISTORY_KEY_PREFIX + ownerUid]: trimmed });
      return trimmed;
    },

    async markHistoryRefollowed(ownerUid, mid, refollowedAt = Date.now()) {
      if (!ownerUid) return [];
      const list = await this.readHistory(ownerUid);
      for (const item of list) {
        if (item.mid === mid && !item.refollowedAt) {
          item.refollowedAt = refollowedAt;
        }
      }
      await backend.set({ [HISTORY_KEY_PREFIX + ownerUid]: list });
      return list;
    }
  };
}

function escapeCsvCell(value) {
  const str = String(value ?? "");
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function formatIsoDate(ts) {
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function rowsToCsv(rows, tagMap = new Map()) {
  const header = ["UID", "昵称", "状态", "关系", "特别关注", "分组", "关注日期", "最近活跃日期", "活跃来源", "主页链接"];
  const lines = [header.map(escapeCsvCell).join(",")];
  for (const row of rows) {
    const relation = row.attribute === 6 ? "互关" : row.attribute === 2 ? "单向关注" : "未知";
    const groupNames = (row.tagIds ?? []).map(id => tagMap.get(id) ?? String(id)).join(" / ");
    const statusText = row.cancelled
      ? "账号已注销"
      : row.status === "empty"
        ? "无公开内容"
        : row.status === "active_pruned"
          ? "近期活跃(动态流)"
          : row.status === "checked"
            ? "已检查"
            : row.status === "unknown"
              ? "待核对"
              : "未扫描";
    lines.push(
      [
        row.mid,
        row.uname,
        statusText,
        relation,
        row.special ? "是" : "否",
        groupNames,
        row.mtime ? formatIsoDate(row.mtime * 1000) : "",
        row.lastActiveAt ? formatIsoDate(row.lastActiveAt) : "",
        row.activeSource ?? "",
        `https://space.bilibili.com/${row.mid}`
      ]
        .map(escapeCsvCell)
        .join(",")
    );
  }
  return "\uFEFF" + lines.join("\r\n");
}

export function rowsToJson(rows, meta = {}) {
  return JSON.stringify(
    {
      exportedAt: new Date().toISOString(),
      ...meta,
      count: rows.length,
      items: rows.map(row => ({
        mid: row.mid,
        uname: row.uname,
        cancelled: Boolean(row.cancelled),
        attribute: row.attribute,
        special: row.special,
        tagIds: row.tagIds ?? [],
        mtime: row.mtime ?? 0,
        status: row.status,
        lastActiveAt: row.lastActiveAt ?? null,
        activeSource: row.activeSource ?? "",
        url: `https://space.bilibili.com/${row.mid}`
      }))
    },
    null,
    2
  );
}
