const MAX_PROFILES = 6;

const DEFAULTS = {
  baseUrl: "https://api.x.ai/v1",
  apiKey: "",
  model: "grok-4.6-high",
  prompt:
    "super casual and chill, like texting a friend on X, short punchy natural slang when it fits, never sound like an AI or analyst, no emojis",
  timeout: 60,
  visionMode: true,
  translationPreview: true,
  shortcutEnabled: true,
  profiles: null,
  activeProfileId: "",
};

const LEGACY_PROMPT_UPGRADES = {
  "all lowercase, under 10 words, dry and effortless, sound like a real person typing from phone, no emojis":
    "super casual and chill, like texting a friend on X, short punchy natural slang when it fits, never sound like an AI or analyst, no emojis",
  "super casual and chill, like texting a friend on X, short punchy lowercase, natural slang ok when it fits (tbh/ngl/lowkey/fr), never sound like an AI or analyst, no emojis":
    "super casual and chill, like texting a friend on X, short punchy natural slang when it fits, never sound like an AI or analyst, no emojis",
  "clever, witty one-liner, sharp observation, casual lowercase, zero clichés, under 12 words":
    "playful casual humor, clever quick quip or light sarcasm, effortless lowercase, relatable and funny without trying too hard, no emojis",
  "crypto-native CT vibe, grounded take on the thesis or chart, concise lowercase, under 12 words, no hype emojis":
    "real CT trader vibe, super casual shorthand, spontaneous take on the chart or narrative like someone in the trenches, lowercase, zero corporate analyst talk, no hype emojis",
  "curious and thoughtful, ask a short smart follow-up or add one concrete angle, casual lowercase, under 13 words":
    "genuinely curious and conversational, drop a casual real-talk question or honest gut reaction like a regular X user, lowercase, never preachy or stiff",
};

function upgradeLegacyPrompt(value) {
  const clean = String(value || "").trim();
  return LEGACY_PROMPT_UPGRADES[clean] || value;
}

const STALE_LOAD = Symbol("stale_load");
let profilesState = [];
let activeProfileId = "";
let committedProfilesState = [];
let committedActiveProfileId = "";
let inFlightProfileWrites = 0;
const pendingFailedDeletes = [];
let permCheckSeq = 0;
let permGrantSeq = 0;
let testConnSeq = 0;
let profileActionSeq = 0;
let loadSeq = 0;
let formEditSeq = 0;
let keyVisSeq = 0;
let selfWriteDepth = 0;
let storageMigrated = false;
let storageReadFailed = false;
let initialLoadPromise = null;
let formDirty = false;
let externalChangePending = false;
let memoryStatusTimer = null;
let activeTestGuardTimer = null;
let activeTestCreds = null;
const toggleWriteSeq = { visionMode: 0, translationPreview: 0, shortcutEnabled: 0 };
const committedToggles = { visionMode: true, translationPreview: true, shortcutEnabled: true };

function snapshotProfiles(list) {
  return Array.isArray(list) ? list.map((p) => ({ ...p })) : [];
}

function captureProfilePreBase(prevFormDirty, prevExternalPending) {
  return {
    profiles: snapshotProfiles(profilesState),
    activeId: activeProfileId,
    formDirty: prevFormDirty,
    externalPending: prevExternalPending,
  };
}

function reinsertPendingFailedDeletes(list) {
  if (pendingFailedDeletes.length === 0) return null;
  const firstPrevActiveId = pendingFailedDeletes[0].prevActiveId;
  for (let i = pendingFailedDeletes.length - 1; i >= 0; i--) {
    const item = pendingFailedDeletes[i];
    if (!item?.profile || list.some((p) => p.id === item.profile.id)) continue;
    const at = Math.max(0, Math.min(item.idx, list.length));
    list.splice(at, 0, { ...item.profile });
  }
  pendingFailedDeletes.length = 0;
  return firstPrevActiveId;
}

function commitPayloadToggles(payload, snapToggleSeq) {
  for (const k of ["visionMode", "translationPreview", "shortcutEnabled"]) {
    if (!Object.prototype.hasOwnProperty.call(payload, k)) continue;
    committedToggles[k] = payload[k];
    if (snapToggleSeq && snapToggleSeq[k] === toggleWriteSeq[k]) {
      const el = $(k);
      if (el) el.checked = payload[k];
    }
  }
}

function showStorageReadError() {
  clearStatusTimer();
  const status = $("status");
  if (status) {
    status.textContent =
      "Storage read failed — reload this page before saving to avoid overwriting your profiles.";
    status.style.color = "var(--red)";
  }
}

function hasValidProfilesList(arr) {
  return Array.isArray(arr) && arr.some((p) => p && typeof p === "object");
}

function clearLegacySyncStorage(keys) {
  try {
    if (chrome.storage && chrome.storage.sync && typeof chrome.storage.sync.remove === "function") {
      chrome.storage.sync.remove(keys, () => {
        void chrome.runtime.lastError;
      });
    }
  } catch (e) {}
}

// One-time purge of plaintext API keys left in chrome.storage.sync by v5.3.1–v5.4.1 (which migrated without removing)
function purgeLegacySyncOnce(rawLocal) {
  if (!rawLocal || rawLocal._legacySyncPurged === true) return;
  try {
    if (!chrome.storage || !chrome.storage.sync || typeof chrome.storage.sync.remove !== "function") return;
    chrome.storage.sync.remove(Object.keys(DEFAULTS), () => {
      if (chrome.runtime.lastError) return;
      try {
        chrome.storage.local.set({ _legacySyncPurged: true }, () => {
          void chrome.runtime.lastError;
        });
      } catch (e) {}
    });
  } catch (e) {}
}

function readArea(area, defaultsObj) {
  return new Promise((resolve) => {
    try {
      if (!chrome.storage || !chrome.storage[area]) return resolve(null);
      chrome.storage[area].get(defaultsObj, (data) => {
        if (chrome.runtime.lastError) return resolve(null);
        resolve(data || {});
      });
    } catch (e) {
      resolve(null);
    }
  });
}

function readRawArea(area) {
  return readArea(area, null);
}

function writeLocalConfig(payload, callback) {
  selfWriteDepth += 1;
  const wasMigrated = storageMigrated;
  const isFullWrite =
    payload._storageV2 === true ||
    Object.prototype.hasOwnProperty.call(payload, "profiles") ||
    (Object.prototype.hasOwnProperty.call(payload, "baseUrl") &&
      Object.prototype.hasOwnProperty.call(payload, "apiKey") &&
      Object.prototype.hasOwnProperty.call(payload, "model"));
  // Never stamp _storageV2: true from a partial toggle write before legacy chrome.storage.sync migration completes
  const fullPayload = storageMigrated || isFullWrite ? { ...payload, _storageV2: true } : { ...payload };
  chrome.storage.local.set(fullPayload, () => {
    const err = chrome.runtime.lastError;
    if (!err && fullPayload._storageV2 === true) {
      storageMigrated = true;
      if (!wasMigrated) {
        clearLegacySyncStorage(Object.keys(DEFAULTS));
      }
    }
    setTimeout(() => {
      selfWriteDepth = Math.max(0, selfWriteDepth - 1);
    }, 120);
    if (typeof callback === "function") callback(err || null);
  });
}

