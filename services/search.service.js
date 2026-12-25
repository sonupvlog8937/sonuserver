import ProductModel from "../models/product.modal.js";
import GroceryProductModel from "../models/groceryProduct.model.js";
import RestaurantItemModel from "../models/restaurantItem.model.js";
import GroceryShopModel from "../models/groceryShop.model.js";
import RestaurantModel from "../models/restaurant.model.js";
import CategoryModel from "../models/category.modal.js";
import GoMarketCategoryModel from "../models/goMarketCategory.model.js";
import {
  normalizeSearchText,
  canonicalizeSearchText,
  stemToken,
  sanitizeSearchQuery,
  buildWordBoundaryRegex,
  getDynamicStopWords,
  getMeaningfulTokens,
  getExpandedSearchTerms,
  parseSearchQuery,
  indexProductForSearch,
  buildSynonymMapForQuery,
  evaluateProductMatch,
  scoreSearchItem,
  getSpellCorrection,
  highlightSearchText,
  paginateResults,
  MATCH_TIER_RANK,
} from "../utils/searchEngine.js";
import { getActiveSynonyms as getDynamicActiveSynonyms } from "./searchSynonym.service.js";
import { rankSuggestions } from "../utils/searchSuggest.js";
import { cacheGet, cacheSet, cacheClearAll, buildCacheKey } from "../utils/searchCache.js";
import topSearchRepository from "../repositories/topSearch.repository.js";

const GROCERY_FIELDS = [
  "name", "title", "description", "keywords", "tags",
  "searchKeywords", "seoDescription", "attributes", "productType",
];

const RESTAURANT_ITEM_FIELDS = [
  "itemName", "title", "description", "keywords", "tags",
  "searchKeywords", "seoDescription", "attributes", "productType",
];

const PRODUCT_INDEX_FIELDS =
  "name title brand catName catId subCat subCatId thirdsubCat thirdsubCatId productType keywords tags searchKeywords attributes specifications colorOptions size productWeight productRam description seoDescription price oldPrice discount rating numReviews countInStock sale isFeatured isSponsored createdAt";

const PRODUCT_DISPLAY_FIELDS =
  "name brand coverImage images bannerimages price oldPrice discount badge colorOptions catName catId subCat subCatId thirdsubCat thirdsubCatId productType size productWeight productRam rating numReviews countInStock sale isFeatured isSponsored title searchKeywords createdAt";

// ─── Cached pre-tokenized catalog index for fast, precision-first search ───
let _catalogIndex = null;
let _catalogIndexExp = 0;
const CATALOG_INDEX_TTL = 3 * 60 * 1000;

/**
 * Immediately clear catalog index + search response cache (call after product CRUD).
 */
export const invalidateCatalogIndex = () => {
  _catalogIndex = null;
  _catalogIndexExp = 0;
  cacheClearAll();
};

async function getCatalogIndex() {
  if (_catalogIndex && Date.now() < _catalogIndexExp) {
    return _catalogIndex;
  }

  const [prods, cats] = await Promise.all([
    ProductModel.find({}).select(PRODUCT_INDEX_FIELDS).lean(),
    CategoryModel.find({}).select("name images").lean(),
  ]);

  const freqMap = new Map();
  const stemmedVocab = new Set();
  const phraseSet = new Set();
  const categoryIdMap = new Map();
  const categoryNames = [];
  const brandSet = new Set();
  const indexedProducts = [];

  const addWords = (text) => {
    const canon = canonicalizeSearchText(text);
    if (!canon) return;
    for (const w of canon.split(/\s+/)) {
      if (w.length > 1) {
        freqMap.set(w, (freqMap.get(w) || 0) + 1);
        const st = stemToken(w);
        if (st) stemmedVocab.add(st);
      }
    }
  };

  for (const c of cats) {
    if (c?.name) {
      const cleanName = c.name.trim();
      categoryNames.push(cleanName);
      phraseSet.add(cleanName);
      categoryIdMap.set(cleanName.toLowerCase(), { _id: c._id, name: cleanName, image: c.images?.[0] || "" });
      addWords(cleanName);
    }
  }

  for (const p of prods) {
    const indexed = indexProductForSearch(p);
    indexedProducts.push(indexed);

    // Vocabulary comes strictly from core searchable fields (Tier A + B + C), not noisy descriptions
    for (const w of indexed.allCoreWords) {
      if (w.length > 1) {
        freqMap.set(w, (freqMap.get(w) || 0) + 1);
      }
    }
    for (const st of indexed.allCoreStems) {
      if (st) stemmedVocab.add(st);
    }

    if (p.brand) {
      const cleanBrand = String(p.brand).trim();
      brandSet.add(cleanBrand);
      phraseSet.add(cleanBrand);
    }
    if (p.catName) phraseSet.add(String(p.catName).trim());
    if (p.subCat) phraseSet.add(String(p.subCat).trim());
    if (p.thirdsubCat) phraseSet.add(String(p.thirdsubCat).trim());
    if (p.productType) phraseSet.add(String(p.productType).trim());
    if (Array.isArray(p.keywords)) {
      p.keywords.slice(0, 6).forEach((k) => {
        const clean = String(k || "").trim();
        if (clean.length >= 2 && clean.length <= 36) phraseSet.add(clean);
      });
    }
  }

  _catalogIndex = {
    indexedProducts,
    vocabulary: Array.from(freqMap.keys()),
    stemmedVocab,
    freqMap,
    phrases: Array.from(phraseSet).filter(Boolean),
    categoryNames,
    categoryIdMap,
    brandNames: Array.from(brandSet).filter(Boolean),
  };
  _catalogIndexExp = Date.now() + CATALOG_INDEX_TTL;
  return _catalogIndex;
}

const buildWordBoundaryQuery = (terms, fields) => {
  const orConditions = [];
  for (const term of terms) {
    const regex = buildWordBoundaryRegex(term);
    if (!regex) continue;
    for (const field of fields) {
      orConditions.push({ [field]: regex });
    }
  }
  return orConditions.length ? { $or: orConditions } : {};
};

const loadDynamicSynonymExtras = async (parsedQuery) => {
  const extras = {};
  for (const stem of parsedQuery.stems || []) {
    try {
      const dyn = await getDynamicActiveSynonyms(stem);
      if (dyn?.length) {
        extras[stem] = dyn.map((t) => stemToken(canonicalizeSearchText(t))).filter(Boolean);
      }
    } catch {
      // Ignore dynamic store errors; static curated synonyms remain active
    }
  }
  return extras;
};

