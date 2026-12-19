import { getProtectionReason, isRowVisible } from "./scanner.mjs";

export async function runBatchUnfollow({
  api,
  snapshot,
  mids,
  settings,
  manualWhitelist = new Set(),
  pacer,
  signal,
  storage,
  onProgress = () => {},
  onLog = () => {},
  now = Date.now
}) {
  const { scan, rows } = snapshot;
  const batch = {
    total: mids.length,
    removed: 0,
    skipped: 0,
    failed: 0,
    skippedDetails: [],
    pendingMid: null,
    pendingName: null,
    finished: false
  };
  scan.batch = batch;
  await storage.saveSnapshot(scan);
  onProgress();

  const recordSkip = async (row, reason) => {
    batch.skipped += 1;
    if (batch.skippedDetails.length < 10) {
      batch.skippedDetails.push(`${row.uname}（${reason}）`);
    }
    await storage.saveSnapshot(scan, [row]);
    onLog(`跳过 ${row.uname}（UID ${row.mid}）：${reason}`);
    onProgress();
  };

  try {
    for (const mid of mids) {
      signal?.throwIfAborted();
      const row = rows.get(mid);
      if (!row || !isRowVisible(row)) {
        batch.skipped += 1;
        onProgress();
        continue;
      }

      // Whitelist / mutual / special protection guard (cancelled accounts bypass mutual/special guard).
      if (!row.cancelled) {
        const protectReason = getProtectionReason(row, settings, manualWhitelist);
        if (protectReason) {
          await recordSkip(row, protectReason);
          continue;
        }
      }

      // Optional pre-unfollow relation check (skipped for cancelled accounts to avoid wasted reads).
      if (!row.cancelled && settings.verifyRelationBeforeUnfollow) {
        const rel = await api.getRelation(mid, signal);
        const attr = rel?.attribute;
        if (attr === 0 || attr === 128) {
          row.removal = "gone";
          await recordSkip(row, "已不在关注列表");
          continue;
        }
        if ([2, 6].includes(attr)) row.attribute = attr;
        if (rel?.special === 1) row.special = 1;
        const freshProtect = getProtectionReason(row, settings, manualWhitelist);
        if (freshProtect) {
          await recordSkip(row, `复核命中${freshProtect}`);
          continue;
        }
      }

      signal?.throwIfAborted();
      await pacer.pace("unfollow", signal);

      const previousRemoval = row.removal;
      row.removal = "pending";
      batch.pendingMid = row.mid;
      batch.pendingName = row.uname;
      await storage.saveSnapshot(scan, [row]);
      onProgress();

      try {
        await api.unfollow(mid, signal);
      } catch (error) {
        if (error.name === "AbortError") {
          row.removal = previousRemoval;
          batch.pendingMid = null;
          batch.pendingName = null;
          await storage.saveSnapshot(scan, [row]);
          throw error;
        }
        row.removal = previousRemoval;
        batch.pendingMid = null;
        batch.pendingName = null;
        batch.failed += 1;
        await storage.saveSnapshot(scan, [row]);
        onLog(`取关失败 ${row.uname}：${error.message}`);
        throw error;
      }

      row.removal = "removed";
      batch.pendingMid = null;
      batch.pendingName = null;
      batch.removed += 1;

      const reason = row.cancelled
        ? "账号已注销"
        : row.status === "empty"
          ? "无公开内容"
          : `停更清理`;

      await storage.appendHistory(scan.owner, {
        mid: row.mid,
        uname: row.uname,
        reason,
        unfollowedAt: now(),
        refollowedAt: null
      });
      await storage.saveSnapshot(scan, [row]);
      onLog(`已取关 ${row.uname}（UID ${row.mid}，${reason}）[${batch.removed}/${batch.total}]`);
      onProgress();
    }
  } finally {
    batch.finished = true;
    await storage.saveSnapshot(scan);
    onProgress();
  }

  return batch;
}

export async function unfollowSingleAccount({
  api,
  snapshot,
  mid,
  settings,
  manualWhitelist = new Set(),
  signal,
  storage,
  now = Date.now
}) {
  const { scan, rows } = snapshot;
  const row = rows.get(mid);
  if (!row || !isRowVisible(row)) {
    return { removed: false, skippedReason: "已不在关注列表" };
  }

  if (!row.cancelled) {
    const protectReason = getProtectionReason(row, settings, manualWhitelist);
    if (protectReason) {
      return { removed: false, skippedReason: protectReason };
    }
  }

  if (!row.cancelled && settings?.verifyRelationBeforeUnfollow) {
    const rel = await api.getRelation(mid, signal);
    const attr = rel?.attribute;
    if (attr === 0 || attr === 128) {
      row.removal = "gone";
      await storage.saveSnapshot(scan, [row]);
      return { removed: false, skippedReason: "已不在关注列表" };
    }
    if ([2, 6].includes(attr)) row.attribute = attr;
    if (rel?.special === 1) row.special = 1;
    const freshProtect = getProtectionReason(row, settings, manualWhitelist);
    if (freshProtect) {
      await storage.saveSnapshot(scan, [row]);
      return { removed: false, skippedReason: `复核命中${freshProtect}` };
    }
  }

  await api.unfollow(mid, signal);
  row.removal = "removed";
  const reason = row.cancelled
    ? "账号已注销"
    : row.status === "empty"
      ? "无公开内容"
      : "单条停更清理";

  const history = await storage.appendHistory(scan.owner, {
    mid: row.mid,
    uname: row.uname,
    reason,
    unfollowedAt: now(),
    refollowedAt: null
  });
  await storage.saveSnapshot(scan, [row]);
  return { removed: true, row, reason, history };
}

export async function refollowFromHistory({
  api,
  snapshot,
  mid,
  storage,
  signal,
  now = Date.now
}) {
  await api.refollow(mid, signal);
  const owner = snapshot.scan?.owner ?? api.owner;
  const history = await storage.markHistoryRefollowed(owner, mid, now());
  const row = snapshot.rows?.get(mid);
  if (row) {
    row.removal = null;
    await storage.saveSnapshot(snapshot.scan, [row]);
  }
  return history;
}
