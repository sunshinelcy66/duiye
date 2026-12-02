import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import ts from "typescript";

const require = createRequire(new URL("../src/Room.tsx", import.meta.url));
const React = require("react");
const { act, create } = require("react-test-renderer");
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let apiHandler;
class ApiError extends Error {
  constructor(status, code) { super(code); this.status = status; }
}
const source = await readFile(new URL("../src/Room.tsx", import.meta.url), "utf8");
const output = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
}).outputText;
const shareSource = await readFile(new URL("../src/SharePreview.tsx", import.meta.url), "utf8");
const shareOutput = ts.transpileModule(shareSource, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
}).outputText;
const shareModule = { exports: {} };
new Function("require", "module", "exports", shareOutput)(require, shareModule, shareModule.exports);
const roomModule = { exports: {} };
new Function("require", "module", "exports", output)((id) => {
  if (id === "react" || id === "react/jsx-runtime") return require(id);
  if (id === "./api") return { api: (path, options) => apiHandler(path, options), ApiError, errorMessage: error => error.message };
  if (id === "../lib/sanitize") return { sanitize: value => value, hasSafetyRisk: () => false };
  if (id === "./SharePreview") return shareModule.exports;
  throw new Error(`Unexpected import: ${id}`);
}, roomModule, roomModule.exports);
const { Room } = roomModule.exports;

const feeling = { maybe: "你提到尴尬，可能也有一点被晾着的失落。", refs: ["A1"], check: "这接近当时的感觉吗？" };
const rawAnalysis = {
  feelings: [feeling],
  proposedCard: { event: "我等了很久。", impact: "尴尬和失落。", need: "希望提前收到消息。" },
};
const text = node => (node.children || []).map(child => typeof child === "string" ? child : text(child)).join("").replace(/\s+/g, " ").trim();
const allText = renderer => text(renderer.toJSON());
async function click(renderer, label) {
  const button = renderer.root.findAllByType("button").find(item => text(item).includes(label));
  assert.ok(button, `找不到按钮：${label}`);
  await act(async () => { button.props.onClick(); });
}
async function mount(roomId) {
  let renderer;
  await act(async () => { renderer = create(React.createElement(Room, { navigate() {}, roomId })); });
  return renderer;
}
function roomStatus(role, overrides = {}) {
  return {
    roomId: "room-1", role, revision: 1, state: "active", pairConfirmed: true, paused: false,
    seats: { A: { joined: true, confirmed: true, sealed: false }, B: { joined: true, confirmed: true, sealed: false } },
    own: { entryVersion: 1, aiConsent: true, analysis: role === "A" ? rawAnalysis : null, analysisCorrections: [], cardDraft: null },
    other: {}, expiresAt: "2026-11-28T00:00:00.000Z", ...overrides,
  };
}
function projectedAnalysis(corrections) {
  if (!corrections.length) return rawAnalysis;
  return {
    feelings: [],
    proposedCard: { ...rawAnalysis.proposedCard, impact: "尴尬。" },
  };
}
function aStatus(store) {
  return roomStatus("A", {
    seats: store.sealed
      ? { A: { joined: true, confirmed: true, sealed: true }, B: { joined: true, confirmed: true, sealed: false } }
      : { A: { joined: true, confirmed: true, sealed: false }, B: { joined: true, confirmed: true, sealed: false } },
    own: {
      entryVersion: 1, aiConsent: true, analysis: projectedAnalysis(store.corrections), analysisCorrections: store.corrections,
      cardDraft: store.sealed ? null : store.cardDraft,
      card: store.sealed ? store.sealedCard : null,
    },
  });
}
function useAStore() {
  const store = { corrections: [], cardDraft: null, sealedCard: null, sealed: false };
  apiHandler = async (path, options = {}) => {
    if (path.endsWith("/status")) return aStatus(store);
    if (path.endsWith("/me/analysis/corrections") && options.method === "PUT") {
      store.corrections = JSON.parse(options.body).removedFeelings;
      store.cardDraft = JSON.parse(options.body).cardDraft;
      return { corrections: store.corrections, cardDraft: store.cardDraft };
    }
    if (path.endsWith("/me/seal") && options.method === "POST") {
      store.sealedCard = JSON.parse(options.body).card;
      store.sealed = true;
      return { ok: true };
    }
    throw new Error(`Unexpected A request: ${options.method || "GET"} ${path}`);
  };
  return store;
}
function useBStore(store) {
  apiHandler = async path => {
    if (path.endsWith("/status")) {
      return roomStatus("B", {
        seats: { A: { joined: true, confirmed: true, sealed: true }, B: { joined: true, confirmed: true, sealed: true } },
        own: { entryVersion: 1, aiConsent: false, analysis: null, analysisCorrections: [], card: { event: "我晚到了。", impact: "担心安排变化。", need: "希望提前说明。" } },
        other: { card: store.sealedCard },
      });
    }
    throw new Error(`Unexpected B request: ${path}`);
  };
}
function browserWindow() {
  return {
    location: { search: "", origin: "http://local" },
    setInterval: () => 1,
    clearInterval() {},
    addEventListener() {},
    removeEventListener() {},
  };
}

