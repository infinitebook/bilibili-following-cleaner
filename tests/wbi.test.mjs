import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import { extractWbiMixinKey, isWbiKeyStale, md5, signWbiQuery } from "../extension/core/wbi.mjs";

const nodeMd5 = str => crypto.createHash("md5").update(str, "utf8").digest("hex");

test("md5 matches Node crypto across ASCII, UTF-8, and multi-block inputs", () => {
  const samples = [
    "",
    "abc",
    "message digest",
    "中文测试",
    "a".repeat(55),
    "a".repeat(56),
    "a".repeat(64),
    "B站关注清理助手Pro-WBI签名校验-" + "x".repeat(200)
  ];
  for (const s of samples) {
    assert.equal(md5(s), nodeMd5(s));
  }
});

test("extractWbiMixinKey extracts and remixes 32-char mixin key", () => {
  const wbiImg = {
    img_url: "https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png",
    sub_url: "https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png"
  };
  const key = extractWbiMixinKey(wbiImg);
  assert.equal(key, "ea1db124af3c7062474693fa704f4ff8");
});

test("signWbiQuery sorts keys, strips disallowed chars, and signs w_rid", () => {
  const wbiImg = {
    img_url: "https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png",
    sub_url: "https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png"
  };
  const signed = signWbiQuery({ foo: "114", bar: "514", baz: "1919810!()*" }, wbiImg, 1702204169);
  assert.equal(signed.wts, 1702204169);
  const expected = nodeMd5("bar=514&baz=1919810&foo=114&wts=1702204169ea1db124af3c7062474693fa704f4ff8");
  assert.equal(signed.w_rid, expected);
});

test("isWbiKeyStale detects expired keys and UTC+8 midnight rollover", () => {
  const day1Night = Date.parse("2026-12-14T15:50:00Z"); // 23:50 CST
  const day2Early = Date.parse("2026-12-14T16:10:00Z"); // 00:10 CST next day
  assert.equal(isWbiKeyStale(day1Night, day1Night + 5 * 60_000), false);
  assert.equal(isWbiKeyStale(day1Night, day2Early), true);
  assert.equal(isWbiKeyStale(day1Night, day1Night + 7 * 3600_000), true);
});
