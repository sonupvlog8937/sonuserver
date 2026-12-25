import { damerauLevenshtein, levenshtein } from "./searchSuggest.js";
import { expandSynonyms, expandSynonymsSync, getSynonymsForTerm } from "./searchSynonyms.js";
import { loadStopWords } from "../services/searchStopWord.service.js";
import { getRankingWeights } from "../services/searchSettings.service.js";

// Static fallback stop words (used if database is empty or unavailable)
const STATIC_STOP_WORDS = new Set([
  "a", "an", "the", "and", "or", "for", "to", "in", "on", "of", "with", "at", "by",
  "is", "it", "ka", "ke", "ki", "se", "me", "mein", "aur", "ya", "kya", "hai", "wala", "wali", "wale",
]);

// Static fallback ranking weights
const STATIC_RANK_WEIGHTS = {
  EXACT: 1000,
  STARTS_WITH: 900,
  PREFIX: 800,
  BRAND: 700,
  CATEGORY: 600,
  PRODUCT: 500,
  SYNONYM: 400,
  RELATED: 300,
  POPULAR: 200,
  TRENDING: 100,
};

export const MATCH_TIER_RANK = {
  exact: 4,
  direct: 3,
  synonym: 2,
  fuzzy: 1,
  none: 0,
};

// Protected words whose trailing 's' should NEVER be stripped
const PROTECTED_STEM_WORDS = new Set([
  "adidas", "levis", "campus", "lotus", "asus", "oneplus", "classic", "plus",
  "glass", "dress", "brass", "grass", "boss", "cross", "gloss", "canvas",
  "thermos", "citrus", "celsius", "series", "species", "chips", "lays", "tws",
  "mens", // handled explicitly below
  "womens",
  "kids",
  "girls",
  "boys",
]);

// Explicit irregular / e-commerce canonical stem mappings
const EXPLICIT_STEMS = new Map([
  ["mens", "men"],
  ["gents", "men"],
  ["male", "men"],
  ["womens", "women"],
  ["ladies", "women"],
  ["female", "women"],
  ["kids", "kid"],
  ["children", "kid"],
  ["boys", "boy"],
  ["girls", "girl"],
  ["tees", "tshirt"],
  ["tee", "tshirt"],
  ["tshirts", "tshirt"],
  ["kurties", "kurti"],
  ["kurtis", "kurti"],
  ["hoodies", "hoodie"],
  ["sarees", "saree"],
  ["beanies", "beanie"],
  ["nighties", "nighty"],
  ["accessories", "accessory"],
  ["batteries", "battery"],
  ["groceries", "grocery"],
  ["berries", "berry"],
  ["dresses", "dress"],
  ["sunglasses", "sunglass"],
  ["eyeglasses", "eyeglass"],
  ["watches", "watch"],
  ["trackpants", "trackpant"],
  ["flipflops", "flipflop"],
  ["smartwatches", "smartwatch"],
  ["powerbanks", "powerbank"],
  ["earbuds", "earbud"],
  ["earphones", "earphone"],
  ["headphones", "headphone"],
  ["handbags", "handbag"],
  ["backpacks", "backpack"],
  ["bedsheets", "bedsheet"],
  ["sandals", "sandal"],
  ["slippers", "slipper"],
  ["sneakers", "sneaker"],
  ["shoes", "shoe"],
  ["joggers", "jogger"],
  ["chinos", "chino"],
  ["cargos", "cargo"],
  ["shorts", "short"],
  ["jeans", "jean"],
  ["pants", "pant"],
  ["trousers", "trouser"],
  ["tops", "top"],
  ["shirts", "shirt"],
  ["bags", "bag"],
]);

// Gender modifier tokens
const MEN_TOKENS = new Set(["men", "gents", "male"]);
const WOMEN_TOKENS = new Set(["women", "ladies", "female"]);
const KIDS_TOKENS = new Set(["kid", "child", "baby", "boy", "girl", "toddler", "infant"]);

// Known modifier stems (colors, genders, fabrics, fits, adjectives)
const MODIFIER_STEMS = new Set([
  // Genders
  "men", "women", "kid", "boy", "girl", "baby", "unisex", "gents", "ladies", "male", "female", "child", "toddler", "infant",
  // Colors
  "black", "white", "red", "blue", "green", "grey", "gray", "pink", "yellow", "brown",
  "navy", "beige", "maroon", "purple", "orange", "gold", "golden", "silver", "olive",
  "cream", "khaki", "tan", "teal", "coral", "peach", "violet", "indigo", "magenta",
  "cyan", "charcoal", "mustard", "burgundy", "lavender", "mint", "sky", "rust", "wine",
  "multi", "multicolor", "multicolour",
  // Fabrics & materials
  "cotton", "denim", "linen", "silk", "polyester", "wool", "woolen", "leather", "fleece",
  "nylon", "rayon", "viscose", "lycra", "spandex", "velvet", "chiffon", "georgette",
  "canvas", "suede", "mesh", "satin", "jute", "stainless", "steel", "plastic", "wooden",
  // Fits, styles, lengths, adjectives
  "slim", "regular", "oversized", "relaxed", "skinny", "straight", "loose", "baggy", "tapered",
  "fit", "fitted", "formal", "casual", "party", "ethnic", "traditional", "festive", "wedding",
  "sport", "sports", "running", "gym", "workout", "athletic", "outdoor", "winter", "summer",
  "printed", "solid", "plain", "checked", "checkered", "striped", "floral", "embroidered",
  "graphic", "textured", "distressed", "ripped", "washed",
  "premium", "new", "latest", "best", "branded", "original", "cheap", "affordable", "budget",
  "combo", "pack", "set", "half", "full", "sleeve", "sleeveless", "round", "neck", "vneck",
  "collar", "collared", "high", "low", "mid", "waist", "ankle", "length", "cropped", "long", "short",
  "light", "dark", "soft", "stretchable", "stretch", "breathable", "comfortable",
  "waterproof", "wireless", "bluetooth", "wired", "fast", "charging", "portable", "heavy",
  "mini", "small", "medium", "large", "xl", "xxl", "size", "free", "daily", "wear", "stylish",
  "trendy", "classic", "modern", "vintage", "soft", "smooth", "pure", "organic", "fresh", "blend", "blended",
]);