const mapProduct = (item, query, meta = {}) => {
  const coverImage = typeof item.coverImage === "string" ? item.coverImage.trim() : "";

  return {
    _id: item._id,
    name: item.name,
    highlightedName: highlightSearchText(item.name, query),
    brand: item.brand,
    highlightedBrand: highlightSearchText(item.brand, query),
    price: item.price,
    oldPrice: item.oldPrice,
    discount: item.discount,
    badge: item.badge || "",
    coverImage,
    colorOptions: item.colorOptions || [],
    image: coverImage || item.images?.[0] || item.bannerimages?.[0] || "",
    images: item.images || [],
    category: item.catName || item.subCat || "",
    catName: item.catName || "",
    catId: item.catId || "",
    subCat: item.subCat || "",
    subCatId: item.subCatId || "",
    thirdsubCat: item.thirdsubCat || "",
    thirdsubCatId: item.thirdsubCatId || "",
    productType: item.productType || "",
    size: item.size || [],
    productWeight: item.productWeight || [],
    productRam: item.productRam || [],
    rating: item.rating || 0,
    numReviews: item.numReviews || 0,
    countInStock: item.countInStock || 0,
    sale: item.sale || 0,
    isFeatured: item.isFeatured || false,
    isSponsored: item.isSponsored || false,
    createdAt: item.createdAt || null,
    source: "product",
    matchTier: meta.matchTier || "direct",
    score: meta.score || 0,
  };
};

const mapGroceryProduct = (item, query, terms, shopMap = {}) => {
  const shop = shopMap[String(item.shopId)] || {};
  const score = scoreSearchItem({
    query,
    terms,
    name: item.name,
    brand: shop.shopName || "",
    category: "",
    fields: [item.title, item.keywords, item.tags, item.searchKeywords],
    isPopular: Number(item.soldCount || 0) > 5,
    isTrending: Boolean(item.isFeatured),
  });

  return {
    _id: item._id,
    name: item.name,
    highlightedName: highlightSearchText(item.name, query),
    brand: shop.shopName || "",
    price: item.price,
    oldPrice: item.discountPrice || item.price,
    discount: item.discountPrice ? Math.round(((item.price - item.discountPrice) / item.price) * 100) : 0,
    image: item.image || item.images?.[0] || "",
    shopId: item.shopId,
    shopName: shop.shopName || "",
    shopType: shop.shopType || "grocery",
    stock: item.stock || 0,
    countInStock: item.stock || 0,
    soldCount: item.soldCount || 0,
    sale: item.soldCount || 0,
    isFeatured: item.isFeatured || false,
    source: "grocery",
    matchTier: score >= 500 ? "direct" : "synonym",
    score,
  };
};

const mapRestaurantItem = (item, query, terms, restaurantMap = {}) => {
  const restaurant = restaurantMap[String(item.restaurantId)] || {};
  const score = scoreSearchItem({
    query,
    terms,
    name: item.itemName,
    brand: restaurant.restaurantName || "",
    fields: [item.title, item.keywords, item.tags],
    isPopular: Number(item.soldCount || 0) > 5,
    isTrending: Boolean(item.isFeatured),
  });

  return {
    _id: item._id,
    name: item.itemName,
    highlightedName: highlightSearchText(item.itemName, query),
    brand: restaurant.restaurantName || "",
    price: item.price,
    oldPrice: item.discountPrice || item.price,
    image: item.image || item.images?.[0] || "",
    restaurantId: item.restaurantId,
    restaurantName: restaurant.restaurantName || "",
    isAvailable: item.isAvailable !== false,
    countInStock: item.isAvailable !== false ? 1 : 0,
    soldCount: item.soldCount || 0,
    sale: item.soldCount || 0,
    source: "restaurant",
    matchTier: score >= 500 ? "direct" : "synonym",
    score,
  };
};

const applyIndexedProductFilters = (entries, filters = {}, parsedIntent = {}) => {
  let result = entries;
  const {
    brands,
    catId,
    subCatId,
    thirdsubCatId,
    sizes,
    productTypes,
    colors,
    weights,
    ramOptions,
    priceRanges,
    minDiscount,
    minRating,
    inStock,
    stockStatus,
    saleOnly,
  } = filters;

  const effectiveMinPrice =
    filters.minPrice != null ? Number(filters.minPrice) : parsedIntent?.priceIntent?.minPrice ?? null;
  const effectiveMaxPrice =
    filters.maxPrice != null ? Number(filters.maxPrice) : parsedIntent?.priceIntent?.maxPrice ?? null;
  const effectiveSaleOnly = saleOnly === true || (saleOnly == null && Boolean(parsedIntent?.saleIntent));

  if (brands?.length) {
    const brandSet = new Set(brands.map((b) => String(b).toLowerCase()));
    result = result.filter((e) => brandSet.has(String(e.doc.brand || "").toLowerCase()));
  }
  if (catId?.length) {
    const set = new Set(catId.map(String));
    result = result.filter((e) => set.has(String(e.doc.catId || "")));
  }
  if (subCatId?.length) {
    const set = new Set(subCatId.map(String));
    result = result.filter((e) => set.has(String(e.doc.subCatId || "")));
  }
  if (thirdsubCatId?.length) {
    const set = new Set(thirdsubCatId.map(String));
    result = result.filter((e) => set.has(String(e.doc.thirdsubCatId || "")));
  }
  if (sizes?.length) {
    const set = new Set(sizes.map((s) => String(s).toLowerCase()));
    result = result.filter((e) =>
      (e.doc.size || []).some((s) => set.has(String(s).toLowerCase())),
    );
  }
  if (productTypes?.length) {
    const set = new Set(productTypes.map((t) => String(t).toLowerCase()));
    result = result.filter((e) => {
      const vals = [e.doc.productType, e.doc.thirdsubCat, e.doc.subCat, e.doc.catName]
        .filter(Boolean)
        .map((v) => String(v).toLowerCase());
      return vals.some((v) => set.has(v));
    });
  }
  if (colors?.length) {
    const set = new Set(colors.map((c) => String(c).toLowerCase()));
    result = result.filter((e) =>
      (e.doc.colorNames || []).some((c) => set.has(String(c).toLowerCase())),
    );
  }
  if (weights?.length) {
    const set = new Set(weights.map((w) => String(w).toLowerCase()));
    result = result.filter((e) =>
      (e.doc.productWeight || []).some((w) => set.has(String(w).toLowerCase())),
    );
  }
  if (ramOptions?.length) {
    const set = new Set(ramOptions.map((r) => String(r).toLowerCase()));
    result = result.filter((e) =>
      (e.doc.productRam || []).some((r) => set.has(String(r).toLowerCase())),
    );
  }
  if (priceRanges?.length) {
    const ranges = priceRanges
      .map((r) => {
        const [mn, mx] = String(r).split("-").map(Number);
        return Number.isFinite(mn) && Number.isFinite(mx) ? [mn, mx] : null;
      })
      .filter(Boolean);
    if (ranges.length) {
      result = result.filter((e) => ranges.some(([mn, mx]) => e.doc.price >= mn && e.doc.price <= mx));
    }
  }
  if (effectiveMinPrice != null) {
    result = result.filter((e) => e.doc.price >= effectiveMinPrice);
  }
  if (effectiveMaxPrice != null) {
    result = result.filter((e) => e.doc.price <= effectiveMaxPrice);
  }
  if (minDiscount != null && Number(minDiscount) > 0) {
    result = result.filter((e) => e.doc.discount >= Number(minDiscount));
  }
  if (effectiveSaleOnly) {
    result = result.filter((e) => e.doc.discount > 0);
  }
  if (minRating != null && Number(minRating) > 0) {
    result = result.filter((e) => e.doc.rating >= Number(minRating));
  }
  if (inStock === true || stockStatus === "inStock") {
    result = result.filter((e) => e.doc.countInStock > 0);
  } else if (stockStatus === "outOfStock") {
    result = result.filter((e) => e.doc.countInStock <= 0);
  }

  return result;
};

