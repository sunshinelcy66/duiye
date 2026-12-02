import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import ts from "typescript";

const require = createRequire(new URL("../src/Demo.tsx", import.meta.url));
const React = require("react");
const { act, create } = require("react-test-renderer");
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const fixture = JSON.parse(await readFile(new URL("../src/demo-case.json", import.meta.url), "utf8"));
const source = await readFile(new URL("../src/Demo.tsx", import.meta.url), "utf8");
const output = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText;
const shareSource = await readFile(new URL("../src/SharePreview.tsx", import.meta.url), "utf8");
const shareOutput = ts.transpileModule(shareSource, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText;
const shareModule = { exports: {} };
new Function("require", "module", "exports", shareOutput)(require, shareModule, shareModule.exports);
const demoModule = { exports: {} };
new Function("require", "module", "exports", output)((id) => id === "./demo-case.json" ? fixture : id === "./SharePreview" ? shareModule.exports : require(id), demoModule, demoModule.exports);
const { Demo } = demoModule.exports;

const text = (node) => (node.children || []).map((child) => typeof child === "string" ? child : text(child)).join("").replace(/\s+/g, " ").trim();
const allText = (renderer) => text(renderer.toJSON());
async function mount() {
  let renderer;
  await act(async () => { renderer = create(React.createElement(Demo, { onHome() {}, onCommunity() {} })); });
  return renderer;
}
async function click(renderer, label) {
  const button = renderer.root.findAllByType("button").find((item) => text(item).includes(label));
  assert.ok(button, `找不到按钮：${label}`);
  await act(async () => { button.props.onClick(); });
}
async function reachReflection(renderer) {
  await click(renderer, "等待影响了我的晚餐安排");
  await click(renderer, "翻到另一页");
  await click(renderer, "我等的人");
  await click(renderer, "这个推测不像我");
  assert.ok(!allText(renderer).includes("可能也有一点被晾着的失落"));
  await click(renderer, "预览对方所见");
  await click(renderer, "确认，签封这一页");
  await click(renderer, "看两页相遇");
  assert.ok(allText(renderer).includes("来源：CA、CB"));
  await click(renderer, "试着用我的话说");
}

test("T02/T08/T12 单人演示删除推测、换座更正与同版双签完整执行", async () => {
  const renderer = await mount();
  await reachReflection(renderer);
  await click(renderer, "预览并发送给 A");
  await click(renderer, "我想换个说法");
  assert.ok(allText(renderer).includes(fixture.reflection.recipientCorrection));
  await click(renderer, "发送这次复述");
  assert.ok(allText(renderer).includes("接近我的意思"));
  await click(renderer, "去订一件小事");
  await click(renderer, "A 愿意试一次");
  assert.ok(allText(renderer).includes("当前为草案"));
  await click(renderer, "B 愿意试一次");
  assert.ok(allText(renderer).includes("双方已确认，小约定生效"));
  await act(async () => renderer.unmount());
});

test("T06/T08 修改签封卡会停用不相符的预制共同报告", async () => {
  const renderer = await mount();
  await click(renderer, "等待影响了我的晚餐安排");
  await click(renderer, "翻到另一页");
  await click(renderer, "我等的人");
  const eventInput = renderer.root.findAllByType("textarea").find((item) => item.props.value === fixture.seats.A.approvedCard.event);
  await act(async () => { eventInput.props.onChange({ target: { value: "我记得我们只是提过见面，还没有定。" } }); });
  await click(renderer, "预览对方所见");
  await click(renderer, "确认，签封这一页");
  await click(renderer, "看两页相遇");
  const rendered = allText(renderer);
  assert.ok(rendered.includes("预制共同报告已停用"));
  assert.ok(!rendered.includes(fixture.jointReport.overlap[0].text));
  await act(async () => renderer.unmount());
});
