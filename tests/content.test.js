"use strict";

const assert = require("assert");
const { TextEncoder } = require("util");

globalThis.TextEncoder = TextEncoder;
Object.defineProperty(globalThis, "crypto", {
  configurable: true,
  value: { randomUUID: () => "document-token" },
});
globalThis.location = { href: "https://example.test/" };
globalThis.innerWidth = 1280;
globalThis.innerHeight = 720;
globalThis.scrollX = 0;
globalThis.scrollY = 0;
globalThis.getComputedStyle = () => ({ visibility: "visible" });

const repeated = "x".repeat(1000);
const field = {
  tagName: "INPUT",
  innerText: repeated.repeat(2),
  textContent: repeated.repeat(2),
  disabled: false,
  hasAttribute() { return true; },
  getAttribute() { return repeated; },
};
const largeForms = Array.from({ length: 4 }, () => ({
  action: "https://example.test/submit",
  method: "post",
  elements: Array.from({ length: 200 }, () => field),
}));
const largeHeadings = Array.from({ length: 200 }, () => ({
  tagName: "H2",
  innerText: repeated.repeat(2),
}));
const largeLinks = Array.from({ length: 500 }, () => ({
  innerText: repeated.repeat(2),
  href: repeated.repeat(2),
}));

globalThis.document = {
  body: { innerText: "body" },
  documentElement: { lang: "en" },
  title: "Snapshot",
  forms: largeForms,
  links: largeLinks,
  getElementById() { return null; },
  querySelectorAll(selector) { return selector === "h1,h2,h3,h4,h5,h6" ? largeHeadings : []; },
};

let messageListener;
globalThis.browser = {
  runtime: { onMessage: { addListener(listener) { messageListener = listener; } } },
};

require("../extension/content.js");

