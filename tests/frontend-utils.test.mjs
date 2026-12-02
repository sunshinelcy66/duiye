import test from "node:test";
import assert from "node:assert/strict";
import { sanitize } from "../lib/sanitize.ts";

test("T04 设备端脱敏替换联系方式、网址、证件与长编号", () => {
  const input = "手机 13812345678，邮箱 test@example.com，网址 https://example.com/private，证件 110101199003077777，学号 2026010101，微信: campus_user";
  const result = sanitize(input);
  for (const sensitive of ["13812345678", "test@example.com", "https://example.com/private", "110101199003077777", "2026010101", "campus_user"]) {
    assert.ok(!result.includes(sensitive), sensitive);
  }
  for (const category of ["[手机号]", "[联系方式]", "[网址]", "[证件号]", "[编号]"]) assert.ok(result.includes(category), category);
});

test("T04 普通虚构争执文本不被脱敏破坏", () => {
  const input = "约好六点见，我等了二十分钟。我当时以为你不想来。";
  assert.equal(sanitize(input), input);
});