const applyLegacyItemFilters = (items, filters = {}, parsedIntent = {}) => {
  let result = [...items];
  const { brands, minDiscount, minRating, inStock, stockStatus, saleOnly, shopId } = filters;
  const effectiveMinPrice =
    filters.minPrice != null ? Number(filters.minPrice) : parsedIntent?.priceIntent?.minPrice ?? null;
  const effectiveMaxPrice =
    filters.maxPrice != null ? Number(filters.maxPrice) : parsedIntent?.priceIntent?.maxPrice ?? null;

  if (brands?.length) {
    const set = new Set(brands.map((b) => String(b).toLowerCase()));
    result = result.filter((p) => set.has(String(p.brand || "").toLowerCase()));
  }
  if (effectiveMinPrice != null) result = result.filter((p) => Number(p.price) >= effectiveMinPrice);
  if (effectiveMaxPrice != null) result = result.filter((p) => Number(p.price) <= effectiveMaxPrice);
  if (minDiscount != null) result = result.filter((p) => Number(p.discount || 0) >= Number(minDiscount));
  if (saleOnly) result = result.filter((p) => Number(p.discount || 0) > 0);
  if (minRating != null) result = result.filter((p) => Number(p.rating || 0) >= Number(minRating));
  if (inStock === true || stockStatus === "inStock") {
    result = result.filter((p) => Number(p.countInStock || p.stock || 0) > 0);
  } else if (stockStatus === "outOfStock") {
    result = result.filter((p) => Number(p.countInStock || p.stock || 0) <= 0);
  }
  if (shopId) result = result.filter((p) => String(p.shopId) === String(shopId));

  return result;
};

/**
 * Relevance-first comparator:
 * 1) matchTierRank (exact > direct > synonym > fuzzy)
 * 2) sponsored boost ONLY within exact/direct tiers (never lifts weak synonym/fuzzy above exact!)
 * 3) relevance score desc
 * 4) rating desc, sale desc
 */
const compareByRelevance = (a, b) => {
  const tierA = MATCH_TIER_RANK[a.matchTier] ?? 0;
  const tierB = MATCH_TIER_RANK[b.matchTier] ?? 0;
  if (tierB !== tierA) return tierB - tierA;

  // Sponsored boost only within strong tiers (exact or direct)
  if (tierA >= MATCH_TIER_RANK.direct) {
    const sA = a.doc ? a.doc.isSponsored : a.isSponsored;
    const sB = b.doc ? b.doc.isSponsored : b.isSponsored;
    if (Boolean(sB) !== Boolean(sA)) return Number(Boolean(sB)) - Number(Boolean(sA));
  }

  if ((b.score || 0) !== (a.score || 0)) return (b.score || 0) - (a.score || 0);

  const rA = Number(a.doc ? a.doc.rating : a.rating || 0);
  const rB = Number(b.doc ? b.doc.rating : b.rating || 0);
  if (rB !== rA) return rB - rA;

  const salA = Number(a.doc ? a.doc.sale : a.sale || a.soldCount || 0);
  const salB = Number(b.doc ? b.doc.sale : b.sale || b.soldCount || 0);
  return salB - salA;
};

const sortMatchedEntries = (entries, sortBy = "relevance") => {
  const sorted = [...entries];
  const getVal = (entry, field) => (entry.doc ? entry.doc[field] : entry[field]);

  switch (sortBy) {
    case "priceAsc":
      return sorted.sort((a, b) => Number(getVal(a, "price") || 0) - Number(getVal(b, "price") || 0) || compareByRelevance(a, b));
    case "priceDesc":
      return sorted.sort((a, b) => Number(getVal(b, "price") || 0) - Number(getVal(a, "price") || 0) || compareByRelevance(a, b));
    case "rating":
      return sorted.sort((a, b) => Number(getVal(b, "rating") || 0) - Number(getVal(a, "rating") || 0) || compareByRelevance(a, b));
    case "popular":
    case "bestseller":
      return sorted.sort(
        (a, b) =>
          Number(getVal(b, "sale") || getVal(b, "soldCount") || 0) -
            Number(getVal(a, "sale") || getVal(a, "soldCount") || 0) ||
          Number(getVal(b, "rating") || 0) - Number(getVal(a, "rating") || 0) ||
          compareByRelevance(a, b),
      );
    case "latest":
      return sorted.sort(
        (a, b) =>
          new Date(getVal(b, "createdAt") || 0).getTime() -
            new Date(getVal(a, "createdAt") || 0).getTime() ||
          compareByRelevance(a, b),
      );
    case "nameAsc":
      return sorted.sort((a, b) =>
        String(getVal(a, "name") || "").localeCompare(String(getVal(b, "name") || "")),
      );
    case "nameDesc":
      return sorted.sort((a, b) =>
        String(getVal(b, "name") || "").localeCompare(String(getVal(a, "name") || "")),
      );
    case "relevance":
    default:
      return sorted.sort(compareByRelevance);
  }
};

/**
 * Check if `candidate` is meaningfully different from `original` (ignores singular/plural stem twins).
 */
const isMeaningfulCorrection = (original = "", candidate = "") => {
  if (!candidate || !original) return false;
  const origClean = canonicalizeSearchText(original);
  const candClean = canonicalizeSearchText(candidate);
  if (!candClean || candClean === origClean) return false;
  const origStems = origClean.split(/\s+/).map(stemToken).join(" ");
  const candStems = candClean.split(/\s+/).map(stemToken).join(" ");
  return origStems !== candStems;
};

/**
 * Run tiered precision matching across pre-indexed catalog products.
 */
const runPrecisionMatch = (indexedProducts, parsedQuery, synonymMap, options = {}) => {
  const matches = [];
  for (const doc of indexedProducts) {
    const res = evaluateProductMatch(doc, parsedQuery, synonymMap, options);
    if (res.matched) {
      matches.push({ doc, ...res });
    }
  }
  return matches;
};

/**
 * Character 3-gram overlap similarity (catches heavy typos like "shrt", "tshrt", "jeens", "jcket", transpositions).
 */
const buildCharTrigrams = (text = "") => {
  const clean = canonicalizeSearchText(text).replace(/\s+/g, " ");
  const padded = clean.length >= 2 ? ` ${clean} ` : clean;
  const set = new Set();
  for (let i = 0; i <= padded.length - 3; i += 1) {
    set.add(padded.slice(i, i + 3));
  }
  return set;
};

