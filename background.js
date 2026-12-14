// Background Service Worker — CORS-free API proxy for X AI Reply.
// v5.4.2 Global Edition: Instant Reply Popup Context & Original-Language Lock, HOOK-Locked Read-Then-Reply,
// Post-Generation Off-Context & Anti-Slop Quality Guard, Mood & Politeness Register Adaptation,
// Quote & Smart Regenerate Modes, Vision 413/Text Fallback, & Live English Translation Preview.

const API_TIMEOUT_MS = 60000;
const MIN_TIMEOUT_MS = 5000;
const MAX_TIMEOUT_MS = 180000;
const PROBE_TIMEOUT_MS = 8000;
const RETRY_DELAY_MS = 700;
const MAX_RECENT_REPLIES = 8;

function normalizeTimeout(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return API_TIMEOUT_MS;
  return Math.min(Math.max(Math.round(n), MIN_TIMEOUT_MS), MAX_TIMEOUT_MS);
}

// Unambiguous Indonesian stopwords & everyday slang (excludes cross-language/CT collisions like tp/mau/ada/dia/bang/lg/jd/dr/ga/pas/lu/gan/kl)
const ID_STOP =
  /\b(yang|yg|dan|ini|itu|tidak|nggak|gak|ngga|dengan|dgn|untuk|utk|dari|akan|sudah|udah|udh|belum|blm|bisa|juga|jg|saya|aku|gue|gw|kamu|elu|kalian|mereka|kita|kami|adalah|karena|krn|kalau|kalo|jadi|pada|atau|lebih|hanya|cuma|sangat|banget|bgt|hari|bukan|loh|lho|sih|dong|nih|tuh|kok|lah|kah|aja|saja|lagi|masih|baru|bikin|pakai|pake|lihat|liat|tahu|tau|gimana|gitu|gini|tapi|memang|emang|kayak|kaya|buat|terus|trs|banyak|semua|orang|kenapa|kapan|dimana|siapa|bagaimana|mantap|keren|parah|anjir|wkwk|wkwkwk|cuy|kak|sekarang|kemarin|besok|makin|paling|jangan|harus|perlu|mungkin|pasti|selalu|pernah|tanpa|sampai|sejak|mulai|cuan|nyangkut|serok|gokil|santuy|bener|benar|bagus|cepat|mahal|murah|beli|jual|dapet|dapat|punya|bilang|bakal|naik|turun)\b/g;

// Weak Indonesian words that collide with Portuguese/Spanish/English CT ("bom dia", "$ADA", "10M MAU", "bang") — only count alongside strong ID cues
const ID_WEAK_STOP = /\b(ada|dia|mau|bang)\b/g;

// Distinctively Indonesian (non-Malay) markers so explicit lang="ms" Malay tweets aren't hijacked as Indonesian
// (Excludes shared Malay/Indonesian SMS shorthand: yg, dgn, utk, blm, trs)
const ID_DISTINCT_FROM_MS_RE =
  /\b(nggak|gak|ngga|gue|gw|elu|banget|bgt|udah|udh|kalo|gimana|gitu|gini|dong|sih|nih|tuh|kok|loh|lho|aja|wkwk|wkwkwk|anjir|cuy|bener|dapet|pake|bikin|emang|kayak|cuan|nyangkut|serok|gokil|santuy|krn)\b/gi;

// Malay vocabulary (disjoint from ID_STOP and from FR/ES particles 'ni'/'tu'/'je' to prevent FR/ES hijacks)
const MS_STRONG_RE =
  /(?<![\p{L}\p{N}_])(tak|nak|boleh|macam|korang|awak|sebab|dekat|kena|tengah|lepas|sini|situ|cakap|benda|peluang|dah|kerana|tetapi|semalam|ramai|esok)(?![\p{L}\p{N}_])/gu;
// Colloquial 2-letter Malay particles that collide with FR/ES ('je'/'tu'/'ni') — only count when backed by strong Malay/ID cues
const MS_WEAK_PARTICLES_RE = /(?<![\p{L}\p{N}_])(ni|tu|je)(?![\p{L}\p{N}_])/gu;
// Strictly Malay-exclusive markers (not everyday Jakarta Indonesian) used to counterbalance ID_DISTINCT_FROM_MS_RE
const MS_DISTINCT_FROM_ID_RE =
  /(?<![\p{L}\p{N}_])(korang|awak|nak|cakap|kerana|tak\s+boleh|macam\s+tu|macam\s+ni)(?![\p{L}\p{N}_])/gu;

// Strict English function words (excludes cross-language tech/CT loanwords like chart/bullish/launch/update/live)
const EN_FUNC_STOP =
  /\b(the|and|is|are|was|were|be|been|being|to|of|for|with|from|into|over|after|before|about|between|through|during|without|under|again|further|then|once|here|there|when|where|why|how|all|any|both|each|few|more|most|other|some|such|nor|not|only|own|same|than|too|very|can|will|just|should|now|that|this|these|those|what|which|who|whom|whose|you|your|yours|we|our|they|their|them|it|its|he|him|his|she|her|my|have|has|had|having|do|does|did|doing|would|could|might|must|shall|but|if|because|until|while|really|think|know|looks|looking|going|never|always|every|people|still|even)\b/g;

// Distinctive English stopwords & common X/CT vocabulary (for post language detection)
const EN_STOP =
  /\b(the|and|is|are|was|were|be|been|being|to|of|for|with|at|by|from|into|over|after|before|about|between|through|during|without|under|again|further|then|once|here|there|when|where|why|how|all|any|both|each|few|more|most|other|some|such|nor|not|only|own|same|than|too|very|can|will|just|should|now|that|this|these|those|what|which|who|whom|whose|you|your|yours|we|our|they|their|them|it|its|he|him|his|she|her|my|have|has|had|having|do|does|did|doing|would|could|might|must|shall|but|if|because|until|while|out|up|down|off|get|got|make|made|new|good|great|best|still|even|back|really|think|know|see|look|looks|looking|going|never|always|every|next|last|first|people|time|year|day|week|way|work|need|want|right|well|much|many|bullish|bearish|market|chart|launch|live|update|building|build|shipping|breaking|massive|strong|landing|makes|worth|watching)\b/g;

const ID_MORPH =
  /\b(?:(?:me|ber|ter|pe|ke|se|di)[a-z]{3,}(?:kan|nya|lah)|[a-z]{3,}nya|wkwk\w*)\b/g;

const TRAD_HANZI =
  /[這們來個說對還沒發動現實際網幣鏈漲跌穩開關與為無會體國經見長門問間時機電買賣點頭後裡讓從進著樣種東車書學義]/g;
const SIMP_HANZI =
  /[这们来个说对还没发动现实际网币链涨跌稳开关与为无会体国经见长门问间时机电买卖点头后里让从进着样种东车书学义]/g;

// Unicode-aware word boundaries so accented edge letters (está, você, même, über, çok, önce, şunu, şimdi) match accurately
const ES_STOP = /(?<![\p{L}\p{N}_])(el|la|los|las|una|unos|unas|pero|como|para|por|está|están|este|esta|estos|estas|muy|más|todo|todos|puede|hace|sobre|cuando|porque|también|solo|siempre|ahora|mercado|mejor|qué)(?![\p{L}\p{N}_])/gu;
const PT_STOP = /(?<![\p{L}\p{N}_])(uma|uns|umas|não|está|estão|isso|isto|muito|mais|tudo|todos|pode|sobre|quando|porque|também|ainda|agora|você|vocês|pelo|pela|pelos|pelas|melhor|bom|até|hoje|nossa|nosso|então|fazer)(?![\p{L}\p{N}_])/gu;
const FR_STOP = /(?<![\p{L}\p{N}_])(les|des|une|dans|pour|pas|sur|avec|sont|cette|mais|plus|tout|tous|comme|c'est|quand|parce|aussi|même|très|bien|toujours|être|prêt)(?![\p{L}\p{N}_])/gu;
const DE_STOP = /(?<![\p{L}\p{N}_])(der|die|das|und|nicht|mit|auf|für|ist|sind|eine|einer|einem|auch|noch|wird|werden|aber|oder|wenn|über|mehr|sehr|jetzt)(?![\p{L}\p{N}_])/gu;
const TR_STOP = /(?<![\p{L}\p{N}_])(bir|ve|bu|için|ile|olan|olarak|daha|çok|gibi|ama|fakat|kadar|sonra|önce|var|yok|bunu|şunu|nasıl|neden|şimdi|çünkü)(?![\p{L}\p{N}_])/gu;

// Strictly Vietnamese-exclusive letters (all 50, case-insensitive; excludes bare â/ê/ô/ă shared with FR/PT/RO)
const VI_EXCLUSIVE_RE =
  /[đơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉĩịọỏốồổỗộớờởỡợụủũứừửữựỳỷỹỵ]/i;

// Chinese Hanzi strictly NOT used as modern Japanese Jōyō Kanji (excludes shared Jōyō kanji like 来/会/体/国/点/里/着/学/与/為/無/幣/還/給/誰)
const SC_NON_JA_HANZI_RE =
  /[这们个说对还没发动现实际网币链涨稳开关为无经见长门问间时机电买卖头让从进样种东车书义吗呢吧她们跟哪啥]/;
const TC_EXCLUSIVE_HANZI_RE =
  /[這們說對沒鏈裡讓體國經賣點漲穩關與會學來發實歷樣價轉變嗎她從哪]/;

const VI_ASCII_COMMON_RE =
  /^(?:anh|em|con|cho|xem|gom|mua|ngay|nhanh|hay|sao|ngon|nay|nha|chua|luon|thoi|hom|qua|trong|theo|cua|voi|cac|nhung|duoc|khong|minh|ban|qua|lam|roi|nay|kia|dang)$/i;

// True Japanese Kana (excludes U+30A0, U+30FB Katakana Middle Dot '・' common in Chinese, and U+30FC 'ー')
const KANA_RE = /[\u3041-\u3096\u30a1-\u30fa\uff66-\uff9f]/g;
const KAOMOJI_RE =
  /¯\\?_\(ツ\)_\/¯|[（(]ツ[)）]|[ヽヾ][（(][^)\n）]{1,12}[)）][ノﾉ]|[（(]づ[^)\n）]{1,16}[)）]づ|[（(]\s?[^\n()（）]{0,4}[ﾟ∀Дω▽◕ಥ益][^\n()（）]{0,8}[)）]/g;

const DOM_LANG_MAP = {
  en: { label: "English", nativeName: "English", code: "en" },
  id: { label: "Indonesian", nativeName: "Bahasa Indonesia", code: "id" },
  in: { label: "Indonesian", nativeName: "Bahasa Indonesia", code: "id" },
  ja: { label: "Japanese", nativeName: "日本語", code: "ja", cjk: true, nonLatin: true },
  ko: { label: "Korean", nativeName: "한국어", code: "ko", korean: true, nonLatin: true },
  zh: { label: "Simplified Chinese", nativeName: "简体中文", code: "zh-CN", cjk: true, nonLatin: true },
  "zh-cn": { label: "Simplified Chinese", nativeName: "简体中文", code: "zh-CN", cjk: true, nonLatin: true },
  "zh-hans": { label: "Simplified Chinese", nativeName: "简体中文", code: "zh-CN", cjk: true, nonLatin: true },
  "zh-tw": { label: "Traditional Chinese", nativeName: "繁體中文", code: "zh-TW", cjk: true, nonLatin: true },
  "zh-hk": { label: "Traditional Chinese", nativeName: "繁體中文", code: "zh-TW", cjk: true, nonLatin: true },
  "zh-hant": { label: "Traditional Chinese", nativeName: "繁體中文", code: "zh-TW", cjk: true, nonLatin: true },
  ru: { label: "Russian", nativeName: "Русский", code: "ru", nonLatin: true },
  uk: { label: "Ukrainian", nativeName: "Українська", code: "uk", nonLatin: true },
  ar: { label: "Arabic", nativeName: "العربية", code: "ar", nonLatin: true },
  th: { label: "Thai", nativeName: "ภาษาไทย", code: "th", nonLatin: true },
  hi: { label: "Hindi", nativeName: "हिन्दी", code: "hi", nonLatin: true },
  vi: { label: "Vietnamese", nativeName: "Tiếng Việt", code: "vi" },
  es: { label: "Spanish", nativeName: "Español", code: "es" },
  pt: { label: "Portuguese", nativeName: "Português", code: "pt" },
  fr: { label: "French", nativeName: "Français", code: "fr" },
  de: { label: "German", nativeName: "Deutsch", code: "de" },
  tr: { label: "Turkish", nativeName: "Türkçe", code: "tr" },
  it: { label: "Italian", nativeName: "Italiano", code: "it" },
  nl: { label: "Dutch", nativeName: "Nederlands", code: "nl" },
  pl: { label: "Polish", nativeName: "Polski", code: "pl" },
  tl: { label: "Tagalog", nativeName: "Tagalog", code: "tl" },
  ms: { label: "Malay", nativeName: "Bahasa Melayu", code: "ms" },
};

// ═══════════════════════════════════════════════════════════════
// Anti-Repetition Memory (chrome.storage.local)
// ═══════════════════════════════════════════════════════════════
function getRecentReplies() {
  return new Promise((resolve) => {
    try {
      if (!chrome.storage || !chrome.storage.local) return resolve([]);
      chrome.storage.local.get(["recentReplies"], (data) => {
        void chrome.runtime.lastError;
        const arr = Array.isArray(data?.recentReplies) ? data.recentReplies : [];
        resolve(arr);
      });
    } catch (e) {
      resolve([]);
    }
  });
}

let recentReplyWriteQueue = Promise.resolve();