// Compound word canonicalization rules (applied identically to query & indexed product text)
const COMPOUND_RULES = [
  [/\bt[\s-]+shirts?\b/gi, "tshirt"],
  [/\btee[\s-]+shirts?\b/gi, "tshirt"],
  [/\btrack[\s-]+pants?\b/gi, "trackpant"],
  [/\bsmart[\s-]+watch(?:es)?\b/gi, "smartwatch"],
  [/\bpower[\s-]+banks?\b/gi, "powerbank"],
  [/\bflip[\s-]+flops?\b/gi, "flipflop"],
  [/\bear[\s-]+buds?\b/gi, "earbud"],
  [/\bear[\s-]+phones?\b/gi, "earphone"],
  [/\bhead[\s-]+phones?\b/gi, "headphone"],
  [/\bhand[\s-]+bags?\b/gi, "handbag"],
  [/\bback[\s-]+packs?\b/gi, "backpack"],
  [/\bface[\s-]+wash(?:es)?\b/gi, "facewash"],
  [/\bbed[\s-]+sheets?\b/gi, "bedsheet"],
  [/\bsun[\s-]+screen\b/gi, "sunscreen"],
  [/\bice[\s-]+creams?\b/gi, "icecream"],
  [/\bcold[\s-]+drinks?\b/gi, "colddrink"],
  [/\bsoft[\s-]+drinks?\b/gi, "softdrink"],
  [/\bco[\s-]+ords?\b/gi, "coord"],
  [/\bv[\s-]+neck\b/gi, "vneck"],
];

// Scrub "pair with jeans or pants" / "wear with trousers" / "compatible with ..." from Tier D descriptions
const STYLING_CONTEXT_REGEX =
  /\b(?:pair|wear|style|match|goes|great|perfect|ideal|compatible|use|designed|suitable)\s+(?:it\s+|this\s+|well\s+|great\s+)?with\b[^.,;\n]{0,60}/gi;

/** Ranking priority weights (higher = better) - dynamic from database */
export const RANK_WEIGHTS = STATIC_RANK_WEIGHTS;

/** Get dynamic ranking weights from database with fallback */
export const getDynamicRankWeights = async () => {
  try {
    return await getRankingWeights();
  } catch (error) {
    console.warn("Failed to load dynamic ranking weights, using static fallback:", error.message);
    return STATIC_RANK_WEIGHTS;
  }
};

/** Get dynamic stop words from database with fallback */
export const getDynamicStopWords = async () => {
  try {
    return await loadStopWords();
  } catch (error) {
    console.warn("Failed to load dynamic stop words, using static fallback:", error.message);
    return STATIC_STOP_WORDS;
  }
};

/**
 * Normalize search text: lowercase, trim, accent-insensitive.
 * @param {string} text
 * @returns {string}
 */