const computeCharTrigramScore = (query = "", candidate = "") => {
  const qNorm = canonicalizeSearchText(query);
  const cNorm = canonicalizeSearchText(candidate);
  if (!qNorm || !cNorm) return 0;
  if (cNorm.includes(qNorm)) return 0.9;
  if (qNorm.length >= 3 && cNorm.split(/\s+/).some((w) => w.startsWith(qNorm.slice(0, 3)))) {
    return 0.45;
  }

  const qSet = buildCharTrigrams(qNorm);
  const cSet = buildCharTrigrams(cNorm);
  if (qSet.size === 0 || cSet.size === 0) return 0;

  let overlap = 0;
  for (const g of qSet) {
    if (cSet.has(g)) overlap += 1;
  }
  return overlap / Math.min(qSet.size, cSet.size);
};

/**
 * Find genuinely related marketplace products (same category/subCat/type/brand when matches exist,
 * or trigram/substring similarity fallback when a query is misspelled/wrong/unmatched).
 */
const findRelatedIndexedProducts = (
  catalog,
  matchedEntries = [],
  excludeIds = new Set(),
  cleanQuery = "",
  effectiveQuery = "",
  limit = 8,
) => {
  const pool = catalog?.indexedProducts || [];
  if (!pool.length) return [];

  const qTarget = canonicalizeSearchText(effectiveQuery || cleanQuery);

  // Case 1: Primary search had matches → pick related items by dominant subCat/productType/cat/brand
  if (matchedEntries.length > 0) {
    const catFreq = new Map();
    const subCatFreq = new Map();
    const typeFreq = new Map();
    const brandFreq = new Map();

    for (const entry of matchedEntries.slice(0, 20)) {
      const d = entry.doc;
      if (d.catId) catFreq.set(String(d.catId), (catFreq.get(String(d.catId)) || 0) + 1);
      if (d.subCatId) subCatFreq.set(String(d.subCatId), (subCatFreq.get(String(d.subCatId)) || 0) + 1);
      if (d.productType) typeFreq.set(String(d.productType).toLowerCase(), (typeFreq.get(String(d.productType).toLowerCase()) || 0) + 1);
      if (d.brand) brandFreq.set(String(d.brand).toLowerCase(), (brandFreq.get(String(d.brand).toLowerCase()) || 0) + 1);
    }

    const scored = [];
    for (const d of pool) {
      const id = String(d._id);
      if (excludeIds.has(id)) continue;

      let s = 0;
      if (d.subCatId && subCatFreq.has(String(d.subCatId))) s += 40;
      if (d.productType && typeFreq.has(String(d.productType).toLowerCase())) s += 35;
      if (d.catId && catFreq.has(String(d.catId))) s += 25;
      if (d.brand && brandFreq.has(String(d.brand).toLowerCase())) s += 20;

      if (s === 0) continue;
      if (Number(d.countInStock || 0) > 0) s += 25;
      s += Math.min(Number(d.rating || 0) * 3, 15);
      s += Math.min(Number(d.sale || 0) * 0.1, 10);
      scored.push({ doc: d, score: s, matchTier: "related" });
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit);
  }

  // Case 2: Primary search had 0 matches → fuzzy trigram + partial substring similarity
  const qTokens = qTarget.split(/\s+/).filter((t) => t.length >= 2);
  const scoredSim = [];
  for (const d of pool) {
    const id = String(d._id);
    if (excludeIds.has(id)) continue;

    const hay = `${d.name} ${d.brand} ${d.catName} ${d.subCat} ${d.productType} ${(d.allCoreWords || []).slice(0, 12).join(" ")}`;
    let sim = computeCharTrigramScore(qTarget, hay);

    if (qTokens.length > 1) {
      let bestTok = 0;
      for (const tok of qTokens) {
        const tokSim = computeCharTrigramScore(tok, hay);
        if (tokSim > bestTok) bestTok = tokSim;
      }
      sim = Math.max(sim, bestTok * 0.85);
    }

    if (sim >= 0.16) {
      const score = sim * 100 + (Number(d.countInStock || 0) > 0 ? 25 : -40) + Math.min(Number(d.rating || 0) * 2, 10);
      scoredSim.push({ doc: d, score, sim, matchTier: "fuzzy" });
    }
  }

  scoredSim.sort((a, b) => b.score - a.score);
  if (scoredSim.length > 0) {
    return scoredSim.slice(0, limit);
  }

  // Case 3: Totally unmatched gibberish → return highest-rated in-stock picks strictly in `related`
  const popular = pool
    .filter((d) => !excludeIds.has(String(d._id)) && Number(d.countInStock || 0) > 0)
    .map((d) => ({
      doc: d,
      score: Number(d.rating || 0) * 10 + Number(d.sale || 0) * 0.2 + (d.isFeatured ? 15 : 0),
      matchTier: "popular",
    }))
    .sort((a, b) => b.score - a.score);

  return popular.slice(0, limit);
};

/**
 * Compute dynamic sidebar facet options from matched indexed entries.
 */
const buildFilterOptionsFromEntries = (entries = []) => {
  const brands = new Set();
  const categories = new Set();
  const sizes = new Set();
  const productTypes = new Set();
  const colors = new Set();
  const weights = new Set();
  const ramOptions = new Set();
  let minPrice = Infinity;
  let maxPrice = 0;

  for (const entry of entries) {
    const d = entry.doc;
    if (d.brand) brands.add(d.brand.trim());
    if (d.catName) categories.add(d.catName.trim());
    if (d.productType) productTypes.add(d.productType.trim());
    else if (d.thirdsubCat) productTypes.add(d.thirdsubCat.trim());
    else if (d.subCat) productTypes.add(d.subCat.trim());

    (d.size || []).forEach((s) => s && sizes.add(String(s).trim()));
    (d.colorNames || []).forEach((c) => c && colors.add(String(c).trim()));
    (d.productWeight || []).forEach((w) => w && weights.add(String(w).trim()));
    (d.productRam || []).forEach((r) => r && ramOptions.add(String(r).trim()));

    if (d.price > 0) {
      if (d.price < minPrice) minPrice = d.price;
      if (d.price > maxPrice) maxPrice = d.price;
    }
  }

  return {
    brands: Array.from(brands).slice(0, 40),
    categories: Array.from(categories).slice(0, 25),
    sizes: Array.from(sizes).slice(0, 30),
    productTypes: Array.from(productTypes).slice(0, 30),
    colors: Array.from(colors).slice(0, 30),
    weights: Array.from(weights).slice(0, 25),
    ramOptions: Array.from(ramOptions).slice(0, 20),
    priceRange: {
      min: Number.isFinite(minPrice) ? minPrice : 0,
      max: maxPrice || 0,
    },
  };
};

/**
 * Unified intelligent precision-first search across catalogs.
 */