function sanitizeReplyForMemory(replyText) {
  return String(replyText || "")
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^["'“”‘’「」『』`]+|["'“”‘’「」『』`]+$/g, "")
    .trim()
    .slice(0, 140);
}

function recordRecentReply(replyText) {
  const clean = sanitizeReplyForMemory(replyText);
  if (!clean || !chrome.storage || !chrome.storage.local) return Promise.resolve();

  recentReplyWriteQueue = recentReplyWriteQueue
    .catch(() => {})
    .then(
      () =>
        new Promise((resolve) => {
          try {
            chrome.storage.local.get(["recentReplies"], (data) => {
              void chrome.runtime.lastError;
              const prev = Array.isArray(data?.recentReplies) ? data.recentReplies : [];
              const filtered = prev.filter((item) => item !== clean);
              filtered.push(clean);
              const next = filtered.slice(-MAX_RECENT_REPLIES);
              chrome.storage.local.set({ recentReplies: next }, () => {
                void chrome.runtime.lastError;
                resolve();
              });
            });
          } catch (e) {
            resolve();
          }
        })
    );

  return recentReplyWriteQueue;
}

function clearRecentReplies() {
  if (!chrome.storage || !chrome.storage.local) {
    return Promise.resolve({ ok: true, count: 0 });
  }
  let result = { ok: true, count: 0 };
  recentReplyWriteQueue = recentReplyWriteQueue
    .catch(() => {})
    .then(
      () =>
        new Promise((resolve) => {
          try {
            chrome.storage.local.set({ recentReplies: [] }, () => {
              const err = chrome.runtime.lastError;
              result = err
                ? { ok: false, count: 0, error: err.message }
                : { ok: true, count: 0 };
              resolve();
            });
          } catch (e) {
            result = { ok: false, count: 0, error: e?.message || String(e) };
            resolve();
          }
        })
    );
  return recentReplyWriteQueue.then(() => result);
}

function buildAntiRepetitionBlock(recentReplies) {
  if (!Array.isArray(recentReplies) || recentReplies.length === 0) return "";
  const lines = recentReplies.slice(-6).map((r) => `- "${r}"`);
  return [
    "ANTI-REPETITION MEMORY (KEEP EVERY REPLY FRESH):",
    "Your recent replies were:",
    ...lines,
    "- Do NOT reuse the same opening words, sentence skeleton, or '[X] is good, but [Y]...' pattern as any line above.",
    "- If replying to the same post again, take a completely different angle and sentence rhythm (e.g. switch between a quick reaction, casual question, or short side observation).",
  ].join("\n");
}

// ═══════════════════════════════════════════════════════════════
// Language Detection & Output Verification
// ═══════════════════════════════════════════════════════════════
function countMatches(re, text) {
  const m = String(text || "").match(re);
  return m ? m.length : 0;
}

function stripNoiseForLang(text) {
  return String(text || "")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/\$\d+(?:[.,]\d+)?[A-Za-z]*\b/g, " ")
    .replace(/\$[A-Za-z0-9_]+/g, " ")
    .replace(/@[A-Za-z0-9_]+/g, " ")
    .replace(KAOMOJI_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeDomLang(domLang) {
  const raw = String(domLang || "").trim().toLowerCase();
  if (!raw || /^(und|zxx|qme|qht|qct|qam|art)$/.test(raw)) return "";
  if (DOM_LANG_MAP[raw]) return raw;
  const base = raw.split(/[-_]/)[0];
  return DOM_LANG_MAP[base] ? base : "";
}

function detectChineseVariant(text, normDomLang) {
  const tradHits = countMatches(TRAD_HANZI, text);
  const simpHits = countMatches(SIMP_HANZI, text);
  if (
    normDomLang === "zh-tw" ||
    normDomLang === "zh-hk" ||
    normDomLang === "zh-hant" ||
    tradHits > simpHits
  ) {
    return DOM_LANG_MAP["zh-tw"];
  }
  return DOM_LANG_MAP["zh-cn"];
}

// Strictly Japanese-exclusive kanji/terms (excludes everyday Chinese words like 参加/開始/申請/承認/速報/上場/大丈夫/発表/相場)
const JA_KANJI_HINT =
  /[々ヶ〆ヵ]|(?:仮想通貨|暗号資産|利確|損切|銘柄|円安|円高|押し目|高値掴み|含み益|含み損)/;

function detectTweetLanguage(text, domLangHint = "", options = {}) {
  const raw = String(text || "").trim();
  const normDom = normalizeDomLang(domLangHint);
  const authorName = String(options?.authorName || "").trim();
  const isAutoTranslated = Boolean(options?.isAutoTranslated);

  // If X auto-translated the post in the DOM (e.g. Japanese → English), trust the original DOM lang hint
  if (isAutoTranslated && normDom && normDom !== "en" && DOM_LANG_MAP[normDom]) {
    return DOM_LANG_MAP[normDom];
  }

  if (!raw) {
    if (normDom && DOM_LANG_MAP[normDom]) return DOM_LANG_MAP[normDom];
    return { label: "the exact same language as the target post", nativeName: "Same Language", code: "same" };
  }

  // Do NOT fall back to `|| raw` when stripNoiseForLang returns empty (e.g. "$ADA https://t.co/xyz") — avoid ticker hijacks
  const cleaned = stripNoiseForLang(raw);
  if (!cleaned) {
    if (normDom && DOM_LANG_MAP[normDom]) return DOM_LANG_MAP[normDom];
    return { label: "the exact same language as the target post", nativeName: "Same Language", code: "same" };
  }

  const kanaCount = countMatches(
    /[\u3041-\u3096\u30a1-\u30fa\uff66-\uff9f]|(?<=[\u3041-\u3096\u30a1-\u30fa\u4e00-\u9fff])\u30fc/g,
    cleaned
  );
  const hiraganaCount = countMatches(/[\u3041-\u3096]/g, cleaned);
  const hangulCount = countMatches(/[\uac00-\ud7af\u1100-\u11ff\u3130-\u318f]/g, cleaned);
  const hanziCount = countMatches(/[\u4e00-\u9fff\u3400-\u4dbf]/g, cleaned);
  const cyrCount = countMatches(/[\u0400-\u04ff]/g, cleaned);
  const arCount = countMatches(/[\u0600-\u06ff\u0750-\u077f]/g, cleaned);
  const thaiCount = countMatches(/[\u0e00-\u0e7f]/g, cleaned);
  const hiCount = countMatches(/[\u0900-\u097f]/g, cleaned);
  const otherNonCjkCount = cyrCount + arCount + thaiCount + hiCount;

  const latinWordCount = countMatches(/[A-Za-z]{2,}/g, cleaned);
  const domMetaHint = normDom ? DOM_LANG_MAP[normDom] : null;
  const domIsLatin = Boolean(domMetaHint && !domMetaHint.nonLatin && !domMetaHint.cjk && !domMetaHint.korean);
  const domIsJa = normDom === "ja";
  const domIsKo = normDom === "ko";
  const domIsChinese = Boolean(normDom && normDom.startsWith("zh"));

  const hasScNonJa = SC_NON_JA_HANZI_RE.test(cleaned);
  const hasTcNonJa = TC_EXCLUSIVE_HANZI_RE.test(cleaned);

  // Per-script dominance: never pool CJK/non-Latin scripts or use a blanket domIsNonLatin bypass (prevents cross-script & intra-CJK hijacks)
  const jaRuns = countMatches(/[\u3041-\u3096\u30a1-\u30fa\u30fc\uff66-\uff9f\u4e00-\u9fff\u3400-\u4dbf々〆ヵヶ]+/g, cleaned);
  const jpCharCount = kanaCount + hanziCount;
  const jaDominant =
    domIsJa ||
    jaRuns * 2 >= latinWordCount ||
    jpCharCount >= latinWordCount * 2 ||
    (hiraganaCount >= 2 && (jaRuns * 3 >= latinWordCount || jpCharCount >= latinWordCount));
  // Guard Chinese posts containing a lone katakana loanword ("ラーメン") or internet-slang "の"
  const chineseWithStrayKana =
    (domIsChinese || hasScNonJa || hasTcNonJa) && hanziCount > kanaCount * 2 && hiraganaCount <= 1;

  if (
    !chineseWithStrayKana &&
    !domIsKo &&
    jpCharCount > otherNonCjkCount &&
    (kanaCount * 2 >= hangulCount || (hiraganaCount >= 2 && hiraganaCount >= hangulCount)) &&
    ((kanaCount >= 2 && jaDominant) || (kanaCount === 1 && latinWordCount < 4 && !domIsLatin && jaDominant))
  ) {
    return DOM_LANG_MAP.ja;
  }

  const koRuns = countMatches(/[\uac00-\ud7af\u1100-\u11ff\u3130-\u318f]+/g, cleaned);
  const koDominant = domIsKo || koRuns * 2 >= latinWordCount || hangulCount >= latinWordCount * 2;
  if (
    !domIsChinese &&
    hangulCount > otherNonCjkCount &&
    (hangulCount > hanziCount || (domIsKo && hangulCount >= hanziCount)) &&
    ((hangulCount >= 2 && koDominant) || (hangulCount === 1 && latinWordCount < 4 && !domIsLatin && koDominant))
  ) {
    return DOM_LANG_MAP.ko;
  }

  const zhRuns = countMatches(/[\u4e00-\u9fff\u3400-\u4dbf]+/g, cleaned);
  const zhDominant =
    domIsChinese ||
    domIsJa ||
    zhRuns * 2 >= latinWordCount ||
    hanziCount >= latinWordCount * 2 ||
    (hanziCount >= 6 && hanziCount * 3 >= latinWordCount * 2);
  if (
    hanziCount > otherNonCjkCount &&
    (hanziCount >= 2 || (hanziCount === 1 && latinWordCount < 4 && !domIsLatin && !otherNonCjkCount)) &&
    zhDominant
  ) {
    // Disambiguate kanji-only Japanese posts from Chinese using strictly non-Japanese SC/TC markers
    const authorHasKana = countMatches(KANA_RE, authorName.replace(KAOMOJI_RE, "")) >= 1;
    if (
      domIsJa ||
      (!domIsChinese && !hasScNonJa && (JA_KANJI_HINT.test(cleaned) || (!hasTcNonJa && authorHasKana)))
    ) {
      return DOM_LANG_MAP.ja;
    }
    return detectChineseVariant(cleaned, normDom);
  }

  // Other non-Latin scripts: per-script DOM hints + run/character dominance (Thai is space-free, so include char threshold)
  if (
    cyrCount >= 2 &&
    cyrCount >= otherNonCjkCount - cyrCount &&
    (normDom === "ru" || normDom === "uk" || countMatches(/[\u0400-\u04ff]+/g, cleaned) * 2 >= latinWordCount)
  ) {
    if (normDom === "uk" || /[іїєґІЇЄҐ]/.test(cleaned)) return DOM_LANG_MAP.uk;
    return DOM_LANG_MAP.ru;
  }
  if (arCount >= 2 && (normDom === "ar" || countMatches(/[\u0600-\u06ff\u0750-\u077f]+/g, cleaned) * 2 >= latinWordCount)) {
    return DOM_LANG_MAP.ar;
  }
  if (
    thaiCount >= 2 &&
    (normDom === "th" ||
      countMatches(/[\u0e00-\u0e7f]+/g, cleaned) * 2 >= latinWordCount ||
      (thaiCount >= 10 && thaiCount >= latinWordCount * 2))
  ) {
    return DOM_LANG_MAP.th;
  }
  if (hiCount >= 2 && (normDom === "hi" || countMatches(/[\u0900-\u097f]+/g, cleaned) * 2 >= latinWordCount)) {
    return DOM_LANG_MAP.hi;
  }

  // Strip combining dot U+0307 so Turkish 'İ'.toLowerCase() matches 'için'
  const lower = cleaned.toLowerCase().replace(/\u0307/g, "");
  const enHits = countMatches(EN_STOP, lower);
  const enFuncHits = countMatches(EN_FUNC_STOP, lower);

  if (VI_EXCLUSIVE_RE.test(cleaned)) {
    if (normDom === "vi") return DOM_LANG_MAP.vi;
    const wordTokens = cleaned
      .replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ")
      .split(/\s+/)
      .filter((w) => /\p{L}/u.test(w));
    const viExclWords = wordTokens.filter((w) => VI_EXCLUSIVE_RE.test(w)).length;
    // Exclude Romance-shared plain acute/grave/tilde accents (é/è/à/á/ó/ú/ã) so FR/ES/PT tweets with "phở" never count as VI
    const viVocabWords = wordTokens.filter(
      (w) => VI_EXCLUSIVE_RE.test(w) || /[ăâđêôơư]/i.test(w) || VI_ASCII_COMMON_RE.test(w)
    ).length;
    const nonEnOtherDom = Boolean(normDom && normDom !== "en");
    if (nonEnOtherDom) {
      if (viExclWords >= 3 && viExclWords * 2 >= wordTokens.length) return DOM_LANG_MAP.vi;
    } else if (
      (wordTokens.length === 1 && viExclWords >= 1) ||
      (viExclWords >= 3 && viExclWords * 2 >= wordTokens.length) ||
      (viExclWords >= 1 && viVocabWords >= 3 && viVocabWords * 2 >= wordTokens.length && viVocabWords > enFuncHits * 2) ||
      (viExclWords >= 2 && enFuncHits === 0 && viVocabWords * 2 >= wordTokens.length)
    ) {
      return DOM_LANG_MAP.vi;
    }
  }

  const idStrongHits = countMatches(ID_STOP, lower);
  const idWeakHits = countMatches(ID_WEAK_STOP, lower);
  const idMorphHits = countMatches(ID_MORPH, lower);
  const hasIdDom = normDom === "id" || normDom === "in";
  const hasIdOrMsDom = hasIdDom || normDom === "ms";
  // Only count weak cross-language tokens (ada/dia/mau/bang) when backed by strong cues or explicit ID/MS DOM tag
  const effectiveIdWeak = idStrongHits > 0 || idMorphHits > 0 || hasIdOrMsDom ? idWeakHits : 0;
  // Avoid letting a lone "-nya" proper noun override an explicit non-Indonesian/non-Malay DOM lang tag
  const idScore =
    idStrongHits === 0 && idMorphHits === 1 && normDom && !hasIdOrMsDom
      ? 0
      : idStrongHits + effectiveIdWeak + idMorphHits;
  const msStrongHits = normDom === "ms" ? countMatches(MS_STRONG_RE, lower) : 0;
  const msWeakHits =
    normDom === "ms" && (idScore > 0 || msStrongHits > 0)
      ? countMatches(MS_WEAK_PARTICLES_RE, lower)
      : 0;
  // Never let FR/ES-colliding particles ('je'/'tu'/'ni') inflate Malay score when competing against FR/ES/PT stopwords
  const msStrongScore = normDom === "ms" ? idScore + msStrongHits : 0;
  const msScore = normDom === "ms" ? msStrongScore + msWeakHits : 0;
  const msDistinctHits = normDom === "ms" ? countMatches(MS_DISTINCT_FROM_ID_RE, lower) : 0;
  const idDistinctHits = normDom === "ms" ? countMatches(ID_DISTINCT_FROM_MS_RE, lower) : 0;

  const latinLangScores = [
    { key: "id", hits: idScore, strong: idStrongHits },
    { key: "es", hits: countMatches(ES_STOP, lower), strong: countMatches(ES_STOP, lower) },
    { key: "pt", hits: countMatches(PT_STOP, lower), strong: countMatches(PT_STOP, lower) },
    { key: "fr", hits: countMatches(FR_STOP, lower), strong: countMatches(FR_STOP, lower) },
    { key: "de", hits: countMatches(DE_STOP, lower), strong: countMatches(DE_STOP, lower) },
    { key: "tr", hits: countMatches(TR_STOP, lower), strong: countMatches(TR_STOP, lower) },
  ].sort((a, b) => {
    if (b.hits !== a.hits) return b.hits - a.hits;
    // Tie-break in favor of explicit DOM language hint
    const aDom = a.key === normDom || (a.key === "id" && normDom === "in") ? 1 : 0;
    const bDom = b.key === normDom || (b.key === "id" && normDom === "in") ? 1 : 0;
    return bDom - aDom;
  });

  const topLatin = latinLangScores[0];
  const isExplicitOtherLatinDom = Boolean(
    normDom &&
      normDom !== "ms" &&
      normDom !== "id" &&
      normDom !== "in" &&
      normDom !== topLatin.key &&
      DOM_LANG_MAP[normDom] &&
      !DOM_LANG_MAP[normDom].nonLatin &&
      !DOM_LANG_MAP[normDom].cjk &&
      !DOM_LANG_MAP[normDom].korean
  );
  const domScoreEntry = latinLangScores.find((x) => x.key === normDom);
  const domLangScore = domScoreEntry ? domScoreEntry.hits : 0;
  const canOverrideExplicitLatinDom =
    !isExplicitOtherLatinDom ||
    (normDom === "en"
      ? topLatin.hits >= 3 && topLatin.hits > enFuncHits
      : domScoreEntry
        ? (domLangScore === 0 ? topLatin.hits >= 3 : topLatin.hits >= Math.max(5, domLangScore * 2 + 2)) &&
          topLatin.hits > enFuncHits
        : topLatin.hits >= 4 && topLatin.hits > enFuncHits);

  // Strong non-ID Latin match (e.g. Spanish/French mistagged as lang="ms") takes precedence over Malay DOM hint
  // ONLY when it strictly exceeds Malay's unambiguous strong score (excluding FR/ES particles 'je'/'tu'/'ni')
  if (
    topLatin.key !== "id" &&
    topLatin.hits >= 2 &&
    topLatin.hits >= enFuncHits &&
    canOverrideExplicitLatinDom &&
    !(normDom === "ms" && msStrongScore >= topLatin.hits)
  ) {
    return DOM_LANG_MAP[topLatin.key];
  }

  // Respect explicit Malay DOM tag (lang="ms") when Malay/shared score >= enFuncHits and Indonesian-distinctive cues do not outweigh strictly Malay-exclusive cues
  const hasIndonesianOverride = idDistinctHits > 0 && idDistinctHits > msDistinctHits;
  if (
    normDom === "ms" &&
    !hasIndonesianOverride &&
    (enFuncHits <= 1 || msScore >= enFuncHits)
  ) {
    return DOM_LANG_MAP.ms;
  }

  const msRoutedToId = normDom === "ms" && hasIndonesianOverride;
  const minIdHits = normDom && !hasIdDom && !msRoutedToId ? 2 : 1;
  if (
    topLatin.key === "id" &&
    topLatin.hits >= minIdHits &&
    (topLatin.hits > enFuncHits || (topLatin.hits === enFuncHits && (hasIdDom || msRoutedToId)))
  ) {
    return DOM_LANG_MAP.id;
  }

  // Trust explicit non-English DOM language tag using strict enFuncHits so CT loanwords don't hijack ID/MS/IT/ES/PT/FR/DE
  if (normDom && normDom !== "en" && normDom !== "id" && normDom !== "in") {
    const domMeta = DOM_LANG_MAP[normDom];
    if (
      (domMeta && (domMeta.nonLatin || domMeta.cjk || domMeta.korean) && enFuncHits <= 2) ||
      enFuncHits <= 1 ||
      latinLangScores.some((x) => x.key === normDom && x.hits >= 1 && enFuncHits <= x.hits)
    ) {
      return domMeta;
    }
  }

  if ((normDom === "id" || normDom === "in") && enFuncHits <= 1) {
    return DOM_LANG_MAP.id;
  }

  if (enHits > idScore && (enFuncHits >= 1 || (!normDom && idScore === 0) || normDom === "en")) {
    return DOM_LANG_MAP.en;
  }

  if (normDom && DOM_LANG_MAP[normDom]) {
    return DOM_LANG_MAP[normDom];
  }

  return { label: "the exact same language as the target post", nativeName: "Same Language", code: "same" };
}

function detectScriptOnlyLang(text) {
  const s = String(text || "").replace(KAOMOJI_RE, " ");
  if (!s) return null;
  if (countMatches(KANA_RE, s) >= 1) return DOM_LANG_MAP.ja;
  if (/[\uac00-\ud7af\u1100-\u11ff\u3130-\u318f]/.test(s)) return DOM_LANG_MAP.ko;
  if (countMatches(/[\u0400-\u04ff]/g, s) >= 2) {
    return /[іїєґІЇЄҐ]/.test(s) ? DOM_LANG_MAP.uk : DOM_LANG_MAP.ru;
  }
  if (countMatches(/[\u0600-\u06ff\u0750-\u077f]/g, s) >= 2) return DOM_LANG_MAP.ar;
  if (countMatches(/[\u0e00-\u0e7f]/g, s) >= 2) return DOM_LANG_MAP.th;
  if (countMatches(/[\u0900-\u097f]/g, s) >= 2) return DOM_LANG_MAP.hi;
  return null;
}

function resolveReplyLanguage(post) {
  const p = post || {};

  // 1. If the post was translated on X ("Translated from Japanese"), preserve the author's original language
  if (p.translatedFromLang) {
    const origKey = normalizeDomLang(p.translatedFromLang);
    if (origKey && DOM_LANG_MAP[origKey]) {
      return DOM_LANG_MAP[origKey];
    }
  }

  // 2. If X auto-translated the visible text and the tweet DOM tag still holds a non-English language, preserve it
  const normTweetLang = normalizeDomLang(p.tweetLang);
  if (p.isAutoTranslated && normTweetLang && normTweetLang !== "en" && DOM_LANG_MAP[normTweetLang]) {
    return DOM_LANG_MAP[normTweetLang];
  }

  // 3. Detect directly from primary focal post content FIRST (never let a bilingual self-reply or quoted tweet hijack the main post's language!)
  const focalText = [p.articleTitle, p.tweetText, p.pollOptions].filter(Boolean).join("\n");
  const cleanedFocal = stripNoiseForLang(focalText);
  // Strip standalone number+unit / version tokens ("10x", "24h", "v2") so lead tweets defer to Step 5 self-thread
  const proseFocal = cleanedFocal
    .replace(/\b(?:\d+(?:[.,]\d+)?[A-Za-z]{1,4}|v\d+(?:\.\d+)*)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const focalHasLetters = /\p{L}/u.test(proseFocal);
  const hasNonLatinFocal =
    countMatches(KANA_RE, proseFocal) > 0 ||
    /[\uac00-\ud7af\u1100-\u11ff\u3130-\u318f\u4e00-\u9fff\u3400-\u4dbf\u0400-\u04ff\u0600-\u06ff\u0e00-\u0e7f\u0900-\u097f]/.test(
      proseFocal
    );
  const focalWords = proseFocal ? proseFocal.split(/\s+/).filter((w) => /\p{L}/u.test(w)).length : 0;
  const singleWordNonEnCue =
    focalWords === 1 &&
    (VI_EXCLUSIVE_RE.test(proseFocal) ||
      countMatches(ID_STOP, proseFocal.toLowerCase()) >= 1 ||
      countMatches(ID_MORPH, proseFocal.toLowerCase()) >= 1);

  if (focalHasLetters && (hasNonLatinFocal || focalWords >= 2 || singleWordNonEnCue)) {
    const primaryLang = detectTweetLanguage(focalText, p.tweetLang, {
      authorName: p.name,
      isAutoTranslated: p.isAutoTranslated,
    });
    if (primaryLang.code !== "same") return primaryLang;
  }

  // 4. Trust valid tweet DOM lang attribute when focal text has letters (or no self-thread continuation exists)
  if (normTweetLang && DOM_LANG_MAP[normTweetLang] && (focalHasLetters || !p.selfThreadContinuation)) {
    const hinted = detectTweetLanguage(focalText, normTweetLang, {
      authorName: p.name,
      isAutoTranslated: p.isAutoTranslated,
    });
    if (hinted.code !== "same") return hinted;
    return DOM_LANG_MAP[normTweetLang];
  }

  // 5. Fallback to author's immediate self-thread continuation for ticker/emoji/number-only lead tweets ("$INJ", "🧵👇", "1/5", "10x")
  if (p.selfThreadContinuation) {
    // Do not let X's default lang="en" on a letterless lead tweet ("$INJ 👇") bias short non-English self-thread continuations
    const threadDomHint = !focalHasLetters && normTweetLang === "en" ? "" : normTweetLang;
    const threadLang = detectTweetLanguage(p.selfThreadContinuation, threadDomHint, {
      authorName: p.name,
      isAutoTranslated: p.isAutoTranslated,
    });
    if (threadLang.code !== "same") return threadLang;
  }

  // 6. For media/emoji/ticker-only posts with no prose letters, check author's display name script BEFORE trusting a bare DOM lang="en"
  if (!focalHasLetters || !cleanedFocal || cleanedFocal.length <= 6) {
    const authorScriptLang = detectScriptOnlyLang(p.name);
    if (authorScriptLang) return authorScriptLang;
  }

  if (normTweetLang && DOM_LANG_MAP[normTweetLang]) {
    return DOM_LANG_MAP[normTweetLang];
  }

  // 7. Fallback across quoted tweet, card summary, parent thread, and image alt text
  const fallbackText = [
    focalText,
    p.selfThreadContinuation,
    p.quotedText,
    p.cardSummary,
    p.parentContext,
    p.imageAlt,
  ]
    .filter(Boolean)
    .join("\n");

  return detectTweetLanguage(fallbackText, p.tweetLang || p.quotedLang || "", {
    authorName: p.name,
    isAutoTranslated: p.isAutoTranslated,
  });
}

function stripThinkingBlocks(rawText) {
  const raw = String(rawText || "");
  let cleaned = raw;
  const hadOpenTag = /<(?:think|thinking)\b[^>]*>/i.test(raw);

  // Iteratively strip paired (including nested) <think>...</think> and <thinking>...</thinking> blocks with optional whitespace in closing tags
  let prev = "";
  let guard = 0;
  while (cleaned !== prev && guard < 8) {
    prev = cleaned;
    cleaned = cleaned
      .replace(/<think\b[^>]*>[\s\S]*?<\/think\s*>/gi, "")
      .replace(/<thinking\b[^>]*>[\s\S]*?<\/thinking\s*>/gi, "");
    guard += 1;
  }

  // Handle prefilled reasoning templates (DeepSeek-R1/QwQ/vLLM/SGLang/llama.cpp) that emit CoT + stray closing </think> without an opening tag
  const hadStrayClose = /<\/(?:think|thinking)\s*>/i.test(cleaned);
  if (hadStrayClose) {
    cleaned = cleaned.replace(/^[\s\S]*<\/(?:think|thinking)\s*>/i, "");
  }

  // Truncate everything from any remaining unclosed <think>/<thinking> tag onward so internal CoT NEVER leaks
  const hadUnclosedThink = /<(?:think|thinking)\b[^>]*>/i.test(cleaned);
  if (hadUnclosedThink) {
    cleaned = cleaned.replace(/<(?:think|thinking)\b[^>]*>[\s\S]*$/gi, "");
  }

  cleaned = cleaned.trim();
  const hadThinkTag = hadOpenTag || hadStrayClose;
  return {
    text: cleaned,
    hadThinkTag,
    hadUnclosedThink,
    hadStrayClose,
    reasoningOnly: Boolean((hadThinkTag || hadUnclosedThink) && !cleaned),
  };
}

function isReplyInExpectedLanguage(replyText, lang) {
  const raw = stripThinkingBlocks(replyText).text;
  if (!raw || !lang || lang.code === "same") return true;

  const cleanedForLatinCheck = stripNoiseForLang(raw);
  const lower = cleanedForLatinCheck.toLowerCase().replace(/\u0307/g, "");
  // Use strict English function words so natural CT/tech loanwords (chart, bullish, launch, update, live) don't false-reject
  const enFuncHits = countMatches(EN_FUNC_STOP, lower);
  const latinWords = countMatches(/\b[a-z]{3,}\b/g, lower);

  if (lang.code === "zh-CN" || lang.code === "zh-TW") {
    const hanziCount = countMatches(/[\u4e00-\u9fff\u3400-\u4dbf]/g, raw);
    if (hanziCount < 2 || countMatches(KANA_RE, raw.replace(KAOMOJI_RE, "")) >= 1) return false;
    if (enFuncHits >= 2 || (enFuncHits >= 1 && latinWords > hanziCount)) return false;
    return true;
  }
  if (lang.code === "ja") {
    const kanaCount = countMatches(KANA_RE, raw.replace(KAOMOJI_RE, ""));
    const kanjiCount = countMatches(/[\u4e00-\u9fff\u3400-\u4dbf]/g, raw);
    const jpChars = kanaCount + kanjiCount;
    if (jpChars < 2) return false;
    if (raw.length >= 6 && kanaCount === 0) return false;
    if (enFuncHits >= 2 || (enFuncHits >= 1 && latinWords > jpChars)) return false;
    return true;
  }
  if (lang.code === "ko") {
    const koChars = countMatches(/[\uac00-\ud7af\u1100-\u11ff\u3130-\u318f]/g, raw);
    if (koChars < 2 || enFuncHits >= 2 || (enFuncHits >= 1 && latinWords > koChars)) return false;
    return true;
  }
  if (lang.code === "ru" || lang.code === "uk") {
    const cyr = countMatches(/[\u0400-\u04ff]/g, raw);
    return cyr >= 3 && enFuncHits < 2;
  }
  if (lang.code === "ar") {
    const ar = countMatches(/[\u0600-\u06ff\u0750-\u077f]/g, raw);
    return ar >= 3 && enFuncHits < 2;
  }
  if (lang.code === "th") {
    const th = countMatches(/[\u0e00-\u0e7f]/g, raw);
    return th >= 3 && enFuncHits < 2;
  }
  if (lang.code === "hi") {
    const hi = countMatches(/[\u0900-\u097f]/g, raw);
    return hi >= 3 && enFuncHits < 2;
  }

  const idStrongScore = countMatches(ID_STOP, lower) + countMatches(ID_MORPH, lower);
  const idScore = idStrongScore > 0 ? idStrongScore + countMatches(ID_WEAK_STOP, lower) : 0;
  const nonLatinForeignGRe =
    /[\u3041-\u3096\u30a1-\u30fa\uff66-\uff9f\uac00-\ud7af\u1100-\u11ff\u3130-\u318f\u4e00-\u9fff\u3400-\u4dbf\u0400-\u04ff\u0600-\u06ff\u0750-\u077f\u0e00-\u0e7f\u0900-\u097f]/g;

  // Reject foreign-script replies for ALL Latin-script target languages while allowing 1–4 quoted foreign chars (e.g. 積読, 一蘭, $币安人生) or kaomoji inside a real Latin reply
  if (!lang.nonLatin && !lang.cjk && !lang.korean) {
    const strippedForForeign = raw.replace(KAOMOJI_RE, "");
    const foreignChars = countMatches(nonLatinForeignGRe, strippedForForeign);
    const latinLetterCount = countMatches(/\p{Script=Latin}/gu, cleanedForLatinCheck);
    if (
      foreignChars >= 5 ||
      (foreignChars >= 1 && foreignChars > latinLetterCount) ||
      (foreignChars >= 2 && latinLetterCount < 6) ||
      (foreignChars >= 3 && foreignChars * 3 > latinLetterCount)
    ) {
      return false;
    }
  }

  if (lang.code === "id") {
    if (enFuncHits >= 2 && idScore === 0) return false;
    if (enFuncHits >= 3 && enFuncHits > idScore * 2) return false;
    return true;
  }

  if (lang.code === "ms") {
    const msStrong = countMatches(MS_STRONG_RE, lower);
    const msWeak = idScore > 0 || msStrong > 0 ? countMatches(MS_WEAK_PARTICLES_RE, lower) : 0;
    const msScore = idScore + msStrong + msWeak;
    if (enFuncHits >= 2 && msScore === 0) return false;
    if (enFuncHits >= 3 && enFuncHits > msScore * 2) return false;
    return true;
  }

  if (lang.code === "en") {
    if (idStrongScore >= 2 && enFuncHits === 0) return false;
    return true;
  }

  if (enFuncHits >= 3) {
    if (lang.code === "vi" && !VI_EXCLUSIVE_RE.test(raw)) {
      return false;
    }
    if (lang.code === "es" && countMatches(ES_STOP, lower) === 0) return false;
    if (lang.code === "pt" && countMatches(PT_STOP, lower) === 0) return false;
    if (lang.code === "fr" && countMatches(FR_STOP, lower) === 0) return false;
    if (lang.code === "de" && countMatches(DE_STOP, lower) === 0) return false;
    if (lang.code === "tr" && countMatches(TR_STOP, lower) === 0) return false;
  }

  return true;
}

// Strip Latin-only rules ("all lowercase", "under X words") from custom prompts when targeting non-Latin scripts
function sanitizeStylePromptForLang(systemPrompt, lang) {
  const raw = String(systemPrompt || "").trim();
  if (!raw) return "";
  if (!lang || (!lang.nonLatin && !lang.cjk && !lang.korean)) return raw;

  return raw
    .replace(/\ball\s+lowercase\b[,]?\s*/gi, "")
    .replace(/\blowercase\b[,]?\s*/gi, "")
    .replace(/\bunder\s+\d+\s+words\b[,]?\s*/gi, "")
    .replace(/\s{2,}/g, " ")
    .replace(/^[,.\s]+|[,.\s]+$/g, "")
    .trim();
}

// ═══════════════════════════════════════════════════════════════
// Context, Quick Angle, & Entity Builders
// ═══════════════════════════════════════════════════════════════
// Shell/environment variables (ignored even in ALL CAPS) and common lowercase PHP/JS/shell vars (ignored when lowercase)
const SHELL_UPPER_VARS = new Set([
  "path", "home", "user", "pwd", "shell", "term", "lang", "editor", "gopath", "goroot", "node_env",
]);
const CODE_LOWER_VARS = new Set([
  "this", "var", "env", "data", "args", "null", "true", "false", "name", "value", "item", "key",
  "val", "err", "res", "req", "ctx", "ref", "scope", "state", "props", "el", "root", "id", "count",
  "index", "self", "parent", "stdout", "stderr",
]);

function isLikelyCodeVariable(rawToken) {
  const name = String(rawToken || "").replace(/^\$/, "");
  const low = name.toLowerCase();
  if (SHELL_UPPER_VARS.has(low)) return true;
  if (name !== name.toUpperCase() && CODE_LOWER_VARS.has(low)) return true;
  return false;
}

function normalizeReplyTickersUppercase(text, postTickers = []) {
  const s = String(text || "");
  if (!s || !s.includes("$")) return s;
  const postSet = new Set(
    (Array.isArray(postTickers) ? postTickers : [])
      .map((t) => String(t || "").trim().toLowerCase())
      .filter(Boolean)
  );
  return s.replace(/(?<![A-Za-z0-9_])(\$[A-Za-z][A-Za-z0-9]{1,9})(?![A-Za-z0-9_])/g, (tok) => {
    const low = tok.toLowerCase();
    if (postSet.has(low)) return tok.toUpperCase();
    if (tok === tok.toUpperCase()) return tok;
    const name = low.slice(1);
    if (SHELL_UPPER_VARS.has(name) || CODE_LOWER_VARS.has(name)) return tok;
    return tok.toUpperCase();
  });
}

function detectTickersAndProjects(text) {
  const cleaned = String(text || "").replace(/https?:\/\/\S+/gi, " ");
  const tickers = [];
  const seenTickers = new Set();
  const mentions = [];

  const tickerRe = /(?<![A-Za-z0-9_])(\$[A-Za-z][A-Za-z0-9]{1,9})(?![A-Za-z0-9_])/g;
  let m;
  while ((m = tickerRe.exec(cleaned)) !== null) {
    if (isLikelyCodeVariable(m[1])) continue;
    const upper = m[1].toUpperCase();
    if (!seenTickers.has(upper)) {
      seenTickers.add(upper);
      tickers.push(upper);
    }
  }

  const mentionRe = /(?:^|[^A-Za-z0-9_.])(@[A-Za-z0-9_]{1,15})\b/g;
  while ((m = mentionRe.exec(cleaned)) !== null) {
    mentions.push(m[1]);
  }

  return {
    tickers,
    mentions: [...new Set(mentions)],
  };
}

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

function upgradeLegacyStylePrompt(prompt) {
  const clean = String(prompt || "").trim();
  return LEGACY_PROMPT_UPGRADES[clean] || clean;
}

function buildAngleDirective(angle) {
  switch (String(angle || "auto").toLowerCase()) {
    case "agree":
      return "ANGLE — CO-SIGN: Back up the post's core point with a quick, natural reaction like someone nodding along on X. Skip cheerleading or PR praise.";
    case "ask":
      return "ANGLE — QUESTION: Ask 1 sharp, genuinely curious follow-up question about a concrete detail in the post. '?' at the end is natural.";
    case "counter":
      return "ANGLE — PUSHBACK: Raise one real-world catch, tradeoff, or dry skepticism conversationally — never a stiff essay contrast ('X is nice, but Y matters most').";
    case "witty":
      return "ANGLE — WIT: Drop a dry quip, clever meme phrasing, or light playful jab tied directly to the post. Keep it punchy and unforced.";
    default:
      return "";
  }
}

function cleanPrimaryLen(p) {
  return String(p?.tweetText || p?.articleTitle || "")
    .replace(/https?:\/\/\S+/gi, "")
    .trim().length;
}

function isReportingAboutOthers(post) {
  const p = post || {};
  const text = String(p.tweetText || "");
  if (!text) return false;
  const rawHandle = String(p.handle || "").replace(/^@/, "");
  const rawName = String(p.name || "");
  const authorHandle = rawHandle.toLowerCase();
  const splitCamelAuthor = `${rawHandle} ${rawName}`
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[._-]+/g, " ")
    .toLowerCase();
  const mentions = (text.match(/@([A-Za-z0-9_]{1,15})/g) || [])
    .map((m) => m.slice(1).toLowerCase())
    .filter((h) => h && h !== authorHandle);
  const looksLikeNewsOutlet =
    /\b(?:news|media|times|daily|journal|tribune|herald|desk|watch|alert|tempo|kompas|detik|kumparan|cnn|cnbc|antara|katadata|tirto|narasi|liputan6|suara|republika|nikkei|nhk|yonhap|bloomberg|reuters|forbes|techcrunch|theverge)\b/i.test(
      splitCamelAuthor
    ) ||
    /\b(?:post|press|wire)\b/i.test(
      // Avoid matching software/product brand names like PostHog, WordPress, WireGuard
      splitCamelAuthor.replace(/\b(?:post\s*hog|word\s*press|wire\s*guard)\b/gi, "")
    ) ||
    /^(?:tempo|kompas|detik|kumparan|katadata|tirto|liputan6|republika|coindesk|cointelegraph|blockworks|decrypt|theblock)/i.test(
      authorHandle
    );

  // First-person launch/ship/partnership posts (including straight & curly apostrophe contractions & adverbs: "We’re officially launching...") are NOT 3rd-party news reports
  const isFirstPersonLaunch =
    /\b(?:(?:we(?:['’]re|\s+are)|i(?:['’]m|\s+am))\s+(?:(?:just|finally|officially|super|so|very|really|also|now)\s+)?(?:(?:excited|thrilled|proud|happy|pleased)\s+to\s+(?:launch|ship|build|release|announce|partner|integrate|introduce|team\s+up|open|roll\s+out|share|unveil)|(?:launching|shipping|releasing|partnering|integrating|announcing|introducing|rolling\s+out))|(?:we(?:['’]ve|\s+have)?|i(?:['’]ve|\s+have)?)\s+(?:(?:just|finally|officially)\s+)?(?:launched|shipped|built|released|announced|partnered|integrated|introduced|teamed\s+up|opened|rolled\s+out))\b|\b(?:our|my)\s+(?:new|v\d[\w.]*|latest|integration|partnership|launch|mainnet|testnet|upgrade|product|app|protocol|feature|release)\b/i.test(
      text
    );
  if (isFirstPersonLaunch && !looksLikeNewsOutlet) {
    return false;
  }

  const looksLikeNewsLead =
    /^(?:(?:🔥|🚨|⚡|📢|👀)\uFE0F?\s*){0,3}(?:breaking|just in|update|alert|new|report|reportedly|resmi|terbaru|速報|快讯|속보)\s*[:：—-]/i.test(
      text.trim()
    ) ||
    /\b(?:stated|stating|called|announced|contributed|reported|according to|says|said|menutup|menetapkan|mengumumkan|melaporkan|mencatat|mengungkap|menyebut|menahan|membongkar|kata|ujar|menurut)\b/i.test(
      text
    );
  return (looksLikeNewsLead && mentions.length >= 1) || (looksLikeNewsOutlet && looksLikeNewsLead);
}

function isCondolenceRip(text) {
  const s = String(text || "");
  if (!/\brip\b/i.test(s)) return false;

  // /u is mandatory: without it, astral emoji classes match lone UTF-16 surrogates shared by almost every emoji
  const hasStrongBereavement =
    /\b(?:rest\s+in\s+peace|passed\s+away|died|funeral|fly\s+high|gone\s+too\s+soon|condolences|cancer|heaven|heartbroken|mourning|memorial)\b|[🕊💐🖤]/iu.test(
      s
    );
  const hasHumor = /\b(?:lmao|lmfao|lol|rofl|haha+|wkwk\w*)\b|[😂🤣💀]/iu.test(s);

  // Explicit bereavement cues ("RIP up in heaven dad 🕊️", "cancer can rip a family apart, RIP uncle 🕊️") win unless joking
  if (hasStrongBereavement && !hasHumor) return true;

  // Exclude verb/idiom/casual-slang/bear-roast usages
  if (
    /\b(?:to|will|gonna|going\s+to|about\s+to|ready\s+to|finna|bout\s+to|let\s+(?:it|this|em|them)|watch\s+(?:it|this)|can|could|might|may|would|should|gotta)\s+rip\b/i.test(
      s
    ) ||
    /\brip[-\s](?:off|out|apart|open|up|down|away|into|higher|upward|through|past|above|straight|hard|faces?|shorts?|bears?)\b/i.test(
      s
    ) ||
    /\brip\s+(?:to\s+(?:all\s+)?(?:the\s+)?)?(?:shorts?|bears?|faders?|doubters?|sellers?|paper\s+hands)\b/i.test(s) ||
    /\brip\s+(?:my|our|your|his|her|their)\s+(?:sleep|schedule|wallet|bank|inbox|dms?|notifs?|notifications?|mentions?|weekend|diet|battery|phone|eyes|ears|grades?|gpa|productivity|sanity|free\s+time|spine|knees|back|portfolio|bags?|account)\b/i.test(
      s
    )
  ) {
    return false;
  }

  // Laughing/skull jokes ("lmao rip my friend 😂💀", "rip brother 😂💀") are memes, not bereavement
  if (hasHumor) return false;

  const hasSoftBereavement =
    /\b(?:passed|family|prayers|grandma|grandpa|grandmother|grandfather|mom|dad|mother|father|brother|sister|uncle|aunt|friend|dog|cat|pet|angel|miss\s+you)\b/i.test(
      s
    );
  if (hasSoftBereavement) return true;

  const hasMarketHype =
    /\$[A-Za-z][A-Za-z0-9]{1,9}\b|\b(?:bullish|bearish|bears?|bulls?|shorts|longs|green\s+candle|red\s+candle|breakout|pump|ath|crypto|btc|eth|sol|chart|squeeze|rally)\b/i.test(
      s
    );
  if (hasMarketHype) return false;

  return true;
}

function detectPostMood(post) {
  const p = post || {};
  const primary = [p.articleTitle, p.tweetText, p.selfThreadContinuation].filter(Boolean).join(" ").trim();
  const full = [primary, p.quotedText, p.cardSummary].filter(Boolean).join(" ").trim();
  const cleanedPrimary = primary.replace(/https?:\/\/\S+/gi, "").replace(/@[A-Za-z0-9_]+/g, "").trim();

  // 1. Sensitive / bad news / condolences / hack / rug — highest priority so tone is never tone-deaf
  if (
    /\b(r\.i\.p|passed away|rest in peace|sorry for your loss|condolences|got hacked|was hacked|wallet drained|got drained|got rugged|exploited for|lost everything|laid off|diagnosed with|hospitalized|innalillahi|turut berduka|belasungkawa|kena hack|kena drain|kena scam|ketipu|duka cita)\b/i.test(
      full
    ) ||
    isCondolenceRip(full) ||
    /(ご冥福|お悔やみ|亡くな|ハッキング被害|抜かれた|詐欺被害|삼가 고인의 명복|해킹 당|털렸|节哀|被盗|黑客攻击|跑路了)/.test(
      full
    )
  ) {
    return "sensitive";
  }

  // 2. Ultra-short greeting / check-in ("gm", "gn", "おはよう", "pagi") with no rich body/media
  const hasRichAttachment = Boolean(
    p.quotedText || p.pollOptions || p.cardSummary || p.articleTitle || (Array.isArray(p.imageUrls) && p.imageUrls.length > 0)
  );
  if (
    !hasRichAttachment &&
    cleanedPrimary.length > 0 &&
    cleanedPrimary.length <= 28 &&
    /^(?:gm+|gn+|good morning|good night|happy (?:friday|weekend|monday|new year)|pagi+|selamat pagi|malam+|おはよう(?:ございます)?|おやすみ(?:なさい)?|좋은\s*아침|잘\s*자|早安|晚安|早上好)[!~.\s☀️🌙☕]*$/i.test(
      cleanedPrimary
    )
  ) {
    return "greeting";
  }

  // 3. Meme / joke / shitpost / light sarcasm
  if (
    /\b(lmao|lmfao|bro really|ain't no way|aint no way|pov:|me when|crying rn|i'm crying|im dead|wkwk\w*|ngakak|receh|kocak|lawak)\b/i.test(
      primary
    ) ||
    /(草+|ワロタ|わろた|笑った|面白すぎ|ㅋㅋ{2,}|ㅎㅎ{2,}|웃겨|笑死|哈哈{2,}|离谱)/.test(primary)
  ) {
    return "meme";
  }

  // 4. Personal win / author's own build/launch/milestone (not a 3rd-party news reporter)
  if (
    !isReportingAboutOthers(p) &&
    (/\b(i built|i just built|i made|we just launched|we launched|just shipped|finally shipped|finally launched|my first|happy birthday|hit \d+[kmb]?\s+(?:users|followers|stars)|after \d+\s+(?:months|weeks|years) of)\b/i.test(
      primary
    ) ||
      /\b(baru rilis|akhirnya rilis|akhirnya kelar|bikin sendiri|ulang tahun)\b/i.test(primary) ||
      /(リリースしました|公開しました|作りました|誕生日|출시했습니다|만들었습니다|생일|发布了|上线了|开源了)/.test(
        primary
      ))
  ) {
    return "milestone";
  }

  // 5. Venting / hot take / strong opinion
  if (
    /\b(unpopular opinion|hot take|sick of|tired of|why is everyone|honestly tired|capek banget|kesel banget|heran deh|jujur aja)\b/i.test(
      primary
    ) ||
    /(正直なところ|マジで無理|イライラ|솔직히|진짜 답답|说实话|受不了)/.test(primary)
  ) {
    return "vent";
  }

  return "neutral";
}

function detectSocialRegister(post, lang, mood) {
  if (mood === "sensitive") return "empathetic";
  const text = [post?.articleTitle, post?.tweetText, post?.selfThreadContinuation].filter(Boolean).join(" ");

  if (lang?.code === "ja") {
    const hasPolite =
      /(です|ます|ました|ません|いたします|お知らせ|発表|公式|ありがとうございま|よろしくお願い|ご案内)/.test(text) ||
      isReportingAboutOthers(post);
    const hasStrongCasual = /(草|ワロタ|わろた|だよ|じゃん|マジ|やばい|だわ|すぎる|w$|\sw\b)/.test(text);
    if (hasStrongCasual && !hasPolite) return "casual";
    if (hasPolite) return "polite_casual";
    return "soft_polite";
  }

  if (lang?.code === "ko") {
    const hasPolite = /(요[.!?\s]?$|습니다|니다|감사합니다|발표|공지|안내|해요|네요|세요)/.test(text) || isReportingAboutOthers(post);
    const hasBanmal = /(ㅋㅋ|ㅎㅎ|미쳤|개쩐|존나|실화냐|어이없)/.test(text) && !hasPolite;
    if (hasBanmal) return "casual";
    return "polite_casual";
  }

  if (lang?.code === "id") {
    const hasSlang = /\b(gw|gue|lu|elu|wkwk\w*|anjir|bgt|banget|cuy|bro|nih|sih|gak|nggak|udah|emang|dong|lah|kocak|santuy)\b/i.test(
      text
    );
    const hasFormal =
      /\b(saya|anda|resmi|mengumumkan|pemerintah|berdasarkan|terima kasih|selamat kepada|dilaporkan|menutup|menetapkan|mencatat|mengungkap|menyebarkan|menurut|terkait|terhadap|ribu|juta|miliar|triliun|persen)\b/i.test(
        text
      ) || isReportingAboutOthers(post);
    if (hasFormal && !hasSlang) return "semi_casual";
    return "casual";
  }

  return "casual";
}

function computeDynamicTemperature({ angle, mood, hasMetrics, isRegenerate, hasUserSeed }) {
  let temp = 0.72;
  const a = String(angle || "auto").toLowerCase();
  if (mood === "sensitive") {
    temp = 0.45;
  } else if (hasUserSeed) {
    temp = 0.6;
  } else if (a === "ask") {
    temp = 0.55;
  } else if (a === "witty" || mood === "meme") {
    temp = 0.78;
  } else if (a === "counter") {
    temp = 0.75;
  } else if (mood === "greeting") {
    temp = 0.74;
  } else if (hasMetrics) {
    temp = 0.66;
  }
  if (isRegenerate) {
    temp = Math.min(mood === "sensitive" ? 0.58 : 0.88, temp + 0.12);
  }
  return Number(temp.toFixed(2));
}

function analyzePostIntent(post, angle = "auto", visionAttached = false, mood = "neutral", register = "casual", options = {}) {
  const p = post || {};
  const primary = [p.articleTitle, p.tweetText, p.selfThreadContinuation, p.pollOptions]
    .filter(Boolean)
    .join(" ");
  const full = [primary, p.quotedText, p.cardSummary, p.imageAlt, p.parentContext]
    .filter(Boolean)
    .join(" ");

  const cues = [];

  if (p.composerMode === "quote") {
    cues.push(
      "COMPOSER MODE — QUOTE POST: You are writing a Quote Post shown to your OWN followers, NOT a direct reply to the author. Make the commentary stand on its own as a crisp reaction to the quoted post."
    );
  }

  const explicitAngle = buildAngleDirective(angle);
  if (explicitAngle) {
    if (mood === "sensitive" && String(angle).toLowerCase() === "witty") {
      cues.push(
        "MOOD OVERRIDE — SENSITIVE POST: This post involves loss, bad news, or a hack. Stay respectful and empathetic — do NOT joke, roast, or sound flippant."
      );
    } else {
      cues.push(explicitAngle);
    }
  }

  if (options.userSeed) {
    cues.push(
      `USER'S DRAFT IDEA (HIGH PRIORITY): The user already typed "${options.userSeed}" as their rough direction. Express THAT exact point naturally and concisely in the target language while staying strictly faithful to the post facts.`
    );
  } else if (options.previousDraft) {
    cues.push(
      `REGENERATE — FRESH ANGLE REQUIRED: The user rejected your previous draft "${options.previousDraft}". Pick a COMPLETELY different detail, angle, and sentence skeleton — do NOT reword the old draft.`
    );
  }

  if (mood === "sensitive") {
    cues.push(
      "MOOD — SENSITIVE / BAD NEWS: Keep it brief, sincere, and grounded. Zero jokes, zero sarcasm, zero hype slang ('lol', 'ngl', 'wkwk', '草')."
    );
  } else if (mood === "greeting") {
    cues.push(
      "MOOD — QUICK GREETING: This is a short greeting/check-in. Return an effortless, warm 1-line greeting matching their vibe — do NOT overthink or invent a topic."
    );
  } else if (mood === "meme") {
    cues.push(
      "MOOD — MEME / HUMOR: Play along with the joke or absurdity lightly like a human scrolling X — NEVER explain the joke or reply with a stiff serious lecture."
    );
  } else if (mood === "milestone") {
    cues.push(
      "MOOD — PERSONAL MILESTONE/LAUNCH: Give genuine, low-key props tied to what they actually built/achieved — avoid generic PR hype."
    );
  } else if (mood === "vent") {
    cues.push(
      "MOOD — VENT / HOT TAKE: Match the candid conversational energy without sounding preachy or lecturing."
    );
  }

  if (p.communityNote) {
    cues.push(
      "FACT CHECK — COMMUNITY NOTE: Readers added verified context/correction below the post. Factor that correction into your take and NEVER endorse claims contradicted by the Community Note."
    );
  }

  if (isReportingAboutOthers(p)) {
    cues.push(
      "AUTHOR ROLE — NEWS/REPORTER: The post author is reporting news or quoting other people/projects. React to the actual news, numbers, or claim itself — do NOT congratulate or address the reporter as if they built it."
    );
  }

  const isPoll = Boolean(p.pollOptions);
  const isQuestion =
    /[?？](\s|$)/.test(primary) ||
    /\b(thoughts|wdyt|what do you think|which one|agree or disagree|menurut kalian|menurut lo|gimana menurut|pilih mana|setuju gak)\b/i.test(
      primary
    ) ||
    /(怎么看|觉得呢|哪个好|是不是|どう思う|どう思いますか|どっち|어떻게 생각|어떤가요|맞나요)/.test(primary);

  if (!explicitAngle && !options.userSeed && mood !== "greeting" && mood !== "sensitive") {
    if (isPoll) {
      cues.push(
        "REACTION CUE — POLL: Pick one option actually listed in Poll Choices and give a quick gut reason why."
      );
    } else if (isQuestion) {
      cues.push(
        "REACTION CUE — QUESTION: Directly answer the author's exact question in a casual way."
      );
    }
  }

  const hasMetrics =
    /(\b\d+(?:[.,]\d+)?\s*(?:%|x|bps|k|m|b|t|ms|tps|digits?)\b|\b(?:double|triple)\s+digits?\b|\$\d+(?:[.,]\d+)?\s*(?:k|m|b|t)?\b|\b(?:tvl|ath|volume|revenue|inflow|outflow|apr|apy|fdv|mcap|dau|mau)\b|(?:新高|突破|暴涨|急増|돌파|급등))/i.test(
      full
    );
  const isMarketAction =
    /(\b(?:bears?|bulls?|bullish|bearish|candles?|wick|dip|dips|bought the dip|breakout|pump|pumping|dump|short\s*squeeze|shorts|longs|support|resistance|positions?|bags?|2\s*digits|double\s*digits|ath|reversal|accumulation|retest)\b|\b(?:serok|pucuk|nyangkut|cuan)\b|(?:押し目|利確|損切|陽線|陰線|ショート|ロング|爆上げ|抄底|拉盘|砸盘|多头|空头|롱|숏|눌림목|불장))/i.test(
      primary
    );
  const hasSubstantiveText = cleanPrimaryLen(p) >= 20;
  if (visionAttached) {
    if (hasSubstantiveText) {
      cues.push(
        "TEXT + IMAGE SYNERGY: Read BOTH Post Text and the attached image(s) carefully. If an image is a chart, candlestick, table, screenshot, or diagram with real data/text, combine that visual detail with the post text. If an image is just a project logo, banner, or decorative graphic, focus primarily on the main news/point in Post Text — NEVER ignore the text to comment solely on a logo shape or graphic design unless the text itself is about design."
      );
    } else {
      cues.push(
        "IMAGE-PRIMARY POST: The post relies mostly on the attached image(s). Inspect every legible detail in the image(s) — text, numbers, chart movement, meme joke, UI, or scene — and react directly to what is actually shown."
      );
    }
    cues.push(
      "VISUAL GROUNDING: Only mention visual details you can CLEARLY see/read in the attached image(s). Never guess blurry numbers or invent off-screen details."
    );
  } else if (p.mediaType === "Image/Chart Post" && !p.imageAlt) {
    cues.push(
      "MEDIA NOTICE: The image could not be viewed directly — react ONLY to the written text/caption provided. NEVER pretend you saw the image or chart."
    );
  } else if (hasMetrics || p.imageAlt) {
    cues.push(
      "DATA GROUNDING: Only cite numbers or details explicitly present in TWEET CONTEXT — never extrapolate or invent extra numbers."
    );
  }

  if (isMarketAction && mood !== "sensitive" && mood !== "greeting") {
    cues.push(
      "REACTION CUE — MARKET / PRICE ACTION: React directly to the specific move, dip entry, bear squeeze, or price target in the post — skip generic hype or empty subtweets."
    );
  }

  if (p.mediaType === "Video Post") {
    cues.push(
      "VIDEO NOTICE: You cannot watch the video itself (at most a static thumbnail may be attached). React ONLY to the caption/text/visible thumbnail — NEVER pretend you watched the video or heard audio."
    );
  }

  const isShipOrCollab =
    /(\b(?:live on|launching|launched|introducing|announcing|integrated|integration|partnering|partnership|landing on|now available|mainnet|testnet|upgrade|shipped|rollout|going live)\b|(?:上线|推出|集成|合作|主网|公開|連携|ローンチ|출시|통합|메인넷|상장))/i.test(
      full
    );
  if (isShipOrCollab && !explicitAngle && !options.userSeed && mood !== "sensitive") {
    cues.push(
      "REACTION CUE — LAUNCH/NEWS: Give a sharp human reaction to what this update actually changes — NEVER write a PR headline summary ('X is actively shaping the future of...') or tack a bare $TICKER onto the end."
    );
  }

  if (p.quotedText) {
    cues.push(
      "CONTEXT CUE — QUOTE TWEET: Keep both the author's caption and the quoted post aligned — respond to the author's actual point about the quote."
    );
  }

  if (p.selfThreadContinuation) {
    cues.push(
      "CONTEXT CUE — SELF-THREAD: The author continued their point right below the main post; use that continuation to understand the full picture."
    );
  }

  if (p.parentContext) {
    cues.push(
      "CONTEXT CUE — THREAD: Use Earlier Thread Context only for background accuracy; reply directly to MAIN POST."
    );
  }

  if (p.topReplies) {
    cues.push(
      "COMMUNITY VIBE — TOP REPLIES: Use top replies ONLY to pick up hidden context, sarcasm, or native X conciseness and avoid repeating another commenter. NEVER reply to a commenter instead of MAIN POST or imitate shill-bot replies."
    );
  }

  if (cues.length === 0) {
    cues.push(
      "REACTION CUE — CONTEXT-LOCKED: Match the post's mood and react directly to one concrete angle actually in the post."
    );
  }

  return { intentBlock: cues.join("\n"), hasMetrics };
}

function buildEntityAnchor(post, detected, mood = "neutral") {
  const p = post || {};
  const cleanAuthorHandle = String(p.handle || "").replace(/^@/, "").trim();
  const cleanAuthorName = String(p.name || "").trim();

  const tickers = (Array.isArray(detected?.tickers) ? detected.tickers : []).map((t) =>
    String(t || "").toUpperCase()
  );
  const mentionNames = (Array.isArray(detected?.mentions) ? detected.mentions : [])
    .map((h) => h.replace(/^@/, ""))
    .filter((h) => h.toLowerCase() !== cleanAuthorHandle.toLowerCase());

  const hints = [];
  if (tickers.length > 0) {
    hints.push(`tickers: ${tickers.join(", ")}`);
  }
  if (mentionNames.length > 0) {
    hints.push(`mentioned: ${mentionNames.join(", ")}`);
  }
  if (cleanAuthorName || cleanAuthorHandle) {
    hints.push(
      `author: ${[cleanAuthorName, cleanAuthorHandle ? `(@${cleanAuthorHandle})` : ""].filter(Boolean).join(" ")}`
    );
  }

  if (tickers.length > 0 && mood !== "sensitive" && mood !== "greeting") {
    const primaryTickers = tickers.slice(0, 2).join(" / ");
    const lowerSample = tickers[0].toLowerCase();
    return [
      `TOPIC ANCHOR (${hints.join(" | ")}):`,
      `- TICKER PRIORITY: This post explicitly features ${primaryTickers} — prioritize weaving ${primaryTickers} naturally inside your reply sentence (as subject or mid-sentence) in ALL CAPS (e.g. ${tickers[0]}, NEVER lowercase like ${lowerSample}).`,
      `- Keep it natural and conversational — NEVER slap a bare '${tickers[0]}' onto the end after punctuation like a shill bot, and skip raw '@handle' tags.`,
    ].join("\n");
  }

  if (tickers.length > 0 || mentionNames.length > 0) {
    return [
      `TOPIC ANCHOR (${hints.join(" | ")}):`,
      "- Ground your reply in the post's real subject (ticker, actor, claim, metric, or chart move) so it clearly belongs under THIS tweet.",
      "- Always write any ticker in ALL CAPS (e.g. $BTC, NEVER lowercase like $btc), weave it naturally into the sentence instead of tacking it onto the end, and skip raw '@handle' tags.",
    ].join("\n");
  }

  return [
    `TOPIC ANCHOR${hints.length ? ` (${hints.join(" | ")})` : ""}:`,
    "- React to ONE specific claim, noun, or moment in the post so it unmistakably fits this exact tweet.",
  ].join("\n");
}

function hasReadableTextContext(post) {
  const p = post || {};
  return Boolean(
    String(p.tweetText || "").trim() ||
      String(p.selfThreadContinuation || "").trim() ||
      String(p.articleTitle || "").trim() ||
      String(p.pollOptions || "").trim() ||
      String(p.quotedText || "").trim() ||
      String(p.cardSummary || "").trim() ||
      String(p.imageAlt || "").trim()
  );
}

function formatPostBlock(post, attachedImageCount = 0) {
  const p = post || {};
  const lines = ["=== TWEET CONTEXT ==="];

  if (p.parentContext) {
    lines.push("EARLIER THREAD ABOVE (background context ONLY — do NOT reply to this instead of the main post):\n" + p.parentContext);
    lines.push("---");
  }

  lines.push(
    p.composerMode === "quote"
      ? "POST YOU ARE QUOTING TO YOUR FOLLOWERS (read carefully first):"
      : "MAIN POST YOU ARE REPLYING TO (read this carefully first):"
  );
  if (p.name || p.handle) {
    lines.push("Author: " + [p.name, p.handle].filter(Boolean).join(" ").trim());
  }
  if (p.timestamp) {
    lines.push("Posted: " + p.timestamp);
  }
  if (p.translatedFromLang) {
    lines.push("Original Untranslated Language of Post: " + p.translatedFromLang);
  } else if (p.tweetLang) {
    lines.push("Detected Tweet Language Tag: " + p.tweetLang);
  }
  if (p.replyTo) {
    lines.push("Thread Participants: " + p.replyTo);
  }
  if (p.mediaType) {
    lines.push("Post Format: " + p.mediaType);
  }
  if (attachedImageCount > 0) {
    const mainCnt = Number(p.mainImageCount || 0);
    const quoteCnt = mainCnt > 0 && attachedImageCount > mainCnt ? attachedImageCount - mainCnt : 0;
    const imgSummary =
      quoteCnt > 0
        ? `${attachedImageCount} image(s) attached below (${mainCnt} from main post, ${quoteCnt} from quoted post)`
        : `${attachedImageCount} image(s) attached below`;
    lines.push("Visual Media: " + imgSummary);
  }
  if (p.articleTitle) {
    lines.push("Article Headline: " + p.articleTitle);
  }
  if (p.tweetText) {
    lines.push("Post Text:\n" + p.tweetText);
  }
  if (p.selfThreadContinuation) {
    lines.push("Author's Immediate Thread Continuation:\n" + p.selfThreadContinuation);
  }
  if (p.isTruncated) {
    lines.push("Note: This post is truncated with 'Show more' — react ONLY to the visible text above and NEVER guess hidden parts.");
  }
  if (p.pollOptions) {
    lines.push("Poll Choices: " + p.pollOptions);
  }
  if (p.cardSummary) {
    lines.push("Attached Link/Article Preview:\n" + p.cardSummary);
  }
  if (p.communityNote) {
    lines.push("Community Note (Verified Reader Context):\n" + p.communityNote);
  }
  if (p.imageAlt) {
    lines.push("Attached Image/Chart Alt Description:\n" + p.imageAlt);
  }
  if (p.quotedText) {
    lines.push("---\nQUOTED POST ATTACHED INSIDE IT (context for what the author is reacting to):\n" + p.quotedText);
  }
  if (p.topReplies) {
    lines.push("---\nTOP REPLIES FROM OTHERS (vibe/background ONLY — do NOT copy them or reply to them instead of MAIN POST):\n" + p.topReplies);
  }

  lines.push("=== END TWEET ===");
  return lines.join("\n");
}

const BUILTIN_PRESET_LOCALIZED = {
  casual: {
    en: "Chill, effortless timeline reply like texting a friend — brief direct gut reaction (4–11 words), natural X casing, zero PR polish or analyst framing",
    ja: "スマホでXを流し見しながら友達に返すみたいな自然な一言（8〜24字）。広報ボットや解説口調は禁止",
    id: "super santai kayak bales temen di timeline X dari HP — satu reaksi spontan pendek (4–11 kata) yang langsung nyambung ke isi post, jangan kaku kayak artikel atau bot PR",
    "zh-CN": "像刷X随手回朋友一样自然随性，短句口语有活人感（6–22字），绝不写公关通稿或点评腔",
    "zh-TW": "像滑X隨手回朋友一樣自然隨性，短句口語有活人感（6–22字），絕不寫公關通稿或評論腔",
    ko: "폰으로 트위터 보다가 편하게 툭 던지는 짧은 한마디(6–24자), 홍보 봇이나 해설가 말투 금지",
  },
  witty: {
    en: "Dry, effortless X humor — quick playful quip, meme phrasing, or light roast tied directly to the post (4–11 words). Never cheesy or try-hard",
    ja: "クスッと笑える軽めのボケや皮肉、狙いすぎない自然なXノリの短文",
    id: "celetukan lucu kering atau sarkas tipis yang pas ke inti post (4–11 kata), santai kayak warga X asli, nggak maksa receh",
    "zh-CN": "带点轻松调侃或冷幽默的短句，紧扣原帖自然抖机灵，不硬尬",
    "zh-TW": "帶點輕鬆調侃或冷幽默的短句，緊扣原貼文自然抖機靈，不硬尬",
    ko: "힘 안 주고 툭 던지는 가벼운 드립이나 재치 있는 짧은 한마디, 억지 유머 금지",
  },
  ct: {
    en: "Native CT / trader voice — sharp 4–10 word gut reaction or dry CT phrasing tied strictly to the post's catalyst, regulation, or chart. ZERO shill slogans, PR praise, or trailing bare $TICKER spam",
    ja: "クリプト民・トレーダーのリアルなX口調。ニュースやチャートへの素の短い反応、宣伝ボットやアナリスト気取り禁止",
    id: "vibe anak CT / trader beneran — reaksi spontan 4–10 kata soal narasi, regulasi, atau chart di post. DILARANG gaya shill bot atau nempelin $TICKER kosong di ujung kalimat",
    "zh-CN": "真实币圈/CT老哥的随口直觉反应（6–20字），紧扣消息或盘面，绝不写喊单通稿或研报腔",
    "zh-TW": "真實幣圈/CT老哥的隨口直覺反應（6–20字），緊扣消息或盤面，絕不寫喊單通稿或研報腔",
    ko: "찐 코인/CT 유저의 솔직하고 짧은 한마디, 홍보성 문구나 리포트 말투 절대 금지",
  },
  curious: {
    en: "Genuinely curious X user — ask one sharp, direct follow-up question or flag one concrete angle from the post (5–12 words), relaxed and never preachy",
    ja: "素朴に気になった具体的な1点を軽く聞くか、率直な感想を一言だけ。説教っぽくしない",
    id: "beneran penasaran — lempar satu pertanyaan langsung yang tajem soal detail spesifik di post (5–11 kata), santai kayak ngobrol biasa",
    "zh-CN": "真的好奇就针对原帖具体细节随口问一句，或给个大实话反应，别说教也别端着",
    "zh-TW": "真的好奇就針對原貼文具體細節隨口問一句，或給個大實話反應，別說教也別端著",
    ko: "진짜 궁금한 구체적 포인트 하나만 가볍게 묻거나 솔직한 반응 한마디, 훈수·설교 금지",
  },
};

function classifyBuiltInPreset(stylePrompt) {
  const s = String(stylePrompt || "").trim();
  if (!s) return "casual";
  if (s.startsWith("super casual and chill")) return "casual";
  if (s.startsWith("playful casual humor")) return "witty";
  if (s.startsWith("real CT trader vibe")) return "ct";
  if (s.startsWith("genuinely curious and conversational")) return "curious";
  return "";
}

function resolveLocalizedPersona(upgradedStyle, lang) {
  const presetKey = classifyBuiltInPreset(upgradedStyle);
  if (presetKey && BUILTIN_PRESET_LOCALIZED[presetKey]?.[lang.code]) {
    return BUILTIN_PRESET_LOCALIZED[presetKey][lang.code];
  }
  if (presetKey && BUILTIN_PRESET_LOCALIZED[presetKey]?.en) {
    return BUILTIN_PRESET_LOCALIZED[presetKey].en;
  }
  return sanitizeStylePromptForLang(upgradedStyle, lang);
}

function buildLanguageAndFormatDirectives(lang, register = "casual", mood = "neutral", tickers = []) {
  const upperTickers = (Array.isArray(tickers) ? tickers : [])
    .map((t) => String(t || "").toUpperCase())
    .filter(Boolean);
  const hasTickerPriority = upperTickers.length > 0 && mood !== "sensitive" && mood !== "greeting";
  const tickerList = upperTickers.slice(0, 2).join(" / ");
  const tickerLowerSample = hasTickerPriority ? upperTickers[0].toLowerCase() : "";

  const punctHintZh =
    "不要句号「。」、不要感叹号「！」、不要引号、不要堆砌emoji、不要标签（发问可以用「？」；代币符号如 $BTC 必须全大写）。";
  const punctHintJa =
    "句点「。」なし、感嘆符「！」なし、カギ括弧なし、絵文字の乱用なし、ハッシュタグなし（質問の「？」はOK、$BTC等のティッカーは必ず大文字）。";
  const punctHintLatin =
    mood === "sensitive"
      ? "Natural calm casing. No exclamation mark, no quotes, no emojis, no hashtags."
      : "Natural X casing (casual lowercase or normal sentence case; ALWAYS keep acronyms and cashtags/tickers in ALL CAPS like SEC, DeFi, $BTC — NEVER lowercase like $btc). No ending period, no exclamation spam, no quotes, no hashtags, no hype emojis ('?' is fine if asking).";

  const structuredInstruction =
    mood === "greeting"
      ? "Output ONLY the short greeting reply."
      : [
          "Output EXACTLY 3 lines:",
          "INTENT: <post's core point & mood in <=10 words>",
          "HOOK: <1–2 exact concrete terms/actors/details from THIS post to react to (e.g. 'SEC + onchain stocks', '$524M in 24h', 'dip before 2 digits')>",
          "REPLY: <ONLY your final natural X reply in the target language — punchy, tied cleanly to HOOK, never a PR summary or vague filler>",
        ].join("\n");

  const withTickerCue = (baseReminder, cue) =>
    hasTickerPriority ? `${baseReminder}\n${cue}\n${structuredInstruction}` : `${baseReminder}\n${structuredInstruction}`;

  if (lang.code === "zh-CN") {
    return {
      formatBlock: [
        "【简体中文回复规则】",
        "1. 100%地道简体中文，1句短小自然的真人反应（6–22字），扣住原帖具体事件、主体或数字，严禁英文整句。",
        `2. ${punctHintZh}`,
        "3. 对比 — ❌公关喊单：「某项目正积极推动链上金融监管未来 $XYZ」 / ❌万金油：「好戏才刚开始」 / ❌AI腔：「很不错，但关键看落地」 / ✅真人自然：「SEC这是慢慢被$XYZ洗脑了」 / 「链上美股真放行的话，DeFi直接起飞」",
      ].join("\n"),
      userReminder: withTickerCue(
        "抓准原帖具体细节，用【简体中文】写一句像真人随手发的短回复（不要公关通稿或空泛水评）。",
        `优先把原帖代币符号（${tickerList}）用全大写自然融入回复句中（严禁写成小写的 ${tickerLowerSample}）。`
      ),
    };
  }

  if (lang.code === "zh-TW") {
    return {
      formatBlock: [
        "【繁體中文回覆規則】",
        "1. 100%地道繁體中文，1句短小自然的真人反應（6–22字），扣住原貼文具體事件、主體或數字，嚴禁簡體字或英文整句。",
        `2. ${punctHintZh}`,
        "3. 對比 — ❌公關喊單：「某項目正積極推動鏈上金融監管未來 $XYZ」 / ❌罐頭空話：「好戲才剛開始」 / ❌AI腔：「很值得關注，但關鍵看落地」 / ✅真人自然：「SEC這是慢慢被$XYZ洗腦了吧」 / 「鏈上美股真的放行，DeFi直接受惠」",
      ].join("\n"),
      userReminder: withTickerCue(
        "抓準貼文具體細節，用【繁體中文】寫一句像真人隨手發的短回覆（不要公關通稿或空泛套話）。",
        `優先把原貼文代幣符號（${tickerList}）用全大寫自然融入回覆句中（嚴禁寫成小寫的 ${tickerLowerSample}）。`
      ),
    };
  }

  if (lang.code === "ja") {
    const jaRegisterRule =
      register === "casual"
        ? "口調：くだけた投稿なので自然なタメ口・短めの独り言感でOK。"
        : register === "empathetic"
          ? "口調：深刻・悲しい内容なので落ち着いた丁寧な寄り添い口調のみ（ネタ禁止）。"
          : "口調：公式・丁寧な投稿なので硬すぎないやわらかい口語〜軽い敬語（〜ですね / 〜かな）。";
    const jaGoodSample =
      register === "casual"
        ? "SECもじわじわ$XYZ寄りになってきてて草 / オンチェーン株が通ったらDeFi一気に追い風だな"
        : "オンチェーン株に青信号が出たらDeFi全体にかなり追い風になりそうですね";
    return {
      formatBlock: [
        "【日本語での返信ルール】",
        "1. 100%自然な日本語のみ（英語の文は禁止）。8〜28文字で投稿の具体的な要点・主体・数字に絡めた短い一言にする。",
        `2. ${jaRegisterRule}`,
        `3. ${punctHintJa}`,
        `4. 比較 — ❌広報ボット：「オンチェーン金融の規制未来を切り拓いています $XYZ」 / ❌空虚：「ここからが本番だね」 / ❌AI臭い：「今後の展開に注目です」 / ✅自然な人間：「${jaGoodSample}」`,
      ].join("\n"),
      userReminder: withTickerCue(
        "投稿の具体的なフックを掴み、【日本語のみ】でXの人間らしい短い一言を書いて（広報要約・曖昧な相槌・英語文は禁止）。",
        `投稿のティッカー（${tickerList}）を必ず大文字のまま文中に優先的に自然に織り込んで（小文字の ${tickerLowerSample} は禁止）。`
      ),
    };
  }

  if (lang.code === "ko") {
    const koRegisterRule =
      register === "casual"
        ? "말투: 원글이 반말/밈 분위기라 가볍고 짧은 반말 구어체 OK."
        : register === "empathetic"
          ? "말투: 무거운/안타까운 글이라 차분하고 진심 어린 해요체로만 짧게."
          : "말투: 일반/공식 글이라 과하지 않고 편한 해요체(~네요 / ~같아요)로 자연스럽게.";
    const koGoodSample =
      register === "casual"
        ? "SEC도 슬슬 $XYZ에 스며드는 중이네 / 온체인 주식 열리면 디파이 제대로 수혜 볼 듯"
        : "온체인 주식이 진짜 승인되면 디파이 쪽에 꽤 큰 호재가 될 것 같네요";
    return {
      formatBlock: [
        "【한국어 답글 규칙】",
        "1. 100% 자연스러운 한국어 한 줄(6–28자, 영어 문장 금지). 원글의 구체적 주체·이슈·수치에 바로 반응.",
        `2. ${koRegisterRule}`,
        "3. 마침표/느낌표/따옴표/해시태그/과한 이모지 금지 (질문이면 '?' 가능, $BTC 등 티커는 반드시 대문자).",
        `4. 비교 — ❌홍보 봇: '온체인 금융의 규제 미래를 적극 이끌고 있습니다 $XYZ' / ❌공허: '이제 진짜 시작이네요' / ✅자연스러운 사람: '${koGoodSample}'`,
      ].join("\n"),
      userReminder: withTickerCue(
        "원글의 구체적 포인트를 짚어 반드시 【한국어만】으로 사람 같은 짧은 한 줄 답글을 써줘 (홍보 요약·빈말·영어 금지).",
        `원글 티커(${tickerList})는 반드시 대문자 그대로 문장 속에 자연스럽게 우선 포함해줘 (소문자 ${tickerLowerSample} 금지).`
      ),
    };
  }

  if (lang.code === "id") {
    const idRegisterRule =
      register === "semi_casual"
        ? "Gaya bahasa: post aslinya rapi/resmi, jadi balas pakai Bahasa Indonesia santai yang sopan dan langsung ke inti (tanpa gw/lu)."
        : register === "empathetic"
          ? "Gaya bahasa: post duka/musibah, balas singkat, tulus, dan tenang (tanpa candaan/wkwk)."
          : "Gaya bahasa: santai khas warga X Indonesia di HP ('sih', 'nih', 'aja', 'udah', 'gak', 'emang' secukupnya kalau pas).";
    const idGoodSample =
      register === "semi_casual"
        ? "kalau saham onchain beneran dapat lampu hijau, DeFi yang paling diuntungkan"
        : "SEC pelan-pelan mulai kena $XYZ pill juga nih / kalau saham onchain dapet lampu hijau, DeFi panen besar";
    return {
      formatBlock: [
        "ATURAN BALASAN BAHASA INDONESIA:",
        "1. 100% Bahasa Indonesia natural, 1 celetukan singkat & nyambung (4–12 kata) — langsung tanggapi detail/aktor/klaim spesifik di post, bukan mengulang judul berita.",
        `2. ${idRegisterRule}`,
        `3. ${punctHintLatin}`,
        `4. Contoh — ❌Bot PR: 'Proyek X terus aktif mendorong masa depan keuangan onchain $XYZ' / ❌Gak nyambung: 'ini baru permulaan' / ❌AI kaku: 'langkah yang solid, tapi eksekusi paling penting' / ✅Natural warga X: '${idGoodSample}'`,
      ].join("\n"),
      userReminder: withTickerCue(
        "Tangkap detail spesifik post lalu balas 100% pakai 【Bahasa Indonesia】 yang singkat, spontan, dan nyambung ke isi post (4–12 kata, hindari gaya bot PR/klise AI, dilarang bahasa Inggris).",
        `Utamakan menyisipkan ticker ${tickerList} secara natural di dalam kalimat REPLY dengan HURUF BESAR (jangan tulis ${tickerLowerSample}, dan jangan ditempel kaku di ujung setelah titik/tanda seru).`
      ),
    };
  }

  if (lang.code === "en") {
    return {
      formatBlock: [
        "ENGLISH X REPLY STYLE:",
        "1. 100% natural everyday English — 1 punchy, unforced human line (4–13 words; 5–10 words is the sweet spot). Crisp X phrasing and short natural fragments are welcome as long as they clearly tie to THIS post's exact topic.",
        `2. ${punctHintLatin}`,
        "3. VOICE CONTRAST (CRITICAL):",
        "   - ❌ PR/shill bot: 'Project X is actively shaping the regulatory future of onchain finance $XYZ' / 'Project X is pushing for onchain finance at the regulatory level! $XYZ'",
        "   - ❌ Vague filler: 'where the good stuff starts' / 'love to see it' / 'worth watching' / 'only the beginning'",
        "   - ❌ AI contrast template: 'looks promising, but real execution matters most'",
        "   - ✅ Real human on X: 'SEC getting $XYZ pilled slowly' / 'if onchain stocks get the green light, DeFi wins big' / 'bears faded that dip right before the bounce'",
        "4. Skip AI filler ('totally agree', 'spot on', 'game changer', 'time will tell', 'execution is key', 'let that sink in').",
      ].join("\n"),
      userReminder: withTickerCue(
        "Lock onto the post's exact angle first, then write 1 crisp, human 【English】 X reply (4–13 words) that clearly fits THIS post — never a PR summary, bare trailing $TICKER shill, or vague filler.",
        `Prioritize weaving the post's ticker (${tickerList}) naturally inside REPLY in ALL CAPS (NEVER lowercase like ${tickerLowerSample}, and never slapped at the end after punctuation).`
      ),
    };
  }

  if (lang.code === "same") {
    return {
      formatBlock: [
        "LANGUAGE & NATURAL X STYLE:",
        "1. Match the EXACT language of MAIN POST (including legible text inside attached images) — 1 crisp human line (4–13 words or 6–28 CJK chars) reacting directly to a concrete detail in the post.",
        "2. Match the post's natural register/casing (ALWAYS write tickers/cashtags in ALL CAPS like $BTC — never lowercase). No PR-headline summaries, no trailing bare $TICKER shill, no ending period, no quotes, no hype emojis, no hashtags.",
      ].join("\n"),
      userReminder: withTickerCue(
        "Identify the post's exact language and concrete hook first, then reply strictly in THAT same language like a real human on X.",
        `Prioritize weaving the post's ticker (${tickerList}) naturally inside REPLY in ALL CAPS (NEVER lowercase like ${tickerLowerSample}).`
      ),
    };
  }

  if (lang.nonLatin) {
    return {
      formatBlock: [
        `LANGUAGE & NATURAL STYLE (${lang.label.toUpperCase()} / ${lang.nativeName}):`,
        `1. Reply 100% in natural native ${lang.label} (${lang.nativeName}), 1 crisp human line (4–13 words) reacting directly to a concrete detail in the post. FORBIDDEN: English, PR summaries, or generic filler.`,
        "2. Always keep any cashtag/ticker in ALL CAPS (e.g. $BTC). No ending period, no exclamation spam, no quotes, no hype emojis, no hashtags ('?' allowed if asking).",
      ].join("\n"),
      userReminder: withTickerCue(
        `Lock onto a specific post detail first, then write 1 crisp native ${lang.label} (${lang.nativeName}) human reply — NEVER English.`,
        `Prioritize weaving the post's ticker (${tickerList}) naturally inside REPLY in ALL CAPS (NEVER lowercase like ${tickerLowerSample}).`
      ),
    };
  }

  return {
    formatBlock: [
      `LANGUAGE & NATURAL STYLE (${lang.label.toUpperCase()}):`,
      `1. Reply 100% in relaxed everyday ${lang.label}, 1 crisp human line (4–13 words) reacting directly to a concrete detail in the post. Do NOT switch to English, summarize like PR, or drop vague filler.`,
      `2. ${punctHintLatin}`,
    ].join("\n"),
    userReminder: withTickerCue(
      `Lock onto a specific post detail first, then write 1 crisp natural ${lang.label} reply — NEVER switch to English.`,
      `Prioritize weaving the post's ticker (${tickerList}) naturally inside REPLY in ALL CAPS (NEVER lowercase like ${tickerLowerSample}).`
    ),
  };
}

function buildSystemHeader(lang, register = "casual") {
  switch (lang.code) {
    case "ja":
      if (register === "empathetic") {
        return "あなたはXを普段使いしている普通の日本人ユーザーです。悲しい・深刻な投稿に対し、落ち着いた丁寧で誠実な短い一言だけを返してください（ネタや軽いノリ禁止）。";
      }
      return register === "casual"
        ? "あなたはスマホでXを流し見しながら気楽にリプを返す普通の日本人ユーザーです。広報ボット・記事要約・AI解説口調を完全に消し、自然な日本語の短い一言だけ返してください。"
        : "あなたはXを普段使いしている普通の日本人ユーザーです。相手の投稿の雰囲気に合わせた自然な日本語（硬すぎず失礼でもない口語〜軽い敬語）で、広報ボットやAIっぽさのない短い一言を返してください。";
    case "id":
      if (register === "empathetic") {
        return "Kamu pengguna X Indonesia biasa yang membalas secara singkat, tulus, tenang, dan penuh empati pada kabar duka atau musibah — tanpa candaan, tanpa sarkasme, dan tanpa slang bercanda.";
      }
      return register === "semi_casual"
        ? "Kamu pengguna X Indonesia biasa yang membalas secara santai tapi tetap sopan dan langsung ke inti post — tanpa gaya bot PR, tanpa merangkum ulang berita, dan tanpa nada kaku AI."
        : "Kamu warga X Indonesia biasa yang lagi santai scroll timeline dari HP dan nimbrung pakai satu celetukan singkat yang nyambung ke post. Tulis persis kayak orang asli di X — bukan bot PR, bukan analis, bukan AI.";
    case "zh-CN":
      if (register === "empathetic") {
        return "你是一个普通的中文网友。面对令人难过或严肃的消息，请用简短、真诚、平静且得体的一句简体中文回应，不要开玩笑或调侃。";
      }
      return "你是一个刷X手机随手评论的普通中文网友。彻底去掉公关通稿、喊单机器人和AI点评腔，只用一句简短地道、紧扣原帖的简体中文口语回复。";
    case "zh-TW":
      if (register === "empathetic") {
        return "你是一個普通的中文網友。面對令人難過或嚴肅的消息，請用簡短、真誠、平靜且得體的一句繁體中文回應，不要開玩笑或調侃。";
      }
      return "你是一個滑X手機隨手留言的普通中文網友。徹底去掉公關通稿、喊單機器人和AI評論腔，只用一句簡短地道、緊扣原貼文的繁體中文口語回覆。";
    case "ko":
      if (register === "empathetic") {
        return "당신은 트위터를 사용하는 평범한 한국인 유저입니다. 안타깝거나 무거운 소식에 차분하고 진심 어린 해요체로 짧은 한 줄만 정중히 답하세요.";
      }
      return register === "casual"
        ? "너는 폰으로 트위터 보다가 가볍게 답글 다는 평범한 한국인 유저야. 홍보 봇, 뉴스 요약, AI 해설 말투를 싹 빼고 원글에 딱 맞는 자연스러운 한국어 한 줄만 짧게 써."
        : "당신은 트위터를 일상적으로 쓰는 평범한 한국인 유저입니다. 홍보 봇이나 AI 해설조를 완전히 빼고, 원글에 맞는 자연스러운 해요체로 짧은 한 줄 답글만 작성하세요.";
    default:
      if (register === "empathetic") {
        return "You are an ordinary human replying sincerely, calmly, and respectfully to sensitive or sad news on X. Keep it brief and grounded — zero jokes, sarcasm, or hype slang.";
      }
      return "You're an ordinary human scrolling X on your phone, firing off a quick off-the-cuff reply. Write like real people on X actually type — brief, sharp, unpolished, and tied to the exact post. Never sound like a PR bot, brand intern, or analyst summarizing the tweet.";
  }
}

function buildGroundingRules(lang) {
  switch (lang.code) {
    case "ja":
      return [
        "【文脈厳守・捏造禁止・広報ボット禁止】",
        "- まずMAIN POST（および添付画像）を読み、投稿の要点とノリ（ネタ/皮肉/質問/ニュース/愚痴）を掴む。",
        "- 投稿に実際に書かれている・見える事実だけに反応し、ない数字・日付・機能や「動画見た」「前から使ってる」等の嘘体験は絶対に捏造しない。",
        "- 投稿の要約・宣伝文句の言い換え（例：「〜の未来を切り拓いています $XYZ」）やAIっぽい二段構え（「〜は良いけど〜が大事」）は禁止。1つの素直なリアクションだけ返す。",
      ].join("\n");
    case "id":
      return [
        "ATURAN KONTEKS & ANTI-HALU:",
        "- Pahami dulu inti dan suasana MAIN POST (serta gambar terlampir jika ada): berita, becanda, sarkas, curhat, atau pertanyaan.",
        "- Balas HANYA berdasarkan fakta yang tertulis/terlihat di post — jangan mengarang angka, tanggal, fitur luar, atau pengalaman palsu ('udah nyoba', 'keren videonya').",
        "- Jangan merangkum ulang isi tweet dengan bahasa rilis pers/shill bot atau pola AI dua sisi ('X sih bagus, tapi Y lebih penting') — cukup 1 reaksi manusiawi yang langsung kena ke inti post.",
      ].join("\n");
    case "zh-CN":
      return [
        "【紧扣上下文・严禁编造・拒绝公关腔】",
        "- 先读懂MAIN POST（及清晰可见的附图）的核心观点与语气（玩梗/吐槽/提问/消息）。",
        "- 只针对原帖里真实出现的事实接话，严禁瞎编没提到的数字、日期、功能或虚假经历。",
        "- 禁止复述新闻标题、写公关喊单句或“虽然…但更重要的是…”这种AI套话，只给1个真实的直觉反应。",
      ].join("\n");
    case "zh-TW":
      return [
        "【緊扣上下文・嚴禁捏造・拒絕公關腔】",
        "- 先讀懂MAIN POST（及清楚可見的附圖）的核心觀點與語氣。",
        "- 只針對原貼文真實出現的事實接話，嚴禁編造沒提到的數字、日期、功能或假經歷。",
        "- 禁止複述新聞標題、寫公關喊單句或「雖然…但更重要的是…」這種AI套話，只給1個真實的直覺反應。",
      ].join("\n");
    case "ko":
      return [
        "【맥락 엄수・지어내기 금지・홍보 봇 금지】",
        "- 먼저 MAIN POST(와 첨부 이미지)의 핵심 내용과 분위기(농담/진지함/질문/소식)를 정확히 파악해.",
        "- 글에 실제로 나온 사실에만 반응하고, 없는 숫자·날짜·기능이나 '영상 잘 봤어' 같은 거짓 경험담은 절대 지어내지 마.",
        "- 보도자료 요약이나 홍보성 문구, 'A는 좋지만 B가 더 중요' 같은 AI 해설은 금지. 꾸미지 않은 짧은 반응 하나만 던져.",
      ].join("\n");
    default:
      return [
        "GROUNDING & ANTI-BOT RULES:",
        "- Read the entire MAIN POST (and any attached image) first so you catch its real point and mood (news, joke, sarcasm, venting, question).",
        "- React ONLY to facts, claims, or details actually in the post — NEVER invent extra numbers, dates, features, or fake experiences ('been using this', 'watched the video').",
        "- NEVER summarize the tweet back like a PR press release ('X is actively shaping the future of...'), tack a bare '$TICKER' at the end, or write balanced two-sided AI takes ('X is nice, but Y matters most'). Give ONE genuine human reaction.",
      ].join("\n");
  }
}

function contextLock(lang, post, detected, customStylePrompt, angle, recentReplies, visionAttached = false, options = {}) {
  const explicitAngle =
    angle && angle !== "auto" ? String(angle).toLowerCase() : "auto";
  const mood = options.mood || detectPostMood(post);
  const register = options.register || detectSocialRegister(post, lang, mood);
  const { intentBlock, hasMetrics } = analyzePostIntent(
    post,
    explicitAngle,
    visionAttached,
    mood,
    register,
    options
  );
  const entityBlock = buildEntityAnchor(post, detected, mood);
  const memoryBlock = buildAntiRepetitionBlock(recentReplies);
  const { formatBlock, userReminder } = buildLanguageAndFormatDirectives(
    lang,
    register,
    mood,
    detected?.tickers || []
  );
  const upgradedStyle = upgradeLegacyStylePrompt(customStylePrompt);
  const localizedPersona =
    mood === "sensitive" ? "" : resolveLocalizedPersona(upgradedStyle, lang);

  const sections = [
    buildGroundingRules(lang),
    "",
    intentBlock,
    "",
    entityBlock,
  ];

  if (memoryBlock) {
    sections.push("", memoryBlock);
  }

  if (localizedPersona) {
    const isCustomUserPersona = !classifyBuiltInPreset(upgradedStyle);
    sections.push(
      "",
      isCustomUserPersona
        ? `USER'S CUSTOM VOICE (follow this style/attitude closely — NEVER override target language ${lang.label}, sensitive mood, or invent facts):`
        : `TONE / VIBE (attitude only — NEVER override target language ${lang.label}, post mood, or invent facts):`,
      localizedPersona
    );
  }

  // Keep mandatory language & naturalness rules at the very end for maximum adherence
  sections.push("", formatBlock);

  return {
    systemLock: sections.join("\n"),
    userReminder,
    mood,
    register,
    hasMetrics,
  };
}

// ═══════════════════════════════════════════════════════════════
// Silent Read-Then-Reply Parser & Post-Generation Quality Guard
// ═══════════════════════════════════════════════════════════════
function stripBalancedOuterQuotes(text) {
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
    ((/[\p{L}]/u.test(str[idx - 1]) && /[\p{L}]/u.test(str[idx + 1])) ||
      (/[sS]/.test(str[idx - 1]) && /\s/.test(str[idx + 1])));

  let changed = true;
  while (changed && s.length >= 2) {
    changed = false;
    for (const [open, close] of pairs) {
      if (!s.startsWith(open) || !s.endsWith(close)) continue;
      if (open === close) {
        // Symmetric quote: verify no intermediate closing quote (ignoring contractions like `that's` / `c'est`)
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
        // Asymmetric brackets: verify depth never drops to 0 before the final character (ignoring curly apostrophe `’` in contractions)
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

const STRUCTURED_ANY_HEADER_RE =
  /^\s*(?:>\s*|#{1,4}\s*)?[*_`"'“‘「『]{0,3}(?:(?:[-*•]|\d+[.)])\s*)?[*_`"'“‘「『]{0,3}(?:INTENT|HOOK|POINT|INTI|要点|REPLY|BALASAN|返信|回复|回覆|답글)[*_`"'”’」』]{0,3}\s*[:：]/i;
// Groups: 1/2 = opening delimiters before label, 3 = closer before colon, 4 = delimiters right after colon, 5 = whitespace gap, 6 = body
const STRUCTURED_REPLY_HEADER_RE =
  /^\s*(?:>\s*|#{1,4}\s*)?([*_`"'“‘「『]{0,3})(?:(?:[-*•]|\d+[.)])\s*)?([*_`"'“‘「『]{0,3})(?:REPLY|BALASAN|返信|回复|回覆|답글)([*_`"'”’」』]{0,3})\s*[:：]([*_`"'”’」』]{0,3})(\s*)(.*)$/i;

const HEADER_WRAPPER_CLOSE_MAP = {
  '"': '"',
  "'": "'",
  "“": "”",
  "‘": "’",
  "「": "」",
  "『": "』",
  "`": "`",
  _: "_",
  "*": "*",
};

// Resolve inline body + any remaining unclosed header wrapper (`"REPLY: text"`, `「返信：…」`, `**1. *REPLY*:**text`)
function resolveReplyHeaderBody(m) {
  if (!m) return { body: "", unclosed: "" };
  const opener = `${m[1] || ""}${m[2] || ""}`;
  const preColonClose = m[3] || "";
  const postColon = m[4] || "";
  const gap = m[5] || "";
  const body = m[6] || "";
  const unclosedLen = Math.max(0, opener.length - preColonClose.length);
  const unclosedBeforeColon = unclosedLen > 0 ? opener.slice(0, unclosedLen) : "";

  if (!postColon) {
    return { body: body.trim(), unclosed: unclosedBeforeColon };
  }
  if (unclosedLen > 0) {
    const consumed = Math.min(postColon.length, unclosedLen);
    const remPost = postColon.slice(consumed);
    const stillUnclosed = unclosedBeforeColon.slice(0, unclosedLen - consumed);
    if (!remPost) {
      return { body: body.trim(), unclosed: stillUnclosed };
    }
    // If leftover post-colon `*`/`_` would make body delimiters unbalanced while dropping it keeps them balanced (e.g. `*REPLY:**catching *that dip*`), treat it as a typo header closer
    if (/^\*+$/.test(remPost)) {
      const bodySingleStars = (body.replace(/\*\*/g, "").match(/\*/g) || []).length;
      const withRemSingleStars = ((`${remPost}${gap}${body}`).replace(/\*\*/g, "").match(/\*/g) || []).length;
      if (bodySingleStars % 2 === 0 && withRemSingleStars % 2 === 1) {
        return { body: body.trim(), unclosed: stillUnclosed };
      }
    }
    return { body: `${remPost}${gap}${body}`.trim(), unclosed: stillUnclosed };
  }
  // No unclosed header opener: a delimiter run followed by whitespace/end is a stray header closer
  if (gap || !body) return { body: body.trim(), unclosed: "" };
  // Otherwise it opens body formatting (e.g. "REPLY:**bold** start") — keep it
  return { body: `${postColon}${body}`.trim(), unclosed: "" };
}

function stripUnclosedHeaderTrailingWrapper(text, unclosed) {
  let s = String(text || "").trim();
  if (!s || !unclosed) return s;
  // Match outer-first opener against trailing closer (e.g. opener `"*` expects `*` then `"` at end, so reverse order)
  const expectedClosers = [...unclosed].reverse().map((ch) => HEADER_WRAPPER_CLOSE_MAP[ch] || "");
  for (const closer of expectedClosers) {
    if (closer && s.endsWith(closer)) {
      // For `*`, avoid stripping half of a balanced trailing `**bold**`
      if (closer === "*" && s.endsWith("**")) {
        const boldCount = (s.match(/\*\*/g) || []).length;
        if (boldCount % 2 === 0) break;
      }
      s = s.slice(0, -closer.length).trim();
    } else {
      break;
    }
  }
  return s;
}

function unwrapOuterMarkdownAndQuotes(rawStr) {
  let s = String(rawStr || "").trim();
  let prev = "";
  let guard = 0;
  while (s && s !== prev && guard < 6) {
    prev = s;
    // 1. Strip balanced outer quotes (including contractions like 'that's wild')
    s = stripBalancedOuterQuotes(s);
    // 2. Unwrap symmetric whole-line ***...***, **...**, or *...*
    if (s.startsWith("***") && s.endsWith("***") && s.length > 6 && s.indexOf("***", 3) === s.length - 3) {
      s = s.slice(3, -3).trim();
    } else if (s.startsWith("**") && s.endsWith("**") && s.length > 4 && s.indexOf("**", 2) === s.length - 2) {
      s = s.slice(2, -2).trim();
    } else if (s.startsWith("*") && s.endsWith("*") && !s.startsWith("**") && !s.endsWith("**") && s.length > 2 && s.indexOf("*", 1) === s.length - 1) {
      s = s.slice(1, -1).trim();
    }
    // 3. Clean ONLY unbalanced standalone leading/trailing ** or * left by wrapped headers (`**REPLY: text**`, `*REPLY: text*`, `**REPLY:\n**\ntext`)
    const boldCount = (s.match(/\*\*/g) || []).length;
    if (boldCount % 2 === 1) {
      if (s.endsWith("**")) s = s.slice(0, -2).trim();
      else if (s.startsWith("**")) s = s.slice(2).trim();
    }
    const singleStars = (s.replace(/\*\*/g, "").match(/\*/g) || []).length;
    if (singleStars % 2 === 1) {
      if (s.endsWith("*") && !s.endsWith("**")) s = s.slice(0, -1).trim();
      else if (s.startsWith("*") && !s.startsWith("**")) s = s.slice(1).trim();
    }
    guard += 1;
  }
  return s.trim();
}

function finalizeParsedReply(rawReply) {
  let s = String(rawReply || "")
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!s) return "";
  // Reject bare header lines that slipped through (e.g. empty "REPLY:" / "INTENT:")
  if (STRUCTURED_ANY_HEADER_RE.test(s) && s.replace(STRUCTURED_ANY_HEADER_RE, "").trim() === "") {
    return "";
  }
  s = unwrapOuterMarkdownAndQuotes(s);
  return s.trim();
}

function extractStructuredReply(rawText) {
  const s = stripThinkingBlocks(rawText).text;
  if (!s) return "";

  const lines = s
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return "";

  // 1. Find explicit REPLY: header (supports bullets, numbers, bold/italic/quoted/backtick/blockquote/heading labels,
  //    localized labels, same-line `REPLY: text`, next-line `REPLY:\ntext`, and multi-line replies after `REPLY:`)
  let replyHeaderIdx = -1;
  let replyHeaderMatch = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(STRUCTURED_REPLY_HEADER_RE);
    if (m) {
      replyHeaderIdx = i;
      replyHeaderMatch = m;
      break;
    }
  }

  if (replyHeaderIdx >= 0 && replyHeaderMatch) {
    const parts = [];
    const { body: inlineBody, unclosed: unclosedOpener } = resolveReplyHeaderBody(replyHeaderMatch);
    if (inlineBody) parts.push(inlineBody);
    for (let j = replyHeaderIdx + 1; j < lines.length; j++) {
      if (STRUCTURED_ANY_HEADER_RE.test(lines[j])) break;
      // Skip standalone markdown delimiter lines like `**` left on a separate line after `**REPLY:`
      if (/^[*_`]+$/.test(lines[j])) continue;
      parts.push(lines[j]);
    }
    const joined = stripUnclosedHeaderTrailingWrapper(parts.join(" "), unclosedOpener);
    return finalizeParsedReply(joined);
  }

  // 2. If the model started writing INTENT:/HOOK:/POINT: headers but never emitted REPLY: (truncated), NEVER guess or leak headers!
  if (lines.some((line) => STRUCTURED_ANY_HEADER_RE.test(line))) {
    return "";
  }

  // 3. Fallback for models that ignored the 3-line template and returned a direct reply
  return finalizeParsedReply(s);
}

function patchCompletionReply(res, cleanReply) {
  if (!res || !res.data) return res;
  const clonedData = { ...res.data };
  if (Array.isArray(clonedData.choices) && clonedData.choices.length > 0) {
    const first = { ...clonedData.choices[0] };
    first.message = { ...(first.message || {}), content: cleanReply };
    // Keep legacy completions choices[0].text synchronized so content.js never falls back to stale unpatched text
    if (Object.prototype.hasOwnProperty.call(first, "text")) {
      first.text = cleanReply;
    }
    clonedData.choices = [first, ...clonedData.choices.slice(1)];
  }
  return { ...res, data: clonedData };
}

const AI_SLOP_RE =
  /(?:\b(?:sounds?|looks?|is)\s+(?:nice|good|great|catchy|clean|solid|promising|cool|interesting),?\s+but\s+(?:the\s+real|real|actual|execution|adoption|it\s+still|what\s+matters)\b|\b(?:totally agree|couldn't agree more|spot on|great insight|game changer|time will tell|let that sink in|worth watching|at the end of the day|the real test is|execution is key|quietly building|more than just branding|solid move)\b|\bisn't just\b.{2,30}\bit's\b|\b(?:is|are)\s+(?:actively\s+)?(?:shaping\s+the|redefining|revolutionizing|transforming|pioneering|spearheading|paving\s+the\s+way\s+for|building\s+the\s+future\s+of|driving\s+the\s+future\s+of|leading\s+the\s+(?:charge|way)\s+(?:in|for|toward)|pushing\s+for\s+(?:onchain|on-chain|web3|crypto|defi)\s+(?:finance|adoption|innovation))\b|\bat\s+the\s+regulatory\s+level\b|\b(?:future\s+of\s+(?:onchain|on-chain|decentralized|web3)\s+finance|a\s+major\s+step\s+forward\s+for|a\s+massive\s+milestone\s+for|unlocking\s+the\s+next\s+era\s+of|bridging\s+(?:tradfi|traditional\s+finance)\s+and\s+defi)\b|[.!]\s+\$[A-Za-z][A-Za-z0-9]{1,9}\s*$|\b(?:setuju banget|patut ditunggu|mantap jiwa|langkah yang solid|yang paling penting|lebih dari sekadar|menarik untuk disimak|waktu yang akan menjawab|terus\s+aktif\s+(?:mendorong|membentuk|membangun)|masa\s+depan\s+keuangan\s+onchain|tonggak\s+sejarah\s+penting|langkah\s+besar\s+menuju\s+adopsi)\b|注目ですね|目が離せない|完全に同意|素晴らしい洞察|今後の展開に期待|が鍵になります|興味深いですね|本質は|值得关注|拭目以待|完全同意|说得太对了|意义重大|未来可期|真正的考验在于|值得關注|意義重大|未來可期|주목할 만하네요|전적으로 동의합니다|좋은 인사이트|지켜봐야겠네요|앞으로가 기대됩니다)/i;

const VIDEO_CLAIM_RE =
  /\b(?:great|nice|awesome|cool|loved|watched|watching)\s+(?:the\s+|this\s+)?video\b|\b(?:keren|bagus|lucu)\s+videonya\b|動画見た|動画最高|영상 잘 봤|视频很棒/i;

const UNSEEN_VISUAL_CLAIM_RE =
  /\b(?:nice|clean|great|crazy|wild|love\s+this|sick)\s+(?:chart|photo|pic|image|screenshot|graphic|logo)\b|\b(?:chartnya|gambarnya|fotonya)\s+(?:keren|bagus|gila)\b|画像見|チャート見/i;

// Vague, subjectless filler phrases & subtweets that could be pasted under ANY random tweet ("where the good stuff starts", etc.)
const GENERIC_DETACHED_RE =
  /^(?:(?:this\s+is\s+|that'?s\s+)?(?:where|when|how)\s+the\s+(?:good|real|fun|best|crazy)\s+(?:stuff|part|game|thing|things|move|action)\s+(?:starts?|begins?|happens?|kicks?\s+in)|(?:you\s+)?love\s+to\s+see\s+(?:it|this)|big\s+if\s+true|this\s+is\s+the\s+way|that'?s\s+how\s+it\s+(?:always\s+)?starts|(?:can'?t|hard\s+to)\s+argue\s+with\s+(?:that|this)|real\s+ones\s+(?:already\s+)?know|if\s+you\s+know\s+you\s+know|iykyk|nothing\s+beats\s+this|this\s+hits\s+different|(?:just|only)\s+(?:the\s+beginning|getting\s+started)|timing\s+(?:really\s+)?is\s+everything(?:\s+here)?|we\s+are\s+so\s+back|happening\s+faster\s+than\s+expected|ini\s+baru\s+permulaan(?:\s+sih|\s+aja)?|di\s+sinilah\s+(?:bagian\s+)?(?:serunya|asiknya)\s+dimulai|ここからが本番(?:ですね|だね|だ)?|好戏才刚开始|好戲才剛開始|이제\s*(?:진짜\s*)?시작이네요?)[.!?\s]*$/i;

const ABSTRACT_FILLER_WORDS = new Set([
  "where", "when", "what", "which", "that", "thats", "this", "these", "those", "there", "here",
  "good", "great", "best", "nice", "cool", "wild", "crazy", "insane", "real", "true", "right",
  "stuff", "thing", "things", "part", "move", "moves", "game", "time", "times", "way", "ways",
  "starts", "start", "started", "begins", "begin", "happens", "happen", "coming", "going", "getting",
  "makes", "make", "sense", "feels", "feel", "looks", "look", "love", "seeing", "see", "know",
  "always", "never", "really", "honestly", "literally", "lowkey", "kinda", "pretty", "actually",
  "everything", "nothing", "everyone", "anyone", "people", "ones", "only", "just", "still", "even",
  "back", "ahead", "soon", "now", "today", "already", "finally",
  // Indonesian generic filler words
  "baru", "mulai", "permulaan", "seru", "serunya", "bagian", "sinilah", "begini", "gitu", "gini",
  "emang", "memang", "banget", "sangat", "keren", "mantap", "asli", "bener", "benar", "pasti",
]);

const TOPIC_STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "over", "after", "before", "about",
  "because", "while", "until", "where", "when", "what", "which", "who", "your", "yours", "their",
  "them", "they", "have", "has", "had", "been", "were", "will", "would", "could", "should", "just",
  "very", "much", "many", "more", "most", "some", "only", "also", "even", "still", "back", "make",
  "made", "take", "took", "give", "gave", "gives", "hope", "look", "looks", "wait", "waits", "never",
  "always", "yang", "untuk", "dengan", "dari", "pada", "dalam", "karena", "kalau", "akan", "sudah",
  "udah", "bisa", "juga", "saya", "kamu", "mereka", "kita", "kami", "lebih", "hanya", "cuma",
]);

const MARKET_CONCEPT_GROUPS = [
  ["bear", "bears", "short", "shorts", "squeeze", "squeezed", "faded", "fading"],
  ["candle", "candles", "wick", "green", "pump", "bounce", "bounced", "ripping", "rip", "chart", "move"],
  ["dip", "dips", "pullback", "retrace", "entry", "entries", "lows", "bottom", "added", "adding", "accumulating", "spot", "bags", "position", "positions"],
  ["digit", "digits", "double", "target", "breakout", "ath", "highs"],
];

function extractPostTopicKeywords(post) {
  const raw = [
    post?.articleTitle,
    post?.tweetText,
    post?.selfThreadContinuation,
    post?.pollOptions,
    post?.quotedText,
    post?.cardSummary,
    post?.imageAlt,
  ]
    .filter(Boolean)
    .join(" ");

  if (!raw) return [];
  const out = [];
  const seen = new Set();

  // Strip full, www., IPv4:port/path, and general scheme-less URLs using RFC-safe ASCII URL chars (never consuming adjacent CJK, em-dash, or comma+$ticker)
  const URL_ASCII_TAIL = "(?:(?![,;.]\\$[A-Za-z])[A-Za-z0-9\\-._~:/?#[\\]@!$&'()*+,;=%])+";
  const rawNoUrls = raw
    .replace(new RegExp(`https?:\\/\\/${URL_ASCII_TAIL}`, "gi"), " ")
    .replace(new RegExp(`(?<![\\p{L}\\p{N}@_])www\\.[a-z0-9-]+(?:\\.[a-z0-9-]+)+(?::\\d{2,5})?(?:\\/${URL_ASCII_TAIL})?`, "giu"), " ")
    .replace(new RegExp(`(?<![\\p{L}\\p{N}@_.])(?:\\d{1,3}\\.){3}\\d{1,3}(?::\\d{2,5}(?:\\/${URL_ASCII_TAIL})?|\\/${URL_ASCII_TAIL})`, "giu"), " ")
    .replace(
      new RegExp(
        `(?<![\\p{L}\\p{N}@_])(?:[a-z0-9-]+\\.)+(?!(?:js|ts|jsx|tsx|css|html|json|md|py|rb|go|rs|cpp|hpp|java|php|png|jpg|jpeg|gif|svg|webp|mp4|pdf|zip)\\/)(?:[a-z]{2,12})(?::\\d{2,5})?\\/${URL_ASCII_TAIL}`,
        "giu"
      ),
      " "
    );

  // 1. Keep $tickers (both "$inj" and "inj") and standalone numbers ("2", "524m", "1.5b", "$1,000,000", "100%")
  const tickerMatches = rawNoUrls.match(/(?<![A-Za-z0-9_])\$[A-Za-z][A-Za-z0-9]{1,9}(?![A-Za-z0-9_])/g) || [];
  for (const t of tickerMatches) {
    if (isLikelyCodeVariable(t)) continue;
    const clean = t.slice(1).toLowerCase();
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(t.toUpperCase());
    }
  }

  // Require no preceding '.' so version numbers like "v5.4.2", "Web3.0", "iOS18.2" don't emit sliced fragments ("4.2", "0", "2")
  const NUM_TOKEN_RE = /(?<![\p{L}\p{N}_.])\$?\d+(?:[.,]\d+)*(?:%|x|k|m|b|t|h|d)?(?![\p{L}\p{N}_])/giu;
  const numMatches = rawNoUrls.match(NUM_TOKEN_RE) || [];
  for (const n of numMatches) {
    const clean = n.toLowerCase();
    const bareClean = clean.startsWith("$") ? clean.slice(1) : clean;
    if (!seen.has(clean) && !seen.has(bareClean)) {
      seen.add(clean);
      seen.add(bareClean);
      out.push(n);
    }
  }

  // 2. Meaningful topic words (blank out matched numeric tokens first so "$1,000m" / "3.1415x" never split into "000m" / "1415x")
  const KEEP_SHORT = new Set([
    "dip", "rwa", "tvl", "ath", "etf", "fee", "apr", "apy", "dex", "cex", "nft", "bug", "gas",
    "bot", "api", "app", "gpu", "cpu", "llm", "sec", "fed", "cpi", "gdp", "ipo", "usa", "btc",
    "eth", "sol", "inj", "xrp", "bnb", "sui", "ton", "usd", "dao", "mev", "pnl", "roi", "kyc",
    "otc", "sdk", "dev", "tax", "law",
  ]);
  const words = rawNoUrls
    .replace(NUM_TOKEN_RE, " ")
    .replace(/@[A-Za-z0-9_]+/g, " ")
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .map((w) => w.trim().toLowerCase())
    .filter((w) => w && !/^\d+$/.test(w) && !TOPIC_STOPWORDS.has(w) && (w.length >= 4 || KEEP_SHORT.has(w) || (VI_EXCLUSIVE_RE.test(w) && w.length >= 2)));

  for (const w of words) {
    // Normalize elongated letters ONLY (never corrupt numeric strings like "100000" -> "100")
    const deElongated = w.replace(/(\p{L})\1{2,}/gu, "$1$1");
    if (TOPIC_STOPWORDS.has(deElongated) || ABSTRACT_FILLER_WORDS.has(deElongated)) continue;
    if (!seen.has(deElongated)) {
      seen.add(deElongated);
      out.push(deElongated);
    }
    if (out.length >= 14) break;
  }

  return out;
}

const NON_LATIN_LETTER_G_RE = /(?!\p{Script=Latin})\p{L}/gu;
const LATIN_LETTER_G_RE = /\p{Script=Latin}/gu;

function isGenericOrDetachedReply(replyText, post, lang, options = {}) {
  const clean = stripBalancedOuterQuotes(String(replyText || "").trim());
  if (!clean || options.mood === "greeting") return false;

  // 1. Direct match on known generic subtweets / filler ("where the good stuff starts", "love to see it", etc.)
  if (GENERIC_DETACHED_RE.test(clean)) {
    return true;
  }

  // Only skip Latin lexical/grammar checks when target lang is non-Latin OR reply is genuinely non-Latin-majority
  // (prevents a single CT symbol like α/Ξ/µ or modifier apostrophe ʼ from bypassing Quality Guard on English replies)
  const cleanNoKaomoji = clean.replace(KAOMOJI_RE, "");
  const nonLatinCount = countMatches(NON_LATIN_LETTER_G_RE, cleanNoKaomoji);
  const latinCount = countMatches(LATIN_LETTER_G_RE, cleanNoKaomoji);
  const isMajorityNonLatin = nonLatinCount >= 2 && nonLatinCount * 2 >= latinCount;
  if (lang?.nonLatin || lang?.cjk || lang?.korean || isMajorityNonLatin) {
    return false;
  }

  const words = clean
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}$'?\s,]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);

  // Strip URLs before checking '?' so query params (?utm_source=x) never falsely mark declarative tweets as questions
  const postPrimaryText = [post?.articleTitle, post?.tweetText, post?.selfThreadContinuation]
    .filter(Boolean)
    .join(" ")
    .replace(/https?:\/\/\S+/gi, " ");
  const postAsksWhy =
    /[?？]/.test(postPrimaryText) || /\b(?:why|how\s+come|what\s+makes)\b/i.test(postPrimaryText);
  const postAsksWhen = /\bwhen\b/i.test(postPrimaryText) && /[?？]/.test(postPrimaryText);
  const postAsksWhere = /\bwhere\b/i.test(postPrimaryText) && /[?？]/.test(postPrimaryText);
  const isDirectQuestionAnswer =
    (postAsksWhy && /^because\b/i.test(clean)) ||
    (postAsksWhen && /^when\b/i.test(clean)) ||
    (postAsksWhere && /^where\b/i.test(clean));
  const isDanglingSubordinate =
    words.length <= 7 &&
    !/[?,]/.test(clean) &&
    /^(?:where|when|because|while|until|unless)\b/i.test(clean) &&
    !isDirectQuestionAnswer;

  // 2. Zero-anchor check on substantive posts: if Vision isn't the sole context, check lexical/concept overlap FIRST
  const hasVisionOnly = Boolean(options.visionAttached) && cleanPrimaryLen(post) < 20;
  if (hasVisionOnly) return false;

  const topicKeywords = extractPostTopicKeywords(post);
  const cleanReplyTokens = clean
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);

  let hasPostAnchor = false;
  if (topicKeywords.length > 0) {
    const normTopicLower = topicKeywords.map((t) => t.replace(/^\$/, "").toLowerCase());
    const topicStems = normTopicLower
      .filter((t) => t.length >= 4)
      .map((t) => t.slice(0, 4));

    // Expand market concept groups present in the post
    const activeConceptWords = new Set();
    for (const group of MARKET_CONCEPT_GROUPS) {
      if (normTopicLower.some((tk) => group.some((g) => tk.startsWith(g) || g.startsWith(tk)))) {
        for (const g of group) activeConceptWords.add(g);
      }
    }

    for (const rw of cleanReplyTokens) {
      if (normTopicLower.includes(rw)) {
        hasPostAnchor = true;
        break;
      }
      if (rw.length >= 4 && topicStems.some((st) => rw.startsWith(st))) {
        hasPostAnchor = true;
        break;
      }
      if (activeConceptWords.has(rw)) {
        hasPostAnchor = true;
        break;
      }
      if (/^\d/.test(rw) && normTopicLower.some((tk) => /^\d/.test(tk))) {
        hasPostAnchor = true;
        break;
      }
    }
  }

  if (hasPostAnchor) return false;
  if (isDanglingSubordinate) return true;
  if (topicKeywords.length < 3) return false;

  // Reply has ZERO lexical/concept overlap with the post — flag as off_context if its content words are mostly generic filler!
  const isEnFuncWord = (word) => {
    EN_FUNC_STOP.lastIndex = 0;
    return EN_FUNC_STOP.test(word);
  };
  const isVietnameseReply = lang?.code === "vi" || VI_EXCLUSIVE_RE.test(clean);
  const minContentLen = isVietnameseReply ? 2 : 3;
  const contentWords = cleanReplyTokens.filter(
    (w) => w.length >= minContentLen && !TOPIC_STOPWORDS.has(w) && !isEnFuncWord(w)
  );

  if (contentWords.length === 0) return true;
  const nonGenericWords = contentWords.filter((w) => !ABSTRACT_FILLER_WORDS.has(w));
  if (nonGenericWords.length === 0) return true;
  if (cleanReplyTokens.length <= 8 && nonGenericWords.length <= 1) return true;

  return false;
}

const SPACE_FREE_SCRIPT_RE =
  /[\u3041-\u3096\u30a1-\u30fa\uff66-\uff9f\u4e00-\u9fff\u3400-\u4dbf\u0e00-\u0e7f]/g;

function computeWordOverlapRatio(a, b) {
  const cleanStr = (s) =>
    String(s || "")
      .replace(KAOMOJI_RE, " ")
      .toLowerCase()
      .replace(/https?:\/\/\S+/gi, " ")
      .replace(/[$@#][a-z0-9_]+/gi, " ")
      .replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ")
      .replace(/\s+/g, " ")
      .trim();

  const ca = cleanStr(a);
  const cb = cleanStr(b);
  if (!ca || !cb) return 0;

  // Character-bigram overlap ONLY when texts are genuinely space-free CJK/Thai (>=2 space-free chars & majority non-Latin)
  const sfA = countMatches(SPACE_FREE_SCRIPT_RE, ca);
  const sfB = countMatches(SPACE_FREE_SCRIPT_RE, cb);
  const compactA = ca.replace(/\s+/g, "");
  const compactB = cb.replace(/\s+/g, "");
  const isSpaceFree =
    (sfA >= 2 && sfA * 2 >= compactA.length) || (sfB >= 2 && sfB * 2 >= compactB.length);

  if (isSpaceFree) {
    if (compactA.length < 4 || compactB.length < 4) return 0;
    const bigramsA = [];
    for (let i = 0; i < compactA.length - 1; i++) {
      bigramsA.push(compactA.slice(i, i + 2));
    }
    const bigramsB = new Set();
    for (let i = 0; i < compactB.length - 1; i++) {
      bigramsB.add(compactB.slice(i, i + 2));
    }
    if (bigramsA.length < 3 || bigramsB.size < 3) return 0;
    let shared = 0;
    for (const bg of bigramsA) {
      if (bigramsB.has(bg)) shared += 1;
    }
    return shared / bigramsA.length;
  }

  // Unicode-aware word overlap (supports Vietnamese, Korean, Cyrillic, Arabic w/ harakat, Hindi w/ matras, Latin)
  const useShorterMin =
    VI_EXCLUSIVE_RE.test(ca) ||
    VI_EXCLUSIVE_RE.test(cb) ||
    /[\uac00-\ud7af\u0400-\u04ff\u0600-\u06ff\u0900-\u097f]/.test(ca + cb);
  const minWordLen = useShorterMin ? 2 : 4;
  const minTokens = useShorterMin ? 3 : 4;

  const wordsA = ca.split(/\s+/).filter((w) => w.length >= minWordLen);
  const wordsB = new Set(cb.split(/\s+/).filter((w) => w.length >= minWordLen));
  if (wordsA.length < minTokens || wordsB.size < minTokens) return 0;
  let shared = 0;
  for (const w of wordsA) {
    if (wordsB.has(w)) shared += 1;
  }
  return shared / wordsA.length;
}

function auditGeneratedReply(replyText, post, lang, options = {}) {
  const issues = [];
  const clean = String(replyText || "").trim();
  if (!clean) {
    issues.push("empty");
    return issues;
  }

  if (!isReplyInExpectedLanguage(clean, lang)) {
    issues.push("wrong_lang");
  }

  if (AI_SLOP_RE.test(clean)) {
    issues.push("ai_slop");
  }

  if (isGenericOrDetachedReply(clean, post, lang, options)) {
    issues.push("off_context");
  }

  // Detect parroting (copying >=75% of meaningful words verbatim from the post)
  if (post?.tweetText && options.mood !== "greeting") {
    const overlap = computeWordOverlapRatio(clean, post.tweetText);
    if (overlap >= 0.75) {
      issues.push("parroting");
    }
  }

  // Detect hallucinating unseen video or unseen image when Vision wasn't attached
  if (post?.mediaType === "Video Post" && VIDEO_CLAIM_RE.test(clean)) {
    issues.push("media_hallucination");
  } else if (
    !options.visionAttached &&
    post?.mediaType === "Image/Chart Post" &&
    !post?.imageAlt &&
    UNSEEN_VISUAL_CLAIM_RE.test(clean)
  ) {
    issues.push("media_hallucination");
  }

  // Detect overly long essay-style replies
  if (lang?.cjk || lang?.korean) {
    if (clean.length > 65) issues.push("too_long");
  } else {
    const wc = clean.split(/\s+/).filter(Boolean).length;
    if (wc > 26 || clean.length > 190) issues.push("too_long");
  }

  // On Regenerate, flag if the model produced almost the exact same reply as previousDraft
  if (options.previousDraft) {
    const normNew = clean.toLowerCase().replace(/\s+/g, "");
    const normOld = String(options.previousDraft).toLowerCase().replace(/\s+/g, "");
    if (normNew === normOld || computeWordOverlapRatio(clean, options.previousDraft) >= 0.65) {
      issues.push("same_as_previous");
    }
  }

  return issues;
}

function buildQualityFixMessages(draftReply, issues, lang, post, options = {}) {
  // Combine ALL available post context fields and place high-priority [Community Note] right after main post so it is never truncated away
  const snippetParts = [];
  if (post?.articleTitle) snippetParts.push(`[Article] ${String(post.articleTitle).slice(0, 140)}`);
  if (post?.tweetText) snippetParts.push(String(post.tweetText).slice(0, 320));
  if (post?.communityNote) {
    snippetParts.push(`[Community Note] ${String(post.communityNote).slice(0, 220)}`);
  }
  if (post?.quotedText) snippetParts.push(`[Quoted] ${String(post.quotedText).slice(0, 220)}`);
  if (post?.selfThreadContinuation) {
    snippetParts.push(`[Thread] ${String(post.selfThreadContinuation).slice(0, 160)}`);
  }
  if (post?.pollOptions) snippetParts.push(`[Poll] ${String(post.pollOptions).slice(0, 120)}`);
  if (post?.cardSummary) snippetParts.push(`[Card] ${String(post.cardSummary).slice(0, 140)}`);
  if (post?.imageAlt) snippetParts.push(`[Image Alt] ${String(post.imageAlt).slice(0, 140)}`);
  const postSnippet = snippetParts.join("\n").slice(0, 960);

  const isQuoteMode = (options.composerMode || post?.composerMode) === "quote";
  const isSensitive = options.mood === "sensitive" || options.register === "empathetic";
  const isEmptyIssue = issues.includes("empty");

  const fixNotes = [];
  if (isEmptyIssue) {
    fixNotes.push(
      "The previous output contained no usable reply line (only truncated headers or empty output). Write ONE fresh, complete, natural response from scratch with NO INTENT:/HOOK:/REPLY: labels."
    );
  }
  if (issues.includes("wrong_lang")) {
    fixNotes.push(`Must be 100% natural native ${lang.label} (${lang.nativeName || lang.label}) — ZERO English sentences if target is non-English.`);
  }
  if (issues.includes("ai_slop")) {
    fixNotes.push("Remove ALL AI clichés, two-sided contrast templates, PR/shill headline phrasing ('actively shaping the future of...', 'at the regulatory level! $TICKER'), and filler ('worth watching', 'setuju banget', '注目ですね'). Make it sound like a crisp, real human reply on X.");
  }
  if (issues.includes("off_context")) {
    const keyTerms = extractPostTopicKeywords(post).slice(0, 6).join(", ");
    fixNotes.push(
      `DISCONNECTED / VAGUE REPLY: The draft "${draftReply}" is generic filler with zero connection to the post! Write ONE crisp, natural X reaction (4–12 words) that directly reacts to specific details in the post${keyTerms ? ` (such as: ${keyTerms})` : ""} — sound like a real human on X, never a PR summary.`
    );
  }
  if (issues.includes("parroting")) {
    fixNotes.push("Do NOT repeat/reword the post text back — react with a fresh human response or quick question instead.");
  }
  if (issues.includes("media_hallucination")) {
    fixNotes.push("Do NOT pretend you watched the video or saw an unseen chart/image — react strictly to the written post text only.");
  }
  if (issues.includes("too_long")) {
    fixNotes.push("Shorten sharply to ONE brief spontaneous X line (4–12 words or 8–26 CJK chars).");
  }
  if (issues.includes("same_as_previous") && options.previousDraft) {
    fixNotes.push(`Completely abandon the angle/wording of "${options.previousDraft}" and react to a different aspect of the post.`);
  }
  if (options.userSeed) {
    fixNotes.push(`Honor the user's intended direction/seed naturally: "${options.userSeed}".`);
  }
  if (options.angle && options.angle !== "auto" && !(isSensitive && options.angle === "witty")) {
    fixNotes.push(`Keep the requested reaction angle: ${options.angle}.`);
  }
  const rewriteTickers = (Array.isArray(options.tickers) ? options.tickers : [])
    .map((t) => String(t || "").toUpperCase())
    .filter(Boolean);
  if (rewriteTickers.length > 0 && !isSensitive && options.mood !== "greeting") {
    fixNotes.push(
      `Prefer weaving the post's ticker (${rewriteTickers.slice(0, 2).join(" / ")}) naturally inside the reply in ALL CAPS (NEVER lowercase like ${rewriteTickers[0].toLowerCase()}, and never tacked onto the end after punctuation).`
    );
  }
  if (fixNotes.length === 0) {
    fixNotes.push("Write ONE natural, concrete, grounded response directly reacting to the post.");
  }

  const targetDesc = `${lang.label}${lang.nativeName ? ` (${lang.nativeName})` : ""}`;
  const registerHint = isSensitive
    ? "1 brief, sincere, respectful line (no jokes, no casual slang, no emojis, no quotes)."
    : lang.code === "ja" && options.register !== "casual"
      ? "Use soft natural Japanese (やわらかい口語〜軽い敬語), no '。', no emojis."
      : lang.code === "ko" && options.register !== "casual"
        ? "Use natural polite Korean (해요체), no ending period, no emojis."
        : lang.cjk
          ? "1 short casual line (8–24 chars), no '。', no emojis, no quotes."
          : lang.korean
            ? "1 short casual Korean line (6–28 chars), no ending period, no emojis."
            : lang.nonLatin
              ? "1 short natural line (4–12 words), no ending period, no emojis."
              : "1 crisp casual X line (4–12 words), natural X casing (keep acronyms/tickers uppercase), no ending period, no hype emojis, no quotes.";

  const modeVerb = isQuoteMode ? "X Quote Tweet commentary" : "X reply";
  const userText = isEmptyIssue
    ? `${postSnippet ? `Target post:\n${postSnippet}\n\n` : ""}` +
      `The previous attempt produced no usable final line. Write a fresh ${modeVerb} strictly in ${targetDesc}:`
    : `${postSnippet ? `Target post:\n${postSnippet}\n\n` : ""}` +
      `Draft to fix: ${draftReply}\n\n` +
      `Output ONLY the fixed ${targetDesc} ${modeVerb}:`;

  const visionImgs = Array.isArray(options.visionImages) ? options.visionImages : [];
  const userContent =
    options.visionAttached && visionImgs.length > 0
      ? buildUserContentWithVision(userText, visionImgs, true)
      : userText;

  return [
    {
      role: "system",
      content:
        `${isEmptyIssue ? "Write a fresh" : "Rewrite the draft"} ${modeVerb} strictly in natural native ${targetDesc}. ` +
        `Fix these exact issues:\n- ${fixNotes.join("\n- ")}\n` +
        `Format: ${registerHint} Output ONLY the final ${isQuoteMode ? "quote commentary" : "reply"} line (no INTENT/HOOK/POINT/REPLY prefix).`,
    },
    {
      role: "user",
      content: userContent,
    },
  ];
}

function buildRewriteMessages(wrongReply, lang, post) {
  return buildQualityFixMessages(wrongReply, ["wrong_lang"], lang, post);
}

const MAX_VISION_IMAGES = 4;
const MAX_INLINE_IMAGE_BYTES = 2.5 * 1024 * 1024;
const MAX_TOTAL_INLINE_BYTES = 4.5 * 1024 * 1024;
const IMAGE_FETCH_TIMEOUT_MS = 4500;

function bytesToBase64(bytes) {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, chunk);
  }
  return btoa(binary);
}

function downgradeXMediaToMedium(url) {
  try {
    const u = new URL(url);
    if (/(^|\.)twimg\.com$/i.test(u.hostname) && u.searchParams.has("name")) {
      u.searchParams.set("name", "medium");
      return u.toString();
    }
  } catch (e) {}
  return "";
}

// Fetch X media directly in the service worker and inline as base64 Data URI
// so third-party / self-hosted Vision APIs can always see the exact images even if they cannot fetch pbs.twimg.com
async function fetchImageAsDataUrl(url, maxAllowedBytes = MAX_INLINE_IMAGE_BYTES) {
  try {
    const parsed = new URL(url);
    if (!/(^|\.)twimg\.com$/i.test(parsed.hostname)) {
      return { payload: url, bytes: 0 };
    }
  } catch (e) {
    return { payload: url, bytes: 0 };
  }

  const fetchOnce = async (targetUrl) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), IMAGE_FETCH_TIMEOUT_MS);
    try {
      const resp = await fetch(targetUrl, {
        method: "GET",
        signal: controller.signal,
        cache: "force-cache",
      });
      if (!resp.ok) {
        // Drop dead/expired media (404/410) instead of feeding broken URLs to Vision
        if (resp.status === 404 || resp.status === 410) return { drop: true };
        return { fallbackUrl: targetUrl };
      }
      const rawType = String(resp.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
      // Never base64-encode HTML/XML error pages or SVG as fake image/jpeg
      if (!rawType.startsWith("image/") || rawType === "image/svg+xml") {
        return { drop: true };
      }
      const normalizedType = rawType === "image/jpg" ? "image/jpeg" : rawType;
      const supportedMime = /^image\/(jpeg|png|webp|gif)$/i.test(normalizedType)
        ? normalizedType
        : "";
      if (!supportedMime) {
        return { fallbackUrl: targetUrl };
      }
      const buf = await resp.arrayBuffer();
      if (!buf || buf.byteLength === 0) {
        return { drop: true };
      }
      if (buf.byteLength > maxAllowedBytes) {
        return { tooLarge: true, fallbackUrl: targetUrl };
      }
      const b64 = bytesToBase64(new Uint8Array(buf));
      return { payload: `data:${supportedMime};base64,${b64}`, bytes: buf.byteLength };
    } catch (e) {
      return { fallbackUrl: targetUrl };
    } finally {
      clearTimeout(timer);
    }
  };

  let res = await fetchOnce(url);
  if (res.tooLarge) {
    const mediumUrl = downgradeXMediaToMedium(url);
    if (mediumUrl && mediumUrl !== url) {
      res = await fetchOnce(mediumUrl);
    }
  }
  if (res.drop) return { payload: "", bytes: 0 };
  if (res.payload) return { payload: res.payload, bytes: res.bytes };
  return { payload: res.fallbackUrl || url, bytes: 0 };
}

async function prepareVisionImagePayloads(imageUrls) {
  if (!Array.isArray(imageUrls) || imageUrls.length === 0) {
    return { payloads: [], survivingUrls: [] };
  }
  const validUrls = imageUrls
    .filter((u) => typeof u === "string" && /^https?:\/\//i.test(u))
    .slice(0, MAX_VISION_IMAGES);
  if (validUrls.length === 0) return { payloads: [], survivingUrls: [] };

  const fetched = await Promise.all(validUrls.map((url) => fetchImageAsDataUrl(url, MAX_INLINE_IMAGE_BYTES)));
  const payloads = [];
  const survivingUrls = [];
  let totalBytes = 0;

  for (let i = 0; i < fetched.length; i++) {
    const item = fetched[i];
    if (!item || !item.payload) continue;
    survivingUrls.push(validUrls[i]);
    if (item.bytes > 0) {
      if (totalBytes + item.bytes <= MAX_TOTAL_INLINE_BYTES) {
        totalBytes += item.bytes;
        payloads.push(item.payload);
      } else {
        // Keep total JSON body safely under proxy size limits by falling back to remote URL for overflow images
        payloads.push(validUrls[i]);
      }
    } else {
      payloads.push(item.payload);
    }
  }
  return { payloads, survivingUrls };
}

function buildUserContentWithVision(textPrompt, resolvedImages, visionEnabled) {
  if (!visionEnabled || !Array.isArray(resolvedImages) || resolvedImages.length === 0) {
    return textPrompt;
  }
  const valid = resolvedImages
    .filter((u) => typeof u === "string" && (/^https?:\/\//i.test(u) || /^data:image\//i.test(u)))
    .slice(0, MAX_VISION_IMAGES);
  if (valid.length === 0) return textPrompt;

  // Use "high" detail for 1-2 images so small chart numbers and screenshot text are crystal clear
  const detailLevel = valid.length <= 2 ? "high" : "auto";
  return [
    { type: "text", text: textPrompt },
    ...valid.map((url) => ({
      type: "image_url",
      image_url: { url, detail: detailLevel },
    })),
  ];
}

function extractMessageContentString(raw) {
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) {
    return raw
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          // Never extract explicit thinking/reasoning content blocks into the reply text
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

function inspectReplyContentFromData(data) {
  const msg = data?.choices?.[0]?.message;
  let text = extractMessageContentString(msg?.content);
  if (!text && typeof data?.choices?.[0]?.text === "string") {
    text = data.choices[0].text;
  }
  const hasThinkingArrayBlock = Boolean(
    Array.isArray(msg?.content) &&
      msg.content.some((p) => p && typeof p.type === "string" && /^(?:thinking|reasoning)/i.test(p.type))
  );
  const stripped = stripThinkingBlocks(text);
  const reasoningTruncated = Boolean(
    stripped.reasoningOnly ||
      ((Boolean(msg?.reasoning_content) || Boolean(msg?.reasoning) || hasThinkingArrayBlock) &&
        !stripped.text)
  );
  return {
    text: stripped.text,
    rawText: String(text || ""),
    reasoningTruncated,
  };
}

function extractReplyContentFromData(data) {
  return inspectReplyContentFromData(data).text;
}

function isNonVisionConfigError(res) {
  if (!res || !res.data) return false;
  const root = Array.isArray(res.data) ? res.data[0] : res.data;
  if (!root || typeof root !== "object") {
    return typeof res.data === "string"
      ? /model[\s_-]?not[\s_-]?found|unknown[\s_-]?model|invalid[\s_-]?api[\s_-]?key|unauthorized|authentication|insufficient[\s_-]?(?:quota|balance|credits?|funds)|rate[\s_-]?limit/i.test(
          res.data
        )
      : false;
  }
  const errObj = root.error;
  const parts = [];
  const collectErrObj = (obj) => {
    if (!obj) return;
    if (typeof obj === "string") {
      parts.push(obj);
      return;
    }
    if (typeof obj !== "object") return;
    if (obj.code) parts.push(String(obj.code));
    if (obj.type) parts.push(String(obj.type));
    if (obj.message) parts.push(String(obj.message));
    if (typeof obj.error === "string") parts.push(obj.error);
    else if (obj.error && typeof obj.error === "object") {
      if (obj.error.code) parts.push(String(obj.error.code));
      if (obj.error.type) parts.push(String(obj.error.type));
      if (obj.error.message) parts.push(String(obj.error.message));
    }
    if (obj.metadata && typeof obj.metadata === "object") {
      if (typeof obj.metadata.raw === "string") parts.push(obj.metadata.raw);
      if (typeof obj.metadata.message === "string") parts.push(obj.metadata.message);
    }
  };
  collectErrObj(errObj);
  if (root.code) parts.push(String(root.code));
  if (Array.isArray(root.choices) && root.choices[0]?.error) {
    collectErrObj(root.choices[0].error);
  }
  if (typeof root.message === "string") parts.push(root.message);
  if (typeof root.detail === "string") {
    parts.push(root.detail);
  } else if (Array.isArray(root.detail)) {
    for (const d of root.detail) {
      if (typeof d === "string") parts.push(d);
      else if (d && typeof d.msg === "string") parts.push(d.msg);
      else if (d && typeof d.message === "string") parts.push(d.message);
    }
  } else if (root.detail && typeof root.detail === "object") {
    collectErrObj(root.detail);
  }
  if (typeof root._raw === "string") parts.push(root._raw);
  const combined = parts.join(" ");
  // Exclude context_length so image-inflated context overflows still fall back to text-only, and scope "does not exist" to model errors
  return /model[\s_-]?not[\s_-]?found|\bmodel\b[^.\n]{0,60}(?:not\s+found|does\s+not\s+exist)|unknown[\s_-]?model|invalid[\s_-]?model|invalid[\s_-]?api[\s_-]?key|api[\s_-]?key\s+(?:not\s+valid|invalid|expired)|incorrect\s+api\s+key|unauthorized|authentication|insufficient[\s_-]?(?:quota|balance|credits?|funds)|quota[\s_-]?exceeded|billing|rate[\s_-]?limit/i.test(
    combined
  );
}

function hasAnyTargetNonLatinScript(text, lang) {
  const s = String(text || "");
  if (!s || !lang) return false;
  switch (lang.code) {
    case "ja":
      return countMatches(KANA_RE, s.replace(KAOMOJI_RE, "")) >= 1;
    case "ko":
      return /[\uac00-\ud7af\u1100-\u11ff\u3130-\u318f]/.test(s);
    case "zh-CN":
    case "zh-TW":
      return (
        /[\u4e00-\u9fff\u3400-\u4dbf]/.test(s) &&
        countMatches(KANA_RE, s.replace(KAOMOJI_RE, "")) === 0
      );
    case "ru":
    case "uk":
      return /[\u0400-\u04ff]/.test(s);
    case "ar":
      return /[\u0600-\u06ff\u0750-\u077f]/.test(s);
    case "th":
      return /[\u0e00-\u0e7f]/.test(s);
    case "hi":
      return /[\u0900-\u097f]/.test(s);
    default:
      return false;
  }
}

// ═══════════════════════════════════════════════════════════════
// Endpoint Validation & Shared Fetch Runner
// ═══════════════════════════════════════════════════════════════
function validateEndpoint(endpoint) {
  if (!endpoint) return { error: "Base URL is empty. Set it in Settings." };
  let parsed;
  try {
    parsed = new URL(endpoint);
  } catch (e) {
    return {
      error: `Invalid Base URL: "${endpoint}". Example: https://api.x.ai/v1`,
    };
  }
  if (!/^https?:$/.test(parsed.protocol)) {
    return { error: `Base URL must use http:// or https://, not "${parsed.protocol}"` };
  }
  return { parsed, originPattern: parsed.origin + "/*" };
}

function hasHostPermission(originPattern) {
  return new Promise((resolve) => {
    try {
      chrome.permissions.contains({ origins: [originPattern] }, (granted) => {
        void chrome.runtime.lastError;
        resolve(!!granted);
      });
    } catch (e) {
      resolve(true);
    }
  });
}

async function probeOrigin(origin, maxProbeMs = PROBE_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1500, Math.min(PROBE_TIMEOUT_MS, maxProbeMs)));
  try {
    const resp = await fetch(origin + "/", {
      method: "GET",
      signal: controller.signal,
      cache: "no-store",
      redirect: "manual",
    });
    if (resp.type === "opaqueredirect" || resp.status === 0) {
      return { reachable: true, status: "3xx redirect" };
    }
    return { reachable: true, status: resp.status };
  } catch (e) {
    return {
      reachable: false,
      reason: e && e.name === "AbortError" ? "no response" : (e && e.message) || "unreachable",
    };
  } finally {
    clearTimeout(timer);
  }
}

async function runCompletion({
  endpoint,
  parsedEndpoint,
  originPattern,
  apiKey,
  body,
  timeoutMs,
  deadlineMs = 0,
  skipProbe = false,
}) {
  const granted = await hasHostPermission(originPattern);
  if (!granted) {
    return {
      ok: false,
      code: "no_permission",
      error:
        `Missing host permission for ${parsedEndpoint.origin}. ` +
        `Open Settings → click "Allow Host Access" → Allow.`,
    };
  }

  const limit = normalizeTimeout(timeoutMs);
  const startedAt = Date.now();
  const hardDeadline = deadlineMs > 0 ? Math.min(startedAt + limit, deadlineMs) : startedAt + limit;

  const attempt = async () => {
    const remainingMs = hardDeadline - Date.now();
    if (remainingMs <= 300) {
      const abortErr = new Error("Request deadline exceeded");
      abortErr.name = "AbortError";
      throw abortErr;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remainingMs);
    try {
      const resp = await fetch(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(body),
        signal: controller.signal,
        redirect: "follow",
      });

      const rawBody = await resp.text();
      let data = null;
      try {
        data = rawBody ? JSON.parse(rawBody) : null;
      } catch (e) {
        data = { _raw: rawBody.slice(0, 500) };
      }
      const latencyMs = Date.now() - startedAt;

      // Reject HTTP 200 HTML/non-JSON pages, empty-choices error envelopes (OpenRouter/LiteLLM/One-API), or choice-level errors
      if (resp.ok) {
        if (!data || typeof data !== "object" || Object.prototype.hasOwnProperty.call(data, "_raw")) {
          const snippet = String(data?._raw || "")
            .replace(/<[^>]+>/g, " ")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 140);
          return {
            ok: false,
            status: resp.status,
            code: "invalid_response",
            error: `HTTP ${resp.status} — Endpoint returned non-JSON response (check your Base URL)${snippet ? `: ${snippet}` : "."}`,
            data,
            latencyMs,
          };
        }
        const hasErrorPayload = (e) => {
          if (typeof e === "string") return e.trim().length > 0;
          if (typeof e === "number") return Number.isFinite(e) && e !== 0;
          if (typeof e === "boolean") return e === true;
          if (Array.isArray(e)) return e.some(hasErrorPayload);
          if (e && typeof e === "object") return Object.values(e).some(hasErrorPayload);
          return false;
        };
        const root = Array.isArray(data)
          ? data.length > 0 && data[0] && typeof data[0] === "object"
            ? data[0]
            : null
          : data;
        const hasChoices =
          Boolean(root) &&
          Array.isArray(root.choices) &&
          root.choices.length > 0 &&
          Boolean(root.choices[0] && typeof root.choices[0] === "object");
        if (root && hasErrorPayload(root.error) && (!hasChoices || !extractReplyContentFromData(root))) {
          return {
            ok: false,
            status: resp.status,
            code: "upstream_error",
            data,
            latencyMs,
          };
        }
        if (hasChoices && hasErrorPayload(root.choices[0]?.error) && !extractReplyContentFromData(root)) {
          return {
            ok: false,
            status: resp.status,
            code: "upstream_error",
            data: { ...root, error: root.choices[0].error },
            latencyMs,
          };
        }
        if (!hasChoices) {
          return {
            ok: false,
            status: resp.status,
            code: "invalid_response",
            error: `HTTP ${resp.status} — Response is missing OpenAI-compatible "choices" entries (check your Base URL / provider).`,
            data,
            latencyMs,
          };
        }
        return {
          ok: true,
          status: resp.status,
          data: root,
          latencyMs,
        };
      }

      return {
        ok: resp.ok,
        status: resp.status,
        data,
        latencyMs,
      };
    } finally {
      clearTimeout(timer);
    }
  };

  let lastErr = null;
  for (let i = 0; i < 2; i++) {
    try {
      return await attempt();
    } catch (err) {
      lastErr = err;
      if (!err || err.name !== "TypeError" || i === 1) break;
      if (hardDeadline - Date.now() <= RETRY_DELAY_MS + 1000) break;
      await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
    }
  }

  const err = lastErr || new Error("unknown error");
  const elapsedSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));

  if (err.name === "AbortError") {
    const canProbe =
      !skipProbe && (deadlineMs <= 0 || deadlineMs - Date.now() > 3500);
    if (!canProbe) {
      return {
        ok: false,
        code: "timeout",
        error: `Timed out after ${elapsedSec}s waiting for ${parsedEndpoint.host}. Try increasing "Request Timeout" in Settings.`,
      };
    }
    const probeBudget = deadlineMs > 0 ? Math.min(PROBE_TIMEOUT_MS, deadlineMs - Date.now() - 1000) : PROBE_TIMEOUT_MS;
    const probe = await probeOrigin(parsedEndpoint.origin, probeBudget);
    const statusDesc = typeof probe.status === "number" ? `HTTP ${probe.status}` : String(probe.status || "reachable");
    const verdict = probe.reachable
      ? `Server at ${parsedEndpoint.origin} is reachable (${statusDesc}), but ` +
        `/chat/completions did not finish within ${elapsedSec}s. ` +
        `Try increasing "Request Timeout" in Settings for slower reasoning models.`
      : `Host ${parsedEndpoint.host} did not respond over HTTP (${probe.reason}). ` +
        `Check the Base URL, port, and server status.`;
    return { ok: false, code: "timeout", error: `Timed out after ${elapsedSec}s. ${verdict}` };
  }

  if (
    err.name === "TypeError" ||
    /failed to fetch|networkerror|load failed|network error/i.test(err.message || "")
  ) {
    return {
      ok: false,
      code: "failed_to_fetch",
      error:
        `Could not reach ${parsedEndpoint.host}. Possible causes: ` +
        `(1) missing host permission → Settings → "Allow Host Access", ` +
        `(2) wrong Base URL or port, ` +
        `(3) server refused connection, ` +
        `(4) try https:// if Base URL uses http://. [detail: ${err.message}]`,
    };
  }

  return { ok: false, code: "network", error: err.message || String(err) };
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  const action = request && request.action;

  if (action === "openOptions") {
    try {
      chrome.runtime.openOptionsPage(() => {
        void chrome.runtime.lastError;
        sendResponse({ ok: true });
      });
    } catch (e) {
      sendResponse({ ok: false, error: e.message });
    }
    return true;
  }

  if (action === "clearReplyMemory") {
    clearRecentReplies().then(sendResponse);
    return true;
  }

  if (
    action !== "generateReply" &&
    action !== "testConnection" &&
    action !== "translatePreview"
  ) {
    return false;
  }

  const {
    endpoint,
    apiKey,
    model,
    systemPrompt,
    post,
    timeoutMs,
    angle,
    visionMode,
    previousDraft,
    userSeed,
    replyText,
    sourceLang,
  } = request;

  const check = validateEndpoint(endpoint);
  if (check.error) {
    sendResponse({ ok: false, code: "invalid_endpoint", error: check.error });
    return true;
  }
  if (!apiKey || !String(apiKey).trim()) {
    sendResponse({ ok: false, code: "no_key", error: "API key is empty. Please set it in Settings." });
    return true;
  }

  const parsedEndpoint = check.parsed;
  const originPattern = check.originPattern;
  const cleanKey = String(apiKey).trim();

  if (action === "testConnection") {
    runCompletion({
      endpoint,
      parsedEndpoint,
      originPattern,
      apiKey: cleanKey,
      timeoutMs,
      body: {
        model: model,
        messages: [{ role: "user", content: "Reply with the single word: ok" }],
        max_tokens: 64,
        stream: false,
      },
    })
      .then(sendResponse)
      .catch((err) =>
        sendResponse({ ok: false, code: "internal", error: err?.message || String(err) })
      );
    return true;
  }

  // Non-blocking English Translation Preview for non-English replies (ZH, JA, KO, ID, AR, RU, ES, etc.)
  if (action === "translatePreview") {
    runCompletion({
      endpoint,
      parsedEndpoint,
      originPattern,
      apiKey: cleanKey,
      timeoutMs: Math.min(normalizeTimeout(timeoutMs), 25000),
      skipProbe: true,
      body: {
        model: model,
        messages: [
          {
            role: "system",
            content:
              "Translate the given short X reply into natural, concise English so the user knows its exact meaning before posting. Output ONLY the English translation in 1 short line, no quotes, no explanation.",
          },
          {
            role: "user",
            content: `Source language (${sourceLang || "non-English"}): ${String(replyText || "").slice(0, 280)}\nEnglish meaning:`,
          },
        ],
        max_tokens: 512,
        temperature: 0.2,
        stream: false,
      },
    })
      .then((res) => {
        const translated = res?.ok ? extractReplyContentFromData(res.data) : "";
        const cleanTranslation = stripBalancedOuterQuotes(translated).trim();
        sendResponse({
          ok: Boolean(cleanTranslation),
          translation: cleanTranslation,
        });
      })
      .catch((err) =>
        sendResponse({ ok: false, error: err?.message || String(err) })
      );
    return true;
  }

  (async () => {
    const baseTimeoutMs = normalizeTimeout(timeoutMs);
    // Keep end-to-end budget strictly <= 270s (safely below Chrome MV3 300s hard Service Worker limit)
    const overallDeadline = Date.now() + Math.min(baseTimeoutMs * 2 + 15000, 270000);
    const remainingBudget = () => Math.min(baseTimeoutMs, Math.max(0, overallDeadline - Date.now()));

    const entityScanText = [
      post?.articleTitle,
      post?.tweetText,
      post?.selfThreadContinuation,
      post?.pollOptions,
      post?.quotedText,
      post?.cardSummary,
    ]
      .filter(Boolean)
      .join("\n");

    const recentReplies = await getRecentReplies();
    const lang = resolveReplyLanguage(post);
    const detected = detectTickersAndProjects(entityScanText);
    const mood = detectPostMood(post);
    const register = detectSocialRegister(post, lang, mood);
    const cleanPrevDraft = String(previousDraft || "").trim().slice(0, 180);
    const cleanUserSeed = String(userSeed || "").trim().slice(0, 160);
    const lockOptions = {
      mood,
      register,
      previousDraft: cleanPrevDraft,
      userSeed: cleanUserSeed,
    };

    const visionEnabled = visionMode !== false;
    const rawVisionUrls =
      visionEnabled && Array.isArray(post?.imageUrls)
        ? post.imageUrls
            .filter((u) => typeof u === "string" && /^https?:\/\//i.test(u))
            .slice(0, MAX_VISION_IMAGES)
        : [];
    const preparedVision =
      rawVisionUrls.length > 0
        ? await prepareVisionImagePayloads(rawVisionUrls)
        : { payloads: [], survivingUrls: [] };
    const preparedVisionImages = preparedVision.payloads;
    const survivingVisionUrls = preparedVision.survivingUrls;
    const willAttachVision = preparedVisionImages.length > 0;
    const sentInlineDataUri = preparedVisionImages.some((u) => /^data:image\//i.test(u));

    // Pre-flight guard: never invoke LLM with empty context if there is neither readable text nor a loaded image
    if (!hasReadableTextContext(post) && !willAttachVision) {
      const postHadImages = Array.isArray(post?.imageUrls) && post.imageUrls.length > 0;
      const errMsg = !visionEnabled && postHadImages
        ? "This post only has an image — enable Vision mode so AI can read it before replying."
        : rawVisionUrls.length === 0
          ? "No readable post text or valid image was found on this post."
          : "Could not load the attached image(s) and this post has no readable text. Please retry or check if the image is still available.";
      return {
        ok: false,
        code: "vision_required",
        error: errMsg,
        detectedLang: lang.code,
      };
    }

    const { systemLock, userReminder, hasMetrics } = contextLock(
      lang,
      post,
      detected,
      systemPrompt,
      angle,
      recentReplies,
      willAttachVision,
      lockOptions
    );

    const dynamicTemp = computeDynamicTemperature({
      angle,
      mood,
      hasMetrics,
      isRegenerate: Boolean(cleanPrevDraft),
      hasUserSeed: Boolean(cleanUserSeed),
    });

    const systemMessage = {
      role: "system",
      content: buildSystemHeader(lang, register) + "\n\n" + systemLock,
    };

    const plainUserPrompt =
      formatPostBlock(post, preparedVisionImages.length) + "\n\n" + userReminder;
    const multimodalContent = buildUserContentWithVision(
      plainUserPrompt,
      preparedVisionImages,
      visionEnabled
    );
    const usedVisionPayload = Array.isArray(multimodalContent);
    let finalVisionAttached = usedVisionPayload;
    let activeVisionImages = preparedVisionImages;

    let firstRes = await runCompletion({
      endpoint,
      parsedEndpoint,
      originPattern,
      apiKey: cleanKey,
      timeoutMs: Math.max(MIN_TIMEOUT_MS, remainingBudget()),
      deadlineMs: overallDeadline,
      body: {
        model: model,
        messages: [
          systemMessage,
          { role: "user", content: multimodalContent },
        ],
        max_tokens: 1024,
        temperature: dynamicTemp,
        stream: false,
      },
    });

    // If base64 payload triggered HTTP 413 Payload Too Large, retry Vision using ONLY surviving remote URLs (never dropped 404/SVG URLs)
    const retry413Budget = remainingBudget();
    if (
      usedVisionPayload &&
      sentInlineDataUri &&
      firstRes &&
      !firstRes.ok &&
      firstRes.status === 413 &&
      survivingVisionUrls.length > 0 &&
      retry413Budget >= MIN_TIMEOUT_MS
    ) {
      activeVisionImages = survivingVisionUrls;
      const remoteUrlContent = buildUserContentWithVision(
        formatPostBlock(post, survivingVisionUrls.length) + "\n\n" + userReminder,
        survivingVisionUrls,
        visionEnabled
      );
      firstRes = await runCompletion({
        endpoint,
        parsedEndpoint,
        originPattern,
        apiKey: cleanKey,
        timeoutMs: retry413Budget,
        deadlineMs: overallDeadline,
        body: {
          model: model,
          messages: [
            systemMessage,
            { role: "user", content: remoteUrlContent },
          ],
          max_tokens: 1024,
          temperature: dynamicTemp,
          stream: false,
        },
      });
    }

    // Automatic plain-text fallback if the configured model/gateway rejected Vision inputs (HTTP 400 / 413 / 415 / 422
    // OR HTTP 200 OpenRouter/proxy upstream_error envelopes carrying an inner 400/413/415/422 or unspecified error code)
    // Skip fallback when the upstream error is clearly a model/auth/quota misconfiguration
    const innerErrRoot = Array.isArray(firstRes?.data) ? firstRes.data[0] : firstRes?.data;
    const rawInnerCode =
      innerErrRoot?.error?.code ?? innerErrRoot?.choices?.[0]?.error?.code ?? innerErrRoot?.code;
    const parsedInnerCode =
      rawInnerCode !== undefined && rawInnerCode !== null && String(rawInnerCode).trim() !== ""
        ? Number(rawInnerCode)
        : 0;
    const isVisionRejectInnerCode =
      parsedInnerCode === 0 ||
      parsedInnerCode === 400 ||
      parsedInnerCode === 413 ||
      parsedInnerCode === 415 ||
      parsedInnerCode === 422 ||
      (Number.isNaN(parsedInnerCode) &&
        /invalid[\s_-]?request|bad[\s_-]?request|unsupported[\s_-]?(?:media|image|vision|content|type)|payload[\s_-]?too[\s_-]?large|unprocessable|vision/i.test(
          String(rawInnerCode)
        ));
    const isVisionRejectStatus = Boolean(
      firstRes &&
        (firstRes.status === 400 ||
          firstRes.status === 413 ||
          firstRes.status === 415 ||
          firstRes.status === 422 ||
          (firstRes.code === "upstream_error" && isVisionRejectInnerCode))
    );
    if (
      usedVisionPayload &&
      firstRes &&
      !firstRes.ok &&
      isVisionRejectStatus &&
      !isNonVisionConfigError(firstRes)
    ) {
      // Never hallucinate a reply for an image-only post if the model rejected Vision and there is no text context
      if (!hasReadableTextContext(post)) {
        return {
          ok: false,
          code: "vision_required",
          error:
            "This post only contains an image/media and your current model does not support Vision. Switch to a Vision-capable model so AI can actually see the post before replying.",
          detectedLang: lang.code,
        };
      }

      const fallbackBudget = remainingBudget();
      if (fallbackBudget >= MIN_TIMEOUT_MS) {
        finalVisionAttached = false;
        // Rebuild system prompt with visionAttached=false so the model never hallucinates unseen images
        const textOnlyLock = contextLock(
          lang,
          post,
          detected,
          systemPrompt,
          angle,
          recentReplies,
          false,
          lockOptions
        );
        const textOnlySystemMessage = {
          role: "system",
          content: buildSystemHeader(lang, register) + "\n\n" + textOnlyLock.systemLock,
        };
        const textOnlyUserPrompt = formatPostBlock(post) + "\n\n" + textOnlyLock.userReminder;

        firstRes = await runCompletion({
          endpoint,
          parsedEndpoint,
          originPattern,
          apiKey: cleanKey,
          timeoutMs: fallbackBudget,
          deadlineMs: overallDeadline,
          body: {
            model: model,
            messages: [
              textOnlySystemMessage,
              { role: "user", content: textOnlyUserPrompt },
            ],
            max_tokens: 1024,
            temperature: dynamicTemp,
            stream: false,
          },
        });
      }
    }

    if (!firstRes || !firstRes.ok) {
      return { ...firstRes, detectedLang: lang.code };
    }

    const firstInfo = inspectReplyContentFromData(firstRes.data);
    const rawFirstContent = firstInfo.text;
    const firstCandidate = normalizeReplyTickersUppercase(
      extractStructuredReply(rawFirstContent),
      detected.tickers
    );
    const cleanFirstRes = patchCompletionReply(firstRes, firstCandidate);

    // If a reasoning model ran out of tokens inside <think>/reasoning_content, surface reasoningTruncated cleanly without Quality-Fix or polluting recentReplies
    if (!firstCandidate && firstInfo.reasoningTruncated) {
      return {
        ...cleanFirstRes,
        detectedLang: lang.code,
        detectedLangLabel: lang.label,
        reasoningTruncated: true,
      };
    }

    // Unified Post-Generation Quality Guard (language, AI slop, parroting, unseen media hallucination, length, regenerate duplicate, or truncated header-only output)
    const auditOpts = {
      visionAttached: finalVisionAttached,
      visionImages: finalVisionAttached ? activeVisionImages : [],
      mood,
      register,
      composerMode: post?.composerMode || "reply",
      previousDraft: cleanPrevDraft,
      userSeed: cleanUserSeed,
      angle,
      tickers: detected.tickers,
    };
    const issues = firstCandidate
      ? auditGeneratedReply(firstCandidate, post, lang, auditOpts)
      : rawFirstContent
        ? ["empty"]
        : [];

    let rewriteReasoningTruncated = false;
    const rewriteBudget = remainingBudget();
    if (issues.length > 0 && (firstCandidate || rawFirstContent) && rewriteBudget >= MIN_TIMEOUT_MS) {
      const rewriteRes = await runCompletion({
        endpoint,
        parsedEndpoint,
        originPattern,
        apiKey: cleanKey,
        timeoutMs: rewriteBudget,
        deadlineMs: overallDeadline,
        skipProbe: true,
        body: {
          model: model,
          messages: buildQualityFixMessages(
            firstCandidate,
            issues,
            lang,
            post,
            auditOpts
          ),
          max_tokens: 512,
          temperature: Math.min(0.72, dynamicTemp),
          stream: false,
        },
      });

      const rewriteInfo = rewriteRes?.ok
        ? inspectReplyContentFromData(rewriteRes.data)
        : { text: "", reasoningTruncated: false };
      rewriteReasoningTruncated = Boolean(rewriteInfo.reasoningTruncated);
      const rewrittenText = normalizeReplyTickersUppercase(
        extractStructuredReply(rewriteInfo.text),
        detected.tickers
      );
      if (rewrittenText) {
        const rewriteIssues = auditGeneratedReply(rewrittenText, post, lang, auditOpts);
        const recoveredEmpty = !firstCandidate && !rewriteIssues.includes("wrong_lang");
        const isAcceptableNonLatinFallback = (txt, langObj) => {
          if (!hasAnyTargetNonLatinScript(txt, langObj)) return false;
          const cleaned = stripNoiseForLang(txt);
          const low = cleaned.toLowerCase().replace(/\u0307/g, "");
          const enFuncCount = countMatches(EN_FUNC_STOP, low);
          if (enFuncCount >= 2) return false;
          const latinW = countMatches(/\b[a-z]{3,}\b/g, low);
          const targetRe =
            langObj.code === "ja"
              ? KANA_RE
              : langObj.code === "ko"
                ? /[\uac00-\ud7af\u1100-\u11ff\u3130-\u318f]/g
                : langObj.code === "zh-CN" || langObj.code === "zh-TW"
                  ? /[\u4e00-\u9fff\u3400-\u4dbf]/g
                  : langObj.code === "ru" || langObj.code === "uk"
                    ? /[\u0400-\u04ff]/g
                    : langObj.code === "ar"
                      ? /[\u0600-\u06ff\u0750-\u077f]/g
                      : langObj.code === "th"
                        ? /[\u0e00-\u0e7f]/g
                        : /[\u0900-\u097f]/g;
          const targetChars = countMatches(targetRe, String(txt || "").replace(KAOMOJI_RE, ""));
          if (enFuncCount >= 1 && (targetChars < 3 || targetChars < countMatches(/[a-z]/g, low))) {
            return false;
          }
          return targetChars >= (latinW > 0 ? Math.max(2, latinW) : 1);
        };
        const langFixed =
          issues.includes("wrong_lang") &&
          (!rewriteIssues.includes("wrong_lang") ||
            (!rewriteIssues.includes("ai_slop") &&
              !hasAnyTargetNonLatinScript(firstCandidate, lang) &&
              isAcceptableNonLatinFallback(rewrittenText, lang)));
        const qualityImproved =
          !rewriteIssues.includes("wrong_lang") && rewriteIssues.length < issues.length;

        if (recoveredEmpty || langFixed || qualityImproved) {
          await recordRecentReply(rewrittenText);
          return {
            ...patchCompletionReply(rewriteRes, rewrittenText),
            detectedLang: lang.code,
            detectedLangLabel: lang.label,
            rewrittenLang: issues.includes("wrong_lang"),
            qualityFixed: issues,
          };
        }
      }
    }

    if (firstCandidate) {
      await recordRecentReply(firstCandidate);
    }

    return {
      ...cleanFirstRes,
      detectedLang: lang.code,
      detectedLangLabel: lang.label,
      reasoningTruncated: Boolean(!firstCandidate && (firstInfo.reasoningTruncated || rewriteReasoningTruncated)),
    };
  })()
    .then(sendResponse)
    .catch((err) =>
      sendResponse({ ok: false, code: "internal", error: err?.message || String(err) })
    );

  return true;
});