export const normalizeSearchText = (text = "") =>
  String(text || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim();

/**
 * Canonicalize e-commerce text identically for both queries and indexed products:
 * - lowercases & strips accents / HTML tags
 * - normalizes apostrophes (men's -> men, women's -> women, kid's -> kids, levi's -> levis)
 * - merges compound words (t-shirt / t shirt -> tshirt, smart watch -> smartwatch, etc.)
 * @param {string} text
 * @returns {string}
 */
export const canonicalizeSearchText = (text = "") => {
  let out = String(text || "")
    .replace(/<[^>]*>/g, " ")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[’`]/g, "'");

  // Normalize possessives before stripping punctuation
  out = out
    .replace(/\b(men|women|kid|boy|girl|levi|child|ladie|gent)'s\b/gi, "$1")
    .replace(/'s\b/gi, "")
    .replace(/'/g, "");

  // Canonicalize compound words (must run before splitting/stripping hyphens)
  for (const [pattern, replacement] of COMPOUND_RULES) {
    out = out.replace(pattern, replacement);
  }

  return out
    .replace(/[,./\\|+\-_():;!?"[\]{}]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
};

/**
 * Predictable e-commerce stemmer.
 * @param {string} token
 * @returns {string}
 */
export const stemToken = (token = "") => {
  const w = normalizeSearchText(token).replace(/[^a-z0-9\u0900-\u097f]/g, "");
  if (!w) return "";
  if (EXPLICIT_STEMS.has(w)) return EXPLICIT_STEMS.get(w);
  if (PROTECTED_STEM_WORDS.has(w)) return w;
  if (w.length < 4) return w;

  if (/(?:ch|sh|x|z|ss)es$/.test(w) && w.length > 4) {
    return w.slice(0, -2);
  }
  if (w.endsWith("ies") && w.length > 4) {
    return `${w.slice(0, -3)}y`;
  }
  if (w.endsWith("s") && !/(?:ss|us|is)$/.test(w)) {
    return w.slice(0, -1);
  }
  return w;
};

/**
 * Escape special regex characters to prevent regex injection.
 * @param {string} str
 * @returns {string}
 */
export const escapeRegex = (str = "") =>
  String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Sanitize user search input.
 * @param {string} query
 * @param {number} maxLength
 * @returns {string}
 */
export const sanitizeSearchQuery = (query = "", maxLength = 120) => {
  return String(query || "")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/<[^>]*>/g, "")
    .trim()
    .slice(0, maxLength);
};

/**
 * Build safe case-insensitive regex from user input.
 * @param {string} query
 * @param {string} flags
 * @returns {RegExp|null}
 */
export const buildSafeRegex = (query = "", flags = "i") => {
  const cleaned = sanitizeSearchQuery(query);
  if (!cleaned) return null;
  try {
    return new RegExp(escapeRegex(cleaned), flags);
  } catch {
    return null;
  }
};

/**
 * Build word-boundary regex to prevent mid-word noise (e.g. "pant" != "elephant", "pen" != "open").
 * @param {string} term
 * @param {string} flags
 * @returns {RegExp|null}
 */
export const buildWordBoundaryRegex = (term = "", flags = "i") => {
  const cleaned = sanitizeSearchQuery(term);
  if (!cleaned) return null;
  try {
    return new RegExp(`\\b${escapeRegex(cleaned)}`, flags);
  } catch {
    return null;
  }
};

/**
 * Tokenize text into meaningful search tokens.
 * @param {string} text
 * @param {Set<string>} stopWords - Optional custom stop words set
 * @returns {string[]}
 */
export const tokenizeText = (text = "", stopWords = null) => {
  const canonical = canonicalizeSearchText(text);
  if (!canonical) return [];
  const tokens = canonical.split(/\s+/).filter(Boolean);
  const stopWordSet = stopWords || STATIC_STOP_WORDS;
  const filtered = tokens.filter((t) => t.length > 1 && !stopWordSet.has(t));
  return filtered.length ? filtered : tokens;
};

/**
 * Tokenize and stem text into parallel raw token and stem arrays.
 * @param {string} text
 * @param {Set<string>|null} stopWords
 * @returns {{ rawTokens: string[], stems: string[] }}
 */
export const tokenizeAndStem = (text = "", stopWords = null) => {
  const rawTokens = tokenizeText(text, stopWords);
  const stems = rawTokens.map(stemToken).filter(Boolean);
  return { rawTokens, stems };
};

/**
 * Get meaningful tokens excluding stop words (async - uses dynamic stop words).
 * @param {string} query
 * @returns {Promise<string[]>}
 */
export const getMeaningfulTokens = async (query = "") => {
  try {
    const stopWords = await getDynamicStopWords();
    return tokenizeText(query, stopWords);
  } catch (error) {
    console.error("Error in getMeaningfulTokens, falling back to sync:", error.message);
    return getMeaningfulTokensSync(query);
  }
};

/**
 * Get meaningful tokens excluding stop words (sync - uses static stop words).
 * @param {string} query
 * @returns {string[]}
 */
export const getMeaningfulTokensSync = (query = "") => tokenizeText(query);

/**
 * Expand query with synonyms for search (async - uses dynamic synonyms).
 * @param {string} query
 * @returns {Promise<string[]>}
 */
export const getExpandedSearchTerms = async (query = "") => {
  try {
    const base = await getMeaningfulTokens(query);
    const synonyms = await expandSynonyms(canonicalizeSearchText(query));
    return [...new Set([...base, ...synonyms, canonicalizeSearchText(query)].filter(Boolean))];
  } catch (error) {
    console.error("Error in getExpandedSearchTerms, falling back to sync:", error.message);
    return getExpandedSearchTermsSync(query);
  }
};

/**
 * Expand query with synonyms for search (sync - uses static synonyms).
 * @param {string} query
 * @returns {string[]}
 */
export const getExpandedSearchTermsSync = (query = "") => {
  const base = getMeaningfulTokensSync(query);
  const synonyms = expandSynonymsSync(canonicalizeSearchText(query));
  return [...new Set([...base, ...synonyms, canonicalizeSearchText(query)].filter(Boolean))];
};

/**
 * Format INR currency label for parsed price intent.
 */
const formatInrShort = (n) => `₹${Number(n).toLocaleString("en-IN")}`;

/**
 * Parse a natural-language e-commerce query into structured intent:
 * - priceIntent (minPrice / maxPrice / priceLabel)
 * - saleIntent
 * - genderIntent ("men" | "women" | "kids" | null)
 * - keywordQuery (cleaned remaining phrase)
 * - rawTokens / stems
 * - headStems / modifierStems (all-modifier queries treat all tokens as headStems)
 *
 * @param {string} rawQuery
 * @param {Set<string>|null} stopWords
 */
export const parseSearchQuery = (rawQuery = "", stopWords = null) => {
  const sanitized = sanitizeSearchQuery(rawQuery);
  const normalizedOriginal = normalizeSearchText(sanitized);
  if (!sanitized) {
    return {
      rawQuery: "",
      normalizedOriginal: "",
      keywordQuery: "",
      canonicalPhrase: "",
      rawTokens: [],
      stems: [],
      headStems: [],
      modifierStems: [],
      tokenPairs: [],
      genderIntent: null,
      priceIntent: { minPrice: null, maxPrice: null, priceLabel: null },
      saleIntent: false,
    };
  }

  let working = ` ${normalizedOriginal.replace(/[’`]/g, "'")} `;
  let minPrice = null;
  let maxPrice = null;
  let saleIntent = false;

  const parseNum = (str) => Number(String(str || "").replace(/,/g, ""));

  // Range: "between 500 and 1500" / "from 500 to 1500" / "500 to 1500" / "500 - 1500"
  const betweenRegex =
    /\b(?:between|from)\s+(?:₹|rs\.?|inr)?\s*(\d[\d,]*)\s+(?:and|to|-)\s+(?:₹|rs\.?|inr)?\s*(\d[\d,]*)\b/i;
  const rangeRegex =
    /(?:₹|rs\.?|inr)?\s*(\d[\d,]*)\s+(?:to|-)\s+(?:₹|rs\.?|inr)?\s*(\d[\d,]*)\b/i;

  let m = working.match(betweenRegex) || working.match(rangeRegex);
  if (m) {
    const a = parseNum(m[1]);
    const b = parseNum(m[2]);
    if (Number.isFinite(a) && Number.isFinite(b) && a >= 20 && b >= 20) {
      minPrice = Math.min(a, b);
      maxPrice = Math.max(a, b);
      working = working.replace(m[0], " ");
    }
  }

  // Max price: "under 500", "below ₹1000", "less than rs. 499", "upto 999"
  if (maxPrice === null) {
    const underRegex =
      /\b(?:under|below|less than|upto|up to|max|within)\s+(?:₹|rs\.?|inr)?\s*(\d[\d,]*)\b/i;
    m = working.match(underRegex);
    if (m) {
      const val = parseNum(m[1]);
      if (Number.isFinite(val) && val > 0) {
        maxPrice = val;
        working = working.replace(m[0], " ");
      }
    }
  }

  // Min price: "above 500", "over ₹1000", "more than 500", "starting 299", "min 500"
  if (minPrice === null) {
    const aboveRegex =
      /\b(?:above|over|more than|min|starting(?:\s+from|\s+at)?)\s+(?:₹|rs\.?|inr)?\s*(\d[\d,]*)\b/i;
    m = working.match(aboveRegex);
    if (m) {
      const val = parseNum(m[1]);
      if (Number.isFinite(val) && val > 0) {
        minPrice = val;
        working = working.replace(m[0], " ");
      }
    }
  }

  // Also strip trailing currency unit words left behind (e.g. "under 500 rs")
  working = working.replace(/\b(?:rs\.?|rupees?|inr)\b/gi, " ");

  // Sale intent (only strip if other meaningful words remain)
  const saleRegex = /\b(?:on sale|discount|discounts|offer|offers|deal|deals)\b/gi;
  if (saleRegex.test(working)) {
    const withoutSale = working.replace(saleRegex, " ");
    if (tokenizeText(withoutSale, stopWords).length > 0) {
      saleIntent = true;
      working = withoutSale;
    }
  }

  const canonicalPhrase = canonicalizeSearchText(working);
  const { rawTokens, stems } = tokenizeAndStem(working, stopWords);

  // Deduplicate token/stem pairs preserving order
  const seenStems = new Set();
  const tokenPairs = [];
  for (let i = 0; i < rawTokens.length; i++) {
    const raw = rawTokens[i];
    const stem = stems[i];
    if (!stem || seenStems.has(stem)) continue;
    seenStems.add(stem);
    tokenPairs.push({ raw, stem });
  }

  const uniqueStems = tokenPairs.map((p) => p.stem);

  // Gender intent
  const hasMen = uniqueStems.some((s) => MEN_TOKENS.has(s));
  const hasWomen = uniqueStems.some((s) => WOMEN_TOKENS.has(s));
  const hasKids = uniqueStems.some((s) => KIDS_TOKENS.has(s));

  let genderIntent = null;
  if (hasKids && !hasMen && !hasWomen) genderIntent = "kids";
  else if (hasWomen && !hasMen) genderIntent = "women";
  else if (hasMen && !hasWomen) genderIntent = "men";

  // Separate head nouns from modifiers
  let headStems = [];
  let modifierStems = [];
  for (const s of uniqueStems) {
    if (MODIFIER_STEMS.has(s)) modifierStems.push(s);
    else headStems.push(s);
  }

  // If ALL tokens are modifiers (e.g. "black", "cotton", "men"), treat all as head nouns
  if (headStems.length === 0 && modifierStems.length > 0) {
    headStems = [...modifierStems];
    modifierStems = [];
  }

  let priceLabel = null;
  if (minPrice !== null && maxPrice !== null) {
    priceLabel = `${formatInrShort(minPrice)} – ${formatInrShort(maxPrice)}`;
  } else if (maxPrice !== null) {
    priceLabel = `Under ${formatInrShort(maxPrice)}`;
  } else if (minPrice !== null) {
    priceLabel = `Above ${formatInrShort(minPrice)}`;
  }

  return {
    rawQuery: sanitized,
    normalizedOriginal,
    keywordQuery: canonicalPhrase,
    canonicalPhrase,
    rawTokens: tokenPairs.map((p) => p.raw),
    stems: uniqueStems,
    headStems,
    modifierStems,
    tokenPairs,
    genderIntent,
    priceIntent: { minPrice, maxPrice, priceLabel },
    saleIntent,
  };
};

/**
 * Build a searchable tier bundle from text parts.
 */
const buildTier = (parts = [], scrubStyling = false) => {
  let rawCombined = parts.filter(Boolean).join(" ");
  if (scrubStyling && rawCombined) {
    rawCombined = rawCombined.replace(STYLING_CONTEXT_REGEX, " ");
  }
  const canonical = canonicalizeSearchText(rawCombined);
  const rawTokens = canonical ? canonical.split(/\s+/).filter(Boolean) : [];
  const stems = rawTokens.map(stemToken).filter(Boolean);
  return {
    text: canonical,
    rawTokens,
    rawSet: new Set(rawTokens),
    stems,
    stemSet: new Set(stems),
  };
};

/**
 * Detect product gender from taxonomy + name/title using whole-word checks.
 * Ensures "women" never triggers "men".
 */
const detectProductGender = (doc = {}) => {
  const combined = canonicalizeSearchText(
    [doc.catName, doc.subCat, doc.thirdsubCat, doc.name, doc.title].filter(Boolean).join(" "),
  );
  if (!combined) return null;

  const words = combined.split(/\s+/);
  const stemSet = new Set(words.map(stemToken));

  const hasUnisex = stemSet.has("unisex");
  const hasWomen = stemSet.has("women") || stemSet.has("ladies") || stemSet.has("female");
  const hasMen = stemSet.has("men") || stemSet.has("gents") || stemSet.has("male");
  const hasKids =
    stemSet.has("kid") ||
    stemSet.has("child") ||
    stemSet.has("baby") ||
    stemSet.has("boy") ||
    stemSet.has("girl") ||
    stemSet.has("toddler") ||
    stemSet.has("infant");

  if (hasUnisex || (hasMen && hasWomen)) return "unisex";
  if (hasWomen) return "women";
  if (hasMen) return "men";
  if (hasKids) return "kids";
  return null;
};

/**
 * Pre-index a product document into 4 explicit precision tiers:
 * - tierA: name, title, productType (Core Identity)
 * - tierB: brand, thirdsubCat, subCat, catName (Brand & Taxonomy)
 * - tierC: keywords, tags, searchKeywords, colorOptions, attributes, specifications (Metadata)
 * - tierD: description, seoDescription (scrubbed of "pair with..." styling context)
 *
 * @param {object} doc
 * @returns {object}
 */
export const indexProductForSearch = (doc = {}) => {
  const colorNames = Array.isArray(doc.colorOptions)
    ? doc.colorOptions.map((c) => (typeof c === "string" ? c : c?.name)).filter(Boolean)
    : [];

  const specValues = Array.isArray(doc.specifications)
    ? doc.specifications.map((s) => s?.value).filter(Boolean)
    : [];

  const tierA = buildTier([doc.name, doc.title, doc.productType]);
  const tierB = buildTier([doc.brand, doc.thirdsubCat, doc.subCat, doc.catName]);
  const tierC = buildTier([
    ...(Array.isArray(doc.keywords) ? doc.keywords : doc.keywords ? [doc.keywords] : []),
    ...(Array.isArray(doc.tags) ? doc.tags : doc.tags ? [doc.tags] : []),
    doc.searchKeywords,
    ...colorNames,
    doc.attributes,
    ...specValues,
  ]);
  const tierD = buildTier([doc.description, doc.seoDescription], true);

  const nameCanonical = canonicalizeSearchText(doc.name || doc.title || "");
  const allCoreWords = [...new Set([...tierA.rawTokens, ...tierB.rawTokens, ...tierC.rawTokens])];
  const allCoreStems = new Set([...tierA.stemSet, ...tierB.stemSet, ...tierC.stemSet]);

  return {
    _id: doc._id,
    name: doc.name || "",
    title: doc.title || "",
    nameCanonical,
    brand: doc.brand || "",
    catName: doc.catName || "",
    catId: doc.catId || "",
    subCat: doc.subCat || "",
    subCatId: doc.subCatId || "",
    thirdsubCat: doc.thirdsubCat || "",
    thirdsubCatId: doc.thirdsubCatId || "",
    productType: doc.productType || "",
    size: Array.isArray(doc.size) ? doc.size : [],
    productWeight: Array.isArray(doc.productWeight) ? doc.productWeight : [],
    productRam: Array.isArray(doc.productRam) ? doc.productRam : [],
    colorNames,
    price: Number(doc.price || 0),
    discount: Number(doc.discount || 0),
    rating: Number(doc.rating || 0),
    numReviews: Number(doc.numReviews || 0),
    countInStock: Number(doc.countInStock ?? doc.stock ?? 0),
    sale: Number(doc.sale ?? doc.soldCount ?? 0),
    isFeatured: Boolean(doc.isFeatured),
    isSponsored: Boolean(doc.isSponsored),
    createdAt: doc.createdAt || null,
    productGender: detectProductGender(doc),
    tierA,
    tierB,
    tierC,
    tierD,
    allCoreWords,
    allCoreStems,
  };
};

/**
 * Helper: check if any token in a tier starts with `prefix`.
 */
const tierHasPrefix = (tier, prefix) => {
  if (!prefix || prefix.length < 2) return false;
  for (const tok of tier.rawTokens) {
    if (tok.startsWith(prefix)) return true;
  }
  return false;
};

/**
 * Helper: check if a synonym list matches a tier's stem set or canonical phrase.
 */
const tierMatchesSynonyms = (tier, synList = []) => {
  for (const syn of synList) {
    const synClean = canonicalizeSearchText(syn);
    if (!synClean) continue;
    if (synClean.includes(" ")) {
      if (new RegExp(`\\b${escapeRegex(synClean)}\\b`).test(tier.text)) return true;
    } else {
      const synStem = stemToken(synClean);
      if (tier.stemSet.has(synStem) || tier.rawSet.has(synClean)) return true;
    }
  }
  return false;
};

/**
 * Helper: check tight Damerau-Levenshtein match on Tier A/B/C words only.
 */
const findFuzzyTierScore = (indexedDoc, qRaw) => {
  if (!qRaw || qRaw.length < 4) return 0;
  const maxDist = qRaw.length >= 7 ? 2 : 1;

  const checkTier = (tier) => {
    for (const word of tier.rawTokens) {
      if (word.length < 3) continue;
      if (Math.abs(word.length - qRaw.length) > maxDist) continue;
      // For len 4-5 require same first letter (or adjacent transposition of first 2 letters)
      if (qRaw.length <= 5 && word[0] !== qRaw[0]) {
        if (!(qRaw[0] === word[1] && qRaw[1] === word[0])) continue;
      }
      if (damerauLevenshtein(qRaw, word) <= maxDist) return true;
    }
    return false;
  };

  if (checkTier(indexedDoc.tierA)) return 260;
  if (checkTier(indexedDoc.tierB)) return 220;
  if (checkTier(indexedDoc.tierC)) return 180;
  return 0;
};

/**
 * Build a Map<stem, { direct: string[], related: string[] }> for a parsed query.
 */
export const buildSynonymMapForQuery = (parsedQuery, extraDynamic = {}) => {
  const map = new Map();
  const stems = parsedQuery?.stems || [];
  for (const stem of stems) {
    const { direct, related } = getSynonymsForTerm(stem);
    const dynamicExtras = Array.isArray(extraDynamic[stem]) ? extraDynamic[stem] : [];
    const mergedDirect = [...new Set(direct)];
    const mergedRelated = [...new Set([...related, ...dynamicExtras].filter((t) => t && t !== stem))];
    map.set(stem, { direct: mergedDirect, related: mergedRelated });
  }
  return map;
};

/**
 * Precision-first product match evaluator.
 *
 * @param {object} indexedDoc - output of indexProductForSearch
 * @param {object} parsedQuery - output of parseSearchQuery
 * @param {Map<string, { direct: string[], related: string[] }>} synonymMap
 * @param {object} options
 * @returns {{ matched: boolean, score: number, matchTier: string, matchedHeadCount: number, totalMatchedCount: number }}
 */
export const evaluateProductMatch = (
  indexedDoc,
  parsedQuery,
  synonymMap = new Map(),
  options = {},
) => {
  const {
    allowPrefixOnLastToken = false,
    allowFuzzy = false,
    relaxModifiers = false,
  } = options;

  const noMatch = {
    matched: false,
    score: 0,
    matchTier: "none",
    matchedHeadCount: 0,
    totalMatchedCount: 0,
  };

  if (!indexedDoc || !parsedQuery || !parsedQuery.tokenPairs?.length) {
    return noMatch;
  }

  // Strict gender conflict exclusion
  if (parsedQuery.genderIntent === "men" && indexedDoc.productGender === "women") return noMatch;
  if (parsedQuery.genderIntent === "women" && indexedDoc.productGender === "men") return noMatch;

  const headSet = new Set(parsedQuery.headStems);
  const totalTokens = parsedQuery.tokenPairs.length;

  let score = 0;
  let matchedHeadCount = 0;
  let directHeadCount = 0;
  let synonymHeadCount = 0;
  let fuzzyHeadCount = 0;
  let totalMatchedCount = 0;
  let usedSynonym = false;
  let usedFuzzy = false;

  // Evaluate head nouns FIRST so Tier D description knows whether a head noun already matched Tier A/B/C
  const orderedPairs = [...parsedQuery.tokenPairs].sort(
    (a, b) => Number(headSet.has(b.stem)) - Number(headSet.has(a.stem)),
  );

  for (let idx = 0; idx < orderedPairs.length; idx++) {
    const pair = orderedPairs[idx];
    const qStem = pair.stem;
    const qRaw = pair.raw;
    const isHead = headSet.has(qStem);
    const isLastOriginalToken = qStem === parsedQuery.tokenPairs[totalTokens - 1].stem;
    const allowPrefix = qRaw.length >= 3 || (allowPrefixOnLastToken && isLastOriginalToken && qRaw.length >= 2);
    const synEntry = synonymMap instanceof Map ? synonymMap.get(qStem) : null;

    let bestTokenScore = 0;
    let kind = "none";

    // 1. Exact stem / raw token match on Tier A/B/C
    if (indexedDoc.tierA.stemSet.has(qStem) || indexedDoc.tierA.rawSet.has(qRaw)) {
      bestTokenScore = 1000;
      kind = "direct";
    } else if (indexedDoc.tierB.stemSet.has(qStem) || indexedDoc.tierB.rawSet.has(qRaw)) {
      bestTokenScore = 650;
      kind = "direct";
    } else if (indexedDoc.tierC.stemSet.has(qStem) || indexedDoc.tierC.rawSet.has(qRaw)) {
      bestTokenScore = 420;
      kind = "direct";
    }

    // 2. Word-start prefix match on Tier A/B/C (NEVER mid-word substring)
    if (bestTokenScore === 0 && allowPrefix) {
      if (tierHasPrefix(indexedDoc.tierA, qRaw)) {
        bestTokenScore = 720;
        kind = "direct";
      } else if (tierHasPrefix(indexedDoc.tierB, qRaw)) {
        bestTokenScore = 480;
        kind = "direct";
      } else if (tierHasPrefix(indexedDoc.tierC, qRaw)) {
        bestTokenScore = 300;
        kind = "direct";
      }
    }

    // 3. Curated synonym match on Tier A/B/C
    if (bestTokenScore === 0 && synEntry) {
      const directSyns = synEntry.direct || [];
      const relatedSyns = synEntry.related || [];

      // Direct synonyms (e.g. Hinglish joota -> shoe, doodh -> milk) get slightly higher weight than broad related
      if (directSyns.length) {
        if (tierMatchesSynonyms(indexedDoc.tierA, directSyns)) {
          bestTokenScore = 540;
          kind = "synonym";
        } else if (tierMatchesSynonyms(indexedDoc.tierB, directSyns)) {
          bestTokenScore = 380;
          kind = "synonym";
        } else if (tierMatchesSynonyms(indexedDoc.tierC, directSyns)) {
          bestTokenScore = 260;
          kind = "synonym";
        }
      }

      if (bestTokenScore === 0 && relatedSyns.length) {
        if (tierMatchesSynonyms(indexedDoc.tierA, relatedSyns)) {
          bestTokenScore = 420;
          kind = "synonym";
        } else if (tierMatchesSynonyms(indexedDoc.tierB, relatedSyns)) {
          bestTokenScore = 280;
          kind = "synonym";
        } else if (tierMatchesSynonyms(indexedDoc.tierC, relatedSyns)) {
          bestTokenScore = 180;
          kind = "synonym";
        }
      }
    }

    // 4. Tier D (scrubbed Description): ONLY for MODIFIERS when at least one head noun already matched Tier A/B/C!
    if (bestTokenScore === 0 && !isHead && matchedHeadCount > 0) {
      if (indexedDoc.tierD.stemSet.has(qStem) || indexedDoc.tierD.rawSet.has(qRaw)) {
        bestTokenScore = 120;
        kind = "direct";
      }
    }

    // 5. Controlled fuzzy match (only when explicitly enabled, Tier A/B/C only)
    if (bestTokenScore === 0 && allowFuzzy && qRaw.length >= 4) {
      const fuzzyScore = findFuzzyTierScore(indexedDoc, qRaw);
      if (fuzzyScore > 0) {
        bestTokenScore = fuzzyScore;
        kind = "fuzzy";
      }
    }

    if (bestTokenScore > 0) {
      score += bestTokenScore;
      totalMatchedCount += 1;

      if (isHead) {
        matchedHeadCount += 1;
        if (kind === "direct") directHeadCount += 1;
        else if (kind === "synonym") {
          synonymHeadCount += 1;
          usedSynonym = true;
        } else if (kind === "fuzzy") {
          fuzzyHeadCount += 1;
          usedFuzzy = true;
        }
      } else {
        if (kind === "synonym") usedSynonym = true;
        if (kind === "fuzzy") usedFuzzy = true;
      }
    }
  }

  // Strict head-noun coverage gate
  const headCount = parsedQuery.headStems.length;
  const requiredHeads = headCount >= 3 ? Math.ceil(headCount * 0.67) : headCount;
  if (matchedHeadCount < requiredHeads) {
    return noMatch;
  }

  // Strict overall token coverage gate
  if (totalTokens === 1) {
    if (totalMatchedCount < 1) return noMatch;
  } else if (totalTokens === 2) {
    if (!relaxModifiers && totalMatchedCount < 2) return noMatch;
    if (relaxModifiers && totalMatchedCount < 1) return noMatch;
  } else {
    const requiredTotal = relaxModifiers
      ? Math.max(requiredHeads, Math.ceil(totalTokens * 0.5))
      : Math.ceil(totalTokens * 0.65);
    if (totalMatchedCount < requiredTotal) return noMatch;
  }

  // Full coverage & exact/ordered phrase proximity bonuses
  if (matchedHeadCount === headCount) {
    score += 1200;
  }
  if (totalMatchedCount === totalTokens) {
    score += 1500;
  }

  const phrase = parsedQuery.canonicalPhrase;
  let exactPhraseHit = false;
  if (phrase && indexedDoc.nameCanonical) {
    if (indexedDoc.nameCanonical === phrase) {
      score += 1200;
      exactPhraseHit = true;
    } else if (new RegExp(`^${escapeRegex(phrase)}\\b`).test(indexedDoc.nameCanonical)) {
      score += 800;
      exactPhraseHit = true;
    } else if (new RegExp(`\\b${escapeRegex(phrase)}\\b`).test(indexedDoc.nameCanonical)) {
      score += 500;
      exactPhraseHit = true;
    }
  }

  // Classify match tier
  let matchTier = "direct";
  if (fuzzyHeadCount > 0 && directHeadCount === 0 && synonymHeadCount === 0) {
    matchTier = "fuzzy";
  } else if (synonymHeadCount > 0 && directHeadCount === 0) {
    matchTier = "synonym";
  } else if (usedFuzzy && directHeadCount < headCount) {
    matchTier = "fuzzy";
  } else if (exactPhraseHit && !usedSynonym && !usedFuzzy && totalMatchedCount === totalTokens) {
    matchTier = "exact";
  } else if (directHeadCount === headCount && !usedSynonym && !usedFuzzy) {
    matchTier = "direct";
  } else if (directHeadCount > 0) {
    matchTier = "direct";
  } else if (usedSynonym) {
    matchTier = "synonym";
  } else {
    matchTier = "fuzzy";
  }

  // Subtle popularity & stock tie-breaker (bounded so it never flips relevance tiers)
  const ratingBoost = Math.min(Number(indexedDoc.rating || 0) * 18, 90);
  const saleBoost = Math.min(Math.log1p(Math.max(0, Number(indexedDoc.sale || 0))) * 20, 80);
  const stockAdjust = Number(indexedDoc.countInStock || 0) > 0 ? 40 : -150;
  const featuredBoost = indexedDoc.isFeatured ? 25 : 0;

  score += ratingBoost + saleBoost + stockAdjust + featuredBoost;

  return {
    matched: true,
    score: Math.round(score),
    matchTier,
    matchedHeadCount,
    totalMatchedCount,
  };
};

/**
 * Build MongoDB-safe $or regex conditions for fields.
 * @param {string[]} terms
 * @param {string[]} fields
 * @returns {object[]}
 */
export const buildRegexOrConditions = (terms = [], fields = []) => {
  const conditions = [];
  for (const term of terms) {
    const regex = buildSafeRegex(term);
    if (!regex) continue;
    const orFields = fields.map((field) => ({ [field]: regex }));
    if (orFields.length) conditions.push({ $or: orFields });
  }
  return conditions;
};

/**
 * Score a searchable item against query terms (kept for backwards compatibility with Meili/GoMarket callers).
 * @param {object} params
 * @returns {number}
 */
export const scoreSearchItem = ({
  query = "",
  terms = [],
  name = "",
  brand = "",
  category = "",
  fields = [],
  matchType = "product",
  isSynonymMatch = false,
  isPopular = false,
  isTrending = false,
}) => {
  const canonicalQuery = canonicalizeSearchText(query);
  const nameCanon = canonicalizeSearchText(name);
  const brandCanon = canonicalizeSearchText(brand);
  const catCanon = canonicalizeSearchText(category);
  const fieldCanons = fields.map(canonicalizeSearchText).filter(Boolean);

  if (!nameCanon && !brandCanon && !catCanon && !fieldCanons.length) return 0;

  let score = 0;

  if (canonicalQuery) {
    if (nameCanon === canonicalQuery) score += RANK_WEIGHTS.EXACT;
    else if (new RegExp(`^${escapeRegex(canonicalQuery)}\\b`).test(nameCanon)) score += RANK_WEIGHTS.STARTS_WITH;
    else if (new RegExp(`\\b${escapeRegex(canonicalQuery)}\\b`).test(nameCanon)) score += RANK_WEIGHTS.PREFIX;
  }

  const nameStems = new Set(nameCanon.split(/\s+/).map(stemToken));
  const brandStems = new Set(brandCanon.split(/\s+/).map(stemToken));
  const catStems = new Set(catCanon.split(/\s+/).map(stemToken));

  for (const term of terms) {
    const clean = canonicalizeSearchText(term);
    if (!clean) continue;
    const st = stemToken(clean);

    if (brandStems.has(st)) score += RANK_WEIGHTS.BRAND;
    if (catStems.has(st)) score += RANK_WEIGHTS.CATEGORY;
    if (nameStems.has(st)) score += RANK_WEIGHTS.PRODUCT;
    else if (fieldCanons.some((f) => new RegExp(`\\b${escapeRegex(clean)}\\b`).test(f))) {
      score += RANK_WEIGHTS.RELATED;
    } else if (clean.length >= 4) {
      const fuzzyThreshold = clean.length >= 7 ? 2 : 1;
      const fuzzyMatch = nameCanon.split(/\s+/).some((w) => damerauLevenshtein(clean, w) <= fuzzyThreshold);
      if (fuzzyMatch) score += RANK_WEIGHTS.RELATED;
    }
  }

  if (isSynonymMatch) score += RANK_WEIGHTS.SYNONYM;
  if (isPopular) score += RANK_WEIGHTS.POPULAR;
  if (isTrending) score += RANK_WEIGHTS.TRENDING;

  if (matchType === "brand" && terms.some((t) => stemToken(t) === stemToken(brandCanon))) {
    score += RANK_WEIGHTS.BRAND;
  }
  if (matchType === "category" && terms.some((t) => catStems.has(stemToken(t)))) {
    score += RANK_WEIGHTS.CATEGORY;
  }

  return score;
};

/**
 * Check if `sub` is a subsequence of `target` (e.g., "shrt" in "shirt").
 */
export const isSubsequence = (sub = "", target = "") => {
  if (!sub || !target || sub.length > target.length) return false;
  let i = 0;
  for (let j = 0; j < target.length && i < sub.length; j++) {
    if (sub[i] === target[j]) i++;
  }
  return i === sub.length;
};

/**
 * Compute fuzzy match score between query tokens and a target text.
 * Returns 0 if no token matches reasonably.
 */
export const fuzzyMatchScore = (queryTokens = [], text = "") => {
  const canonicalText = canonicalizeSearchText(text);
  if (!canonicalText || !queryTokens.length) return 0;

  const words = canonicalText.split(/\s+/).filter((w) => w.length > 1);
  const wordStems = new Set(words.map(stemToken));
  let total = 0;

  for (const token of queryTokens) {
    const clean = canonicalizeSearchText(token);
    if (!clean || clean.length < 2) continue;
    const tokStem = stemToken(clean);
    let best = 0;

    if (words.includes(clean) || wordStems.has(tokStem)) {
      best = 100;
    } else if (clean.length >= 3) {
      for (const word of words) {
        if (word.startsWith(clean)) {
          best = Math.max(best, 85);
          continue;
        }
        if (clean.length < 4 || Math.abs(word.length - clean.length) > 2) continue;
        const dist = damerauLevenshtein(clean, word);
        const maxDist = clean.length >= 7 ? 2 : 1;

        if (dist <= maxDist) {
          best = Math.max(best, 80 - dist * 18 + (clean[0] === word[0] ? 10 : 0));
        } else if (isSubsequence(clean, word) && word.length - clean.length <= 2 && clean[0] === word[0]) {
          best = Math.max(best, 62 + 12);
        }
      }
    }

    if (best > 0) total += best;
  }

  return total;
};

/**
 * Stem-aware spell correction using catalog vocabulary + frequency + Damerau-Levenshtein + subsequence matching.
 * CRITICAL: Never "corrects" a word whose exact form OR stem already exists in the catalog
 * (so "pant" never suggests "pants", "shoe" never suggests "shoes", "jean" never suggests "jeans").
 *
 * @param {string} query
 * @param {string[]} vocabulary
 * @param {Map<string, number>|null} freqMap
 * @param {Set<string>|null} stemmedVocab
 * @returns {string|null}
 */
export const getSpellCorrection = (query = "", vocabulary = [], freqMap = null, stemmedVocab = null) => {
  const words = tokenizeText(query);
  if (!words.length || !vocabulary.length) return null;

  const vocabSet = new Set(vocabulary);
  const effectiveStemSet = stemmedVocab || new Set(vocabulary.map(stemToken).filter(Boolean));
  let modified = false;

  const corrected = words.map((word) => {
    const wordStem = stemToken(word);
    // Do NOT correct short words or words whose exact form or stem already exists in catalog
    if (word.length < 3 || vocabSet.has(word) || effectiveStemSet.has(wordStem)) {
      return word;
    }

    let bestMatch = word;
    let bestScore = -Infinity;

    for (const token of vocabulary) {
      if (!token || token.length < 3) continue;
      if (Math.abs(token.length - word.length) > 2) continue;

      const dist = damerauLevenshtein(word, token);
      const sameStart = word[0] === token[0];
      const transposedStart = word[0] === token[1] && word[1] === token[0];
      const subseq =
        word.length >= 4 &&
        sameStart &&
        isSubsequence(word, token) &&
        token.length - word.length <= 2;

      const maxDist = word.length >= 6 ? 2 : sameStart || transposedStart ? 1 : 0;

      if (dist > maxDist && !subseq) continue;

      const freq = freqMap ? Number(freqMap.get(token) || 0) : 0;
      const freqBoost = Math.min(freq * 1.5, 12);
      const distPenalty = dist * 22;
      const startBonus = sameStart ? 18 : transposedStart ? 10 : 0;
      const subseqBonus = subseq ? 16 : 0;
      const score = 100 - distPenalty + startBonus + subseqBonus + freqBoost;

      if (score > bestScore) {
        bestScore = score;
        bestMatch = token;
      }
    }

    if (bestMatch !== word && bestScore >= 65 && stemToken(bestMatch) !== wordStem) {
      modified = true;
      return bestMatch;
    }
    return word;
  });

  if (!modified) return null;
  const result = corrected.join(" ");
  if (corrected.map(stemToken).join(" ") === words.map(stemToken).join(" ")) {
    return null;
  }
  return result;
};

/**
 * Build vocabulary from searchable documents.
 * @param {object[]} items
 * @param {(item: object) => string[]} getFields
 * @returns {string[]}
 */
export const buildVocabulary = (items = [], getFields = () => []) => {
  const vocab = new Set();
  for (const item of items) {
    for (const field of getFields(item)) {
      tokenizeText(field).forEach((t) => {
        if (t.length > 1) vocab.add(t);
      });
    }
  }
  return Array.from(vocab);
};

/**
 * Highlight matched query terms in text (returns HTML-safe markup).
 * @param {string} text
 * @param {string} query
 * @returns {string}
 */
export const highlightSearchText = (text = "", query = "") => {
  const safeText = String(text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

  const terms = getMeaningfulTokensSync(query);
  if (!terms.length) return safeText;

  let result = safeText;
  for (const term of terms.sort((a, b) => b.length - a.length)) {
    const regex = new RegExp(`\\b(${escapeRegex(term)}[a-z]*)`, "gi");
    result = result.replace(regex, "<mark>$1</mark>");
  }
  return result;
};

/**
 * Paginate array results.
 * @param {Array} items
 * @param {number} page
 * @param {number} limit
 * @returns {{ items: Array, total: number, page: number, totalPages: number }}
 */
export const paginateResults = (items = [], page = 1, limit = 20) => {
  const safePage = Math.max(1, parseInt(page, 10) || 1);
  const safeLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
  const total = items.length;
  const start = (safePage - 1) * safeLimit;
  return {
    items: items.slice(start, start + safeLimit),
    total,
    page: safePage,
    totalPages: Math.max(1, Math.ceil(total / safeLimit)),
  };
};

/**
 * Detect platform from request headers.
 * @param {import('express').Request} req
 * @returns {'website'|'android'|'ios'|'unknown'}
 */
export const detectPlatform = (req) => {
  const platform = String(req.headers["x-platform"] || req.query.platform || "").toLowerCase();
  if (["website", "android", "ios"].includes(platform)) return platform;

  const ua = String(req.headers["user-agent"] || "").toLowerCase();
  if (ua.includes("android")) return "android";
  if (ua.includes("iphone") || ua.includes("ipad")) return "ios";
  if (ua.includes("mozilla") || ua.includes("chrome") || ua.includes("safari")) return "website";
  return "unknown";
};

export default {
  normalizeSearchText,
  canonicalizeSearchText,
  stemToken,
  escapeRegex,
  sanitizeSearchQuery,
  buildSafeRegex,
  buildWordBoundaryRegex,
  tokenizeText,
  tokenizeAndStem,
  getMeaningfulTokens,
  getMeaningfulTokensSync,
  getExpandedSearchTerms,
  getExpandedSearchTermsSync,
  parseSearchQuery,
  indexProductForSearch,
  buildSynonymMapForQuery,
  evaluateProductMatch,
  buildRegexOrConditions,
  scoreSearchItem,
  isSubsequence,
  fuzzyMatchScore,
  getSpellCorrection,
  buildVocabulary,
  highlightSearchText,
  paginateResults,
  detectPlatform,
  RANK_WEIGHTS,
  MATCH_TIER_RANK,
  getDynamicRankWeights,
  getDynamicStopWords,
};