export const executeSearch = async ({
  query = "",
  page = 1,
  limit = 20,
  scope = "all",
  filters = {},
  sortBy = "relevance",
} = {}) => {
  try {
    const cleanQuery = sanitizeSearchQuery(query);
    if (!cleanQuery) {
      return buildEmptyResponse();
    }

    const cacheKey = buildCacheKey(
      "search_v2",
      cleanQuery,
      scope,
      page,
      limit,
      JSON.stringify(filters),
      sortBy,
    );
    const cached = cacheGet(cacheKey);
    if (cached) return cached;

    const normalizedQuery = normalizeSearchText(cleanQuery);
    const [catalog, stopWords] = await Promise.all([getCatalogIndex(), getDynamicStopWords()]);
    const parsedQuery = parseSearchQuery(cleanQuery, stopWords);
    const dynamicExtras = await loadDynamicSynonymExtras(parsedQuery);
    const synonymMap = buildSynonymMapForQuery(parsedQuery, dynamicExtras);

    const parsedIntent = {
      minPrice: parsedQuery.priceIntent.minPrice,
      maxPrice: parsedQuery.priceIntent.maxPrice,
      priceLabel: parsedQuery.priceIntent.priceLabel,
      genderIntent: parsedQuery.genderIntent,
      saleIntent: parsedQuery.saleIntent,
      keywordQuery: parsedQuery.keywordQuery,
    };

    let didYouMean = null;
    let effectiveQuery = parsedQuery.keywordQuery || cleanQuery;
    let isAutoCorrected = false;
    let effectiveParsedQuery = parsedQuery;

    // ── PRODUCTS SCOPE (precision in-memory tiered index) ──
    let baseProductMatches = [];
    let filteredProductMatches = [];
    let filterOptions = {
      brands: [],
      categories: [],
      sizes: [],
      productTypes: [],
      colors: [],
      weights: [],
      ramOptions: [],
      priceRange: { min: 0, max: 0 },
    };

    if (scope === "all" || scope === "products") {
      if (parsedQuery.tokenPairs.length > 0) {
        // Pass 1: Strict precision match (head nouns + modifiers)
        baseProductMatches = runPrecisionMatch(catalog.indexedProducts, parsedQuery, synonymMap, {
          allowPrefixOnLastToken: false,
          allowFuzzy: false,
          relaxModifiers: false,
        });

        // Pass 1b: Relax modifiers ONLY if Pass 1 had 0 hits and query has head + modifiers
        if (
          baseProductMatches.length === 0 &&
          parsedQuery.tokenPairs.length >= 2 &&
          parsedQuery.modifierStems.length > 0
        ) {
          baseProductMatches = runPrecisionMatch(catalog.indexedProducts, parsedQuery, synonymMap, {
            allowPrefixOnLastToken: false,
            allowFuzzy: false,
            relaxModifiers: true,
          });
        }

        // Compute spell correction against catalog vocabulary (stem-aware!)
        const rawCorrection = getSpellCorrection(
          parsedQuery.keywordQuery,
          catalog.vocabulary,
          catalog.freqMap,
          catalog.stemmedVocab,
        );
        if (isMeaningfulCorrection(parsedQuery.keywordQuery, rawCorrection)) {
          didYouMean = rawCorrection;
        }

        // Pass 2: Auto spell-correction re-run ONLY when Pass 1/1b found 0 results
        if (baseProductMatches.length === 0 && didYouMean) {
          const correctedParsed = parseSearchQuery(didYouMean, stopWords);
          const correctedDynExtras = await loadDynamicSynonymExtras(correctedParsed);
          const correctedSynMap = buildSynonymMapForQuery(correctedParsed, correctedDynExtras);
          const correctedMatches = runPrecisionMatch(
            catalog.indexedProducts,
            correctedParsed,
            correctedSynMap,
            { allowPrefixOnLastToken: false, allowFuzzy: false, relaxModifiers: false },
          );
          if (correctedMatches.length > 0) {
            baseProductMatches = correctedMatches;
            effectiveQuery = didYouMean;
            effectiveParsedQuery = correctedParsed;
            isAutoCorrected = true;
          }
        }

        // Pass 3: Controlled fuzzy fallback (Tier A/B/C only) ONLY if Pass 1 & 2 found 0 results
        if (baseProductMatches.length === 0) {
          baseProductMatches = runPrecisionMatch(catalog.indexedProducts, parsedQuery, synonymMap, {
            allowPrefixOnLastToken: false,
            allowFuzzy: true,
            relaxModifiers: true,
          });
        }
      } else if (parsedQuery.priceIntent.minPrice !== null || parsedQuery.priceIntent.maxPrice !== null || parsedQuery.saleIntent) {
        // Pure price/sale query like "under 500"
        baseProductMatches = catalog.indexedProducts.map((doc) => ({
          doc,
          matched: true,
          score: 500 + (doc.countInStock > 0 ? 40 : -150),
          matchTier: "direct",
        }));
      }

      // Compute dynamic filter options from the full query-matched set
      filterOptions = buildFilterOptionsFromEntries(baseProductMatches);

      // Apply explicit sidebar filters + parsed price/sale intent
      filteredProductMatches = sortMatchedEntries(
        applyIndexedProductFilters(baseProductMatches, filters, parsedQuery),
        sortBy,
      );
    }

    // ── GROCERY / RESTAURANT SCOPES (word-boundary MongoDB queries) ──
    let legacyItems = [];
    const shopRegex = buildWordBoundaryRegex(effectiveQuery);
    const searchPromises = [];

    if (scope === "grocery") {
      const terms = await getExpandedSearchTerms(effectiveQuery);
      const qObj = buildWordBoundaryQuery(terms, GROCERY_FIELDS);
      searchPromises.push(Object.keys(qObj).length ? GroceryProductModel.find(qObj).limit(200).lean() : Promise.resolve([]));
    } else {
      searchPromises.push(Promise.resolve([]));
    }

    if (scope === "restaurant") {
      const terms = await getExpandedSearchTerms(effectiveQuery);
      const qObj = buildWordBoundaryQuery(terms, RESTAURANT_ITEM_FIELDS);
      searchPromises.push(Object.keys(qObj).length ? RestaurantItemModel.find(qObj).limit(200).lean() : Promise.resolve([]));
    } else {
      searchPromises.push(Promise.resolve([]));
    }

    searchPromises.push(
      shopRegex && scope !== "products" && scope !== "all"
        ? GoMarketCategoryModel.find({ name: shopRegex, status: "active" }).limit(10).lean()
        : Promise.resolve([]),
    );
    searchPromises.push(
      shopRegex && scope !== "products" && scope !== "all"
        ? GroceryShopModel.find({ shopName: shopRegex }).limit(10).lean()
        : Promise.resolve([]),
    );
    searchPromises.push(
      shopRegex && scope !== "products" && scope !== "all"
        ? RestaurantModel.find({ restaurantName: shopRegex }).limit(10).lean()
        : Promise.resolve([]),
    );

    const [rawGrocery, rawRestaurantItems, goMarketCategories, groceryShops, restaurants] =
      await Promise.all(searchPromises);

    if (rawGrocery.length || rawRestaurantItems.length) {
      const shopIds = [...new Set(rawGrocery.map((g) => String(g.shopId)).filter(Boolean))];
      const restaurantIds = [...new Set(rawRestaurantItems.map((r) => String(r.restaurantId)).filter(Boolean))];
      const [shops, restaurantDocs] = await Promise.all([
        shopIds.length ? GroceryShopModel.find({ _id: { $in: shopIds } }).lean() : [],
        restaurantIds.length ? RestaurantModel.find({ _id: { $in: restaurantIds } }).lean() : [],
      ]);
      const shopMap = Object.fromEntries(shops.map((s) => [String(s._id), s]));
      const restaurantMap = Object.fromEntries(restaurantDocs.map((r) => [String(r._id), r]));
      const expandedTerms = await getExpandedSearchTerms(effectiveQuery);

      legacyItems = sortMatchedEntries(
        applyLegacyItemFilters(
          [
            ...rawGrocery.map((g) => mapGroceryProduct(g, effectiveQuery, expandedTerms, shopMap)),
            ...rawRestaurantItems.map((r) => mapRestaurantItem(r, effectiveQuery, expandedTerms, restaurantMap)),
          ],
          filters,
          parsedQuery,
        ),
        sortBy,
      );
    }

    // ── PAGINATE FIRST, THEN HYDRATE FULL DOCS ONLY FOR CURRENT PAGE ──
    let products = [];
    let totalProducts = 0;
    let totalPages = 1;
    const safePage = Math.max(1, parseInt(page, 10) || 1);
    const safeLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));

    if (scope === "all" || scope === "products") {
      const paginatedEntries = paginateResults(filteredProductMatches, safePage, safeLimit);
      totalProducts = paginatedEntries.total;
      totalPages = paginatedEntries.totalPages;

      if (paginatedEntries.items.length > 0) {
        const pageIds = paginatedEntries.items.map((e) => e.doc._id);
        const fullDocs = await ProductModel.find({ _id: { $in: pageIds } })
          .select(PRODUCT_DISPLAY_FIELDS)
          .lean();
        const docMap = new Map(fullDocs.map((d) => [String(d._id), d]));

        products = paginatedEntries.items
          .map((entry) => {
            const fullDoc = docMap.get(String(entry.doc._id));
            if (!fullDoc) return null;
            return mapProduct(fullDoc, effectiveQuery, {
              score: entry.score,
              matchTier: entry.matchTier,
            });
          })
          .filter(Boolean);
      }
    } else {
      const paginatedLegacy = paginateResults(legacyItems, safePage, safeLimit);
      products = paginatedLegacy.items;
      totalProducts = paginatedLegacy.total;
      totalPages = paginatedLegacy.totalPages;
    }

    // ── BRANDS, CATEGORIES, SHOPS (word-boundary matched) ──
    const lookupRegex = buildWordBoundaryRegex(effectiveQuery);
    const matchedBrands = lookupRegex
      ? catalog.brandNames.filter((b) => lookupRegex.test(b)).slice(0, 10)
      : [];
    const matchedCats = lookupRegex
      ? catalog.categoryNames
          .filter((name) => lookupRegex.test(name))
          .slice(0, 10)
          .map((name) => catalog.categoryIdMap.get(name.toLowerCase()))
          .filter(Boolean)
      : [];

    const brands = matchedBrands.map((name) => ({
      name,
      highlightedName: highlightSearchText(name, effectiveQuery),
      type: "brand",
    }));

    const categories = [
      ...matchedCats.map((c) => ({
        _id: c._id,
        name: c.name,
        highlightedName: highlightSearchText(c.name, effectiveQuery),
        image: c.image || "",
        type: "category",
        source: "legacy",
      })),
      ...(goMarketCategories || []).map((c) => ({
        _id: c._id,
        name: c.name,
        highlightedName: highlightSearchText(c.name, effectiveQuery),
        image: c.image || "",
        type: "category",
        categoryType: c.type,
        source: "goMarket",
      })),
    ];

    const shopsResult = [
      ...(groceryShops || []).map((s) => ({
        _id: s._id,
        name: s.shopName,
        highlightedName: highlightSearchText(s.shopName, effectiveQuery),
        logo: s.shopLogo || "",
        banner: s.shopBanner || "",
        shopType: s.shopType,
        rating: s.rating || 0,
        type: "shop",
        source: "grocery",
      })),
      ...(restaurants || []).map((r) => ({
        _id: r._id,
        name: r.restaurantName,
        highlightedName: highlightSearchText(r.restaurantName, effectiveQuery),
        logo: r.restaurantLogo || "",
        banner: r.restaurantBanner || "",
        rating: r.rating || 0,
        type: "shop",
        source: "restaurant",
      })),
    ];

    // ── RELEVANT SUGGESTIONS (derived strictly from matched catalog facets + tight phrase matches) ──
    const relatedPool = new Set();
    for (const b of filterOptions.brands.slice(0, 4)) relatedPool.add(`${b} ${effectiveQuery}`.trim());
    for (const t of filterOptions.productTypes.slice(0, 6)) relatedPool.add(t);
    for (const c of filterOptions.categories.slice(0, 5)) relatedPool.add(c);
    for (const b of brands.slice(0, 4)) relatedPool.add(b.name);

    const rankedPhraseSuggestions = rankSuggestions(
      effectiveQuery,
      [...relatedPool, ...catalog.phrases],
      { limit: 10, getLabel: (x) => x },
    ).filter((s) => canonicalizeSearchText(s) !== canonicalizeSearchText(cleanQuery));

    const suggestions =
      totalProducts > 0
        ? rankedPhraseSuggestions.slice(0, 8)
        : rankSuggestions(effectiveQuery, catalog.phrases, { limit: 8, getLabel: (x) => x });

    const trending = products
      .filter((p) => p.isFeatured || Number(p.sale || p.soldCount || 0) > 5)
      .slice(0, 10);

    // ── RELATED PRODUCTS (marketplace only — helps on both matches and misspelled/0-result searches) ──
    let related = [];
    if (scope === "all" || scope === "products") {
      const excludeIds = new Set(products.map((p) => String(p._id)));
      const relatedEntries = findRelatedIndexedProducts(
        catalog,
        filteredProductMatches,
        excludeIds,
        cleanQuery,
        effectiveQuery,
        8,
      );
      if (relatedEntries.length > 0) {
        const relIds = relatedEntries.map((e) => e.doc._id);
        const relDocs = await ProductModel.find({ _id: { $in: relIds } })
          .select(PRODUCT_DISPLAY_FIELDS)
          .lean();
        const relMap = new Map(relDocs.map((d) => [String(d._id), d]));
        related = relatedEntries
          .map((e) => {
            const doc = relMap.get(String(e.doc._id));
            return doc ? mapProduct(doc, effectiveQuery, { score: e.score, matchTier: e.matchTier }) : null;
          })
          .filter(Boolean);
      }
    }

    const response = {
      success: true,
      query: cleanQuery,
      normalizedQuery,
      effectiveQuery,
      correctedQuery: isAutoCorrected ? didYouMean : null,
      isAutoCorrected,
      didYouMean: isMeaningfulCorrection(cleanQuery, didYouMean) ? didYouMean : null,
      parsedIntent,
      suggestions,
      products,
      totalProducts,
      page: safePage,
      totalPages,
      categories,
      brands,
      shops: shopsResult,
      trending,
      related,
      popular: [],
      filterOptions,
      meta: {
        scope,
        expandedTerms: Array.from(synonymMap.values()).flatMap((s) => [...s.direct, ...s.related]).slice(0, 12),
        hasExactMatch: filteredProductMatches.some((e) => e.matchTier === "exact"),
        matchBreakdown: {
          exact: filteredProductMatches.filter((e) => e.matchTier === "exact").length,
          direct: filteredProductMatches.filter((e) => e.matchTier === "direct").length,
          synonym: filteredProductMatches.filter((e) => e.matchTier === "synonym").length,
          fuzzy: filteredProductMatches.filter((e) => e.matchTier === "fuzzy").length,
        },
      },
    };

    cacheSet(cacheKey, response, 30_000);
    return response;
  } catch (error) {
    console.error("❌ Error in executeSearch:", error);
    throw error;
  }
};

