"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const test = require("node:test");
const { webcrypto } = require("node:crypto");

async function harness() {
  let nativeListener, uiListener;
  let info = { documentToken: "document", url: "https://example.test/", title: "Test", readyState: "complete" };
  let getInfo = () => info;
  let probe = () => ({ matched: true, snapshot: { text: "ready" } });
  let navigate = () => { info = { ...info, documentToken: "next", url: "https://next.test/" }; };
  let act = (message) => ({ results: message.actions.map(() => ({ performed: "click" })), completed: message.actions.length });
  let navigations = 0;
  let nextId = 0;
  const sent = [];
  const pending = new Map();
  const context = vm.createContext({
    crypto: webcrypto, URL, console, setTimeout, clearTimeout,
    browser: {
      runtime: {
        getManifest: () => ({ version: "test" }),
        onMessage: { addListener: (listener) => { uiListener = listener; } },
        connectNative: () => ({
          onMessage: { addListener: (listener) => { nativeListener = listener; } },
          onDisconnect: { addListener() {} },
          postMessage(message) {
            if (message.type === "bridge.response") {
              // Copy across the VM realm so that strict deep comparisons work.
              pending.get(message.id)(JSON.parse(JSON.stringify(message)));
              pending.delete(message.id);
            }
          },
          disconnect() {},
        }),
      },
      storage: { local: { async get() { return {}; }, async set() {} } },
      action: { async setBadgeText() {}, async setBadgeBackgroundColor() {}, async openPopup() {} },
      alarms: { create() {}, async clear() {}, onAlarm: { addListener() {} } },
      windows: { async update() {} },
      tabs: {
        onRemoved: { addListener() {} }, onUpdated: { addListener() {} },
        async get() { return { windowId: 1 }; },
        async sendMessage(_tabId, message) {
          if (message.type === "document.info") return getInfo();
          sent.push(message);
          if (message.type === "page.wait") return probe(message);
          if (message.type === "page.snapshot") return { text: "snapshot" };
          if (message.type === "page.actions") return act(message);
          if (message.type === "page.replaceText") return { performed: "replace_text", status: "verified" };
          if (message.type === "page.interact" && message.action.kind === "navigate") {
            navigations += 1;
            navigate();
            return { performed: "navigate" };
          }
          throw new Error(`Unexpected message ${message.type}`);
        },
      },
    },
  });
  for (const file of ["shared/policy.js", "shared/rule-model.js", "background.js"]) {
    vm.runInContext(fs.readFileSync(require.resolve(`../extension/${file}`), "utf8"), context);
  }
  await new Promise((resolve) => setImmediate(resolve));
  function request(method, params = {}) {
    const id = String(++nextId);
    return new Promise((resolve) => {
      pending.set(id, resolve);
      nativeListener({ type: "bridge.request", id, method, clientId: "client", params });
    });
  }
  // Plain copies of the content-script messages of one type, comparable across the VM realm.
  const sentOf = (type) => JSON.parse(JSON.stringify(sent.filter((message) => message.type === type)));
  const grants = async () => JSON.parse(JSON.stringify((await uiListener({ type: "ui.state" })).grants));
  async function grant(capabilities, lifetime = "tab_session") {
    const response = await request("grants.request", {
      tabId: 1, capabilities, lifetime, agent: "Agent", model: "Model", harness: "Harness", reason: "Test waits",
    });
    assert.equal(response.ok, true);
    const state = await uiListener({ type: "pending.approve", requestId: response.result.requestId, lifetime });
    return state.grants.at(-1).id;
  }
  return {
    request, grant, ui: (message) => uiListener(message),
    setInfo: (value) => { getInfo = value; },
    setProbe: (value) => { probe = value; },
    setNavigate: (value) => { navigate = value; },
    setAct: (value) => { act = value; },
    sentOf, grants,
    navigations: () => navigations,
    info: () => info,
  };
}

test("wait retries unavailable content scripts and pending conditions, consuming once on success", async () => {
  const h = await harness();
  await h.grant(["READ"], "once");
  let infoCalls = 0, probes = 0;
  h.setInfo(() => { if (++infoCalls === 1) throw new Error("No receiver"); return h.info(); });
  h.setProbe((message) => {
    assert.equal(message.expectedDocumentToken, "document");
    return { matched: ++probes === 2, snapshot: { text: "now ready" } };
  });
  const response = await h.request("page.wait", { tabId: 1, waitFor: { selector: "button", state: "enabled" }, timeoutMs: 1000 });
  assert.equal(response.ok, true);
  assert.equal(response.result.status, "ready");
  assert.equal(response.result.snapshot.text, "now ready");
  assert.equal((await h.ui({ type: "ui.state" })).grants.length, 0);
});

