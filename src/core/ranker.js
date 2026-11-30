/**
 * Tier 1: Fast Multilingual Bookmark Folder Ranker, Safe Local Title Cleaner,
 * Offline New-Folder Suggester, and Title-Only Topical Cluster Detector.
 *
 * Key properties:
 * - Full-folder recall (indexes ALL bookmarks in every folder without dropping older topics),
 *   using a fast-path ASCII tokenizer + content-hashed incremental folder-profile cache.
 * - Full Unicode script support including CJK bigrams, Devanagari/Bengali combining marks (\p{M}),
 *   Arabic tashkeel normalization, accented Latin, camelCase, and emoji labels.
 * - Strict contiguous phrase exact-label matching (never false substring matches like "ai" in "train"
 *   or scattered bag-of-words matches like "Dog stays hot" against "Hot dog").
 * - Full-recall title-only loose-bookmark clustering (zero arbitrary truncation caps; never groups
 *   unrelated documents by URL routing paths).
 */

import { parseUrlMeta } from './bookmark-tree.js';

const STOP_WORDS = new Set([
  'a', 'about', 'all', 'also', 'an', 'and', 'any', 'are', 'as', 'at', 'be', 'been',
  'by', 'can', 'com', 'do', 'for', 'from', 'get', 'has', 'have', 'he', 'her', 'here',
  'him', 'his', 'home', 'how', 'http', 'https', 'in', 'index', 'info', 'into', 'is',
  'it', 'its', 'just', 'like', 'make', 'more', 'most', 'my', 'net', 'new', 'no', 'not',
  'now', 'of', 'on', 'one', 'only', 'or', 'org', 'other', 'our', 'out', 'over', 'page',
  'php', 'html', 'htm', 'she', 'site', 'so', 'some', 'such', 'than', 'that', 'the',
  'their', 'them', 'then', 'there', 'these', 'they', 'this', 'to', 'up', 'us', 'use',
  'using', 'via', 'was', 'we', 'web', 'website', 'were', 'what', 'when', 'where',
  'which', 'who', 'why', 'will', 'with', 'www', 'you', 'your', 'bookmarks', 'bar',
  'folder', 'misc', 'stuff', 'links', 'saved', 'untitled', 'bookmark'
]);

// Generic app/document nouns excluded from loose-bookmark cluster topic overlap
const CLUSTER_BOILERPLATE = new Set([
  'document', 'documents', 'doc', 'docs', 'edit', 'view', 'file', 'files',
  'sheet', 'sheets', 'spreadsheet', 'spreadsheets', 'slide', 'slides', 'form', 'forms',
  'draft', 'copy', 'shared', 'share', 'open', 'preview', 'download', 'portal', 'app',
  'dashboard', 'account', 'login', 'signin', 'settings', 'profile', 'google', 'drive', 'notion'
]);

const CONCEPT_DEFINITIONS = [
  { label: 'Rust', terms: ['rust', 'cargo', 'crate', 'crates', 'tokio', 'axum', 'serde', 'rustc', 'rustup', 'clippy'] },
  { label: 'JavaScript', terms: ['javascript', 'typescript', 'js', 'ts', 'node', 'nodejs', 'npm', 'react', 'vue', 'svelte', 'nextjs', 'vite', 'deno', 'bun'] },
  { label: 'Python', terms: ['python', 'pypi', 'pip', 'django', 'flask', 'fastapi', 'pandas', 'numpy', 'pytest', 'conda'] },
  { label: 'Development', terms: ['dev', 'code', 'coding', 'programming', 'software', 'engineering', 'developer', 'github', 'gitlab', 'repo', 'api', 'sdk', 'docs', 'documentation', 'cli', 'terminal', 'docker', 'kubernetes', 'k8s', 'linux', 'devops', 'cloud', 'aws', 'gcp'] },
  { label: 'AI & ML', terms: ['ai', 'llm', 'ml', 'machine', 'learning', 'neural', 'transformer', 'ollama', 'openai', 'gemini', 'claude', 'anthropic', 'huggingface', 'embedding', 'prompt', 'agent', 'rag', 'whisper', 'gguf'] },
  { label: 'Design', terms: ['design', 'ui', 'ux', 'css', 'figma', 'typography', 'font', 'fonts', 'color', 'palette', 'icon', 'icons', 'svg', 'animation', 'accessibility', 'a11y', 'layout', 'tailwind'] },
  { label: 'Recipes', terms: ['recipe', 'recipes', 'cook', 'cooking', 'bake', 'baking', 'food', 'kitchen', 'ingredient', 'ingredients', 'dinner', 'breakfast', 'lunch', 'dessert', 'sourdough', 'pasta', 'curry', 'coffee', 'espresso'] },
  { label: 'Travel', terms: ['travel', 'trip', 'flight', 'flights', 'hotel', 'hotels', 'itinerary', 'vacation', 'airbnb', 'train', 'rail', 'passport', 'visa', 'map', 'japan', 'kyoto', 'tokyo', 'europe'] },
  { label: 'Finance', terms: ['finance', 'money', 'tax', 'taxes', 'invest', 'investing', 'stock', 'stocks', 'etf', 'bank', 'banking', 'budget', 'mortgage', 'retirement', '401k', 'ira', 'crypto', 'billing', 'invoice'] },
  { label: 'Health & Fitness', terms: ['health', 'fitness', 'workout', 'exercise', 'gym', 'run', 'running', 'marathon', 'nutrition', 'sleep', 'medical', 'doctor', 'yoga', 'mobility'] },
  { label: 'Reading', terms: ['read', 'reading', 'article', 'articles', 'essay', 'essays', 'blog', 'newsletter', 'substack', 'book', 'books', 'paper', 'papers', 'arxiv', 'research', 'wiki', 'wikipedia'] },
  { label: 'Shopping', terms: ['shop', 'shopping', 'buy', 'store', 'gear', 'review', 'reviews', 'deal', 'deals', 'amazon', 'wishlist', 'cart', 'price', 'product'] },
  { label: 'Media', terms: ['video', 'videos', 'youtube', 'watch', 'movie', 'movies', 'film', 'series', 'podcast', 'podcasts', 'stream', 'music', 'spotify', 'playlist', 'album'] },
  { label: 'Work', terms: ['work', 'career', 'job', 'jobs', 'resume', 'interview', 'salary', 'hiring', 'linkedin', 'meeting', 'roadmap', 'jira', 'linear', 'notion', 'slack'] }
];

