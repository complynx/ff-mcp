"use strict";

const assert = require("assert");

let nextId = 0;
Object.defineProperty(globalThis, "crypto", {
  configurable: true,
  value: { randomUUID: () => `test-id-${nextId += 1}` },
});
require("../extension/shared/policy.js");
require("../extension/shared/rule-model.js");

let runtimeListener;
let alarmListener;
let nativeMessageListener;
let nativeDisconnectListener;
let tabUpdatedListener;
let documentQueriesUntilHold = 0;
let releaseDocumentInfo;
let currentInfo = { documentToken: "new-document", url: "https://new.example/", title: "New" };
let failAuditPersistence = false;
let failRulePersistence = false;
let holdRulePersistence = false;
let releaseRulePersistence;
let navigateOnGetFrame = false;
let scriptExecutions = 0;
let failPopupOpen = false;
const outbound = [];
const consoleErrors = [];
const consoleWarnings = [];
const storageWrites = [];
const focusedWindows = [];
const openedPopups = [];

const port = {
  onMessage: { addListener(listener) { nativeMessageListener = listener; } },
  onDisconnect: { addListener(listener) { nativeDisconnectListener = listener; } },
  postMessage(message) { outbound.push(message); },
  disconnect() {},
};

globalThis.browser = {
  alarms: { create() {}, async clear() {}, onAlarm: { addListener(listener) { alarmListener = listener; } } },
  action: {
    async setBadgeText() {},
    async setBadgeBackgroundColor() {},
    async openPopup(details) {
      if (failPopupOpen) throw new Error("popup unavailable");
      openedPopups.push(details);
    },
  },
  windows: {
    async update(windowId, details) { focusedWindows.push({ windowId, details }); },
  },
  permissions: { async contains() { return true; } },
  userScripts: {
    async execute() {
      scriptExecutions += 1;
      return [];
    },
  },
  webNavigation: {
    async getFrame() {
      if (navigateOnGetFrame) {
        navigateOnGetFrame = false;
        currentInfo = { ...currentInfo, documentToken: "reloaded-document" };
      }
      return { documentId: currentInfo.documentToken, url: currentInfo.url };
    },
  },
  runtime: {
    lastError: null,
    connectNative() { return port; },
    getManifest() { return { version: "test" }; },
    onMessage: { addListener(listener) { runtimeListener = listener; } },
  },
  storage: {
    local: {
      async get() {
        return {
          audit: [],
          rulesRevision: 3,
          rules: [{
            id: "old-host-read",
            name: "Old host",
            expression: 'host("old.example")',
            capabilities: ["READ"],
            enabled: true,
          }],
        };
      },
      async set(values) {
        if (holdRulePersistence && values.rules) {
          await new Promise((resolve) => { releaseRulePersistence = resolve; });
          releaseRulePersistence = undefined;
        }
        if (failRulePersistence && values.rules) throw new Error("rule storage unavailable");
        if (failAuditPersistence) throw new Error("storage unavailable");
        storageWrites.push(values);
      },
    },
  },
  tabs: {
    onRemoved: { addListener() {} },
    onUpdated: { addListener(listener) { tabUpdatedListener = listener; } },
    async get() { return { id: 1, windowId: 7, url: "https://old.example/", title: "Old" }; },
    async query() {
      return [{
        id: 1, windowId: 7, url: "https://old.example/", title: "Old", active: true, pinned: false,
        cookieStoreId: "firefox-container-2", incognito: false, favIconUrl: "https://old.example/icon.png",
      }];
    },
    async sendMessage(_tabId, message) {
      if (message.type === "document.info") {
        const info = { ...currentInfo };
        if (documentQueriesUntilHold > 0 && --documentQueriesUntilHold === 0) {
          await new Promise((resolve) => { releaseDocumentInfo = resolve; });
        }
        return info;
      }
      if (message.type === "page.actions") return { completed: message.actions.length };
      if (message.type === "page.interact") {
        return { documentToken: currentInfo.documentToken, performed: message.action.kind };
      }
      throw new Error(`Unexpected content message: ${message.type}`);
    },
    async captureTab() {
      currentInfo = { documentToken: "after-capture", url: "https://private.example/", title: "Private" };
      return "data:image/png;base64,AAAA";
    },
  },
};

