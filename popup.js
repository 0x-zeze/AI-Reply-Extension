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
let currentConfig = { ...DEFAULTS };
let committedConfig = { ...DEFAULTS };
let profilesList = [];
let activeProfileId = "";
let profilesIdsRepaired = false;
let toneHintTimer = null;
let permCheckSeq = 0;
let permGrantSeq = 0;
let testConnSeq = 0;
let toneWriteSeq = 0;
let loadSeq = 0;
const flagWriteSeq = { visionMode: 0, translationPreview: 0, shortcutEnabled: 0 };
let profileSwitchPromise = null;
let profileSwitchSeq = 0;
let committedProfileSwitchSeq = 0;
let lastProfileSwitchOk = true;
let selfWriteDepth = 0;
let storageMigrated = false;
let canPersistFullMigration = false;
let storageReadFailed = false;
let initialLoadPromise = null;
let activeTestGuardTimer = null;

function cancelPendingQuickTest() {
  testConnSeq += 1;
  if (activeTestGuardTimer) {
    clearTimeout(activeTestGuardTimer);
    activeTestGuardTimer = null;
  }
  const testBtn = $("quickTest");
  if (testBtn) {
    testBtn.disabled = false;
    testBtn.textContent = "Test API";
  }
}

function cancelPendingQuickGrant() {
  permGrantSeq += 1;
  const grantBtn = $("quickGrant");
  if (grantBtn) {
    grantBtn.disabled = false;
  }
}