/**
 * Fast, precision-first autocomplete suggestions (debounce-friendly).
 */
export const executeSuggestions = async ({ query = "", limit = 10, scope = "all" } = {}) => {
  try {
    const cleanQuery = sanitizeSearchQuery(query);
    if (!cleanQuery || cleanQuery.length < 1) {
      return {
        success: true,
        suggestions: [],
        inCategorySuggestions: [],
        products: [],
        categories: [],
        brands: [],
        shops: [],
      };
    }

    const cacheKey = buildCacheKey("suggestions_v2", cleanQuery, limit, scope);
    const cached = cacheGet(cacheKey);
    if (cached) return cached;

    const [catalog, stopWords, topSearches] = await Promise.all([
      getCatalogIndex(),
      getDynamicStopWords(),
      topSearchRepository.getTop(10),
    ]);

    const parsedQuery = parseSearchQuery(cleanQuery, stopWords);
    const dynamicExtras = await loadDynamicSynonymExtras(parsedQuery);
    const synonymMap = buildSynonymMapForQuery(parsedQuery, dynamicExtras);

    const rawCorrection =
      parsedQuery.keywordQuery.length >= 3
        ? getSpellCorrection(
            parsedQuery.keywordQuery,
            catalog.vocabulary,
            catalog.freqMap,
            catalog.stemmedVocab,
          )
        : null;
    const didYouMean = isMeaningfulCorrection(parsedQuery.keywordQuery, rawCorrection)
      ? rawCorrection
      : null;

    let effectiveQuery = parsedQuery.keywordQuery || cleanQuery;
    let matchedEntries = [];

    if (scope === "all" || scope === "products") {
      matchedEntries = runPrecisionMatch(catalog.indexedProducts, parsedQuery, synonymMap, {
        allowPrefixOnLastToken: true,
        allowFuzzy: false,
        relaxModifiers: false,
      });

      if (matchedEntries.length === 0 && didYouMean) {
        const corrParsed = parseSearchQuery(didYouMean, stopWords);
        const corrExtras = await loadDynamicSynonymExtras(corrParsed);
        const corrSynMap = buildSynonymMapForQuery(corrParsed, corrExtras);
        const corrMatches = runPrecisionMatch(catalog.indexedProducts, corrParsed, corrSynMap, {
          allowPrefixOnLastToken: true,
          allowFuzzy: false,
          relaxModifiers: false,
        });
        if (corrMatches.length > 0) {
          matchedEntries = corrMatches;
          effectiveQuery = didYouMean;
        }
      }

      if (matchedEntries.length === 0 && cleanQuery.length >= 3) {
        matchedEntries = runPrecisionMatch(catalog.indexedProducts, parsedQuery, synonymMap, {
          allowPrefixOnLastToken: true,
          allowFuzzy: true,
          relaxModifiers: true,
        });
      }

      // Pass 4: Trigram / partial substring similarity fallback so misspelled typing always yields helpful suggestions
      if (matchedEntries.length === 0 && cleanQuery.length >= 2) {
        const trigramHits = [];
        for (const doc of catalog.indexedProducts) {
          const hay = `${doc.name} ${doc.brand} ${doc.catName} ${doc.subCat} ${doc.productType}`;
          const sim = computeCharTrigramScore(effectiveQuery || cleanQuery, hay);
          if (sim >= 0.18) {
            trigramHits.push({
              doc,
              score: sim * 100 + (Number(doc.countInStock || 0) > 0 ? 20 : -30),
              matchTier: "fuzzy",
            });
          }
        }
        trigramHits.sort((a, b) => b.score - a.score);
        matchedEntries = trigramHits.slice(0, 6);
      }

      matchedEntries.sort(compareByRelevance);
    }

    // Build top "query in Category" suggestions from actual matched products
    const catCountMap = new Map();
    for (const entry of matchedEntries.slice(0, 60)) {
      const cname = entry.doc.catName?.trim();
      const cid = entry.doc.catId ? String(entry.doc.catId) : "";
      if (!cname) continue;
      const key = cname.toLowerCase();
      const prev = catCountMap.get(key) || { catName: cname, catId: cid, count: 0 };
      prev.count += 1;
      catCountMap.set(key, prev);
    }
    const inCategorySuggestions = Array.from(catCountMap.values())
      .sort((a, b) => b.count - a.count)
      .slice(0, 3)
      .map((c) => ({
        query: effectiveQuery,
        catName: c.catName,
        catId: c.catId,
        count: c.count,
        label: `${effectiveQuery} in ${c.catName}`,
      }));

    // Hydrate top 6 product docs for dropdown preview
    const topProductEntries = matchedEntries.slice(0, Math.min(limit, 6));
    let mappedProducts = [];
    if (topProductEntries.length > 0) {
      const ids = topProductEntries.map((e) => e.doc._id);
      const docs = await ProductModel.find({ _id: { $in: ids } })
        .select(PRODUCT_DISPLAY_FIELDS)
        .lean();
      const docMap = new Map(docs.map((d) => [String(d._id), d]));
      mappedProducts = topProductEntries
        .map((e) => {
          const doc = docMap.get(String(e.doc._id));
          return doc ? mapProduct(doc, effectiveQuery, { score: e.score, matchTier: e.matchTier }) : null;
        })
        .filter(Boolean);
    }

    // Grocery / restaurant scopes (only when explicitly requested)
    if (scope === "grocery" || scope === "gomarket" || scope === "restaurant") {
      const terms = await getExpandedSearchTerms(effectiveQuery);
      const gQuery = buildWordBoundaryQuery(terms.slice(0, 6), GROCERY_FIELDS);
      const rQuery = buildWordBoundaryQuery(terms.slice(0, 6), RESTAURANT_ITEM_FIELDS);

      const [gDocs, rDocs] = await Promise.all([
        (scope === "grocery" || scope === "gomarket") && Object.keys(gQuery).length
          ? GroceryProductModel.find(gQuery)
              .select("name title description images image price discountPrice stock isFeatured soldCount shopId")
              .limit(15)
              .lean()
          : [],
        (scope === "restaurant" || scope === "gomarket") && Object.keys(rQuery).length
          ? RestaurantItemModel.find(rQuery)
              .select("itemName title description images image price discountPrice isAvailable isFeatured soldCount restaurantId")
              .limit(15)
              .lean()
          : [],
      ]);

      const shopIds = [...new Set(gDocs.map((g) => String(g.shopId)).filter(Boolean))];
      const restIds = [...new Set(rDocs.map((r) => String(r.restaurantId)).filter(Boolean))];
      const [shops, restaurants] = await Promise.all([
        shopIds.length ? GroceryShopModel.find({ _id: { $in: shopIds } }).select("shopName shopType").lean() : [],
        restIds.length ? RestaurantModel.find({ _id: { $in: restIds } }).select("restaurantName").lean() : [],
      ]);
      const shopMap = Object.fromEntries(shops.map((s) => [String(s._id), s]));
      const restMap = Object.fromEntries(restaurants.map((r) => [String(r._id), r]));
      const qTokens = await getMeaningfulTokens(effectiveQuery);

      const extraMapped = [
        ...gDocs.map((g) => mapGroceryProduct(g, effectiveQuery, qTokens, shopMap)),
        ...rDocs.map((r) => mapRestaurantItem(r, effectiveQuery, qTokens, restMap)),
      ].sort(compareByRelevance);

      mappedProducts = [...mappedProducts, ...extraMapped].slice(0, Math.min(limit, 8));
    }

    const suggestionPool = [
      ...mappedProducts.map((p) => p.productType).filter(Boolean),
      ...mappedProducts.map((p) => p.subCat).filter(Boolean),
      ...mappedProducts.map((p) => p.brand).filter(Boolean),
      ...catalog.phrases,
      ...topSearches.map((t) => t.keyword),
    ];

    let textSuggestions = rankSuggestions(effectiveQuery, suggestionPool, {
      limit: Math.min(limit, 8),
      getLabel: (x) => x,
    });

    // If still sparse on misspelled input, add closest trigram phrases from catalog
    if (textSuggestions.length < 3 && cleanQuery.length >= 2) {
      const seen = new Set(textSuggestions.map((s) => String(s).toLowerCase()));
      const phraseScored = [];
      for (const phrase of catalog.phrases || []) {
        const lower = String(phrase).toLowerCase();
        if (seen.has(lower)) continue;
        const sim = computeCharTrigramScore(effectiveQuery || cleanQuery, phrase);
        if (sim >= 0.2) {
          phraseScored.push({ phrase, sim });
        }
      }
      phraseScored.sort((a, b) => b.sim - a.sim);
      for (const item of phraseScored.slice(0, 8 - textSuggestions.length)) {
        textSuggestions.push(item.phrase);
      }
    }

    const lookupRegex = buildWordBoundaryRegex(effectiveQuery);
    const brands = lookupRegex
      ? catalog.brandNames
          .filter((b) => lookupRegex.test(b))
          .slice(0, 5)
          .map((name) => ({
            name,
            highlightedName: highlightSearchText(name, effectiveQuery),
            type: "brand",
          }))
      : [];

    const categories = lookupRegex
      ? catalog.categoryNames
          .filter((name) => lookupRegex.test(name))
          .slice(0, 5)
          .map((name) => {
            const c = catalog.categoryIdMap.get(name.toLowerCase());
            return {
              _id: c?._id,
              name,
              highlightedName: highlightSearchText(name, effectiveQuery),
              type: "category",
            };
          })
      : [];

    const response = {
      success: true,
      query: cleanQuery,
      effectiveQuery,
      didYouMean,
      suggestions: textSuggestions,
      inCategorySuggestions,
      products: mappedProducts,
      categories,
      brands,
      topSearches: topSearches.map((t) => t.keyword),
      loading: false,
    };

    cacheSet(cacheKey, response, 25_000);
    return response;
  } catch (error) {
    console.error("❌ Error in executeSuggestions:", error);
    throw error;
  }
};