const originalConsoleError = console.error;
const originalConsoleWarn = console.warn;
console.error = (...values) => consoleErrors.push(values);
console.warn = (...values) => consoleWarnings.push(values);
require("../extension/background.js");

function tick() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function bridgeRequest(id, method, params, clientId = "test-client") {
  nativeMessageListener({ type: "bridge.request", id, method, params: { agent: "Codex", model: "test-model", harness: "test-harness", reason: "Test browser access", ...params }, clientId });
  for (let attempt = 0; attempt < 5; attempt += 1) await tick();
  const response = outbound.find((message) => message.type === "bridge.response" && message.id === id);
  assert(response, `Missing bridge response for ${id}`);
  return response;
}

(async () => {
  await tick();
  assert(nativeMessageListener, "Enabled extension did not start the host automatically");
  const migratedState = await runtimeListener({ type: "ui.state" });
  const defaultRule = migratedState.rules.find((rule) => rule.id === FFMCPRuleModel.DEFAULT_RULE_ID);
  assert(defaultRule, "Default localhost rule was not migrated into persistent rules");
  assert.strictEqual(defaultRule.enabled, true);
  assert.deepStrictEqual(defaultRule.capabilities, ["READ"]);
  assert(storageWrites.some((values) => values.rules?.some((rule) => rule.id === defaultRule.id)));
  await runtimeListener({ type: "host.start" });
  nativeMessageListener({
    type: "host.ready",
    url: "http://127.0.0.1:8765/mcp",
    token: "test-token",
    serverInstanceId: "test-server",
  });

  currentInfo = { documentToken: "consent-document", url: "https://new.example/", title: "Consent" };
  const readRequest = await bridgeRequest("request-read", "grants.request", {
    tabId: 1,
    capabilities: ["READ"],
    lifetime: "document",
  });
  let statusQueries = 0;
  const requestStatus = async (requestId, clientId) =>
    (await bridgeRequest(`status-${statusQueries += 1}`, "grants.status", { requestId }, clientId)).result;
  assert.strictEqual((await requestStatus(readRequest.result.requestId)).status, "pending");
  assert.deepStrictEqual(focusedWindows.at(-1), { windowId: 7, details: { focused: true } });
  assert.deepStrictEqual(openedPopups.at(-1), { windowId: 7 });
  const popupCount = openedPopups.length;
  const duplicateReadRequest = await bridgeRequest("request-read-duplicate", "grants.request", {
    tabId: 1,
    capabilities: ["READ"],
    lifetime: "document",
  });
  assert.strictEqual(duplicateReadRequest.result.requestId, readRequest.result.requestId);
  assert.strictEqual(openedPopups.length, popupCount);
  failPopupOpen = true;
  const scriptRequest = await bridgeRequest("request-script-separately", "grants.request", {
    tabId: 1,
    capabilities: ["SCRIPT"],
    lifetime: "document",
  });
  failPopupOpen = false;
  assert.strictEqual(scriptRequest.result.status, "pending");
  assert(consoleWarnings.some((values) => values.some((value) => String(value).includes("remains pending"))));
  assert.notStrictEqual(readRequest.result.requestId, scriptRequest.result.requestId);
  const consentState = await runtimeListener({ type: "ui.state" });
  assert.deepStrictEqual(
    consentState.pending.map((request) => request.capabilities),
    [["READ"], ["SCRIPT"]],
  );
  const readApproved = await runtimeListener({
    type: "pending.approve",
    requestId: readRequest.result.requestId,
    lifetime: "document",
  });
  assert.deepStrictEqual(readApproved.grants[readApproved.grants.length - 1].capabilities, ["READ"]);
  await runtimeListener({ type: "pending.deny", requestId: scriptRequest.result.requestId });
  const approvedStatus = await requestStatus(readRequest.result.requestId);
  assert.strictEqual(approvedStatus.status, "approved");
  assert.strictEqual(approvedStatus.lifetime, "document");
  assert.strictEqual(approvedStatus.grantId, readApproved.grants.at(-1).id);
  assert.deepStrictEqual(approvedStatus.capabilities, ["READ"]);
  assert.strictEqual((await requestStatus(scriptRequest.result.requestId)).status, "denied");
  // Another session, and an ID that no session used, learn nothing about the request.
  assert.deepStrictEqual(
    await requestStatus(readRequest.result.requestId, "other-client"),
    { requestId: readRequest.result.requestId, status: "unknown" },
  );
  assert.strictEqual((await requestStatus("no-such-request")).status, "unknown");
  const tabs = await bridgeRequest("tabs-with-container", "tabs.list", {});
  assert.deepStrictEqual(tabs.result.tabs, [{
    id: 1, windowId: 7, title: "Old", url: "https://old.example/", active: true, pinned: false,
    cookieStoreId: "firefox-container-2", incognito: false,
  }]);

  currentInfo = { documentToken: "approval-document", url: "https://new.example/approval", title: "Approval" };
  const staleRequest = await bridgeRequest("request-stale", "grants.request", {
    tabId: 1,
    capabilities: ["INTERACT"],
    lifetime: "tab_session",
  });
  currentInfo = { documentToken: "approval-document", url: "https://private.example/", title: "Private" };
  await assert.rejects(
    runtimeListener({
      type: "pending.approve",
      requestId: staleRequest.result.requestId,
      lifetime: "tab_session",
    }),
    /document or URL changed before access was approved/i,
  );
  assert.strictEqual((await requestStatus(staleRequest.result.requestId)).status, "stale");
  const navigatedRequest = await bridgeRequest("request-navigated", "grants.request", {
    tabId: 1,
    capabilities: ["INTERACT"],
    lifetime: "tab_session",
  });
  tabUpdatedListener(1, { status: "loading" });
  assert.strictEqual((await requestStatus(navigatedRequest.result.requestId)).status, "stale");

  currentInfo = { documentToken: "double-document", url: "https://new.example/double", title: "Double" };
  const doubleRequest = await bridgeRequest("request-double", "grants.request", {
    tabId: 1,
    capabilities: ["SCREENSHOT"],
    lifetime: "document",
  });
  const grantsBeforeDoubleApproval = (await runtimeListener({ type: "ui.state" })).grants.length;
  const doubleApproval = await Promise.allSettled([
    runtimeListener({ type: "pending.approve", requestId: doubleRequest.result.requestId, lifetime: "document" }),
    runtimeListener({ type: "pending.approve", requestId: doubleRequest.result.requestId, lifetime: "document" }),
  ]);
  assert.strictEqual(doubleApproval.filter((result) => result.status === "fulfilled").length, 1);
  assert.strictEqual(doubleApproval.filter((result) => result.status === "rejected").length, 1);
  assert.strictEqual((await runtimeListener({ type: "ui.state" })).grants.length, grantsBeforeDoubleApproval + 1);

  currentInfo = { documentToken: "route-document", url: "https://new.example/allowed", title: "Route" };
  const routeRequest = await bridgeRequest("request-route", "grants.request", {
    tabId: 1,
    capabilities: ["INTERACT"],
    lifetime: "document",
  });
  await runtimeListener({
    type: "pending.approve",
    requestId: routeRequest.result.requestId,
    lifetime: "document",
  });
  currentInfo = { ...currentInfo, url: "https://new.example/settings" };
  const routeChanged = await bridgeRequest("route-changed", "page.interact", {
    tabId: 1,
    action: { kind: "click", selector: "button" },
  });
  assert.strictEqual(routeChanged.ok, false);
  assert(/INTERACT access is required/.test(routeChanged.error.message));

  currentInfo = { documentToken: "file-document", url: "file:///private/one.txt", title: "File" };
  const fileRequest = await bridgeRequest("request-file", "grants.request", {
    tabId: 1,
    capabilities: ["SCREENSHOT"],
    lifetime: "persistent",
  });
  await assert.rejects(
    runtimeListener({
      type: "pending.approve",
      requestId: fileRequest.result.requestId,
      lifetime: "persistent",
    }),
    /Persistent grants require an HTTP\(S\) hostname/,
  );
  assert((await runtimeListener({ type: "ui.state" })).pending.some((request) => request.id === fileRequest.result.requestId));
  await runtimeListener({ type: "pending.deny", requestId: fileRequest.result.requestId });

  currentInfo = { documentToken: "rule-storage-document", url: "https://persist.example/", title: "Persist" };
  const storageRequest = await bridgeRequest("request-rule-storage", "grants.request", {
    tabId: 1,
    capabilities: ["SCREENSHOT"],
    lifetime: "persistent",
  });
  const rulesBeforeFailure = (await runtimeListener({ type: "ui.state" })).rules.length;
  failRulePersistence = true;
  await assert.rejects(
    runtimeListener({
      type: "pending.approve",
      requestId: storageRequest.result.requestId,
      lifetime: "persistent",
    }),
    /rule storage unavailable/,
  );
  failRulePersistence = false;
  const stateAfterStorageFailure = await runtimeListener({ type: "ui.state" });
  assert.strictEqual(stateAfterStorageFailure.rules.length, rulesBeforeFailure);
  assert(stateAfterStorageFailure.pending.some((request) => request.id === storageRequest.result.requestId));
  assert.strictEqual((await requestStatus(storageRequest.result.requestId)).status, "pending");
  await runtimeListener({ type: "pending.deny", requestId: storageRequest.result.requestId });

  currentInfo = { documentToken: "concurrent-rules-document", url: "https://concurrent.example/", title: "Concurrent" };
  const concurrentInteract = await bridgeRequest("request-concurrent-interact", "grants.request", {
    tabId: 1,
    capabilities: ["INTERACT"],
    lifetime: "persistent",
  });
  const concurrentScript = await bridgeRequest("request-concurrent-script", "grants.request", {
    tabId: 1,
    capabilities: ["SCRIPT"],
    lifetime: "persistent",
  });
  const rulesBeforeConcurrentApproval = (await runtimeListener({ type: "ui.state" })).rules.length;
  await Promise.all([
    runtimeListener({ type: "pending.approve", requestId: concurrentInteract.result.requestId, lifetime: "persistent" }),
    runtimeListener({ type: "pending.approve", requestId: concurrentScript.result.requestId, lifetime: "persistent" }),
  ]);
  const stateAfterConcurrentApproval = await runtimeListener({ type: "ui.state" });
  assert.strictEqual(stateAfterConcurrentApproval.rules.length, rulesBeforeConcurrentApproval + 2);
  assert.strictEqual(stateAfterConcurrentApproval.rulesRevision, 6);
  const generatedRules = stateAfterConcurrentApproval.rules.filter((rule) => rule.name === "Always allow concurrent.example");
  assert.strictEqual(generatedRules.length, 2);
  const persistentStatus = await requestStatus(concurrentInteract.result.requestId);
  assert.strictEqual(persistentStatus.status, "approved");
  assert.strictEqual(persistentStatus.lifetime, "persistent");
  assert(generatedRules.some((rule) => rule.id === persistentStatus.ruleId));
  for (const rule of generatedRules) {
    assert.strictEqual(rule.visual.type, "group");
    assert.strictEqual(rule.visual.operator, "and");
    assert.strictEqual(rule.visual.children[0].operator, "or");
    assert.strictEqual(rule.visual.children[0].children[0].value, "concurrent.example");
    assert.strictEqual(rule.visual.children[1].operator, "and");
    assert.strictEqual(rule.visual.children[1].negated, true);
    assert.strictEqual(rule.expression, FFMCPRuleModel.toExpression(rule.visual));
  }

  const rulesBeforeFailedSave = (await runtimeListener({ type: "ui.state" })).rules;
  const revisionBeforeFailedSave = (await runtimeListener({ type: "ui.state" })).rulesRevision;
  failRulePersistence = true;
  await assert.rejects(
    runtimeListener({
      type: "rules.save",
      rulesRevision: revisionBeforeFailedSave,
      rules: [{
        id: "failed-save",
        name: "Must not activate",
        expression: 'host("failed.example")',
        capabilities: ["SCRIPT"],
        enabled: true,
      }],
    }),
    /rule storage unavailable/,
  );
  failRulePersistence = false;
  assert.deepStrictEqual((await runtimeListener({ type: "ui.state" })).rules, rulesBeforeFailedSave);
  assert.strictEqual((await runtimeListener({ type: "ui.state" })).rulesRevision, revisionBeforeFailedSave);

  await assert.rejects(
    runtimeListener({
      type: "rules.save",
      rulesRevision: revisionBeforeFailedSave - 1,
      rules: rulesBeforeFailedSave,
    }),
    /Rules changed in another window/i,
  );
  assert.deepStrictEqual((await runtimeListener({ type: "ui.state" })).rules, rulesBeforeFailedSave);

  currentInfo = { documentToken: "atomic-document", url: "https://atomic.example/", title: "Atomic" };
  const atomicApproval = await bridgeRequest("request-atomic-approval", "grants.request", {
    tabId: 1,
    capabilities: ["SCREENSHOT"],
    lifetime: "persistent",
  });
  const independentlyDenied = await bridgeRequest("request-independent-denial", "grants.request", {
    tabId: 1,
    capabilities: ["INTERACT"],
    lifetime: "document",
  });
  holdRulePersistence = true;
  const approvalInProgress = runtimeListener({
    type: "pending.approve",
    requestId: atomicApproval.result.requestId,
    lifetime: "persistent",
  });
  while (!releaseRulePersistence) await tick();
  await assert.rejects(
    runtimeListener({ type: "pending.deny", requestId: atomicApproval.result.requestId }),
    /already being approved/,
  );
  await runtimeListener({ type: "pending.deny", requestId: independentlyDenied.result.requestId });
  releaseRulePersistence();
  holdRulePersistence = false;
  await approvalInProgress;
  const stateAfterAtomicApproval = await runtimeListener({ type: "ui.state" });
  assert(!stateAfterAtomicApproval.pending.some((request) => request.id === atomicApproval.result.requestId));
  assert(!stateAfterAtomicApproval.pending.some((request) => request.id === independentlyDenied.result.requestId));

  currentInfo = { documentToken: "rollback-document", url: "https://rollback.example/", title: "Rollback" };
  const invalidatedRollback = await bridgeRequest("request-invalidated-rollback", "grants.request", {
    tabId: 1,
    capabilities: ["SCREENSHOT"],
    lifetime: "persistent",
  });
  holdRulePersistence = true;
  failRulePersistence = true;
  const failedApproval = runtimeListener({
    type: "pending.approve",
    requestId: invalidatedRollback.result.requestId,
    lifetime: "persistent",
  });
  while (!releaseRulePersistence) await tick();
  currentInfo = { ...currentInfo, url: "https://rollback.example/after-navigation" };
  tabUpdatedListener(1, { status: "loading", url: currentInfo.url });
  releaseRulePersistence();
  holdRulePersistence = false;
  await assert.rejects(failedApproval, /rule storage unavailable/);
  failRulePersistence = false;
  assert(!(await runtimeListener({ type: "ui.state" })).pending.some((request) => request.id === invalidatedRollback.result.requestId));
  assert.strictEqual((await requestStatus(invalidatedRollback.result.requestId)).status, "stale");

  currentInfo = { documentToken: "compatibility-document", url: "https://new.example/compatibility", title: "Compatibility" };
  const compatibilityGrant = await bridgeRequest("request-script-compatibility", "grants.request", {
    tabId: 1,
    capabilities: ["SCRIPT"],
    lifetime: "document",
  });
  await runtimeListener({
    type: "pending.approve",
    requestId: compatibilityGrant.result.requestId,
    lifetime: "document",
  });
  const executeUserScript = browser.userScripts.execute;
  browser.userScripts.execute = undefined;
  const unsupportedScript = await bridgeRequest("unsupported-script", "page.script", { tabId: 1, code: "1 + 1" });
  assert.strictEqual(unsupportedScript.ok, false);
  assert(/requires Firefox 153 or newer/.test(unsupportedScript.error.message));
  browser.userScripts.execute = executeUserScript;

  currentInfo = { documentToken: "script-document", url: "https://new.example/reload", title: "Script" };
  const scriptGrant = await bridgeRequest("request-script", "grants.request", {
    tabId: 1,
    capabilities: ["SCRIPT"],
    lifetime: "document",
  });
  await runtimeListener({
    type: "pending.approve",
    requestId: scriptGrant.result.requestId,
    lifetime: "document",
  });
  navigateOnGetFrame = true;
  const scriptRace = await bridgeRequest("script-race", "page.script", { tabId: 1, code: "1 + 1" });
  assert.strictEqual(scriptRace.ok, false);
  assert(/SCRIPT access is required/.test(scriptRace.error.message));
  assert.strictEqual(scriptExecutions, 0);

  const race = await bridgeRequest("rule-race", "page.snapshot", { tabId: 1 });
  assert.strictEqual(race.ok, false);
  assert(/READ access is required/.test(race.error.message));

  currentInfo = { documentToken: "screenshot-document", url: "https://new.example/", title: "New" };
  const requestedScreenshot = await bridgeRequest("request-screenshot", "grants.request", {
    tabId: 1,
    capabilities: ["SCREENSHOT"],
    lifetime: "document",
  });
  await runtimeListener({
    type: "pending.approve",
    requestId: requestedScreenshot.result.requestId,
    lifetime: "document",
  });
  const screenshot = await bridgeRequest("screenshot-race", "page.screenshot", { tabId: 1 });
  assert.strictEqual(screenshot.ok, false);
  assert(/document changed while the screenshot was captured/i.test(screenshot.error.message));

  currentInfo = { documentToken: "interaction-document", url: "https://new.example/", title: "New" };
  const requestedInteraction = await bridgeRequest("request-interaction", "grants.request", {
    tabId: 1,
    capabilities: ["INTERACT"],
    lifetime: "document",
  });
  await runtimeListener({
    type: "pending.approve",
    requestId: requestedInteraction.result.requestId,
    lifetime: "document",
  });
  failAuditPersistence = true;
  const interaction = await bridgeRequest("audit-failure", "page.interact", {
    tabId: 1,
    action: { kind: "click", selector: "button" },
  });
  assert.strictEqual(interaction.ok, true);
  assert.strictEqual(interaction.result.performed, "click");
  assert(consoleErrors.length > 0, "Audit persistence failure was not surfaced");
  failAuditPersistence = false;

  const beforeDefaultEdit = await runtimeListener({ type: "ui.state" });
  const disabledDefaultRules = beforeDefaultEdit.rules.map((rule) => (
    rule.id === FFMCPRuleModel.DEFAULT_RULE_ID ? { ...rule, enabled: false } : rule
  ));
  await runtimeListener({
    type: "rules.save",
    rules: disabledDefaultRules,
    rulesRevision: beforeDefaultEdit.rulesRevision,
  });
  currentInfo = { documentToken: "localhost-document", url: "http://localhost:3000/", title: "Local" };
  const localhostRequest = await bridgeRequest("disabled-localhost-default", "grants.request", {
    tabId: 1,
    capabilities: ["READ"],
    lifetime: "document",
  });
  assert.strictEqual(localhostRequest.result.status, "pending");
  await runtimeListener({ type: "pending.deny", requestId: localhostRequest.result.requestId });

  currentInfo = { documentToken: "isolated", url: "https://isolated.example/", title: "Isolated" };
  const missingIdentity = await bridgeRequest("missing-identity", "grants.request", {
    tabId: 1, capabilities: ["READ"], model: " ",
  });
  assert.strictEqual(missingIdentity.ok, false);
  assert.match(missingIdentity.error.message, /model must contain/);
  const isolated = await bridgeRequest("isolated-grant", "grants.request", {
    tabId: 1, capabilities: ["READ", "INTERACT"], lifetime: "once",
  });
  const identityState = await runtimeListener({ type: "ui.state" });
  const pendingIdentity = identityState.pending.find((item) => item.id === isolated.result.requestId);
  assert.strictEqual(pendingIdentity.agent, "Codex");
  assert.strictEqual(pendingIdentity.model, "test-model");
  assert.strictEqual(pendingIdentity.harness, "test-harness");
  assert.strictEqual(pendingIdentity.reason, "Test browser access");
  await runtimeListener({ type: "pending.approve", requestId: isolated.result.requestId, lifetime: "once" });
  const otherClient = await bridgeRequest("other-session", "page.interact", {
    tabId: 1, action: { kind: "click", selector: "button" },
  }, "other-client");
  assert.strictEqual(otherClient.ok, false);
  const actions = await bridgeRequest("batch-once", "page.actions", {
    tabId: 1, actions: [{ kind: "click", selector: "button" }],
  });
  assert.strictEqual(actions.ok, true);
  const consumed = await bridgeRequest("batch-consumed", "page.actions", {
    tabId: 1, actions: [{ kind: "click", selector: "button" }],
  });
  assert.strictEqual(consumed.ok, false);
  const persistent = await bridgeRequest("shared-rule", "grants.request", {
    tabId: 1, capabilities: ["INTERACT"], lifetime: "persistent",
  });
  await runtimeListener({ type: "pending.approve", requestId: persistent.result.requestId, lifetime: "persistent" });
  const sharedAccess = await bridgeRequest("shared-access", "page.interact", {
    tabId: 1, action: { kind: "click", selector: "button" },
  }, "other-client");
  assert.strictEqual(sharedAccess.ok, true);
  const foreignAudit = await bridgeRequest("foreign-audit", "audit.list", {}, "other-client");
  assert(foreignAudit.result.events.every((event) => event.clientId === "other-client"));

  for (const shutdown of ["stop", "disconnect"]) {
    await runtimeListener({ type: "host.start" });
    currentInfo = { documentToken: `stale-${shutdown}`, url: "https://stale-session.example/", title: "Stale" };
    documentQueriesUntilHold = 3;
    releaseDocumentInfo = undefined;
    const popupCountBeforeShutdown = openedPopups.length;
    nativeMessageListener({
      type: "bridge.request", id: `stale-${shutdown}`, method: "grants.request", clientId: "old-session",
      params: { tabId: 1, capabilities: ["READ"], agent: "Agent", model: "Model", harness: "Harness", reason: "Read page" },
    });
    for (let attempt = 0; attempt < 5; attempt += 1) await tick();
    assert(releaseDocumentInfo, "The final document query was not held");
    if (shutdown === "stop") {
      await runtimeListener({ type: "host.stop" });
    } else {
      nativeDisconnectListener();
      await alarmListener({ name: "reconnect" });
    }
    releaseDocumentInfo();
    for (let attempt = 0; attempt < 5; attempt += 1) await tick();
    const afterShutdown = await runtimeListener({ type: "ui.state" });
    assert.strictEqual(afterShutdown.pending.length, 0);
    assert.strictEqual(afterShutdown.grants.length, 0);
    assert.strictEqual(openedPopups.length, popupCountBeforeShutdown);
    assert(!outbound.some((message) => message.type === "bridge.response" && message.id === `stale-${shutdown}`));
  }

  for (const shutdown of ["stop", "disconnect"]) {
    await runtimeListener({ type: "host.start" });
    currentInfo = { documentToken: `rollback-${shutdown}`, url: "https://rollback-session.example/", title: "Rollback" };
    const request = await bridgeRequest(`rollback-${shutdown}`, "grants.request", {
      tabId: 1, capabilities: ["READ"], lifetime: "persistent",
    });
    holdRulePersistence = true;
    const approval = runtimeListener({ type: "pending.approve", requestId: request.result.requestId, lifetime: "persistent" });
    for (let attempt = 0; attempt < 5; attempt += 1) await tick();
    assert(releaseRulePersistence, "The persistent approval write was not held");
    if (shutdown === "stop") {
      await runtimeListener({ type: "host.stop" });
    } else {
      nativeDisconnectListener();
      const disconnected = await runtimeListener({ type: "ui.state" });
      assert.strictEqual(disconnected.enabled, true);
      assert.strictEqual(disconnected.running, false);
      await alarmListener({ name: "reconnect" });
    }
    failRulePersistence = true;
    const rejectedApproval = assert.rejects(approval, /rule storage unavailable/);
    releaseRulePersistence();
    await rejectedApproval;
    holdRulePersistence = false;
    failRulePersistence = false;
    const afterRollback = await runtimeListener({ type: "ui.state" });
    assert.strictEqual(afterRollback.pending.length, 0);
    assert.strictEqual(afterRollback.grants.length, 0);
  }

  port.error = { message: "No such native application io.github.ff_mcp" };
  nativeDisconnectListener();
  let diagnosticState = await runtimeListener({ type: "ui.state" });
  assert.strictEqual(diagnosticState.lastHostError, port.error.message);
  assert.strictEqual(diagnosticState.audit[0].error, port.error.message);
  port.error = null;
  await alarmListener({ name: "reconnect" });
  nativeDisconnectListener();
  diagnosticState = await runtimeListener({ type: "ui.state" });
  assert.match(diagnosticState.lastHostError, /before startup completed/);
  await alarmListener({ name: "reconnect" });
  nativeMessageListener({ type: "host.ready", url: "http://127.0.0.1:8765/mcp" });
  assert.strictEqual((await runtimeListener({ type: "ui.state" })).lastHostError, null);

  const stopped = await runtimeListener({ type: "host.stop" });
  nativeDisconnectListener();
  assert.strictEqual((await runtimeListener({ type: "ui.state" })).lastHostError, null);
  assert.strictEqual(stopped.running, false);
  assert.strictEqual(stopped.grants.length, 0);
  assert.strictEqual(stopped.pending.length, 0);
  assert(storageWrites.some((values) => values.enabled === false));
  await alarmListener({ name: "reconnect" });
  assert.strictEqual((await runtimeListener({ type: "ui.state" })).starting, false);
  assert(nativeDisconnectListener, "Native disconnect listener was not registered");
  const connectNative = browser.runtime.connectNative;
  browser.runtime.connectNative = () => { throw new Error("Native messaging unavailable"); };
  const failedStart = await runtimeListener({ type: "host.start" });
  assert.strictEqual(failedStart.lastHostError, "Native messaging unavailable");
  assert.strictEqual(failedStart.starting, false);
  browser.runtime.connectNative = connectNative;
  await alarmListener({ name: "reconnect" });
  assert.strictEqual((await runtimeListener({ type: "ui.state" })).starting, true);

  console.error = originalConsoleError;
  console.warn = originalConsoleWarn;
  console.log("background tests passed");
})().catch((error) => {
  console.error = originalConsoleError;
  console.warn = originalConsoleWarn;
  console.error(error);
  process.exitCode = 1;
});
