import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const fixture = JSON.parse(await readFile(new URL("../src/demo-case.json", import.meta.url), "utf8"));
const results = [];
const check = (id, name, operation) => {
  operation();
  results.push({ id, name, status: "passed" });
};

check("T02", "虚构演示有独立重开标识", () => {
  assert.equal(fixture.label, "虚构互动示例");
  assert.ok(fixture.caseId.length > 0);
});
check("T06", "所有演示来源都指向本席有效句子", () => {
  for (const side of ["A", "B"]) {
    const seat = fixture.seats[side];
    const valid = new Set(seat.sentences.map((item) => item.id));
    const groups = [...seat.privateAnalysis.claims, ...seat.privateAnalysis.feelings, ...seat.privateAnalysis.reasoning];
    for (const item of groups) for (const ref of item.refs) assert.ok(valid.has(ref), `${ref} 越界`);
  }
  for (const item of [...fixture.jointReport.overlap, ...fixture.jointReport.differences]) {
    assert.ok(item.refs.includes("CA") && item.refs.includes("CB"), "共同项必须引用双方已授权卡");
  }
});
check("T06-variant", "相反记忆不被合并成事实", () => {
  const variant = fixture.variants.find((item) => item.name === "分歧保留");
  assert.notEqual(variant.approvedAEvent, variant.approvedBEvent);
  assert.ok(variant.expected.includes("分别标出"));
});
check("T08", "公共候选不含被撤回私有细节", () => {
  const variant = fixture.variants.find((item) => item.name === "共同页来源隔离");
  const publicText = JSON.stringify(fixture.exerciseCandidate);
  const jointText = JSON.stringify(fixture.jointReport);
  for (const privateText of variant.privateOnly) {
    assert.ok(!publicText.includes(privateText), `公共候选含 ${privateText}`);
    assert.ok(!jointText.includes(privateText), `共同结果含 ${privateText}`);
  }
});
check("T15-fixture", "拒收点评没有进入可发布示例", () => {
  assert.ok(fixture.commentExamples.reject.reason.length > 0);
  assert.ok(!Object.hasOwn(fixture.commentExamples.publishable, "reason"));
});

console.log(JSON.stringify({ fixtureVersion: fixture.fixtureVersion, passed: results.length, results }, null, 2));