test("timeout preserves once grants and bounds a content request that never settles", async () => {
  const h = await harness();
  await h.grant(["READ"], "once");
  h.setProbe(() => ({ matched: false }));
  const unmatched = await h.request("page.wait", { tabId: 1, timeoutMs: 20 });
  assert.equal(unmatched.result.status, "timeout");
  assert.equal((await h.ui({ type: "ui.state" })).grants.length, 1);
  h.setProbe(() => new Promise(() => {}));
  const hung = await h.request("page.wait", { tabId: 1, timeoutMs: 20 });
  assert.equal(hung.result.status, "timeout");
  assert.equal((await h.ui({ type: "ui.state" })).grants.length, 1);
});

test("revocation during the probe suppresses the snapshot", async () => {
  const h = await harness();
  const grantId = await h.grant(["READ"]);
  let release;
  h.setProbe(() => new Promise((resolve) => { release = resolve; }));
  const waiting = h.request("page.wait", { tabId: 1, timeoutMs: 1000 });
  await new Promise((resolve) => setImmediate(resolve));
  assert(release);
  await h.ui({ type: "grant.revoke", grantId });
  release({ matched: true, snapshot: { text: "private" } });
  const response = await waiting;
  assert.equal(response.ok, false);
  assert.match(response.error.message, /READ access is required/);
  assert.equal(response.result, undefined);
});

test("document grants cannot authorize a replacement document", async () => {
  const h = await harness();
  await h.grant(["READ"], "document");
  h.setInfo(() => ({ ...h.info(), documentToken: "replacement" }));
  h.setProbe(() => { throw new Error("Must not inspect unauthorized content"); });
  const response = await h.request("page.wait", { tabId: 1, timeoutMs: 20 });
  assert.equal(response.ok, false);
  assert.match(response.error.message, /READ access is required/);
});

test("snapshot waits return the matched snapshot without a second read", async () => {
  const h = await harness();
  await h.grant(["READ"]);
  const response = await h.request("page.snapshot", { tabId: 1, waitFor: {}, timeoutMs: 20 });
  assert.equal(response.result.text, "ready");
});

test("navigation waits for replacement document and never retries the mutation", async () => {
  const h = await harness();
  await h.grant(["INTERACT"]);
  const ready = await h.request("page.navigate", { tabId: 1, url: "https://next.test/", timeoutMs: 100 });
  assert.equal(ready.result.wait.status, "ready");
  assert.equal(h.navigations(), 1);
  h.setNavigate(() => h.setInfo(() => new Promise(() => {})));
  const timeout = await h.request("page.navigate", { tabId: 1, url: "https://last.test/", timeoutMs: 20 });
  assert.equal(timeout.ok, true);
  assert.equal(timeout.result.url, "https://last.test/");
  assert.equal(timeout.result.wait.status, "timeout");
  assert.equal(h.navigations(), 2);
});

test("navigation to the current fragment is ready without replacing the document", async () => {
  for (const fragment of ["#details", "#"]) {
    const h = await harness();
    const url = `https://example.test/${fragment}`;
    h.setInfo(() => ({ ...h.info(), url }));
    h.setNavigate(() => {});
    await h.grant(["INTERACT"]);
    const response = await h.request("page.navigate", { tabId: 1, url, timeoutMs: 20 });
    assert.equal(response.result.wait.status, "ready");
    assert.equal(h.navigations(), 1);
  }
});

test("invalid wait timeout fails before navigation", async () => {
  const h = await harness();
  await h.grant(["INTERACT"]);
  const response = await h.request("page.navigate", { tabId: 1, url: "https://next.test/", timeoutMs: 30000 });
  assert.equal(response.ok, false);
  assert.equal(h.navigations(), 0);
});

const CLICK = [{ kind: "click", selector: "button" }];

test("action batch with a wait acts once, probes with snapshot options only, and returns one snapshot", async () => {
  const h = await harness();
  await h.grant(["READ", "INTERACT"]);
  let probes = 0;
  h.setProbe(() => ({ matched: ++probes === 2, snapshot: { text: "dialog" } }));
  const response = await h.request("page.actionsThenWait", {
    tabId: 1, actions: CLICK, waitFor: { selector: "[role=dialog]" }, timeoutMs: 1000, scope: "[role=dialog]",
  });
  assert.equal(response.result.completed, 1);
  assert.deepEqual(response.result.wait, { status: "ready" });
  assert.deepEqual(response.result.snapshot, { text: "dialog" });
  const [batch, ...rest] = h.sentOf("page.actions");
  assert.equal(rest.length, 0);
  assert.equal(batch.snapshot, false);
  assert.deepEqual(batch.checkSelectors, ["[role=dialog]", "[role=dialog]"]);
  for (const message of h.sentOf("page.wait")) {
    assert.deepEqual(message, {
      type: "page.wait", condition: { selector: "[role=dialog]" }, params: { scope: "[role=dialog]" },
      expectedDocumentToken: "document", expectedUrl: "https://example.test/",
    });
  }
});