function writeLocalConfigAsync(payload) {
  return new Promise((resolve) => {
    writeLocalConfig(payload, (err) => resolve(err || null));
  });
}

async function loadConfigWithMigration(isStale = () => false) {
  const rawLocal = await readRawArea("local");
  if (isStale()) return STALE_LOAD;
  // Guard against transient chrome.storage.local read errors — never clobber newer v2 local data with stale v1 sync
  if (rawLocal === null) {
    return null;
  }

  const hasLocalV2 = Boolean(
    rawLocal._storageV2 === true ||
      hasValidProfilesList(rawLocal.profiles) ||
      Boolean(rawLocal.apiKey)
  );
  if (hasLocalV2) {
    storageMigrated = true;
    purgeLegacySyncOnce(rawLocal);
    return { ...DEFAULTS, ...rawLocal };
  }

  const rawSync = await readRawArea("sync");
  if (isStale()) return STALE_LOAD;
  // Guard against transient chrome.storage.sync read errors for legacy v1 users — never overwrite legacy sync keys with empty DEFAULTS
  if (rawSync === null && chrome.storage?.sync) {
    return null;
  }
  const defaultKeys = Object.keys(DEFAULTS);
  const hasAnySyncConfig = Boolean(
    rawSync && defaultKeys.some((k) => Object.prototype.hasOwnProperty.call(rawSync, k))
  );

  const merged = { ...DEFAULTS };
  if (rawSync) {
    for (const k of defaultKeys) {
      if (Object.prototype.hasOwnProperty.call(rawSync, k) && rawSync[k] !== undefined) {
        merged[k] = rawSync[k];
      }
    }
  }
  if (rawLocal) {
    for (const k of defaultKeys) {
      if (!Object.prototype.hasOwnProperty.call(rawLocal, k) || rawLocal[k] === undefined) continue;
      if (k === "apiKey" && !rawLocal.apiKey && merged.apiKey) continue;
      if (
        k === "profiles" &&
        !hasValidProfilesList(rawLocal.profiles) &&
        hasValidProfilesList(merged.profiles)
      ) {
        continue;
      }
      merged[k] = rawLocal[k];
    }
  }

  // One-time seamless migration from chrome.storage.sync → chrome.storage.local + purge legacy plaintext sync keys
  if (hasAnySyncConfig) {
    if (isStale()) return STALE_LOAD;
    const writeErr = await writeLocalConfigAsync({ ...merged, _storageV2: true });
    if (isStale()) return STALE_LOAD;
    if (!writeErr) {
      storageMigrated = true;
      clearLegacySyncStorage(defaultKeys);
    }
  } else if (rawSync !== null) {
    storageMigrated = true;
  }
  return merged;
}

async function ensureSettingsLoaded() {
  while (initialLoadPromise) {
    const p = initialLoadPromise;
    try {
      await p;
    } catch (e) {}
    if (p === initialLoadPromise) break;
  }
}

function markFormDirty() {
  formDirty = true;
  formEditSeq += 1;
}

function hasUnsavedSettingsWork() {
  if (formDirty) return true;
  if (profilesState.some((p) => p && p._unsavedDraft)) return true;
  const activeEl = document.activeElement;
  if (
    activeEl &&
    ["profileName", "baseUrl", "apiKey", "model", "prompt", "timeout"].includes(activeEl.id)
  ) {
    return true;
  }
  return false;
}

let saveBtnResetTimer = null;
let statusClearTimer = null;

function clearStatusTimer() {
  if (statusClearTimer) {
    clearTimeout(statusClearTimer);
    statusClearTimer = null;
  }
}

function scheduleStatusClear(ms) {
  clearStatusTimer();
  statusClearTimer = setTimeout(() => {
    statusClearTimer = null;
    if (!externalChangePending) {
      $("status").textContent = "";
    }
  }, ms);
}

function showExternalChangeNotice() {
  const status = $("status");
  if (!status) return;
  clearStatusTimer();
  status.textContent = "";
  status.style.color = "var(--amber, #f59e0b)";
  const msg = document.createTextNode(
    "Settings changed elsewhere — your unsaved edits were preserved. "
  );
  const reloadBtn = document.createElement("button");
  reloadBtn.type = "button";
  reloadBtn.textContent = "Reload saved";
  reloadBtn.style.cssText =
    "background:none;border:none;color:inherit;text-decoration:underline;cursor:pointer;font:inherit;padding:0;font-weight:600;";
  reloadBtn.addEventListener("click", () => {
    formDirty = false;
    externalChangePending = false;
    clearStatusTimer();
    status.textContent = "";
    loadSettings();
  });
  status.appendChild(msg);
  status.appendChild(reloadBtn);
}

function $(id) {
  return document.getElementById(id);
}

function clampTimeout(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return DEFAULTS.timeout;
  return Math.min(Math.max(Math.round(n), 5), 180);
}

function normalizeBaseUrl(raw) {
  let v = String(raw || "").trim();
  if (!v) return DEFAULTS.baseUrl;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(v)) {
    const isLocal = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|192\.168\.|10\.)/i.test(v);
    v = (isLocal ? "http://" : "https://") + v;
  }
  return v.replace(/\/+$/, "");
}

function currentBaseUrl() {
  return normalizeBaseUrl($("baseUrl").value);
}

