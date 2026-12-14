// X AI Reply — Content Script (v5.4.2 Global Edition)
// GPU-composited "AI Reply" + Quick Angle Mini-Menu, Alt+R Shortcut,
// Instant Reply Popup Source-Capture + Underlying-Tweet Context & Language Recovery,
// Vision Image Extractor, English Translation Preview, & Draft.js / Lexical Replace Handler.

const DEFAULT_BASE_URL = "https://api.x.ai/v1";
const DEFAULT_MODEL = "grok-4.6-high";
const DEFAULT_PROMPT =
  "super casual and chill, like texting a friend on X, short punchy natural slang when it fits, never sound like an AI or analyst, no emojis";

const settingsCache = {
  baseUrl: DEFAULT_BASE_URL,
  apiKey: "",
  model: DEFAULT_MODEL,
  prompt: DEFAULT_PROMPT,
  timeout: 60,
  visionMode: true,
  translationPreview: true,
  shortcutEnabled: true,
};
let settingsLoaded = false;

// Rate limiting & global in-flight lock — minimum 2.5s between requests
let lastRequestTime = 0;
let isGenerating = false;
const MIN_REQUEST_INTERVAL_MS = 2500;

// ═══════════════════════════════════════════════════════════════
// Tracking & Zero-Lag MutationObserver
// ═══════════════════════════════════════════════════════════════
let isInsertingText = false;
let observerDebounceTimer = null;
let observerRafId = null;
let reconnectObserverTimer = null;

const boxButtonMap = new WeakMap();
const lastGeneratedByBox = new WeakMap();
const modalBoundSnapshotMap = new WeakMap();
const modalBoundMetaMap = new WeakMap();
const placeholderComposerBoxes = new WeakSet();
const mountedGroups = new Set();
let lastClickedReplySnapshot = null;
let hadOpenDialogLastCheck = false;

// X has shipped multiple composer implementations (Draft.js + newer editors).
// Match any of them instead of a single testid prefix.
const COMPOSER_SELECTOR = [
  'div[contenteditable="true"][data-testid^="tweetTextarea"]',
  'div[contenteditable="true"][role="textbox"][data-testid*="tweetTextarea"]',
  'div[contenteditable="plaintext-only"][role="textbox"]',
  'div[contenteditable="true"][role="textbox"][aria-label]',
  'div[contenteditable="true"][data-lexical-editor="true"]',
].join(", ");

function isDmOrNonReplySurface(el) {
  if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
  if (/^\/messages(\/|$)/i.test(location.pathname)) return true;
  if (
    el.closest?.(
      '.x-ai-reply-group, .x-ai-toast-host, [role="search"], [data-testid="SearchBox_Search_Input"], [data-testid="DMDrawer"], [data-testid^="dmComposer"], [data-testid="DM_Conversation"]'
    )
  ) {
    return true;
  }
  const testId = el.getAttribute("data-testid") || "";
  return /^dmComposer/i.test(testId);
}

function isComposerBox(el) {
  if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
  if (el.disabled || el.readOnly) return false;
  if (isDmOrNonReplySurface(el) || isGrokSurface(el)) return false;
  if (
    el.closest?.(
      '[data-testid^="birdwatch"], [data-testid*="altText" i], [data-testid*="report" i]'
    )
  ) {
    return false;
  }

  const isTextarea = el.tagName === "TEXTAREA";
  const editable =
    isTextarea ||
    el.matches?.(COMPOSER_SELECTOR) ||
    (el.getAttribute("contenteditable") === "true" &&
      Boolean(el.closest('[data-testid^="tweetTextarea"], [data-testid*="tweetTextarea"]')));
  if (!editable) return false;

  const testId = `${el.getAttribute("data-testid") || ""} ${el.closest("[data-testid]")?.getAttribute("data-testid") || ""}`;
  if (/tweetTextarea/i.test(testId)) return true;
  if (el.getAttribute("data-lexical-editor") === "true") return true;
  if (el.getAttribute("contenteditable") === "plaintext-only" && el.getAttribute("role") === "textbox") {
    return true;
  }
  const label = cleanText(
    `${el.getAttribute("aria-label") || ""} ${el.getAttribute("placeholder") || ""} ${el.getAttribute("aria-placeholder") || ""}`
  );
  if (isTextarea) {
    // Tighten <textarea> matching so Report Post ("Tell us more about this post"), Community Notes, and Postal code never match.
    // Test each attribute separately (so "^" anchors work) and keep CJK/KO phrases OUT of the ASCII-only "\b" group
    const textareaLabels = [el.getAttribute("aria-label"), el.getAttribute("placeholder"), el.getAttribute("aria-placeholder")]
      .map((v) => cleanText(v || ""))
      .filter(Boolean);
    return textareaLabels.some((l) =>
      /\b(?:post text|post your reply|compose post|new post|add another post|add a comment|tweet text|tweet your reply|what.?s happening|postea tu respuesta)\b|^(?:reply|quote|balas|posting balasan|responder|répondre|antworten)\b|^(?:返信をポスト|ポストテキスト|发布你的回复|發布你的回覆|發佈你的回覆|답글 게시하기)/i.test(
        l
      )
    );
  }
  return /post|reply|quote|what.?s happening|tweet|balas|kutip|返信|ポスト|回复|回覆|发帖|답글|게시|responder|répondre|antworten/i.test(label);
}

function hasAnyComposerHintInDom(scope) {
  if (!scope || typeof scope.querySelectorAll !== "function") return false;
  const candidates = scope.querySelectorAll(
    '[data-testid^="tweetButton"], [data-testid^="tweetTextarea"], [contenteditable="true"], [contenteditable="plaintext-only"], textarea, [role="dialog"], dialog[open]'
  );
  for (const el of candidates) {
    if (!el) continue;
    if (
      el.closest?.(
        '[data-testid="DMDrawer"], [data-testid="HoverCard"], [data-testid="Dropdown"], [role="search"], [data-testid^="grok" i], [data-testid*="GrokDrawer" i]'
      )
    ) {
      continue;
    }
    return true;
  }
  return false;
}

function queryDeep(root, selector) {
  const scope = root || document;
  const found = [];
  const seen = new Set();
  const visit = (node) => {
    if (!node || seen.has(node)) return;
    seen.add(node);
    if (node.querySelectorAll) {
      try {
        found.push(...node.querySelectorAll(selector));
      } catch (e) {}
    }
    // Traverse shadow roots strictly within bounded scoped containers (NEVER allocate document.querySelectorAll("*"))
    if (typeof node.querySelectorAll === "function") {
      try {
        const containerHosts = node.querySelectorAll(
          '[role="dialog"], dialog[open], [data-testid*="tweetTextarea"], #layers > div'
        );
        for (const child of containerHosts) {
          if (child.shadowRoot) visit(child.shadowRoot);
        }
        if (found.length === 0 && typeof document.createTreeWalker === "function") {
          const walkRoots =
            node === document
              ? [
                  document.getElementById("layers"),
                  document.querySelector('[data-testid="primaryColumn"], main'),
                ].filter(Boolean)
              : [node];
          let visitedCount = 0;
          for (const wRoot of walkRoots) {
            if (visitedCount >= 400) break;
            const walker = document.createTreeWalker(wRoot, NodeFilter.SHOW_ELEMENT);
            let cur = walker.nextNode();
            while (cur && visitedCount < 400) {
              visitedCount += 1;
              if (cur.shadowRoot) visit(cur.shadowRoot);
              cur = walker.nextNode();
            }
          }
        }
      } catch (e) {}
    }
  };
  visit(scope);
  return found;
}

function isGrokChatRoute(pathname = location.pathname) {
  return /^\/i\/grok(\/|$)/i.test(String(pathname || ""));
}

function isGrokSurface(el) {
  if (!el) return false;
  if (isGrokChatRoute()) return true;
  if (el.closest?.('[data-testid^="grok" i], [data-testid*="GrokDrawer" i]')) return true;
  // Never inspect user-typed el.textContent (typing "ask anything" in a normal draft must not break composer detection)
  const meta = `${el.getAttribute?.("aria-label") || ""} ${el.getAttribute?.("placeholder") || ""} ${el.getAttribute?.("aria-placeholder") || ""} ${el.getAttribute?.("data-placeholder") || ""}`.slice(0, 240);
  return /ask anything|what should we explore|meet grok/i.test(meta);
}

const COMPOSER_PLACEHOLDER_LABEL_RE =
  /^(?:post your reply|what.?s happening\??|tweet your reply|posting balasan|返信をポスト|发布你的回复|發布你的回覆|發佈你的回覆|답글 게시하기|postea tu respuesta)[.!?…]{0,3}$/i;

const PLACEHOLDER_WALK_SKIP_SEL = [
  "article",
  "aside",
  "nav",
  "header",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "svg",
  "script",
  "style",
  "textarea",
  "input",
  '[contenteditable="true"]',
  '[contenteditable="plaintext-only"]',
  '[role="heading"]',
  '[role="search"]',
  '[role="navigation"]',
  '[role="banner"]',
  '[role="complementary"]',
  '[data-testid="sidebarColumn"]',
  '[data-testid="tweet"]',
  '[data-testid="tweetText"]',
  '[data-testid="quoteTweet"]',
  '[data-testid="DMDrawer"]',
  '[data-testid="HoverCard"]',
  '[data-testid="Dropdown"]',
  '[data-testid^="grok" i]',
  '[data-testid*="GrokDrawer" i]',
  '[data-testid^="birdwatch"]',
  '[data-testid*="altText" i]',
  '[data-testid*="report" i]',
  ".x-ai-reply-group",
  ".x-ai-toast-host",
].join(", ");

function isEligiblePlaceholderEditable(el) {
  if (!el || el.nodeType !== Node.ELEMENT_NODE || el.disabled || el.readOnly) return false;
  const ce = el.getAttribute?.("contenteditable");
  const isRealEditable = el.tagName === "TEXTAREA" || ce === "true" || ce === "plaintext-only";
  if (!isRealEditable) return false;
  if (isDmOrNonReplySurface(el) || isGrokSurface(el)) return false;
  if (
    el.closest?.(
      '[data-testid^="birdwatch"], [data-testid*="altText" i], [data-testid*="report" i], [data-testid="sidebarColumn"], aside, nav, [role="search"], [role="complementary"]'
    )
  ) {
    return false;
  }
  // If the editable carries its own explicit label/placeholder attributes, it must pass isComposerBox()
  // rather than bypassing it (prevents Report/Note <textarea> or Article body editors from false-mounting)
  const ownMeta = cleanText(
    `${el.getAttribute?.("aria-label") || ""} ${el.getAttribute?.("placeholder") || ""} ${el.getAttribute?.("aria-placeholder") || ""}`
  );
  if (ownMeta && !isComposerBox(el)) return false;
  return true;
}

function findComposerFromPlaceholder(root) {
  if (/^\/messages(\/|$)/i.test(location.pathname) || isGrokChatRoute()) return [];
  const scope = root && (root.querySelectorAll || root instanceof ShadowRoot) ? root : document;
  if (!hasAnyComposerHintInDom(scope)) return [];

  // Prioritize modal roots (non-empty #layers, open dialogs) before primaryColumn/main so timeline content never starves modals
  let walkRoots;
  let hasMainRoot = false;
  if (scope === document) {
    const layersEl = document.getElementById("layers");
    const mainEl = document.querySelector('[data-testid="primaryColumn"], main');
    hasMainRoot = Boolean(mainEl);
    const rawRoots = [
      layersEl && layersEl.childElementCount > 0 ? layersEl : null,
      ...document.querySelectorAll('[role="dialog"], dialog[open]'),
      mainEl,
    ].filter(Boolean);
    walkRoots = rawRoots.filter(
      (r, idx) => !rawRoots.some((other, oIdx) => oIdx !== idx && other.contains(r))
    );
    if (walkRoots.length === 0) {
      walkRoots = [document.body || document];
    }
  } else {
    walkRoots = [scope];
  }

  const hints = [];
  const collectHintsFrom = (wRoot) => {
    const walker = document.createTreeWalker(
      wRoot,
      NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
      {
        acceptNode(node) {
          if (node.nodeType === Node.ELEMENT_NODE) {
            if (node !== wRoot && node.matches?.(PLACEHOLDER_WALK_SKIP_SEL)) {
              return NodeFilter.FILTER_REJECT;
            }
            return NodeFilter.FILTER_SKIP;
          }
          const trimmed = (node.nodeValue || "").trim();
          return trimmed.length > 0 && trimmed.length <= 64 && COMPOSER_PLACEHOLDER_LABEL_RE.test(trimmed)
            ? NodeFilter.FILTER_ACCEPT
            : NodeFilter.FILTER_REJECT;
        },
      }
    );
    let textNode = walker.nextNode();
    while (textNode && hints.length < 12) {
      const el = textNode.parentElement;
      if (el && !el.closest?.(PLACEHOLDER_WALK_SKIP_SEL)) {
        hints.push(el);
      }
      textNode = walker.nextNode();
    }
  };

  for (const wRoot of walkRoots) {
    if (hints.length >= 12) break;
    collectHintsFrom(wRoot);
  }
  // If no primaryColumn/main exists (e.g. stripped shell page with only a non-empty #layers toast), fall back to document.body
  if (
    scope === document &&
    hints.length === 0 &&
    !hasMainRoot &&
    document.body &&
    !walkRoots.includes(document.body)
  ) {
    collectHintsFrom(document.body);
  }

  const found = [];
  const seen = new Set();

  const consider = (start) => {
    if (!start) return;
    let node = start;
    for (let depth = 0; node && depth < 6; depth += 1, node = node.parentElement) {
      if (scope !== document && node !== scope && !scope.contains?.(node)) break;
      const tag = node.tagName;
      if (
        tag === "BODY" ||
        tag === "HTML" ||
        tag === "MAIN" ||
        tag === "SECTION" ||
        tag === "ARTICLE" ||
        tag === "ASIDE" ||
        tag === "NAV" ||
        node.getAttribute?.("data-testid") === "primaryColumn" ||
        node.getAttribute?.("data-testid") === "sidebarColumn"
      ) {
        break;
      }
      const editables = node.querySelectorAll?.(
        '[contenteditable="true"], [contenteditable="plaintext-only"], textarea'
      );
      if (editables && editables.length > 0) {
        for (const editable of editables) {
          if (!editable || seen.has(editable) || editable.contains(start)) continue;
          if (scope !== document && !scope.contains?.(editable)) continue;
          if (!isEligiblePlaceholderEditable(editable)) continue;
          seen.add(editable);
          placeholderComposerBoxes.add(editable);
          found.push(editable);
          return;
        }
      }
      if (node === scope) break;
    }
  };

  hints.forEach(consider);
  return found;
}

function queryComposerBoxes(root, allowPlaceholderWalk = true) {
  if (/^\/messages(\/|$)/i.test(location.pathname) || isGrokChatRoute()) return [];
  const scope = root && (root.querySelectorAll || root instanceof ShadowRoot) ? root : document;
  if (!hasAnyComposerHintInDom(scope)) return [];
  const nodes = queryDeep(
    scope,
    `${COMPOSER_SELECTOR}, [data-testid^="tweetTextarea"] [contenteditable="true"], [data-testid*="tweetTextarea"] [contenteditable], textarea`
  );
  const found = [];
  const seen = new Set();
  for (const node of nodes) {
    if (seen.has(node)) continue;
    if (!isComposerBox(node)) continue;
    seen.add(node);
    found.push(node);
  }
  // Run placeholder TreeWalker whenever allowPlaceholderWalk is true so a bare modal composer is found even alongside a standard timeline composer
  if (allowPlaceholderWalk) {
    for (const node of findComposerFromPlaceholder(scope)) {
      if (seen.has(node)) continue;
      if (!isEligiblePlaceholderEditable(node)) continue;
      seen.add(node);
      placeholderComposerBoxes.add(node);
      found.push(node);
    }
  }
  return found;
}

function isPlaceholderDiscoveredBox(el) {
  if (!el || !el.isConnected) return false;
  if (!placeholderComposerBoxes.has(el)) return false;
  return isEligiblePlaceholderEditable(el);
}

let domDirtySinceLastScan = true;

function isExtensionNode(node) {
  if (!node || node.nodeType !== Node.ELEMENT_NODE) return false;
  return Boolean(
    node.id === "x-ai-reply-overlay" ||
      node.id === "x-ai-reply-styles" ||
      node.matches?.(".x-ai-reply-group, .x-ai-reply-button, .x-ai-toast-host, .x-ai-reply-overlay-host")
  );
}

function hasRelevantDomMutation(mutations) {
  for (let i = 0; i < mutations.length; i++) {
    const m = mutations[i];
    if (m.addedNodes.length === 0 && m.removedNodes.length === 0) continue;

    // Ignore mutations that only add/remove our own extension elements
    let hasExternalNode = false;
    for (const n of m.addedNodes) {
      if (!isExtensionNode(n)) {
        hasExternalNode = true;
        break;
      }
    }
    if (!hasExternalNode) {
      for (const n of m.removedNodes) {
        if (!isExtensionNode(n)) {
          hasExternalNode = true;
          break;
        }
      }
    }
    if (!hasExternalNode) continue;

    const target = m.target;
    if (target && target.nodeType === Node.ELEMENT_NODE) {
      if (
        target.closest?.(
          ".x-ai-reply-group, .x-ai-reply-button, .x-ai-toast-host, .x-ai-reply-overlay-host, #x-ai-reply-overlay"
        )
      ) {
        continue;
      }

      let activeEditor = target.closest?.(COMPOSER_SELECTOR);
      if (!activeEditor) {
        let cur = target;
        for (let d = 0; cur && d < 14; d += 1, cur = cur.parentElement) {
          if (placeholderComposerBoxes.has(cur)) {
            activeEditor = cur;
            break;
          }
          if (
            cur.tagName === "BODY" ||
            cur.tagName === "MAIN" ||
            cur.getAttribute?.("role") === "dialog"
          ) {
            break;
          }
        }
      }
      if (activeEditor) {
        const existingBtn = boxButtonMap.get(activeEditor);
        if (existingBtn && existingBtn.isConnected) continue;
      }
    }
    return true;
  }
  return false;
}

function scheduleReplyBoxScan() {
  if (isInsertingText || observerDebounceTimer) return;
  observerDebounceTimer = setTimeout(() => {
    observerDebounceTimer = null;
    if (isInsertingText) return;
    if (typeof requestAnimationFrame === "function" && !document.hidden) {
      if (observerRafId) cancelAnimationFrame(observerRafId);
      observerRafId = requestAnimationFrame(() => {
        observerRafId = null;
        if (!isInsertingText) insertButtonIntoReplyBoxes();
      });
    } else {
      insertButtonIntoReplyBoxes();
    }
  }, 110);
}

const observer = new MutationObserver((mutations) => {
  if (isInsertingText) return;
  if (!hasRelevantDomMutation(mutations)) return;
  domDirtySinceLastScan = true;
  scheduleReplyBoxScan();
});