async function waitForPendingProfileSwitches(initialPending = null) {
  if (!initialPending && !profileSwitchPromise) return true;
  if (initialPending) {
    try {
      await initialPending;
    } catch (e) {}
  }
  while (profileSwitchPromise) {
    const p = profileSwitchPromise;
    try {
      await p;
    } catch (e) {}
    if (p === profileSwitchPromise) break;
  }
  return lastProfileSwitchOk;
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

function buildEndpoint(baseUrl) {
  const normalized = normalizeBaseUrl(baseUrl || DEFAULTS.baseUrl);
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

function parseBaseOrigin(baseUrl) {
  try {
    const u = new URL(normalizeBaseUrl(baseUrl));
    if (!/^https?:$/.test(u.protocol)) return null;
    return { host: u.host, pattern: u.origin + "/*" };
  } catch (e) {
    return null;
  }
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
  // Only stamp _storageV2: true once full migration succeeded or when caller explicitly provides a complete v2 payload
  const isExplicitFullWrite = payload._storageV2 === true;
  const fullPayload =
    storageMigrated || isExplicitFullWrite ? { ...payload, _storageV2: true } : { ...payload };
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

function buildFullPopupConfigPayload(overrides = {}) {
  const effectivePrompt = Object.prototype.hasOwnProperty.call(overrides, "prompt")
    ? overrides.prompt
    : currentConfig.prompt;
  const effectiveActiveId = Object.prototype.hasOwnProperty.call(overrides, "activeProfileId")
    ? overrides.activeProfileId
    : activeProfileId || "";
  const syncedProfiles =
    Array.isArray(profilesList) && profilesList.length > 0
      ? profilesList.map((p) =>
          p.id === effectiveActiveId ? { ...p, prompt: effectivePrompt } : { ...p }
        )
      : null;
  return {
    baseUrl: currentConfig.baseUrl,
    apiKey: currentConfig.apiKey,
    model: currentConfig.model,
    prompt: currentConfig.prompt,
    timeout: currentConfig.timeout,
    visionMode: currentConfig.visionMode,
    translationPreview: currentConfig.translationPreview,
    shortcutEnabled: currentConfig.shortcutEnabled,
    profiles: syncedProfiles,
    activeProfileId: effectiveActiveId,
    ...overrides,
    _storageV2: true,
  };
}

async function loadConfigWithMigration(isStale = () => false) {
  const rawLocal = await readRawArea("local");
  if (isStale()) return STALE_LOAD;
  // Guard against transient chrome.storage.local read errors — never overwrite newer v2 local data with stale v1 sync
  if (rawLocal === null) {
    canPersistFullMigration = false;
    return null;
  }

  const hasLocalV2 = Boolean(
    rawLocal._storageV2 === true ||
      hasValidProfilesList(rawLocal.profiles) ||
      Boolean(rawLocal.apiKey)
  );
  if (hasLocalV2) {
    storageMigrated = true;
    canPersistFullMigration = true;
    purgeLegacySyncOnce(rawLocal);
    return { ...DEFAULTS, ...rawLocal };
  }

  const rawSync = await readRawArea("sync");
  if (isStale()) return STALE_LOAD;
  // Guard against transient chrome.storage.sync read errors for legacy v1 users — never overwrite legacy sync keys with empty DEFAULTS
  if (rawSync === null && chrome.storage?.sync) {
    canPersistFullMigration = false;
    return null;
  }
  canPersistFullMigration = rawSync !== null;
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

  if (hasAnySyncConfig) {
    if (isStale()) return STALE_LOAD;
    const writeErr = await writeLocalConfigAsync({ ...merged, _storageV2: true });
    if (isStale()) return STALE_LOAD;
    if (!writeErr) {
      storageMigrated = true;
      clearLegacySyncStorage(defaultKeys);
    }
  } else if (rawSync !== null) {
    // Sync is verified empty — safe to stamp _storageV2 on subsequent writes
    storageMigrated = true;
  }
  return merged;
}

async function ensurePopupLoaded() {
  while (initialLoadPromise) {
    const p = initialLoadPromise;
    try {
      await p;
    } catch (e) {}
    if (p === initialLoadPromise) break;
  }
}

function extractUpstreamError(data) {
  if (!data) return "(no details)";
  if (Array.isArray(data)) return extractUpstreamError(data[0]);
  if (typeof data === "string" && data.trim()) return data.trim().slice(0, 180);
  const err = data.error;
  if (typeof err === "string" && err.trim()) return err.trim();
  if (err && typeof err === "object") {
    if (typeof err.message === "string" && err.message.trim()) return err.message.trim();
    if (typeof err.error === "string" && err.error.trim()) return err.error.trim();
    if (typeof err.code === "string" && err.code.trim()) return `Code: ${err.code.trim()}`;
    try {
      const s = JSON.stringify(err).slice(0, 180);
      if (s && s !== "{}" && s !== "[]") return s;
    } catch (e) {}
  }
  if (typeof data.message === "string" && data.message.trim()) return data.message.trim();
  if (typeof data.detail === "string" && data.detail.trim()) return data.detail.trim().slice(0, 180);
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
    if (namedParts) return namedParts.slice(0, 180);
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
    if (fallbackParts) return fallbackParts.slice(0, 180);
  }
  if (data.detail && typeof data.detail === "object" && !Array.isArray(data.detail)) {
    const sub = extractUpstreamError(data.detail);
    if (sub && sub !== "(no details)") return sub.slice(0, 180);
    try {
      const s = JSON.stringify(data.detail).slice(0, 180);
      if (s && s !== "{}" && s !== "[]") return s;
    } catch (e) {}
  }
  if (typeof data._raw === "string" && data._raw.trim()) return data._raw.trim().slice(0, 180);
  return "(no details)";
}

function setFeedback(text, tone) {
  const el = $("quickFeedback");
  if (!text) {
    el.textContent = "";
    delete el.dataset.visible;
    return;
  }
  el.textContent = text;
  el.dataset.tone = tone || "ok";
  el.dataset.visible = "true";
}

function syncTonePills(promptValue) {
  const clean = String(promptValue || "").trim();
  document.querySelectorAll(".popup-tone").forEach((btn) => {
    btn.dataset.active = btn.dataset.tone === clean ? "true" : "false";
  });
}

function syncFeatureButtons() {
  $("toggleVision").dataset.on = currentConfig.visionMode !== false ? "true" : "false";
  $("toggleTranslate").dataset.on =
    currentConfig.translationPreview !== false ? "true" : "false";
  $("toggleShortcut").dataset.on =
    currentConfig.shortcutEnabled !== false ? "true" : "false";
}

function renderProfileStrip() {
  const strip = $("popupProfiles");
  if (!strip) return;
  strip.innerHTML = "";

  if (!Array.isArray(profilesList) || profilesList.length <= 1) {
    strip.style.display = "none";
    return;
  }

  strip.style.display = "flex";
  profilesList.forEach((prof) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "prof-pill";
    const displayName =
      prof.name === "Profil Utama" ? "Main Profile" : prof.name || "Profile";
    btn.textContent = displayName;
    btn.dataset.active = prof.id === activeProfileId ? "true" : "false";
    btn.addEventListener("click", () => {
      if (prof.id === activeProfileId) return;
      activatePopupProfile(prof);
    });
    strip.appendChild(btn);
  });
}

function commitFullPopupPayload(payload, snapFlagSeq, snapToneSeq = null, snapProfileId = null) {
  for (const k of ["visionMode", "translationPreview", "shortcutEnabled"]) {
    if (!Object.prototype.hasOwnProperty.call(payload, k)) continue;
    committedConfig[k] = payload[k];
    if (snapFlagSeq && snapFlagSeq[k] === flagWriteSeq[k]) {
      currentConfig[k] = payload[k];
    }
  }
  if (Object.prototype.hasOwnProperty.call(payload, "prompt") && snapToneSeq !== null) {
    const syncedId = snapProfileId || activeProfileId;
    if (syncedId && Array.isArray(profilesList)) {
      const targetProf = profilesList.find((p) => p.id === syncedId);
      if (targetProf) targetProf.prompt = payload.prompt;
    }
    if (!snapProfileId || activeProfileId === snapProfileId) {
      committedConfig.prompt = payload.prompt;
      if (snapToneSeq === toneWriteSeq) {
        currentConfig.prompt = payload.prompt;
        syncTonePills(payload.prompt);
      }
    }
  }
  syncFeatureButtons();
}

function activatePopupProfile(prof) {
  const nextBaseUrl = normalizeBaseUrl(prof.baseUrl || DEFAULTS.baseUrl);
  const nextApiKey = prof.apiKey || "";
  const nextModel = prof.model || DEFAULTS.model;
  const nextPrompt = prof.prompt !== undefined ? prof.prompt : DEFAULTS.prompt;
  const nextTimeout = clampTimeout(prof.timeout);

  const displayName =
    prof.name === "Profil Utama" ? "Main Profile" : prof.name || "Profile";

  const partialPatch = {
    baseUrl: nextBaseUrl,
    apiKey: nextApiKey,
    model: nextModel,
    prompt: nextPrompt,
    timeout: nextTimeout,
    activeProfileId: prof.id,
    // Persist repaired/deduplicated profile IDs atomically alongside activeProfileId so Options & Popup stay aligned
    ...(profilesIdsRepaired ? { profiles: profilesList } : {}),
  };

  if (storageReadFailed || (!storageMigrated && !canPersistFullMigration)) {
    setFeedback("Storage is temporarily unavailable — please reopen popup and retry.", "error");
    return;
  }

  // If initial v1->v2 migration hasn't persisted yet, write the FULL config (profiles + toggles + _storageV2)
  const wroteFullPayload = !storageMigrated;
  const snapFlagSeq = wroteFullPayload ? { ...flagWriteSeq } : null;
  const payload = wroteFullPayload ? buildFullPopupConfigPayload(partialPatch) : partialPatch;

  // Commit in-memory state ONLY after storage write succeeds so failed writes can be retried cleanly
  const mySwitchSeq = ++profileSwitchSeq;
  let resolveSwitch;
  const switchPromise = new Promise((resolve) => {
    resolveSwitch = resolve;
  });
  profileSwitchPromise = switchPromise;

  writeLocalConfig(payload, (err) => {
    if (profileSwitchPromise === switchPromise) profileSwitchPromise = null;
    if (err) {
      if (mySwitchSeq === profileSwitchSeq) lastProfileSwitchOk = false;
      setFeedback("Failed to switch profile: " + err.message, "error");
      resolveSwitch(false);
      return;
    }
    if (mySwitchSeq < committedProfileSwitchSeq) {
      resolveSwitch(true);
      return;
    }
    committedProfileSwitchSeq = mySwitchSeq;
    if (mySwitchSeq === profileSwitchSeq) lastProfileSwitchOk = true;
    profilesIdsRepaired = false;
    cancelPendingQuickTest();
    cancelPendingQuickGrant();
    activeProfileId = prof.id;
    currentConfig.baseUrl = nextBaseUrl;
    currentConfig.apiKey = nextApiKey;
    currentConfig.model = nextModel;
    currentConfig.prompt = nextPrompt;
    currentConfig.timeout = nextTimeout;
    // Update committedConfig ONLY for fields written in `payload` so in-flight optimistic toggle writes keep accurate rollback targets
    committedConfig.baseUrl = nextBaseUrl;
    committedConfig.apiKey = nextApiKey;
    committedConfig.model = nextModel;
    committedConfig.prompt = nextPrompt;
    committedConfig.timeout = nextTimeout;
    if (wroteFullPayload) {
      commitFullPopupPayload(payload, snapFlagSeq);
    }
    renderProfileStrip();
    renderState();
    setFeedback(`✓ Switched to "${displayName}"`, "ok");
    resolveSwitch(true);
  });
}

function renderState() {
  const reqSeq = ++permCheckSeq;
  const base = normalizeBaseUrl(currentConfig.baseUrl || DEFAULTS.baseUrl);
  const parsed = parseBaseOrigin(base);
  const hasKey = Boolean(currentConfig.apiKey && currentConfig.apiKey.trim());

  $("hostValue").textContent = parsed ? parsed.host : "Invalid URL";
  $("modelValue").textContent = currentConfig.model || DEFAULTS.model;

  if (hasKey) {
    $("keyValue").textContent = "✓ Configured";
    $("keyValue").dataset.tone = "ok";
  } else {
    $("keyValue").textContent = "Not set";
    $("keyValue").dataset.tone = "warn";
  }

  syncTonePills(currentConfig.prompt);
  syncFeatureButtons();

  const badge = $("statusBadge");
  const statusText = $("statusText");
  const permBanner = $("permBanner");

  if (!parsed) {
    badge.dataset.tone = "error";
    statusText.textContent = "Invalid URL";
    delete permBanner.dataset.visible;
    return;
  }

  if (!chrome.permissions || !chrome.permissions.contains) {
    delete permBanner.dataset.visible;
    badge.dataset.tone = hasKey ? "ok" : "warn";
    statusText.textContent = hasKey ? "Ready" : "Set API Key";
    return;
  }

  try {
    chrome.permissions.contains({ origins: [parsed.pattern] }, (granted) => {
      void chrome.runtime.lastError;
      if (reqSeq !== permCheckSeq) return;
      if (!granted) {
        $("permBannerText").textContent = `Host access to ${parsed.host} is not active.`;
        permBanner.dataset.visible = "true";
        badge.dataset.tone = "warn";
        statusText.textContent = "Needs Access";
        return;
      }

      delete permBanner.dataset.visible;
      if (hasKey) {
        badge.dataset.tone = "ok";
        statusText.textContent = "Ready";
      } else {
        badge.dataset.tone = "warn";
        statusText.textContent = "Set API Key";
      }
    });
  } catch (e) {
    delete permBanner.dataset.visible;
    badge.dataset.tone = hasKey ? "ok" : "warn";
    statusText.textContent = hasKey ? "Ready" : "Set API Key";
  }
}

async function runLoadPopupData() {
  const myLoadSeq = ++loadSeq;
  const isStale = () => myLoadSeq !== loadSeq;
  const prevProfileId = activeProfileId;
  const prevBaseUrl = currentConfig.baseUrl;
  const prevApiKey = currentConfig.apiKey;
  const prevModel = currentConfig.model;

  const data = await loadConfigWithMigration(isStale);
  if (data === STALE_LOAD || isStale()) return;
  if (!data) {
    storageReadFailed = true;
    setFeedback("Failed to load settings — please reopen popup to retry.", "error");
    renderState();
    return;
  }
  const wasReadFailed = storageReadFailed;
  storageReadFailed = false;
  if (wasReadFailed) {
    setFeedback("", "ok");
  }
  currentConfig = {
    baseUrl: normalizeBaseUrl(data.baseUrl || DEFAULTS.baseUrl),
    apiKey: data.apiKey || "",
    model: data.model || DEFAULTS.model,
    prompt: data.prompt !== undefined ? upgradeLegacyPrompt(data.prompt) : DEFAULTS.prompt,
    timeout: clampTimeout(data.timeout),
    visionMode: data.visionMode !== false,
    translationPreview: data.translationPreview !== false,
    shortcutEnabled: data.shortcutEnabled !== false,
  };

  profilesIdsRepaired = false;
  if (Array.isArray(data.profiles) && data.profiles.length > 0) {
    const seenIds = new Set();
    profilesList = data.profiles
      .filter((p) => p && typeof p === "object")
      .slice(0, 6)
      .map((p, idx) => {
        const rawId = String(p.id || "").trim();
        let id = rawId;
        if (!id || seenIds.has(id)) {
          let n = seenIds.size + 1;
          do {
            id = `prof_${idx + 1}_${n++}`;
          } while (seenIds.has(id));
          profilesIdsRepaired = true;
        }
        seenIds.add(id);
        return {
          ...p,
          id,
          baseUrl: normalizeBaseUrl(p.baseUrl || DEFAULTS.baseUrl),
          prompt: p.prompt !== undefined ? upgradeLegacyPrompt(p.prompt) : DEFAULTS.prompt,
          timeout: clampTimeout(p.timeout),
        };
      });
    if (profilesList.length > 0) {
      activeProfileId = profilesList.some((p) => p.id === data.activeProfileId)
        ? data.activeProfileId
        : profilesList[0].id;
      const activeProf = profilesList.find((p) => p.id === activeProfileId) || profilesList[0];
      currentConfig.baseUrl = activeProf.baseUrl;
      currentConfig.apiKey = activeProf.apiKey || "";
      currentConfig.model = activeProf.model || DEFAULTS.model;
      currentConfig.prompt = activeProf.prompt !== undefined ? activeProf.prompt : DEFAULTS.prompt;
      currentConfig.timeout = clampTimeout(activeProf.timeout);
    } else {
      activeProfileId = "";
    }
  } else {
    profilesList = [];
    activeProfileId = "";
  }

  committedConfig = { ...currentConfig };

  // Cancel any in-flight Test API if external storage reload changed the active profile or API credentials
  if (
    prevProfileId !== activeProfileId ||
    prevBaseUrl !== currentConfig.baseUrl ||
    prevApiKey !== currentConfig.apiKey ||
    prevModel !== currentConfig.model
  ) {
    cancelPendingQuickTest();
    cancelPendingQuickGrant();
  }

  renderProfileStrip();
  renderState();
}

function loadPopupData() {
  const p = runLoadPopupData();
  initialLoadPromise = p;
  return p;
}

async function toggleBooleanFlag(key) {
  await ensurePopupLoaded();
  if (storageReadFailed) {
    setFeedback("Storage is temporarily unavailable — please reopen popup and retry.", "error");
    return;
  }
  const mySeq = (flagWriteSeq[key] = (flagWriteSeq[key] || 0) + 1);
  const nextVal = !currentConfig[key];
  currentConfig[key] = nextVal;
  syncFeatureButtons();

  const wroteFullPayload = !storageMigrated && canPersistFullMigration;
  const snapFlagSeq = wroteFullPayload ? { ...flagWriteSeq } : null;
  const snapToneSeq = wroteFullPayload ? toneWriteSeq : null;
  const snapProfileId = activeProfileId;
  const payload = wroteFullPayload
    ? buildFullPopupConfigPayload({ [key]: nextVal })
    : { [key]: nextVal };

  writeLocalConfig(payload, (err) => {
    if (err) {
      // Only roll back if this is the latest write for this flag, restoring the last persisted committedConfig value
      if (mySeq === flagWriteSeq[key]) {
        currentConfig[key] = committedConfig[key];
        syncFeatureButtons();
        setFeedback("Failed to save setting: " + err.message, "error");
      }
      return;
    }
    if (wroteFullPayload) {
      commitFullPopupPayload(payload, snapFlagSeq, snapToneSeq, snapProfileId);
    } else {
      committedConfig[key] = nextVal;
      if (mySeq === flagWriteSeq[key]) {
        currentConfig[key] = nextVal;
        syncFeatureButtons();
      }
    }
  });
}

document.addEventListener("DOMContentLoaded", () => {
  loadPopupData();

  $("open-options").addEventListener("click", () => {
    if (chrome.runtime.openOptionsPage) {
      chrome.runtime.openOptionsPage();
    } else {
      window.open(`chrome-extension://${chrome.runtime.id}/options.html`);
    }
  });

  $("toggleVision").addEventListener("click", () => toggleBooleanFlag("visionMode"));
  $("toggleTranslate").addEventListener("click", () =>
    toggleBooleanFlag("translationPreview")
  );
  $("toggleShortcut").addEventListener("click", () =>
    toggleBooleanFlag("shortcutEnabled")
  );

  $("quickGrant").addEventListener("click", async () => {
    const grantBtn = $("quickGrant");
    if (!grantBtn || grantBtn.disabled) return;
    const pendingSwitch = profileSwitchPromise;
    await ensurePopupLoaded();
    if (storageReadFailed) {
      setFeedback("Storage is temporarily unavailable — please reopen popup and retry.", "error");
      return;
    }
    if (!(await waitForPendingProfileSwitches(pendingSwitch))) return;
    if (grantBtn.disabled) return;
    const parsed = parseBaseOrigin(currentConfig.baseUrl);
    if (!parsed || !chrome.permissions || !chrome.permissions.request) return;

    const myGrantSeq = ++permGrantSeq;
    grantBtn.disabled = true;
    try {
      chrome.permissions.request({ origins: [parsed.pattern] }, (granted) => {
        const permErr = chrome.runtime.lastError;
        if (myGrantSeq !== permGrantSeq) return;
        grantBtn.disabled = false;
        if (permErr) {
          setFeedback("Permission error: " + permErr.message, "error");
          renderState();
          return;
        }
        if (granted) {
          setFeedback(`✓ Host access granted for ${parsed.host}`, "ok");
        } else {
          setFeedback("Host access was denied.", "warn");
        }
        renderState();
      });
    } catch (e) {
      if (myGrantSeq !== permGrantSeq) return;
      grantBtn.disabled = false;
      setFeedback("Permission error: " + (e?.message || "request failed"), "error");
      renderState();
    }
  });

  document.querySelectorAll(".popup-tone").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const pendingSwitch = profileSwitchPromise;
      await ensurePopupLoaded();
      if (storageReadFailed) {
        setFeedback("Storage is temporarily unavailable — please reopen popup and retry.", "error");
        return;
      }
      // Drain ALL chained in-flight profile switches; abort if the switch failed so we never mutate the old profile
      if (!(await waitForPendingProfileSwitches(pendingSwitch))) return;
      const myToneSeq = ++toneWriteSeq;
      const nextTone = btn.dataset.tone;
      const targetProfId = activeProfileId;
      const curProf =
        Array.isArray(profilesList) && profilesList.length > 0
          ? profilesList.find((p) => p.id === targetProfId)
          : null;

      currentConfig.prompt = nextTone;
      syncTonePills(nextTone);

      const nextProfiles = curProf
        ? profilesList.map((p) => (p.id === targetProfId ? { ...p, prompt: nextTone } : p))
        : null;

      const wroteFullPayload = !storageMigrated && canPersistFullMigration;
      const snapFlagSeq = wroteFullPayload ? { ...flagWriteSeq } : null;
      let patch;
      if (storageMigrated) {
        patch = { prompt: nextTone };
        if (nextProfiles) patch.profiles = nextProfiles;
      } else if (wroteFullPayload) {
        // Complete v1->v2 migration atomically so profiles are never written without top-level apiKey/baseUrl/model/toggles
        patch = buildFullPopupConfigPayload({
          prompt: nextTone,
          ...(nextProfiles ? { profiles: nextProfiles } : {}),
        });
      } else {
        // Never write bare `profiles` without top-level keys (would trip hasLocalV2 and break content.js)
        patch = { prompt: nextTone };
      }

      writeLocalConfig(patch, (err) => {
        if (err) {
          if (myToneSeq === toneWriteSeq && activeProfileId === targetProfId) {
            currentConfig.prompt = committedConfig.prompt;
            syncTonePills(committedConfig.prompt);
            setFeedback("Failed to save tone: " + err.message, "error");
          }
          return;
        }
        if (curProf) curProf.prompt = nextTone;
        if (wroteFullPayload) {
          commitFullPopupPayload(patch, snapFlagSeq, myToneSeq, targetProfId);
        } else if (activeProfileId === targetProfId) {
          committedConfig.prompt = nextTone;
          if (myToneSeq === toneWriteSeq) {
            currentConfig.prompt = nextTone;
            syncTonePills(nextTone);
          }
        }
        const hint = $("toneSavedHint");
        hint.dataset.show = "true";
        clearTimeout(toneHintTimer);
        toneHintTimer = setTimeout(() => {
          delete hint.dataset.show;
        }, 1500);
      });
    });
  });

  $("quickTest").addEventListener("click", async () => {
    const btn = $("quickTest");
    if (btn.disabled) return;
    const pendingSwitch = profileSwitchPromise;
    await ensurePopupLoaded();
    if (storageReadFailed) {
      setFeedback("Storage is temporarily unavailable — please reopen popup and retry.", "error");
      return;
    }
    if (!(await waitForPendingProfileSwitches(pendingSwitch))) return;
    if (btn.disabled) return;
    // Snapshot connection config synchronously before async permission check so reload mid-check cannot mismatch credentials
    const snapBaseUrl = currentConfig.baseUrl;
    const snapApiKey = String(currentConfig.apiKey || "").trim();
    const snapModel = currentConfig.model || DEFAULTS.model;
    const snapTimeoutMs = clampTimeout(currentConfig.timeout) * 1000;
    const parsed = parseBaseOrigin(snapBaseUrl);

    if (!parsed) {
      setFeedback("Invalid Base URL. Check Settings.", "error");
      return;
    }
    if (!snapApiKey) {
      setFeedback("API Key is not set. Click Open Settings.", "warn");
      return;
    }

    if (activeTestGuardTimer) {
      clearTimeout(activeTestGuardTimer);
      activeTestGuardTimer = null;
    }
    const myTestSeq = ++testConnSeq;
    let settled = false;
    const guard = setTimeout(() => {
      if (settled || myTestSeq !== testConnSeq) return;
      settled = true;
      activeTestGuardTimer = null;
      btn.disabled = false;
      btn.textContent = "Test API";
      setFeedback("Connection test timed out waiting for background worker.", "error");
    }, snapTimeoutMs + 15000);
    activeTestGuardTimer = guard;

    const finish = (feedbackMsg, tone, refreshState = false) => {
      if (settled || myTestSeq !== testConnSeq) return;
      settled = true;
      clearTimeout(guard);
      if (activeTestGuardTimer === guard) activeTestGuardTimer = null;
      btn.disabled = false;
      btn.textContent = "Test API";
      if (feedbackMsg) setFeedback(feedbackMsg, tone);
      if (refreshState) renderState();
    };

    btn.disabled = true;
    btn.textContent = "Testing…";
    setFeedback("", "ok");

    const runPing = () => {
      if (settled || myTestSeq !== testConnSeq) return;
      try {
        chrome.runtime.sendMessage(
          {
            action: "testConnection",
            endpoint: buildEndpoint(snapBaseUrl),
            apiKey: snapApiKey,
            model: snapModel,
            timeoutMs: snapTimeoutMs,
          },
          (res) => {
            const lastErr = chrome.runtime.lastError;
            if (settled || myTestSeq !== testConnSeq) return;
            if (lastErr) {
              finish("Runtime error: " + lastErr.message, "error");
              return;
            }
            if (!res) {
              finish("Background worker did not respond.", "error");
              return;
            }
            if (!res.ok) {
              const msg =
                res.error ||
                (res.status
                  ? `HTTP ${res.status} — ${extractUpstreamError(res.data)}`
                  : extractUpstreamError(res.data));
              finish(msg, "error");
              return;
            }
            const ms = res.latencyMs ? ` · ${res.latencyMs} ms` : "";
            finish(`✓ Connected (HTTP ${res.status}${ms})`, "ok", true);
          }
        );
      } catch (e) {
        finish("Runtime error: " + (e?.message || "Failed to contact background worker."), "error");
      }
    };

    // Check permission via contains() first so Test API never triggers a dialog that closes the popup mid-test
    if (chrome.permissions && chrome.permissions.contains) {
      try {
        chrome.permissions.contains({ origins: [parsed.pattern] }, (granted) => {
          void chrome.runtime.lastError;
          if (settled || myTestSeq !== testConnSeq) return;
          if (!granted) {
            finish(
              `Host access to ${parsed.host} is required first — click "Allow Host" above.`,
              "warn",
              true
            );
            return;
          }
          runPing();
        });
      } catch (e) {
        finish("Permission check error: " + (e?.message || "failed"), "error", false);
      }
    } else {
      runPing();
    }
  });

  const POPUP_SYNC_KEYS = [
    "baseUrl",
    "apiKey",
    "model",
    "prompt",
    "timeout",
    "visionMode",
    "translationPreview",
    "shortcutEnabled",
    "profiles",
    "activeProfileId",
    "_storageV2",
  ];
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local" || selfWriteDepth > 0) return;
      if (!POPUP_SYNC_KEYS.some((k) => Object.prototype.hasOwnProperty.call(changes, k))) return;
      loadPopupData();
    });
  } catch (e) {}
});