test("T08 删除推测持久化到当前稿件，刷新、签封请求和另一席卡片均不串用", async () => {
  const originalWindow = globalThis.window;
  globalThis.window = browserWindow();
  try {
    const store = useAStore();
    const rendererA = await mount("room-1");
    await click(rendererA, "这个推测不像我，删除");
    assert.equal(store.corrections.length, 1);
    assert.ok(!rendererA.root.findAllByType("textarea").some(item => String(item.props.value).includes("失落")));
    await act(async () => rendererA.unmount());

    const refreshedA = await mount("room-1");
    assert.ok(store.cardDraft);
    assert.ok(!JSON.stringify(store.cardDraft).includes("失落"));
    assert.ok(!refreshedA.root.findAllByType("button").some(item => text(item).includes("这个推测不像我")));
    await click(refreshedA, "写下愿意分享的一句");
    assert.ok(!refreshedA.root.findAllByType("textarea").some(item => String(item.props.value).includes("失落")));
    await click(refreshedA, "预览对方所见");
    await click(refreshedA, "确认，签封这一页");
    assert.ok(store.sealedCard);
    assert.ok(!JSON.stringify(store.sealedCard).includes("失落"));
    await act(async () => refreshedA.unmount());

    useBStore(store);
    const rendererB = await mount("room-1");
    assert.ok(allText(rendererB).includes("我等了很久。"));
    assert.ok(!allText(rendererB).includes("失落"));
    await act(async () => rendererB.unmount());
  } finally {
    globalThis.window = originalWindow;
  }
});

test("T08 删除 AI 推测时保留用户自己改写的分享卡字段", async () => {
  const originalWindow = globalThis.window;
  globalThis.window = browserWindow();
  try {
    const store = useAStore();
    const rendererA = await mount("room-1");
    await click(rendererA, "写下愿意分享的一句");
    assert.ok(rendererA.root.findAllByType("textarea").some(item => item.props.value === ""));
    const userText = "我承认我也有失落，但这是我自己的描述。";
    const impact = rendererA.root.findAllByType("textarea").find(item => item.props.value === "");
    assert.ok(impact);
    await act(async () => { impact.props.onChange({ target: { value: userText } }); });
    await click(rendererA, "返回页边批注");
    await click(rendererA, "这个推测不像我，删除");
    assert.equal(store.corrections.length, 1);
    await click(rendererA, "写下愿意分享的一句");
    assert.ok(rendererA.root.findAllByType("textarea").some(item => item.props.value === userText));
    await act(async () => rendererA.unmount());
    const refreshedA = await mount("room-1");
    await click(refreshedA, "写下愿意分享的一句");
    assert.ok(refreshedA.root.findAllByType("textarea").some(item => item.props.value === userText));
    await click(refreshedA, "预览对方所见");
    await click(refreshedA, "确认，签封这一页");
    assert.equal(store.sealedCard.impact, userText);
    await act(async () => refreshedA.unmount());

    useBStore(store);
    const rendererB = await mount("room-1");
    assert.ok(allText(rendererB).includes(userText));
    await act(async () => rendererB.unmount());
  } finally {
    globalThis.window = originalWindow;
  }
});