// ═══════════════════════════════════════════════════════════════
// GPU-Composited Styles (transform & opacity only)
// ═══════════════════════════════════════════════════════════════
const SPARKLE_SVG = `<svg class="x-ai-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M7.2 1.8C7.45 1.1 8.45 1.1 8.7 1.8L9.65 4.55C9.88 5.2 10.4 5.72 11.05 5.95L13.8 6.9C14.5 7.15 14.5 8.15 13.8 8.4L11.05 9.35C10.4 9.58 9.88 10.1 9.65 10.75L8.7 13.5C8.45 14.2 7.45 14.2 7.2 13.5L6.25 10.75C6.02 10.1 5.5 9.58 4.85 9.35L2.1 8.4C1.4 8.15 1.4 7.15 2.1 6.9L4.85 5.95C5.5 5.72 6.02 5.2 6.25 4.55L7.2 1.8Z" fill="currentColor"/><circle cx="13" cy="2.8" r="1.15" fill="currentColor" opacity="0.85"/></svg>`;
const SPINNER_SVG = `<svg class="x-ai-icon x-ai-spin" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="5.75" stroke="currentColor" stroke-opacity="0.28" stroke-width="2"/><path d="M13.75 8A5.75 5.75 0 0 0 8 2.25" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`;
const CHECK_SVG = `<svg class="x-ai-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3.5 8.3L6.6 11.4L12.6 4.8" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

let stylesInjected = false;

function injectStyles() {
  if (stylesInjected && document.getElementById("x-ai-reply-styles")) return;
  if (document.getElementById("x-ai-reply-styles")) {
    stylesInjected = true;
    return;
  }
  const style = document.createElement("style");
  style.id = "x-ai-reply-styles";
  style.textContent = `
    @keyframes xAiSpin {
      to { transform: rotate(360deg); }
    }
    @keyframes xAiBtnEnter {
      from { opacity: 0; transform: translate3d(0, 3px, 0) scale(0.94); }
      to { opacity: 1; transform: translate3d(0, 0, 0) scale(1); }
    }
    @keyframes xAiSheen {
      0% { transform: translate3d(-130%, 0, 0); }
      100% { transform: translate3d(130%, 0, 0); }
    }
    @keyframes xAiToastIn {
      from { opacity: 0; transform: translate3d(0, 10px, 0) scale(0.97); }
      to { opacity: 1; transform: translate3d(0, 0, 0) scale(1); }
    }

    #x-ai-reply-overlay,
    .x-ai-reply-overlay-host {
      position: fixed;
      inset: 0;
      width: 0;
      height: 0;
      z-index: 2147483000;
      pointer-events: none;
      overflow: visible;
    }

    .x-ai-reply-group {
      position: fixed;
      z-index: 2147483646;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      pointer-events: none;
    }

    .x-ai-angle-bar {
      display: inline-flex;
      align-items: center;
      gap: 2px;
      height: 27px;
      position: absolute;
      right: 0;
      bottom: 34px;
      margin-bottom: 0;
      padding: 2px 4px;
      border-radius: 999px;
      background: rgba(15, 20, 25, 0.95);
      border: 1px solid rgba(255, 255, 255, 0.16);
      box-shadow: 0 4px 14px rgba(0, 0, 0, 0.34);
      opacity: 0;
      transform: translate3d(0, 6px, 0) scale(0.96);
      pointer-events: none;
      backface-visibility: hidden;
      transition:
        opacity 0.16s cubic-bezier(0.22, 1, 0.36, 1),
        transform 0.16s cubic-bezier(0.22, 1, 0.36, 1);
    }

    /* Invisible hover bridge covering the 7px gap between AI Reply button and angle bar */
    .x-ai-angle-bar::after {
      content: "";
      position: absolute;
      left: -6px;
      right: -6px;
      top: 100%;
      height: 14px;
      pointer-events: none;
    }

    .x-ai-reply-group[data-placement="bottom"] .x-ai-angle-bar {
      bottom: auto;
      top: 34px;
      transform: translate3d(0, -6px, 0) scale(0.96);
    }

    .x-ai-reply-group[data-placement="bottom"] .x-ai-angle-bar::after {
      top: auto;
      bottom: 100%;
    }

    .x-ai-reply-group[data-align="left"] .x-ai-angle-bar {
      right: auto;
      left: 0;
    }

    .x-ai-reply-group:hover .x-ai-angle-bar,
    .x-ai-reply-group:focus-within .x-ai-angle-bar,
    .x-ai-reply-group[data-open="true"] .x-ai-angle-bar {
      opacity: 1;
      transform: translate3d(0, 0, 0) scale(1);
      pointer-events: auto;
    }

    .x-ai-reply-group:hover .x-ai-angle-bar::after,
    .x-ai-reply-group:focus-within .x-ai-angle-bar::after,
    .x-ai-reply-group[data-open="true"] .x-ai-angle-bar::after {
      pointer-events: auto;
    }

    .x-ai-reply-group[data-busy="true"] .x-ai-angle-bar,
    .x-ai-reply-group[data-busy="true"] .x-ai-angle-bar::after {
      opacity: 0 !important;
      pointer-events: none !important;
    }

    .x-ai-angle-pill {
      appearance: none;
      border: none;
      background: transparent;
      color: #d6d9db;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif;
      font-size: 10.5px;
      font-weight: 650;
      padding: 3px 7px;
      border-radius: 999px;
      cursor: pointer;
      white-space: nowrap;
      line-height: 1;
      transition: background 0.14s ease, color 0.14s ease, transform 0.12s ease;
    }
    .x-ai-angle-pill:hover {
      background: rgba(29, 155, 240, 0.24);
      color: #ffffff;
      transform: translate3d(0, -0.5px, 0);
    }
    .x-ai-angle-pill:active {
      transform: scale(0.95);
    }

    .x-ai-reply-button {
      position: relative;
      pointer-events: auto;
      overflow: hidden;
      contain: layout paint;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 5px;
      min-width: 82px;
      height: 27px;
      padding: 0 11px;
      border-radius: 999px;
      border: 1px solid rgba(255, 255, 255, 0.22);
      background: linear-gradient(135deg, #1d9bf0 0%, #4f46e5 55%, #7c3aed 100%);
      color: #ffffff;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif;
      font-size: 11.5px;
      font-weight: 700;
      letter-spacing: 0.01em;
      line-height: 1;
      white-space: nowrap;
      user-select: none;
      cursor: pointer;
      backface-visibility: hidden;
      transform: translate3d(0, 0, 0);
      box-shadow: 0 2px 8px rgba(29, 155, 240, 0.26), inset 0 1px 0 rgba(255, 255, 255, 0.22);
      animation: xAiBtnEnter 0.18s cubic-bezier(0.22, 1, 0.36, 1) both;
      transition:
        transform 0.16s cubic-bezier(0.22, 1, 0.36, 1),
        opacity 0.16s ease,
        box-shadow 0.18s ease;
    }

    .x-ai-reply-button::after {
      content: "";
      position: absolute;
      inset: 0;
      background: linear-gradient(
        105deg,
        transparent 20%,
        rgba(255, 255, 255, 0.26) 50%,
        transparent 80%
      );
      transform: translate3d(-130%, 0, 0);
      pointer-events: none;
    }

    .x-ai-reply-button:hover {
      transform: translate3d(0, -1.5px, 0) scale(1.025);
      box-shadow: 0 6px 16px rgba(79, 70, 229, 0.38), 0 2px 6px rgba(29, 155, 240, 0.28), inset 0 1px 0 rgba(255, 255, 255, 0.34);
    }

    .x-ai-reply-button:active {
      transform: translate3d(0, 0, 0) scale(0.96);
    }

    .x-ai-reply-button:focus-visible {
      outline: 2px solid #38bdf8;
      outline-offset: 2px;
    }

    .x-ai-reply-button[data-loading="true"] {
      pointer-events: none;
      opacity: 0.94;
    }

    .x-ai-reply-button[data-loading="true"]::after {
      animation: xAiSheen 1.35s cubic-bezier(0.4, 0, 0.2, 1) infinite;
    }

    .x-ai-reply-button[data-state="done"] {
      background: linear-gradient(135deg, #059669 0%, #10b981 100%);
      box-shadow: 0 4px 12px rgba(16, 185, 129, 0.34);
    }

    .x-ai-reply-button .x-ai-icon {
      width: 12.5px;
      height: 12.5px;
      flex-shrink: 0;
    }

    .x-ai-reply-button .x-ai-spin {
      animation: xAiSpin 0.72s linear infinite;
    }

    .x-ai-toast-host {
      position: fixed;
      right: 20px;
      bottom: 20px;
      z-index: 2147483647;
      display: flex;
      flex-direction: column;
      gap: 8px;
      max-width: min(390px, calc(100vw - 32px));
      pointer-events: none;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif;
    }

    .x-ai-toast {
      pointer-events: auto;
      contain: layout paint;
      display: flex;
      align-items: flex-start;
      gap: 10px;
      padding: 11px 14px;
      border-radius: 14px;
      background: rgba(15, 20, 25, 0.97);
      border: 1px solid rgba(255, 255, 255, 0.14);
      box-shadow: 0 10px 28px rgba(0, 0, 0, 0.42);
      color: #f7f9f9;
      font-size: 12.5px;
      line-height: 1.45;
      backface-visibility: hidden;
      animation: xAiToastIn 0.2s cubic-bezier(0.22, 1, 0.36, 1) both;
      transition: opacity 0.16s ease, transform 0.16s ease;
    }

    .x-ai-toast[data-leaving="true"] {
      opacity: 0;
      transform: translate3d(0, 8px, 0) scale(0.97);
    }

    .x-ai-toast-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      margin-top: 5px;
      flex-shrink: 0;
      background: #38bdf8;
      box-shadow: 0 0 8px currentColor;
    }
    .x-ai-toast[data-type="error"] .x-ai-toast-dot { background: #f43f5e; color: #f43f5e; }
    .x-ai-toast[data-type="warn"] .x-ai-toast-dot { background: #f59e0b; color: #f59e0b; }
    .x-ai-toast[data-type="success"] .x-ai-toast-dot { background: #10b981; color: #10b981; }
    .x-ai-toast[data-type="translate"] .x-ai-toast-dot { background: #a78bfa; color: #a78bfa; }

    .x-ai-toast-label {
      font-size: 10.5px;
      font-weight: 700;
      letter-spacing: 0.03em;
      text-transform: uppercase;
      color: #a78bfa;
      margin-bottom: 2px;
    }

    .x-ai-toast-body {
      flex: 1;
      min-width: 0;
      word-break: break-word;
    }

    .x-ai-toast-actions {
      display: flex;
      align-items: center;
      gap: 6px;
      margin-top: 7px;
    }

    .x-ai-toast-btn {
      appearance: none;
      border: 1px solid rgba(29, 155, 240, 0.45);
      background: rgba(29, 155, 240, 0.18);
      color: #7dd3fc;
      font-family: inherit;
      font-size: 11.5px;
      font-weight: 600;
      padding: 4px 10px;
      border-radius: 999px;
      cursor: pointer;
      transition: background 0.15s ease, border-color 0.15s ease;
    }
    .x-ai-toast-btn:hover {
      background: rgba(29, 155, 240, 0.3);
      border-color: rgba(56, 189, 248, 0.75);
    }

    .x-ai-toast-close {
      appearance: none;
      border: none;
      background: transparent;
      color: #8b98a5;
      font-size: 15px;
      line-height: 1;
      padding: 2px 4px;
      cursor: pointer;
      border-radius: 6px;
    }
    .x-ai-toast-close:hover {
      color: #ffffff;
      background: rgba(255, 255, 255, 0.08);
    }

    @media (prefers-reduced-motion: reduce) {
      .x-ai-reply-button, .x-ai-reply-button::after, .x-ai-angle-bar, .x-ai-toast {
        transition: none !important;
        animation: none !important;
      }
    }
  `;
  (document.head || document.documentElement).appendChild(style);
  stylesInjected = true;
}

function showToast(message, options = {}) {
  injectStyles();
  const {
    type = "info",
    title = "",
    duration = 4500,
    actionLabel = "",
    onAction = null,
  } = options;

  let host = document.querySelector(".x-ai-toast-host");
  if (!host) {
    host = document.createElement("div");
    host.className = "x-ai-toast-host";
    (document.body || document.documentElement).appendChild(host);
  }

  while (host.children.length >= 2) {
    host.firstElementChild.remove();
  }

  const toast = document.createElement("div");
  toast.className = "x-ai-toast";
  toast.dataset.type = type;

  const dot = document.createElement("span");
  dot.className = "x-ai-toast-dot";

  const body = document.createElement("div");
  body.className = "x-ai-toast-body";

  if (title) {
    const labelNode = document.createElement("div");
    labelNode.className = "x-ai-toast-label";
    labelNode.textContent = title;
    body.appendChild(labelNode);
  }

  const textNode = document.createElement("div");
  textNode.textContent = message;
  body.appendChild(textNode);

  const dismiss = () => {
    if (toast.dataset.leaving === "true") return;
    toast.dataset.leaving = "true";
    setTimeout(() => toast.remove(), 170);
  };

  if (actionLabel && typeof onAction === "function") {
    const actions = document.createElement("div");
    actions.className = "x-ai-toast-actions";
    const actBtn = document.createElement("button");
    actBtn.type = "button";
    actBtn.className = "x-ai-toast-btn";
    actBtn.textContent = actionLabel;
    actBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      onAction();
      dismiss();
    });
    actions.appendChild(actBtn);
    body.appendChild(actions);
  }

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "x-ai-toast-close";
  closeBtn.setAttribute("aria-label", "Close");
  closeBtn.textContent = "×";
  closeBtn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    dismiss();
  });

  toast.appendChild(dot);
  toast.appendChild(body);
  toast.appendChild(closeBtn);
  host.appendChild(toast);

  if (duration > 0) {
    setTimeout(dismiss, duration);
  }
}

function openExtensionSettings() {
  try {
    chrome.runtime.sendMessage({ action: "openOptions" }, () => {
      void chrome.runtime.lastError;
    });
  } catch (e) {
    showToast("Extension was recently updated. Please refresh X (F5) first.", {
      type: "warn",
    });
  }
}

// ═══════════════════════════════════════════════════════════════
// Settings Sync (chrome.storage.local v2 with seamless sync fallback)
// ═══════════════════════════════════════════════════════════════
const SETTINGS_KEYS = [
  "baseUrl",
  "apiKey",
  "model",
  "prompt",
  "timeout",
  "visionMode",
  "translationPreview",
  "shortcutEnabled",
  "_storageV2",
];
let usingLocalStorageV2 = false;
let settingsVersion = 0;
let settingsLoadInFlight = null;
const settingsDirtyKeysDuringLoad = new Set();
// Sync-area dirty keys are tracked SEPARATELY: a legacy sync purge must never block authoritative local v2 values
const syncDirtyKeysDuringLoad = new Set();

function hasValidProfilesList(arr) {
  return Array.isArray(arr) && arr.some((p) => p && typeof p === "object");
}

function normalizeBaseUrl(raw) {
  let v = String(raw || "").trim();
  if (!v) return DEFAULT_BASE_URL;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(v)) {
    const isLocal = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|192\.168\.|10\.)/i.test(v);
    v = (isLocal ? "http://" : "https://") + v;
  }
  return v.replace(/\/+$/, "");
}

function clampTimeoutSec(value) {
  const t = Number(value);
  if (!Number.isFinite(t) || t <= 0) return 60;
  return Math.min(Math.max(Math.round(t), 5), 180);
}

function applyStorageData(data, { allowUndefinedReset = false, skipKeys = null } = {}) {
  if (!data) return;
  const shouldApply = (k) =>
    Object.prototype.hasOwnProperty.call(data, k) &&
    !(skipKeys && skipKeys.has(k)) &&
    (allowUndefinedReset || data[k] !== undefined);

  if (shouldApply("_storageV2")) {
    usingLocalStorageV2 = data._storageV2 === true;
  }
  if (shouldApply("baseUrl")) {
    settingsCache.baseUrl = normalizeBaseUrl(data.baseUrl || DEFAULT_BASE_URL);
  }
  if (shouldApply("apiKey")) {
    settingsCache.apiKey = data.apiKey || "";
  }
  if (shouldApply("model")) {
    settingsCache.model = data.model || DEFAULT_MODEL;
  }
  if (shouldApply("prompt")) {
    settingsCache.prompt = data.prompt !== undefined ? data.prompt : DEFAULT_PROMPT;
  }
  if (shouldApply("timeout")) {
    settingsCache.timeout = clampTimeoutSec(data.timeout);
  }
  if (shouldApply("visionMode")) {
    settingsCache.visionMode = data.visionMode !== false;
  }
  if (shouldApply("translationPreview")) {
    settingsCache.translationPreview = data.translationPreview !== false;
  }
  if (shouldApply("shortcutEnabled")) {
    settingsCache.shortcutEnabled = data.shortcutEnabled !== false;
  }
}

function readStorageArea(area, keys) {
  return new Promise((resolve) => {
    try {
      if (!chrome.storage || !chrome.storage[area]) return resolve(null);
      chrome.storage[area].get(keys, (data) => {
        if (chrome.runtime.lastError) {
          console.warn("[X AI Reply] Storage read error:", chrome.runtime.lastError.message);
          return resolve(null);
        }
        resolve(data || {});
      });
    } catch (e) {
      resolve(null);
    }
  });
}

function loadSettings() {
  if (settingsLoadInFlight) return settingsLoadInFlight;

  const startVersion = settingsVersion;
  settingsDirtyKeysDuringLoad.clear();
  syncDirtyKeysDuringLoad.clear();

  settingsLoadInFlight = (async () => {
    try {
      const readKeys = [...SETTINGS_KEYS, "profiles"];
      const localData = await readStorageArea("local", readKeys);
      let source = null;

      // Never lock settingsLoaded=true on transient chrome.storage.local failure (would cache empty apiKey forever)
      if (localData === null) {
        return settingsCache;
      }

      const hasLocalV2 = Boolean(
        localData._storageV2 === true ||
          hasValidProfilesList(localData.profiles) ||
          Boolean(localData.apiKey)
      );

      if (hasLocalV2) {
        usingLocalStorageV2 = true;
        source = localData;
      } else {
        const syncData = await readStorageArea("sync", readKeys);
        // Never lock settingsLoaded=true on transient chrome.storage.sync read failure for legacy v1 users
        if (syncData === null && chrome.storage?.sync) {
          return settingsCache;
        }
        const merged = {};
        if (syncData) {
          for (const k of readKeys) {
            if (Object.prototype.hasOwnProperty.call(syncData, k) && syncData[k] !== undefined) {
              merged[k] = syncData[k];
            }
          }
        }
        for (const k of readKeys) {
          if (!Object.prototype.hasOwnProperty.call(localData, k) || localData[k] === undefined) continue;
          if (k === "apiKey" && !localData.apiKey && merged.apiKey) continue;
          if (k === "profiles" && !hasValidProfilesList(localData.profiles) && hasValidProfilesList(merged.profiles)) {
            continue;
          }
          merged[k] = localData[k];
        }
        source = merged;
      }

      // Preserve any fresher values delivered by storage.onChanged while this async load was in flight
      // NEVER clobber usingLocalStorageV2 back to false once promoted by local v2 data (prevents sync-removal events from wiping local keys)
      // With local v2 data, ONLY local-area changes are fresher — sync events (legacy purge / Chrome Sync) must not skip local keys
      let skipKeys = null;
      if (settingsVersion !== startVersion) {
        if (hasLocalV2) {
          skipKeys = settingsDirtyKeysDuringLoad;
        } else {
          const effectiveSyncDirty = [...syncDirtyKeysDuringLoad].filter(
            (k) => !Object.prototype.hasOwnProperty.call(localData, k) || localData[k] === undefined
          );
          skipKeys = new Set([...settingsDirtyKeysDuringLoad, ...effectiveSyncDirty]);
        }
      }
      applyStorageData(
        {
          baseUrl: source.baseUrl || DEFAULT_BASE_URL,
          apiKey: source.apiKey || "",
          model: source.model || DEFAULT_MODEL,
          prompt: source.prompt !== undefined ? source.prompt : DEFAULT_PROMPT,
          timeout: clampTimeoutSec(source.timeout),
          visionMode: source.visionMode !== false,
          translationPreview: source.translationPreview !== false,
          shortcutEnabled: source.shortcutEnabled !== false,
          _storageV2: Boolean(hasLocalV2 || usingLocalStorageV2 || source._storageV2 === true),
        },
        { skipKeys }
      );
      settingsLoaded = true;
    } catch (e) {} finally {
      settingsLoadInFlight = null;
      settingsDirtyKeysDuringLoad.clear();
      syncDirtyKeysDuringLoad.clear();
    }
    return settingsCache;
  })();

  return settingsLoadInFlight;
}

try {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local") {
      const relevant =
        SETTINGS_KEYS.some((k) => Object.prototype.hasOwnProperty.call(changes, k)) ||
        Object.prototype.hasOwnProperty.call(changes, "profiles");
      if (!relevant) return;
      settingsVersion += 1;
      const patch = {};
      for (const key of SETTINGS_KEYS) {
        if (Object.prototype.hasOwnProperty.call(changes, key)) {
          patch[key] = changes[key].newValue;
          if (settingsLoadInFlight) settingsDirtyKeysDuringLoad.add(key);
        }
      }
      applyStorageData(patch, { allowUndefinedReset: true });
      // Promote usingLocalStorageV2 AFTER applyStorageData so concurrent _storageV2 removal doesn't undo active apiKey/profiles promotion
      if (
        changes._storageV2?.newValue === true ||
        Boolean(changes.apiKey?.newValue) ||
        hasValidProfilesList(changes.profiles?.newValue)
      ) {
        usingLocalStorageV2 = true;
        if (settingsLoadInFlight) settingsDirtyKeysDuringLoad.add("_storageV2");
      }
      return;
    }
    if (area === "sync" && !usingLocalStorageV2) {
      const relevant = SETTINGS_KEYS.some((k) => Object.prototype.hasOwnProperty.call(changes, k));
      if (!relevant) return;
      settingsVersion += 1;
      const patch = {};
      for (const key of SETTINGS_KEYS) {
        if (Object.prototype.hasOwnProperty.call(changes, key)) {
          patch[key] = changes[key].newValue;
          if (settingsLoadInFlight) syncDirtyKeysDuringLoad.add(key);
        }
      }
      applyStorageData(patch, { allowUndefinedReset: true });
    }
  });
} catch (e) {}

function buildEndpoint(baseUrl) {
  const normalized = normalizeBaseUrl(baseUrl || DEFAULT_BASE_URL);
  try {
    const u = new URL(normalized);
    const cleanPath = u.pathname.replace(/\/+$/, "");
    u.pathname = /\/chat\/completions$/i.test(cleanPath)
      ? cleanPath
      : `${cleanPath}/chat/completions`;
    return u.toString();
  } catch (e) {
    if (!/\/chat\/completions(\?.*)?$/i.test(normalized)) {
      return normalized + "/chat/completions";
    }
    return normalized;
  }
}

// ═══════════════════════════════════════════════════════════════
// Deep Post Context + Vision Image URL Extractor
// ═══════════════════════════════════════════════════════════════
function cleanText(value) {
  return String(value || "")
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function truncateAtWord(text, maxLen) {
  const s = cleanText(text);
  if (s.length <= maxLen) return s;
  const cut = s.slice(0, maxLen);
  const sp = cut.lastIndexOf(" ");
  return (sp > Math.floor(maxLen * 0.55) ? cut.slice(0, sp) : cut) + "...";
}

const BLOCK_TAGS = new Set(["DIV", "P", "LI", "SECTION", "ARTICLE", "HEADER", "FOOTER"]);

function walkNodeText(el) {
  if (!el) return "";
  let out = "";
  for (const node of el.childNodes) {
    if (node.nodeType === Node.TEXT_NODE) {
      out += node.textContent;
    } else if (node.nodeType === Node.ELEMENT_NODE) {
      const tag = node.tagName;
      if (tag === "IMG" && node.alt) {
        out += node.alt;
      } else if (tag === "BR") {
        out += " ";
      } else if (BLOCK_TAGS.has(tag)) {
        out += " " + walkNodeText(node) + " ";
      } else {
        out += walkNodeText(node);
      }
    }
  }
  return out;
}

function extractNodeTextWithEmojis(el) {
  if (!el) return "";
  return cleanText(walkNodeText(el));
}

const REPLYING_TO_RE =
  /^(?:Replying to|Membalas|返信先|回复|回覆|Respondiendo a|En respuesta a|Respondendo a|Em resposta a|En réponse à|Antwort an|In risposta a|В ответ|ردًا على|ردا على|الرد على|กำลังตอบกลับ|ตอบกลับ|Đang trả lời|Trả lời)|님에게 보내는 답글|yanıt olarak/i;

function matchesExclude(el, excludeScope) {
  if (!el || !excludeScope) return false;
  if (typeof excludeScope === "function") return Boolean(excludeScope(el));
  if (typeof excludeScope.contains === "function") return excludeScope.contains(el);
  return false;
}

// A genuine (quoted) post always carries an identity marker; a user's draft upload / GIF never does
const POST_IDENTITY_MARKER_SEL =
  '[data-testid="User-Name"], [data-testid="tweetText"], [data-testid="quoteTweet"], article, time, a[href*="/status/"]';

const COMPOSER_MEDIA_REMOVE_SEL = [
  '[data-testid="removeMediaButton"]',
  '[data-testid*="removeMedia" i]',
  '[data-testid*="editMedia" i]',
  ...["remove", "hapus", "削除", "移除", "제거", "eliminar", "quitar", "supprimer", "retirer", "entfernen", "remover", "rimuovi", "kaldır", "удалить", "إزالة", "ลบ", "xóa", "gỡ"].flatMap(
    (w) => [`button[aria-label*="${w}" i]`, `[role="button"][aria-label*="${w}" i]`]
  ),
].join(", ");

function hasPostIdentityOutsideCard(root) {
  if (!root || typeof root.querySelectorAll !== "function") return false;
  return [...root.querySelectorAll(POST_IDENTITY_MARKER_SEL)].some(
    (node) => !node.closest?.('[data-testid^="card"]') || Boolean(node.closest?.('[data-testid="cardPoll"]'))
  );
}

function isComposerMediaAttachment(el) {
  if (!el || typeof el.closest !== "function") return false;
  const attach = el.closest('[data-testid="attachments"]');
  if (!attach) return false;
  const postHost = attach.closest('article, [data-testid="tweet"]');
  const composerSel =
    '[data-testid^="tweetTextarea"], [contenteditable="true"], [contenteditable="plaintext-only"], textarea';
  // Normal timeline/thread <article> with no inline composer inside it: never misclassify its photos via aria-label substrings
  if (postHost && !postHost.querySelector?.(composerSel)) {
    return false;
  }
  // A quoted post inside a Quote Modal has User-Name / tweetText / quoteTweet; a user's draft upload has a Remove button
  if (attach.querySelector('[data-testid="User-Name"], [data-testid="tweetText"], [data-testid="quoteTweet"]')) {
    return false;
  }
  try {
    if (attach.querySelector(COMPOSER_MEDIA_REMOVE_SEL)) return true;
  } catch (e) {
    if (attach.querySelector('[data-testid="removeMediaButton"], button[aria-label*="Remove"]')) return true;
  }
  if (attach.querySelector('img[src^="blob:"]')) return true;
  // GIF-picker / uploaded media with no post identity outside cards is the user's own draft media ONLY when below the composer
  if (hasPostIdentityOutsideCard(attach)) return false;
  if (postHost) return false;
  let cur = attach.parentElement;
  for (let d = 0; cur && d < 6; d += 1, cur = cur.parentElement) {
    if (cur.tagName === "BODY" || cur.tagName === "MAIN") break;
    const comp = cur.querySelector?.(composerSel);
    if (comp) {
      return isNodeBelowBox(attach, comp);
    }
    if (hasPostIdentityOutsideCard(cur)) return false;
    if (cur.matches?.('[role="dialog"], dialog, [aria-modal="true"], [data-testid="cellInnerDiv"]')) break;
  }
  return false;
}

function isScreenReaderHidden(el) {
  if (!el || typeof el.getBoundingClientRect !== "function") return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.width <= 2 && r.height > 0 && r.height <= 2;
}

function findComposerScope(replyBox, scopeRoot) {
  const innerWrap =
    replyBox?.closest?.(
      '[data-testid="tweetTextarea_0RichTextInputContainer"], [data-testid^="tweetTextarea"], .DraftEditor-root'
    ) || replyBox;
  if (!replyBox) return innerWrap;

  const boxRect = replyBox.getBoundingClientRect?.();
  const hasLiveBoxRect = Boolean(boxRect && boxRect.width > 0 && boxRect.height > 0);

  // Climb within the composer box/toolbar (do NOT stop prematurely on composer's own avatar link `a[href^="/"]`),
  // while stopping before outer post markers, quote attachments, or ancestors extending far above replyBox
  let node = innerWrap?.parentElement || replyBox.parentElement;
  let best = innerWrap;
  for (let depth = 0; node && depth < 6; depth += 1, node = node.parentElement) {
    if (
      node === scopeRoot ||
      node.tagName === "BODY" ||
      node.tagName === "HTML" ||
      node.tagName === "MAIN" ||
      node.tagName === "ARTICLE" ||
      node.getAttribute?.("role") === "dialog" ||
      node.getAttribute?.("data-testid") === "primaryColumn"
    ) {
      break;
    }
    if (
      node.querySelector?.(
        'article, [data-testid="tweetText"], [data-testid="User-Name"], time, a[href*="/status/"], [data-testid="quoteTweet"], [data-testid="attachments"]'
      )
    ) {
      break;
    }
    if (hasLiveBoxRect && typeof node.getBoundingClientRect === "function") {
      const nodeRect = node.getBoundingClientRect();
      if (nodeRect.height > 0 && nodeRect.top < boxRect.top - 56) {
        break;
      }
    }
    // Check sibling/non-innerWrap elements (including <button>/<a> banners, >6-child multi-recipient banners, and direct text+<a> nodes) so a >200-char draft never swallows "Replying to @..."
    const hasReplyingToSibling =
      [...(node.querySelectorAll?.("span, div, p, button, a") || [])].some((ch) => {
        if (ch === innerWrap || innerWrap?.contains?.(ch) || ch.contains?.(innerWrap)) return false;
        if (ch.closest?.('[data-testid^="tweetButton"], [data-testid="toolBar"]')) return false;
        if (ch.children && ch.children.length > 24) return false;
        const t = cleanText(ch.textContent || "");
        return Boolean(t && t.length < 220 && REPLYING_TO_RE.test(t) && /@[A-Za-z0-9_]{1,15}/.test(t));
      }) ||
      (() => {
        const directParts = [];
        for (const cn of node.childNodes || []) {
          if (cn === innerWrap || cn.contains?.(innerWrap) || innerWrap?.contains?.(cn)) continue;
          if (cn.nodeType === Node.ELEMENT_NODE && cn.closest?.('[data-testid^="tweetButton"], [data-testid="toolBar"]')) {
            continue;
          }
          if (cn.nodeType === Node.TEXT_NODE || cn.tagName === "A" || cn.tagName === "SPAN") {
            const part = cleanText(cn.textContent || "");
            if (part) directParts.push(part);
          }
        }
        const directText = cleanText(directParts.join(" "));
        return Boolean(
          directText && directText.length < 220 && REPLYING_TO_RE.test(directText) && /@[A-Za-z0-9_]{1,15}/.test(directText)
        );
      })();
    if (hasReplyingToSibling) {
      break;
    }
    best = node;
    if (node.querySelector?.('[data-testid^="tweetButton"]')) {
      break;
    }
  }
  return best || innerWrap;
}

const MODAL_COMPOSER_CHROME_SEL =
  '[data-testid^="tweetTextarea"], [data-testid*="tweetTextarea"], .DraftEditor-root, [data-testid="toolBar"], [data-testid="unsentButton"], [data-testid="addButton"], [data-testid="scheduleOption"], [data-testid="scheduledTweetBadge"]';

function buildModalComposerExcluder(replyBox, composerWrap, mode = "reply") {
  const boxRect = replyBox?.getBoundingClientRect?.();
  const hasLiveRect = Boolean(boxRect && boxRect.width > 0 && boxRect.height > 0);

  return (el) => {
    if (!el) return true;
    if (el === replyBox || replyBox?.contains?.(el)) return true;
    if (matchesExclude(el, composerWrap)) return true;
    if (el.closest?.(MODAL_COMPOSER_CHROME_SEL)) return true;
    if (isComposerMediaAttachment(el)) return true;
    if (hasLiveRect && isScreenReaderHidden(el)) return true;
    // In Reply Mode, the target post is always ABOVE replyBox; anything strictly at/below replyBox is composer UI
    if (mode !== "quote" && hasLiveRect && !el.contains?.(replyBox) && typeof el.getBoundingClientRect === "function") {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && r.top >= boxRect.top - 4) {
        return true;
      }
    }
    return false;
  };
}

function parseUserBlock(root, excludeScope) {
  if (!root) return { name: "", handle: "" };
  const userNodes = [...root.querySelectorAll('[data-testid="User-Name"]')];
  const userEl = userNodes.find((el) => !matchesExclude(el, excludeScope));
  if (userEl) {
    const raw = cleanText(userEl.innerText || userEl.textContent || "");
    const beforeDot = raw.split(/[·•]/)[0] || raw;
    // Prefer a standalone "@handle" leaf link/span (avoids picking an affiliation handle inside display name like "Alice @AcmeLabs @alice_real")
    let handle = "";
    const handleEls = userEl.querySelectorAll("a, span");
    for (const hEl of handleEls) {
      if (hEl.children && hEl.children.length > 0) continue;
      const ht = cleanText(hEl.textContent || "");
      if (/^@[A-Za-z0-9_]{1,15}$/.test(ht)) {
        handle = ht;
      }
    }
    if (!handle) {
      const allMatches = beforeDot.match(/@[A-Za-z0-9_]{1,15}/g);
      handle = allMatches && allMatches.length > 0 ? allMatches[allMatches.length - 1] : "";
    }
    let name = beforeDot;
    if (handle) {
      const lastIdx = name.lastIndexOf(handle);
      if (lastIdx >= 0) {
        name = name.slice(0, lastIdx);
      }
    }
    name = name.replace(/[·•].*$/, "").trim();
    if (name || handle) return { name, handle };
  }

  // Fallback for redesigned X DOM where data-testid="User-Name" may be absent
  const links = root.querySelectorAll('a[href^="/"]');
  for (const a of links) {
    if (matchesExclude(a, excludeScope)) continue;
    if (a.closest?.('[data-testid^="card"], [role="group"], nav, [data-testid="tweetText"]')) continue;
    if (typeof isInsideReplyingToBanner === "function" && isInsideReplyingToBanner(a)) continue;
    const t = cleanText(a.textContent || "");
    if (/^@[A-Za-z0-9_]{1,15}$/.test(t)) {
      const parentText = cleanText(a.parentElement?.parentElement?.textContent || "");
      const namePart = parentText
        .replace(t, "")
        .replace(/[·•].*$/, "")
        .trim()
        .slice(0, 50);
      return { name: namePart, handle: t };
    }
  }
  return { name: "", handle: "" };
}

const FALLBACK_BODY_EXCLUDE_SELECTOR = [
  '[data-testid="User-Name"]',
  '[data-testid^="Tweet-User-Avatar"]',
  '[data-testid^="UserAvatar-Container"]',
  '[data-testid^="card"]',
  '[data-testid="cardPoll"]',
  '[data-testid="birdwatch-pivot"]',
  '[data-testid="birdwatch-note"]',
  '[data-testid="sidebarColumn"]',
  '[data-testid="toolBar"]',
  '[data-testid="app-bar-close"]',
  '[data-testid="unsentButton"]',
  '[data-testid="modal-header"]',
  "#modal-header",
  '[role="heading"]',
  '[aria-hidden="true"]',
  "h1",
  "h2",
  "h3",
  '[role="group"]',
  "nav",
  "header",
  "footer",
  "aside",
  "button",
  '[role="button"]',
  "time",
  "svg",
  "script",
  "style",
  ".x-ai-reply-group",
  ".x-ai-toast-host",
].join(", ");

function isNonBodyUiLine(text, authorName = "", authorHandle = "", allowShort = false) {
  const v = cleanText(text);
  if (!v) return true;
  if (!allowShort) {
    const minLen = NON_LATIN_SCRIPT_RE.test(v) ? 2 : 4;
    if (v.length < minLen) return true;
  }

  const low = v.toLowerCase();
  const cleanAuthorName = cleanText(authorName).toLowerCase();
  const cleanAuthorHandle = cleanText(authorHandle).toLowerCase();
  if (cleanAuthorName && low === cleanAuthorName) return true;
  if (cleanAuthorHandle && low === cleanAuthorHandle) return true;
  if (cleanAuthorName && cleanAuthorHandle && low === `${cleanAuthorName} ${cleanAuthorHandle}`) {
    return true;
  }

  if (
    /^(replying to|membalas|post your reply|what.?s happening|create post|buat postingan|compose post|new post|add another post|add a comment|tambahkan komentar|reply|post|quote|drafts|relevant|most relevant|most recent|most liked|everyone can reply|who can reply\??|promoted|ad|balas|posting|kutip|返信|ポスト|ポストを作成|回复|回覆|发帖|답글|게시|게시물 작성|responder|répondre|antworten)$/i.test(
      v
    )
  ) {
    return true;
  }
  if (REPLYING_TO_RE.test(v) && v.length < 160) return true;
  if (
    /^(show more|show less|show this thread|translate post|show original|translated from\b.*|translated by\b.*|auto-translated\b.*|view|views|reposts|quotes|likes|bookmarks|follow|following|subscribe|tampilkan lebih banyak|terjemahkan postingan|tampilkan yang asli|さらに表示|ポストを翻訳|原文を表示|显示更多|翻译帖子|더 보기|게시물 번역하기)$/i.test(
      v
    )
  ) {
    return true;
  }
  // Pure counts / engagement metrics (e.g. "21", "106", "2,789 Views", "1.2K")
  if (/^[\d.,]+[KMBkmb]?(\s+(views?|reposts?|quotes?|likes?|bookmarks?))?$/i.test(v)) return true;
  // Standalone timestamp lines (e.g. "5:43 PM · Nov 21, 2026 · 2,789 Views", "Nov 21", "2h")
  if (
    /^\d{1,2}:\d{2}\s*(?:AM|PM)\s*[·•]/i.test(v) ||
    /^[·•]?\s*\d+\s*[smhd]$/i.test(v) ||
    /^(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}(?:,\s*\d{4})?$/i.test(v)
  ) {
    return true;
  }
  // Bare @handle alone (not a sentence)
  if (/^@[A-Za-z0-9_]{1,15}$/.test(v)) return true;
  return false;
}

function isExcludedSubtree(el, excludeScope) {
  if (!el || el.nodeType !== Node.ELEMENT_NODE) return true;
  if (matchesExclude(el, excludeScope)) return true;
  return Boolean(el.closest?.(FALLBACK_BODY_EXCLUDE_SELECTOR));
}

function dedupeParagraphLines(lines) {
  const out = [];
  for (const raw of lines) {
    const line = cleanText(raw);
    if (!line) continue;
    if (out.some((existing) => existing === line || existing.includes(line))) continue;
    // If the new line supersedes a shorter fragment already collected, replace it
    const filtered = out.filter((existing) => !line.includes(existing));
    filtered.push(line);
    out.length = 0;
    out.push(...filtered);
  }
  return out;
}

// Resilient post body extractor that works even if X removes/renames data-testid="tweetText"
function extractFallbackBodyText(root, excludeScope, authorInfo = {}) {
  if (!root || typeof root.querySelectorAll !== "function") return { text: "", lang: "" };
  const authorName = authorInfo.name || "";
  const authorHandle = authorInfo.handle || "";

  const isInsideComposer = (el) =>
    Boolean(
      el.closest?.(
        '[contenteditable="true"], [contenteditable="plaintext-only"], [data-testid^="tweetTextarea"], .DraftEditor-root'
      )
    );

  // Strategy A: semantic text blocks (div[dir="auto"], p[dir="auto"], div[lang], p)
  const blockCandidates = [
    ...root.querySelectorAll('div[dir="auto"], p[dir="auto"], div[lang], p'),
  ].filter((el) => {
    if (isExcludedSubtree(el, excludeScope) || isInsideComposer(el) || isScreenReaderHidden(el)) return false;
    if (el.tagName === "HTML" || el.tagName === "BODY") return false;
    return true;
  });

  // Keep leaf blocks so parent wrappers don't duplicate child paragraphs
  const leafBlocks = blockCandidates.filter(
    (el) => !blockCandidates.some((other) => other !== el && el.contains(other))
  );

  let detectedLang = "";
  const paragraphs = [];
  for (const el of leafBlocks) {
    const t = extractNodeTextWithEmojis(el);
    if (isNonBodyUiLine(t, authorName, authorHandle)) continue;
    paragraphs.push(t);
    if (!detectedLang) {
      // Bounded lang lookup: never climb past root/article, and never read dialog/main (UI-locale) wrappers
      let langHost = null;
      for (let cur = el; cur && cur.tagName !== "HTML" && cur.tagName !== "BODY"; cur = cur.parentElement) {
        if (cur !== el && (cur.tagName === "DIALOG" || cur.tagName === "MAIN" || cur.getAttribute?.("role") === "dialog")) {
          break;
        }
        if (cur.hasAttribute?.("lang")) {
          langHost = cur;
          break;
        }
        if (cur === root || cur.tagName === "ARTICLE") break;
      }
      if (langHost) {
        const l = String(langHost.getAttribute("lang") || "").trim().toLowerCase();
        if (l && !/^(und|zxx|qme|qht|qct|qam|art)$/.test(l)) {
          detectedLang = l;
        }
      }
    }
  }

  const dedupedA = dedupeParagraphLines(paragraphs);
  if (dedupedA.length > 0) {
    return { text: dedupedA.join("\n"), lang: detectedLang };
  }

  // Strategy B: structural DOM walk skipping UI chrome (handles X layouts without dir="auto" or lang)
  const walkPieces = [];
  const walkClean = (node) => {
    if (!node) return;
    if (node.nodeType === Node.TEXT_NODE) {
      const val = cleanText(node.textContent || "");
      if (val) walkPieces.push(val);
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    if (isExcludedSubtree(node, excludeScope) || isInsideComposer(node) || isScreenReaderHidden(node)) return;
    if (node.tagName === "IMG" && node.alt) {
      walkPieces.push(node.alt);
      return;
    }
    if (node.tagName === "BR") {
      walkPieces.push("\n");
      return;
    }
    const isBlock = BLOCK_TAGS.has(node.tagName);
    if (isBlock) walkPieces.push("\n");
    for (const child of node.childNodes) {
      walkClean(child);
    }
    if (isBlock) walkPieces.push("\n");
  };
  walkClean(root);

  const rawLines = walkPieces
    .join(" ")
    .split(/\n+/)
    .map((s) => cleanText(s))
    .filter((s) => !isNonBodyUiLine(s, authorName, authorHandle));

  const dedupedB = dedupeParagraphLines(rawLines);
  return { text: dedupedB.join("\n"), lang: detectedLang };
}

function findQuoteContainer(article, excludeScope = null) {
  if (!article) return null;
  const explicits = article.querySelectorAll('[data-testid="quoteTweet"]');
  for (const explicit of explicits) {
    if (!matchesExclude(explicit, excludeScope)) return explicit;
  }

  const roleLinks = article.querySelectorAll('div[role="link"]');
  for (const link of roleLinks) {
    if (link === article) continue;
    if (matchesExclude(link, excludeScope)) continue;
    if (link.closest('[data-testid^="card"]')) continue;
    const hasUser = Boolean(link.querySelector('[data-testid="User-Name"]'));
    const hasBody = Boolean(
      link.querySelector(
        '[data-testid="tweetText"], [data-testid="tweetPhoto"], [data-testid="videoPlayer"], [data-testid="cardPoll"], [data-testid^="card"], time, video, img[src*="pbs.twimg.com/"]'
      )
    );
    if (hasUser && hasBody) return link;
  }
  return null;
}

function extractPollOptions(root, excludeScope) {
  const polls = root.querySelectorAll('[data-testid="cardPoll"]');
  let poll = null;
  for (const p of polls) {
    if (!matchesExclude(p, excludeScope)) {
      poll = p;
      break;
    }
  }
  if (!poll) return "";

  const optionEls = poll.querySelectorAll('[role="radio"], [data-testid^="choice"], li');
  const opts = [];
  for (const el of optionEls) {
    const t = cleanText(extractNodeTextWithEmojis(el));
    if (t && !opts.includes(t)) opts.push(t);
  }
  if (opts.length > 0) return opts.slice(0, 5).join(" | ");
  return truncateAtWord(extractNodeTextWithEmojis(poll), 200);
}

function extractArticleLongform(root, excludeScope) {
  const titleEl = [...root.querySelectorAll('[data-testid="twitter-article-title"]')].find(
    (el) => !matchesExclude(el, excludeScope)
  );
  const bodyEl = [
    ...root.querySelectorAll(
      '[data-testid="twitterArticleRichTextView"], [data-testid="twitterArticleReadView"], [data-testid="longformRichTextComponent"]'
    ),
  ].find((el) => !matchesExclude(el, excludeScope));
  const title = titleEl ? truncateAtWord(extractNodeTextWithEmojis(titleEl), 160) : "";
  const body = bodyEl ? truncateAtWord(extractNodeTextWithEmojis(bodyEl), 900) : "";
  return { title, body };
}

function extractCardDomain(card) {
  if (!card || typeof card.querySelectorAll !== "function") return "";
  const links = card.querySelectorAll('a[href^="http"]');
  for (const a of links) {
    try {
      const u = new URL(a.getAttribute("href") || "");
      const host = u.hostname.replace(/^www\./i, "").toLowerCase();
      if (host && !/^(x\.com|twitter\.com|t\.co|mobile\.twitter\.com)$/.test(host)) {
        return host;
      }
    } catch (e) {}
  }
  return "";
}

function extractCardSummary(root, excludeScope) {
  const cards = root.querySelectorAll(
    '[data-testid="card.layoutLarge.detail"], [data-testid="card.layoutSmall.detail"], [data-testid="card.wrapper"], [data-testid^="card"]'
  );
  for (const card of cards) {
    if (
      card.getAttribute("data-testid") === "cardPoll" ||
      card.closest?.('[data-testid="cardPoll"]') ||
      card.querySelector?.('[data-testid="cardPoll"]')
    ) {
      continue;
    }
    if (matchesExclude(card, excludeScope)) continue;
    const cardText = extractNodeTextWithEmojis(card);
    if (cardText && cardText.length > 8) {
      const domain = extractCardDomain(card);
      const prefixed =
        domain && !cardText.toLowerCase().includes(domain)
          ? `[${domain}] ${cardText}`
          : cardText;
      return truncateAtWord(prefixed, 360);
    }
  }
  return "";
}

function extractCommunityNote(root, excludeScope) {
  if (!root || typeof root.querySelectorAll !== "function") return "";
  const notes = root.querySelectorAll('[data-testid="birdwatch-pivot"], [data-testid="birdwatch-note"]');
  for (const note of notes) {
    if (matchesExclude(note, excludeScope)) continue;
    const text = extractNodeTextWithEmojis(note)
      .replace(
        /^(?:Readers added context(?: they thought people might want to know)?|Pembaca menambahkan konteks(?: yang mungkin ingin diketahui orang lain)?|読者が背景情報を追加しました|读者添加了背景信息)\s*/i,
        ""
      )
      .replace(/\s*(?:Rate it|Is this helpful\??|Context is written by people who use X).*$/i, "")
      .trim();
    if (text && text.length > 12) {
      return truncateAtWord(text, 360);
    }
  }
  return "";
}

function extractImageAlt(root, excludeScope) {
  const imgs = root.querySelectorAll('img[alt]:not([alt=""])');
  const alts = [];
  for (const img of imgs) {
    if (matchesExclude(img, excludeScope) || isComposerMediaAttachment(img)) continue;
    if (img.closest('[data-testid^="Tweet-User-Avatar"], [data-testid^="UserAvatar-Container"]')) {
      continue;
    }
    const src = String(img.getAttribute("src") || "").toLowerCase();
    if (src.includes("profile_images") || src.includes("twemoji") || src.includes("/emoji/")) {
      continue;
    }

    const alt = cleanText(img.getAttribute("alt"));
    const low = alt.toLowerCase();
    if (
      alt &&
      !low.includes("avatar") &&
      !low.includes("profile picture") &&
      low !== "image" &&
      low !== "gambar" &&
      low !== "embedded video" &&
      alt.length > 5 &&
      !alts.includes(alt)
    ) {
      alts.push(truncateAtWord(alt, 220));
    }
  }
  return alts.slice(0, 2).join(" | ");
}

function normalizeXMediaUrl(rawSrc) {
  const src = String(rawSrc || "").trim();
  if (!/^https?:\/\//i.test(src)) return "";
  try {
    const u = new URL(src);
    if (u.hostname.includes("twimg.com")) {
      // Request sharp resolution ("large") so small chart numbers and screenshot text stay legible for Vision
      const currentName = (u.searchParams.get("name") || "").toLowerCase();
      if (u.searchParams.has("name") && currentName !== "orig" && currentName !== "4096x4096") {
        u.searchParams.set("name", "large");
      }
      // Convert webp to jpg on X media CDN for universal Vision API compatibility
      if ((u.searchParams.get("format") || "").toLowerCase() === "webp") {
        u.searchParams.set("format", "jpg");
      }
    }
    return u.toString();
  } catch (e) {
    return src;
  }
}

function isMediaUrlAllowed(rawSrc) {
  const low = String(rawSrc || "").toLowerCase();
  if (!low || !/^https?:\/\//.test(low)) return false;
  if (
    low.includes("profile_images") ||
    low.includes("profile_banners") ||
    low.includes("twemoji") ||
    low.includes("/emoji/") ||
    low.includes("hashflags")
  ) {
    return false;
  }
  return true;
}

// Extract attached media URLs (up to 4 images: charts, screenshots, cards, CSS background-image, video poster)
function extractImageUrls(root, excludeScope, maxCount = 4) {
  if (!root || typeof root.querySelectorAll !== "function") return [];
  const urls = [];
  const isExcluded = (el) => {
    if (!el) return true;
    if (matchesExclude(el, excludeScope)) return true;
    if (isComposerMediaAttachment(el)) return true;
    if (el.closest?.('[data-testid^="Tweet-User-Avatar"], [data-testid^="UserAvatar-Container"]')) {
      return true;
    }
    return false;
  };
  const pushUrl = (raw) => {
    if (urls.length >= maxCount) return;
    if (!isMediaUrlAllowed(raw)) return;
    const normalized = normalizeXMediaUrl(raw);
    if (normalized && !urls.includes(normalized)) {
      urls.push(normalized);
    }
  };

  // 1. Standard <img> tags inside tweet photos, cards, video players, or any twimg media URL
  const imgs = root.querySelectorAll(
    '[data-testid="tweetPhoto"] img, [data-testid^="card"] img, [data-testid="videoPlayer"] img, img[src*="pbs.twimg.com/media/"], img[src*="pbs.twimg.com/card_img/"], img[src*="pbs.twimg.com/ext_tw_video_thumb/"], img[src*="pbs.twimg.com/amplify_video_thumb/"]'
  );
  for (const img of imgs) {
    if (urls.length >= maxCount) break;
    if (isExcluded(img)) continue;
    pushUrl(img.currentSrc || img.getAttribute("src") || "");
  }

  // 2. CSS background-image elements (X often renders photo grids & cards via inline background-image)
  if (urls.length < maxCount) {
    const bgNodes = root.querySelectorAll(
      '[data-testid="tweetPhoto"] [style*="background-image"], [data-testid^="card"] [style*="background-image"], [style*="pbs.twimg.com/media/"]'
    );
    for (const el of bgNodes) {
      if (urls.length >= maxCount) break;
      if (isExcluded(el)) continue;
      const styleVal = el.getAttribute("style") || "";
      const m = styleVal.match(/url\(["']?(https?:\/\/[^"')]+)["']?\)/i);
      if (m && m[1]) pushUrl(m[1]);
    }
  }

  // 3. Video poster frame fallback
  if (urls.length === 0) {
    const videos = root.querySelectorAll("video[poster]");
    for (const vid of videos) {
      if (isExcluded(vid)) continue;
      pushUrl(vid.getAttribute("poster") || "");
      if (urls.length >= 1) break;
    }
  }

  return urls;
}

function detectMediaType(root, excludeScope, pollOptions, articleTitle) {
  if (pollOptions) return "Poll";
  if (articleTitle) return "X Longform Article";
  const videos = root.querySelectorAll('[data-testid="videoPlayer"], video');
  for (const video of videos) {
    if (!matchesExclude(video, excludeScope) && !isComposerMediaAttachment(video)) {
      return "Video Post";
    }
  }
  const photos = root.querySelectorAll('[data-testid="tweetPhoto"]');
  for (const photo of photos) {
    if (!matchesExclude(photo, excludeScope) && !isComposerMediaAttachment(photo)) {
      return "Image/Chart Post";
    }
  }
  return "";
}

const REPLY_TO_EXCLUDED_SEL =
  '[data-testid="tweetText"], [contenteditable="true"], [contenteditable="plaintext-only"], [data-testid^="tweetTextarea"], [data-testid*="tweetTextarea"], .DraftEditor-root, textarea';

function extractReplyTo(root, excludeScope = null) {
  if (!root || typeof root.querySelectorAll !== "function") return "";
  const walker = root.querySelectorAll("span, div");
  for (const el of walker) {
    if (matchesExclude(el, excludeScope)) continue;
    if (el.closest?.(REPLY_TO_EXCLUDED_SEL) || el.querySelector?.(REPLY_TO_EXCLUDED_SEL)) {
      continue;
    }
    if (el.children.length > 6) continue;
    const t = cleanText(el.innerText || el.textContent || "");
    if (REPLYING_TO_RE.test(t) && t.length < 160 && /@[A-Za-z0-9_]{1,15}/.test(t)) {
      return t;
    }
  }
  return "";
}

// Links inside these hosts point at OTHER posts (embedded URLs, quoted tweets, link cards, Community Notes, X Article bodies)
const EMBEDDED_STATUS_LINK_HOST_SEL =
  '[data-testid="tweetText"], [data-testid="quoteTweet"], [data-testid^="card"], [data-testid="birdwatch-pivot"], [data-testid="birdwatch-note"], [data-testid="twitterArticleRichTextView"], [data-testid="longformRichTextComponent"]';

function extractPostStatusId(root, excludeScope = null) {
  if (!root || typeof root.querySelectorAll !== "function") return "";
  const links = root.querySelectorAll('a[href*="/status/"]');
  let fallbackId = "";
  for (const a of links) {
    if (matchesExclude(a, excludeScope)) continue;
    const embeddedHost = a.closest?.(EMBEDDED_STATUS_LINK_HOST_SEL);
    if (embeddedHost && embeddedHost !== root && (typeof root.contains !== "function" || root.contains(embeddedHost))) {
      continue;
    }
    // Skip nested quote-card div[role="link"] blocks inside an outer post
    const quoteLinkHost = a.closest?.('div[role="link"]');
    if (
      quoteLinkHost &&
      quoteLinkHost !== root &&
      (typeof root.contains !== "function" || root.contains(quoteLinkHost)) &&
      quoteLinkHost.querySelector?.('[data-testid="User-Name"]')
    ) {
      continue;
    }
    const href = String(a.getAttribute("href") || "");
    const m = href.match(/\/status\/(\d+)/);
    if (!m || !m[1]) continue;
    if (a.querySelector?.("time")) return m[1];
    // Fallback from canonical relative or absolute X permalinks ("/alice/status/123", "/i/web/status/123", "https://x.com/alice/status/123/photo/1")
    if (
      !fallbackId &&
      /^(?:https?:\/\/(?:(?:www|mobile)\.)?(?:x|twitter)\.com)?\/(?:i\/web|[A-Za-z0-9_]{1,15})\/status\/\d+(?:[/?#]|$)/i.test(
        href
      )
    ) {
      fallbackId = m[1];
    }
  }
  return fallbackId;
}

function extractDomLang(primaryNode, root, excludeScope) {
  const pickValid = (val) => {
    const code = String(val || "").trim().toLowerCase();
    if (!code || /^(und|zxx|qme|qht|qct|qam|art)$/.test(code)) return "";
    return code;
  };

  const readNodeLang = (node) => {
    if (!node || typeof node.getAttribute !== "function") return "";
    if (node.tagName === "HTML" || node.tagName === "BODY") return "";
    const direct = pickValid(node.getAttribute("lang"));
    if (direct) return direct;

    // Inspect node's own descendants BEFORE walking ancestors (so a quoted tweet or lang="und" node with inner <span lang="ja"> doesn't inherit outer tweet's lang)
    if (typeof node.querySelectorAll === "function") {
      const descendants = node.querySelectorAll("[lang]");
      for (const child of descendants) {
        if (!child || child.tagName === "HTML" || child.tagName === "BODY") continue;
        if (matchesExclude(child, excludeScope) || isScreenReaderHidden(child)) continue;
        const found = pickValid(child.getAttribute("lang"));
        if (found) return found;
      }
    }

    // Walk strictly up parentElement chain BOUNDED by root / ARTICLE / DIALOG / MAIN
    // An explicit lang attribute on the node itself (even "und"/"qme") is authoritative — never inherit a wrapper's lang
    if (typeof node.hasAttribute === "function" && node.hasAttribute("lang")) return "";
    let anc = node.parentElement;
    while (anc && anc.tagName !== "HTML" && anc.tagName !== "BODY") {
      if (matchesExclude(anc, excludeScope)) break;
      // Dialog / main wrappers are page chrome (their lang is the UI locale) — stop BEFORE reading their lang
      if (anc.tagName === "DIALOG" || anc.tagName === "MAIN" || anc.getAttribute?.("role") === "dialog") break;
      const fromAnc = pickValid(anc.getAttribute?.("lang"));
      if (fromAnc) return fromAnc;
      if (anc === root || anc.tagName === "ARTICLE") break;
      anc = anc.parentElement;
    }
    return "";
  };

  if (primaryNode) {
    return readNodeLang(primaryNode);
  }

  if (root && typeof root.querySelectorAll === "function") {
    if (
      root.tagName !== "HTML" &&
      root.tagName !== "BODY" &&
      root.tagName !== "DIALOG" &&
      root.tagName !== "MAIN" &&
      root.getAttribute?.("role") !== "dialog"
    ) {
      const rootDirect = pickValid(root.getAttribute?.("lang"));
      if (rootDirect) return rootDirect;
    }
    const nonBodyHostSel =
      '#modal-header, [role="heading"], [role="group"], h1, h2, h3, header, footer, nav, time, button, [role="button"], [data-testid="User-Name"], [data-testid^="card"], [data-testid="birdwatch-pivot"], [data-testid="birdwatch-note"], [contenteditable="true"], [contenteditable="plaintext-only"], [data-testid^="tweetTextarea"], .DraftEditor-root, textarea';
    const passes = [
      '[data-testid="tweetText"][lang], [data-testid="tweetText"] [lang]',
      '[data-testid="twitterArticleRichTextView"][lang], [data-testid="longformRichTextComponent"][lang]',
      'div[dir="auto"][lang], p[dir="auto"][lang]',
      "div[lang], p[lang], span[lang]",
    ];
    for (const sel of passes) {
      const candidates = root.querySelectorAll(sel);
      for (const el of candidates) {
        if (matchesExclude(el, excludeScope) || isScreenReaderHidden(el)) continue;
        if (el.tagName === "HTML" || el.tagName === "BODY") continue;
        if (el.closest?.(nonBodyHostSel)) continue;
        if (typeof isInsideReplyingToBanner === "function" && isInsideReplyingToBanner(el)) continue;
        const txt = extractNodeTextWithEmojis(el);
        if (isNonBodyUiLine(txt, "", "")) continue;
        const rawAttr = String(el.getAttribute("lang") || "").trim().toLowerCase();
        if (/^(und|zxx|qme|qht|qct|qam|art)$/.test(rawAttr)) return "";
        const found = pickValid(rawAttr);
        if (found) return found;
      }
    }
  }
  return "";
}

const TRANSLATED_LANG_NAME_MAP = {
  japanese: "ja",
  jepang: "ja",
  "日本語": "ja",
  "일본어": "ja",
  "日语": "ja",
  "日語": "ja",
  "日文": "ja",
  chinese: "zh-cn",
  "simplified chinese": "zh-cn",
  "chinese simplified": "zh-cn",
  "cina sederhana": "zh-cn",
  "tionghoa sederhana": "zh-cn",
  "traditional chinese": "zh-tw",
  "chinese traditional": "zh-tw",
  "chinese traditional taiwan": "zh-tw",
  "chinese taiwan": "zh-tw",
  "chinese hong kong": "zh-tw",
  "cina tradisional": "zh-tw",
  "tionghoa tradisional": "zh-tw",
  mandarin: "zh-cn",
  tionghoa: "zh-cn",
  cina: "zh-cn",
  "中国語": "zh-cn",
  "中国語簡体": "zh-cn",
  "中国語簡体字": "zh-cn",
  "簡体字中国語": "zh-cn",
  "中国語繁体": "zh-tw",
  "中国語繁体字": "zh-tw",
  "中国語台湾": "zh-tw",
  "中国語香港": "zh-tw",
  "繁体字中国語": "zh-tw",
  "중국어": "zh-cn",
  "중국어간체": "zh-cn",
  "중국어번체": "zh-tw",
  "中文": "zh-cn",
  "简体中文": "zh-cn",
  "簡體中文": "zh-cn",
  "繁体中文": "zh-tw",
  "繁體中文": "zh-tw",
  korean: "ko",
  korea: "ko",
  "韓国語": "ko",
  "한국어": "ko",
  "韩语": "ko",
  "韓語": "ko",
  "韩文": "ko",
  "韓文": "ko",
  indonesian: "id",
  indonesia: "id",
  "インドネシア語": "id",
  "인도네시아어": "id",
  "印尼语": "id",
  "印尼語": "id",
  "印尼文": "id",
  english: "en",
  inggris: "en",
  "英語": "en",
  "영어": "en",
  "英语": "en",
  "英文": "en",
  arabic: "ar",
  arab: "ar",
  "アラビア語": "ar",
  "아랍어": "ar",
  "阿拉伯语": "ar",
  "阿拉伯語": "ar",
  "阿拉伯文": "ar",
  russian: "ru",
  rusia: "ru",
  "ロシア語": "ru",
  "러시아어": "ru",
  "俄语": "ru",
  "俄語": "ru",
  "俄文": "ru",
  ukrainian: "uk",
  ukraina: "uk",
  "ウクライナ語": "uk",
  "우크라이나어": "uk",
  "乌克兰语": "uk",
  "烏克蘭語": "uk",
  thai: "th",
  thailand: "th",
  "タイ語": "th",
  "태국어": "th",
  "泰语": "th",
  "泰語": "th",
  "泰文": "th",
  hindi: "hi",
  "ヒンディー語": "hi",
  "힌디어": "hi",
  "印地语": "hi",
  "印地語": "hi",
  vietnamese: "vi",
  vietnam: "vi",
  "ベトナム語": "vi",
  "베트남어": "vi",
  "越南语": "vi",
  "越南語": "vi",
  "越南文": "vi",
  spanish: "es",
  spanyol: "es",
  "スペイン語": "es",
  "스페인어": "es",
  "西班牙语": "es",
  "西班牙語": "es",
  "西班牙文": "es",
  portuguese: "pt",
  portugis: "pt",
  "ポルトガル語": "pt",
  "포르투갈어": "pt",
  "葡萄牙语": "pt",
  "葡萄牙語": "pt",
  "葡萄牙文": "pt",
  french: "fr",
  prancis: "fr",
  "フランス語": "fr",
  "프랑스어": "fr",
  "法语": "fr",
  "法語": "fr",
  "法文": "fr",
  german: "de",
  jerman: "de",
  "ドイツ語": "de",
  "독일어": "de",
  "德语": "de",
  "德語": "de",
  "德文": "de",
  turkish: "tr",
  turki: "tr",
  "トルコ語": "tr",
  "터키어": "tr",
  "土耳其语": "tr",
  "土耳其語": "tr",
  italian: "it",
  italia: "it",
  "イタリア語": "it",
  "이탈리아어": "it",
  "意大利语": "it",
  "意大利語": "it",
  "義大利語": "it",
  dutch: "nl",
  belanda: "nl",
  "オランダ語": "nl",
  "네덜란드어": "nl",
  "荷兰语": "nl",
  "荷蘭語": "nl",
  polish: "pl",
  polandia: "pl",
  "ポーランド語": "pl",
  "폴란드어": "pl",
  "波兰语": "pl",
  "波蘭語": "pl",
  tagalog: "tl",
  filipino: "tl",
  malay: "ms",
  melayu: "ms",
  "マレー語": "ms",
  "말레이어": "ms",
  "马来语": "ms",
  "馬來語": "ms",
};

// Pre-sorted longest-first so "繁体字中国語" always matches before shorter suffix "中国語"
const SORTED_NON_ASCII_TRANSLATED_LANG_ENTRIES = Object.entries(TRANSLATED_LANG_NAME_MAP)
  .filter(([k]) => /[^\x00-\x7f]/.test(k))
  .sort((a, b) => b[0].length - a[0].length);

function extractTranslationInfo(root, excludeScope) {
  const result = { translatedFromLang: "", isAutoTranslated: false };
  if (!root || typeof root.querySelectorAll !== "function") return result;
  const nodes = root.querySelectorAll("span, div, button");
  for (const el of nodes) {
    if (matchesExclude(el, excludeScope)) continue;
    // Never mistake phrases inside the post body itself ("Show original", "Translated from Japanese") for X's UI banner
    if (
      el.closest?.(
        '[data-testid="tweetText"], [data-testid="User-Name"], [data-testid="twitterArticleRichTextView"], [data-testid="longformRichTextComponent"]'
      )
    ) {
      continue;
    }
    if (el.children && el.children.length > 4) continue;
    const t = cleanText(el.textContent || "");
    if (!t || t.length > 100) continue;

    if (
      /\b(?:Show original|Translated by|Auto-translated|Tampilkan yang asli|Diterjemahkan oleh)\b|原文を表示|に(?:より|よる)翻訳|からの?翻訳|显示原文|顯示原文|由\s*[^\s，。]{1,24}\s*(?:翻译|翻譯)|(?:翻译自|翻譯自)|원문 보기|에서\s*번역함|번역됨/i.test(
        t
      )
    ) {
      result.isAutoTranslated = true;
    }

    const m =
      t.match(/\bTranslated from\s+([\p{L}\s(),.-]+?)(?:\s+by\b|\s*[·•]|$)/iu) ||
      t.match(/\bDiterjemahkan dari(?:\s+bahasa)?\s+([\p{L}\s(),.-]+?)(?:\s+oleh\b|\s*[·•]|$)/iu) ||
      t.match(/(?:に(?:よる|より)\s*)?([\u4e00-\u9fa5\u3041-\u3093\u30a1-\u30f6\u30fc]+(?:\s*[（(][^）)]+[）)])?)\s*からの?翻訳/) ||
      t.match(/([\uac00-\ud7af]+(?:\s*[（(][^）)]+[）)])?)\s*에서\s*(?:[^\s]{1,24}(?:\s+[^\s]{1,12}){0,2}\s*)?번역/) ||
      t.match(/(?:翻译自|翻譯自)\s*([\u4e00-\u9fff]+(?:\s*[（(][^）)]+[）)])?)/);
    if (m && m[1]) {
      result.isAutoTranslated = true;
      const strippedPrefix = m[1].replace(/^.*に(?:よる|より)\s*/, "");
      const key = strippedPrefix.replace(/[()（），,、]/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
      const compactKey = key.replace(/\s+/g, "");
      // Check Traditional Chinese qualifiers (Tradisional / Traditional / 繁体 / 繁體 / 台湾 / 台灣 / 香港) BEFORE generic Chinese fallback
      if (
        /(?:chinese|cina|tionghoa|mandarin|中国語|중국어|中文)/.test(compactKey) &&
        /(?:tradisional|traditional|hant|繁体|繁體|台湾|台灣|taiwan|香港|hongkong|번체)/.test(compactKey)
      ) {
        result.translatedFromLang = "zh-tw";
        return result;
      }
      if (TRANSLATED_LANG_NAME_MAP[key]) {
        result.translatedFromLang = TRANSLATED_LANG_NAME_MAP[key];
        return result;
      }
      if (compactKey !== key && TRANSLATED_LANG_NAME_MAP[compactKey]) {
        result.translatedFromLang = TRANSLATED_LANG_NAME_MAP[compactKey];
        return result;
      }
      // Strip parenthetical region/dialect qualifiers ("日本語（日本）", "英語（アメリカ）") when full key had no direct entry
      const baseNoParen = strippedPrefix.replace(/\s*[（(][^）)]+[）)]\s*$/, "").replace(/\s+/g, " ").trim().toLowerCase();
      const compactNoParen = baseNoParen.replace(/\s+/g, "");
      if (baseNoParen && TRANSLATED_LANG_NAME_MAP[baseNoParen]) {
        result.translatedFromLang = TRANSLATED_LANG_NAME_MAP[baseNoParen];
        return result;
      }
      if (compactNoParen && compactNoParen !== baseNoParen && TRANSLATED_LANG_NAME_MAP[compactNoParen]) {
        result.translatedFromLang = TRANSLATED_LANG_NAME_MAP[compactNoParen];
        return result;
      }
      // Handle Japanese/Korean/Chinese prefix strings without spaces using longest-first suffix match
      for (const [langKey, langCode] of SORTED_NON_ASCII_TRANSLATED_LANG_ENTRIES) {
        if (compactKey.endsWith(langKey) || (compactNoParen && compactNoParen.endsWith(langKey))) {
          result.translatedFromLang = langCode;
          return result;
        }
      }
      const wordSource = baseNoParen || key;
      const words = wordSource.split(/\s+/).filter(Boolean);
      const firstWord = words[0] || "";
      const lastWord = words[words.length - 1] || "";
      if (firstWord && TRANSLATED_LANG_NAME_MAP[firstWord]) {
        result.translatedFromLang = TRANSLATED_LANG_NAME_MAP[firstWord];
        return result;
      }
      // Support adjective-first variants with or without parenthetical region ("Brazilian Portuguese (Brazil)", "Latin American Spanish (Mexico)")
      if (lastWord && lastWord !== firstWord && TRANSLATED_LANG_NAME_MAP[lastWord]) {
        result.translatedFromLang = TRANSLATED_LANG_NAME_MAP[lastWord];
        return result;
      }
    }
  }
  return result;
}

const NON_LATIN_SCRIPT_RE =
  /[\u3040-\u30ff\uff66-\uff9f\uac00-\ud7af\u1100-\u11ff\u3130-\u318f\u4e00-\u9fff\u3400-\u4dbf\u0400-\u04ff\u0600-\u06ff\u0e00-\u0e7f\u0900-\u097f]/;

function pickPrimaryTweetTextNode(candidates, translatedFromLang = "") {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  const nonEmpty = candidates.filter((n) => Boolean(extractNodeTextWithEmojis(n)));
  const pool = nonEmpty.length > 0 ? nonEmpty : candidates;
  if (pool.length === 1) return pool[0];

  // If X explicitly reported the original language ("Translated from X"), prefer the node whose lang matches it (normalizing legacy "in" -> "id")
  const normBase = (v) => {
    const b = String(v || "").trim().toLowerCase().split(/[-_]/)[0];
    return b === "in" ? "id" : b;
  };
  const targetBase = normBase(translatedFromLang);
  if (targetBase) {
    const exactOriginal = pool.find((n) => {
      const l = normBase(n.getAttribute?.("lang"));
      return l && l === targetBase;
    });
    if (exactOriginal) return exactOriginal;
  }

  // X's DOM always renders the original tweet text FIRST and any inline translation block AFTER the divider
  return pool[0];
}

function extractPostTimestamp(root, excludeScope) {
  if (!root || typeof root.querySelectorAll !== "function") return "";
  const times = root.querySelectorAll("time");
  for (const t of times) {
    if (matchesExclude(t, excludeScope)) continue;
    const label = cleanText(t.textContent || t.getAttribute("datetime") || "");
    if (label) return label.slice(0, 48);
  }
  return "";
}

// Canonical ISO datetime of the post — display text differs per surface ("5:43 PM · Nov 27" vs "2h") and ticks ("58s"→"1m")
function extractPostTimestampIso(root, excludeScope) {
  if (!root || typeof root.querySelectorAll !== "function") return "";
  const times = root.querySelectorAll("time");
  for (const t of times) {
    if (matchesExclude(t, excludeScope)) continue;
    const iso = String(t.getAttribute("datetime") || "").trim();
    if (iso) return iso.slice(0, 40);
    if (cleanText(t.textContent || "")) return "";
  }
  return "";
}

// Hard timestamp conflict ONLY when both sides expose canonical ISO datetimes that differ
function postTimestampsConflict(a, b) {
  const ai = String(a?.timestampIso || "").trim();
  const bi = String(b?.timestampIso || "").trim();
  return Boolean(ai && bi && ai !== bi);
}

// Positive timestamp evidence: equal ISO datetimes, or (when ISO unavailable) identical display text
function postTimestampsMatch(a, b) {
  const ai = String(a?.timestampIso || "").trim();
  const bi = String(b?.timestampIso || "").trim();
  if (ai && bi) return ai === bi;
  const at = String(a?.timestamp || "").trim();
  const bt = String(b?.timestamp || "").trim();
  return Boolean(at && bt && at === bt);
}

function extractDataFromArticle(article, extraExcludeScope = null) {
  if (!article) return null;

  const quoteRoot = findQuoteContainer(article, extraExcludeScope);
  const excludeMain = extraExcludeScope
    ? (el) => Boolean((quoteRoot && quoteRoot.contains(el)) || matchesExclude(el, extraExcludeScope))
    : quoteRoot;

  const { name, handle } = parseUserBlock(article, excludeMain);
  const { translatedFromLang, isAutoTranslated } = extractTranslationInfo(article, excludeMain);
  const textNodes = [...article.querySelectorAll('[data-testid="tweetText"]')].filter(
    (n) => !isExcludedSubtree(n, excludeMain)
  );
  const mainTextNode = pickPrimaryTweetTextNode(textNodes, translatedFromLang);

  let tweetText = extractNodeTextWithEmojis(mainTextNode);
  const longform = extractArticleLongform(article, excludeMain);
  if (!tweetText && longform.body) {
    tweetText = longform.body;
  } else if (tweetText && longform.body && longform.body.length > tweetText.length + 30) {
    tweetText = longform.body;
  }

  let tweetLang = extractDomLang(mainTextNode, article, excludeMain);

  // Fallback for redesigned X DOM where data-testid="tweetText" may be renamed or omitted
  if (!tweetText) {
    const fallbackBody = extractFallbackBodyText(article, excludeMain, { name, handle });
    if (fallbackBody.text) {
      tweetText = fallbackBody.text;
      if (!tweetLang && fallbackBody.lang) tweetLang = fallbackBody.lang;
    }
  }
  const pollOptions = extractPollOptions(article, excludeMain);
  const cardSummary = extractCardSummary(article, excludeMain);
  const communityNote = extractCommunityNote(article, excludeMain);
  const imageAlt = extractImageAlt(article, excludeMain);
  const mainImageUrls = extractImageUrls(article, excludeMain, 4);
  const imageUrls = [...mainImageUrls];
  const mainImageCount = mainImageUrls.length;
  const mediaType = detectMediaType(article, excludeMain, pollOptions, longform.title);
  const timestamp = extractPostTimestamp(article, excludeMain);
  const timestampIso = extractPostTimestampIso(article, excludeMain);
  const statusId = extractPostStatusId(article, excludeMain);

  let quotedText = "";
  let quotedLang = "";
  if (quoteRoot) {
    const qUser = parseUserBlock(quoteRoot, extraExcludeScope);
    const qTextNode = quoteRoot.querySelector('[data-testid="tweetText"]');
    quotedLang = extractDomLang(qTextNode, quoteRoot, extraExcludeScope);
    let qBody = extractNodeTextWithEmojis(qTextNode);
    if (!qBody) {
      const qFallback = extractFallbackBodyText(quoteRoot, extraExcludeScope, qUser);
      qBody = qFallback.text;
      if (!quotedLang && qFallback.lang) quotedLang = qFallback.lang;
    }
    qBody =
      qBody ||
      extractCardSummary(quoteRoot, extraExcludeScope) ||
      extractImageAlt(quoteRoot, extraExcludeScope);
    if (qBody && qBody !== tweetText && qBody.length > 2) {
      const qPrefix =
        qUser.name || qUser.handle
          ? `${[qUser.name, qUser.handle ? `(${qUser.handle})` : ""].filter(Boolean).join(" ")}: `
          : "";
      quotedText = truncateAtWord(qPrefix + qBody, 520);
    }
    // Also attach quote-tweet images (up to 4 total) so Vision understands quoted charts/memes too
    if (imageUrls.length < 4) {
      const quoteImgs = extractImageUrls(quoteRoot, extraExcludeScope, 4 - imageUrls.length);
      for (const u of quoteImgs) {
        if (!imageUrls.includes(u) && imageUrls.length < 4) {
          imageUrls.push(u);
        }
      }
    }
  }

  const replyTo = extractReplyTo(article, excludeMain);
  const showMoreLink = [...article.querySelectorAll('[data-testid="tweet-text-show-more-link"]')].find(
    (el) => !matchesExclude(el, excludeMain)
  );
  const isTruncated = Boolean(showMoreLink);

  if (
    !tweetText &&
    !longform.title &&
    !pollOptions &&
    !quotedText &&
    !cardSummary &&
    !imageAlt &&
    imageUrls.length === 0
  ) {
    return null;
  }

  return {
    name,
    handle,
    tweetText: truncateAtWord(tweetText, 1400),
    tweetLang,
    translatedFromLang,
    isAutoTranslated,
    isTruncated,
    timestamp,
    timestampIso,
    statusId,
    articleTitle: longform.title,
    pollOptions,
    quotedText,
    quotedLang,
    cardSummary,
    communityNote,
    imageAlt,
    imageUrls,
    mainImageCount,
    mediaType,
    replyTo,
    composerMode: "reply",
    parentContext: "",
    selfThreadContinuation: "",
    topReplies: "",
  };
}

function buildParentThreadSummary(articlesBeforeTarget) {
  if (!articlesBeforeTarget || articlesBeforeTarget.length === 0) return "";
  const recent = articlesBeforeTarget.slice(-2);
  const summaries = [];

  for (const art of recent) {
    const data = extractDataFromArticle(art);
    if (!data) continue;
    const body = data.tweetText || data.articleTitle || data.cardSummary || data.quotedText;
    if (!body) continue;
    const who = data.handle || data.name || "Author";
    summaries.push(`${who}: ${truncateAtWord(body, 320)}`);
  }
  return summaries.join("\n");
}

function buildSelfThreadContinuation(articlesAfterFocal, authorHandle) {
  const cleanHandle = String(authorHandle || "").trim().toLowerCase();
  if (!cleanHandle || !Array.isArray(articlesAfterFocal) || articlesAfterFocal.length === 0) {
    return { text: "", consumedCount: 0 };
  }
  const parts = [];
  let consumedCount = 0;
  for (const art of articlesAfterFocal.slice(0, 3)) {
    const user = parseUserBlock(art, findQuoteContainer(art));
    if (!user.handle || user.handle.toLowerCase() !== cleanHandle) break;
    const data = extractDataFromArticle(art);
    if (!data || !data.tweetText) break;
    parts.push(truncateAtWord(data.tweetText, 320));
    consumedCount += 1;
    if (parts.length >= 2) break;
  }
  return { text: parts.join("\n"), consumedCount };
}

function buildTopRepliesSummary(articlesAfterFocal, authorHandle, skipCount = 0) {
  if (!Array.isArray(articlesAfterFocal) || articlesAfterFocal.length <= skipCount) return "";
  const cleanAuthor = String(authorHandle || "").trim().toLowerCase();
  const replies = [];
  const seenHandles = new Set();

  for (const art of articlesAfterFocal.slice(skipCount, skipCount + 8)) {
    if (!art || art.querySelector?.('[data-testid="placementTracking"]')) continue;
    const data = extractDataFromArticle(art);
    if (!data || !data.tweetText) continue;
    const h = String(data.handle || "").trim().toLowerCase();
    if (cleanAuthor && h === cleanAuthor) continue;
    if (h && seenHandles.has(h)) continue;
    const cleanBody = cleanText(data.tweetText);
    if (cleanBody.length < 6) continue;
    if (h) seenHandles.add(h);
    const who = data.handle || data.name || "User";
    replies.push(`${who}: ${truncateAtWord(cleanBody, 140)}`);
    if (replies.length >= 3) break;
  }
  return replies.join("\n");
}

const MULTILINGUAL_POST_SUBMIT_RE =
  /^(post|post all|schedule|tweet|posting|posting semua|jadwalkan|ポスト|すべてポスト|予約設定|发帖|全部发布|發佈|發布|全部發佈|게시하기|모두 게시하기|postear|publicar|publicar todo|programar|poster|tout poster|publier|posten|alle posten|postar|postar tudo|pubblica|gönder|hepsini gönder|опубликовать|نشر|โพสต์|đăng)$/i;

const MULTILINGUAL_REPLY_SUBMIT_RE =
  /^(reply|reply all|balas|balas semua|返信|回复|回覆|답글|responder|répondre|antworten|rispondi|yanıtla|ответить|رد|ตอบกลับ|trả lời)$/i;

function isNodeBelowBox(node, replyBox) {
  if (!node || !replyBox) return false;
  const boxRect = replyBox.getBoundingClientRect?.();
  const nodeRect = node.getBoundingClientRect?.();
  const hasLiveBox = Boolean(boxRect && boxRect.width > 0 && boxRect.height > 0);
  const hasLiveNode = Boolean(nodeRect && nodeRect.width > 0 && nodeRect.height > 0);
  if (hasLiveBox && hasLiveNode) {
    return nodeRect.top >= boxRect.bottom - 24;
  }
  if (typeof replyBox.compareDocumentPosition === "function") {
    return Boolean(replyBox.compareDocumentPosition(node) & 4); // DOCUMENT_POSITION_FOLLOWING
  }
  return false;
}

function isNodeAboveBox(node, replyBox) {
  if (!node || !replyBox) return false;
  const boxRect = replyBox.getBoundingClientRect?.();
  const nodeRect = node.getBoundingClientRect?.();
  const hasLiveBox = Boolean(boxRect && boxRect.width > 0 && boxRect.height > 0);
  const hasLiveNode = Boolean(nodeRect && nodeRect.width > 0 && nodeRect.height > 0);
  if (hasLiveBox && hasLiveNode) {
    return nodeRect.bottom <= boxRect.top + 28;
  }
  if (typeof replyBox.compareDocumentPosition === "function") {
    return Boolean(replyBox.compareDocumentPosition(node) & 2); // DOCUMENT_POSITION_PRECEDING
  }
  return false;
}

function findModalQuoteCardBelowBox(dialog, replyBox) {
  if (!dialog) return null;

  const explicitQuotes = dialog.querySelectorAll('[data-testid="quoteTweet"]');
  for (const q of explicitQuotes) {
    if (!replyBox || isNodeBelowBox(q, replyBox)) {
      return q;
    }
  }

  const attachmentsList = dialog.querySelectorAll('[data-testid="attachments"]');
  for (const attach of attachmentsList) {
    if (isComposerMediaAttachment(attach)) continue;
    if (replyBox && !isNodeBelowBox(attach, replyBox)) continue;
    // Never treat identity-less media or plain link-preview cards ([data-testid^="card"]) as a quoted post
    if (!hasPostIdentityOutsideCard(attach)) continue;

    const explicit = attach.querySelector('[data-testid="quoteTweet"]') || attach.querySelector("article");
    if (explicit) return explicit;

    const attachHasUser = Boolean(attach.querySelector('[data-testid="User-Name"]'));
    const roleLink = [...attach.querySelectorAll('div[role="link"]')].find((el) => {
      // Never lock onto an inner link-card wrapper inside a quoted tweet (which would strip author/text/timestamp)
      if (el.closest('[data-testid^="card"]')) return false;
      if (attachHasUser && !el.querySelector('[data-testid="User-Name"]')) return false;
      return Boolean(
        el.querySelector(
          '[data-testid="User-Name"], [data-testid="tweetText"], [data-testid="tweetPhoto"], [data-testid="videoPlayer"], [data-testid="cardPoll"], [data-testid^="card"], time, img[src*="pbs.twimg.com/"]'
        )
      );
    });
    if (roleLink) return roleLink;

    // Media-only attachments count as a quoted post ONLY because they carry a post identity marker (checked above)
    return attach;
  }

  // 3. Redesigned Quote Modals that render the quoted post as a bare div[role="link"] / article below replyBox
  if (replyBox) {
    const looseCards = dialog.querySelectorAll('div[role="link"], article, div[data-testid="tweet"]');
    for (const el of looseCards) {
      if (el.closest?.('[data-testid^="card"]')) continue;
      if (replyBox.contains?.(el) || el.contains?.(replyBox)) continue;
      if (!isNodeBelowBox(el, replyBox)) continue;
      if (isComposerMediaAttachment(el)) continue;
      if (!el.querySelector('[data-testid="User-Name"]')) continue;
      if (
        !el.querySelector(
          '[data-testid="tweetText"], [data-testid="tweetPhoto"], [data-testid="videoPlayer"], [data-testid="cardPoll"], [data-testid^="card"], time, img[src*="pbs.twimg.com/"]'
        )
      ) {
        continue;
      }
      return el;
    }
  }

  return null;
}

const MODAL_REPLY_TO_EXCLUDED_SEL =
  `${REPLY_TO_EXCLUDED_SEL}, [data-testid="attachments"], [data-testid="quoteTweet"]`;

function extractClosestReplyToAboveBox(scope, replyBox, extraExclude = null) {
  if (!scope || typeof scope.querySelectorAll !== "function") return "";
  const boxRect = replyBox?.getBoundingClientRect?.();
  const hasLiveBox = Boolean(boxRect && boxRect.width > 0 && boxRect.height > 0);
  const composerWrap = replyBox ? findComposerScope(replyBox, scope) : null;

  const walker = scope.querySelectorAll("span, div, p, button, a");
  let bestText = "";
  let bestDist = Infinity;

  for (const el of walker) {
    if (!el) continue;
    if (replyBox && (el === replyBox || replyBox.contains(el) || el.contains?.(replyBox))) continue;
    if (matchesExclude(el, composerWrap) || matchesExclude(el, extraExclude)) continue;
    if (el.closest?.(MODAL_REPLY_TO_EXCLUDED_SEL) || el.querySelector?.(MODAL_REPLY_TO_EXCLUDED_SEL)) {
      continue;
    }
    if (el.children.length > 24) continue;
    const t = cleanText(el.innerText || el.textContent || "");
    if (!REPLYING_TO_RE.test(t) || t.length >= 220 || !/@[A-Za-z0-9_]{1,15}/.test(t)) continue;

    if (replyBox) {
      const r = el.getBoundingClientRect?.();
      const hasLiveEl = Boolean(r && r.width > 0 && r.height > 0);
      if (hasLiveBox && hasLiveEl) {
        const dist = boxRect.top - r.bottom;
        if (dist < -28 || dist > 260) continue;
        // Prefer the banner closest directly above replyBox (never a replied-to tweet's own higher "Replying to" line)
        if (dist <= bestDist) {
          bestDist = dist;
          bestText = t;
        }
      } else if (typeof replyBox.compareDocumentPosition === "function") {
        // In non-layout environments, only accept banners preceding replyBox; later DOM nodes are closer to replyBox
        if (!(replyBox.compareDocumentPosition(el) & 2)) continue;
        bestText = t;
      } else {
        bestText = t;
      }
    } else {
      return t;
    }
  }
  return bestText;
}

const MODAL_ABOVE_EXCLUDED_SEL =
  '[data-testid="attachments"], [data-testid="quoteTweet"], #modal-header, [data-testid="modal-header"], [role="heading"], h1, h2, h3, [data-testid="toolBar"], [data-testid="unsentButton"], [data-testid="scheduleOption"], [data-testid="scheduledTweetBadge"], [data-testid="composerPlaceholder"], [contenteditable="true"], [contenteditable="plaintext-only"], [data-testid^="tweetTextarea"], [data-testid*="tweetTextarea"], .DraftEditor-root, textarea';

const COMPOSE_CHROME_RE =
  /^(?:will send on\b|scheduled for\b|akan dikirim pada\b|dijadwalkan\b|予約投稿|计划于|排定於|예약됨|se enviará\b|programado para\b|sera envoyé\b|wird gesendet\b|será enviado\b|¿qué está pasando\??|qué está pasando\??|quoi de neuf\s*\??|was gibt.?s neues\??|o que está acontecendo\??|いまどうしてる\??|有什么新鲜事\??|有什麼新鮮事\??|무슨 일이 일어나고 있나요\??|apa yang sedang terjadi\??|crear publicación|créer un post|post erstellen|criar post|สร้างโพสต์|tạo bài đăng|إنشاء منشور)/i;

function buildAboveBoxExcluder(dialog, replyBox, composerWrap) {
  const quoteBelow = findModalQuoteCardBelowBox(dialog, replyBox);
  return (el) =>
    Boolean(
      !el ||
        el === replyBox ||
        replyBox.contains(el) ||
        el.contains?.(replyBox) ||
        matchesExclude(el, composerWrap) ||
        (quoteBelow && quoteBelow.contains(el)) ||
        el.closest?.(MODAL_ABOVE_EXCLUDED_SEL) ||
        el.querySelector?.(
          '[contenteditable="true"], [contenteditable="plaintext-only"], [data-testid^="tweetTextarea"], [data-testid*="tweetTextarea"], .DraftEditor-root, textarea'
        )
    );
}

function hasStructuralPostAboveBox(dialog, replyBox, composerWrap) {
  if (!dialog || !replyBox) return false;
  const excludeNode = buildAboveBoxExcluder(dialog, replyBox, composerWrap);
  const structuralNodes = dialog.querySelectorAll(
    'article, div[data-testid="tweet"], [data-testid="User-Name"], [data-testid="tweetText"], [data-testid="tweetPhoto"], [data-testid="videoPlayer"], [data-testid="cardPoll"], [data-testid^="card"]'
  );
  for (const el of structuralNodes) {
    if (excludeNode(el)) continue;
    if (isNodeAboveBox(el, replyBox)) return true;
  }
  return false;
}

function hasPlainTextPostAboveBox(dialog, replyBox, composerWrap) {
  if (!dialog || !replyBox) return false;
  const excludeNode = buildAboveBoxExcluder(dialog, replyBox, composerWrap);
  // Redesigned Instant Reply Modals without testids (plain text post above replyBox)
  const textCandidates = dialog.querySelectorAll('div[dir="auto"], span[dir="auto"], p');
  for (const el of textCandidates) {
    if (excludeNode(el)) continue;
    if (el.closest?.('button, [role="button"], nav, [role="tablist"], [role="menu"]')) continue;
    if (!isNodeAboveBox(el, replyBox)) continue;
    const t = cleanText(el.textContent || "");
    if (t && !COMPOSE_CHROME_RE.test(t) && !isNonBodyUiLine(t, "", "") && looksLikePostBody(t)) {
      return true;
    }
  }
  return false;
}

function detectComposerMode(replyBox, dialog, composerReplyTo) {
  if (!dialog) return "reply";

  // 1. Structural Quote Tweet detection FIRST (works across all X UI locales, media/poll/card-only quotes,
  //    and quoted tweets that are themselves replies containing a "Replying to @...") — BUT a structural replied-to
  //    post ABOVE replyBox always means Reply (a Quote Modal never renders a post above the composer)
  const composerWrap = findComposerScope(replyBox, dialog);
  if (findModalQuoteCardBelowBox(dialog, replyBox)) {
    if (composerReplyTo || hasStructuralPostAboveBox(dialog, replyBox, composerWrap)) return "reply";
    return "quote";
  }

  // 2. Explicit reply banner or structural replied-to post strictly above replyBox
  if (composerReplyTo) return "reply";
  if (hasStructuralPostAboveBox(dialog, replyBox, composerWrap)) {
    return "reply";
  }

  // 3. Submit button label check (supports tweetButton, tweetButtonInline, or non-testid Reply/Post button)
  //    Checked BEFORE loose plain-text scan so "Post all" / "Schedule" / non-EN blank compose modals return "post"
  const submitBtn =
    dialog.querySelector(
      '[data-testid="tweetButton"], [data-testid="tweetButtonInline"], [data-testid^="tweetButton"]'
    ) ||
    (typeof findReplyActionButtons === "function" ? findReplyActionButtons(dialog)[0] : null);
  const submitLabel = cleanText(submitBtn?.textContent || submitBtn?.getAttribute?.("aria-label") || "");
  if (MULTILINGUAL_REPLY_SUBMIT_RE.test(submitLabel)) {
    return "reply";
  }
  if (MULTILINGUAL_POST_SUBMIT_RE.test(submitLabel)) {
    return "post";
  }

  // 4. Fallback plain-text check for redesigned Instant Reply Modals with unrecognized submit labels
  if (hasPlainTextPostAboveBox(dialog, replyBox, composerWrap)) {
    return "reply";
  }

  // 5. Structurally blank compose dialog (no quote card below, no reply banner, no post above)
  return "post";
}

function extractComposerReplyTo(replyBox) {
  if (!replyBox) return "";
  const directScope =
    replyBox.closest('[role="dialog"], dialog[open], [aria-modal="true"]') ||
    replyBox.closest('[data-testid="cellInnerDiv"]');
  if (directScope) {
    // Stay strictly inside dialog / cellInnerDiv — never climb out into surrounding timeline
    return extractClosestReplyToAboveBox(directScope, replyBox);
  }
  let node = replyBox.parentElement;
  for (let depth = 0; node && depth < 7; depth += 1, node = node.parentElement) {
    if (
      node.tagName === "MAIN" ||
      node.tagName === "BODY" ||
      node.tagName === "HTML" ||
      node.tagName === "SECTION" ||
      node.tagName === "DIALOG" ||
      node.getAttribute?.("role") === "region" ||
      node.getAttribute?.("role") === "dialog" ||
      node.getAttribute?.("data-testid") === "primaryColumn" ||
      node.getAttribute?.("data-testid") === "cellInnerDiv"
    ) {
      break;
    }
    const found = extractClosestReplyToAboveBox(node, replyBox);
    if (found) return found;
  }
  return "";
}

function extractContextFromDialogNonArticle(dialog, replyBox, composerReplyToHint = "") {
  const composerWrap = findComposerScope(replyBox, dialog);
  const prelimReplyTo = composerReplyToHint || extractClosestReplyToAboveBox(dialog, replyBox, composerWrap);
  const mode = detectComposerMode(replyBox, dialog, prelimReplyTo);
  if (mode === "post") return null;

  const modalExclude = buildModalComposerExcluder(replyBox, composerWrap, mode);
  const quoteCardBelow = mode === "quote" ? findModalQuoteCardBelowBox(dialog, replyBox) : null;
  const detectedQuoteRoot = quoteCardBelow || findQuoteContainer(dialog, modalExclude);

  // Check whether there is a distinct primary post outside detectedQuoteRoot (normal Reply Mode quoting a tweet)
  // vs Quote Tweet Modal where the quoted card itself IS the primary target post.
  const hasPrimaryPostOutsideQuote =
    mode !== "quote" &&
    Boolean(
      detectedQuoteRoot &&
        [
          ...dialog.querySelectorAll(
            '[data-testid="tweetText"], [data-testid="User-Name"], [data-testid="tweetPhoto"], [data-testid="videoPlayer"], [data-testid="cardPoll"], [data-testid^="card"]'
          ),
        ].some((el) => !modalExclude(el) && !detectedQuoteRoot.contains(el))
    );

  const isQuoteTarget = Boolean(
    mode === "quote" || (detectedQuoteRoot && !hasPrimaryPostOutsideQuote)
  );
  const primaryRoot = isQuoteTarget && detectedQuoteRoot ? detectedQuoteRoot : dialog;
  const nestedQuoteRoot = isQuoteTarget ? null : detectedQuoteRoot;
  const excludeForMain = (el) =>
    Boolean(modalExclude(el) || (nestedQuoteRoot && nestedQuoteRoot.contains(el)));

  const { name, handle } = parseUserBlock(primaryRoot, excludeForMain);
  const { translatedFromLang, isAutoTranslated } = extractTranslationInfo(primaryRoot, excludeForMain);
  const mainCandidates = [...primaryRoot.querySelectorAll('[data-testid="tweetText"]')].filter(
    (el) => !excludeForMain(el)
  );
  const effectiveTextEl = pickPrimaryTweetTextNode(mainCandidates, translatedFromLang);

  let tweetText = extractNodeTextWithEmojis(effectiveTextEl);
  let tweetLang = extractDomLang(effectiveTextEl, primaryRoot, excludeForMain);

  if (!tweetText) {
    const fb = extractFallbackBodyText(primaryRoot, excludeForMain, { name, handle });
    if (fb.text) {
      tweetText = fb.text;
      if (!tweetLang && fb.lang) tweetLang = fb.lang;
    }
  }
  const pollOptions = extractPollOptions(primaryRoot, excludeForMain);
  const cardSummary = extractCardSummary(primaryRoot, excludeForMain);
  const communityNote = extractCommunityNote(primaryRoot, excludeForMain);
  const imageAlt = extractImageAlt(primaryRoot, excludeForMain);
  const mainImageUrls = extractImageUrls(primaryRoot, excludeForMain, 4);
  const imageUrls = [...mainImageUrls];
  const mainImageCount = mainImageUrls.length;
  const timestamp = extractPostTimestamp(primaryRoot, excludeForMain);
  const timestampIso = extractPostTimestampIso(primaryRoot, excludeForMain);
  const statusId = extractPostStatusId(primaryRoot, excludeForMain);
  const showMoreLink = [...primaryRoot.querySelectorAll('[data-testid="tweet-text-show-more-link"]')].find(
    (el) => !excludeForMain(el)
  );

  let quotedText = "";
  let quotedLang = "";
  if (nestedQuoteRoot && (!effectiveTextEl || !nestedQuoteRoot.contains(effectiveTextEl))) {
    const qTextNode = nestedQuoteRoot.querySelector('[data-testid="tweetText"]');
    quotedLang = extractDomLang(qTextNode, nestedQuoteRoot, composerWrap);
    let qBody = extractNodeTextWithEmojis(qTextNode);
    if (!qBody) {
      const qUser = parseUserBlock(nestedQuoteRoot, composerWrap);
      const qFallback = extractFallbackBodyText(nestedQuoteRoot, composerWrap, qUser);
      qBody = qFallback.text;
      if (!quotedLang && qFallback.lang) quotedLang = qFallback.lang;
    }
    qBody =
      qBody ||
      extractPollOptions(nestedQuoteRoot, composerWrap) ||
      extractCardSummary(nestedQuoteRoot, composerWrap) ||
      extractImageAlt(nestedQuoteRoot, composerWrap);
    if (qBody && qBody !== tweetText && qBody.length > 1) {
      const qUser = parseUserBlock(nestedQuoteRoot, composerWrap);
      const qPrefix =
        qUser.name || qUser.handle
          ? `${[qUser.name, qUser.handle ? `(${qUser.handle})` : ""].filter(Boolean).join(" ")}: `
          : "";
      quotedText = truncateAtWord(qPrefix + qBody, 520);
    }
    if (imageUrls.length < 4) {
      const quoteImgs = extractImageUrls(nestedQuoteRoot, composerWrap, 4 - imageUrls.length);
      for (const u of quoteImgs) {
        if (!imageUrls.includes(u) && imageUrls.length < 4) {
          imageUrls.push(u);
        }
      }
    }
  }

  if (
    !tweetText &&
    !pollOptions &&
    !quotedText &&
    !cardSummary &&
    !imageAlt &&
    imageUrls.length === 0
  ) {
    return null;
  }

  const finalReplyTo = mode === "quote" ? "" : prelimReplyTo;
  return {
    name,
    handle,
    tweetText: truncateAtWord(tweetText, 1400),
    tweetLang,
    translatedFromLang,
    isAutoTranslated,
    isTruncated: Boolean(showMoreLink),
    timestamp,
    timestampIso,
    statusId,
    articleTitle: "",
    pollOptions,
    quotedText,
    quotedLang,
    cardSummary,
    communityNote,
    imageAlt,
    imageUrls,
    mainImageCount,
    mediaType: detectMediaType(primaryRoot, excludeForMain, pollOptions, ""),
    replyTo: finalReplyTo,
    composerMode: mode,
    parentContext: "",
    selfThreadContinuation: "",
    topReplies: "",
  };
}

function looksLikePostBody(text) {
  const value = cleanText(text);
  const minLen = NON_LATIN_SCRIPT_RE.test(value) ? 2 : 8;
  if (value.length < minLen || value.length > 1200) return false;
  if (
    /^(replying to|membalas|post your reply|what.?s happening|create post|buat postingan|compose post|new post|add another post|add a comment|tambahkan komentar|reply|post|quote|drafts|everyone can reply|who can reply\??)$/i.test(
      value
    )
  ) {
    return false;
  }
  if (
    /^(show more|show less|show this thread|translate post|show original|translated from\b.*|translated by\b.*|view|views|reposts|quotes|likes|bookmarks|follow|following|subscribe)$/i.test(
      value
    )
  ) {
    return false;
  }
  if (/^\d+(?:[.,]\d+)?[KMBkmb]?$/.test(value)) return false;
  return true;
}

function isInsideReplyingToBanner(el) {
  let node = el;
  for (let depth = 0; node && depth < 4; depth += 1, node = node.parentElement) {
    if (node.tagName === "ARTICLE" || node.tagName === "MAIN" || node.tagName === "BODY") break;
    if (node.children && node.children.length > 24) break;
    const t = cleanText(node.textContent || "");
    if (t.length > 0 && t.length < 220 && REPLYING_TO_RE.test(t)) {
      return true;
    }
  }
  return false;
}

function findPostContainerByReplyHandle(replyBox, composerReplyTo, scope) {
  const targetHandles = extractReplyHandles(composerReplyTo);
  if (targetHandles.size === 0) return null;
  const anchorRect = replyBox.getBoundingClientRect();
  const root = scope || document.querySelector('[data-testid="primaryColumn"], main') || document;
  const composerWrap = findComposerScope(replyBox, root);

  const candidates = root.querySelectorAll('a[href^="/"], span');
  let bestHandleNode = null;
  let bestHandleText = "";
  let bestScore = Infinity;

  for (const el of candidates) {
    if (
      el.closest?.(
        '.x-ai-reply-group, .x-ai-toast-host, [data-testid="sidebarColumn"], aside, nav, [data-testid="tweetText"]'
      )
    ) {
      continue;
    }
    if (replyBox.contains(el) || matchesExclude(el, composerWrap)) continue;
    const t = cleanText(el.textContent || "").toLowerCase();
    if (!targetHandles.has(t)) continue;
    // Never lock onto the "Replying to @author" label sitting directly above the composer
    if (isInsideReplyingToBanner(el)) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;
    const dist = anchorRect.top - rect.bottom;
    if (dist < 10 || dist > 1600) continue;
    // Prefer actual author header blocks ([data-testid="User-Name"]) over stray handle links
    const inUserHeader = Boolean(el.closest?.('[data-testid="User-Name"]'));
    const score = inUserHeader ? dist - 250 : dist;
    if (score < bestScore) {
      bestScore = score;
      bestHandleNode = el;
      bestHandleText = t;
    }
  }

  if (!bestHandleNode) return null;

  // Climb from the author handle to the post wrapper (supports both separate and shared-wrapper X layouts)
  let container = bestHandleNode.parentElement;
  let bestContainer = null;
  let sharedParent = null;

  for (let depth = 0; container && depth < 10; depth += 1, container = container.parentElement) {
    const tag = container.tagName;
    if (
      tag === "BODY" ||
      tag === "HTML" ||
      tag === "MAIN" ||
      tag === "SECTION" ||
      container.getAttribute?.("data-testid") === "primaryColumn"
    ) {
      break;
    }
    if (container.contains(replyBox)) {
      sharedParent = container;
      break;
    }
    const textLen = cleanText(container.textContent || "").length;
    if (textLen > bestHandleText.length + 12) {
      bestContainer = container;
    }
    if (
      tag === "ARTICLE" ||
      container.getAttribute?.("data-testid") === "tweet" ||
      container.getAttribute?.("data-testid") === "cellInnerDiv"
    ) {
      return { node: container, excludeFn: null };
    }
  }

  if (bestContainer) {
    const checkBody = extractFallbackBodyText(bestContainer, composerWrap, { handle: bestHandleText });
    const checkImgs = extractImageUrls(bestContainer, composerWrap, 1);
    if (checkBody.text || checkImgs.length > 0) {
      return { node: bestContainer, excludeFn: null };
    }
  }

  // If the post body lives alongside the reply box in a shared wrapper, extract everything strictly above replyBox
  if (sharedParent) {
    const excludeComposerAndBelow = (el) => {
      if (!el) return true;
      if (composerWrap && composerWrap.contains(el)) return true;
      const r = el.getBoundingClientRect?.();
      return Boolean(r && r.top >= anchorRect.top - 10);
    };
    return { node: sharedParent, excludeFn: excludeComposerAndBelow };
  }

  return bestContainer ? { node: bestContainer, excludeFn: null } : null;
}

function contextFromVisibleComposer(replyBox, composerReplyTo = "") {
  const anchor = replyBox?.__xAiAnchor && replyBox.__xAiAnchor.isConnected ? replyBox.__xAiAnchor : replyBox;
  if (!anchor) return null;
  const anchorRect = anchor.getBoundingClientRect();
  // Use findActiveModalForBox so #layers > div modals are never missed and never leak into primaryColumn behind them
  const panel = findActiveModalForBox(replyBox) || findActiveModalForBox(anchor);
  const primaryCol = !panel ? document.querySelector('[data-testid="primaryColumn"], main') : null;
  const scope = panel || primaryCol || document;
  const composerWrap = findComposerScope(replyBox, scope);

  // Strategy 1: Anchor directly to the post container matching "Replying to @author" above the composer
  const replyToStr = composerReplyTo || extractComposerReplyTo(replyBox);
  if (replyToStr) {
    const handleMatchObj = findPostContainerByReplyHandle(replyBox, replyToStr, scope);
    if (handleMatchObj && handleMatchObj.node) {
      const fromHandle = extractDataFromArticle(handleMatchObj.node, handleMatchObj.excludeFn);
      if (
        fromHandle &&
        (fromHandle.tweetText ||
          fromHandle.quotedText ||
          fromHandle.articleTitle ||
          fromHandle.pollOptions ||
          fromHandle.cardSummary ||
          fromHandle.imageAlt ||
          (fromHandle.imageUrls && fromHandle.imageUrls.length > 0))
      ) {
        if (!fromHandle.replyTo) fromHandle.replyTo = replyToStr;
        return fromHandle;
      }
    }
  }

  const initialMode = panel ? detectComposerMode(replyBox, panel, replyToStr) : "reply";
  // Structurally blank New Post modal has no target post — never turn composer chrome below the box into a Quote context
  if (panel && initialMode === "post") {
    return null;
  }
  const modalQuoteCardBelow =
    panel && initialMode === "quote" ? findModalQuoteCardBelowBox(panel, replyBox) : null;
  const prelimModalExcl = panel ? buildModalComposerExcluder(replyBox, composerWrap, initialMode) : null;

  // Strategy 2: Collect ALL valid paragraph blocks above the composer (or inside the quote card below for Quote Modals)
  const blocks = queryDeep(
    scope,
    "[data-testid='tweetText'], div[dir='auto'], p[dir='auto'], div[lang], p"
  );
  const validBlocks = [];
  let replyTo = replyToStr;
  let bestReplyToDist = Infinity;
  let name = "";
  let handle = "";

  for (const el of blocks) {
    if (!el || el.tagName === "HTML" || el.tagName === "BODY") continue;
    if (isExcludedSubtree(el, composerWrap)) continue;
    if (prelimModalExcl && prelimModalExcl(el)) continue;
    if (el.contains(replyBox)) continue;
    if (panel && !panel.contains(el)) continue;
    if (modalQuoteCardBelow && !modalQuoteCardBelow.contains(el)) continue;

    const text = extractNodeTextWithEmojis(el);
    if (!text) continue;
    if (COMPOSE_CHROME_RE.test(text)) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width < 24 || rect.height < 8) continue;

    const distAbove = anchorRect.top - rect.bottom;
    const distBelow = rect.top - anchorRect.bottom;
    let dist;
    if (panel && initialMode === "quote") {
      if (distAbove >= -30 && distAbove <= 1400) dist = distAbove;
      else if (distBelow >= -30 && distBelow <= 700) dist = distBelow + 80;
      else continue;
    } else {
      if (rect.bottom > anchorRect.top + 30) continue;
      if (distAbove < -20 || distAbove > 1400) continue;
      dist = distAbove;
    }

    if (REPLYING_TO_RE.test(text) && text.length < 220) {
      // Only accept "Replying to" banners strictly ABOVE replyBox and outside quoted cards; pick the closest one above replyBox
      // Always prefer a banner with an @handle over a handle-less "Replying to" fragment regardless of DOM order
      const candidateHasHandle = /@[A-Za-z0-9_]{1,15}/.test(text);
      const existingHasHandle = /@[A-Za-z0-9_]{1,15}/.test(replyTo);
      const beatsExisting =
        (candidateHasHandle && !existingHasHandle) ||
        (distAbove <= bestReplyToDist && (candidateHasHandle || !existingHasHandle));
      if (
        !replyToStr &&
        rect.bottom <= anchorRect.top + 30 &&
        !el.closest?.('[data-testid="quoteTweet"], [data-testid="attachments"]') &&
        beatsExisting
      ) {
        bestReplyToDist = distAbove;
        replyTo = text;
        handle = (text.match(/@[A-Za-z0-9_]{1,15}/) || [handle])[0] || handle;
      }
      continue;
    }
    if (isNonBodyUiLine(text, name, handle) || !looksLikePostBody(text)) continue;
    validBlocks.push({ el, text, dist, top: rect.top, bottom: rect.bottom, isAbove: rect.bottom <= anchorRect.top + 30 });
  }

  // Keep leaf blocks only so a wrapper div doesn't duplicate its child paragraphs
  const leafValid = validBlocks.filter(
    (item) => !validBlocks.some((other) => other.el !== item.el && item.el.contains(other.el))
  );

  // Separate blocks strictly above replyBox vs below (Quote modal) so a lower block never drops the post above composer
  const aboveBlocks = leafValid.filter((b) => b.isAbove);
  const directionalBlocks = aboveBlocks.length > 0 ? aboveBlocks : leafValid;

  // Sort top-to-bottom in reading order, and isolate ONLY the single tweet cluster closest to the composer
  directionalBlocks.sort((a, b) => a.top - b.top);
  const tweetContainerOf = (el) =>
    el?.closest?.('article, div[data-testid="tweet"], [data-testid="cellInnerDiv"]') || null;
  let chosenBlocks = directionalBlocks;
  if (directionalBlocks.length > 1) {
    if (aboveBlocks.length > 0) {
      // Anchor at the bottom-most block directly above replyBox and walk upward, breaking across distinct tweet containers
      const cluster = [directionalBlocks[directionalBlocks.length - 1]];
      for (let i = directionalBlocks.length - 2; i >= 0; i--) {
        const curr = directionalBlocks[i];
        const next = cluster[0];
        const currC = tweetContainerOf(curr.el);
        const nextC = tweetContainerOf(next.el);
        if (currC && nextC && currC !== nextC) break;
        const sameContainer = Boolean(currC && currC === nextC);
        const gap = next.top - curr.bottom;
        if (sameContainer || gap <= 120) {
          cluster.unshift(curr);
        } else {
          break;
        }
      }
      chosenBlocks = cluster;
    } else {
      // Quote modal below composer: anchor at the top-most block closest to replyBox and walk downward
      const cluster = [directionalBlocks[0]];
      for (let i = 1; i < directionalBlocks.length; i++) {
        const prev = cluster[cluster.length - 1];
        const curr = directionalBlocks[i];
        const prevC = tweetContainerOf(prev.el);
        const currC = tweetContainerOf(curr.el);
        if (prevC && currC && prevC !== currC) break;
        const sameContainer = Boolean(prevC && prevC === currC);
        const gap = curr.top - prev.bottom;
        if (sameContainer || gap <= 120) {
          cluster.push(curr);
        } else {
          break;
        }
      }
      chosenBlocks = cluster;
    }
  }

  const combinedText = dedupeParagraphLines(chosenBlocks.map((b) => b.text)).join("\n");
  const primaryEl = chosenBlocks[0]?.el || null;
  const modalMode = panel ? initialMode : "reply";
  // Never scan the entire primaryColumn for images — stay tightly scoped to the target post or modal
  const postContainerScope = panel
    ? modalMode === "quote"
      ? findModalQuoteCardBelowBox(panel, replyBox) || panel
      : resolveClosestModalPostScope(panel, composerWrap, replyBox)
    : primaryEl?.closest?.('article, div[data-testid="tweet"], [data-testid="cellInnerDiv"]') ||
      primaryEl?.parentElement ||
      null;
  const modalExcl = panel ? buildModalComposerExcluder(replyBox, composerWrap, modalMode) : null;
  const excludeBelowComposer = (el) => {
    if (matchesExclude(el, composerWrap)) return true;
    if (modalExcl && modalExcl(el)) return true;
    if (!panel && el.getBoundingClientRect) {
      const r = el.getBoundingClientRect();
      if (r.top >= anchorRect.top + 20) return true;
      // When scanning a broader fallback scope, ignore images far above the target post
      if (!postContainerScope && anchorRect.top - r.bottom > 950) return true;
    }
    return false;
  };
  const transScope = postContainerScope;
  const imageAlt = transScope ? extractImageAlt(transScope, excludeBelowComposer) : "";
  const imageUrls = transScope ? extractImageUrls(transScope, excludeBelowComposer, 4) : [];

  // Never hallucinate from a bare "Replying to @user" string with no actual post text or media
  if (!combinedText && !imageAlt && imageUrls.length === 0) return null;

  // Use extractDomLang so <html lang="en">, lang="und", and child [lang] nodes are all resolved properly
  const resolvedTweetLang = extractDomLang(primaryEl, transScope, excludeBelowComposer);
  const { translatedFromLang, isAutoTranslated } = transScope
    ? extractTranslationInfo(transScope, excludeBelowComposer)
    : { translatedFromLang: "", isAutoTranslated: false };

  const scopeUser = transScope
    ? parseUserBlock(transScope, excludeBelowComposer)
    : { name: "", handle: "" };
  const resolvedName = scopeUser.name || name;
  const resolvedHandle = scopeUser.handle || handle || (replyTo.match(/@([A-Za-z0-9_]{1,15})/) || [""])[0];

  return {
    name: resolvedName,
    handle: resolvedHandle,
    tweetText: truncateAtWord(combinedText, 1400),
    tweetLang: resolvedTweetLang,
    translatedFromLang,
    isAutoTranslated,
    isTruncated: false,
    timestamp: transScope ? extractPostTimestamp(transScope, excludeBelowComposer) : "",
    timestampIso: transScope ? extractPostTimestampIso(transScope, excludeBelowComposer) : "",
    statusId: transScope ? extractPostStatusId(transScope, excludeBelowComposer) : "",
    articleTitle: "",
    pollOptions: "",
    quotedText: "",
    quotedLang: "",
    cardSummary: "",
    communityNote: transScope ? extractCommunityNote(transScope, excludeBelowComposer) : "",
    imageAlt,
    imageUrls,
    mainImageCount: imageUrls.length,
    mediaType: transScope ? detectMediaType(transScope, excludeBelowComposer, "", "") : "",
    replyTo,
    composerMode: modalMode,
    parentContext: "",
    selfThreadContinuation: "",
    topReplies: "",
  };
}

function enrichIfTextMissing(extracted, replyBox, composerReplyTo) {
  if (!extracted) return extracted;
  const hasImages = Array.isArray(extracted.imageUrls) && extracted.imageUrls.length > 0;
  // Image-only, card-only, and alt-text posts already have valid content — never scan above into an unrelated parent tweet
  const missingText =
    !extracted.tweetText &&
    !extracted.articleTitle &&
    !extracted.quotedText &&
    !extracted.pollOptions &&
    !extracted.cardSummary &&
    !extracted.imageAlt &&
    !hasImages;
  const expectsMedia =
    extracted.mediaType === "Image/Chart Post" || extracted.mediaType === "Video Post";
  const missingExpectedImages = expectsMedia && !hasImages;

  // Never scan surrounding timeline for images on a normal text-only post (prevents cross-tweet image pollution!)
  if (!missingText && !missingExpectedImages) {
    return extracted;
  }

  // Recover missing post text or sibling images if redesigned X DOM split them outside <article>
  const recovered = contextFromVisibleComposer(replyBox, composerReplyTo);
  if (!recovered) return extracted;

  // If the target tweet already has an author handle, require recovered.handle to match (never accept empty handle!)
  let sameAuthor = extracted.handle
    ? Boolean(
        recovered.handle &&
          extracted.handle.toLowerCase() === recovered.handle.toLowerCase()
      )
    : true;
  if (
    sameAuthor &&
    extracted.statusId &&
    recovered.statusId &&
    extracted.statusId !== recovered.statusId
  ) {
    sameAuthor = false;
  }
  if (sameAuthor && postTimestampsConflict(extracted, recovered)) {
    sameAuthor = false;
  }

  // Only copy text/lang metadata when text was actually missing (never on a missingExpectedImages-only pass!)
  const canRecoverText = missingText && sameAuthor;
  return {
    ...extracted,
    tweetText: extracted.tweetText || (canRecoverText ? recovered.tweetText : ""),
    tweetLang: extracted.tweetLang || (canRecoverText ? recovered.tweetLang : ""),
    name: extracted.name || (sameAuthor ? recovered.name : ""),
    handle: extracted.handle || (sameAuthor ? recovered.handle : ""),
    translatedFromLang:
      extracted.translatedFromLang || (canRecoverText ? recovered.translatedFromLang : ""),
    isAutoTranslated:
      extracted.isAutoTranslated || (canRecoverText ? recovered.isAutoTranslated : false),
    communityNote: extracted.communityNote || (sameAuthor ? recovered.communityNote : ""),
    imageAlt: extracted.imageAlt || (sameAuthor ? recovered.imageAlt : ""),
    imageUrls: hasImages
      ? extracted.imageUrls
      : sameAuthor
        ? recovered.imageUrls || []
        : [],
    mainImageCount:
      extracted.mainImageCount ||
      (sameAuthor && Array.isArray(recovered.imageUrls) ? recovered.imageUrls.length : 0),
    mediaType: extracted.mediaType || (sameAuthor ? recovered.mediaType : ""),
  };
}

function filterTopLevelTweets(nodes) {
  if (!Array.isArray(nodes) || nodes.length <= 1) return nodes || [];
  return nodes.filter((el) => !nodes.some((other) => other !== el && other.contains(el)));
}

function findActiveModalForBox(replyBox) {
  if (!replyBox) return null;
  const direct = replyBox.closest?.('[role="dialog"], dialog[open], [aria-modal="true"]');
  if (direct) return direct;

  const layerCard = replyBox.closest?.("#layers > div");
  if (
    layerCard &&
    layerCard.querySelector?.(
      '[data-testid="app-bar-close"], [aria-label="Close"], #modal-header, [data-testid="tweetButton"]'
    )
  ) {
    // Return layerCard directly (direct closest('[role="dialog"]') already proved replyBox is not inside any child dialog)
    return layerCard;
  }

  if (typeof replyBox.getBoundingClientRect === "function" && typeof document.querySelectorAll === "function") {
    const r = replyBox.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      const openModal = [...document.querySelectorAll('[role="dialog"][aria-modal="true"], dialog[open]')].find(
        (d) => {
          const dr = d.getBoundingClientRect();
          return (
            dr.width > 120 &&
            dr.height > 120 &&
            dr.left <= r.right &&
            dr.right >= r.left &&
            dr.top <= r.bottom &&
            dr.bottom >= r.top - 40
          );
        }
      );
      if (openModal) return openModal;
    }
  }
  return null;
}

function clearLastClickedReplySnapshot() {
  lastClickedReplySnapshot = null;
}

function handleGlobalShortcutSnapshotReset(event) {
  try {
    if (!lastClickedReplySnapshot) return;
    const key = String(event?.key || "").toLowerCase();
    if (key === "escape") {
      clearLastClickedReplySnapshot();
      return;
    }
    // Never clear snapshot on modified shortcuts like our own Alt+R or browser Ctrl+R / Cmd+R
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    // Pressing X's unmodified keyboard shortcuts ('r' to reply, 'n' for new post) outside an editor opens a modal without clicking
    if (key === "r" || key === "n") {
      const active = document.activeElement;
      const inEditable = Boolean(
        active &&
          (active.matches?.("input, textarea, select") ||
            active.isContentEditable ||
            active.closest?.('[contenteditable="true"], [contenteditable="plaintext-only"]'))
      );
      if (!inEditable) {
        clearLastClickedReplySnapshot();
      }
    }
  } catch (e) {}
}

// Capture source tweet context at the exact moment user clicks the Reply icon on any timeline/thread post,
// so Instant Reply Popups ALWAYS retain full post text, original language, translation metadata, and media!
function captureSourceTweetOnReplyClick(event) {
  try {
    const target = event?.target;
    if (!target || target.nodeType !== Node.ELEMENT_NODE) return;
    const btn = target.closest?.(
      'button, [role="button"], [role="menuitem"], a[href="/compose/post"], a[href="/compose/tweet"]'
    );
    if (!btn) return;
    const testId = btn.getAttribute("data-testid") || "";
    if (/tweetButton/i.test(testId) || btn.classList?.contains("x-ai-reply-button")) return;

    const aria = `${btn.getAttribute("aria-label") || ""} ${testId}`;
    const btnText = cleanText(btn.textContent || "");
    const combinedLabel = `${aria} ${btnText}`;
    // Check reply-visibility / non-reply-action controls BEFORE the generic role="menuitem" reset so clicking "Everyone" / "Accounts you follow" / "Hide reply" never wipes lastClickedReplySnapshot
    const isReplyRestrictionOrSettings =
      /replyRestriction|\b(?:everyone|everyone can reply|anyone can reply|who can reply|change who can reply|accounts you follow|verified accounts|only accounts you mention|hide reply|unhide reply|reply settings|view hidden replies|tout le monde|qui peut répondre|comptes que vous suivez|jeder|wer antworten darf|qualquer pessoa|quem pode responder|herkes|kimler yanıtlayabilir)\b|semua orang|akun yang anda ikuti|akun terverifikasi|hanya akun yang anda sebut|siapa yang dapat membalas|sembunyikan balasan|全員|フォローしているアカウント|認証済みアカウント|返信できる|返信を非表示|谁可以回复|所有人都可以回复|隐藏回复|隱藏回覆|답글을 달 수 있는|모든 사람이 답글|답글\s*숨기기|cualquier persona|cuentas que sigues|cuentas verificadas|solo cuentas que mencionas|quién puede responder|ocultar respuesta|все пользователи|الجميع/i.test(
        combinedLabel
      );
    if (isReplyRestrictionOrSettings) return;

    // Immediately invalidate stale reply snapshot when opening New Post, Quote, or closing/discarding any modal
    if (
      testId === "SideNav_NewTweet_Button" ||
      testId === "app-bar-close" ||
      testId === "confirmationSheetConfirm" ||
      testId === "retweet" ||
      btn.matches?.('a[href="/compose/post"], a[href="/compose/tweet"]') ||
      btn.getAttribute?.("role") === "menuitem"
    ) {
      clearLastClickedReplySnapshot();
      return;
    }

    const modalLayer =
      btn.closest?.('[role="dialog"], dialog[open], [aria-modal="true"]') ||
      (() => {
        const layerCard = btn.closest?.("#layers > div");
        if (
          layerCard &&
          layerCard.querySelector?.(
            '[data-testid="app-bar-close"], [data-testid="swipe-to-dismiss"], [aria-label="Close"], [aria-label="閉じる"], [aria-label="Tutup"], [aria-label="Cerrar"], [aria-label="Fermer"], [aria-label="Schließen"], [aria-label="Fechar"], [aria-label="关闭"], [aria-label="關閉"], [aria-label="닫기"], #modal-header, [data-testid="tweetButton"], [data-testid^="tweetTextarea"], .DraftEditor-root'
          )
        ) {
          return layerCard;
        }
        return null;
      })();
    const inComposerModal = Boolean(modalLayer);
    if (btn.closest?.('[data-testid="toolBar"], [data-testid^="tweetTextarea"], .DraftEditor-root')) return;
    const inTweetActionBar = inComposerModal
      ? Boolean(btn.closest?.('article [role="group"], [data-testid="tweet"] [role="group"]'))
      : Boolean(btn.closest?.('[role="group"]'));
    // Allow explicit data-testid="reply" inside lightbox modals (even without <article>); block generic modal buttons outside tweet action bars
    if (inComposerModal && testId !== "reply" && !inTweetActionBar) return;

    const isReplyIcon =
      testId === "reply" ||
      (inTweetActionBar && /\b(reply|balas|responder|répondre|antworten)\b|返信|回复|回覆|답글/i.test(aria));
    if (!isReplyIcon) return;

    // If pointerdown already captured this exact button click <1s ago, avoid wiping it if React detached postNode on click
    if (
      event?.type === "click" &&
      lastClickedReplySnapshot &&
      lastClickedReplySnapshot.sourceBtn === btn &&
      Date.now() - lastClickedReplySnapshot.at < 1000
    ) {
      return;
    }

    // Always clear any prior tweet snapshot BEFORE capturing the newly clicked tweet
    clearLastClickedReplySnapshot();

    const postNode =
      btn.closest?.('article[data-testid="tweet"], article, div[data-testid="tweet"], [data-testid="cellInnerDiv"]') ||
      (() => {
        let cur = btn.parentElement;
        for (let d = 0; cur && d < 8; d += 1, cur = cur.parentElement) {
          if (cur.tagName === "MAIN" || cur.tagName === "BODY" || cur.getAttribute?.("data-testid") === "primaryColumn") {
            break;
          }
          if (cur.querySelector?.('a[href^="/"]') && cleanText(cur.textContent || "").length > 24) {
            return cur;
          }
          if (modalLayer && cur === modalLayer) break;
        }
        return modalLayer &&
          modalLayer.querySelector?.('a[href^="/"], [data-testid="User-Name"], img[src*="pbs.twimg.com/"]')
          ? modalLayer
          : null;
      })();

    if (!postNode) return;
    const snapshot = extractDataFromArticle(postNode);
    if (
      snapshot &&
      (snapshot.tweetText ||
        snapshot.articleTitle ||
        snapshot.pollOptions ||
        snapshot.quotedText ||
        snapshot.cardSummary ||
        snapshot.imageAlt ||
        (snapshot.imageUrls && snapshot.imageUrls.length > 0))
    ) {
      lastClickedReplySnapshot = {
        data: snapshot,
        at: Date.now(),
        statusId: snapshot.statusId || "",
        sourceBtn: btn,
      };
    }
  } catch (e) {}
}

function extractReplyHandles(replyToStr) {
  const handles = new Set();
  const matches = String(replyToStr || "").match(/@[A-Za-z0-9_]{1,15}/g) || [];
  for (const m of matches) {
    handles.add(m.toLowerCase());
  }
  return handles;
}

function mergeModalWithSourceTweet(base, source) {
  if (!source) return base;
  if (!base) {
    return { ...source };
  }
  const baseImgs = Array.isArray(base.imageUrls) && base.imageUrls.length > 0;
  const mergedImages = baseImgs ? base.imageUrls : source.imageUrls || [];
  // allowShort=true so short valid tweets ("GM", "LOL", "Yes", "LFG") from [data-testid="tweetText"] are never wiped
  const baseCleanText = isNonBodyUiLine(base.tweetText || "", base.name, base.handle, true)
    ? ""
    : base.tweetText || "";

  const baseCode = (l) => {
    const c = String(l || "").trim().toLowerCase().split(/[-_]/)[0];
    return c === "in" ? "id" : c;
  };
  const baseLangBase = baseCode(base.tweetLang);
  const srcLangBase = baseCode(source.tweetLang);
  const origFromBase = baseCode(base.translatedFromLang || source.translatedFromLang);
  const srcIsForeignLang = Boolean(
    srcLangBase && srcLangBase !== "en" && !/^(und|zxx|qme|qht|qct|qam|art)$/.test(srcLangBase)
  );
  const srcIsNonLatin = NON_LATIN_SCRIPT_RE.test(source.tweetText || "");
  const baseIsNonLatin = NON_LATIN_SCRIPT_RE.test(baseCleanText);
  const baseAuto = Boolean(base.isAutoTranslated);
  const sourceAuto = Boolean(source.isAutoTranslated);
  const anyAutoTranslated = baseAuto || sourceAuto;

  // When X explicitly reports translatedFromLang and base is already in that original language while source is not,
  // base IS the original post and source is an auto-translation — never overwrite original base with translated source!
  const baseMatchesOrigLang = Boolean(origFromBase && baseLangBase === origFromBase);
  const srcMatchesOrigLang = Boolean(origFromBase && srcLangBase === origFromBase);
  const preferBaseOriginal = Boolean(baseCleanText && baseMatchesOrigLang && !srcMatchesOrigLang);

  // When X auto-translates a CJK/non-English post into longer English inside the Instant Reply Modal,
  // ALWAYS prefer the original source tweet text & original non-English tweetLang over the translated English modal text
  // (unless base is already proven to be the original post!).
  const preferSourceOriginal = Boolean(
    !preferBaseOriginal &&
      !(origFromBase === "en" && !baseIsNonLatin && (!baseLangBase || baseLangBase === "en")) &&
      (source.tweetText || srcIsForeignLang) &&
      ((srcMatchesOrigLang && !baseMatchesOrigLang) ||
        (baseAuto && !sourceAuto && Boolean(source.tweetText)) ||
        (!(sourceAuto && !baseAuto) &&
          ((srcIsForeignLang && (!baseLangBase || baseLangBase === "en")) ||
            (srcIsNonLatin && !baseIsNonLatin))))
  );

  const choseSourceText = Boolean(
    source.tweetText &&
      !preferBaseOriginal &&
      (preferSourceOriginal || !baseCleanText || source.tweetText.length > baseCleanText.length)
  );
  const bestText = choseSourceText ? source.tweetText : baseCleanText;

  const detectCoarseScript = (txt) => {
    const s = String(txt || "");
    if (!s) return "";
    if (/[\u3040-\u30ff\uff66-\uff9f]/.test(s)) return "ja";
    if (/[\uac00-\ud7af\u1100-\u11ff\u3130-\u318f]/.test(s)) return "ko";
    if (/[\u4e00-\u9fff\u3400-\u4dbf]/.test(s)) return "cjk";
    if (/[\u0400-\u04ff]/.test(s)) return "cyr";
    if (/[\u0600-\u06ff\u0750-\u077f]/.test(s)) return "ar";
    if (/[\u0e00-\u0e7f]/.test(s)) return "th";
    if (/[\u0900-\u097f]/.test(s)) return "hi";
    return /[A-Za-z\u00C0-\u024F]/.test(s) ? "latin" : "";
  };

  // Never stamp mismatched tweetLang (e.g. translated "ko"/"es"/"ja") across auto-translated or non-overlapping/cross-script texts!
  const normCmp = (s) =>
    typeof normalizeForCompare === "function"
      ? normalizeForCompare(s)
      : String(s || "").replace(/[\u200B-\u200D\uFEFF\s]+/g, "").toLowerCase();
  const stripTrailingEllipsis = (s) => String(s || "").replace(/(?:\.{2,}|…)+$/, "");
  const textsOverlap = (a, b) => {
    const ca = stripTrailingEllipsis(a);
    const cb = stripTrailingEllipsis(b);
    if (typeof normalizedTextsOverlap === "function") return normalizedTextsOverlap(ca, cb);
    if (!ca || !cb) return false;
    if (ca.length < 4 || cb.length < 4) return ca === cb;
    const len = Math.min(32, ca.length, cb.length);
    return cb.includes(ca.slice(0, len)) || ca.includes(cb.slice(0, len));
  };
  const srcScript = detectCoarseScript(source.tweetText || "");
  const baseScript = detectCoarseScript(baseCleanText);
  const scriptsCompatible = Boolean(!srcScript || !baseScript || srcScript === baseScript);
  const textsMatch = Boolean(
    !baseCleanText || !source.tweetText || textsOverlap(normCmp(baseCleanText), normCmp(source.tweetText))
  );
  const canShareLangAcrossSides = Boolean(!anyAutoTranslated && scriptsCompatible && textsMatch);
  const bestLang = preferSourceOriginal
    ? srcIsForeignLang
      ? source.tweetLang
      : canShareLangAcrossSides
        ? base.tweetLang || source.tweetLang || ""
        : source.tweetLang || ""
    : choseSourceText
      ? source.tweetLang || (canShareLangAcrossSides ? base.tweetLang || "" : "")
      : base.tweetLang || (canShareLangAcrossSides ? source.tweetLang || "" : "");

  return {
    ...base,
    name: base.name || source.name || "",
    handle: base.handle || source.handle || "",
    tweetText: bestText,
    // Preserve original post language & auto-translation metadata from the timeline tweet!
    tweetLang: bestLang,
    translatedFromLang: base.translatedFromLang || source.translatedFromLang || "",
    isAutoTranslated: anyAutoTranslated,
    isTruncated: Boolean(base.isTruncated || source.isTruncated),
    timestamp: base.timestamp || source.timestamp || "",
    timestampIso: base.timestampIso || source.timestampIso || "",
    statusId: base.statusId || source.statusId || "",
    articleTitle: base.articleTitle || source.articleTitle || "",
    pollOptions: base.pollOptions || source.pollOptions || "",
    quotedText: base.quotedText || source.quotedText || "",
    quotedLang: base.quotedLang || source.quotedLang || "",
    cardSummary: base.cardSummary || source.cardSummary || "",
    communityNote: base.communityNote || source.communityNote || "",
    imageAlt: base.imageAlt || source.imageAlt || "",
    imageUrls: mergedImages,
    mainImageCount: baseImgs ? base.mainImageCount : source.mainImageCount || mergedImages.length,
    mediaType: base.mediaType || source.mediaType || "",
  };
}

// X's Instant Reply Modal ([role="dialog"]) hides media/translation banners and on redesigned DOMs may omit testids.
// Match the modal back to (1) the exact clicked source tweet snapshot or (2) its underlying <article>/cell on the page!
// Loose body-text overlap between two normalized strings (short 1-3 char posts require exact equality)
function normalizedTextsOverlap(a, b, maxCmp = 32) {
  if (!a || !b) return false;
  if (a.length < 4 || b.length < 4) return a === b;
  const cmpLen = Math.min(maxCmp, a.length, b.length);
  return b.includes(a.slice(0, cmpLen)) || a.includes(b.slice(0, cmpLen));
}

function enrichModalFromUnderlyingTweet(extracted, dialog, composerReplyTo = "") {
  if (!dialog) return extracted;

  const replyHandles = extractReplyHandles(composerReplyTo || extracted?.replyTo || "");
  const firstReplyHandle = replyHandles.values().next().value || "";
  const explicitHandle = String(extracted?.handle || "").trim().toLowerCase();
  const targetHandle = explicitHandle || firstReplyHandle;
  const targetHandleMatches = (candidateHandle) => {
    const ch = String(candidateHandle || "").trim().toLowerCase();
    if (!ch) return false;
    if (explicitHandle) return ch === explicitHandle;
    if (replyHandles.size > 0) return replyHandles.has(ch);
    return false;
  };
  const cleanModalText =
    extracted?.tweetText && !isNonBodyUiLine(extracted.tweetText, extracted.name, extracted.handle, true)
      ? extracted.tweetText
      : "";
  const normModalText = normalizeForCompare(cleanModalText);
  const modalStatusId = String(extracted?.statusId || "").trim();

  const snapshotAgeMs = lastClickedReplySnapshot ? Date.now() - lastClickedReplySnapshot.at : Infinity;
  // A fresh click snapshot for a DIFFERENT tweet invalidates any prior snapshot bound to a reused modal container
  const hasFreshDifferentClickSnap = Boolean(
    lastClickedReplySnapshot &&
      snapshotAgeMs >= 0 &&
      snapshotAgeMs < 15000 &&
      lastClickedReplySnapshot.data &&
      lastClickedReplySnapshot.data !== modalBoundSnapshotMap.get(dialog)
  );
  if (hasFreshDifferentClickSnap) {
    modalBoundSnapshotMap.delete(dialog);
    modalBoundMetaMap.delete(dialog);
  }

  // Reuse a snapshot bound to THIS dialog (e.g. on Regenerate) ONLY after re-validating it: persistent "#layers > div"
  // wrappers and React-reused [role="dialog"] nodes can host a DIFFERENT tweet's modal later
  const boundSnap = modalBoundSnapshotMap.get(dialog);
  if (boundSnap) {
    const boundMeta = modalBoundMetaMap.get(dialog);
    const boundStatusId = String(boundSnap.statusId || "").trim();
    const boundHandle = String(boundSnap.handle || "").trim().toLowerCase();
    const normBoundText = normalizeForCompare(boundSnap.tweetText || "");
    let boundValid;
    if (modalStatusId && boundStatusId) {
      boundValid = modalStatusId === boundStatusId;
    } else if (targetHandle && boundHandle && !targetHandleMatches(boundHandle)) {
      boundValid = false;
    } else if (postTimestampsConflict(extracted, boundSnap)) {
      boundValid = false;
    } else {
      const handleOk = Boolean(targetHandle && boundHandle && targetHandleMatches(boundHandle));
      let textOk = true;
      if (normModalText && normBoundText && !normalizedTextsOverlap(normModalText, normBoundText)) {
        const sameAutoTranslatedModalText = Boolean(
          boundMeta &&
            boundMeta.snap === boundSnap &&
            boundMeta.normModalText &&
            boundMeta.normModalText === normModalText
        );
        textOk = Boolean(
          sameAutoTranslatedModalText ||
            (extracted?.isAutoTranslated && postTimestampsMatch(extracted, boundSnap))
        );
      } else if (normModalText && !normBoundText) {
        textOk = false;
      }
      boundValid = textOk && (handleOk || (normModalText && normalizedTextsOverlap(normModalText, normBoundText)));
    }
    if (boundValid) {
      return mergeModalWithSourceTweet(extracted, boundSnap);
    }
    modalBoundSnapshotMap.delete(dialog);
    modalBoundMetaMap.delete(dialog);
  }

  // 1. Check fresh click-captured source tweet snapshot (strict 15s handoff TTL + positive anchor required)
  if (lastClickedReplySnapshot && snapshotAgeMs >= 0 && snapshotAgeMs < 15000) {
    const snap = lastClickedReplySnapshot.data;
    const snapHandle = String(snap?.handle || "").trim().toLowerCase();
    const snapStatusId = String(snap?.statusId || lastClickedReplySnapshot.statusId || "").trim();
    const normSnapText = normalizeForCompare(snap?.tweetText || "");

    // An exact statusId match is authoritative; otherwise reject on different statusId, ISO timestamp, or non-empty handle
    const statusMatches = Boolean(modalStatusId && snapStatusId && modalStatusId === snapStatusId);
    const statusConflict = Boolean(modalStatusId && snapStatusId && modalStatusId !== snapStatusId);
    const timestampConflict = !statusMatches && postTimestampsConflict(extracted, snap);
    const handleConflict = !statusMatches && Boolean(targetHandle && snapHandle && !targetHandleMatches(snapHandle));

    if (!statusConflict && !timestampConflict && !handleConflict) {
      const handleExact = Boolean(targetHandle && snapHandle && targetHandleMatches(snapHandle));
      const textOverlap = normalizedTextsOverlap(normModalText, normSnapText);

      // Reject cross-tweet mismatches: modal has text (even 1-3 chars) while snapshot was image-only
      const modalHasTextSnapEmpty = normModalText.length > 0 && normSnapText.length === 0;

      let matched = false;
      if (statusMatches) {
        matched = true;
      } else if (handleExact) {
        if (normModalText.length > 0 && normSnapText.length > 0) {
          if (textOverlap) {
            matched = true;
          } else {
            // Allow fresh click-captured snapshot when X auto-translated the Instant Reply Modal across scripts/languages (zero literal substring overlap)
            const scriptDivergence =
              NON_LATIN_SCRIPT_RE.test(snap?.tweetText || "") !== NON_LATIN_SCRIPT_RE.test(cleanModalText);
            const autoTransSignal = Boolean(
              snap?.isAutoTranslated || extracted?.isAutoTranslated || scriptDivergence
            );
            const timestampExact = postTimestampsMatch(extracted, snap);
            if (autoTransSignal && (timestampExact || snapshotAgeMs < 4000)) {
              matched = true;
            }
          }
        } else if (!modalHasTextSnapEmpty) {
          // Modal has no text (stripped Instant Reply Popup / image/poll-only modal) + exact same handle + no conflicts
          matched = true;
        }
      } else if (!targetHandle && normModalText.length >= 12 && normSnapText.length >= 12 && textOverlap) {
        // Redesigned modal without handle, verified via strong body text overlap
        matched = true;
      }

      if (matched) {
        modalBoundSnapshotMap.set(dialog, snap);
        modalBoundMetaMap.set(dialog, { snap, normModalText });
        clearLastClickedReplySnapshot();
        return mergeModalWithSourceTweet(extracted, snap);
      }
    }
  }

  if (typeof document.querySelectorAll !== "function") {
    return extracted;
  }
  if (!targetHandle && normModalText.length < 12 && !modalStatusId) {
    return extracted;
  }

  // 2. Scan underlying timeline/status page behind the modal (supports both <article> and redesigned cellInnerDiv)
  const pageScope = document.querySelector('[data-testid="primaryColumn"], main') || document;
  let rawCandidates = [
    ...pageScope.querySelectorAll('article[data-testid="tweet"], article, div[data-testid="tweet"]'),
  ].filter((el) => !dialog.contains(el) && !el.closest?.('[data-testid="sidebarColumn"], aside'));

  if (rawCandidates.length === 0) {
    rawCandidates = [...pageScope.querySelectorAll('[data-testid="cellInnerDiv"]')].filter(
      (el) => !dialog.contains(el) && !el.closest?.('[data-testid="sidebarColumn"], aside')
    );
  }

  const pageArticles = filterTopLevelTweets(rawCandidates);
  const modalFirstImg = Array.isArray(extracted?.imageUrls) && extracted.imageUrls[0] ? extracted.imageUrls[0] : "";
  const modalPoll = String(extracted?.pollOptions || "").trim();
  const modalCard = String(extracted?.cardSummary || "").trim();
  const sameAuthorCandidates = [];

  for (const art of pageArticles) {
    const pageUser = parseUserBlock(art, findQuoteContainer(art));
    const pageHandle = String(pageUser.handle || "").trim().toLowerCase();
    if (targetHandle && pageHandle && !targetHandleMatches(pageHandle)) continue;

    const pageData = extractDataFromArticle(art);
    if (!pageData) continue;
    const finalPageHandle = String(pageData.handle || pageHandle || "").trim().toLowerCase();
    if (targetHandle && finalPageHandle && !targetHandleMatches(finalPageHandle)) continue;

    if (modalStatusId && pageData.statusId && modalStatusId !== pageData.statusId) continue;
    if (modalStatusId && pageData.statusId && modalStatusId === pageData.statusId) {
      return mergeModalWithSourceTweet(extracted, pageData);
    }

    const normPageText = normalizeForCompare(pageData.tweetText || "");
    if (normModalText.length > 0) {
      // When the modal has readable tweet text (even 1-3 chars like "gm"/"やばい"), NEVER match a textless or mismatched tweet
      if (normPageText.length > 0) {
        const isMatch =
          normModalText.length < 4 || normPageText.length < 4
            ? normModalText === normPageText
            : (() => {
                const cmpLen = Math.min(36, normModalText.length, normPageText.length);
                return (
                  normPageText.includes(normModalText.slice(0, cmpLen)) ||
                  normModalText.includes(normPageText.slice(0, cmpLen))
                );
              })();
        if (isMatch) {
          return mergeModalWithSourceTweet(extracted, pageData);
        }
      }
      continue;
    }

    if (targetHandle && targetHandleMatches(finalPageHandle)) {
      if (postTimestampsConflict(extracted, pageData)) continue;

      // Explicit non-text media/poll/card fingerprint match immediately identifies the exact tweet
      const imgMatch = Boolean(
        modalFirstImg && Array.isArray(pageData.imageUrls) && pageData.imageUrls.includes(modalFirstImg)
      );
      const pollMatch = Boolean(modalPoll && pageData.pollOptions && pageData.pollOptions === modalPoll);
      const cardMatch = Boolean(modalCard && pageData.cardSummary && pageData.cardSummary === modalCard);
      if (imgMatch || pollMatch || cardMatch) {
        return mergeModalWithSourceTweet(extracted, pageData);
      }

      sameAuthorCandidates.push(pageData);
    }
  }

  // Only merge a handle-only match when there is strictly ONE unambiguous matching tweet by that author on the page
  if (sameAuthorCandidates.length === 1) {
    return mergeModalWithSourceTweet(extracted, sameAuthorCandidates[0]);
  }

  return extracted;
}

function hasReadablePostContent(ctx) {
  return Boolean(
    ctx &&
      (ctx.tweetText ||
        ctx.articleTitle ||
        ctx.pollOptions ||
        ctx.quotedText ||
        ctx.cardSummary ||
        ctx.imageAlt ||
        (Array.isArray(ctx.imageUrls) && ctx.imageUrls.length > 0))
  );
}

function resolveClosestModalPostScope(root, excluder, replyBox) {
  if (!root || !replyBox || typeof root.querySelectorAll !== "function") return root;
  const userBlocks = [...root.querySelectorAll('[data-testid="User-Name"]')].filter(
    (el) => !matchesExclude(el, excluder) && isNodeAboveBox(el, replyBox)
  );
  if (userBlocks.length <= 1) return root;
  const boxRect = replyBox.getBoundingClientRect?.();
  const hasLiveBox = Boolean(boxRect && boxRect.width > 0 && boxRect.height > 0);
  let chosenUser = userBlocks[userBlocks.length - 1];
  if (hasLiveBox) {
    let bestDist = Infinity;
    for (const u of userBlocks) {
      const r = u.getBoundingClientRect?.();
      if (r && r.width > 0 && r.height > 0) {
        const dist = boxRect.top - r.bottom;
        if (dist >= -28 && dist <= bestDist) {
          bestDist = dist;
          chosenUser = u;
        }
      }
    }
  }
  let cur = chosenUser.parentElement;
  let best = chosenUser;
  while (cur && cur !== root && !cur.contains(replyBox)) {
    const otherUsers = [...cur.querySelectorAll('[data-testid="User-Name"]')].filter(
      (u) => u !== chosenUser && !matchesExclude(u, excluder)
    );
    if (otherUsers.length > 0) break;
    best = cur;
    cur = cur.parentElement;
  }
  return best;
}

// Identity-only context for a modal post whose body/media X stripped (never sent on its own — only used for matching)
function buildModalIdentityStub(node, excluder, replyTo = "", replyBox = null) {
  if (!node || typeof node.querySelectorAll !== "function") return null;
  const targetNode = resolveClosestModalPostScope(node, excluder, replyBox);
  const innerQuote = findQuoteContainer(targetNode, excluder);
  const stubExclude = innerQuote
    ? (el) => Boolean(innerQuote.contains(el) || matchesExclude(el, excluder))
    : excluder;
  const { name, handle } = parseUserBlock(targetNode, stubExclude);
  const statusId = extractPostStatusId(targetNode, stubExclude);
  if (!handle && !statusId) return null;
  return {
    name: name || "",
    handle: handle || "",
    tweetText: "",
    tweetLang: "",
    translatedFromLang: "",
    isAutoTranslated: false,
    isTruncated: false,
    timestamp: extractPostTimestamp(targetNode, stubExclude),
    timestampIso: extractPostTimestampIso(targetNode, stubExclude),
    statusId,
    articleTitle: "",
    pollOptions: "",
    quotedText: "",
    quotedLang: "",
    cardSummary: "",
    communityNote: "",
    imageAlt: "",
    imageUrls: [],
    mainImageCount: 0,
    mediaType: "",
    replyTo: replyTo || "",
    composerMode: "reply",
    parentContext: "",
    selfThreadContinuation: "",
    topReplies: "",
  };
}

function getPostContext(replyBox) {
  const emptyContext = {
    name: "",
    handle: "",
    tweetText: "",
    tweetLang: "",
    translatedFromLang: "",
    isAutoTranslated: false,
    isTruncated: false,
    timestamp: "",
    timestampIso: "",
    statusId: "",
    articleTitle: "",
    pollOptions: "",
    quotedText: "",
    quotedLang: "",
    cardSummary: "",
    communityNote: "",
    imageAlt: "",
    imageUrls: [],
    mainImageCount: 0,
    mediaType: "",
    replyTo: "",
    composerMode: "reply",
    parentContext: "",
    selfThreadContinuation: "",
    topReplies: "",
  };

  const composerReplyTo = extractComposerReplyTo(replyBox);

  // 1. Modal Dialog / Instant Reply Popup (Reply / Quote Tweet / Thread Reply)
  const dialog = findActiveModalForBox(replyBox);
  if (dialog) {
    const modalComposerWrap = findComposerScope(replyBox, dialog);
    const modalReplyTo = composerReplyTo || extractClosestReplyToAboveBox(dialog, replyBox, modalComposerWrap);
    const mode = detectComposerMode(replyBox, dialog, modalReplyTo);

    // Blank /compose/post or /compose/tweet modal (no replied post, no quote card) — never leak a stale snapshot
    if (mode === "post") {
      return { ...emptyContext, composerMode: "post" };
    }

    const modalExcluder = buildModalComposerExcluder(replyBox, modalComposerWrap, mode);

    const articles =
      mode === "quote"
        ? []
        : filterTopLevelTweets([
            ...dialog.querySelectorAll('article[data-testid="tweet"], article, div[data-testid="tweet"]'),
          ]);
    if (articles.length > 0) {
      const boxRect = replyBox.getBoundingClientRect();
      let chosenIdx = articles.length - 1;
      let bestDist = Infinity;

      for (let i = 0; i < articles.length; i++) {
        const rect = articles[i].getBoundingClientRect();
        const dist = boxRect.top - rect.bottom;
        if (dist >= -40 && dist < bestDist) {
          bestDist = dist;
          chosenIdx = i;
        }
      }

      let extracted = enrichIfTextMissing(
        extractDataFromArticle(articles[chosenIdx], modalExcluder),
        replyBox,
        modalReplyTo
      );
      if (extracted) {
        if (mode === "reply") {
          extracted = enrichModalFromUnderlyingTweet(extracted, dialog, modalReplyTo);
        }
        if (mode !== "quote" && !extracted.replyTo && modalReplyTo) extracted.replyTo = modalReplyTo;
        extracted.composerMode = mode;
        if (chosenIdx > 0) {
          extracted.parentContext = buildParentThreadSummary(articles.slice(0, chosenIdx));
        }
        return extracted;
      }

      // Stripped Instant Reply Modal (image/video-only post rendered WITHOUT its media): keep the identity
      // (handle / statusId / timestamp) so the click snapshot or underlying page tweet can still be matched
      if (mode === "reply") {
        const stub = buildModalIdentityStub(articles[chosenIdx], modalExcluder, modalReplyTo);
        if (stub) {
          const recovered = enrichModalFromUnderlyingTweet(stub, dialog, modalReplyTo);
          if (recovered && recovered !== stub && hasReadablePostContent(recovered)) {
            if (!recovered.replyTo && modalReplyTo) recovered.replyTo = modalReplyTo;
            recovered.composerMode = mode;
            if (chosenIdx > 0) {
              recovered.parentContext = buildParentThreadSummary(articles.slice(0, chosenIdx));
            }
            return recovered;
          }
        }
      }
    }

    let dialogFallback = enrichIfTextMissing(
      extractContextFromDialogNonArticle(dialog, replyBox, modalReplyTo),
      replyBox,
      modalReplyTo
    );
    if (dialogFallback) {
      if (mode === "reply") {
        dialogFallback = enrichModalFromUnderlyingTweet(dialogFallback, dialog, modalReplyTo);
      }
      if (mode !== "quote" && !dialogFallback.replyTo && modalReplyTo) dialogFallback.replyTo = modalReplyTo;
      dialogFallback.composerMode = mode;
      return dialogFallback;
    }

    let visibleDialog = contextFromVisibleComposer(replyBox, modalReplyTo);
    if (mode === "reply" && (visibleDialog || modalReplyTo)) {
      visibleDialog = enrichModalFromUnderlyingTweet(visibleDialog, dialog, modalReplyTo);
    }
    if (mode === "reply" && !visibleDialog) {
      // Non-article stripped modal: recover via identity stub (handle/statusId/time) even without a "Replying to" banner
      const stub = buildModalIdentityStub(dialog, modalExcluder, modalReplyTo, replyBox);
      if (stub) {
        const recovered = enrichModalFromUnderlyingTweet(stub, dialog, modalReplyTo);
        if (recovered && recovered !== stub && hasReadablePostContent(recovered)) visibleDialog = recovered;
      }
    }
    if (visibleDialog) {
      if (mode !== "quote" && !visibleDialog.replyTo && modalReplyTo) visibleDialog.replyTo = modalReplyTo;
      visibleDialog.composerMode = mode;
      return visibleDialog;
    }
    return emptyContext;
  }

  // 2. Reply box directly inside <article> (exclude replyBox & its composer chrome so draft text never leaks into extraction)
  const ownArticle = replyBox.closest('article, div[data-testid="tweet"]');
  if (ownArticle) {
    const ownComposerWrap = findComposerScope(replyBox, ownArticle);
    const ownExcluder = (el) =>
      Boolean(
        el &&
          (el === replyBox ||
            replyBox.contains(el) ||
            matchesExclude(el, ownComposerWrap) ||
            el.closest?.(MODAL_COMPOSER_CHROME_SEL))
      );
    const extracted = enrichIfTextMissing(
      extractDataFromArticle(ownArticle, ownExcluder),
      replyBox,
      composerReplyTo
    );
    if (extracted) {
      if (!extracted.replyTo && composerReplyTo) extracted.replyTo = composerReplyTo;
      return extracted;
    }
  }

  // 3. Status detail page (/status/<id>) — prioritize the primary focal tweet inside primaryColumn/main
  const mainScope = document.querySelector('[data-testid="primaryColumn"], main') || document;
  const allTweets = filterTopLevelTweets(
    [
      ...mainScope.querySelectorAll('article[data-testid="tweet"], article, div[data-testid="tweet"]'),
    ].filter((el) => !el.closest?.('[data-testid="sidebarColumn"], aside'))
  );

  const boxRect = replyBox.getBoundingClientRect();
  const replyHandles = extractReplyHandles(composerReplyTo);

  const statusMatch = location.pathname.match(/\/status\/(\d+)/);
  if (statusMatch) {
    const statusId = statusMatch[1];
    const mainFocalTweet =
      mainScope.querySelector('article[tabindex="-1"]') ||
      allTweets.find((art) => Boolean(art.querySelector(`a[href*="/status/${statusId}"] time`))) ||
      allTweets.find((art) => Boolean(art.querySelector(`a[href*="/status/${statusId}"]`)));
    if (mainFocalTweet) {
      const focalRect = mainFocalTweet.getBoundingClientRect();
      const focalAboveComposer = focalRect.bottom <= boxRect.top + 120;
      const focalUser = parseUserBlock(mainFocalTweet, findQuoteContainer(mainFocalTweet));
      const handleMatchesFocal =
        replyHandles.size === 0 ||
        !focalUser.handle ||
        replyHandles.has(focalUser.handle.toLowerCase()) ||
        boxRect.top - focalRect.bottom <= 220;

      if (focalAboveComposer && handleMatchesFocal) {
        const extracted = enrichIfTextMissing(
          extractDataFromArticle(mainFocalTweet),
          replyBox,
          composerReplyTo
        );
        if (extracted) {
          if (!extracted.replyTo && composerReplyTo) extracted.replyTo = composerReplyTo;
          const focalIdx = allTweets.indexOf(mainFocalTweet);
          if (focalIdx > 0) {
            extracted.parentContext = buildParentThreadSummary(allTweets.slice(0, focalIdx));
          }
          if (focalIdx >= 0 && focalIdx < allTweets.length - 1) {
            const afterFocal = allTweets.slice(focalIdx + 1);
            let consumed = 0;
            if (extracted.handle) {
              const selfThread = buildSelfThreadContinuation(afterFocal, extracted.handle);
              extracted.selfThreadContinuation = selfThread.text;
              consumed = selfThread.consumedCount;
            }
            extracted.topReplies = buildTopRepliesSummary(afterFocal, extracted.handle, consumed);
          }
          return extracted;
        }
      }
    }
  }

  // 4. Fallback: nearest tweet directly above the reply composer (bounded within 900px to cover tall image posts)
  let bestIdx = -1;
  let bestScore = Infinity;

  for (let i = 0; i < allTweets.length; i++) {
    const rect = allTweets[i].getBoundingClientRect();
    const dist = boxRect.top - rect.bottom;
    if (dist < -80 || dist > 900) continue;
    let score = Math.max(0, dist);
    if (replyHandles.size > 0) {
      const user = parseUserBlock(allTweets[i], findQuoteContainer(allTweets[i]));
      if (user.handle && replyHandles.has(user.handle.toLowerCase())) {
        score -= 300;
      }
    }
    if (score < bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }

  if (bestIdx >= 0) {
    const extracted = enrichIfTextMissing(
      extractDataFromArticle(allTweets[bestIdx]),
      replyBox,
      composerReplyTo
    );
    if (extracted) {
      if (!extracted.replyTo && composerReplyTo) extracted.replyTo = composerReplyTo;
      if (bestIdx > 0) {
        extracted.parentContext = buildParentThreadSummary(allTweets.slice(0, bestIdx));
      }
      return extracted;
    }
  }

  // Do not hallucinate a reply from the top-of-feed "What's happening?" new-post composer
  if (!composerReplyTo && /^\/(home|compose\/post|compose\/tweet)?$/i.test(location.pathname)) {
    return emptyContext;
  }

  return contextFromVisibleComposer(replyBox, composerReplyTo) || emptyContext;
}

// ═══════════════════════════════════════════════════════════════
// Mount Container, Quick Angle Mini-Menu & Zero-Reflow Injection
// ═══════════════════════════════════════════════════════════════
let repositionRafId = null;

function getActiveDialogs() {
  const candidates = document.querySelectorAll('[role="dialog"][aria-modal="true"], dialog[open]');
  const active = [];
  for (const el of candidates) {
    if (!el.isConnected) continue;
    if (el.closest?.('[data-testid="DMDrawer"], [data-testid="HoverCard"]')) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width > 120 && rect.height > 120) {
      active.push(el);
    }
  }
  return active;
}

function getOverlayHost(anchor) {
  // Native <dialog open> renders in the browser Top Layer above body overlays
  const nativeDialog = anchor?.closest?.("dialog[open]");
  if (nativeDialog) {
    let dialogHost = nativeDialog.querySelector(":scope > .x-ai-reply-overlay-host");
    if (dialogHost && dialogHost.isConnected) return dialogHost;
    dialogHost = document.createElement("div");
    dialogHost.className = "x-ai-reply-overlay-host";
    dialogHost.setAttribute("data-translate", "no");
    nativeDialog.appendChild(dialogHost);
    return dialogHost;
  }

  let host = document.getElementById("x-ai-reply-overlay");
  if (host && host.isConnected) return host;

  host = document.createElement("div");
  host.id = "x-ai-reply-overlay";
  host.className = "x-ai-reply-overlay-host";
  host.setAttribute("data-translate", "no");
  (document.body || document.documentElement).appendChild(host);
  return host;
}

function resolveLiveComposerForGroup(group) {
  if (!group) return null;
  const currentBox = group.__xAiBox;
  if (currentBox && currentBox.isConnected) return currentBox;
  const anchor = group.__xAiAnchor;
  if (anchor && anchor.isConnected) {
    const freshBox = findEditorNear(anchor);
    if (freshBox && freshBox.isConnected) {
      if (currentBox && currentBox !== freshBox) {
        const prevGenerated = lastGeneratedByBox.get(currentBox);
        if (prevGenerated && !lastGeneratedByBox.has(freshBox)) {
          lastGeneratedByBox.set(freshBox, prevGenerated);
        }
        boxButtonMap.delete(currentBox);
      }
      group.__xAiBox = freshBox;
      const btn = group.querySelector(".x-ai-reply-button");
      if (btn) boxButtonMap.set(freshBox, btn);
      return freshBox;
    }
  }
  return null;
}

function positionReplyGroup(group, box, openDialogs = null) {
  const anchor = group?.__xAiAnchor && group.__xAiAnchor.isConnected ? group.__xAiAnchor : box;
  if (!group || !anchor || !anchor.isConnected) return;

  const dialogs = openDialogs || getActiveDialogs();
  if (dialogs.length > 0) {
    // Only keep buttons inside the TOP-MOST active dialog so stacked modals (GIF picker, Schedule, Discard) are never pierced
    const topDialog = dialogs[dialogs.length - 1];
    if (!topDialog.contains(anchor)) {
      if (group.style.display !== "none") {
        group.style.display = "none";
      }
      delete group.dataset.open;
      return;
    }
  }

  // Ensure group is in the right host (e.g., if dialog became inert or top-layer)
  const expectedHost = getOverlayHost(anchor);
  if (group.parentElement !== expectedHost) {
    expectedHost.appendChild(group);
  }

  const rect = anchor.getBoundingClientRect();
  if (rect.width < 8 || rect.height < 8 || rect.bottom < 0 || rect.top > window.innerHeight) {
    if (group.style.display !== "none") {
      group.style.display = "none";
    }
    delete group.dataset.open;
    return;
  }

  if (group.style.display !== "inline-flex") {
    group.style.display = "inline-flex";
  }

  const width = group.offsetWidth || 108;
  const height = group.offsetHeight || 28;
  const viewportLeft = Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8));
  const viewportTop = Math.max(8, rect.top - height - 8);

  // Account for any transformed/top-layer containing block offset
  const hostRect = expectedHost.getBoundingClientRect();
  const roundedLeft = Math.round(viewportLeft - hostRect.left);
  const roundedTop = Math.round(viewportTop - hostRect.top);

  const isInteractive = group.dataset.open === "true" || group.matches(":hover");
  const lastPos = group.__xAiLastPos;

  // Freeze micro-shifts while user is hovering or clicking so click events never cancel
  if (isInteractive && lastPos) {
    const dx = Math.abs(roundedLeft - lastPos.left);
    const dy = Math.abs(roundedTop - lastPos.top);
    if (dx <= 6 && dy <= 6) {
      return;
    }
  }

  if (!lastPos || lastPos.left !== roundedLeft || lastPos.top !== roundedTop) {
    group.style.left = `${roundedLeft}px`;
    group.style.top = `${roundedTop}px`;
    group.__xAiLastPos = { left: roundedLeft, top: roundedTop };
  }

  if (!isInteractive) {
    // Flip angle bar below button if too close to top of viewport
    const nextPlacement = viewportTop < 52 ? "bottom" : "top";
    if (group.dataset.placement !== nextPlacement) {
      group.dataset.placement = nextPlacement;
    }
    // Align angle bar to left edge if too close to left of viewport
    const nextAlign = viewportLeft + width < 270 ? "left" : "right";
    if (group.dataset.align !== nextAlign) {
      group.dataset.align = nextAlign;
    }
  }
}

function repositionMountedGroups() {
  if (mountedGroups.size === 0) return;
  const openDialogs = getActiveDialogs();
  for (const group of mountedGroups) {
    if (!group.isConnected) continue;
    const liveBox = resolveLiveComposerForGroup(group);
    const anchor = group.__xAiAnchor;
    if (!anchor || !anchor.isConnected) continue;
    positionReplyGroup(group, liveBox || anchor, openDialogs);
  }
}

function scheduleReposition() {
  if (isInsertingText || repositionRafId) return;
  if (typeof requestAnimationFrame === "function" && !document.hidden) {
    repositionRafId = requestAnimationFrame(() => {
      repositionRafId = null;
      if (!isInsertingText) repositionMountedGroups();
    });
  } else {
    repositionMountedGroups();
  }
}

function shouldInjectForBox(box) {
  if (!box || !box.isConnected) return false;
  if (isDmOrNonReplySurface(box) || isGrokSurface(box)) return false;
  const isPlaceholderMatch = isPlaceholderDiscoveredBox(box);
  if (!isComposerBox(box) && !isPlaceholderMatch) return false;
  if (isPlaceholderMatch) return true;
  const label = `${box.getAttribute("aria-label") || ""} ${box.getAttribute("data-placeholder") || ""} ${box.textContent || ""}`;
  if (/post your reply|reply|quote|what.?s happening/i.test(label)) return true;
  if (box.closest('[role="dialog"], article, [data-testid="primaryColumn"], [data-testid="cellInnerDiv"]')) {
    return true;
  }
  return /\/status\/\d+|^\/(home|compose\/post|compose\/tweet)?$/.test(location.pathname);
}

function setButtonVisualState(btn, state, langCode = "") {
  if (!btn) return;
  const group = btn.closest?.(".x-ai-reply-group");
  if (state === "loading") {
    btn.dataset.loading = "true";
    delete btn.dataset.state;
    if (group) group.dataset.busy = "true";
    btn.innerHTML = `${SPINNER_SVG}<span>Thinking…</span>`;
  } else if (state === "done") {
    delete btn.dataset.loading;
    btn.dataset.state = "done";
    if (group) delete group.dataset.busy;
    const shortLang =
      langCode && langCode !== "same"
        ? ` · ${String(langCode).split("-")[0].toUpperCase()}`
        : "";
    btn.innerHTML = `${CHECK_SVG}<span>Done${shortLang}</span>`;
  } else {
    delete btn.dataset.loading;
    delete btn.dataset.state;
    if (group) delete group.dataset.busy;
    btn.innerHTML = `${SPARKLE_SVG}<span>AI Reply</span>`;
  }
}

function hasAnyVisibleModalDialog() {
  const candidates = document.querySelectorAll('[role="dialog"], dialog[open]');
  for (const el of candidates) {
    if (!el.isConnected) continue;
    if (el.closest?.('[data-testid="DMDrawer"], [data-testid="HoverCard"], [data-testid="Dropdown"]')) {
      continue;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width > 120 && rect.height > 120) return true;
  }
  return false;
}

function cleanupOrphanButtons() {
  const hasOpenDialogNow = hasAnyVisibleModalDialog();
  if (hadOpenDialogLastCheck && !hasOpenDialogNow) {
    clearLastClickedReplySnapshot();
  }
  hadOpenDialogLastCheck = hasOpenDialogNow;

  for (const group of mountedGroups) {
    const box = group.__xAiBox;
    const anchor = group.__xAiAnchor;
    const groupBtn = group.querySelector?.(".x-ai-reply-button") || null;
    const safeDeleteMap = (k) => {
      if (!k) return;
      if (!groupBtn || boxButtonMap.get(k) === groupBtn) {
        boxButtonMap.delete(k);
      }
    };
    if (!group.isConnected || !anchor || !anchor.isConnected) {
      if (typeof group.__xAiClearMenuTimer === "function") group.__xAiClearMenuTimer();
      group.remove();
      mountedGroups.delete(group);
      safeDeleteMap(box);
      safeDeleteMap(anchor);
      continue;
    }
    // If React replaced the editor while keeping the submit button, re-bind the live editor
    if (!box || !box.isConnected) {
      const freshBox = resolveLiveComposerForGroup(group);
      if (!freshBox) {
        if (typeof group.__xAiClearMenuTimer === "function") group.__xAiClearMenuTimer();
        group.remove();
        mountedGroups.delete(group);
        safeDeleteMap(box);
        safeDeleteMap(anchor);
      }
    }
  }
}

const QUICK_ANGLES = [
  { id: "agree", label: "👍 Agree", title: "Co-sign / agree with one concrete reason" },
  { id: "ask", label: "🤔 Ask", title: "Ask a sharp, curious follow-up question" },
  { id: "counter", label: "⚡ Counter", title: "Offer a calm skeptical / contrarian angle" },
  { id: "witty", label: "😎 Witty", title: "Drop a dry, effortless witty observation" },
];

function isSubmitButton(el) {
  if (!el || el.nodeType !== 1) return false;
  if (
    isDmOrNonReplySurface(el) ||
    isGrokSurface(el) ||
    el.closest?.('nav, [role="navigation"], [role="banner"]')
  ) {
    return false;
  }
  const testId = el.getAttribute("data-testid") || "";
  if (/SideNav/i.test(testId) || testId === "reply" || /^dmComposer/i.test(testId)) return false;
  if (/tweetButton/i.test(testId)) return true;
  // Ignore action-bar buttons inside a tweet article unless it's an explicit tweetButton
  if (el.closest?.('article [role="group"]')) return false;
  // Use textContent/aria-label instead of innerText to avoid forced layout reflows
  const label = (el.getAttribute("aria-label") || el.textContent || "").replace(/\s+/g, " ").trim();
  if (
    !/^(reply|post|quote|balas|posting|kutip|返信|ポスト|回复|回覆|发帖|답글|게시하기|responder|répondre|antworten)$/i.test(
      label
    )
  ) {
    return false;
  }
  const rect = el.getBoundingClientRect();
  return rect.width >= 36 && rect.width <= 180 && rect.height >= 24 && rect.height <= 64;
}

function findReplyActionButtons(root) {
  if (/^\/messages(\/|$)/i.test(location.pathname) || isGrokChatRoute()) return [];
  const scope = root && (root.querySelectorAll || root instanceof ShadowRoot) ? root : document;
  if (!hasAnyComposerHintInDom(scope)) return [];

  // Fast path: match X's explicit tweet/reply submit testids without scanning every button on the page
  const fastNodes = queryDeep(
    scope,
    '[data-testid="tweetButtonInline"], [data-testid="tweetButton"], [data-testid^="tweetButton"]'
  );
  const hits = [];
  const seen = new Set();
  for (const node of fastNodes) {
    if (!isSubmitButton(node) || seen.has(node)) continue;
    const nested = node.parentElement?.closest?.("button, [role='button']");
    if (nested && isSubmitButton(nested)) continue;
    seen.add(node);
    hits.push(node);
  }
  if (hits.length > 0) return hits;

  // Fallback path only if explicit testids are absent and an editable composer actually exists
  const fallbackNodes = queryDeep(scope, 'button, [role="button"]');
  for (const node of fallbackNodes) {
    if (!isSubmitButton(node) || seen.has(node)) continue;
    const nested = node.parentElement?.closest?.("button, [role='button']");
    if (nested && isSubmitButton(nested)) continue;
    seen.add(node);
    hits.push(node);
  }
  return hits;
}

function findEditorNear(anchor) {
  if (!anchor) return null;
  let node = anchor.parentElement;
  for (let depth = 0; node && depth < 9; depth += 1, node = node.parentElement) {
    // Stop climbing before crossing into page-wide containers so we never bind to an unrelated composer
    const tag = node.tagName;
    if (
      tag === "BODY" ||
      tag === "HTML" ||
      tag === "MAIN" ||
      tag === "SECTION" ||
      node.getAttribute?.("data-testid") === "primaryColumn" ||
      node.getAttribute?.("role") === "region"
    ) {
      break;
    }

    const direct = node.querySelector?.(
      `${COMPOSER_SELECTOR}, [data-testid^="tweetTextarea"] [contenteditable="true"], [data-testid*="tweetTextarea"] [contenteditable]`
    );
    if (direct && isComposerBox(direct)) return direct;

    const editable = node.querySelector?.(
      '[contenteditable="true"], [contenteditable="plaintext-only"], textarea'
    );
    if (editable && !isDmOrNonReplySurface(editable) && !isGrokSurface(editable)) {
      if (
        isComposerBox(editable) ||
        isPlaceholderDiscoveredBox(editable) ||
        (isEligiblePlaceholderEditable(editable) && findComposerFromPlaceholder(node).includes(editable))
      ) {
        return editable;
      }
    }

    // Stop after inspecting the immediate dialog, article, or tweet cell boundary
    if (
      tag === "ARTICLE" ||
      tag === "DIALOG" ||
      node.getAttribute?.("role") === "dialog" ||
      node.getAttribute?.("data-testid") === "cellInnerDiv"
    ) {
      break;
    }
  }
  // Only return anchor if it is itself a valid composer element, otherwise null
  if (isComposerBox(anchor) || isPlaceholderDiscoveredBox(anchor)) return anchor;
  return null;
}

function insertButtonIntoReplyBoxes(options = {}) {
  const allowPlaceholderWalk = options.allowPlaceholderWalk !== false;
  cleanupOrphanButtons();

  const anchors = findReplyActionButtons(document);
  const anchorTargets = anchors
    .map((anchor) => ({ box: findEditorNear(anchor), anchor }))
    .filter((t) => Boolean(t.box));
  const coveredBoxes = new Set(anchorTargets.map((t) => t.box));

  // Always check for composers not covered by a matched submit button anchor (fixes suppressed fallback discovery)
  const extraBoxes = queryComposerBoxes(document, allowPlaceholderWalk).filter(
    (box) => !coveredBoxes.has(box)
  );
  // Clear dirty flag ONLY when placeholder walk actually ran (never drop pending mutations for bare placeholder composers)
  if (allowPlaceholderWalk) {
    domDirtySinceLastScan = false;
  }
  const targets = [
    ...anchorTargets,
    ...extraBoxes.map((box) => ({ box, anchor: null })),
  ];
  if (targets.length === 0) return;

  injectStyles();

  const openDialogs = getActiveDialogs();
  // Phase 1: Batch DOM reads & upgrade late-mounting anchors in-place (prevents duplicate buttons on same composer)
  const pendingMounts = [];
  const seenKeys = new Set();
  const seenBoxes = new Set();

  for (const target of targets) {
    const box = target.box;
    const anchor = target.anchor;
    if (anchor && !box) continue;
    const key = anchor || box;
    if (!key || seenKeys.has(key) || (box && seenBoxes.has(box))) continue;

    const existingAnchorBtn = anchor ? boxButtonMap.get(anchor) : null;
    if (existingAnchorBtn && existingAnchorBtn.isConnected) {
      seenKeys.add(key);
      if (box) seenBoxes.add(box);
      continue;
    }

    const existingBoxBtn = box ? boxButtonMap.get(box) : null;
    if (existingBoxBtn && existingBoxBtn.isConnected) {
      // Upgrade an existing fallback group (mounted when box appeared before anchor) in-place instead of duplicating
      if (anchor) {
        const existingGroup = existingBoxBtn.closest?.(".x-ai-reply-group");
        if (existingGroup) {
          existingGroup.__xAiAnchor = anchor;
          boxButtonMap.set(anchor, existingBoxBtn);
          positionReplyGroup(existingGroup, box, openDialogs);
        }
      }
      seenKeys.add(key);
      if (box) seenBoxes.add(box);
      continue;
    }

    if (box && !shouldInjectForBox(box) && !anchor) continue;
    seenKeys.add(key);
    if (box) seenBoxes.add(box);
    pendingMounts.push({ box: box || anchor, anchor });
  }

  if (pendingMounts.length === 0) return;

  // Phase 2: Batch DOM writes
  for (let i = 0; i < pendingMounts.length; i++) {
    const { box, anchor } = pendingMounts[i];

    const group = document.createElement("div");
    group.className = "x-ai-reply-group";
    group.setAttribute("data-translate", "no");

    const angleBar = document.createElement("div");
    angleBar.className = "x-ai-angle-bar";

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "x-ai-reply-button";
    btn.title = "Generate AI Reply (Alt+R) · Hover for quick reaction angles";
    btn.setAttribute("data-translate", "no");
    setButtonVisualState(btn, "idle");

    let closeMenuTimer = null;
    const clearMenuTimer = () => {
      if (closeMenuTimer) {
        clearTimeout(closeMenuTimer);
        closeMenuTimer = null;
      }
    };
    group.__xAiClearMenuTimer = clearMenuTimer;
    const openAngleMenu = () => {
      clearMenuTimer();
      if (btn.dataset.loading === "true") return;
      group.dataset.open = "true";
    };
    const scheduleCloseAngleMenu = () => {
      clearMenuTimer();
      closeMenuTimer = setTimeout(() => {
        closeMenuTimer = null;
        delete group.dataset.open;
      }, 180);
    };

    const triggerGeneration = (selectedAngle) => {
      clearMenuTimer();
      delete group.dataset.open;
      if (btn.dataset.loading === "true") return;
      const liveBox = resolveLiveComposerForGroup(group) || box;
      if (!liveBox || !liveBox.isConnected) {
        showToast("Reply editor was refreshed. Please click AI Reply again.", {
          type: "warn",
          duration: 3000,
        });
        return;
      }
      generateText(liveBox, btn, liveBox.parentElement, selectedAngle);
    };

    const blockFocusSteal = (e) => {
      e.preventDefault();
      e.stopPropagation();
    };

    for (const item of QUICK_ANGLES) {
      const pill = document.createElement("button");
      pill.type = "button";
      pill.className = "x-ai-angle-pill";
      pill.textContent = item.label;
      pill.title = item.title;
      pill.dataset.angle = item.id;
      pill.addEventListener("pointerdown", blockFocusSteal);
      pill.addEventListener("mousedown", blockFocusSteal);
      pill.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        triggerGeneration(item.id);
      });
      angleBar.appendChild(pill);
    }

    btn.addEventListener("pointerdown", blockFocusSteal);
    btn.addEventListener("mousedown", blockFocusSteal);
    btn.addEventListener("mouseenter", openAngleMenu);
    btn.addEventListener("focus", openAngleMenu);
    angleBar.addEventListener("mouseenter", openAngleMenu);
    group.addEventListener("mouseenter", openAngleMenu);
    group.addEventListener("mouseleave", scheduleCloseAngleMenu);
    group.addEventListener("focusout", (e) => {
      if (!e.relatedTarget || !group.contains(e.relatedTarget)) {
        scheduleCloseAngleMenu();
      }
    });

    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      triggerGeneration("auto");
    });

    group.appendChild(angleBar);
    group.appendChild(btn);
    group.__xAiBox = box;
    group.__xAiAnchor = anchor || box;
    getOverlayHost(anchor || box).appendChild(group);
    group.style.position = "fixed";
    group.style.zIndex = "2147483646";
    positionReplyGroup(group, box, openDialogs);

    boxButtonMap.set(anchor || box, btn);
    if (box && box !== anchor) boxButtonMap.set(box, btn);
    mountedGroups.add(group);
  }
}

// ═══════════════════════════════════════════════════════════════
// Reply Sanitizer & Non-Blocking Translation Preview
// ═══════════════════════════════════════════════════════════════
function dedupeRepeatedText(text) {
  const s = String(text || "").trim();
  if (s.length < 8) return s;

  if (s.length % 2 === 0) {
    const half = s.length / 2;
    const first = s.slice(0, half);
    const second = s.slice(half);
    if (first.toLowerCase() === second.toLowerCase()) {
      return first.trim();
    }
  }

  const repeatedMatch = s.match(/^(.{4,}?)(?:[\s.!?,;—。！？、-]+)\1$/i);
  if (repeatedMatch) {
    return repeatedMatch[1].trim();
  }

  return s;
}

function stripMatchingOuterQuotes(text) {
  let s = String(text || "").trim();
  const pairs = [
    ['"', '"'],
    ["'", "'"],
    ["“", "”"],
    ["‘", "’"],
    ["「", "」"],
    ["『", "』"],
    ["`", "`"],
  ];
  const isInternalApostrophe = (str, idx) =>
    idx > 0 &&
    idx < str.length - 1 &&
    /[\p{L}]/u.test(str[idx - 1]) &&
    /[\p{L}]/u.test(str[idx + 1]);

  let changed = true;
  while (changed && s.length >= 2) {
    changed = false;
    for (const [open, close] of pairs) {
      if (!s.startsWith(open) || !s.endsWith(close)) continue;
      if (open === close) {
        let hasMidClose = false;
        for (let i = open.length; i < s.length - close.length; i++) {
          if (s[i] === close) {
            if (close === "'" && isInternalApostrophe(s, i)) continue;
            hasMidClose = true;
            break;
          }
        }
        if (!hasMidClose) {
          s = s.slice(open.length, s.length - close.length).trim();
          changed = true;
          break;
        }
      } else {
        let depth = 0;
        let wrapsWhole = true;
        for (let i = 0; i < s.length; i++) {
          if (s[i] === open) depth += 1;
          else if (s[i] === close) {
            if (close === "’" && isInternalApostrophe(s, i)) continue;
            depth -= 1;
          }
          if (depth === 0 && i < s.length - 1) {
            wrapsWhole = false;
            break;
          }
        }
        if (wrapsWhole && depth === 0) {
          s = s.slice(open.length, s.length - close.length).trim();
          changed = true;
          break;
        }
      }
    }
  }
  return s;
}

function extractMessageContentString(raw) {
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) {
    return raw
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          if (typeof part.type === "string" && /^(?:thinking|reasoning)/i.test(part.type)) {
            return "";
          }
          return typeof part.text === "string"
            ? part.text
            : typeof part.content === "string"
              ? part.content
              : "";
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

const CONTENT_ANY_HEADER_RE =
  /^\s*(?:>\s*|#{1,4}\s*)?[*_`"'“‘]{0,3}(?:(?:[-*•]|\d+[.)])\s*)?[*_`"'“‘]{0,3}(?:INTENT|HOOK|POINT|INTI|要点|REPLY|BALASAN|返信|回复|回覆|답글)[*_`"'”’]{0,3}\s*[:：]/i;
const CONTENT_REPLY_HEADER_RE =
  /^\s*(?:>\s*|#{1,4}\s*)?[*_`"'“‘]{0,3}(?:(?:[-*•]|\d+[.)])\s*)?[*_`"'“‘]{0,3}(?:REPLY|BALASAN|返信|回复|回覆|답글)[*_`"'”’]{0,3}\s*[:：](?:[*_`"'”’]{1,3}(?=\s|$))?\s*(.*)$/i;

const TICKER_CODE_VAR_EXCLUDE = new Set([
  "path", "home", "user", "pwd", "shell", "term", "lang", "editor", "gopath", "goroot", "node_env",
  "this", "var", "env", "data", "args", "null", "true", "false", "name", "value", "item", "key",
  "val", "err", "res", "req", "ctx", "ref", "scope", "state", "props", "el", "root", "id", "count",
  "index", "self", "parent", "stdout", "stderr",
]);

function normalizeReplyTickersUppercase(text) {
  const s = String(text || "");
  if (!s || !s.includes("$")) return s;
  return s.replace(/(?<![A-Za-z0-9_])(\$[A-Za-z][A-Za-z0-9]{1,9})(?![A-Za-z0-9_])/g, (tok) => {
    if (tok === tok.toUpperCase()) return tok;
    if (TICKER_CODE_VAR_EXCLUDE.has(tok.slice(1).toLowerCase())) return tok;
    return tok.toUpperCase();
  });
}

function cleanModelReply(rawText) {
  let cleaned = extractMessageContentString(rawText);
  let prevThink = "";
  let tg = 0;
  while (cleaned !== prevThink && tg < 8) {
    prevThink = cleaned;
    cleaned = cleaned
      .replace(/<think\b[^>]*>[\s\S]*?<\/think\s*>/gi, "")
      .replace(/<thinking\b[^>]*>[\s\S]*?<\/thinking\s*>/gi, "");
    tg += 1;
  }
  if (/<\/(?:think|thinking)\s*>/i.test(cleaned)) {
    cleaned = cleaned.replace(/^[\s\S]*<\/(?:think|thinking)\s*>/i, "");
  }
  if (/<think\b|<thinking\b/i.test(cleaned)) {
    return "";
  }

  // Defensive strip if structured INTENT / HOOK / POINT / REPLY lines (including bullets/numbers/wrappers or bare REPLY:) ever slip through
  const lines = cleaned
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  let replyIdx = -1;
  let replyMatch = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(CONTENT_REPLY_HEADER_RE);
    if (m) {
      replyIdx = i;
      replyMatch = m;
      break;
    }
  }

  if (replyIdx >= 0 && replyMatch) {
    const parts = [];
    const inlineBody = String(replyMatch[1] || "").trim();
    if (inlineBody) parts.push(inlineBody);
    for (let j = replyIdx + 1; j < lines.length; j++) {
      if (CONTENT_ANY_HEADER_RE.test(lines[j])) break;
      if (/^[*_`]+$/.test(lines[j])) continue;
      parts.push(lines[j]);
    }
    cleaned = parts.join(" ");
    if (!cleaned.trim()) return "";
  } else if (lines.some((line) => CONTENT_ANY_HEADER_RE.test(line))) {
    return "";
  }

  cleaned = cleaned
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  // Converge balanced quotes, whole-line bold/italic, unbalanced stray markdown, and trailing sentence punctuation
  let prevClean = "";
  let cg = 0;
  while (cleaned && cleaned !== prevClean && cg < 6) {
    prevClean = cleaned;
    cleaned = cleaned.replace(/[.。!！]+$/g, "").trim();
    cleaned = stripMatchingOuterQuotes(cleaned);
    if (cleaned.startsWith("***") && cleaned.endsWith("***") && cleaned.length > 6 && cleaned.indexOf("***", 3) === cleaned.length - 3) {
      cleaned = cleaned.slice(3, -3).trim();
    } else if (cleaned.startsWith("**") && cleaned.endsWith("**") && cleaned.length > 4 && cleaned.indexOf("**", 2) === cleaned.length - 2) {
      cleaned = cleaned.slice(2, -2).trim();
    } else if (cleaned.startsWith("*") && cleaned.endsWith("*") && !cleaned.startsWith("**") && !cleaned.endsWith("**") && cleaned.length > 2 && cleaned.indexOf("*", 1) === cleaned.length - 1) {
      cleaned = cleaned.slice(1, -1).trim();
    }
    const boldCount = (cleaned.match(/\*\*/g) || []).length;
    if (boldCount % 2 === 1) {
      if (cleaned.endsWith("**")) cleaned = cleaned.slice(0, -2).trim();
      else if (cleaned.startsWith("**")) cleaned = cleaned.slice(2).trim();
    }
    const singleStars = (cleaned.replace(/\*\*/g, "").match(/\*/g) || []).length;
    if (singleStars % 2 === 1) {
      if (cleaned.endsWith("*") && !cleaned.endsWith("**")) cleaned = cleaned.slice(0, -1).trim();
      else if (cleaned.startsWith("*") && !cleaned.startsWith("**")) cleaned = cleaned.slice(1).trim();
    }
    cleaned = cleaned.replace(/[.。!！]+$/g, "").trim();
    cg += 1;
  }

  return normalizeReplyTickersUppercase(dedupeRepeatedText(cleaned));
}

function computeCharBigramDice(a, b) {
  const sa = normalizeForCompare(a);
  const sb = normalizeForCompare(b);
  // Require >= 3 normalized chars so 2-char strings ("gm"/"いい") don't falsely match 3-char seeds ("gme"/"いいえ")
  if (sa.length < 3 || sb.length < 3) return 0;
  const countsA = new Map();
  let totalA = 0;
  for (let i = 0; i < sa.length - 1; i++) {
    const bg = sa.slice(i, i + 2);
    countsA.set(bg, (countsA.get(bg) || 0) + 1);
    totalA += 1;
  }
  let shared = 0;
  let totalB = 0;
  for (let i = 0; i < sb.length - 1; i++) {
    const bg = sb.slice(i, i + 2);
    totalB += 1;
    const avail = countsA.get(bg) || 0;
    if (avail > 0) {
      shared += 1;
      countsA.set(bg, avail - 1);
    }
  }
  return totalA + totalB > 0 ? (2 * shared) / (totalA + totalB) : 0;
}

const LAST_GENERATED_TTL_MS = 10 * 60 * 1000;
let translationPreviewSeq = 0;

function buildPostFingerprint(post) {
  if (!post || typeof post !== "object") return "";
  if (post.statusId) return `id:${post.statusId}`;
  const bodyKey = normalizeForCompare(
    post.tweetText || post.articleTitle || post.quotedText || post.pollOptions || post.cardSummary || post.imageAlt || ""
  ).slice(0, 48);
  const handleKey = String(post.handle || "").trim().toLowerCase();
  if (!handleKey && !bodyKey) return "";
  return `${handleKey}|${bodyKey}`;
}

function classifyEditorDraft(box, currentPostKey = "") {
  const current = getEditorText(box);
  if (!current) {
    return { previousDraft: "", userSeed: "" };
  }
  const last = lastGeneratedByBox.get(box);
  const lastValid = Boolean(
    last &&
      (last.text || (Array.isArray(last.recentTexts) && last.recentTexts.length > 0)) &&
      (!last.at || Date.now() - last.at <= LAST_GENERATED_TTL_MS) &&
      (!currentPostKey || !last.postKey || last.postKey === currentPostKey)
  );
  if (lastValid) {
    const candidateTexts = Array.isArray(last.recentTexts) && last.recentTexts.length > 0
      ? last.recentTexts
      : [last.text];
    const normCur = normalizeForCompare(current);
    const toWordSet = (s) =>
      new Set(
        String(s || "")
          .toLowerCase()
          .replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ")
          .split(/\s+/)
          .filter((w) => w.length >= 2)
      );
    const curWords = toWordSet(current);

    for (const prevText of candidateTexts) {
      if (!prevText) continue;
      const normLast = normalizeForCompare(prevText);
      // Check exact match BEFORE minLen so Regenerate works even on 1-2 char AI replies ("gm", "gn", "fr", "草")
      if (normCur && normCur === normLast) {
        return { previousDraft: current.slice(0, 180), userSeed: "" };
      }
      // Treat minor edits of the last AI reply as a regenerate request (supports BOTH space-delimited & space-free CJK/Thai!)
      const lastWords = toWordSet(prevText);
      let sharedWords = 0;
      for (const w of curWords) {
        if (lastWords.has(w)) sharedWords += 1;
      }
      const wordOverlap =
        curWords.size > 0 && lastWords.size > 0
          ? sharedWords / Math.max(curWords.size, lastWords.size)
          : 0;
      const bigramDice = computeCharBigramDice(current, prevText);
      if (Math.max(wordOverlap, bigramDice) >= 0.55) {
        return { previousDraft: current.slice(0, 180), userSeed: "" };
      }
    }
  }
  const minSeedLen = NON_LATIN_SCRIPT_RE.test(current) ? 2 : 3;
  if (current.length < minSeedLen) {
    return { previousDraft: "", userSeed: "" };
  }
  // Short non-AI draft typed by the user acts as a guided direction seed
  if (current.length <= 160) {
    return { previousDraft: "", userSeed: current };
  }
  return { previousDraft: "", userSeed: "" };
}

function showForeignTranslationPreview(replyText, langCode, langLabel) {
  if (!settingsCache.translationPreview) return;
  const isSameWithNonLatin = langCode === "same" && NON_LATIN_SCRIPT_RE.test(String(replyText || ""));
  if (!langCode || langCode === "en" || (langCode === "same" && !isSameWithNonLatin)) return;

  const reqSeq = ++translationPreviewSeq;
  try {
    chrome.runtime.sendMessage(
      {
        action: "translatePreview",
        endpoint: buildEndpoint(settingsCache.baseUrl),
        apiKey: settingsCache.apiKey.trim(),
        model: settingsCache.model,
        timeoutMs: 20000,
        replyText,
        sourceLang: isSameWithNonLatin ? "non-English" : langLabel || langCode,
      },
      (res) => {
        if (reqSeq !== translationPreviewSeq) return;
        if (chrome.runtime.lastError || !res || !res.ok || !res.translation) return;
        const tag = isSameWithNonLatin ? "AUTO" : String(langCode).toUpperCase();
        showToast(res.translation, {
          type: "translate",
          title: `Reply Meaning (${tag} → EN)`,
          duration: 8500,
        });
      }
    );
  } catch (e) {}
}

async function generateText(box, btn, mountContainer, angle = "auto") {
  let succeeded = false;
  let acquiredLock = false;
  let enteredLoading = false;

  try {
    if (isGenerating) {
      showToast("Already generating a reply — please wait a moment.", {
        type: "warn",
        duration: 2200,
      });
      return;
    }

    const now = Date.now();
    if (now - lastRequestTime < MIN_REQUEST_INTERVAL_MS) {
      const waitSec = Math.ceil((MIN_REQUEST_INTERVAL_MS - (now - lastRequestTime)) / 1000);
      showToast(`Please wait ${waitSec}s before generating again.`, {
        type: "warn",
        duration: 2400,
      });
      return;
    }

    // Acquire global lock synchronously BEFORE any await (prevents double-click / double Alt+R race across await loadSettings())
    isGenerating = true;
    acquiredLock = true;

    if (!settingsLoaded) {
      await loadSettings();
    }

    if (!settingsCache.apiKey.trim()) {
      showToast("API key is not configured yet.", {
        type: "warn",
        duration: 6000,
        actionLabel: "Open Settings",
        onAction: openExtensionSettings,
      });
      return;
    }

    const post = getPostContext(box);
    const hasReadableText = Boolean(
      post.tweetText ||
        post.selfThreadContinuation ||
        post.articleTitle ||
        post.pollOptions ||
        post.quotedText ||
        post.cardSummary ||
        post.imageAlt
    );
    const hasImages = Array.isArray(post.imageUrls) && post.imageUrls.length > 0;

    if (!hasReadableText && !hasImages) {
      showToast("No target post detected. Open a post or reply box so AI can read it first.", {
        type: "warn",
      });
      return;
    }

    if (!hasReadableText && hasImages && !settingsCache.visionMode) {
      showToast("This post only has an image — enable Vision mode so AI can read it before replying.", {
        type: "warn",
        duration: 5500,
      });
      return;
    }

    enteredLoading = true;
    translationPreviewSeq += 1;
    setButtonVisualState(btn, "loading");

    const timeoutMs = Math.round(clampTimeoutSec(settingsCache.timeout) * 1000);
    const selectedAngle = angle && angle !== "auto" ? angle : "auto";
    const postKey = buildPostFingerprint(post);
    const { previousDraft, userSeed } = classifyEditorDraft(box, postKey);

    const result = await sendMessageSafe(
      {
        action: "generateReply",
        endpoint: buildEndpoint(settingsCache.baseUrl),
        apiKey: settingsCache.apiKey.trim(),
        model: settingsCache.model,
        systemPrompt: settingsCache.prompt,
        timeoutMs,
        angle: selectedAngle,
        visionMode: settingsCache.visionMode,
        previousDraft,
        userSeed,
        post,
      },
      Math.min(timeoutMs * 2 + 25000, 280000)
    );

    // Update rate limit timestamp regardless of success/failure to prevent spam
    lastRequestTime = Date.now();

    if (!result || result.error) {
      const errObj = new Error(result?.error || "Failed to contact API");
      errObj.code = result?.code || "";
      throw errObj;
    }

    if (!result.ok) {
      const errRoot = Array.isArray(result.data) ? result.data[0] : result.data;
      const rawErr = errRoot?.error;
      let msg = "";
      if (typeof rawErr === "string" && rawErr.trim()) msg = rawErr.trim();
      else if (typeof rawErr?.message === "string" && rawErr.message.trim()) msg = rawErr.message.trim();
      else if (typeof rawErr?.error === "string" && rawErr.error.trim()) msg = rawErr.error.trim();
      else if (typeof rawErr?.code === "string" && rawErr.code.trim()) msg = `Code: ${rawErr.code.trim()}`;
      else if (typeof errRoot?.message === "string" && errRoot.message.trim()) {
        msg = errRoot.message.trim().slice(0, 180);
      } else if (typeof errRoot?.detail === "string" && errRoot.detail.trim()) {
        msg = errRoot.detail.trim().slice(0, 180);
      } else if (Array.isArray(errRoot?.detail) && errRoot.detail.length > 0) {
        const namedParts = errRoot.detail
          .map((d) => {
            if (typeof d === "string") return d.trim();
            if (d && typeof d === "object") {
              if (typeof d.msg === "string" && d.msg.trim()) return d.msg.trim();
              if (typeof d.message === "string" && d.message.trim()) return d.message.trim();
              if (d.msg && typeof d.msg === "object") {
                try {
                  const s = JSON.stringify(d.msg);
                  if (s && s !== "{}" && s !== "[]") return s;
                } catch (e) {}
              }
              if (d.message && typeof d.message === "object") {
                try {
                  const s = JSON.stringify(d.message);
                  if (s && s !== "{}" && s !== "[]") return s;
                } catch (e) {}
              }
            }
            return "";
          })
          .filter(Boolean)
          .join("; ")
          .trim();
        if (namedParts) msg = namedParts.slice(0, 180);
      } else if (errRoot?.detail && typeof errRoot.detail === "object") {
        if (typeof errRoot.detail.message === "string" && errRoot.detail.message.trim()) {
          msg = errRoot.detail.message.trim().slice(0, 180);
        } else if (typeof errRoot.detail.msg === "string" && errRoot.detail.msg.trim()) {
          msg = errRoot.detail.msg.trim().slice(0, 180);
        } else {
          try {
            const serialized = JSON.stringify(errRoot.detail).slice(0, 180);
            if (serialized && serialized !== "{}" && serialized !== "[]") msg = serialized;
          } catch (e) {}
        }
      }
      if (!msg && rawErr && typeof rawErr === "object") {
        try {
          const serialized = JSON.stringify(rawErr).slice(0, 180);
          if (serialized && serialized !== "{}" && serialized !== "[]") msg = serialized;
        } catch (e) {}
      }
      if (!msg && Array.isArray(errRoot?.detail) && errRoot.detail.length > 0) {
        const fallbackParts = errRoot.detail
          .map((d) => {
            if (d && typeof d === "object") {
              try {
                const s = JSON.stringify(d);
                if (s && s !== "{}" && s !== "[]") return s;
              } catch (e) {}
            }
            return "";
          })
          .filter(Boolean)
          .join("; ")
          .trim();
        if (fallbackParts) msg = fallbackParts.slice(0, 180);
      }
      if (!msg && typeof errRoot?._raw === "string" && errRoot._raw.trim()) {
        msg = errRoot._raw.trim().slice(0, 180);
      }
      if (!msg && typeof result.data === "string" && result.data.trim()) {
        msg = result.data.trim().slice(0, 180);
      }
      throw new Error(`HTTP ${result.status} — ${msg || "Upstream API error"}`);
    }

    const messageObj = result.data?.choices?.[0]?.message;
    let rawReply = extractMessageContentString(messageObj?.content);

    if (!rawReply && typeof result.data?.choices?.[0]?.text === "string") {
      rawReply = result.data.choices[0].text;
    }

    const replyText = cleanModelReply(rawReply);

    if (!replyText) {
      if (
        result.reasoningTruncated ||
        messageObj?.reasoning_content ||
        messageObj?.reasoning ||
        /<\/?(?:think|thinking)\b/i.test(String(rawReply || ""))
      ) {
        throw new Error(
          "Reasoning model ran out of tokens before writing the final reply. Try again or switch to a faster model."
        );
      }
      throw new Error("Model returned an empty response.");
    }

    const insertResult = await insertTextProperly(
      box,
      replyText,
      mountContainer,
      btn?.closest?.(".x-ai-reply-group") || null
    );
    if (!insertResult || !insertResult.ok) {
      const reasonMsg =
        insertResult?.method === "focus_failed"
          ? "Could not focus the reply box. Click inside it and try again."
          : insertResult?.method === "insert_failed"
            ? "Could not insert the reply into the editor. Please try again."
            : "The reply box was closed before generation completed.";
      showToast(reasonMsg, {
        type: "warn",
      });
      return;
    }

    const liveBox = insertResult.box || box;
    const prevRec = (liveBox && lastGeneratedByBox.get(liveBox)) || (box && lastGeneratedByBox.get(box)) || null;
    const prevRecent =
      insertResult.method === "clipboard" &&
      prevRec &&
      (!prevRec.at || Date.now() - prevRec.at <= LAST_GENERATED_TTL_MS) &&
      (!postKey || !prevRec.postKey || prevRec.postKey === postKey)
        ? (Array.isArray(prevRec.recentTexts) && prevRec.recentTexts.length > 0
            ? prevRec.recentTexts
            : prevRec.text
              ? [prevRec.text]
              : []
          ).slice(-2)
        : [];
    const recentTexts = [...new Set([...prevRecent, replyText])];
    const generatedRecord = { text: replyText, recentTexts, at: Date.now(), postKey };
    if (liveBox) lastGeneratedByBox.set(liveBox, generatedRecord);
    if (box && box !== liveBox) lastGeneratedByBox.set(box, generatedRecord);

    if (insertResult.method === "clipboard") {
      showToast("Reply copied to clipboard — press Ctrl+V in the reply box to paste.", {
        type: "info",
        duration: 6000,
      });
    }

    succeeded = true;
    setButtonVisualState(btn, "done", result.detectedLang);
    setTimeout(() => {
      if (btn && btn.isConnected && btn.dataset.loading !== "true") {
        setButtonVisualState(btn, "idle");
      }
    }, 1400);

    // Non-blocking English translation preview when replying in any non-English language
    showForeignTranslationPreview(
      replyText,
      result.detectedLang,
      result.detectedLangLabel
    );
  } catch (err) {
    console.error("[X AI Reply] Error:", err);
    const msg = err?.message || String(err);
    const needsPerm =
      err?.code === "no_permission" || /no_permission|host permission/i.test(msg);

    if (needsPerm) {
      showToast(
        "Host permission for your Base URL is not granted yet. Open Settings and click \"Allow Host Access\".",
        {
          type: "error",
          duration: 7500,
          actionLabel: "Open Settings",
          onAction: openExtensionSettings,
        }
      );
    } else {
      showToast(msg, { type: "error", duration: 5500 });
    }
  } finally {
    if (acquiredLock) {
      isGenerating = false;
    }
    if (!succeeded && enteredLoading) {
      setButtonVisualState(btn, "idle");
    }
  }
}

// ═══════════════════════════════════════════════════════════════
// insertTextProperly — Ghost-Free Draft.js / Lexical Replace Handler
// ═══════════════════════════════════════════════════════════════
function waitFrames(ms = 24) {
  return new Promise((resolve) => {
    // Never stall on requestAnimationFrame when tab is in background (rAF pauses when document.hidden === true)
    if (typeof requestAnimationFrame === "function" && !document.hidden) {
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        clearTimeout(fallbackTimer);
        resolve();
      };
      const fallbackTimer = setTimeout(done, Math.max(ms + 50, 80));
      requestAnimationFrame(() => setTimeout(done, ms));
    } else {
      setTimeout(resolve, ms);
    }
  });
}

function getEditorText(el) {
  if (!el) return "";
  if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
    return cleanText(el.value);
  }
  return cleanText(String(el.innerText || "").replace(/[\u200B-\u200D\uFEFF]/g, ""));
}

function selectAllInEditor(el) {
  // Never steal focus or hijack Selection on a detached or unfocused editor — focus may now be in Search/DM
  if (!isEditorFocusedAndConnected(el)) return;
  if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
    el.focus();
    el.select();
    return;
  }
  try {
    const sel = window.getSelection();
    if (sel) {
      const range = document.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
    }
  } catch (e) {}
  try {
    const sel = window.getSelection();
    if ((!sel || sel.isCollapsed) && isEditorFocusedAndConnected(el)) {
      document.execCommand("selectAll", false, null);
    }
  } catch (e) {}
}

async function clearEditorContent(el) {
  if (!el || !el.isConnected) return false;
  if (getEditorText(el).length === 0) return true;
  // Detached editors report stale textContent — abort instead of running document-level delete commands
  const alive = () => Boolean(el && el.isConnected);

  // Attempt 1: Explicit Range selection + beforeinput(deleteContentBackward) (Lexical / modern Draft.js)
  selectAllInEditor(el);
  await waitFrames(28);
  if (!alive()) return false;
  try {
    el.dispatchEvent(
      new InputEvent("beforeinput", {
        inputType: "deleteContentBackward",
        bubbles: true,
        cancelable: true,
        composed: true,
      })
    );
  } catch (e) {}
  await waitFrames(28);
  if (!alive()) return false;
  if (getEditorText(el).length === 0) return true;

  // Attempt 2: Explicit Range selection + execCommand("delete") — ONLY while our editor still holds focus
  selectAllInEditor(el);
  await waitFrames(24);
  if (!alive()) return false;
  if (isEditorFocusedAndConnected(el)) {
    try {
      document.execCommand("delete", false, null);
    } catch (e) {}
  }
  await waitFrames(28);
  if (!alive()) return false;
  if (getEditorText(el).length === 0) return true;

  // Attempt 3: Explicit Range selection + Backspace key event + delete
  selectAllInEditor(el);
  await waitFrames(24);
  if (!alive()) return false;
  try {
    el.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Backspace",
        code: "Backspace",
        keyCode: 8,
        which: 8,
        bubbles: true,
        cancelable: true,
      })
    );
    if (isEditorFocusedAndConnected(el)) {
      document.execCommand("delete", false, null);
    }
    el.dispatchEvent(
      new KeyboardEvent("keyup", {
        key: "Backspace",
        code: "Backspace",
        keyCode: 8,
        which: 8,
        bubbles: true,
      })
    );
  } catch (e) {}
  await waitFrames(28);
  if (!alive()) return false;
  if (getEditorText(el).length === 0) return true;

  // Attempt 4: Leave entire editor content selected so paste/insert replaces it instead of appending
  selectAllInEditor(el);
  await waitFrames(24);
  return false;
}

function dispatchPasteText(el, text) {
  const dt = new DataTransfer();
  dt.setData("text/plain", text);
  const pasteEvent = new ClipboardEvent("paste", {
    clipboardData: dt,
    bubbles: true,
    cancelable: true,
  });
  return !el.dispatchEvent(pasteEvent);
}

function normalizeForCompare(str) {
  return String(str || "")
    .replace(/[\u200B-\u200D\uFEFF\s]+/g, "")
    .toLowerCase();
}

function isConcatenatedEditorText(actual, expected) {
  const normActual = normalizeForCompare(actual);
  const normExpected = normalizeForCompare(expected);
  if (!normActual || !normExpected) return false;
  return (
    normActual.length > normExpected.length &&
    (normActual.includes(normExpected) ||
      (normExpected.length >= 8 && normActual.includes(normExpected.slice(0, 8))))
  );
}

function editorHasExpectedText(actual, expected) {
  const normActual = normalizeForCompare(actual);
  const normExpected = normalizeForCompare(expected);
  if (!normActual || !normExpected) return false;
  // Never accept concatenated old+new drafts or doubled replies (even 1-char leftovers!)
  if (isConcatenatedEditorText(actual, expected)) return false;
  // Short replies (<=10 chars): require exact match so un-cleared short drafts cannot slip through
  if (normExpected.length <= 10) {
    return normActual === normExpected;
  }
  const minLen = Math.max(1, Math.floor(normExpected.length * 0.65));
  const maxLen = Math.min(normExpected.length + 2, Math.ceil(normExpected.length * 1.05));
  if (normActual.length < minLen || normActual.length > maxLen) return false;
  const headSample = normExpected.slice(0, Math.min(10, normExpected.length));
  const tailSample = normExpected.slice(-Math.min(8, normExpected.length));
  if (!normActual.startsWith(headSample) || !normActual.endsWith(tailSample)) return false;
  return true;
}

function isEditorFocusedAndConnected(el) {
  if (!el || !el.isConnected) return false;
  const active = document.activeElement;
  return Boolean(active === el || (active && el.contains(active)));
}

async function tryInsertTextPipeline(el, text, expectedClean) {
  if (!el || !el.isConnected) return false;

  // 1. ClipboardEvent paste (preserves Draft.js & Lexical internal state)
  try {
    const prevented = dispatchPasteText(el, text);
    await waitFrames(28);
    if (!el.isConnected) return false;
    let afterPaste = getEditorText(el);
    if (!editorHasExpectedText(afterPaste, expectedClean) && prevented) {
      await waitFrames(65);
      if (!el.isConnected) return false;
      afterPaste = getEditorText(el);
    }
    if (editorHasExpectedText(afterPaste, expectedClean)) {
      return true;
    }
  } catch (e) {
    console.warn("[X AI Reply] ClipboardEvent paste failed, trying fallback:", e);
  }

  if (!el.isConnected) return false;
  // Ensure any leftover text stays selected before fallback insertion
  if (getEditorText(el).length > 0) {
    selectAllInEditor(el);
    await waitFrames(16);
    if (!el.isConnected) return false;
  }

  // 2. InputEvent-based insertion (modern editors including Lexical) — mirror paste's prevented async wait
  try {
    const inputEvent = new InputEvent("beforeinput", {
      inputType: "insertText",
      data: text,
      bubbles: true,
      cancelable: true,
      composed: true,
    });
    const beforeInputPrevented = !el.dispatchEvent(inputEvent);
    await waitFrames(24);
    if (!el.isConnected) return false;
    let afterInput = getEditorText(el);
    if (!editorHasExpectedText(afterInput, expectedClean) && beforeInputPrevented) {
      await waitFrames(65);
      if (!el.isConnected) return false;
      afterInput = getEditorText(el);
    }
    if (editorHasExpectedText(afterInput, expectedClean)) {
      return true;
    }
  } catch (e) {}

  if (!el.isConnected) return false;
  // Re-select any leftover text before execCommand so it replaces rather than appends
  if (getEditorText(el).length > 0) {
    selectAllInEditor(el);
    await waitFrames(16);
    if (!el.isConnected) return false;
  }

  // 3. execCommand("insertText") fallback — ONLY if el is still connected AND holds focus (never inject into Search/DM!)
  if (isEditorFocusedAndConnected(el)) {
    try {
      document.execCommand("insertText", false, text);
      await waitFrames(24);
      if (!el.isConnected) return false;
      if (editorHasExpectedText(getEditorText(el), expectedClean)) {
        return true;
      }
    } catch (e) {}
  }

  return false;
}

async function copyToClipboardFallback(text) {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (e) {}
  let tmp = null;
  const prevActive = document.activeElement;
  try {
    tmp = document.createElement("textarea");
    tmp.value = text;
    tmp.setAttribute("readonly", "");
    tmp.style.position = "fixed";
    tmp.style.opacity = "0";
    tmp.style.pointerEvents = "none";
    // Prefer modal native <dialog open:modal> (falling back to visible dialog[open]) so document.body inertness doesn't block copy
    let modalDialogs = [];
    if (typeof document.querySelectorAll === "function") {
      try {
        modalDialogs = [...document.querySelectorAll("dialog[open]:modal")].filter((d) => d.isConnected);
      } catch (e) {}
      if (modalDialogs.length === 0) {
        modalDialogs = [...document.querySelectorAll("dialog[open]")].filter((d) => {
          if (!d.isConnected) return false;
          const r = d.getBoundingClientRect?.();
          return !r || (r.width > 0 && r.height > 0);
        });
      }
    }
    const topNativeDialog = modalDialogs[modalDialogs.length - 1] || null;
    (topNativeDialog || document.body || document.documentElement).appendChild(tmp);
    tmp.focus?.({ preventScroll: true });
    tmp.select();
    const ok = document.execCommand("copy");
    return Boolean(ok);
  } catch (e) {
    return false;
  } finally {
    if (tmp && typeof tmp.remove === "function") tmp.remove();
    try {
      prevActive?.focus?.({ preventScroll: true });
    } catch (e) {}
  }
}

async function insertTextProperly(el, text, fallbackScope, fallbackGroup = null) {
  const resolveLiveBox = () => {
    if (el && document.contains(el)) return el;
    if (fallbackScope && document.contains(fallbackScope)) {
      const found = queryComposerBoxes(fallbackScope)[0];
      if (found) return found;
    }
    if (fallbackGroup && fallbackGroup.isConnected) {
      const recovered = resolveLiveComposerForGroup(fallbackGroup);
      if (recovered && document.contains(recovered)) return recovered;
    }
    return null;
  };

  el = resolveLiveBox();
  if (!el) return { ok: false, method: "closed" };

  isInsertingText = true;
  if (observerDebounceTimer) {
    clearTimeout(observerDebounceTimer);
    observerDebounceTimer = null;
  }
  if (observerRafId && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(observerRafId);
    observerRafId = null;
  }
  if (reconnectObserverTimer) {
    clearTimeout(reconnectObserverTimer);
    reconnectObserverTimer = null;
  }
  observer.disconnect();

  const insertIntoNativeInput = (targetEl) => {
    targetEl.focus();
    const proto =
      targetEl.tagName === "TEXTAREA"
        ? window.HTMLTextAreaElement.prototype
        : window.HTMLInputElement.prototype;
    const nativeSetter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (nativeSetter) nativeSetter.call(targetEl, text);
    else targetEl.value = text;
    targetEl.dispatchEvent(new Event("input", { bubbles: true }));
    targetEl.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true, method: "inserted", box: targetEl };
  };

  try {
    // Handle native <textarea> / <input> composers directly
    if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
      return insertIntoNativeInput(el);
    }

    if (!isEditorFocusedAndConnected(el)) {
      el.focus();
      await waitFrames(35);
      el = resolveLiveBox();
      if (!el) return { ok: false, method: "closed" };
      // A collapsed contenteditable may remount into a native <textarea>/<input> on focus()
      if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
        return insertIntoNativeInput(el);
      }
      if (!isEditorFocusedAndConnected(el)) {
        el.focus();
        await waitFrames(16);
        // The modal may have closed during the retry wait — never report clipboard "success" for a dead box
        el = resolveLiveBox();
        if (!el) return { ok: false, method: "closed" };
        if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
          return insertIntoNativeInput(el);
        }
      }
      if (!isEditorFocusedAndConnected(el)) {
        console.error("[X AI Reply] Could not focus reply editor.");
        const copied = await copyToClipboardFallback(text);
        return copied ? { ok: true, method: "clipboard", box: el } : { ok: false, method: "focus_failed" };
      }
    }

    const expectedClean = cleanText(text);
    const prevText = getEditorText(el);

    // Step 1: Clear any existing draft text and verify it's actually removed
    if (prevText.length > 0) {
      await clearEditorContent(el);
      el = resolveLiveBox();
      if (!el) return { ok: false, method: "closed" };
      if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
        return insertIntoNativeInput(el);
      }
      if (!isEditorFocusedAndConnected(el)) {
        el.focus();
        await waitFrames(16);
        el = resolveLiveBox();
        if (!el) return { ok: false, method: "closed" };
        if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
          return insertIntoNativeInput(el);
        }
      }
      // If text is still present, keep it fully selected so insertion replaces it
      if (getEditorText(el).length > 0) {
        selectAllInEditor(el);
        await waitFrames(20);
        el = resolveLiveBox();
        if (!el) return { ok: false, method: "closed" };
        if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
          return insertIntoNativeInput(el);
        }
        // Re-focus if React remounted the editor during waitFrames(20) after selectAllInEditor
        if (!isEditorFocusedAndConnected(el)) {
          el.focus();
          await waitFrames(16);
          el = resolveLiveBox();
          if (!el) return { ok: false, method: "closed" };
          if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
            return insertIntoNativeInput(el);
          }
        }
      }
    }

    // Step 2: Run full paste -> beforeinput -> execCommand insertion pipeline
    const boxBeforePipeline = el;
    await tryInsertTextPipeline(el, text, expectedClean);

    // If React remounted the editor mid-pipeline (e.g. during paste), focus the recovered live box and retry once
    if (!boxBeforePipeline.isConnected) {
      el = resolveLiveBox();
      if (!el) return { ok: false, method: "closed" };
      if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
        return insertIntoNativeInput(el);
      }
      if (!isEditorFocusedAndConnected(el)) {
        el.focus();
        await waitFrames(16);
        el = resolveLiveBox();
        if (!el) return { ok: false, method: "closed" };
        if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
          return insertIntoNativeInput(el);
        }
      }
      await tryInsertTextPipeline(el, text, expectedClean);
    }

    // Step 3: Anti-double & safe final verification (never mutate Draft.js/Lexical textContent directly)
    await waitFrames(28);
    el = resolveLiveBox();
    if (!el) return { ok: false, method: "closed" };
    if (
      (el.tagName === "TEXTAREA" || el.tagName === "INPUT") &&
      !editorHasExpectedText(getEditorText(el), expectedClean)
    ) {
      return insertIntoNativeInput(el);
    }

    const finalText = getEditorText(el);
    const normExpected = normalizeForCompare(expectedClean);
    const hasConcatenatedOldText = isConcatenatedEditorText(finalText, expectedClean);

    if (hasConcatenatedOldText) {
      // Old text survived and new text got appended — atomically replace full selection
      selectAllInEditor(el);
      await waitFrames(24);
      el = resolveLiveBox();
      if (!el) return { ok: false, method: "closed" };
      let replaced = false;
      if (isEditorFocusedAndConnected(el)) {
        try {
          document.execCommand("insertText", false, text);
          await waitFrames(24);
          el = resolveLiveBox();
          if (!el) return { ok: false, method: "closed" };
          if (normalizeForCompare(getEditorText(el)) === normExpected) replaced = true;
        } catch (e) {}
      }

      if (!replaced) {
        await clearEditorContent(el);
        el = resolveLiveBox();
        if (!el) return { ok: false, method: "closed" };
        if (getEditorText(el).length === 0) {
          if (!isEditorFocusedAndConnected(el)) {
            el.focus();
            await waitFrames(16);
            el = resolveLiveBox();
            if (!el) return { ok: false, method: "closed" };
          }
          // Reuse full paste -> beforeinput -> execCommand pipeline so paste-unsupported editors recover cleanly
          await tryInsertTextPipeline(el, text, expectedClean);
        }
      }
    }

    el = resolveLiveBox();
    if (!el) return { ok: false, method: "closed" };
    const verifiedText = getEditorText(el);
    if (
      isConcatenatedEditorText(verifiedText, expectedClean) ||
      !editorHasExpectedText(verifiedText, expectedClean)
    ) {
      // Do NOT set el.textContent directly (breaks Draft.js/Lexical EditorState); copy to clipboard instead
      const copied = await copyToClipboardFallback(text);
      return copied ? { ok: true, method: "clipboard", box: el } : { ok: false, method: "insert_failed" };
    }

    return { ok: true, method: "inserted", box: el };
  } finally {
    reconnectObserverTimer = setTimeout(() => {
      reconnectObserverTimer = null;
      isInsertingText = false;
      if (document.body) {
        observer.observe(document.body, { childList: true, subtree: true });
      }
      // Catch up on any composer growth or modal close missed during the 450ms observer pause
      insertButtonIntoReplyBoxes({ allowPlaceholderWalk: false });
      repositionMountedGroups();
    }, 450);
  }
}

// ═══════════════════════════════════════════════════════════════
// Keyboard Shortcut: Alt + R to trigger AI Reply immediately
// ═══════════════════════════════════════════════════════════════
function findTargetButtonForShortcut() {
  const activeEl = document.activeElement;
  if (activeEl && activeEl.nodeType === Node.ELEMENT_NODE) {
    // 1. Direct match against mapped box or composer ancestor (covers <textarea>, tweetTextarea wrappers, & placeholder editors)
    const directBtn = boxButtonMap.get(activeEl);
    if (directBtn && directBtn.isConnected) return directBtn;

    const focusedEditor = activeEl.closest?.(
      `${COMPOSER_SELECTOR}, [data-testid^="tweetTextarea"] [contenteditable], [data-testid*="tweetTextarea"] [contenteditable], textarea`
    );
    if (focusedEditor) {
      const mapped = boxButtonMap.get(focusedEditor);
      if (mapped && mapped.isConnected) return mapped;
    }

    // 2. Match against live/remounted mountedGroups (handles React editor remounts & placeholder-discovered editors)
    for (const group of mountedGroups) {
      if (!group.isConnected) continue;
      const liveBox = resolveLiveComposerForGroup(group);
      if (liveBox && (liveBox === activeEl || liveBox.contains?.(activeEl))) {
        const btn = group.querySelector(".x-ai-reply-button");
        if (btn && btn.isConnected) return btn;
      }
    }

    // 2b. If keyboard focus is on our own AI Reply button or quick-angle pill, trigger that group's button
    const ownGroup = activeEl.closest?.(".x-ai-reply-group");
    if (ownGroup && ownGroup.isConnected) {
      const ownBtn = ownGroup.querySelector(".x-ai-reply-button");
      if (ownBtn && ownBtn.isConnected) return ownBtn;
    }

    // 3. Never hijack Alt+R when user is typing inside Search, DM, Grok, or any non-composer input
    if (
      activeEl.matches?.("input, textarea, select") ||
      activeEl.isContentEditable ||
      isDmOrNonReplySurface(activeEl) ||
      isGrokSurface(activeEl)
    ) {
      return null;
    }
  }

  const openDialogs = getActiveDialogs();
  if (openDialogs.length > 0) {
    const topDialog = openDialogs[openDialogs.length - 1];
    for (const group of mountedGroups) {
      if (!group.isConnected) continue;
      const anchor = group.__xAiAnchor;
      const box = group.__xAiBox;
      if ((anchor && topDialog.contains(anchor)) || (box && topDialog.contains(box))) {
        const btn = group.querySelector(".x-ai-reply-button");
        if (btn && btn.isConnected) return btn;
      }
    }
    return null;
  }

  // Outside modals, only trigger if a single unambiguous reply button is visible (or on /status/ page)
  const visibleBtns = [];
  for (const group of mountedGroups) {
    if (group.isConnected && group.style.display !== "none") {
      const btn = group.querySelector(".x-ai-reply-button");
      if (btn) visibleBtns.push(btn);
    }
  }
  if (visibleBtns.length === 1 || (visibleBtns.length > 0 && /\/status\/\d+/.test(location.pathname))) {
    return visibleBtns[0];
  }
  return null;
}

if (typeof document.addEventListener === "function") {
  document.addEventListener("keydown", (e) => {
    if (!settingsCache.shortcutEnabled) return;
    if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.code !== "KeyR" && String(e.key || "").toLowerCase() !== "r") return;

    const btn = findTargetButtonForShortcut();
    if (!btn || btn.dataset.loading === "true") return;

    e.preventDefault();
    e.stopPropagation();
    btn.click();
  });
}

// ═══════════════════════════════════════════════════════════════
// sendMessageSafe — chrome.runtime.sendMessage with timeout guard
// ═══════════════════════════════════════════════════════════════
function sendMessageSafe(payload, waitMs) {
  const totalWait = waitMs || 30000;
  return new Promise((resolve, reject) => {
    let settled = false;

    const guard = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(
        new Error(
          `Service worker did not respond (timed out after ${Math.round(totalWait / 1000)}s).`
        )
      );
    }, totalWait);

    const done = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(guard);
      fn(arg);
    };

    try {
      chrome.runtime.sendMessage(payload, (response) => {
        const err = chrome.runtime.lastError;

        if (err && /context invalidated|message port closed/i.test(err.message)) {
          return done(
            reject,
            new Error("Extension was reloaded. Please refresh X (F5) and try again.")
          );
        }
        if (err && /receiving end does not exist/i.test(err.message)) {
          return done(
            reject,
            new Error(
              "Service worker is inactive. Open chrome://extensions → reload extension, then refresh X."
            )
          );
        }
        if (err) {
          return done(reject, new Error("Runtime error: " + err.message));
        }
        if (response === undefined) {
          return done(
            reject,
            new Error("Service worker returned no response. Please refresh X and try again.")
          );
        }
        done(resolve, response);
      });
    } catch (e) {
      done(reject, new Error("Extension was reloaded. Please refresh X (F5) and try again."));
    }
  });
}

// ═══════════════════════════════════════════════════════════════
// Boot
// ═══════════════════════════════════════════════════════════════
loadSettings();

function bootComposerWatcher() {
  if (!document.body) return;
  observer.observe(document.body, { childList: true, subtree: true });
  insertButtonIntoReplyBoxes();
  document.addEventListener("pointerdown", captureSourceTweetOnReplyClick, { capture: true, passive: true });
  document.addEventListener("click", captureSourceTweetOnReplyClick, { capture: true, passive: true });
  document.addEventListener("keydown", handleGlobalShortcutSnapshotReset, { capture: true, passive: true });
  window.addEventListener("scroll", scheduleReposition, { capture: true, passive: true });
  window.addEventListener("resize", scheduleReposition, { passive: true });
  setInterval(() => {
    if (!isInsertingText) {
      insertButtonIntoReplyBoxes({ allowPlaceholderWalk: domDirtySinceLastScan });
      repositionMountedGroups();
    }
  }, 1500);
}

if (document.body) {
  bootComposerWatcher();
} else {
  window.addEventListener("DOMContentLoaded", bootComposerWatcher);
}