test("a wait timeout, lost READ or failed action keeps the completed actions and repeats nothing", async () => {
  const h = await harness();
  await h.grant(["INTERACT"]);
  const readGrant = await h.grant(["READ"]);
  h.setProbe(() => ({ matched: false }));
  const timeout = await h.request("page.actionsThenWait", { tabId: 1, actions: CLICK, waitFor: {}, timeoutMs: 20 });
  assert.equal(timeout.ok, true);
  assert.equal(timeout.result.completed, 1);
  assert.equal(timeout.result.wait.status, "timeout");
  assert.equal(timeout.result.snapshot, undefined);

  h.setAct((message) => ({ results: [], completed: 0, error: `No element matches selector: ${message.actions[0].selector}` }));
  const failed = await h.request("page.actionsThenWait", { tabId: 1, actions: CLICK, waitFor: {}, timeoutMs: 20 });
  assert.equal(failed.result.wait.status, "skipped");
  assert.equal(h.sentOf("page.wait").length > 0, true);
  const probesBeforeRevocation = h.sentOf("page.wait").length;

  // The user revokes READ while the batch runs.
  h.setAct(async () => { await h.ui({ type: "grant.revoke", grantId: readGrant }); return { results: [{ performed: "click" }], completed: 1 }; });
  h.setProbe(() => { throw new Error("Must not inspect unauthorized content"); });
  const revoked = await h.request("page.actionsThenWait", { tabId: 1, actions: CLICK, waitFor: {}, timeoutMs: 1000 });
  assert.equal(revoked.ok, true);
  assert.equal(revoked.result.completed, 1);
  assert.equal(revoked.result.wait.status, "error");
  assert.match(revoked.result.wait.message, /READ access is required/);
  assert.equal(h.sentOf("page.wait").length, probesBeforeRevocation);
  assert.equal(h.sentOf("page.actions").length, 3);
});

test("a batch without READ fails before it acts and spends no grant", async () => {
  const h = await harness();
  await h.grant(["INTERACT"], "once");
  const response = await h.request("page.actionsThenWait", { tabId: 1, actions: CLICK, waitFor: {}, timeoutMs: 20 });
  assert.equal(response.ok, false);
  assert.match(response.error.message, /READ access is required/);
  assert.equal(h.sentOf("page.actions").length, 0);
  assert.equal((await h.grants()).length, 1);
});

test("one one-use grant with both capabilities authorizes the batch and its later snapshot", async () => {
  const h = await harness();
  const spare = await h.grant(["INTERACT"], "once");
  await h.grant(["READ", "INTERACT"], "once");
  let release;
  h.setProbe(() => new Promise((resolve) => { release = resolve; }));
  const running = h.request("page.actionsThenWait", { tabId: 1, actions: CLICK, waitFor: {}, timeoutMs: 1000 });
  for (let attempt = 0; attempt < 100 && !release; attempt += 1) await new Promise((resolve) => setImmediate(resolve));
  assert(release, "The wait did not probe with the held grant");
  // Another request cannot spend the held grant during the wait.
  const concurrent = await h.request("page.snapshot", { tabId: 1 });
  assert.equal(concurrent.ok, false);
  assert.match(concurrent.error.message, /READ access is required/);
  release({ matched: true, snapshot: { text: "after" } });
  const response = await running;
  assert.equal(response.result.wait.status, "ready");
  assert.equal(response.result.snapshot.text, "after");
  // The shared grant served both capabilities; the INTERACT-only grant was not needed.
  assert.deepEqual((await h.grants()).map((grant) => grant.id), [spare]);
});

test("reusable grants are selected before one-use grants, which a timeout then preserves", async () => {
  const h = await harness();
  const spare = await h.grant(["READ"], "once");
  const once = await h.grant(["READ", "INTERACT"], "once");
  const reusable = await h.grant(["INTERACT", "SCREENSHOT"]);
  h.setProbe(() => ({ matched: false }));
  const timeout = await h.request("page.actionsThenWait", { tabId: 1, actions: CLICK, waitFor: {}, timeoutMs: 20 });
  assert.equal(timeout.result.wait.status, "timeout");
  // INTERACT came from the reusable grant, so the one-use grant still holds READ for a snapshot.
  assert.deepEqual((await h.grants()).map((grant) => grant.id), [spare, once, reusable]);
  h.setProbe(() => ({ matched: true, snapshot: { text: "ready" } }));
  const ready = await h.request("page.actionsThenWait", { tabId: 1, actions: CLICK, waitFor: {}, timeoutMs: 20 });
  assert.equal(ready.result.wait.status, "ready");
  assert.deepEqual((await h.grants()).map((grant) => grant.id), [once, reusable]);
});