/**
 * Default empty state for focused search (no query).
 */
export const getSearchDefaults = async (userId = null) => {
  const [topAll, topToday, topWeek, recentFromTop] = await Promise.all([
    topSearchRepository.getTop(20),
    topSearchRepository.getTopToday(10),
    topSearchRepository.getTopWeek(10),
    topSearchRepository.getTopMonth(10),
  ]);

  const [featuredProducts, popularCategories, popularBrands] = await Promise.all([
    ProductModel.find({ isFeatured: true }).select("name brand images price discount rating").limit(8).lean(),
    CategoryModel.find().limit(8).lean(),
    ProductModel.distinct("brand", { brand: { $ne: "" } }).then((b) => b.filter(Boolean).slice(0, 10)),
  ]);

  return {
    success: true,
    topSearches: topAll.map((t) => ({ keyword: t.keyword, count: t.count })),
    topToday: topToday.map((t) => t.keyword),
    topWeek: topWeek.map((t) => t.keyword),
    topMonth: recentFromTop.map((t) => t.keyword),
    trending: topToday.slice(0, 8).map((t) => t.keyword),
    popularCategories: popularCategories.map((c) => ({
      _id: c._id,
      name: c.name,
      image: c.images?.[0] || "",
    })),
    popularBrands: popularBrands.map((name) => ({ name })),
    popularProducts: featuredProducts.map((p) => ({
      _id: p._id,
      name: p.name,
      brand: p.brand,
      image: p.images?.[0] || "",
      price: p.price,
      discount: p.discount,
      rating: p.rating,
    })),
    recentSearches: [],
  };
};

const buildEmptyResponse = () => ({
  success: true,
  query: "",
  didYouMean: null,
  parsedIntent: null,
  suggestions: [],
  products: [],
  totalProducts: 0,
  page: 1,
  totalPages: 0,
  categories: [],
  brands: [],
  shops: [],
  trending: [],
  related: [],
  popular: [],
  filterOptions: {
    brands: [],
    categories: [],
    sizes: [],
    productTypes: [],
    colors: [],
    weights: [],
    ramOptions: [],
    priceRange: { min: 0, max: 0 },
  },
});

export default {
  executeSearch,
  executeSuggestions,
  getSearchDefaults,
  invalidateCatalogIndex,
};
