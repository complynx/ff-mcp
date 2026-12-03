(function () {
  "use strict";

  const documentToken = crypto.randomUUID();
  const references = new Map();
  const elementReferences = new WeakMap();
  let nextReference = 0;

  function reference(element) {
    let ref = elementReferences.get(element);
    if (!ref) {
      ref = `@${documentToken}:${++nextReference}`;
      elementReferences.set(element, ref);
    }
    references.set(ref, element);
    return ref;
  }
  const SAFE_ATTRIBUTES = ["aria-label", "aria-describedby", "href", "name", "placeholder", "role", "title", "type"];
  const MAX_SNAPSHOT_BYTES = 4 * 1024 * 1024;
  const MAX_SNAPSHOT_FIELDS = 200;
  const CONTROLS = "a[href],button,input,textarea,select,[role=button],[role=link],[contenteditable=true]";
  // A scoped snapshot shows one menu, dialog or panel. It also lists these ARIA widgets, which
  // the page-wide snapshot leaves out to stay small.
  const SCOPED_CONTROLS = [CONTROLS, ...[
    "menuitem", "menuitemcheckbox", "menuitemradio", "option", "tab", "checkbox", "radio",
    "switch", "combobox", "textbox", "treeitem",
  ].map((role) => `[role=${role}]`)].join(",");

  function clipped(value, length = 2000) {
    return String(value || "").replace(/\s+/g, " ").trim().slice(0, length);
  }

  function elementData(element) {
    const attributes = {};
    for (const name of SAFE_ATTRIBUTES) {
      if (element.hasAttribute(name)) attributes[name] = clipped(element.getAttribute(name), 1000);
    }
    return {
      ref: reference(element),
      tag: element.tagName.toLowerCase(),
      text: clipped(element.innerText || element.textContent),
      attributes,
      disabled: Boolean(element.disabled),
      checked: typeof element.checked === "boolean" ? element.checked : undefined,
    };
  }

  function query(selector, limit) {
    if (typeof selector !== "string" || !selector || selector.length > 1000) {
      throw new Error("selector must contain 1 to 1000 characters");
    }
    const boundedLimit = Math.max(1, Math.min(Number(limit) || 50, 200));
    return Array.from(document.querySelectorAll(selector)).slice(0, boundedLimit).map(elementData);
  }

  function visible(element) {
    return Boolean(element.getClientRects().length &&
      !["hidden", "collapse"].includes(getComputedStyle(element).visibility));
  }

  // Keep one actionable record per control; never include input values.
  function compactElement(element) {
    const labelledBy = (element.getAttribute("aria-labelledby") || "").split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent || "").join(" ").trim();
    const label = labelledBy || element.getAttribute("aria-label") ||
      Array.from(element.labels || []).map((item) => item.innerText).join(" ") ||
      element.innerText || element.getAttribute("title") || element.getAttribute("placeholder");
    const result = { ref: reference(element), tag: element.tagName.toLowerCase() };
    const name = clipped(label, 300);
    if (name) result.name = name;
    if (String(label || "").replace(/\s+/g, " ").trim().length > 300) result.nameTruncated = true;
    for (const key of ["role", "type", "href"]) {
      const value = key === "href" && typeof element.href === "string"
        ? element.href : element.getAttribute(key);
      if (value) {
        result[key] = clipped(value, 1000);
        if (String(value).length > 1000) result[`${key}Truncated`] = true;
      }
    }
    if (element.disabled || element.matches(":disabled") || element.getAttribute("aria-disabled") === "true") result.disabled = true;
    if (["checkbox", "radio"].includes(element.type)) result.checked = Boolean(element.checked);
    for (const key of ["checked", "expanded", "selected", "pressed"]) {
      const value = element.getAttribute(`aria-${key}`);
      if (value !== null) result[key] = value;
    }
    return result;
  }

  // Serialize the page, or only the subtree of `params.scope` (a CSS selector or @ref).
  function snapshot(params) {
    const compact = params.compact !== false;
    const maxChars = Math.max(1000, Math.min(Number(params.maxChars) || 12000, 200000));
    const scope = params.scope ? target(params.scope) : null;
    const root = scope || document;
    const textRoot = scope || document.body;
    const select = (selector) => {
      const elements = Array.from(root.querySelectorAll(selector));
      if (scope?.matches(selector)) elements.unshift(scope);
      return elements;
    };
    const headingElements = select("h1,h2,h3,h4,h5,h6")
      .filter((element) => !compact || visible(element));
    const headings = headingElements
      .slice(0, 200)
      .map((element) => ({ level: Number(element.tagName.slice(1)), text: clipped(element.innerText) }));
    let remainingFields = MAX_SNAPSHOT_FIELDS;
    const formElements = compact ? [] : scope ? select("form") : Array.from(document.forms);
    const forms = formElements.slice(0, 100).map((form) => {
      const members = Array.from(form.elements);
      const fields = (scope ? members.filter((field) => scope.contains(field)) : members)
        .slice(0, remainingFields).map(elementData);
      remainingFields -= fields.length;
      return {
        action: clipped(form.action),
        method: clipped(form.method, 20),
        fields,
      };
    });
    // Drop detached nodes while keeping references stable for the current document.
    for (const [ref, element] of references) {
      if (element.isConnected === false) references.delete(ref);
    }
    const candidates = select(scope ? SCOPED_CONTROLS : CONTROLS);
    const controls = candidates.filter((element) => compact ? visible(element) : element.getClientRects().length);
    const bodyText = String(textRoot?.innerText || "").replace(/\s+/g, " ").trim();
    const result = {
      elements: controls.slice(0, 200).map(compact ? compactElement : elementData),
      ...(scope ? { scope: { ref: reference(scope), tag: scope.tagName.toLowerCase() } } : {}),
      documentToken,
      url: clipped(location.href),
      title: clipped(document.title),
      language: clipped(document.documentElement.lang, 100) || null,
      text: clipped(textRoot ? textRoot.innerText : "", maxChars),
      headings,
      ...(compact ? { compact: true, truncation: {
        text: bodyText.length > maxChars,
        omittedElements: Math.max(0, controls.length - 200),
        omittedHeadings: Math.max(0, headingElements.length - 200),
        headingText: headingElements.slice(0, 200).some((element) => String(element.innerText || "").replace(/\s+/g, " ").trim().length > 2000),
      } } : { forms }),
      viewport: { width: innerWidth, height: innerHeight, scrollX, scrollY },
    };
    if (!compact && params.includeLinks !== false) {
      const links = scope ? select("a[href],area[href]") : Array.from(document.links);
      result.links = links.slice(0, 500).map((link) => ({
        ref: reference(link),
        text: clipped(link.innerText),
        href: clipped(link.href),
      }));
    }
    if (new TextEncoder().encode(JSON.stringify(result)).byteLength > MAX_SNAPSHOT_BYTES) {
      throw new Error("Snapshot exceeds the 4 MiB result limit");
    }
    return result;
  }

  // Find a connected element by CSS selector or @ref; return null when there is none.
  function find(selector) {
    const element = selector.startsWith("@") ? references.get(selector) : document.querySelector(selector);
    return element && element.isConnected !== false ? element : null;
  }

  function conditionMatches(condition) {
    if (document.readyState === "loading") return false;
    if (condition.url !== undefined && new URL(condition.url).href !== location.href) return false;
    let element;
    if (condition.selector !== undefined) {
      element = find(condition.selector);
      const visible = Boolean(element && element.getClientRects().length &&
        !["hidden", "collapse"].includes(getComputedStyle(element).visibility));
      switch (condition.state || "visible") {
        case "attached": if (!element) return false; break;
        case "detached": if (element) return false; break;
        case "visible": if (!visible) return false; break;
        case "hidden": if (visible) return false; break;
        case "enabled":
          if (!visible || element.disabled || element.matches(":disabled") || element.getAttribute("aria-disabled") === "true") return false;
          break;
        default: throw new Error("Unsupported wait state");
      }
    }
    if (condition.text !== undefined) {
      const text = condition.selector ? element?.innerText : document.body?.innerText;
      if (!String(text || "").includes(condition.text)) return false;
    }
    return true;
  }

  function target(selector) {
    const element = typeof selector === "string" && selector.startsWith("@")
      ? references.get(selector) : document.querySelector(selector);
    if (element && element.isConnected === false) throw new Error("Element reference is stale; take a new snapshot");
    if (!element) throw new Error(`No element matches selector: ${selector}`);
    return element;
  }

  function sameAuthorizationUrl(expectedUrl) {
    return new URL(expectedUrl).href === new URL(location.href).href;
  }

  function interact(action) {
    if (!action || typeof action.kind !== "string") throw new Error("Missing interaction kind");
    if (action.kind === "click") {
      const element = target(action.selector);
      element.scrollIntoView({ block: "center", inline: "center" });
      element.click();
      return { performed: "click" };
    }
    if (action.kind === "type") {
      const element = target(action.selector);
      const editable = element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement;
      if (!editable && !element.isContentEditable) throw new Error("Target is not editable");
      element.focus();
      if (editable) {
        const value = action.clear === false ? element.value + String(action.text || "") : String(action.text || "");
        // Use the native setter so controlled framework inputs see the change event.
        const prototype = element instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
        Object.getOwnPropertyDescriptor(prototype, "value").set.call(element, value);
      } else {
        element.textContent = action.clear === false ? element.textContent + String(action.text || "") : String(action.text || "");
      }
      element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: String(action.text || "") }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
      return { performed: "type" };
    }
    if (action.kind === "scroll") {
      const destination = action.selector ? target(action.selector) : window;
      destination.scrollBy({ left: Number(action.x) || 0, top: Number(action.y) || 0, behavior: "instant" });
      return { performed: "scroll" };
    }
    if (action.kind === "navigate") {
      location.assign(action.url);
      return { performed: "navigate", url: action.url };
    }
    throw new Error(`Unsupported interaction: ${action.kind}`);
  }

  function editorShowsText(element, text) {
    // Block boundaries appear in innerText, and hidden text can appear only in textContent.
    const content = element.textContent;
    if (content !== text && content !== text.replace(/\n/g, "")) return false;
    // Firefox can leave a single break placeholder in an emptied editable element.
    return element.innerText === text ||
      (text === "" && element.childNodes.length === 1 && element.firstChild?.nodeName === "BR");
  }

  // Replace all text of one contenteditable editor, such as CodeMirror, as one user edit.
  // Firefox's text insertion sends the editor the same input events as typing, so the editor
  // updates its own state. The result never contains page text; it only states whether the
  // editor shows the requested text afterwards.
  async function replaceText(selector, text, expectedUrl) {
    let element = target(selector);
    if (!element.isContentEditable) {
      // Accept an editor wrapper that contains exactly one editable region.
      const regions = Array.from(element.querySelectorAll("[contenteditable]"))
        .filter((region) => region.isContentEditable && !region.parentElement?.isContentEditable);
      if (regions.length !== 1) {
        throw new Error("Target is not a contenteditable editor; use browser_type for form controls");
      }
      element = regions[0];
    } else if (element.parentElement?.isContentEditable) {
      throw new Error("Target is a part of an editor; select the root element of the editor");
    }
    const before = { rendered: element.innerText, content: element.textContent };
    const replacement = text.replace(/\r\n?/g, "\n");
    element.focus();
    if (document.activeElement !== element) throw new Error("The editor did not take focus; no text was changed");
    const selection = getSelection();
    if (!selection) throw new Error("Editor selection is unavailable; no text was changed");
    const range = document.createRange();
    range.selectNodeContents(element);
    selection.removeAllRanges();
    selection.addRange(range);
    // The insertion replaces the current selection. Stop if it is not exactly this editor's content.
    if (!element.isConnected || document.activeElement !== element || !sameAuthorizationUrl(expectedUrl) ||
        selection.rangeCount !== 1 || !element.contains(selection.anchorNode) || !element.contains(selection.focusNode)) {
      throw new Error("The editor content could not be selected; no text was changed");
    }
    if (replacement) document.execCommand("insertText", false, replacement);
    else document.execCommand("delete");
    // Let the editor process the input before each check of its rendered text.
    const result = { documentToken, performed: "replace_text" };
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      if (!element.isConnected || !sameAuthorizationUrl(expectedUrl)) break;
      if (editorShowsText(element, replacement)) return { ...result, status: "verified" };
    }
    if (element.isConnected && sameAuthorizationUrl(expectedUrl) &&
        element.innerText === before.rendered && element.textContent === before.content) {
      return { ...result, status: "unchanged", message:
        "The editor shows the same text as before. Inspect it before retrying or saving." };
    }
    return { ...result, status: "inconclusive", message:
      "The editor does not show exactly the requested text. An editor can render only its visible lines, " +
      "reformat text or add completions. Inspect the editor with a scoped snapshot or a screenshot before a retry." };
  }

  browser.runtime.onMessage.addListener((message) => {
    if (message && message.expectedDocumentToken && message.expectedDocumentToken !== documentToken) {
      return Promise.reject(new Error("The document changed after access was authorized"));
    }
    if (message && message.expectedUrl && !sameAuthorizationUrl(message.expectedUrl)) {
      return Promise.reject(new Error("The document URL changed after access was authorized"));
    }
    // Reject an invalid CSS selector of a later wait before this message acts on the page.
    for (const selector of (message && message.checkSelectors) || []) {
      if (selector.startsWith("@")) continue;
      try { document.createDocumentFragment().querySelector(selector); }
      catch (_) { return Promise.reject(new Error(`Invalid CSS selector: ${selector}`)); }
    }
    switch (message && message.type) {
      case "document.info": return Promise.resolve({ documentToken, url: location.href, title: document.title, readyState: document.readyState });
      case "page.wait": {
        const params = message.params || {};
        // A scoped wait is ready only when the scope element also exists.
        const scopeReady = !params.scope || Boolean(find(params.scope));
        const matched = conditionMatches(message.condition || {}) && scopeReady;
        return Promise.resolve({ matched, snapshot: matched ? snapshot(params) : undefined });
      }
      case "page.snapshot": return Promise.resolve(snapshot(message.params || {}));
      case "page.query": return Promise.resolve({ documentToken, elements: query(message.selector, message.limit) });
      case "page.actions": {
        const results = [];
        let error;
        for (const action of message.actions) {
          try {
            if (!sameAuthorizationUrl(message.expectedUrl)) throw new Error("Page navigated during actions");
            results.push(interact(action));
          } catch (failure) {
            error = failure.message;
            break;
          }
        }
        let page;
        // A combined operation takes its one snapshot after its wait instead.
        if (message.snapshot === false) {
          return Promise.resolve({ documentToken, results, completed: results.length, error });
        }
        if (sameAuthorizationUrl(message.expectedUrl)) {
          try { page = snapshot({ maxChars: 12000 }); }
          catch (failure) { error = error || failure.message; }
        } else {
          error = error || "Page navigated during actions; take a new snapshot";
        }
        return Promise.resolve({ documentToken, results, completed: results.length, error, snapshot: page });
      }
      case "page.interact": return Promise.resolve({ documentToken, ...interact(message.action) });
      case "page.replaceText": return replaceText(message.selector, message.text, message.expectedUrl);
      default: return undefined;
    }
  });
})();