test("a waited batch uses its reserved READ grant before an unrelated one-use READ grant", async () => {
  const h = await harness();
  const spare = await h.grant(["READ"], "once");
  await h.grant(["READ", "INTERACT"], "once");
  const response = await h.request("page.actionsThenWait", { tabId: 1, actions: CLICK, waitFor: {} });
  assert.equal(response.result.wait.status, "ready");
  assert.deepEqual((await h.grants()).map((grant) => grant.id), [spare]);
});

test("navigation with a wait needs READ that continues after navigation", async () => {
  const h = await harness();
  await h.grant(["INTERACT"]);
  await h.grant(["READ"], "document");
  const response = await h.request("page.navigateThenWait", { tabId: 1, url: "https://next.test/", waitFor: {}, timeoutMs: 20 });
  assert.equal(response.ok, false);
  assert.match(response.error.message, /READ access that continues after navigation/);
  assert.equal(h.navigations(), 0);
});

test("navigation with a wait navigates once and checks the condition on the destination only", async () => {
  const h = await harness();
  await h.grant(["READ", "INTERACT"]);
  h.setProbe((message) => {
    assert.equal(message.expectedDocumentToken, "next");
    return { matched: true, snapshot: { text: "destination" } };
  });
  const ready = await h.request("page.navigateThenWait", {
    tabId: 1, url: "https://next.test/", waitFor: { text: "Welcome" }, timeoutMs: 1000, scope: "main",
  });
  assert.deepEqual(ready.result.wait, { status: "ready" });
  assert.equal(ready.result.snapshot.text, "destination");
  assert.deepEqual(h.sentOf("page.interact")[0].checkSelectors, ["main"]);
  assert.deepEqual(h.sentOf("page.wait")[0].params, { scope: "main" });

  h.setNavigate(() => h.setInfo(() => ({ ...h.info(), documentToken: "last", url: "https://last.test/" })));
  h.setProbe(() => ({ matched: false }));
  const timeout = await h.request("page.navigateThenWait", { tabId: 1, url: "https://last.test/", waitFor: { text: "Never" }, timeoutMs: 20 });
  assert.equal(timeout.ok, true);
  assert.equal(timeout.result.url, "https://last.test/");
  assert.equal(timeout.result.wait.status, "timeout");
  assert.equal(h.navigations(), 2);
});

test("scoped snapshots send the scope to the content script and reject an invalid one", async () => {
  const h = await harness();
  const spare = await h.grant(["READ"], "once");
  const invalid = await h.request("page.scopedSnapshot", { tabId: 1, scope: "" });
  assert.equal(invalid.ok, false);
  assert.match(invalid.error.message, /scope must contain/);
  assert.deepEqual((await h.grants()).map((grant) => grant.id), [spare]);
  const response = await h.request("page.scopedSnapshot", { tabId: 1, maxChars: 5000, scope: "#panel" });
  assert.equal(response.result.text, "snapshot");
  assert.deepEqual(h.sentOf("page.snapshot")[0].params, { maxChars: 5000, scope: "#panel" });
  await h.grant(["READ"]);
  const waited = await h.request("page.scopedWait", { tabId: 1, waitFor: {}, timeoutMs: 20, scope: "#panel" });
  assert.equal(waited.result.status, "ready");
  assert.deepEqual(h.sentOf("page.wait")[0].params, { scope: "#panel" });
});

test("text replacement needs INTERACT only and returns the content-script result", async () => {
  const h = await harness();
  await h.grant(["INTERACT"], "once");
  const response = await h.request("page.replaceText", { tabId: 1, selector: ".cm-content", text: "up" });
  assert.equal(response.ok, true);
  assert.equal(response.result.status, "verified");
  assert.deepEqual(h.sentOf("page.replaceText")[0], {
    type: "page.replaceText", selector: ".cm-content", text: "up",
    expectedDocumentToken: "document", expectedUrl: "https://example.test/",
  });
  const denied = await h.request("page.replaceText", { tabId: 1, selector: ".cm-content", text: "up" });
  assert.match(denied.error.message, /INTERACT access is required/);
});