(async () => {
assert.throws(
  () => messageListener({ type: "page.snapshot", params: { maxChars: 1000, compact: false } }),
  /Snapshot exceeds the 4 MiB result limit/,
);

document.forms = [{ action: "https://example.test/submit", method: "post", elements: [field] }];
document.links = [];
document.querySelectorAll = () => [];
const snapshot = messageListener({ type: "page.snapshot", params: { maxChars: 1000 } });
assert.strictEqual(snapshot instanceof Promise, true);

location.href = "https://example.test/settings/account";
await assert.rejects(
  () => messageListener({
    type: "page.snapshot",
    params: { maxChars: 1000 },
    expectedDocumentToken: "document-token",
    expectedUrl: "https://example.test/allowed",
  }),
  /document URL changed/i,
);

location.href = "https://example.test/allowed#section-two";
await assert.rejects(
  () => messageListener({
    type: "page.snapshot",
    params: { maxChars: 1000 },
    expectedDocumentToken: "document-token",
    expectedUrl: "https://example.test/allowed#section-one",
  }),
  /document URL changed/i,
);

location.href = "https://example.test/";
let clicks = 0;
const button = {
  tagName: "BUTTON", innerText: "Submit", isConnected: true,
  hasAttribute() { return false; },
  getAttribute() { return null; },
  matches() { return false; },
  getClientRects() { return [{}]; },
  scrollIntoView() {},
  click() { clicks += 1; },
};
document.forms = [];
document.querySelectorAll = (selector) => selector.includes("button") ? [button] : [];
document.querySelector = () => null;
const first = await messageListener({ type: "page.snapshot", params: {} });
const second = await messageListener({ type: "page.snapshot", params: {} });
assert.strictEqual(first.elements[0].ref, second.elements[0].ref);
assert.strictEqual(first.elements[0].name, "Submit");
assert.strictEqual(first.forms, undefined);
assert.strictEqual(first.links, undefined);
assert.strictEqual(first.elements[0].attributes, undefined);
const attributes = { "aria-labelledby": "label", "aria-label": "Fallback", "aria-expanded": "false" };
button.getAttribute = (key) => attributes[key] ?? null;
button.hasAttribute = (key) => key in attributes;
document.getElementById = (id) => id === "label" ? { textContent: "Send request" } : null;
document.forms = [{ action: "https://example.test/send", method: "post", elements: [button] }];
const labelled = await messageListener({ type: "page.snapshot" });
const full = await messageListener({ type: "page.snapshot", params: { compact: false } });
assert.strictEqual(labelled.elements[0].name, "Send request");
assert.strictEqual(labelled.elements[0].expanded, "false");
assert.strictEqual(full.forms[0].fields[0].ref, labelled.elements[0].ref);
assert(JSON.stringify(labelled).length < JSON.stringify(full).length);
const link = {
  ...button, tagName: "A", innerText: "Guide", href: "https://cdn.test/docs/guide",
  getAttribute: (key) => key === "href" ? "guide" : null,
};
document.querySelectorAll = (selector) => selector.includes("a[href]") ? [link] : [];
const linked = await messageListener({ type: "page.snapshot" });
assert.strictEqual(linked.elements[0].href, "https://cdn.test/docs/guide");
link.href = `https://cdn.test/${"x".repeat(1100)}`;
const longLink = await messageListener({ type: "page.snapshot" });
assert.strictEqual(longLink.elements[0].href.length, 1000);
assert.strictEqual(longLink.elements[0].hrefTruncated, true);
const hidden = { ...button, getClientRects: () => [] };
document.body.innerText = "x".repeat(1100);
document.querySelectorAll = (selector) => selector.includes("button") ?
  [hidden, ...Array.from({ length: 201 }, () => ({ ...button }))] : [];
const bounded = await messageListener({ type: "page.snapshot", params: { maxChars: 1000 } });
assert.strictEqual(bounded.elements.length, 200);
assert.strictEqual(bounded.truncation.omittedElements, 1);
assert.strictEqual(bounded.truncation.text, true);
document.body.innerText = "body";
document.querySelectorAll = (selector) => selector.includes("button") ? [button] : [];
button.getAttribute = () => null;
const batch = await messageListener({
  type: "page.actions", expectedDocumentToken: "document-token", expectedUrl: location.href,
  actions: [
    { kind: "click", selector: first.elements[0].ref },
    { kind: "click", selector: "@missing" },
    { kind: "click", selector: first.elements[0].ref },
  ],
});
assert.strictEqual(batch.completed, 1);
assert.strictEqual(clicks, 1);
assert.match(batch.error, /No element/);
assert(batch.snapshot);
button.isConnected = false;
assert.throws(() => messageListener({
  type: "page.interact", action: { kind: "click", selector: first.elements[0].ref },
}), /stale/);

button.isConnected = true;
button.getAttribute = () => null;
button.matches = () => false;
document.querySelector = (selector) => selector === "button" ? button : null;
globalThis.getComputedStyle = () => ({ visibility: "visible" });
document.readyState = "complete";
const condition = async (value) => (await messageListener({
  type: "page.wait", condition: value, expectedDocumentToken: "document-token", expectedUrl: location.href,
})).matched;
assert.strictEqual(await condition({ selector: "button", state: "enabled", text: "Submit", url: location.href }), true);
button.disabled = true;
assert.strictEqual(await condition({ selector: "button", state: "enabled" }), false);
assert.strictEqual(await condition({ selector: "missing", state: "detached" }), true);
assert.strictEqual(await condition({ selector: "missing", state: "visible" }), false);
assert.strictEqual(await condition({ selector: "button", text: "different text" }), false);
globalThis.getComputedStyle = () => ({ visibility: "hidden" });
assert.strictEqual(await condition({ selector: "button", state: "hidden" }), true);
assert.strictEqual(await condition({ selector: "button", state: "visible" }), false);
assert.strictEqual(await condition({ url: "https://other.test/" }), false);
document.readyState = "loading";
assert.strictEqual(await condition({}), false);

// Scoped snapshots read one subtree and list more ARIA widgets; page-wide snapshots do not change.
document.readyState = "complete";
globalThis.getComputedStyle = () => ({ visibility: "visible" });
const menuItem = { ...button, tagName: "DIV", innerText: "Duplicate", getAttribute: (key) => key === "role" ? "menuitem" : null };
const pageSelectors = [];
const menu = {
  ...button, tagName: "UL", innerText: "Duplicate Remove", isConnected: true,
  matches: () => false,
  querySelectorAll: (selector) => selector.includes("[role=menuitem]") ? [menuItem] : [],
};
document.querySelectorAll = (selector) => { pageSelectors.push(selector); return []; };
document.querySelector = (selector) => selector === "[role=menu]" ? menu : null;
const scoped = await messageListener({ type: "page.snapshot", params: { scope: "[role=menu]" } });
assert.strictEqual(scoped.text, "Duplicate Remove");
assert.strictEqual(scoped.scope.tag, "ul");
assert.deepStrictEqual(scoped.elements.map((element) => [element.name, element.role]), [["Duplicate", "menuitem"]]);
const byReference = await messageListener({ type: "page.snapshot", params: { scope: scoped.scope.ref } });
assert.strictEqual(byReference.elements[0].ref, scoped.elements[0].ref);
assert.deepStrictEqual(pageSelectors, []);
const unscoped = await messageListener({ type: "page.snapshot", params: {} });
assert.strictEqual(unscoped.scope, undefined);
assert(pageSelectors.length > 0 && pageSelectors.every((selector) => !selector.includes("menuitem")));
assert.throws(() => messageListener({ type: "page.snapshot", params: { scope: "#missing" } }), /No element matches/);
const scopedWait = (scope) => messageListener({ type: "page.wait", condition: {}, params: { scope } });
assert.strictEqual((await scopedWait("#missing")).matched, false);
assert.strictEqual((await scopedWait("[role=menu]")).snapshot.scope.tag, "ul");

// A form can have associated controls elsewhere in the document.
const inside = { ...button, innerText: "Save" };
const outside = { ...button, innerText: "Outside" };
const scopedForm = {
  ...menu, tagName: "FORM", elements: [outside, inside], action: "/save", method: "post",
  matches: (selector) => selector === "form",
  contains: (element) => element === inside,
  querySelectorAll: (selector) => selector.includes("button") ? [inside] : [],
};
document.querySelector = (selector) => selector === "#settings" ? scopedForm : null;
const fullScope = await messageListener({ type: "page.snapshot", params: { scope: "#settings", compact: false } });
assert.deepStrictEqual(fullScope.forms.map((form) => form.fields.map((field) => field.text)), [["Save"]]);
assert.strictEqual(fullScope.forms[0].fields[0].ref, fullScope.elements[0].ref);

// A combined operation checks later selectors before it acts and takes no snapshot with the batch.
document.createDocumentFragment = () => ({
  querySelector(selector) { if (selector.includes("=Save")) throw new SyntaxError("invalid selector"); },
});
document.querySelector = () => button;
button.disabled = false;
const clicksBefore = clicks;
const batchMessage = {
  type: "page.actions", snapshot: false, expectedDocumentToken: "document-token", expectedUrl: location.href,
  actions: [{ kind: "click", selector: "button" }],
};
await assert.rejects(
  () => messageListener({ ...batchMessage, checkSelectors: ["@stale-reference", "text=Save"] }),
  /Invalid CSS selector: text=Save/,
);
assert.strictEqual(clicks, clicksBefore);
const actedOnly = await messageListener({ ...batchMessage, checkSelectors: ["[role=dialog]"] });
assert.deepStrictEqual(actedOnly, { documentToken: "document-token", results: [{ performed: "click" }], completed: 1, error: undefined });

// Text replacement selects only the editor, inserts through the browser and reports no page text.
const commands = [];
let selected;
let applyInput = (text) => { editor.innerText = editor.textContent = text; };
const editor = {
  isContentEditable: true, isConnected: true, parentElement: null,
  innerText: "old query\n", textContent: "old query\n",
  focus() { document.activeElement = editor; },
  contains: (node) => node === editor,
};
document.createRange = () => ({ selectNodeContents(node) { this.node = node; } });
globalThis.getSelection = () => ({
  get rangeCount() { return selected ? 1 : 0; },
  get anchorNode() { return selected; },
  get focusNode() { return selected; },
  removeAllRanges() { selected = undefined; },
  addRange(range) { selected = range.node; },
});
document.execCommand = (command, _ui, text) => { commands.push(command); applyInput(text); return true; };
document.querySelector = (selector) => ({ ".cm-content": editor, ".cm-editor": wrapper, ".cm-line": line })[selector] || null;
const wrapper = { isContentEditable: false, isConnected: true, querySelectorAll: () => [editor, line] };
const line = { isContentEditable: true, isConnected: true, parentElement: editor };
const replace = (selector, text) => messageListener({
  type: "page.replaceText", selector, text, expectedDocumentToken: "document-token", expectedUrl: location.href,
});
assert.deepStrictEqual(
  await replace(".cm-content", "sum(\n\n  up{job=\"api\"})\r\n"),
  { documentToken: "document-token", performed: "replace_text", status: "verified" },
);
assert.strictEqual(selected, editor);
assert.strictEqual((await replace(".cm-editor", "sum(up)")).status, "verified");
applyInput = () => { editor.innerText = editor.textContent = ""; };
assert.strictEqual((await replace(".cm-content", "")).status, "verified");
assert.deepStrictEqual(commands, ["insertText", "insertText", "delete"]);
editor.innerText = editor.textContent = "kept";
applyInput = () => {};
const unchanged = await replace(".cm-content", "ignored");
assert.strictEqual(unchanged.status, "unchanged");
applyInput = (text) => { editor.innerText = editor.textContent = `${text})`; };
const inconclusive = await replace(".cm-content", "rate(up[5m]");
assert.strictEqual(inconclusive.status, "inconclusive");
assert.match(inconclusive.message, /scoped snapshot or a screenshot/);
assert(!JSON.stringify([unchanged, inconclusive]).includes("kept"));
applyInput = (text) => {
  editor.innerText = text;
  editor.textContent = `${text}hidden stale text`;
};
assert.strictEqual((await replace(".cm-content", "sum(up)")).status, "inconclusive");
// No text changes when the target is a part of an editor, is not an editor, or cannot take focus.
const commandCount = commands.length;
await assert.rejects(() => replace(".cm-line", "x"), /part of an editor/);
wrapper.querySelectorAll = () => [];
await assert.rejects(() => replace(".cm-editor", "x"), /not a contenteditable editor/);
const originalUrl = location.href;
editor.focus = () => {
  document.activeElement = editor;
  location.href = "https://example.test/other";
};
await assert.rejects(() => replace(".cm-content", "x"), /could not be selected/);
location.href = originalUrl;
editor.focus = () => { document.activeElement = button; };
await assert.rejects(() => replace(".cm-content", "x"), /did not take focus; no text was changed/);
assert.strictEqual(commands.length, commandCount);

console.log("content tests passed");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
