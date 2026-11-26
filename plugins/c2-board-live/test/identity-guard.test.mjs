// 先写探针，后写实现（作业单纪律 1）。
//
// 契约：**默认令牌必须是「控制台」那一端的钥匙**。
//   · 是控制台的钥匙 → 可以发言（返回原令牌）
//   · 是某个席位的钥匙 → 闭嘴（返回空串），绝不冒名
//   · 令牌表里查不到它 → 闭嘴（证明不了它是控制台，就不拿它说话）
//
// 第一版草案只判"在不在席位集合里"，写的时候发现那是个弱契约：
// "不在集合里"和"是控制台的"不是一回事（表读失败时为空集，会把任何钥匙都放行）。
// 所以改成按"令牌归属哪一端"判，见 card：探针先红了一次，契约随后收紧。
import test from "node:test";
import assert from "node:assert/strict";

import { tokenOwner, consoleTokenOrEmpty } from "../lib/identity-guard.mjs";

const EPS = {
  "dsh-console": { token: "tok-console", display: "控制台" },
  "dsh-seat-a": { token: "tok-luo", display: "甲席" },
  "dsh-seat-b": { token: "tok-jiu", display: "乙席" },
  "seat-c": { token: "tok-hua", display: "丙席" },
};

test("tokenOwner 认得对象形式与字符串形式", () => {
  assert.equal(tokenOwner(EPS, "tok-console"), "dsh-console");
  assert.equal(tokenOwner({ a: "plain-token" }, "plain-token"), "a");
  assert.equal(tokenOwner({ b: { token: "obj-token" } }, "obj-token"), "b");
});

test("tokenOwner：查不到就返回空串，不猜", () => {
  assert.equal(tokenOwner(EPS, "nobody"), "");
  assert.equal(tokenOwner(EPS, ""), "");
  assert.equal(tokenOwner({}, "tok-console"), "");
});

test("空串不匹配任何端点（避免'空等于空'的假通过）", () => {
  assert.equal(tokenOwner({ x: { token: "" }, y: { token: "   " } }, ""), "");
});

test("默认令牌＝控制台钥匙 → 原样返回（可以发言）", () => {
  assert.equal(consoleTokenOrEmpty("tok-console", EPS), "tok-console");
});

test("默认令牌＝某个席位的钥匙 → 闭嘴（返回空串）", () => {
  for (const seat of ["tok-luo", "tok-jiu", "tok-hua"]) {
    assert.equal(consoleTokenOrEmpty(seat, EPS), "", `${seat} 是席位钥匙，必须拒绝`);
  }
});

test("默认令牌在表里查不到 → 闭嘴", () => {
  assert.equal(consoleTokenOrEmpty("some-token", EPS), "");
});

test("令牌表读失败（空对象）→ 闭嘴，不拿未知钥匙发言", () => {
  assert.equal(consoleTokenOrEmpty("tok-console", {}), "");
  assert.equal(consoleTokenOrEmpty("tok-console", null), "");
});

test("没有默认令牌 → 空串", () => {
  assert.equal(consoleTokenOrEmpty("", EPS), "");
  assert.equal(consoleTokenOrEmpty(undefined, EPS), "");
});

test("控制台端点名可配置，但默认只认 dsh-console", () => {
  const other = { "my-console": { token: "tok-other" } };
  assert.equal(consoleTokenOrEmpty("tok-other", other), "");
  assert.equal(consoleTokenOrEmpty("tok-other", other, "my-console"), "tok-other");
});