function buildEndpoint(baseUrl) {
  const normalized = normalizeBaseUrl(baseUrl);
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

function originPatternFor(baseUrl) {
  try {
    const u = new URL(baseUrl);
    if (!/^https?:$/.test(u.protocol)) return null;
    return u.origin + "/*";
  } catch (e) {
    return null;
  }
}

function hostLabelFor(baseUrl) {
  try {
    return new URL(baseUrl).host;
  } catch (e) {
    return baseUrl;
  }
}

function extractUpstreamError(data) {
  if (!data) return "(no details)";
  if (Array.isArray(data)) return extractUpstreamError(data[0]);
  if (typeof data === "string" && data.trim()) return data.trim().slice(0, 240);
  const err = data.error;
  if (typeof err === "string" && err.trim()) return err.trim();
  if (err && typeof err === "object") {
    if (typeof err.message === "string" && err.message.trim()) return err.message.trim();
    if (typeof err.error === "string" && err.error.trim()) return err.error.trim();
    if (typeof err.code === "string" && err.code.trim()) return `Code: ${err.code}`;
    try {
      const s = JSON.stringify(err).slice(0, 240);
      if (s && s !== "{}" && s !== "[]") return s;
    } catch (e) {}
  }
  if (typeof data.message === "string" && data.message.trim()) return data.message.trim();
  if (typeof data.detail === "string" && data.detail.trim()) return data.detail.trim().slice(0, 240);
  if (Array.isArray(data.detail) && data.detail.length > 0) {
    const namedParts = data.detail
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
    if (namedParts) return namedParts.slice(0, 240);
    const fallbackParts = data.detail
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
    if (fallbackParts) return fallbackParts.slice(0, 240);
  }
  if (data.detail && typeof data.detail === "object" && !Array.isArray(data.detail)) {
    const sub = extractUpstreamError(data.detail);
    if (sub && sub !== "(no details)") return sub.slice(0, 240);
    try {
      const s = JSON.stringify(data.detail).slice(0, 240);
      if (s && s !== "{}" && s !== "[]") return s;
    } catch (e) {}
  }
  if (typeof data._raw === "string" && data._raw.trim()) return data._raw.trim().slice(0, 240);
  return "(no details)";
}

function showResultBox(el, text, tone) {
  if (!el) return;
  if (!text) {
    el.textContent = "";
    delete el.dataset.visible;
    delete el.dataset.tone;
    return;
  }
  el.textContent = text;
  el.dataset.tone = tone || "ok";
  el.dataset.visible = "true";
}

// ═══════════════════════════════════════════════════════════════
// Multi-Profile Helpers & Seamless Migration
// ═══════════════════════════════════════════════════════════════
function generateUniqueProfileId(usedSet) {
  const used = usedSet instanceof Set ? usedSet : new Set();
  for (let i = 0; i < 16; i++) {
    const candidate =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? `prof_${crypto.randomUUID().slice(0, 12)}`
        : `prof_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
  const fallback = `prof_${Date.now()}_${used.size + 1}`;
  used.add(fallback);
  return fallback;
}

function setApiKeyVisibility(show) {
  const input = $("apiKey");
  const toggleBtn = $("toggleKey");
  const openIcon = $("eyeOpenIcon");
  const closedIcon = $("eyeClosedIcon");
  if (input) input.type = show ? "text" : "password";
  if (openIcon && openIcon.style) openIcon.style.display = show ? "none" : "";
  if (closedIcon && closedIcon.style) closedIcon.style.display = show ? "" : "none";
  if (toggleBtn && typeof toggleBtn.setAttribute === "function") {
    toggleBtn.setAttribute("aria-label", show ? "Hide API Key" : "Show API Key");
    toggleBtn.setAttribute("aria-pressed", show ? "true" : "false");
  }
}

function resetProfileDiagnosticBanners() {
  testConnSeq += 1;
  permGrantSeq += 1;
  activeTestCreds = null;
  if (activeTestGuardTimer) {
    clearTimeout(activeTestGuardTimer);
    activeTestGuardTimer = null;
  }
  showResultBox($("testStatus"), "", "ok");
  showResultBox($("grantStatus"), "", "ok");
  const testBtn = $("test");
  if (testBtn) {
    testBtn.disabled = false;
    testBtn.textContent = "Test API Connection";
  }
  const grantBtn = $("grant");
  if (grantBtn) {
    grantBtn.disabled = false;
    if (grantBtn.textContent === "Requesting…") {
      grantBtn.textContent = "Allow Host Access";
    }
  }
}

function isUntouchedDraft(p) {
  if (!p || !p._unsavedDraft) return false;
  const defaultName = p._draftDefaultName || p.name;
  return Boolean(
    !p.apiKey &&
      p.baseUrl === DEFAULTS.baseUrl &&
      p.model === DEFAULTS.model &&
      p.prompt === DEFAULTS.prompt &&
      clampTimeout(p.timeout) === DEFAULTS.timeout &&
      p.name === defaultName
  );
}

function pruneUntouchedDrafts(keepId = "", { allowEmpty = false } = {}) {
  if (!allowEmpty && profilesState.length <= 1) return;
  const filtered = profilesState.filter((p) => {
    if (keepId && p.id === keepId) return true;
    return !isUntouchedDraft(p);
  });
  if (allowEmpty || filtered.length > 0) {
    profilesState = filtered;
  }
}

function ensureValidProfiles(data) {
  const fallbackProfile = {
    id: "prof_default",
    name: "Main Profile",
    baseUrl: normalizeBaseUrl(data.baseUrl || DEFAULTS.baseUrl),
    apiKey: String(data.apiKey || "").trim(),
    model: String(data.model || DEFAULTS.model).trim(),
    prompt: data.prompt !== undefined ? upgradeLegacyPrompt(String(data.prompt)) : DEFAULTS.prompt,
    timeout: clampTimeout(data.timeout),
  };

  if (!Array.isArray(data.profiles) || data.profiles.length === 0) {
    return {
      profiles: [fallbackProfile],
      activeId: fallbackProfile.id,
    };
  }

  const seenIds = new Set();
  const sanitized = data.profiles
    .filter((p) => p && typeof p === "object")
    .slice(0, MAX_PROFILES)
    .map((p, idx) => {
      const rawName = String(p.name || "").trim();
      const normalizedName =
        rawName === "Profil Utama"
          ? "Main Profile"
          : rawName || `Profile ${idx + 1}`;
      let id = String(p.id || "").trim();
      if (!id || seenIds.has(id)) {
        id = generateUniqueProfileId(seenIds);
      } else {
        seenIds.add(id);
      }
      return {
        id,
        name: normalizedName,
        baseUrl: normalizeBaseUrl(p.baseUrl || DEFAULTS.baseUrl),
        apiKey: String(p.apiKey || "").trim(),
        model: String(p.model || DEFAULTS.model).trim(),
        prompt: p.prompt !== undefined ? upgradeLegacyPrompt(String(p.prompt)) : DEFAULTS.prompt,
        timeout: clampTimeout(p.timeout),
      };
    });

  if (sanitized.length === 0) {
    return { profiles: [fallbackProfile], activeId: fallbackProfile.id };
  }

  const chosenId = sanitized.some((p) => p.id === data.activeProfileId)
    ? data.activeProfileId
    : sanitized[0].id;

  return { profiles: sanitized, activeId: chosenId };
}

function getActiveProfileObj() {
  return (
    profilesState.find((p) => p.id === activeProfileId) || profilesState[0] || null
  );
}

function commitFormIntoCurrentProfile() {
  const cur = getActiveProfileObj();
  if (!cur) return;
  cur.name = $("profileName").value.trim() || cur.name || "Profile";
  // Never overwrite cur.baseUrl with an invalid URL (prevents bypassing saveSettings URL guard via switch/add/delete)
  const candidateUrl = currentBaseUrl();
  if (originPatternFor(candidateUrl)) {
    cur.baseUrl = candidateUrl;
  }
  cur.apiKey = $("apiKey").value.trim();
  cur.model = $("model").value.trim() || DEFAULTS.model;
  cur.prompt = $("prompt").value.trim();
  cur.timeout = clampTimeout($("timeout").value);
  if (
    cur._unsavedDraft &&
    (cur.apiKey ||
      cur.baseUrl !== DEFAULTS.baseUrl ||
      cur.model !== DEFAULTS.model ||
      cur.prompt !== DEFAULTS.prompt ||
      cur.timeout !== DEFAULTS.timeout ||
      (cur._draftDefaultName && cur.name !== cur._draftDefaultName))
  ) {
    delete cur._unsavedDraft;
    delete cur._draftDefaultName;
  }
}

function populateFormFromProfile(prof) {
  if (!prof) return;
  const t = clampTimeout(prof.timeout);
  setApiKeyVisibility(false);
  $("profileName").value = prof.name || "Profile";
  $("baseUrl").value = prof.baseUrl || DEFAULTS.baseUrl;
  $("apiKey").value = prof.apiKey || "";
  $("model").value = prof.model || DEFAULTS.model;
  $("prompt").value = prof.prompt !== undefined ? prof.prompt : DEFAULTS.prompt;
  $("timeout").value = t;
  $("timeoutRange").value = t;
  syncActiveChips();
  refreshPermissionAndReadiness();
}

function renderProfileTabs() {
  const wrap = $("profileTabs");
  if (!wrap) return;
  wrap.innerHTML = "";

  profilesState.forEach((prof) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "profile-tab";
    btn.textContent = prof.name;
    btn.dataset.active = prof.id === activeProfileId ? "true" : "false";
    btn.addEventListener("click", () => {
      if (prof.id === activeProfileId) return;
      switchProfile(prof.id);
    });
    wrap.appendChild(btn);
  });

  $("addProfile").disabled = profilesState.length >= MAX_PROFILES;
  $("deleteProfile").disabled = profilesState.length <= 1;
}

function buildStoragePayloadFromActive() {
  const active = getActiveProfileObj();
  const safeUrl = (u) => {
    const n = normalizeBaseUrl(u || DEFAULTS.baseUrl);
    return originPatternFor(n) ? n : DEFAULTS.baseUrl;
  };
  const kept = profilesState.filter((p) => p.id === active.id || !isUntouchedDraft(p));
  const cleanProfiles = (kept.length > 0 ? kept : [active]).map((p) => ({
    id: p.id,
    name: p.name,
    baseUrl: safeUrl(p.baseUrl),
    apiKey: p.apiKey,
    model: p.model,
    prompt: p.prompt,
    timeout: p.timeout,
  }));
  const activeSafeUrl = safeUrl(active.baseUrl);
  return {
    baseUrl: activeSafeUrl,
    apiKey: active.apiKey,
    model: active.model,
    prompt: active.prompt,
    timeout: active.timeout,
    visionMode: $("visionMode").checked,
    translationPreview: $("translationPreview").checked,
    shortcutEnabled: $("shortcutEnabled").checked,
    profiles: cleanProfiles,
    activeProfileId: active.id,
  };
}

function rejectInvalidBaseUrlBeforeAction() {
  if (!formDirty) return false;
  const candidateUrl = currentBaseUrl();
  if (originPatternFor(candidateUrl)) return false;
  clearStatusTimer();
  const status = $("status");
  if (status) {
    status.textContent = "Invalid Base URL — use http:// or https:// (e.g. https://api.x.ai/v1)";
    status.style.color = "var(--red)";
  }
  refreshPermissionAndReadiness();
  $("baseUrl")?.focus?.();
  return true;
}

function switchProfile(targetId) {
  if (storageReadFailed) {
    showStorageReadError();
    return;
  }
  if (rejectInvalidBaseUrlBeforeAction()) return;
  const targetExists = profilesState.some((p) => p.id === targetId);
  if (!targetExists) return;

  const prevFormDirty = formDirty;
  const prevExternalPending = externalChangePending;
  const myActionSeq = ++profileActionSeq;

  commitFormIntoCurrentProfile();
  // Capture this switch's own pre-action snapshot so overlapping earlier writes never clobber newer edits/drafts on failure
  const preBase = captureProfilePreBase(prevFormDirty, prevExternalPending);
  // Drop untouched blank draft profiles instead of persisting empty ghost profiles
  pruneUntouchedDrafts(targetId);
  const next = profilesState.find((p) => p.id === targetId);
  if (!next) return;
  activeProfileId = next.id;
  resetProfileDiagnosticBanners();
  populateFormFromProfile(next);
  renderProfileTabs();

  const pattern = originPatternFor(next.baseUrl);
  if (pattern && chrome.permissions && chrome.permissions.request) {
    const myGrantSeq = permGrantSeq;
    try {
      chrome.permissions.request({ origins: [pattern] }, () => {
        void chrome.runtime.lastError;
        if (myGrantSeq !== permGrantSeq) return;
        refreshPermissionAndReadiness();
      });
    } catch (e) {}
  }

  const myEditSeq = formEditSeq;
  const snapToggleSeq = { ...toggleWriteSeq };
  const payload = buildStoragePayloadFromActive();
  inFlightProfileWrites += 1;
  writeLocalConfig(payload, (err) => {
    inFlightProfileWrites = Math.max(0, inFlightProfileWrites - 1);
    if (err) {
      if (myActionSeq !== profileActionSeq) return;
      clearStatusTimer();
      profilesState = snapshotProfiles(preBase.profiles);
      reinsertPendingFailedDeletes(profilesState);
      activeProfileId = preBase.activeId;
      formDirty = preBase.formDirty;
      externalChangePending = preBase.externalPending;
      const restored = getActiveProfileObj();
      if (restored) populateFormFromProfile(restored);
      renderProfileTabs();
      $("status").textContent = "Failed to switch profile: " + err.message;
      $("status").style.color = "var(--red)";
      return;
    }
    pendingFailedDeletes.length = 0;
    committedProfilesState = snapshotProfiles(payload.profiles);
    committedActiveProfileId = payload.activeProfileId;
    commitPayloadToggles(payload, snapToggleSeq);
    if (myActionSeq !== profileActionSeq) return;
    clearStatusTimer();
    if (myEditSeq === formEditSeq) {
      formDirty = false;
    }
    externalChangePending = false;
    $("status").textContent = `Switched to "${next.name}"`;
    $("status").style.color = "var(--green)";
    scheduleStatusClear(1800);
  });
}

async function addNewProfile() {
  await ensureSettingsLoaded();
  if (storageReadFailed) {
    showStorageReadError();
    return;
  }
  if (rejectInvalidBaseUrlBeforeAction()) return;
  profileActionSeq += 1;
  commitFormIntoCurrentProfile();
  // Prune any previous untouched blank draft (including when starting from empty state) so double-click never creates ghost drafts
  pruneUntouchedDrafts("", { allowEmpty: true });
  if (profilesState.length >= MAX_PROFILES) {
    renderProfileTabs();
    return;
  }
  const usedIds = new Set(profilesState.map((p) => p.id));
  const usedNames = new Set(profilesState.map((p) => p.name));
  let nextNum = profilesState.length + 1;
  while (usedNames.has(`Profile ${nextNum}`)) nextNum += 1;
  const defaultDraftName = `Profile ${nextNum}`;
  const newProf = {
    id: generateUniqueProfileId(usedIds),
    name: defaultDraftName,
    baseUrl: DEFAULTS.baseUrl,
    apiKey: "",
    model: DEFAULTS.model,
    prompt: DEFAULTS.prompt,
    timeout: DEFAULTS.timeout,
    _unsavedDraft: true,
    _draftDefaultName: defaultDraftName,
  };
  profilesState.push(newProf);
  activeProfileId = newProf.id;
  resetProfileDiagnosticBanners();
  populateFormFromProfile(newProf);
  renderProfileTabs();
  markFormDirty();
  $("profileName").focus();
  $("profileName").select();
}

async function deleteCurrentProfile() {
  await ensureSettingsLoaded();
  if (storageReadFailed) {
    showStorageReadError();
    return;
  }
  if (profilesState.length <= 1) return;
  const idx = profilesState.findIndex((p) => p.id === activeProfileId);
  if (idx < 0) {
    activeProfileId = profilesState[0].id;
    resetProfileDiagnosticBanners();
    populateFormFromProfile(profilesState[0]);
    renderProfileTabs();
    return;
  }

  const prevFormDirty = formDirty;
  const prevExternalPending = externalChangePending;
  const myActionSeq = ++profileActionSeq;

  // Snapshot live edits into the active profile before splice so a failed delete restores unsaved drafts cleanly
  commitFormIntoCurrentProfile();
  const preBase = captureProfilePreBase(prevFormDirty, prevExternalPending);
  const deletedProfile = { ...profilesState[idx] };
  const deletedIdx = idx;

  profilesState.splice(idx, 1);
  pruneUntouchedDrafts();
  if (profilesState.length === 0) {
    const resolved = ensureValidProfiles({});
    profilesState = resolved.profiles;
  }
  activeProfileId = profilesState[0].id;
  const next = getActiveProfileObj();
  resetProfileDiagnosticBanners();
  populateFormFromProfile(next);
  renderProfileTabs();

  const myEditSeq = formEditSeq;
  const snapToggleSeq = { ...toggleWriteSeq };
  const payload = buildStoragePayloadFromActive();
  inFlightProfileWrites += 1;
  writeLocalConfig(payload, (err) => {
    inFlightProfileWrites = Math.max(0, inFlightProfileWrites - 1);
    if (err) {
      if (myActionSeq !== profileActionSeq) {
        pendingFailedDeletes.push({
          profile: deletedProfile,
          idx: deletedIdx,
          prevActiveId: preBase.activeId,
        });
        return;
      }
      clearStatusTimer();
      profilesState = snapshotProfiles(preBase.profiles);
      const undeletedActiveId = reinsertPendingFailedDeletes(profilesState);
      activeProfileId =
        undeletedActiveId && profilesState.some((p) => p.id === undeletedActiveId)
          ? undeletedActiveId
          : preBase.activeId;
      formDirty = preBase.formDirty;
      externalChangePending = preBase.externalPending;
      const restored = getActiveProfileObj();
      if (restored) populateFormFromProfile(restored);
      renderProfileTabs();
      $("status").textContent = "Failed to delete profile: " + err.message;
      $("status").style.color = "var(--red)";
      return;
    }
    pendingFailedDeletes.length = 0;
    committedProfilesState = snapshotProfiles(payload.profiles);
    committedActiveProfileId = payload.activeProfileId;
    commitPayloadToggles(payload, snapToggleSeq);
    if (myActionSeq !== profileActionSeq) return;
    clearStatusTimer();
    if (myEditSeq === formEditSeq) {
      formDirty = false;
    }
    externalChangePending = false;
    $("status").textContent = "Profile deleted";
    $("status").style.color = "var(--muted)";
    scheduleStatusClear(1600);
  });
}

// ═══════════════════════════════════════════════════════════════
// Active Chip Highlighting & Live Permission / Readiness Status
// ═══════════════════════════════════════════════════════════════
function syncActiveChips() {
  const url = currentBaseUrl().toLowerCase();
  document.querySelectorAll(".provider-chip").forEach((chip) => {
    const chipUrl = (chip.dataset.url || "").toLowerCase();
    chip.dataset.active = chipUrl === url ? "true" : "false";
  });

  const promptVal = $("prompt").value.trim();
  document.querySelectorAll(".tone-chip").forEach((chip) => {
    chip.dataset.active = chip.dataset.tone === promptVal ? "true" : "false";
  });
}

function refreshPermissionAndReadiness() {
  const reqSeq = ++permCheckSeq;
  const rawUrl = $("baseUrl").value.trim() || DEFAULTS.baseUrl;
  const normalized = normalizeBaseUrl(rawUrl);
  const pattern = originPatternFor(normalized);
  const hasKey = Boolean($("apiKey").value.trim());

  const permBadge = $("permBadge");
  const grantBtn = $("grant");
  const readinessBadge = $("readinessBadge");
  const readinessText = $("readinessText");

  if (!pattern) {
    permBadge.textContent = "Invalid URL";
    permBadge.dataset.tone = "error";
    grantBtn.textContent = "Allow Host Access";
    delete grantBtn.dataset.attention;
    readinessBadge.dataset.tone = "warn";
    readinessText.textContent = "Invalid Base URL";
    return;
  }

  const host = hostLabelFor(normalized);

  if (!chrome.permissions || !chrome.permissions.contains) {
    permBadge.textContent = `Access active · ${host}`;
    permBadge.dataset.tone = "ok";
    grantBtn.textContent = "Host Access Active";
    delete grantBtn.dataset.attention;
    readinessBadge.dataset.tone = hasKey ? "ok" : "warn";
    readinessText.textContent = hasKey ? "Ready" : "Missing API Key";
    return;
  }

  chrome.permissions.contains({ origins: [pattern] }, (granted) => {
    void chrome.runtime.lastError;
    if (reqSeq !== permCheckSeq) return;
    if (granted) {
      permBadge.textContent = `✓ Access active · ${host}`;
      permBadge.dataset.tone = "ok";
      grantBtn.textContent = "Host Access Active";
      delete grantBtn.dataset.attention;
    } else {
      permBadge.textContent = `Needs access · ${host}`;
      permBadge.dataset.tone = "warn";
      grantBtn.textContent = `Allow (${host})`;
      grantBtn.dataset.attention = "true";
    }

    if (!hasKey) {
      readinessBadge.dataset.tone = "warn";
      readinessText.textContent = "Missing API Key";
    } else if (!granted) {
      readinessBadge.dataset.tone = "warn";
      readinessText.textContent = "Needs Host Access";
    } else {
      readinessBadge.dataset.tone = "ok";
      readinessText.textContent = "Ready";
    }
  });
}

// ═══════════════════════════════════════════════════════════════
// Load & Save Settings
// ═══════════════════════════════════════════════════════════════
async function runLoadSettings() {
  const myLoadSeq = ++loadSeq;
  const isStale = () => myLoadSeq !== loadSeq;
  try {
    const data = await loadConfigWithMigration(isStale);
    if (data === STALE_LOAD || isStale()) return;
    if (!data) {
      storageReadFailed = true;
      clearStatusTimer();
      $("status").textContent = "Failed to load settings. Reload the page to retry.";
      $("status").style.color = "var(--red)";
      return;
    }
    const wasReadFailed = storageReadFailed;
    storageReadFailed = false;

    const vMode = data.visionMode !== false;
    const tPrev = data.translationPreview !== false;
    const sEn = data.shortcutEnabled !== false;
    committedToggles.visionMode = vMode;
    committedToggles.translationPreview = tPrev;
    committedToggles.shortcutEnabled = sEn;
    $("visionMode").checked = vMode;
    $("translationPreview").checked = tPrev;
    $("shortcutEnabled").checked = sEn;

    const resolved = ensureValidProfiles(data);
    profilesState = resolved.profiles;
    activeProfileId = resolved.activeId;
    committedProfilesState = snapshotProfiles(profilesState);
    committedActiveProfileId = activeProfileId;
    pendingFailedDeletes.length = 0;
    profileActionSeq += 1;

    resetProfileDiagnosticBanners();
    populateFormFromProfile(getActiveProfileObj());
    renderProfileTabs();
    if (externalChangePending || wasReadFailed) {
      clearStatusTimer();
      const status = $("status");
      if (status) status.textContent = "";
    }
    formDirty = false;
    externalChangePending = false;
  } catch (e) {
    if (isStale()) return;
    storageReadFailed = true;
    console.error("[X AI Reply] Storage load error:", e);
    clearStatusTimer();
    $("status").textContent = "Failed to load settings.";
    $("status").style.color = "var(--red)";
  }
}

function loadSettings() {
  const p = runLoadSettings();
  initialLoadPromise = p;
  return p;
}

async function saveSettings() {
  await ensureSettingsLoaded();
  if (storageReadFailed) {
    showStorageReadError();
    return;
  }

  const candidateUrl = currentBaseUrl();
  const pattern = originPatternFor(candidateUrl);
  if (!pattern) {
    clearStatusTimer();
    const status = $("status");
    if (status) {
      status.textContent = "Invalid Base URL — use http:// or https:// (e.g. https://api.x.ai/v1)";
      status.style.color = "var(--red)";
    }
    refreshPermissionAndReadiness();
    $("baseUrl")?.focus?.();
    return;
  }

  // Bootstrap a fallback profile if profilesState is somehow empty
  if (!Array.isArray(profilesState) || profilesState.length === 0) {
    const resolved = ensureValidProfiles({});
    profilesState = resolved.profiles;
    activeProfileId = resolved.activeId;
  }

  // Cancel any in-flight Test Connection & clear stale banners when saved credentials/model changed OR differ from an active test
  const prevActive = getActiveProfileObj();
  const nextApiKey = $("apiKey").value.trim();
  const nextModel = $("model").value.trim() || DEFAULTS.model;
  const credsChanged = Boolean(
    prevActive &&
      (normalizeBaseUrl(prevActive.baseUrl || DEFAULTS.baseUrl) !== candidateUrl ||
        String(prevActive.apiKey || "").trim() !== nextApiKey ||
        String(prevActive.model || DEFAULTS.model).trim() !== nextModel)
  );
  const activeTestMismatch = Boolean(
    activeTestCreds &&
      (activeTestCreds.baseUrl !== candidateUrl ||
        activeTestCreds.apiKey !== nextApiKey ||
        activeTestCreds.model !== nextModel)
  );
  if (credsChanged || activeTestMismatch) {
    resetProfileDiagnosticBanners();
  }

  const myActionSeq = ++profileActionSeq;
  commitFormIntoCurrentProfile();
  const active = getActiveProfileObj();
  if (!active) return;

  const myEditSeq = formEditSeq;
  const myKeyVisSeq = keyVisSeq;
  const snapToggleSeq = { ...toggleWriteSeq };

  // Build clean storage payload WITHOUT stripping _unsavedDraft before persistence succeeds (so a failed save keeps draft prunable)
  const payload = buildStoragePayloadFromActive();

  if (pattern && chrome.permissions && chrome.permissions.request) {
    // Re-enable #grant before superseding any in-flight grantHostPermission() via permGrantSeq++
    const grantBtn = $("grant");
    if (grantBtn) {
      grantBtn.disabled = false;
      if (grantBtn.textContent === "Requesting…") {
        grantBtn.textContent = "Allow Host Access";
      }
    }
    const myGrantSeq = ++permGrantSeq;
    try {
      chrome.permissions.request({ origins: [pattern] }, (granted) => {
        void chrome.runtime.lastError;
        if (myGrantSeq !== permGrantSeq) return;
        if (granted) {
          showResultBox($("grantStatus"), `Access active for ${pattern}`, "ok");
        }
        refreshPermissionAndReadiness();
      });
    } catch (e) {}
  }

  inFlightProfileWrites += 1;
  writeLocalConfig(payload, (err) => {
    inFlightProfileWrites = Math.max(0, inFlightProfileWrites - 1);
    const status = $("status");
    const saveBtn = $("save");
    const saveLabel = $("saveLabel");

    if (err) {
      if (myActionSeq !== profileActionSeq) return;
      if (pendingFailedDeletes.length > 0) {
        reinsertPendingFailedDeletes(profilesState);
        renderProfileTabs();
      }
      clearStatusTimer();
      status.textContent = "Failed to save: " + err.message;
      status.style.color = "var(--red)";
      return;
    }

    // Purge any lingering legacy plaintext API keys from chrome.storage.sync once local save succeeds
    clearLegacySyncStorage(Object.keys(DEFAULTS));
    delete active._unsavedDraft;
    delete active._draftDefaultName;
    pendingFailedDeletes.length = 0;
    committedProfilesState = snapshotProfiles(payload.profiles);
    committedActiveProfileId = payload.activeProfileId;
    commitPayloadToggles(payload, snapToggleSeq);

    if (myActionSeq !== profileActionSeq) return;
    pruneUntouchedDrafts(active.id);
    if (myEditSeq === formEditSeq) {
      const keepKeyVisible = myKeyVisSeq !== keyVisSeq && $("apiKey").type === "text";
      populateFormFromProfile(active);
      if (keepKeyVisible) setApiKeyVisibility(true);
      formDirty = false;
    }
    renderProfileTabs();
    if (myEditSeq !== formEditSeq) {
      const previewName = $("profileName").value.trim() || active.name || "Profile";
      const activeTab = $("profileTabs")?.querySelector('.profile-tab[data-active="true"]');
      if (activeTab) activeTab.textContent = previewName;
    }
    clearStatusTimer();
    externalChangePending = false;
    saveBtn.dataset.saved = "true";
    saveLabel.textContent = "Saved";
    status.textContent = `Profile "${active.name}" saved`;
    status.style.color = "var(--green)";
    refreshPermissionAndReadiness();

    if (saveBtnResetTimer) clearTimeout(saveBtnResetTimer);
    saveBtnResetTimer = setTimeout(() => {
      saveBtnResetTimer = null;
      delete saveBtn.dataset.saved;
      saveLabel.textContent = "Save Settings";
    }, 2200);
    scheduleStatusClear(2200);
  });
}

async function saveFeatureTogglesQuick(event) {
  const target = event?.target;
  const changedId =
    target && ["visionMode", "translationPreview", "shortcutEnabled"].includes(target.id)
      ? target.id
      : "";
  const intendedChecked = changedId ? Boolean(target.checked) : null;

  await ensureSettingsLoaded();
  if (storageReadFailed) {
    if (changedId) $(changedId).checked = committedToggles[changedId];
    showStorageReadError();
    return;
  }

  // Preserve the user's explicit toggle click if loadSettings() finished while awaiting
  if (changedId && intendedChecked !== null) {
    $(changedId).checked = intendedChecked;
    const mySeq = (toggleWriteSeq[changedId] = (toggleWriteSeq[changedId] || 0) + 1);
    writeLocalConfig({ [changedId]: intendedChecked }, (err) => {
      if (err) {
        if (mySeq === toggleWriteSeq[changedId]) {
          $(changedId).checked = committedToggles[changedId];
          clearStatusTimer();
          $("status").textContent = "Failed to save toggle: " + err.message;
          $("status").style.color = "var(--red)";
        }
        return;
      }
      committedToggles[changedId] = intendedChecked;
      if (mySeq === toggleWriteSeq[changedId]) {
        $(changedId).checked = intendedChecked;
      }
    });
    return;
  }

  const payload = {
    visionMode: $("visionMode").checked,
    translationPreview: $("translationPreview").checked,
    shortcutEnabled: $("shortcutEnabled").checked,
  };
  writeLocalConfig(payload, (err) => {
    if (err) {
      $("visionMode").checked = committedToggles.visionMode;
      $("translationPreview").checked = committedToggles.translationPreview;
      $("shortcutEnabled").checked = committedToggles.shortcutEnabled;
      clearStatusTimer();
      $("status").textContent = "Failed to save toggle: " + err.message;
      $("status").style.color = "var(--red)";
      return;
    }
    committedToggles.visionMode = payload.visionMode;
    committedToggles.translationPreview = payload.translationPreview;
    committedToggles.shortcutEnabled = payload.shortcutEnabled;
  });
}

// ═══════════════════════════════════════════════════════════════
// Explicit Host Permission & Connection Test
// ═══════════════════════════════════════════════════════════════
function grantHostPermission() {
  const out = $("grantStatus");
  const btn = $("grant");
  const baseUrl = currentBaseUrl();
  $("baseUrl").value = baseUrl;
  const pattern = originPatternFor(baseUrl);

  if (!pattern) {
    showResultBox(out, "Invalid Base URL: " + baseUrl, "error");
    refreshPermissionAndReadiness();
    return;
  }

  if (!chrome.permissions || !chrome.permissions.request) {
    showResultBox(out, "Permissions API is not available in this browser.", "error");
    return;
  }

  const myGrantSeq = ++permGrantSeq;
  btn.disabled = true;
  btn.textContent = "Requesting…";
  showResultBox(out, "", "ok");

  try {
    chrome.permissions.request({ origins: [pattern] }, (granted) => {
      const permErr = chrome.runtime.lastError;
      if (myGrantSeq !== permGrantSeq) return;
      btn.disabled = false;
      if (permErr) {
        showResultBox(out, permErr.message, "error");
        refreshPermissionAndReadiness();
        return;
      }
      if (granted) {
        showResultBox(out, "✓ Access granted for " + pattern, "ok");
      } else {
        showResultBox(out, "Access denied. Requests to " + pattern + " will be blocked.", "warn");
      }
      refreshPermissionAndReadiness();
    });
  } catch (e) {
    if (myGrantSeq !== permGrantSeq) return;
    btn.disabled = false;
    showResultBox(out, e?.message || "Permission request failed.", "error");
    refreshPermissionAndReadiness();
  }
}

function testConnection() {
  const out = $("testStatus");
  const btn = $("test");
  const baseUrl = currentBaseUrl();
  $("baseUrl").value = baseUrl;
  const apiKey = $("apiKey").value.trim();
  const model = $("model").value.trim() || DEFAULTS.model;
  const timeoutMs = clampTimeout($("timeout").value) * 1000;
  const pattern = originPatternFor(baseUrl);
  const idleLabel = "Test API Connection";

  activeTestCreds = { baseUrl, apiKey, model };

  if (!pattern) {
    showResultBox(out, "Invalid Base URL: " + baseUrl, "error");
    return;
  }

  if (!apiKey) {
    showResultBox(out, "API key is empty. Please enter your API key first.", "warn");
    $("apiKey").focus();
    return;
  }

  const myTestSeq = ++testConnSeq;
  if (activeTestGuardTimer) {
    clearTimeout(activeTestGuardTimer);
    activeTestGuardTimer = null;
  }
  btn.disabled = true;
  btn.textContent = "Testing…";
  showResultBox(out, "", "ok");

  let settled = false;
  let guard = null;
  const finish = (text, tone) => {
    if (settled || myTestSeq !== testConnSeq) return;
    settled = true;
    // Keep activeTestCreds populated until resetProfileDiagnosticBanners() so saving reverted creds clears stale test results
    if (guard) {
      clearTimeout(guard);
      if (activeTestGuardTimer === guard) activeTestGuardTimer = null;
      guard = null;
    }
    btn.disabled = false;
    btn.textContent = idleLabel;
    showResultBox(out, text, tone);
    refreshPermissionAndReadiness();
  };

  const dispatchTest = () => {
    if (settled || myTestSeq !== testConnSeq) return;
    // Start guard timer ONLY after host-permission prompt has finished (prevents premature timeout + zombie requests)
    guard = setTimeout(() => {
      finish("Timed out waiting for background worker response. Try reloading the extension.", "error");
    }, timeoutMs + 15000);
    activeTestGuardTimer = guard;

    try {
      chrome.runtime.sendMessage(
        {
          action: "testConnection",
          endpoint: buildEndpoint(baseUrl),
          apiKey,
          model,
          timeoutMs,
        },
        (res) => {
          // Always consume chrome.runtime.lastError BEFORE early-returning so Chrome never logs Unchecked runtime.lastError
          const lastErr = chrome.runtime.lastError;
          if (settled || myTestSeq !== testConnSeq) return;
          if (lastErr) {
            finish("Runtime error: " + lastErr.message, "error");
            return;
          }
          if (!res) {
            finish("Background worker did not respond. Reload the extension and try again.", "error");
            return;
          }
          if (!res.ok) {
            // Prefer background.js error diagnosis (timeout + probeOrigin verdict, network, no_permission, invalid_endpoint, no_key, internal)
            const msg =
              res.error ||
              (res.status
                ? `HTTP ${res.status} — ${extractUpstreamError(res.data)}`
                : extractUpstreamError(res.data));
            finish(msg, "error");
            return;
          }

          const msgObj = res.data?.choices?.[0]?.message;
          const hasThinkingArrayPart = Boolean(
            Array.isArray(msgObj?.content) &&
              msgObj.content.some((p) => p && typeof p.type === "string" && /^(?:thinking|reasoning)/i.test(p.type))
          );
          const contentStr = Array.isArray(msgObj?.content)
            ? msgObj.content
                .map((p) => {
                  if (typeof p === "string") return p;
                  if (p && typeof p === "object") {
                    if (typeof p.type === "string" && /^(?:thinking|reasoning)/i.test(p.type)) return "";
                    return p.text || p.content || "";
                  }
                  return "";
                })
                .filter(Boolean)
                .join(" ")
            : msgObj?.content;
          const rawSample =
            contentStr ||
            res.data?.choices?.[0]?.text ||
            (msgObj?.reasoning_content || msgObj?.reasoning || hasThinkingArrayPart
              ? "(reasoning model active)"
              : "");
          const hadThink = /<\/?(?:think|thinking)\b[^>]*>/i.test(String(rawSample || ""));
          let cleanSample = String(rawSample || "")
            .replace(/<think\b[^>]*>[\s\S]*?<\/think\s*>/gi, "")
            .replace(/<thinking\b[^>]*>[\s\S]*?<\/thinking\s*>/gi, "")
            .replace(/^[\s\S]*<\/(?:think|thinking)\s*>/i, "")
            .replace(/<(?:think|thinking)\b[^>]*>[\s\S]*$/gi, "")
            .trim()
            .slice(0, 60);
          if (!cleanSample && hadThink) {
            cleanSample = "(reasoning model active)";
          }
          const latencyLabel = res.latencyMs ? ` · ${res.latencyMs} ms` : "";

          finish(
            `✓ Connected (HTTP ${res.status}${latencyLabel})\nModel: ${model}${cleanSample ? ` · Reply: "${cleanSample}"` : ""}`,
            "ok"
          );
        }
      );
    } catch (e) {
      finish("Runtime error: " + (e?.message || String(e)), "error");
    }
  };

  if (chrome.permissions && chrome.permissions.request) {
    try {
      chrome.permissions.request({ origins: [pattern] }, (granted) => {
        const permErr = chrome.runtime.lastError;
        if (settled || myTestSeq !== testConnSeq) return;
        if (permErr) {
          finish("Permission error: " + permErr.message, "error");
          return;
        }
        if (!granted) {
          finish(`Host access to ${pattern} was denied.`, "warn");
          return;
        }
        dispatchTest();
      });
    } catch (e) {
      finish("Permission error: " + (e?.message || String(e)), "error");
    }
  } else {
    dispatchTest();
  }
}

// ═══════════════════════════════════════════════════════════════
// Event Wiring
// ═══════════════════════════════════════════════════════════════
document.addEventListener("DOMContentLoaded", () => {
  loadSettings();

  $("save").addEventListener("click", saveSettings);
  $("grant").addEventListener("click", grantHostPermission);
  $("test").addEventListener("click", testConnection);
  $("addProfile").addEventListener("click", addNewProfile);
  $("deleteProfile").addEventListener("click", deleteCurrentProfile);

  $("profileName").addEventListener("input", () => {
    markFormDirty();
    const cur = getActiveProfileObj();
    if (cur) {
      // Update only the live tab label (keep cur.name intact as fallback if the user empties the input)
      const previewName = $("profileName").value.trim() || cur.name || "Profile";
      const activeTab = $("profileTabs")?.querySelector('.profile-tab[data-active="true"]');
      if (activeTab) {
        activeTab.textContent = previewName;
      } else {
        renderProfileTabs();
      }
    }
  });

  $("visionMode").addEventListener("change", saveFeatureTogglesQuick);
  $("translationPreview").addEventListener("change", saveFeatureTogglesQuick);
  $("shortcutEnabled").addEventListener("change", saveFeatureTogglesQuick);

  $("clearMemory").addEventListener("click", () => {
    chrome.runtime.sendMessage({ action: "clearReplyMemory" }, (res) => {
      const err = chrome.runtime.lastError;
      const memEl = $("memoryStatus");
      if (!memEl) return;
      if (memoryStatusTimer) {
        clearTimeout(memoryStatusTimer);
        memoryStatusTimer = null;
      }
      if (err || !res || res.ok === false) {
        memEl.textContent =
          "Failed to clear memory: " + (err?.message || res?.error || "background worker did not respond");
        memEl.style.color = "var(--red)";
        return;
      }
      memEl.textContent = "✓ Reply variety memory cleared.";
      memEl.style.color = "var(--green)";
      memoryStatusTimer = setTimeout(() => {
        memoryStatusTimer = null;
        memEl.textContent =
          "Anti-Repetition Memory is active automatically (stores your last 8 replies locally so sentence structures stay fresh and varied).";
        memEl.style.color = "";
      }, 2400);
    });
  });

  $("toggleKey").addEventListener("click", () => {
    keyVisSeq += 1;
    const input = $("apiKey");
    setApiKeyVisibility(input.type !== "text");
  });

  $("timeoutRange").addEventListener("input", (e) => {
    markFormDirty();
    $("timeout").value = e.target.value;
  });
  $("timeout").addEventListener("input", (e) => {
    markFormDirty();
    $("timeoutRange").value = clampTimeout(e.target.value);
  });

  document.querySelectorAll(".provider-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      markFormDirty();
      const targetUrl = chip.dataset.url;
      const modelHint = chip.dataset.modelHint;
      $("baseUrl").value = targetUrl;
      if (modelHint) {
        $("model").placeholder = modelHint;
        const knownHints = [...document.querySelectorAll(".provider-chip")].map(
          (c) => c.dataset.modelHint
        );
        const curModel = $("model").value.trim();
        if (!curModel || knownHints.includes(curModel)) {
          $("model").value = modelHint;
        }
      }
      syncActiveChips();
      refreshPermissionAndReadiness();
    });
  });

  document.querySelectorAll(".tone-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      markFormDirty();
      $("prompt").value = chip.dataset.tone;
      syncActiveChips();
    });
  });

  $("resetPrompt").addEventListener("click", () => {
    markFormDirty();
    $("prompt").value = DEFAULTS.prompt;
    syncActiveChips();
  });

  let permDebounce = null;
  $("baseUrl").addEventListener("input", () => {
    markFormDirty();
    syncActiveChips();
    clearTimeout(permDebounce);
    permDebounce = setTimeout(refreshPermissionAndReadiness, 220);
  });

  $("apiKey").addEventListener("input", () => {
    markFormDirty();
    refreshPermissionAndReadiness();
  });
  $("model").addEventListener("input", markFormDirty);
  $("prompt").addEventListener("input", () => {
    markFormDirty();
    syncActiveChips();
  });

  // Stay live-synced with Toolbar Popup / other Settings tabs WITHOUT wiping unsaved edits or draft profiles
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local" || selfWriteDepth > 0) return;

      const toggleKeys = ["visionMode", "translationPreview", "shortcutEnabled"];
      const profileKeys = [
        "baseUrl",
        "apiKey",
        "model",
        "prompt",
        "timeout",
        "profiles",
        "activeProfileId",
      ];

      const hasToggleChange = toggleKeys.some((k) => Object.prototype.hasOwnProperty.call(changes, k));
      const hasProfileChange = profileKeys.some((k) => Object.prototype.hasOwnProperty.call(changes, k));
      if (!hasToggleChange && !hasProfileChange) return;

      // Apply feature-toggle changes granularly so toggling from popup never wipes in-progress text inputs or draft profiles
      if (Object.prototype.hasOwnProperty.call(changes, "visionMode")) {
        committedToggles.visionMode = changes.visionMode.newValue !== false;
        $("visionMode").checked = committedToggles.visionMode;
      }
      if (Object.prototype.hasOwnProperty.call(changes, "translationPreview")) {
        committedToggles.translationPreview = changes.translationPreview.newValue !== false;
        $("translationPreview").checked = committedToggles.translationPreview;
      }
      if (Object.prototype.hasOwnProperty.call(changes, "shortcutEnabled")) {
        committedToggles.shortcutEnabled = changes.shortcutEnabled.newValue !== false;
        $("shortcutEnabled").checked = committedToggles.shortcutEnabled;
      }

      if (!hasProfileChange && !storageReadFailed) return;

      if (hasUnsavedSettingsWork()) {
        externalChangePending = true;
        showExternalChangeNotice();
        return;
      }

      loadSettings();
    });
  } catch (e) {}
});
