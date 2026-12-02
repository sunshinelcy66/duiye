import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import ts from "typescript";

const require = createRequire(new URL("../src/Solo.tsx", import.meta.url));
const React = require("react");
const { act, create } = require("react-test-renderer");
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const source = await readFile(new URL("../src/Solo.tsx", import.meta.url), "utf8");
const output = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
}).outputText;
const module = { exports: {} };
new Function("require", "module", "exports", output)((id) => {
  if (id === "react" || id === "react/jsx-runtime") return require(id);
  if (id === "./ReadingSettings") return { ReadingSettings: () => null };
  throw new Error(`Unexpected import: ${id}`);
}, module, module.exports);
const { Solo } = module.exports;
const text = node => (node.children || []).map(child => typeof child === "string" ? child : text(child)).join("").replace(/\s+/g, " ").trim();
const allText = renderer => text(renderer.toJSON());
async function click(renderer, label) {
  const button = renderer.root.findAllByType("button").find(item => text(item).includes(label));
  assert.ok(button, `找不到按钮：${label}`);
  await act(async () => { button.props.onClick(); });
}

test("独处路径无需写字或邀请，可翻页并随时结束", async () => {
  let renderer;
  await act(async () => { renderer = create(React.createElement(Solo, { onHome() {}, onRoom() {} })); });
  assert.equal(renderer.root.findAllByType("textarea").length, 0);
  assert.ok(allText(renderer).includes("六点二十，食堂门口"));
  await click(renderer, "翻到另一边看看");
  assert.ok(allText(renderer).includes("同一晚，汇报室里"));
  assert.ok(allText(renderer).includes("现实里的那个人怎么想，仍要由本人说"));
  await click(renderer, "今天读到这里");
  assert.ok(allText(renderer).includes("你可以停在这一页"));
  assert.ok(allText(renderer).includes("不用分享，不用和好，也不用邀请谁"));
  await act(async () => renderer.unmount());
});
