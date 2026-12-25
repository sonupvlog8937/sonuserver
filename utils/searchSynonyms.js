/**
 * Curated directional + symmetric e-commerce & Hinglish synonym mappings.
 * - Uses EXACT normalized/stemmed key lookup only (never substring matching!).
 * - Keeps distinct categories strictly separate (tshirt != shirt != top).
 */

import {
  expandSynonyms as dynamicExpandSynonyms,
  getSynonymMatch as dynamicGetSynonymMatch,
} from "../services/searchSynonym.service.js";

function normalizeSynonymTerm(term) {
  return String(term || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Lightweight local stemmer (kept dependency-free to avoid circular imports with searchEngine.js)
const PROTECTED_STEM_WORDS = new Set([
  "adidas", "levis", "campus", "lotus", "asus", "oneplus", "classic", "plus",
  "glass", "dress", "brass", "grass", "boss", "cross", "gloss", "canvas",
  "thermos", "citrus", "celsius", "series", "species", "chips", "lays", "tws",
]);

function localStem(word) {
  const w = normalizeSynonymTerm(word);
  if (!w || w.includes(" ")) return w;
  if (PROTECTED_STEM_WORDS.has(w)) return w;
  if (w === "mens" || w === "gents" || w === "male") return "men";
  if (w === "womens" || w === "ladies" || w === "female") return "women";
  if (w === "kids" || w === "children") return "kid";
  if (w === "tees" || w === "tee" || w === "t shirt" || w === "t-shirt") return "tshirt";
  if (w === "kurties" || w === "kurtis") return "kurti";
  if (w === "sarees" || w === "sari") return "saree";
  if (w === "shoes") return "shoe";
  if (w === "jeans") return "jean";
  if (w === "pants") return "pant";
  if (w === "trousers") return "trouser";
  if (/(?:ch|sh|x|z|ss)es$/.test(w) && w.length > 4) return w.slice(0, -2);
  if (w.endsWith("ies") && w.length > 4) return `${w.slice(0, -3)}y`;
  if (w.endsWith("s") && w.length >= 4 && !/(?:ss|us|is)$/.test(w)) return w.slice(0, -1);
  return w;
}

/**
 * Symmetric groups — terms that truly refer to the same product concept.
 * IMPORTANT: tshirt, shirt, and top are deliberately separate groups!
 */
const STATIC_SYNONYM_GROUPS = [
  // Fashion — Tops (strictly separated)
  ["tshirt", "t shirt", "t-shirt", "tee", "tees", "tshirts"],
  ["shirt", "formal shirt", "casual shirt"],
  ["top", "crop top", "blouse", "tunic"],

  // Fashion — Ethnic
  ["kurti", "kurta", "kurtis", "kurties"],
  ["saree", "sari", "sarees"],

  // Fashion — Footwear & Hinglish
  ["shoe", "shoes", "footwear", "sneaker", "sneakers", "loafer", "boot"],
  ["sneaker", "casual shoe", "sport shoe", "running shoe"],
  ["slipper", "flipflop", "flip flop", "chappal", "slider", "sandal"],
  ["joota", "juta", "shoes", "shoe", "footwear"],

  // Fashion — Accessories & Hinglish
  ["watch", "watches", "smartwatch", "smart watch", "wrist watch"],
  ["ghadi", "watch", "smartwatch"],
  ["chashma", "chasma", "sunglass", "sunglasses", "eyewear"],
  ["kapde", "clothing", "fashion", "apparel"],

  // Bags & Outerwear
  ["bag", "backpack", "handbag", "purse", "tote"],
  ["jacket", "hoodie", "blazer", "coat"],

  // Electronics
  ["mobile", "phone", "smartphone", "cellphone", "android phone"],
  ["iphone", "apple phone", "apple mobile"],
  ["samsung", "galaxy"],
  ["earphone", "earbud", "earbuds", "headphone", "headphones", "neckband", "tws"],
  ["charger", "usb cable", "type c", "charging cable", "adapter"],
  ["battery", "batteries", "cell"],

  // Grocery & Hinglish
  ["colddrink", "cold drink", "softdrink", "soft drink", "soda", "beverage", "pepsi", "sprite", "coca cola", "coke", "fanta", "mirinda", "thums up"],
  ["milk", "doodh", "dudh", "दूध"],
  ["curd", "dahi", "yogurt"],
  ["chips", "lays", "potato chips", "crisps", "wafer"],
  ["rice", "chawal", "basmati", "chaval"],
  ["bread", "pav", "roti", "naan"],
  ["water", "paani", "pani", "mineral water", "bisleri"],
  ["tea", "chai", "green tea", "black tea"],
  ["coffee", "nescafe"],
  ["oil", "tel", "cooking oil", "mustard oil", "sunflower oil"],
  ["sugar", "cheeni", "shakkar"],
  ["salt", "namak", "iodized salt"],
  ["soap", "sabun", "bathing soap"],
  ["shampoo", "hair wash", "conditioner"],
  ["detergent", "washing powder", "surf", "tide"],
  ["biscuit", "biscuits", "cookie", "cookies", "parle g", "oreo"],
  ["chocolate", "cadbury", "dairy milk", "kitkat"],
  ["pen", "ball pen", "gel pen", "stationery"],
  ["medicine", "dawa", "tablet", "capsule", "pharmacy"],
  ["vegetable", "sabzi", "veggies", "fresh vegetables"],
  ["fruit", "fruits", "fresh fruits"],
  ["egg", "eggs", "anda", "andaa"],
  ["chicken", "murgh", "poultry"],
  ["fish", "machli", "seafood"],
  ["icecream", "ice cream", "kulfi", "dessert"],
  ["diaper", "diapers", "baby care", "pampers"],
  ["tissue", "tissues", "napkin", "toilet paper"],
  ["colgate", "toothpaste", "oral care"],
  ["dettol", "antiseptic", "sanitizer"],
  ["nestle", "maggi", "noodles"],
];

/**
 * Directional mappings — key maps TO related/equivalent terms,
 * WITHOUT forcing the reverse direction (so "jeans" doesn't return "trouser" or "jogger" blindly).
 */
const DIRECTIONAL_SYNONYMS = {
  pant: {
    direct: ["pant", "trouser"],
    related: ["trouser", "jean", "denim", "chino", "cargo", "jogger", "trackpant", "lower", "bottomwear"],
  },
  jean: {
    direct: ["jean", "denim"],
    related: ["denim"],
  },
  trouser: {
    direct: ["trouser", "pant", "formal pant", "chino"],
    related: ["pant", "formal pant", "chino"],
  },
  jogger: {
    direct: ["jogger", "trackpant", "track pant", "lower"],
    related: ["trackpant", "track pant", "lower"],
  },
  cargo: {
    direct: ["cargo", "cargo pant"],
    related: ["cargo pant", "pant"],
  },
  trackpant: {
    direct: ["trackpant", "jogger", "lower"],
    related: ["jogger", "lower", "track pant"],
  },
  lower: {
    direct: ["lower", "trackpant", "jogger"],
    related: ["trackpant", "jogger", "pant"],
  },
  tshirt: {
    direct: ["tshirt", "tee"],
    related: ["tee", "t shirt"],
  },
  shirt: {
    direct: ["shirt"],
    related: ["formal shirt", "casual shirt"],
  },
  top: {
    direct: ["top"],
    related: ["crop top", "blouse", "tunic"],
  },
  shoe: {
    direct: ["shoe", "footwear"],
    related: ["sneaker", "footwear", "loafer", "boot"],
  },
  sneaker: {
    direct: ["sneaker"],
    related: ["casual shoe", "sport shoe", "running shoe"],
  },
  slipper: {
    direct: ["slipper", "chappal", "flipflop"],
    related: ["flipflop", "chappal", "slider", "sandal"],
  },
  chappal: {
    direct: ["chappal", "slipper", "flipflop"],
    related: ["slipper", "flipflop", "slider", "sandal"],
  },
  joota: {
    direct: ["shoe", "footwear"],
    related: ["shoe", "footwear", "sneaker"],
  },
  juta: {
    direct: ["shoe", "footwear"],
    related: ["shoe", "footwear", "sneaker"],
  },
  ghadi: {
    direct: ["watch", "smartwatch"],
    related: ["watch", "smartwatch"],
  },
  chashma: {
    direct: ["sunglass", "eyewear"],
    related: ["sunglass", "eyewear"],
  },
  chasma: {
    direct: ["sunglass", "eyewear"],
    related: ["sunglass", "eyewear"],
  },
  kapde: {
    direct: ["clothing", "fashion"],
    related: ["clothing", "fashion", "apparel"],
  },
  kurti: {
    direct: ["kurti", "kurta"],
    related: ["kurta"],
  },
  kurta: {
    direct: ["kurta", "kurti"],
    related: ["kurti"],
  },
  saree: {
    direct: ["saree", "sari"],
    related: ["sari"],
  },
  earphone: {
    direct: ["earphone", "earbud", "headphone", "neckband", "tws"],
    related: ["earbud", "headphone", "neckband", "tws"],
  },
  earbud: {
    direct: ["earbud", "tws", "earphone"],
    related: ["tws", "earphone", "headphone", "neckband"],
  },
  headphone: {
    direct: ["headphone", "earphone", "earbud"],
    related: ["earphone", "earbud", "neckband"],
  },
  bag: {
    direct: ["bag"],
    related: ["backpack", "handbag", "purse", "tote"],
  },
  jacket: {
    direct: ["jacket"],
    related: ["hoodie", "blazer", "coat"],
  },
  mobile: {
    direct: ["mobile", "phone", "smartphone"],
    related: ["phone", "smartphone"],
  },
  phone: {
    direct: ["phone", "mobile", "smartphone"],
    related: ["mobile", "smartphone"],
  },
  doodh: {
    direct: ["milk"],
    related: ["milk"],
  },
  dudh: {
    direct: ["milk"],
    related: ["milk"],
  },
  chawal: {
    direct: ["rice"],
    related: ["rice", "basmati"],
  },
  paani: {
    direct: ["water"],
    related: ["water", "mineral water"],
  },
  pani: {
    direct: ["water"],
    related: ["water", "mineral water"],
  },
  chai: {
    direct: ["tea"],
    related: ["tea"],
  },
  cheeni: {
    direct: ["sugar"],
    related: ["sugar"],
  },
  namak: {
    direct: ["salt"],
    related: ["salt"],
  },
  sabun: {
    direct: ["soap"],
    related: ["soap"],
  },
  tel: {
    direct: ["oil"],
    related: ["oil", "cooking oil"],
  },
  sabzi: {
    direct: ["vegetable"],
    related: ["vegetable", "veggies"],
  },
  anda: {
    direct: ["egg"],
    related: ["egg"],
  },
  dawa: {
    direct: ["medicine"],
    related: ["medicine", "tablet", "capsule"],
  },
};

export const SYNONYM_GROUPS = STATIC_SYNONYM_GROUPS;

/** @type {Map<string, string[]>|null} */
let synonymIndex = null;

function buildStaticIndex() {
  const index = new Map();

  for (const group of STATIC_SYNONYM_GROUPS) {
    const normalizedGroup = [...new Set(group.map((t) => normalizeSynonymTerm(t)).filter(Boolean))];
    for (const term of normalizedGroup) {
      const others = normalizedGroup.filter((t) => t !== term);
      const existing = index.get(term) || [];
      index.set(term, [...new Set([...existing, ...others])]);

      const stemmed = localStem(term);
      if (stemmed && stemmed !== term) {
        const stemExisting = index.get(stemmed) || [];
        index.set(stemmed, [...new Set([...stemExisting, ...others])]);
      }
    }
  }

  // Apply directional overrides so specific queries stay sharp
  for (const [rawKey, entry] of Object.entries(DIRECTIONAL_SYNONYMS)) {
    const key = localStem(rawKey);
    const merged = [...new Set([...(entry.direct || []), ...(entry.related || [])].map(normalizeSynonymTerm))];
    index.set(key, merged.filter((t) => t !== key));
  }

  return index;
}

function getExactQueryUnits(query = "") {
  const normalized = normalizeSynonymTerm(query);
  if (!normalized) return { normalized: "", units: [] };
  const tokens = normalized.split(/\s+/).filter(Boolean);
  const units = new Set([normalized, localStem(normalized)]);
  for (let i = 0; i < tokens.length; i++) {
    units.add(tokens[i]);
    units.add(localStem(tokens[i]));
    if (i + 1 < tokens.length) {
      units.add(`${tokens[i]} ${tokens[i + 1]}`);
    }
  }
  return { normalized, units: Array.from(units).filter(Boolean) };
}

/**
 * Look up curated synonyms for a SINGLE stemmed term.
 * Never performs substring matching (so "pa" or "sh" returns empty).
 * @param {string} term
 * @returns {{ direct: string[], related: string[] }}
 */
export const getSynonymsForTerm = (term = "") => {
  const normalized = normalizeSynonymTerm(term);
  if (!normalized || normalized.length < 2) {
    return { direct: [], related: [] };
  }

  const stemmed = localStem(normalized);
  const directional = DIRECTIONAL_SYNONYMS[stemmed] || DIRECTIONAL_SYNONYMS[normalized];
  if (directional) {
    const direct = [...new Set((directional.direct || []).map(localStem).filter((t) => t && t !== stemmed && t !== normalized))];
    const related = [...new Set((directional.related || []).map(localStem).filter((t) => t && t !== stemmed && t !== normalized))];
    return { direct, related };
  }

  if (!synonymIndex) synonymIndex = buildStaticIndex();
  const list = synonymIndex.get(stemmed) || synonymIndex.get(normalized) || [];
  const related = [...new Set(list.map(normalizeSynonymTerm).filter((t) => t && t !== normalized && t !== stemmed))];
  return { direct: [], related };
};

/**
 * Synchronous synonym expansion using exact token/phrase lookup only.
 * @param {string} query
 * @returns {string[]}
 */
export const expandSynonymsSync = (query = "") => {
  const { normalized, units } = getExactQueryUnits(query);
  if (!normalized) return [];

  if (!synonymIndex) synonymIndex = buildStaticIndex();

  const expanded = new Set([normalized]);
  for (const unit of units) {
    const matched = synonymIndex.get(unit);
    if (matched) {
      matched.forEach((t) => expanded.add(t));
    }
  }

  return Array.from(expanded);
};

/**
 * Expand query with synonym terms (merges dynamic active DB/store synonyms + static curated synonyms).
 * Never uses substring matching.
 * @param {string} query
 * @returns {Promise<string[]>}
 */
export const expandSynonyms = async (query = "") => {
  const staticExpanded = expandSynonymsSync(query);
  const expanded = new Set(staticExpanded);

  try {
    const dynamicResult = await dynamicExpandSynonyms(query);
    if (Array.isArray(dynamicResult) && dynamicResult.length > 0) {
      for (const term of dynamicResult) {
        const clean = normalizeSynonymTerm(term);
        if (clean) expanded.add(clean);
      }
    }
  } catch (error) {
    console.warn("Dynamic synonym expansion failed, using static fallback:", error.message);
  }

  return Array.from(expanded);
};

/**
 * Resolve synonym-matched label for display (exact unit match only).
 * @param {string} query
 * @returns {string|null}
 */
export const getSynonymMatchSync = (query = "") => {
  const { normalized, units } = getExactQueryUnits(query);
  if (!normalized) return null;
  if (!synonymIndex) synonymIndex = buildStaticIndex();

  if (synonymIndex.has(normalized)) return normalized;
  for (const unit of units) {
    if (synonymIndex.has(unit)) return unit;
  }
  return null;
};

/**
 * Resolve synonym-matched label for display (dynamic + static, exact match only).
 * @param {string} query
 * @returns {Promise<string|null>}
 */
export const getSynonymMatch = async (query = "") => {
  try {
    const dynamicResult = await dynamicGetSynonymMatch(query);
    if (dynamicResult) return dynamicResult;
  } catch (error) {
    console.warn("Dynamic synonym match failed, using static fallback:", error.message);
  }
  return getSynonymMatchSync(query);
};

export default {
  SYNONYM_GROUPS,
  getSynonymsForTerm,
  expandSynonyms,
  getSynonymMatch,
  expandSynonymsSync,
  getSynonymMatchSync,
};