const TOKEN_TO_CONCEPTS = new Map();
const CONCEPT_TAG_TO_LABEL = new Map();
CONCEPT_DEFINITIONS.forEach((def, idx) => {
  const tag = `__concept_${idx}`;
  CONCEPT_TAG_TO_LABEL.set(tag, def.label);
  for (const term of def.terms) {
    const existing = TOKEN_TO_CONCEPTS.get(term) || [];
    existing.push(tag);
    TOKEN_TO_CONCEPTS.set(term, existing);
  }
});

const NON_ASCII_RE = /[^\x00-\x7F]/;
const ASCII_CAMEL_RE = /([a-z])([A-Z])/g;
const ASCII_WORD_SCAN_RE = /[a-z0-9]+(?:[+#]{1,2})?/g;
const ASCII_ALPHA_RE = /^[a-z]+$/;
const DIGITS_ONLY_RE = /^\d+$/;

// Unicode helpers (used only when string contains non-ASCII characters)
const CJK_OR_NON_SPACED_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u;
const ARABIC_DIACRITICS_RE = /[\u064B-\u065F\u0670\u06D6-\u06ED]/g;
const EMOJI_RE = /\p{Extended_Pictographic}/gu;
// Include \p{M} combining marks so Devanagari/Bengali/Tamil/Arabic matras stay attached to their words
const UNICODE_WORD_RE = /[\p{L}\p{M}\p{N}]+(?:[+#]{1,2})?/gu;
const HAS_LETTER_OR_DIGIT_RE = /[\p{L}\p{N}]/u;
const UNICODE_WORD_CHAR_RE = /^[\p{L}\p{M}\p{N}]$/u;

const MAX_ANCESTOR_SEGMENTS = 4;

function normalizePhraseText(text) {
  return String(text || '')
    .normalize('NFKC')
    .replace(ARABIC_DIACRITICS_RE, '')
    .trim()
    .replace(/[\s\-]+/g, ' ')
    .toLowerCase();
}

function isWordCharAt(str, idx) {
  if (idx < 0 || idx >= str.length) return false;
  const code = str.charCodeAt(idx);
  if (code < 128) {
    return (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
  }
  let cpIdx = idx;
  if (code >= 0xdc00 && code <= 0xdfff && idx > 0) {
    const prevCode = str.charCodeAt(idx - 1);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
      cpIdx = idx - 1;
    }
  }
  const cp = str.codePointAt(cpIdx);
  return UNICODE_WORD_CHAR_RE.test(String.fromCodePoint(cp));
}

function buildExactPhraseMatcher(leafLower) {
  if (!leafLower) return null;
  const hasWord = HAS_LETTER_OR_DIGIT_RE.test(leafLower);
  if (leafLower.length < 2 && hasWord) return null;
  if (!hasWord || CJK_OR_NON_SPACED_RE.test(leafLower)) {
    return { needle: leafLower, checkBounds: false, startsWord: false, endsWord: false };
  }
  return {
    needle: leafLower,
    checkBounds: true,
    startsWord: isWordCharAt(leafLower, 0),
    endsWord: isWordCharAt(leafLower, leafLower.length - 1)
  };
}

function matchesExactPhrase(haystack, matcher) {
  if (!haystack || !matcher) return false;
  const { needle, checkBounds, startsWord, endsWord } = matcher;
  if (haystack === needle) return true;
  if (!checkBounds) return haystack.includes(needle);

  let pos = haystack.indexOf(needle);
  while (pos !== -1) {
    const startOk = !startsWord || pos === 0 || !isWordCharAt(haystack, pos - 1);
    const endPos = pos + needle.length;
    const endOk = !endsWord || endPos === haystack.length || !isWordCharAt(haystack, endPos);
    if (startOk && endOk) return true;
    pos = haystack.indexOf(needle, pos + 1);
  }
  return false;
}

export function stemToken(word) {
  if (word.length <= 3 || !ASCII_ALPHA_RE.test(word)) return word;
  if (word.endsWith('ies') && word.length > 4) return `${word.slice(0, -3)}y`;
  if (word.endsWith('ing') && word.length > 5) {
    const base = word.slice(0, -3);
    if (base.length >= 3 && base[base.length - 1] === base[base.length - 2]) {
      return base.slice(0, -1);
    }
    return base;
  }
  if (word.endsWith('ed') && word.length > 4) return word.slice(0, -2);
  if (word.endsWith('es') && word.length > 4 && /(s|x|z|ch|sh)es$/.test(word)) {
    return word.slice(0, -2);
  }
  if (word.endsWith('s') && !word.endsWith('ss') && !word.endsWith('us') && word.length > 3) {
    return word.slice(0, -1);
  }
  return word;
}

/**
 * Fast ASCII + full Unicode tokenizer.
 * - Splits camelCase BEFORE lowercasing.
 * - Preserves Devanagari/Bengali combining marks (\p{M}), strips optional Arabic diacritics,
 *   keeps accented Latin intact, emits CJK character bigrams, and preserves emoji labels.
 */
export function tokenize(text) {
  if (!text) return [];
  const str = String(text);

  // Fast path for pure ASCII text (avoid NFKC + Unicode regex overhead on 10k-bookmark libraries)
  if (!NON_ASCII_RE.test(str)) {
    const split = str.replace(ASCII_CAMEL_RE, '$1 $2').toLowerCase();
    const matches = split.match(ASCII_WORD_SCAN_RE);
    if (!matches) return [];
    const out = [];
    for (let i = 0; i < matches.length; i++) {
      const part = matches[i];
      if (part.length < 2) continue;
      if (DIGITS_ONLY_RE.test(part) && part.length !== 4) continue;
      if (STOP_WORDS.has(part)) continue;
      out.push(part);
    }
    return out;
  }

  // Full Unicode path for multilingual & emoji text
  const normalized = str
    .normalize('NFKC')
    .replace(ARABIC_DIACRITICS_RE, '')
    .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2');

  const out = [];

  const emojis = normalized.match(EMOJI_RE);
  if (emojis) {
    for (const em of emojis) {
      out.push(`__emoji_${em}`);
    }
  }

  const lower = normalized.toLowerCase();
  const words = lower.match(UNICODE_WORD_RE);
  if (!words) return out;

  for (const part of words) {
    if (CJK_OR_NON_SPACED_RE.test(part)) {
      const chars = [...part];
      if (chars.length >= 1) out.push(part);
      if (chars.length >= 2) {
        const maxBigrams = Math.min(chars.length - 1, 24);
        for (let i = 0; i < maxBigrams; i++) {
          out.push(chars[i] + chars[i + 1]);
        }
      }
      continue;
    }

    if ([...part].length < 2) continue;
    if (DIGITS_ONLY_RE.test(part) && part.length !== 4) continue;
    if (STOP_WORDS.has(part)) continue;
    out.push(part);
  }

  return out;
}

// Whole words as the user wrote them (no camelCase split, no stemming), for display only.
const RAW_WORD_RE = /[\p{L}\p{M}\p{N}]+(?:[+#]{1,2})?/gu;
const MAX_SURFACE_WORD_CHARS = 40;

/**
 * Indexes which original words produced each analysis term, so user-facing labels can say
 * "Hiking" / "WebAuthn" / "Series" instead of the internal terms "hik" / "authn" / "sery".
 * @param {Array<string>} texts
 * @returns {Map<string, Map<string, number>>} term -> (original word -> occurrences)
 */
function buildSurfaceFormIndex(texts) {
  const index = new Map();
  for (const text of texts) {
    if (!text) continue;
    const words = String(text).normalize('NFKC').match(RAW_WORD_RE);
    if (!words) continue;
    for (const word of words) {
      if ([...word].length > MAX_SURFACE_WORD_CHARS) continue;
      const terms = new Set(tokenize(word).map(stemToken));
      for (const term of terms) {
        let bucket = index.get(term);
        if (!bucket) {
          bucket = new Map();
          index.set(term, bucket);
        }
        bucket.set(word, (bucket.get(word) || 0) + 1);
      }
    }
  }
  return index;
}

/**
 * Returns the most frequent original word for an analysis term (ties prefer a capitalized
 * spelling, then the shorter word). CJK bigrams and unknown terms are returned unchanged.
 */
function pickSurfaceForm(index, term) {
  if (!term) return '';
  if (CJK_OR_NON_SPACED_RE.test(term)) return term;
  const bucket = index?.get(term);
  if (!bucket || bucket.size === 0) return term;

  const byLower = new Map();
  for (const [word, count] of bucket) {
    const lower = word.toLowerCase();
    const entry = byLower.get(lower) || { total: 0, best: word, bestCount: 0 };
    entry.total += count;
    const prefersCapitalized = count === entry.bestCount && /\p{Lu}/u.test(word) && !/\p{Lu}/u.test(entry.best);
    if (count > entry.bestCount || prefersCapitalized) {
      entry.best = word;
      entry.bestCount = count;
    }
    byLower.set(lower, entry);
  }

  let chosen = null;
  for (const entry of byLower.values()) {
    if (
      !chosen ||
      entry.total > chosen.total ||
      (entry.total === chosen.total && entry.best.length < chosen.best.length)
    ) {
      chosen = entry;
    }
  }
  return chosen ? chosen.best : term;
}

function formatLabelWord(word) {
  return /^[a-z][\x00-\x7F]*$/.test(word) ? word.charAt(0).toUpperCase() + word.slice(1) : word;
}

function addWeightedText(vec, text, weight, opts = {}) {
  if (!text || weight <= 0) return;
  const { skipTerms = null, addConcepts = true } = opts;
  const tokens = tokenize(text);
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const stem = stemToken(tok);
    if (skipTerms && (skipTerms.has(tok) || skipTerms.has(stem))) continue;
    vec.set(stem, (vec.get(stem) || 0) + weight);

    if (addConcepts) {
      const concepts = TOKEN_TO_CONCEPTS.get(tok) || TOKEN_TO_CONCEPTS.get(stem);
      if (concepts) {
        for (let c = 0; c < concepts.length; c++) {
          const cTag = concepts[c];
          vec.set(cTag, (vec.get(cTag) || 0) + weight * 0.42);
        }
      }
    }
  }
}

export function buildPageVector(page, opts = {}) {
  const safePage = page && typeof page === 'object' ? page : {};
  const { includeHostTokens = true, includePathTokens = true, skipTerms = null } = opts;
  const vec = new Map();
  const urlMeta = parseUrlMeta(safePage.url || '');

  addWeightedText(vec, safePage.title || '', 3.2, { skipTerms });
  addWeightedText(vec, (Array.isArray(safePage.headings) ? safePage.headings : []).join(' '), 2.4, { skipTerms });
  addWeightedText(vec, safePage.description || '', 2.1, { skipTerms });
  addWeightedText(vec, safePage.keywords || '', 1.8, { skipTerms });
  addWeightedText(vec, safePage.siteName || '', 1.5, { skipTerms });
  if (includeHostTokens) {
    addWeightedText(vec, urlMeta.hostname.replace(/\./g, ' '), 1.3, { skipTerms });
  }
  if (includePathTokens) {
    addWeightedText(vec, urlMeta.pathSegments.join(' '), 1.5, { skipTerms });
  }
  addWeightedText(vec, String(safePage.snippet || '').slice(0, 900), 0.75, { skipTerms });

  return { vec, urlMeta };
}

/**
 * Builds a folder's ranking profile. There is deliberately no cache: every popup open starts a new
 * JavaScript realm, so a cache was never warm in production and its content hashing was pure overhead.
 */
function buildFolderProfile(folder) {
  const nameVec = new Map();
  const contentVec = new Map();
  const domainCounts = new Map();
  const hostCounts = new Map();

  const leafTitle = folder.rawTitle !== undefined ? folder.rawTitle : folder.title || '';
  const leafLower = normalizePhraseText(leafTitle);
  const exactPhraseMatcher = buildExactPhraseMatcher(leafLower);
  addWeightedText(nameVec, leafTitle, 3.8);

  const pathSegs = Array.isArray(folder.pathSegments) ? folder.pathSegments : [];
  if (pathSegs.length > 1) {
    const startIdx = Math.max(0, pathSegs.length - 1 - MAX_ANCESTOR_SEGMENTS);
    for (let i = startIdx; i < pathSegs.length - 1; i++) {
      const seg = pathSegs[i];
      if (seg && !STOP_WORDS.has(seg.toLowerCase())) {
        addWeightedText(nameVec, seg, 1.5);
      }
    }
  }

  // Index ALL bookmarks in the folder so older topics are never silently dropped
  const bms = Array.isArray(folder.bookmarks) ? folder.bookmarks : [];
  for (let i = 0; i < bms.length; i++) {
    const bm = bms[i];
    if (!bm) continue;
    if (bm.title) {
      addWeightedText(contentVec, bm.title, 1.5);
    }
    const bmPathSegs = Array.isArray(bm.pathSegments) ? bm.pathSegments : [];
    if (bmPathSegs.length > 0) {
      const pathCap = Math.min(bmPathSegs.length, 4);
      for (let p = 0; p < pathCap; p++) {
        addWeightedText(contentVec, bmPathSegs[p], 0.8);
      }
    }
    if (bm.hostname) {
      hostCounts.set(bm.hostname, (hostCounts.get(bm.hostname) || 0) + 1);
    }
    if (bm.registeredDomain) {
      domainCounts.set(
        bm.registeredDomain,
        (domainCounts.get(bm.registeredDomain) || 0) + 1
      );
    }
  }

  // Precompute strictly-positive sublinear log-TF L2 norms (`Math.log1p(tf)` stays > 0 for fractional tf)
  let nameNormSq = 0;
  for (const tf of nameVec.values()) {
    const w = Math.log1p(tf);
    nameNormSq += w * w;
  }
  let contentNormSq = 0;
  for (const tf of contentVec.values()) {
    const w = Math.log1p(tf);
    contentNormSq += w * w;
  }

  return {
    leafLower,
    exactPhraseMatcher,
    nameVec,
    contentVec,
    nameNorm: Math.sqrt(nameNormSq),
    contentNorm: Math.sqrt(contentNormSq),
    domainCounts,
    hostCounts,
    bookmarkCount: bms.length
  };
}

/**
 * Computes fast query-IDF cosine similarity between `pageEntries` (pre-weighted) and a folder vector.
 * Only iterates over `pageEntries` (typically 15-40 items), avoiding O(vocab) inner loops.
 */
function fastQueryCosine(pageEntries, pageNorm, docVec, docBaseNorm, idfMap) {
  if (pageEntries.length === 0 || docVec.size === 0 || pageNorm === 0 || docBaseNorm === 0) {
    return { score: 0, matchedTerms: [] };
  }

  let dot = 0;
  const matched = [];

  for (let i = 0; i < pageEntries.length; i++) {
    const { term, weightedTf } = pageEntries[i];
    const tfDoc = docVec.get(term);
    if (tfDoc) {
      const idf = idfMap.get(term) || 1.0;
      const wDoc = Math.log1p(tfDoc) * idf;
      const contrib = weightedTf * wDoc;
      dot += contrib;
      if (!term.startsWith('__concept_')) {
        const display = term.startsWith('__emoji_') ? term.slice(8) : term;
        matched.push({ term: display, contrib });
      }
    }
  }

  if (dot <= 0) return { score: 0, matchedTerms: [] };

  // Average IDF scale factor keeps cosine bounded smoothly in [0, 1] without O(V) norm recomputation
  const score = Math.max(0, Math.min(1.0, dot / (pageNorm * docBaseNorm * 1.45)));
  matched.sort((x, y) => y.contrib - x.contrib);
  return {
    score,
    matchedTerms: matched.slice(0, 3).map((m) => m.term)
  };
}

/**
 * Ranks writable folders in the user's bookmark tree for the given page.
 */
export function rankFoldersLocally(page, folders, context = {}) {
  const startedAt = performance.now();
  const writableFolders = (folders || []).filter((f) => f.writable !== false);

  if (writableFolders.length === 0) {
    return {
      suggestions: [],
      allScored: [],
      isColdStart: true,
      shouldAutoSelect: false,
      elapsedMs: Math.max(1, Math.round(performance.now() - startedAt))
    };
  }

  const safePage = page && typeof page === 'object' ? page : {};
  const safeContext = context && typeof context === 'object' ? context : {};
  const { vec: pageVec, urlMeta } = buildPageVector(safePage);
  const { lastFolderId = null, feedbackBoosts = {}, autoSelectThreshold = 0.72 } = safeContext;
  const safeThreshold =
    typeof autoSelectThreshold === 'number' && Number.isFinite(autoSelectThreshold)
      ? Math.max(0.5, Math.min(0.95, autoSelectThreshold))
      : 0.72;

  const normalizedPageTitle = normalizePhraseText(safePage.title || '');
  // Matched terms always come from the page vector, so the page's own words spell them for display.
  const surfaceIndex = buildSurfaceFormIndex([
    safePage.title,
    ...(Array.isArray(safePage.headings) ? safePage.headings : []),
    safePage.description,
    safePage.keywords,
    safePage.siteName,
    urlMeta.hostname.replace(/\./g, ' '),
    urlMeta.pathSegments.join(' '),
    String(safePage.snippet || '').slice(0, 900)
  ]);

  const folderProfiles = new Array(writableFolders.length);
  for (let i = 0; i < writableFolders.length; i++) {
    folderProfiles[i] = {
      folder: writableFolders[i],
      prof: buildFolderProfile(writableFolders[i])
    };
  }

  // Compute exact IDF ONLY for terms present in pageVec (O(|pageVec| * |folders|) instead of O(all terms))
  const totalDocs = folderProfiles.length + 1;
  const pageIdf = new Map();
  const pageEntries = [];
  let pageNormSq = 0;

  for (const [term, tfPage] of pageVec.entries()) {
    let df = 0;
    for (let i = 0; i < folderProfiles.length; i++) {
      const { prof } = folderProfiles[i];
      if (prof.nameVec.has(term) || prof.contentVec.has(term)) {
        df++;
      }
    }
    const idf = Math.log((totalDocs + 1) / (df + 1)) + 1.0;
    pageIdf.set(term, idf);
    const weightedTf = Math.log1p(tfPage) * idf;
    pageNormSq += weightedTf * weightedTf;
    pageEntries.push({ term, weightedTf });
  }
  const pageNorm = Math.sqrt(pageNormSq);

  const safeBoosts = feedbackBoosts && typeof feedbackBoosts === 'object' ? feedbackBoosts : {};
  const hostBoostMap =
    urlMeta.hostname && Object.hasOwn(safeBoosts, urlMeta.hostname) && safeBoosts[urlMeta.hostname] && typeof safeBoosts[urlMeta.hostname] === 'object'
      ? safeBoosts[urlMeta.hostname]
      : {};
  const scored = new Array(folderProfiles.length);

  for (let i = 0; i < folderProfiles.length; i++) {
    const { folder, prof } = folderProfiles[i];

    const nameSim = fastQueryCosine(pageEntries, pageNorm, prof.nameVec, prof.nameNorm, pageIdf);
    const contentSim = fastQueryCosine(
      pageEntries,
      pageNorm,
      prof.contentVec,
      prof.contentNorm,
      pageIdf
    );

    // Strict contiguous phrase exact-label match — never substring ("ai" in "train")
    // or non-contiguous bag-of-words ("Dog stays hot in summer" vs "Hot dog")
    const exactLabelMatch =
      !folder.isRootContainer &&
      Boolean(prof.exactPhraseMatcher) &&
      matchesExactPhrase(normalizedPageTitle, prof.exactPhraseMatcher);
    const exactLabelBonus = exactLabelMatch ? 0.34 : 0;

    // Exact hostname & registered-domain affinity
    const exactHostCount = urlMeta.hostname ? prof.hostCounts.get(urlMeta.hostname) || 0 : 0;
    const regDomainCount = urlMeta.registeredDomain
      ? prof.domainCounts.get(urlMeta.registeredDomain) || 0
      : 0;
    const denomSize = Math.max(prof.bookmarkCount, 1);

    let domainScore = 0;
    if (exactHostCount > 0) {
      const concentration = exactHostCount / (denomSize + 2);
      const countStrength = Math.min(1, Math.log2(exactHostCount + 1) / 2.6);
      domainScore = 0.52 * countStrength + 0.42 * concentration;
    } else if (regDomainCount > 0) {
      const concentration = regDomainCount / (denomSize + 3);
      const countStrength = Math.min(1, Math.log2(regDomainCount + 1) / 3.0);
      domainScore = 0.3 * countStrength + 0.25 * concentration;
    }

    const feedbackCount = Object.hasOwn(hostBoostMap, folder.id)
      ? Math.max(0, Number(hostBoostMap[folder.id]) || 0)
      : 0;
    const feedbackScore =
      feedbackCount > 0 ? Math.min(0.28, 0.12 * Math.log2(feedbackCount + 1)) : 0;

    const rawContentSignal =
      nameSim.score * 0.56 +
      contentSim.score * 0.48 +
      domainScore * 0.44 +
      feedbackScore +
      exactLabelBonus;

    let specificityMultiplier = 1.0;
    if (folder.isRootContainer && rawContentSignal > 0.05) {
      specificityMultiplier = 0.78;
    } else if (!folder.isRootContainer && rawContentSignal > 0.1) {
      specificityMultiplier = 1.06;
    }

    const recencyTiebreaker = folder.id === lastFolderId && rawContentSignal > 0.045 ? 0.008 : 0;
    const rawScore = rawContentSignal * specificityMultiplier + recencyTiebreaker;

    const confidence =
      rawScore <= 0.05
        ? 0
        : Math.min(0.98, Math.round((1 - Math.exp(-2.3 * rawScore)) * 100) / 100);

    const hasTopicalOrStrongHostSupport =
      exactLabelMatch ||
      nameSim.score >= 0.12 ||
      contentSim.score >= 0.12 ||
      exactHostCount >= 2 ||
      feedbackCount >= 1;

    scored[i] = {
      id: folder.id,
      title: folder.title,
      path: folder.path,
      isRootContainer: folder.isRootContainer,
      directBookmarkCount: folder.directBookmarkCount,
      rawScore,
      confidence,
      hasTopicalOrStrongHostSupport,
      reason: buildReason({
        nameSim,
        contentSim,
        exactLabelMatch,
        exactHostCount,
        regDomainCount,
        feedbackCount,
        hostname: urlMeta.hostname,
        rawScore,
        surfaceIndex
      }),
      source: 'local',
      signals: {
        nameScore: Number(nameSim.score.toFixed(3)),
        contentScore: Number(contentSim.score.toFixed(3)),
        domainScore: Number(domainScore.toFixed(3)),
        exactHostCount,
        exactLabelMatch
      }
    };
  }

  scored.sort((a, b) => {
    if (Math.abs(b.rawScore - a.rawScore) > 0.0005) return b.rawScore - a.rawScore;
    return b.directBookmarkCount - a.directBookmarkCount;
  });

  const meaningful = scored.filter((item) => item.rawScore > 0.065);
  const suggestions = meaningful.slice(0, 3);
  const isColdStart = suggestions.length === 0;

  let shouldAutoSelect = false;
  if (
    suggestions.length > 0 &&
    suggestions[0].confidence >= safeThreshold &&
    suggestions[0].hasTopicalOrStrongHostSupport
  ) {
    if (suggestions.length === 1) {
      shouldAutoSelect = true;
    } else {
      const scoreMargin = suggestions[0].rawScore - suggestions[1].rawScore;
      const confMargin = suggestions[0].confidence - suggestions[1].confidence;
      shouldAutoSelect = scoreMargin >= 0.14 || confMargin >= 0.12;
    }
  }

  return {
    suggestions,
    allScored: scored,
    isColdStart,
    shouldAutoSelect,
    elapsedMs: Math.max(1, Math.round(performance.now() - startedAt))
  };
}

function buildReason({
  nameSim,
  contentSim,
  exactLabelMatch,
  exactHostCount,
  regDomainCount,
  feedbackCount,
  hostname,
  rawScore,
  surfaceIndex = null
}) {
  if (rawScore <= 0.065) return '';

  const display = (term) => pickSurfaceForm(surfaceIndex, term);
  const parts = [];
  if (exactLabelMatch) {
    parts.push('Exact folder name match');
  }
  if (feedbackCount > 0 && hostname) {
    parts.push(`Saved ${hostname} here before`);
  } else if (exactHostCount >= 2 && hostname) {
    parts.push(`${exactHostCount} links from ${hostname}`);
  } else if (exactHostCount === 1 && hostname) {
    parts.push(`Matches ${hostname}`);
  } else if (regDomainCount >= 2 && hostname) {
    parts.push(`${regDomainCount} similar site links`);
  }

  if (nameSim.score >= 0.2 && nameSim.matchedTerms.length > 0) {
    parts.push(`folder topic “${display(nameSim.matchedTerms[0])}”`);
  } else if (contentSim.score >= 0.15 && contentSim.matchedTerms.length > 0) {
    const shown = [...new Set(contentSim.matchedTerms.slice(0, 2).map(display))];
    parts.push(`similar bookmarks (${shown.join(', ')})`);
  } else if (nameSim.score >= 0.12) {
    parts.push('matches folder theme');
  } else if (contentSim.score >= 0.1) {
    parts.push('matches saved items');
  }

  if (parts.length === 0) return 'Related bookmark topic';
  const text = parts.slice(0, 2).join(' · ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * Safe local rule-based title cleaner.
 * Trims verified exact site-name suffixes ONLY (never substring matches like "Amazon" inside "Amazon Logistics").
 */
export function suggestLocalCleanTitle(rawTitle, url, siteName = '') {
  if (!rawTitle) return null;
  let cleaned = String(rawTitle).trim().replace(/\s+/g, ' ');
  const original = cleaned;
  const { hostname } = parseUrlMeta(url || '');
  const domainRoot = hostname.split('.')[0] || '';
  const normalizedSite = String(siteName || '').trim().toLowerCase();

  cleaned = cleaned.replace(/^\(\d+\+?\)\s+/, '');

  const ghMatch =
    hostname === 'github.com'
      ? cleaned.match(/^GitHub\s*[-–—]\s*([^:]+):\s*(.+)$/i)
      : null;

  if (ghMatch) {
    cleaned = `${ghMatch[1].trim()} — ${ghMatch[2].trim()}`;
  } else {
    const sepMatch = cleaned.match(/^(.{12,}?)\s+(?:\||·|—|–|-)\s+([^|—–-]{2,36})$/);
    if (sepMatch) {
      const [, head, tail] = sepMatch;
      const tailLower = tail.trim().toLowerCase();
      const tailCompact = tailLower.replace(/[^a-z0-9]/g, '');

      // Exact site-name or exact short docs/blog boilerplate only (never strip meaningful qualifiers like "Amazon customer support")
      const matchesVerifiedSiteName =
        normalizedSite.length >= 2 && tailLower === normalizedSite;

      const matchesVerifiedHost =
        domainRoot.length >= 3 &&
        (tailCompact === domainRoot ||
          tailLower === `${domainRoot} docs` ||
          tailLower === `${domainRoot} documentation` ||
          tailLower === `${domainRoot} blog` ||
          tailLower === `${domainRoot} web docs` ||
          tailCompact === `${domainRoot}docs` ||
          tailCompact === `${domainRoot}documentation` ||
          tailCompact === `${domainRoot}blog`);

      const matchesGenericDocsSuffix =
        tailLower === 'documentation' || tailLower === 'docs';

      if (
        (matchesVerifiedSiteName || matchesVerifiedHost || matchesGenericDocsSuffix) &&
        head.trim().length >= 10
      ) {
        cleaned = head.trim();
      }
    }
  }

  if (cleaned.length > 76) {
    const truncated = cleaned.slice(0, 75).replace(/\s+\S*$/, '').trim();
    if (truncated.length >= 24) {
      cleaned = `${truncated}…`;
    }
  }

  if (cleaned === original || cleaned.length < 4) {
    return null;
  }
  return cleaned;
}

/**
 * Full-recall title-only topical loose-bookmark cluster detector.
 * Scans ALL writable loose bookmarks (no arbitrary 400-item drop) using a lossless lowercase
 * pre-filter so older clusters always retain 100% recall while keeping runtime fast.
 * Excludes hostname tokens, URL path segments (like `/document/d/.../edit`), and generic app nouns
 * so unrelated documents on shared hosts NEVER trigger false clusters.
 */
export function detectLooseCluster(page, looseBookmarks, defaultRootId) {
  const writableLoose = (looseBookmarks || []).filter(
    (bm) => bm.writable !== false && bm.url !== page.url && bm.title
  );
  if (writableLoose.length < 2) return null;

  const { vec: pageVec } = buildPageVector(page, {
    includeHostTokens: false,
    includePathTokens: false,
    skipTerms: CLUSTER_BOILERPLATE
  });

  const pageTermSet = new Set();
  const asciiNeedles = [];
  let hasNonAsciiPageTerms = false;

  for (const term of pageVec.keys()) {
    if (term.startsWith('__concept_')) continue;
    pageTermSet.add(term);
    if (term.startsWith('__emoji_') || NON_ASCII_RE.test(term)) {
      hasNonAsciiPageTerms = true;
    } else {
      // Lossless stem prefix: `ies -> y` stems match raw `...i...` via term.slice(0, -1)
      asciiNeedles.push(term.endsWith('y') && term.length > 3 ? term.slice(0, -1) : term);
    }
  }
  if (pageTermSet.size === 0) return null;

  const bmProfiles = [];
  for (let i = 0; i < writableLoose.length; i++) {
    const bm = writableLoose[i];
    const rawTitle = String(bm.title);

    // Fast lossless pre-filter for pure ASCII titles: skip bookmarks that cannot possibly share a token
    if (!NON_ASCII_RE.test(rawTitle)) {
      if (asciiNeedles.length === 0) continue;
      const lower = rawTitle.toLowerCase();
      let mayMatch = false;
      for (let n = 0; n < asciiNeedles.length; n++) {
        if (lower.includes(asciiNeedles[n])) {
          mayMatch = true;
          break;
        }
      }
      if (!mayMatch) continue;
    } else if (!hasNonAsciiPageTerms && asciiNeedles.length === 0) {
      continue;
    }

    const vec = new Map();
    addWeightedText(vec, rawTitle, 2.6, { skipTerms: CLUSTER_BOILERPLATE, addConcepts: false });
    if (vec.size === 0) continue;

    let sharesPageTerm = false;
    for (const term of vec.keys()) {
      if (pageTermSet.has(term)) {
        sharesPageTerm = true;
        break;
      }
    }
    if (!sharesPageTerm) continue;

    let normSq = 0;
    for (const tf of vec.values()) {
      const w = Math.log1p(tf);
      normSq += w * w;
    }
    bmProfiles.push({ bm, vec, baseNorm: Math.sqrt(normSq) });
  }

  if (bmProfiles.length < 2) return null;

  // Use full writableLoose.length for exact corpus IDF (dropped items have df = 0 for all page terms)
  const totalLooseDocs = writableLoose.length;
  const pageIdf = new Map();
  const pageEntries = [];
  let pageNormSq = 0;
  for (const [term, tfPage] of pageVec.entries()) {
    if (term.startsWith('__concept_')) continue;
    let df = 0;
    for (let i = 0; i < bmProfiles.length; i++) {
      if (bmProfiles[i].vec.has(term)) df++;
    }
    const idf = Math.log((totalLooseDocs + 2) / (df + 1)) + 1.0;
    pageIdf.set(term, idf);
    const weightedTf = Math.log1p(tfPage) * idf;
    pageNormSq += weightedTf * weightedTf;
    pageEntries.push({ term, weightedTf });
  }
  const pageNorm = Math.sqrt(pageNormSq);
  if (pageNorm === 0) return null;

  const byParent = new Map();
  for (let i = 0; i < bmProfiles.length; i++) {
    const { bm, vec, baseNorm } = bmProfiles[i];
    const { score, matchedTerms } = fastQueryCosine(pageEntries, pageNorm, vec, baseNorm, pageIdf);
    if (score >= 0.34 && matchedTerms.length > 0) {
      const pid = String(bm.parentId || defaultRootId || '1');
      if (!byParent.has(pid)) byParent.set(pid, []);
      byParent.get(pid).push({ bm, score, matchedTerms });
    }
  }

  let bestParentId = null;
  let bestMatches = [];
  for (const [pid, list] of byParent.entries()) {
    if (list.length >= 2 && list.length > bestMatches.length) {
      bestParentId = pid;
      bestMatches = list;
    }
  }

  if (!bestParentId || bestMatches.length < 2) return null;

  bestMatches.sort((a, b) => b.score - a.score);
  const topMatches = bestMatches.slice(0, 8);

  const sharedTermWeights = new Map();
  for (const { score, matchedTerms } of topMatches) {
    for (const term of matchedTerms) {
      sharedTermWeights.set(term, (sharedTermWeights.get(term) || 0) + score);
    }
  }

  // Matched terms are internal stems / camelCase pieces ("hik", "authn"); name the folder with the
  // original words from the page and the matched titles ("Hiking", "WebAuthn") instead.
  const surfaceIndex = buildSurfaceFormIndex([
    page.title,
    ...(Array.isArray(page.headings) ? page.headings : []),
    page.description,
    page.keywords,
    page.siteName,
    String(page.snippet || '').slice(0, 900),
    ...topMatches.map(({ bm }) => bm.title)
  ]);

  const nameWords = [];
  const seenNameWords = new Set();
  const rankedTerms = [...sharedTermWeights.entries()]
    .filter(([t]) => [...t].length >= 2 && !STOP_WORDS.has(t) && !CLUSTER_BOILERPLATE.has(t))
    .sort((a, b) => b[1] - a[1]);
  for (const [term] of rankedTerms) {
    const word = formatLabelWord(pickSurfaceForm(surfaceIndex, term));
    const key = word.toLowerCase();
    if (!word || seenNameWords.has(key)) continue;
    seenNameWords.add(key);
    nameWords.push(word);
    if (nameWords.length >= 2) break;
  }

  if (nameWords.length === 0) return null;

  return {
    suggestedName: nameWords.join(' '),
    parentId: bestParentId,
    parentTitle: topMatches[0].bm.parentTitle || 'Bookmarks',
    matchingBookmarks: topMatches.map(({ bm }) => ({
      id: bm.id,
      parentId: bm.parentId,
      title: bm.displayTitle || bm.title || bm.hostname || 'Untitled bookmark',
      url: bm.url
    }))
  };
}

/**
 * Offline Tier-1 new folder suggestion when no existing writable non-root folder matches well.
 */
export function suggestLocalNewFolder(page, folders, defaultRootId, tier1Result) {
  const nonRootScored = (tier1Result?.allScored || []).filter((s) => !s.isRootContainer);
  const topNonRootConf = nonRootScored[0]?.confidence || 0;
  if (topNonRootConf >= 0.48) return null;

  const { vec } = buildPageVector(page);
  if (vec.size === 0) return null;

  const safeFolders = Array.isArray(folders) ? folders : [];
  const existingNames = new Set(
    safeFolders.map((f) => String(f.rawTitle !== undefined ? f.rawTitle : f.title || '').normalize('NFKC').trim().toLowerCase())
  );
  const parentFolder =
    safeFolders.find((f) => f.id === defaultRootId && f.writable !== false) ||
    safeFolders.find((f) => f.isRootContainer && f.writable !== false) ||
    safeFolders.find((f) => f.writable !== false);
  if (!parentFolder) return null;

  const conceptScores = [];
  for (const [term, weight] of vec.entries()) {
    if (term.startsWith('__concept_')) {
      const label = CONCEPT_TAG_TO_LABEL.get(term);
      if (label && !existingNames.has(label.toLowerCase())) {
        conceptScores.push({ label, weight });
      }
    }
  }
  conceptScores.sort((a, b) => b.weight - a.weight);

  if (conceptScores.length > 0 && conceptScores[0].weight >= 1.5) {
    return {
      name: conceptScores[0].label,
      parentId: parentFolder.id,
      parentPath: parentFolder.path,
      reason: 'New topic with no matching folder yet',
      source: 'local'
    };
  }

  // Pick a whole word as written ("WebAuthn"), never a camelCase fragment of one ("Authn").
  const sourceText = `${page.title || ''} ${(page.headings || []).slice(0, 2).join(' ')}`;
  const rawWords = sourceText.normalize('NFKC').match(RAW_WORD_RE) || [];
  const topKeyword = rawWords.find((word) => {
    const chars = [...word].length;
    if (chars > MAX_SURFACE_WORD_CHARS || DIGITS_ONLY_RE.test(word)) return false;
    if (CJK_OR_NON_SPACED_RE.test(word) ? chars < 2 : chars < 4) return false;
    if (existingNames.has(word.toLowerCase())) return false;
    // Skip stop words and other words the tokenizer would discard entirely.
    return tokenize(word).some((t) => !t.startsWith('__emoji_'));
  });
  if (!topKeyword) return null;

  const formatted = formatLabelWord(topKeyword);

  return {
    name: formatted,
    parentId: parentFolder.id,
    parentPath: parentFolder.path,
    reason: 'Create a dedicated folder for this topic',
    source: 'local'
  };
}
