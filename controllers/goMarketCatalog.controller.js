import Market from "../models/market.model.js";
import GroceryShop from "../models/groceryShop.model.js";
import Restaurant from "../models/restaurant.model.js";
import GroceryProduct from "../models/groceryProduct.model.js";
import RestaurantItem from "../models/restaurantItem.model.js";
import RestaurantMenu from "../models/restaurantMenu.model.js";
import GoMarketCategory from "../models/goMarketCategory.model.js";
import GoMarketSubCategory from "../models/goMarketSubCategory.model.js";
import ReviewModel from "../models/reviews.model.js";
import { buildQuery, isObjectId, paginate } from "../services/goMarket.service.js";
import {
  OUTLET_TARGET,
  batchOutletDirectReviewStats,
  combineReviewStats,
  enrichOutletWithReviews,
} from "../services/goMarketReview.service.js";
import { displayProductTitle, mergeSpecifications } from "../utils/productSpecs.js";
import { apiBaseFromRequest, resolveMediaUrl } from "../utils/resolveMediaUrl.js";
import { buildProductOptionsFromSpecs } from "../utils/productOptions.js";
import { rankSuggestions } from "../utils/searchSuggest.js";
import {
  resolveShopCoords,
  coordsNearlyEqual,
  formatDistanceKm,
  haversineKm,
  estimateDeliveryMinutes,
  isValidCoordPair,
} from "../utils/geoCoords.js";
import { geocodeAddress } from "../utils/geocodeAddress.js";

const ok = (res, body) => res.json({ error: false, success: true, ...body });

// Track outlets already queued for background geocoding (capped at 500) so listMarketOutlets never blocks on external HTTP calls.
const geocodingAttemptedIds = new Set();
const queueBackgroundGeocode = (entity) => {
  if (!entity?._id || !entity?.address) return;
  const key = String(entity._id);
  if (geocodingAttemptedIds.has(key)) return;
  if (geocodingAttemptedIds.size >= 500) geocodingAttemptedIds.clear();
  geocodingAttemptedIds.add(key);

  geocodeAddress(entity.address)
    .then((geocoded) => {
      if (!isValidCoordPair(geocoded?.lat, geocoded?.lng)) return;
      const model = entity.shopName != null ? GroceryShop : Restaurant;
      return model.updateOne(
        { _id: entity._id },
        { latitude: geocoded.lat, longitude: geocoded.lng },
      );
    })
    .catch(() => {});
};

const resolveOutletCoords = async (entity, marketFallback = null) => {
  const shopOnly = resolveShopCoords(entity.latitude, entity.longitude);

  if (isValidCoordPair(shopOnly.lat, shopOnly.lng)) {
    const matchesMarket =
      marketFallback &&
      coordsNearlyEqual(shopOnly.lat, shopOnly.lng, marketFallback.latitude, marketFallback.longitude);

    if (matchesMarket) {
      queueBackgroundGeocode(entity);
    }
    return shopOnly;
  }

  queueBackgroundGeocode(entity);

  if (
    marketFallback &&
    isValidCoordPair(marketFallback.latitude, marketFallback.longitude)
  ) {
    return {
      lat: marketFallback.latitude,
      lng: marketFallback.longitude,
      source: "market",
    };
  }

  return { lat: null, lng: null, source: null };
};

// Fallback images when shops don't have banners/logos
const GROCERY_BANNER_FALLBACK = "https://placehold.co/800x160/e8f5e9/2e7d32?text=Grocery+Shop";
const RESTAURANT_BANNER_FALLBACK = "https://placehold.co/800x160/fff3e0/e65100?text=Restaurant";
const LOGO_FALLBACK = "https://placehold.co/120x120/f5f5f5/9e9e9e?text=Store+Logo";

const productReviewStatsForIds = async (ids = []) => {
  const stringIds = ids.map((id) => String(id)).filter(Boolean);
  if (!stringIds.length) return new Map();
  const rows = await ReviewModel.aggregate([
    { $match: { productId: { $in: stringIds } } },
    {
      $addFields: {
        _rNum: { $convert: { input: "$rating", to: "double", onError: 0, onNull: 0 } },
      },
    },
    { $group: { _id: "$productId", averageRating: { $avg: "$_rNum" }, totalReviews: { $sum: 1 } } },
  ]);
  return new Map(rows.map((r) => [String(r._id), {
    averageRating: r.averageRating ? Number(Number(r.averageRating).toFixed(1)) : 0,
    totalReviews: Number(r.totalReviews || 0),
  }]));
};

const batchOutletProductRatingStats = async (kind, outletIds = []) => {
  if (!outletIds.length) return {};
  const ProductModel = kind === "restaurant" ? RestaurantItem : GroceryProduct;
  const outletKey = kind === "restaurant" ? "restaurantId" : "shopId";

  const products = await ProductModel.find({ [outletKey]: { $in: outletIds } })
    .select(`_id ${outletKey}`)
    .lean();

  if (!products.length) return {};

  const productToOutlet = new Map();
  const productIds = [];
  for (const p of products) {
    const pid = String(p._id);
    productToOutlet.set(pid, String(p[outletKey]));
    productIds.push(pid);
  }

  const reviewRows = await ReviewModel.aggregate([
    {
      $match: {
        productId: { $in: productIds },
        $or: [
          { targetType: "product" },
          { targetType: { $exists: false } },
          { targetType: "" },
          { targetType: null },
        ],
      },
    },
    {
      $addFields: {
        _rNum: {
          $convert: { input: "$rating", to: "double", onError: 0, onNull: 0 },
        },
      },
    },
    {
      $group: {
        _id: "$productId",
        ratingSum: { $sum: "$_rNum" },
        count: { $sum: 1 },
      },
    },
  ]);

  const outletAcc = new Map();
  for (const row of reviewRows) {
    const oid = productToOutlet.get(String(row._id));
    if (!oid) continue;
    const prev = outletAcc.get(oid) || { sum: 0, count: 0 };
    prev.sum += Number(row.ratingSum || 0);
    prev.count += Number(row.count || 0);
    outletAcc.set(oid, prev);
  }

  const result = {};
  for (const [oid, acc] of outletAcc.entries()) {
    result[oid] = {
      rating: acc.count > 0 ? Number((acc.sum / acc.count).toFixed(1)) : 0,
      reviewCount: acc.count,
      ratingSum: acc.sum,
    };
  }
  return result;
};

const outletProductRatingStats = async (kind, outletId) => {
  const ProductModel = kind === "restaurant" ? RestaurantItem : GroceryProduct;
  const outletKey = kind === "restaurant" ? "restaurantId" : "shopId";
  const products = await ProductModel.find({ [outletKey]: outletId }).select("_id").lean();
  const ids = products.map((p) => String(p._id));
  if (!ids.length) return { rating: 0, reviewCount: 0, ratingSum: 0 };
  const rows = await ReviewModel.aggregate([
    {
      $match: {
        productId: { $in: ids },
        $or: [
          { targetType: "product" },
          { targetType: { $exists: false } },
          { targetType: "" },
          { targetType: null },
        ],
      },
    },
    {
      $addFields: {
        _rNum: { $convert: { input: "$rating", to: "double", onError: 0, onNull: 0 } },
      },
    },
    {
      $group: {
        _id: null,
        averageRating: { $avg: "$_rNum" },
        ratingSum: { $sum: "$_rNum" },
        reviewCount: { $sum: 1 },
      },
    },
  ]);
  return {
    rating: rows[0]?.averageRating ? Number(rows[0].averageRating.toFixed(1)) : 0,
    reviewCount: rows[0]?.reviewCount || 0,
    ratingSum: Number(rows[0]?.ratingSum || 0),
  };
};

const applyProductReviewStats = async (rows, baseUrl) => {
  const statsMap = await productReviewStatsForIds(rows.map((p) => p._id));
  return rows.map((p) => mapProductRow(p, baseUrl, statsMap.get(String(p._id))));
};

const mapProductRow = (p, baseUrl, reviewStats = null) => {
  const selling = p.discountPrice > 0 ? p.discountPrice : p.price;
    const discount = p.discountPrice > 0 && p.price > p.discountPrice
    ? Math.round(((p.price - p.discountPrice) / p.price) * 100)
    : 0;
  return {
    ...p,
    image: resolveMediaUrl(p.image, baseUrl),
    images: (Array.isArray(p.images) && p.images.length ? p.images : (p.image ? [p.image] : [])).map((image) => resolveMediaUrl(image, baseUrl)).filter(Boolean),
    price: selling,
    discountPrice: p.discountPrice,
    mrp: p.price,
    oldPrice: p.price,
    discount,
    productOptions: p.productOptions || [],
    rating: reviewStats?.averageRating || p.rating || 0,
    averageRating: reviewStats?.averageRating || p.rating || 0,
    totalReviews: reviewStats?.totalReviews || 0,
    isFeatured: Boolean(p.isFeatured),
    soldCount: p.soldCount || 0,
  };
};

const sortForCatalogTab = (tab) => {
  const t = String(tab || "featured").toLowerCase();
  if (t === "latest") return "-createdAt";
  if (t === "popular") return "-soldCount -createdAt";
  if (t === "all") return "-soldCount -isFeatured -createdAt";
  return "-isFeatured -createdAt";
};

// ─── Advanced Outlet Search Engine (Multi-token, Hinglish, Typo, Trigram & Price Intent) ─
const OUTLET_SYNONYMS = {
  // Paneer / Chicken / Biryani / Fast food
  panner: "paneer", panir: "paneer", paner: "paneer", pnir: "paneer", pneer: "paneer",
  chiken: "chicken", chkn: "chicken", chikn: "chicken", chikcen: "chicken", chcken: "chicken", murga: "chicken", murg: "chicken",
  biryni: "biryani", briyani: "biryani", biriyani: "biryani", bryni: "biryani", birani: "biryani",
  chaumin: "chowmein", chowmin: "chowmein", chomin: "chowmein", chawmin: "chowmein", chowmine: "chowmein",
  noodles: "noodles", nudls: "noodles", noodls: "noodles", nudels: "noodles", maggi: "noodles", maggie: "noodles", mggie: "noodles", mgi: "noodles", yippee: "noodles",
  momo: "momos", momoz: "momos", momojs: "momos",
  piza: "pizza", pza: "pizza", pija: "pizza", pitsa: "pizza",
  brgr: "burger", barger: "burger", burgar: "burger", burgr: "burger",
  smosa: "samosa", samsa: "samosa", samosha: "samosa",
  pratha: "paratha", parota: "paratha", partha: "paratha", parotta: "paratha",
  rol: "roll", rols: "roll", role: "roll",
  tali: "thali", thli: "thali",
  tanduri: "tandoori", tandoor: "tandoori",
  tika: "tikka", tikha: "tikka",
  kabab: "kabab", kebab: "kabab", kbab: "kabab",
  manchuriyan: "manchurian", manchurin: "manchurian", manchurian: "manchurian",
  haka: "hakka",
  fride: "fried", fryd: "fried",
  sndwch: "sandwich", sandwitch: "sandwich", sendwich: "sandwich",
  psta: "pasta", pastha: "pasta",
  dsa: "dosa", dhosa: "dosa",
  idly: "idli", edli: "idli",
  vda: "vada", wada: "vada",
  kchori: "kachori", kachauri: "kachori",
  jlebi: "jalebi", jilebi: "jalebi",
  gulabjamun: "gulab jamun",
  roti: "roti", chapati: "roti", nan: "naan",
  // Beverages & sweets
  kofi: "coffee", cofee: "coffee", cofi: "coffee", kafi: "coffee",
  chai: "tea", chae: "tea", chay: "tea",
  lasi: "lassi", lssi: "lassi",
  shek: "shake", shke: "shake",
  juse: "juice", juise: "juice", juce: "juice", maaza: "juice", frooti: "juice",
  colddrink: "cold drink", coldring: "cold drink", colddrinks: "cold drink", pepsi: "cold drink", coke: "cold drink", sprite: "cold drink",
  choklet: "chocolate", chocolat: "chocolate", choclate: "chocolate", choklate: "chocolate",
  chiz: "cheese", cheez: "cheese", chese: "cheese",
  bater: "butter", buttr: "butter", buter: "butter", makhan: "butter",
  // Grocery & Indian staples
  aalu: "potato", aloo: "potato", alu: "potato",
  pyaj: "onion", pyaz: "onion", kanda: "onion", piyaj: "onion",
  tamatar: "tomato", tamatr: "tomato", tmatar: "tomato",
  doodh: "milk", dudh: "milk", milck: "milk", mlk: "milk",
  chawal: "rice", chawl: "rice", rize: "rice", ryce: "rice", basmati: "rice",
  atta: "atta", aata: "atta", gehu: "wheat", chakki: "atta",
  maida: "maida", mayda: "maida",
  cheeni: "sugar", chini: "sugar", shakkar: "sugar", shuger: "sugar", sugr: "sugar", shgr: "sugar",
  tel: "oil", oyl: "oil", sarson: "mustard oil",
  sabun: "soap", sop: "soap", dettol: "soap", lifebuoy: "soap",
  shampo: "shampoo", shampu: "shampoo", shmp: "shampoo",
  namkeen: "namkeen", namkin: "namkeen", bhujia: "namkeen", snaks: "snacks", snacs: "snacks", chips: "snacks",
  biskut: "biscuit", biskit: "biscuit", bisket: "biscuit", bskt: "biscuit", bisciut: "biscuit", biscut: "biscuit", parle: "biscuit", oreo: "biscuit",
  anda: "egg", ande: "egg", eg: "egg",
  dahi: "curd",
  ghee: "ghee", ghi: "ghee",
  namak: "salt", nmk: "salt",
  masala: "masala", masla: "masala",
  mirch: "chilli", mirchi: "chilli",
  haldi: "turmeric",
  jeera: "cumin", jira: "cumin",
  dhaniya: "coriander", dhania: "coriander",
  hing: "asafoetida",
  chana: "chana", rajma: "rajma", chole: "chole",
  moong: "dal", mung: "dal", toor: "dal", arhar: "dal", masoor: "dal", daal: "dal",
  besan: "besan",
  sooji: "suji", suji: "suji", sujii: "suji", rava: "semolina",
  chura: "poha", poha: "poha",
  daliya: "daliya", oats: "oats",
  shahad: "honey",
  achar: "pickle", achaar: "pickle",
  sos: "sauce", ketchup: "sauce",
  deterjent: "detergent", surf: "detergent", tide: "detergent", ariel: "detergent",
  tootpaste: "toothpaste", tuthpaste: "toothpaste", paste: "toothpaste", colgate: "toothpaste",
  bred: "bread", rusk: "rusk", toast: "toast", pav: "pav",
  badam: "almond", kaju: "cashew", kishmish: "raisins", dryfruit: "dry fruit",
  harpic: "cleaner", lizol: "cleaner", vim: "dishwash",
  agarbatti: "agarbatti", dhoop: "dhoop",
  diaper: "diaper",
  paneer: "paneer",
};

// Bidirectional expansion groups so searching Hinglish/English/typo matches BOTH product title styles!
const OUTLET_EXPANSION_GROUPS = [
  ["atta", "aata", "flour", "wheat", "chakki"],
  ["maida", "mayda", "refined", "flour"],
  ["suji", "sooji", "rava", "semolina"],
  ["sugar", "chini", "cheeni", "shakkar"],
  ["rice", "chawal", "basmati"],
  ["milk", "doodh", "dudh"],
  ["curd", "dahi"],
  ["butter", "makhan"],
  ["oil", "tel", "mustard", "sunflower"],
  ["tea", "chai"],
  ["coffee", "kafi"],
  ["soap", "sabun"],
  ["detergent", "surf", "powder"],
  ["toothpaste", "paste", "colgate"],
  ["biscuit", "biscuits", "biskut", "cookies"],
  ["namkeen", "snacks", "bhujia", "mixture"],
  ["dal", "daal", "lentil", "moong", "toor", "masoor"],
  ["besan", "gram", "flour"],
  ["haldi", "turmeric"],
  ["jeera", "cumin"],
  ["mirch", "mirchi", "chilli"],
  ["dhaniya", "coriander"],
  ["namak", "salt"],
  ["poha", "chura"],
  ["honey", "shahad"],
  ["pickle", "achar"],
  ["sauce", "ketchup"],
  ["potato", "aloo", "aalu"],
  ["onion", "pyaj", "pyaz", "kanda"],
  ["tomato", "tamatar"],
  ["egg", "anda", "ande"],
  ["cold", "drink", "soda", "pepsi", "coke", "sprite"],
  ["almond", "badam"],
  ["cashew", "kaju"],
  ["raisins", "kishmish"],
  ["noodles", "maggi", "yippee", "chowmein"],
  ["paneer", "cottage"],
  ["chicken", "murga", "murg"],
  ["biryani", "pulao"],
];

const EXPANSION_MAP = new Map();
for (const group of OUTLET_EXPANSION_GROUPS) {
  for (const term of group) {
    const existing = EXPANSION_MAP.get(term) || new Set();
    for (const alt of group) existing.add(alt);
    EXPANSION_MAP.set(term, existing);
  }
}

const OUTLET_STOP_WORDS = new Set([
  "in", "of", "the", "a", "an", "for", "with", "and", "or", "to", "by", "from", "rs", "inr", "rupees", "only", "me", "ka", "ki", "ke",
]);

const boundedLevenshtein = (a, b, maxDist = 2) => {
  if (a === b) return 0;
  const al = a.length;
  const bl = b.length;
  if (Math.abs(al - bl) > maxDist) return maxDist + 1;
  const prev = Array.from({ length: bl + 1 }, (_, i) => i);
  const curr = new Array(bl + 1);
  for (let i = 1; i <= al; i++) {
    curr[0] = i;
    let rowMin = curr[0];
    for (let j = 1; j <= bl; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      if (curr[j] < rowMin) rowMin = curr[j];
    }
    if (rowMin > maxDist) return maxDist + 1;
    for (let j = 0; j <= bl; j++) prev[j] = curr[j];
  }
  return prev[bl];
};

// Phonetic skeleton tuned for Hinglish & common Indian food/grocery typos
const phoneticSkeleton = (word = "") => {
  let w = String(word || "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .replace(/ph/g, "f")
    .replace(/ck|q/g, "k")
    .replace(/c(?=[aoukrlt]|$)/g, "k")
    .replace(/c(?=[eiy])/g, "s")
    .replace(/z/g, "s")
    .replace(/w/g, "v")
    .replace(/ee|ea|ey|ie/g, "i")
    .replace(/oo|ou/g, "u")
    .replace(/(.)\1+/g, "$1");
  if (w.length >= 4) {
    // Keep leading char + consonants so "biryni"/"bryni"/"biryani" all map near "brn"
    w = w[0] + w.slice(1).replace(/[aeiou]/g, "");
  }
  return w;
};

// Character bigram Dice similarity (0..1) — handles transpositions & partial typos
const diceSimilarity = (a = "", b = "") => {
  const s1 = String(a || "").toLowerCase();
  const s2 = String(b || "").toLowerCase();
  if (!s1 || !s2) return 0;
  if (s1 === s2) return 1;
  if (s1.length < 2 || s2.length < 2) {
    return s2.includes(s1) || s1.includes(s2) ? 0.6 : 0;
  }
  const bigrams = new Map();
  for (let i = 0; i < s1.length - 1; i++) {
    const bg = s1.slice(i, i + 2);
    bigrams.set(bg, (bigrams.get(bg) || 0) + 1);
  }
  let hits = 0;
  for (let i = 0; i < s2.length - 1; i++) {
    const bg = s2.slice(i, i + 2);
    const count = bigrams.get(bg) || 0;
    if (count > 0) {
      hits++;
      bigrams.set(bg, count - 1);
    }
  }
  return (2 * hits) / ((s1.length - 1) + (s2.length - 1));
};

// Character trigram Dice similarity (0..1) — stronger for mangled grocery/dish typos
const charTrigramScore = (a = "", b = "") => {
  const s1 = String(a || "").toLowerCase();
  const s2 = String(b || "").toLowerCase();
  if (!s1 || !s2) return 0;
  if (s1 === s2) return 1;
  if (s1.length < 3 || s2.length < 3) return diceSimilarity(s1, s2);
  const t1 = new Set();
  const t2 = new Set();
  for (let i = 0; i <= s1.length - 3; i++) t1.add(s1.slice(i, i + 3));
  for (let i = 0; i <= s2.length - 3; i++) t2.add(s2.slice(i, i + 3));
  let inter = 0;
  for (const g of t1) if (t2.has(g)) inter++;
  return (2 * inter) / (t1.size + t2.size);
};

// Compute genuinely related items from the outlet's pool excluding primary search results
const computeOutletRelatedItems = (allPool = [], primaryItems = [], { kind = "grocery", limit = 8 } = {}) => {
  if (!Array.isArray(allPool) || !allPool.length) return [];
  const primaryIds = new Set(primaryItems.map((it) => String(it._id)));
  const topSeed = primaryItems.slice(0, 6);

  const subCatFreq = new Map();
  const catFreq = new Map();
  const menuFreq = new Map();
  const brandFreq = new Map();
  const wordSet = new Set();

  for (const it of topSeed) {
    const sc = it.subCategoryId?._id || it.subCategoryId;
    const cc = it.categoryId?._id || it.categoryId;
    const mc = it.menuId?._id || it.menuId;
    const br = String(it.brand || "").trim().toLowerCase();
    if (sc) subCatFreq.set(String(sc), (subCatFreq.get(String(sc)) || 0) + 1);
    if (cc) catFreq.set(String(cc), (catFreq.get(String(cc)) || 0) + 1);
    if (mc) menuFreq.set(String(mc), (menuFreq.get(String(mc)) || 0) + 1);
    if (br) brandFreq.set(br, (brandFreq.get(br) || 0) + 1);
    const title = String(kind === "restaurant" ? (it.itemName || it.name || "") : (it.name || "")).toLowerCase();
    for (const w of tokenizeOutletText(title)) {
      if (w.length >= 4 && !OUTLET_STOP_WORDS.has(w)) wordSet.add(w);
    }
  }

  const scored = [];
  for (const it of allPool) {
    if (primaryIds.has(String(it._id))) continue;
    let score = 0;
    const sc = String(it.subCategoryId?._id || it.subCategoryId || "");
    const cc = String(it.categoryId?._id || it.categoryId || "");
    const mc = String(it.menuId?._id || it.menuId || "");
    const br = String(it.brand || "").trim().toLowerCase();

    if (sc && subCatFreq.has(sc)) score += 40 + Math.min(12, subCatFreq.get(sc) * 4);
    if (cc && catFreq.has(cc)) score += 28 + Math.min(10, catFreq.get(cc) * 3);
    if (mc && menuFreq.has(mc)) score += 22;
    if (br && brandFreq.has(br)) score += 18;

    const title = String(kind === "restaurant" ? (it.itemName || it.name || "") : (it.name || "")).toLowerCase();
    let kwHits = 0;
    for (const w of tokenizeOutletText(title)) {
      if (wordSet.has(w)) kwHits++;
    }
    if (kwHits > 0) score += Math.min(20, kwHits * 8);

    const available = kind === "restaurant" ? it.isAvailable !== false : Number(it.stock ?? 1) > 0;
    if (available) score += 12;
    score += Math.min(12, Number(it.soldCount || 0) * 0.3);
    if (it.isFeatured) score += 5;

    if (score > 0) scored.push({ item: it, score });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((s) => s.item);
};

const subsequenceRatio = (needle = "", hay = "") => {
  if (!needle || !hay) return 0;
  let i = 0;
  for (let j = 0; j < hay.length && i < needle.length; j++) {
    if (needle[i] === hay[j]) i++;
  }
  return i / needle.length;
};

const tokenizeOutletText = (text = "") =>
  String(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]+/gu, " ")
    .replace(/-/g, " ")
    .split(/\s+/)
    .filter(Boolean);

const parseOutletSearchIntent = (rawQuery = "", kind = "grocery") => {
  let cleaned = String(rawQuery || "").trim().toLowerCase();
  let parsedPriceMax = null;
  let parsedPriceMin = null;
  let parsedFoodType = "";

  const underMatch = cleaned.match(/(?:under|below|less\s*than|upto|up\s*to|<=)\s*₹?\s*(\d{1,6})/i);
  if (underMatch) {
    parsedPriceMax = Number(underMatch[1]);
    cleaned = cleaned.replace(underMatch[0], " ");
  }
  const aboveMatch = cleaned.match(/(?:above|over|more\s*than|>=)\s*₹?\s*(\d{1,6})/i);
  if (aboveMatch) {
    parsedPriceMin = Number(aboveMatch[1]);
    cleaned = cleaned.replace(aboveMatch[0], " ");
  }
  const rangeMatch = cleaned.match(/₹?\s*(\d{1,6})\s*(?:-|to)\s*₹?\s*(\d{1,6})/i);
  if (rangeMatch) {
    const a = Number(rangeMatch[1]);
    const b = Number(rangeMatch[2]);
    parsedPriceMin = Math.min(a, b);
    parsedPriceMax = Math.max(a, b);
    cleaned = cleaned.replace(rangeMatch[0], " ");
  }

  if (kind === "restaurant") {
    if (/\bnon[\s-]*veg\b/i.test(cleaned)) {
      parsedFoodType = "non-veg";
    } else if (/\bveg\b/i.test(cleaned) && !/\bvegetable/i.test(cleaned)) {
      parsedFoodType = "veg";
    } else if (/\begg\b/i.test(cleaned)) {
      parsedFoodType = "egg";
    }
  }

  const rawTokens = tokenizeOutletText(cleaned).filter((t) => !OUTLET_STOP_WORDS.has(t));
  const tokens = [];
  const tokenGroups = [];
  const correctedMap = [];
  const seenGroupKeys = new Set();

  for (const tok of rawTokens) {
    const mapped = OUTLET_SYNONYMS[tok];
    const groupSet = new Set([tok]);
    if (mapped) {
      for (const m of mapped.split(/\s+/)) {
        if (m) groupSet.add(m);
      }
      if (mapped !== tok) {
        correctedMap.push({ from: tok, to: mapped });
      }
    }
    // Add bidirectional expansion terms without destroying original raw token
    const baseKeys = [...groupSet];
    for (const bk of baseKeys) {
      const exp = EXPANSION_MAP.get(bk);
      if (exp) {
        for (const alt of exp) groupSet.add(alt);
      }
    }
    const primary = mapped || tok;
    tokens.push(...primary.split(/\s+/));

    const variants = [...groupSet].filter(Boolean);
    const gKey = variants[0] || tok;
    if (!seenGroupKeys.has(gKey)) {
      seenGroupKeys.add(gKey);
      tokenGroups.push({ raw: tok, canonical: primary, variants });
    }
  }

  return {
    normalizedQuery: [...new Set(tokens)].join(" "),
    tokens: [...new Set(tokens)],
    tokenGroups,
    parsedPriceMax,
    parsedPriceMin,
    parsedFoodType,
    correctedHint: correctedMap.length ? [...new Set(tokens)].join(" ") : null,
  };
};

const getSellingPrice = (item) =>
  Number(item.discountPrice > 0 ? item.discountPrice : item.price) || 0;

const getDiscountPercent = (item) => {
  const mrp = Number(item.oldPrice || item.mrp || item.price) || 0;
  const sell = getSellingPrice(item);
  if (item.discount > 0) return Number(item.discount);
  return mrp > sell && sell > 0 ? Math.round(((mrp - sell) / mrp) * 100) : 0;
};

const advancedFilterAndRankOutletItems = (items = [], rawQuery = "", { kind = "grocery" } = {}) => {
  const intent = parseOutletSearchIntent(rawQuery, kind);
  const { tokens, tokenGroups, normalizedQuery, parsedPriceMax, parsedPriceMin, parsedFoodType } = intent;

  let pool = items;
  if (parsedPriceMax != null) {
    pool = pool.filter((it) => getSellingPrice(it) <= parsedPriceMax);
  }
  if (parsedPriceMin != null) {
    pool = pool.filter((it) => getSellingPrice(it) >= parsedPriceMin);
  }
  if (parsedFoodType && kind === "restaurant") {
    pool = pool.filter((it) => {
      const ft = String(it.foodType || "").toLowerCase();
      if (parsedFoodType === "non-veg") return ft.includes("non");
      if (parsedFoodType === "veg") return ft.includes("veg") && !ft.includes("non");
      if (parsedFoodType === "egg") return ft.includes("egg");
      return true;
    });
  }

  if (!tokenGroups.length) {
    return {
      items: pool,
      parsedPriceMax,
      parsedPriceMin,
      correctedHint: intent.correctedHint,
      matchMode: "exact",
      isRelatedFallback: false,
    };
  }

  const maxLevFor = (len) => (len >= 9 ? 3 : len >= 6 ? 2 : len >= 3 ? 1 : 0);

  const prepared = pool.map((item) => {
    const titleRaw = String(kind === "restaurant" ? (item.itemName || item.name || "") : (item.name || item.title || "")).toLowerCase();
    const brandRaw = String(item.brand || "").toLowerCase();
    const catRaw = [
      item.categoryId?.name || "",
      item.subCategoryId?.name || "",
      item.subSubCategoryId?.name || "",
      item.menuId?.menuName || "",
      item.foodType || "",
    ].filter(Boolean).join(" ").toLowerCase();
    const metaRaw = [
      item.title || "",
      item.keywords || "",
      Array.isArray(item.tags) ? item.tags.join(" ") : (item.tags || ""),
      item.searchKeywords || "",
      item.seoDescription || "",
      item.attributes || "",
    ].filter(Boolean).join(" ").toLowerCase();
    const descRaw = String(item.description || "").toLowerCase();

    const titleWords = tokenizeOutletText(titleRaw);
    const otherWords = tokenizeOutletText(`${brandRaw} ${catRaw} ${metaRaw}`);
    const allWords = [...new Set([...titleWords, ...otherWords])];
    return {
      item,
      titleRaw,
      brandRaw,
      catRaw,
      metaRaw,
      descRaw,
      titleWords,
      otherWords,
      allWords,
      titleSkels: titleWords.map(phoneticSkeleton),
      otherSkels: otherWords.map(phoneticSkeleton),
    };
  });

  // ── STAGE 1: Exact + Bidirectional Synonym + Typo + Phonetic + Bigram/Trigram Match ──
  const scored = [];
  let stage1CorrectedWord = null;
  let stage1HadSynonymHit = false;
  let stage1HadTypoHit = false;

  for (const p of prepared) {
    let score = 0;
    let matchedCount = 0;
    const rawPhrase = String(rawQuery || "").trim().toLowerCase();

    if (rawPhrase && p.titleRaw === rawPhrase) score += 240;
    else if (normalizedQuery && p.titleRaw === normalizedQuery) score += 220;
    else if (rawPhrase && p.titleRaw.startsWith(rawPhrase)) score += 140;
    else if (normalizedQuery && p.titleRaw.startsWith(normalizedQuery)) score += 130;
    else if (rawPhrase && p.titleRaw.includes(rawPhrase)) score += 100;
    else if (normalizedQuery && p.titleRaw.includes(normalizedQuery)) score += 90;

    for (const grp of tokenGroups) {
      let best = 0;
      let hitViaExpansion = false;
      let hitViaTypo = false;

      for (const tok of grp.variants) {
        const isRaw = tok === grp.raw;
        const isCanonical = tok === grp.canonical;
        const tokSkel = phoneticSkeleton(tok);
        const maxD = maxLevFor(tok.length);
        let tokScore = 0;

        if (p.titleWords.some((w) => w === tok)) {
          tokScore = isRaw ? 55 : isCanonical ? 48 : 40;
          if (!isRaw) hitViaExpansion = true;
        } else if (p.titleWords.some((w) => w.startsWith(tok))) {
          tokScore = isRaw ? 42 : isCanonical ? 36 : 28;
          if (!isRaw) hitViaExpansion = true;
        } else if (p.titleRaw.includes(tok)) {
          tokScore = isRaw ? 30 : 22;
          if (!isRaw) hitViaExpansion = true;
        } else if (p.brandRaw.includes(tok) || p.catRaw.includes(tok)) {
          tokScore = isRaw ? 26 : 19;
          if (!isRaw) hitViaExpansion = true;
        } else if (p.metaRaw.includes(tok)) {
          tokScore = isRaw ? 20 : 14;
        } else if (tokSkel.length >= 2 && p.titleSkels.some((sk) => sk === tokSkel)) {
          tokScore = 28;
          hitViaTypo = true;
        } else if (tokSkel.length >= 2 && p.otherSkels.some((sk) => sk === tokSkel)) {
          tokScore = 16;
          hitViaTypo = true;
        } else if (maxD > 0) {
          const titleTypoWord = p.titleWords.find((w) => w.length >= 3 && (boundedLevenshtein(tok, w, maxD) <= maxD || boundedLevenshtein(tok, w.slice(0, tok.length + 1), maxD) <= maxD));
          if (titleTypoWord) {
            tokScore = 24;
            hitViaTypo = true;
            if (!stage1CorrectedWord) stage1CorrectedWord = titleTypoWord;
          } else if (p.otherWords.some((w) => w.length >= 3 && boundedLevenshtein(tok, w, maxD) <= maxD)) {
            tokScore = 15;
            hitViaTypo = true;
          }
        }
        if (tokScore === 0 && tok.length >= 3) {
          let bestSim = 0;
          let bestWord = "";
          for (const w of p.titleWords) {
            const sim = Math.max(diceSimilarity(tok, w), charTrigramScore(tok, w));
            if (sim > bestSim) {
              bestSim = sim;
              bestWord = w;
            }
          }
          if (bestSim >= 0.42) {
            tokScore = Math.round(bestSim * 26);
            hitViaTypo = true;
            if (!stage1CorrectedWord && bestWord) stage1CorrectedWord = bestWord;
          } else {
            for (const w of p.otherWords) {
              const sim = Math.max(diceSimilarity(tok, w), charTrigramScore(tok, w));
              if (sim > bestSim) bestSim = sim;
            }
            if (bestSim >= 0.48) {
              tokScore = Math.round(bestSim * 18);
              hitViaTypo = true;
            }
          }
        }
        if (tokScore === 0 && p.descRaw.includes(tok)) {
          tokScore = isRaw ? 10 : 7;
        }

        if (tokScore > best) {
          best = tokScore;
          if (hitViaExpansion && !isRaw) stage1HadSynonymHit = true;
          if (hitViaTypo) stage1HadTypoHit = true;
        }
      }

      if (best > 0) {
        matchedCount++;
        score += best;
      }
    }

    const minRequired = tokenGroups.length === 1 ? 1 : Math.max(1, Math.ceil(tokenGroups.length * 0.5));
    if (matchedCount >= minRequired && score > 0) {
      if (matchedCount === tokenGroups.length && tokenGroups.length > 1) score += 40;
      score += Math.min(14, Number(p.item.soldCount || 0) * 0.25);
      if (p.item.isFeatured) score += 4;
      scored.push({ item: p.item, score });
    }
  }

  if (scored.length > 0) {
    scored.sort((a, b) => b.score - a.score);
    const hint = intent.correctedHint || (stage1HadTypoHit ? stage1CorrectedWord : null);
    return {
      items: scored.map((s) => s.item),
      parsedPriceMax,
      parsedPriceMin,
      correctedHint: hint,
      matchMode: stage1HadSynonymHit || stage1HadTypoHit ? "related" : "exact",
      isRelatedFallback: false,
    };
  }

  // ── STAGE 2: Closest Related Fallback (fuzzy Dice + Trigram + phonetic + subsequence) ──
  const related = [];
  let closestWord = "";
  let closestWordScore = 0;

  for (const p of prepared) {
    let totalSim = 0;
    for (const grp of tokenGroups) {
      let grpBest = 0;
      for (const tok of grp.variants.slice(0, 4)) {
        const tokSkel = phoneticSkeleton(tok);
        for (const w of p.allWords) {
          const d = diceSimilarity(tok, w);
          const tri = charTrigramScore(tok, w);
          const sk = tokSkel.length >= 2 ? diceSimilarity(tokSkel, phoneticSkeleton(w)) * 0.92 : 0;
          const sub = w.length >= 3 && tok.length >= 3 ? subsequenceRatio(tok, w) * (tok.length / Math.max(w.length, tok.length)) * 0.72 : 0;
          const sim = Math.max(d, tri, sk, sub);
          if (sim > grpBest) {
            grpBest = sim;
            if (sim > closestWordScore && w.length >= 3) {
              closestWordScore = sim;
              closestWord = w;
            }
          }
        }
      }
      totalSim += grpBest;
    }
    const avgSim = totalSim / tokenGroups.length;
    if (avgSim >= 0.22) {
      const finalScore = avgSim * 100 + Math.min(10, Number(p.item.soldCount || 0) * 0.2);
      related.push({ item: p.item, score: finalScore });
    }
  }

  if (related.length > 0) {
    related.sort((a, b) => b.score - a.score);
    return {
      items: related.slice(0, 24).map((r) => r.item),
      parsedPriceMax,
      parsedPriceMin,
      correctedHint: intent.correctedHint || (closestWordScore >= 0.30 ? closestWord : null),
      matchMode: "related",
      isRelatedFallback: true,
    };
  }

  // ── STAGE 3: Store Popular Fallback (never leave user on dead empty screen) ──
  const popularFallback = [...pool]
    .sort(
      (a, b) =>
        Number(b.soldCount || 0) - Number(a.soldCount || 0) ||
        Number(b.isFeatured || 0) - Number(a.isFeatured || 0) ||
        new Date(b.createdAt || 0) - new Date(a.createdAt || 0),
    )
    .slice(0, 12);

  return {
    items: popularFallback,
    parsedPriceMax,
    parsedPriceMin,
    correctedHint: null,
    matchMode: popularFallback.length ? "popular_fallback" : "exact",
    isRelatedFallback: popularFallback.length > 0,
  };
};

const sortOutletItemsInMemory = (items = [], sortKey = "", kind = "grocery") => {
  const nameOf = (x) => String(kind === "restaurant" ? (x.itemName || x.name || "") : (x.name || "")).toLowerCase();
  const copy = [...items];
  switch (sortKey) {
    case "price_asc":
    case "price":
      return copy.sort((a, b) => getSellingPrice(a) - getSellingPrice(b));
    case "price_desc":
      return copy.sort((a, b) => getSellingPrice(b) - getSellingPrice(a));
    case "discount":
      return copy.sort((a, b) => getDiscountPercent(b) - getDiscountPercent(a) || getSellingPrice(a) - getSellingPrice(b));
    case "rating":
      return copy.sort((a, b) => Number(b.rating || b.averageRating || 0) - Number(a.rating || a.averageRating || 0) || Number(b.reviewCount || 0) - Number(a.reviewCount || 0));
    case "all":
    case "popular":
      return copy.sort((a, b) => Number(b.soldCount || 0) - Number(a.soldCount || 0) || Number(b.isFeatured || 0) - Number(a.isFeatured || 0) || new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
    case "name":
      return copy.sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
    case "name_desc":
      return copy.sort((a, b) => nameOf(b).localeCompare(nameOf(a)));
    case "stock":
      return copy.sort((a, b) => Number(b.stock || 0) - Number(a.stock || 0));
    case "newest":
    case "latest":
      return copy.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
    default:
      return copy;
  }
};

const buildGroceryCatalogFilter = async (req, shopId) => {
  const filter = buildQuery({ ...req.query, shopId }, ["name", "description", "title", "keywords", "tags", "searchKeywords", "seoDescription", "attributes"]);
  const hasSearchQuery = Boolean(String(req.query.q || req.query.search || "").trim());
  
  if (req.query.inStock === "true") filter.stock = { $gt: 0 };
  
  // Only apply tab filter if NOT searching
  if (String(req.query.tab || "").toLowerCase() === "featured" && !hasSearchQuery) filter.isFeatured = true;
  
  if (req.query.categoryId && isObjectId(req.query.categoryId)) filter.categoryId = req.query.categoryId;
  if (req.query.subCategoryId && isObjectId(req.query.subCategoryId)) filter.subCategoryId = req.query.subCategoryId;
  if (req.query.subSubCategoryId && isObjectId(req.query.subSubCategoryId)) filter.subSubCategoryId = req.query.subSubCategoryId;

  const minPrice = Number(req.query.minPrice || 0);
  const maxPrice = Number(req.query.maxPrice || 0);
  if (minPrice > 0 || maxPrice > 0) {
    filter.price = { ...(filter.price || {}) };
    if (minPrice > 0) filter.price.$gte = minPrice;
    if (maxPrice > 0) filter.price.$lte = maxPrice;
  }

  const minRating = Number(req.query.minRating || 0);
  if (minRating > 0) {
    const rated = await ReviewModel.aggregate([
      { $match: { productId: { $exists: true, $ne: "" } } },
      { $addFields: { _rNum: { $convert: { input: "$rating", to: "double", onError: 0, onNull: 0 } } } },
      { $group: { _id: "$productId", avg: { $avg: "$_rNum" } } },
      { $match: { avg: { $gte: minRating } } },
    ]);
    const ids = rated.map((r) => r._id).filter((id) => isObjectId(id));
    filter._id = ids.length ? { $in: ids } : { $in: [] };
  }

  if (req.query.onOffer === "true") {
    filter.$expr = {
      $and: [
        { $gt: [{ $ifNull: ["$discountPrice", 0] }, 0] },
        { $lt: [{ $ifNull: ["$discountPrice", 0] }, { $ifNull: ["$price", 0] }] },
      ],
    };
  }

  return filter;
};

const bySalesDesc = (a, b) =>
  (Number(b.totalSold || 0) - Number(a.totalSold || 0)) ||
  (Number(b.itemCount || 0) - Number(a.itemCount || 0)) ||
  String(a.name || "").localeCompare(String(b.name || ""));

const buildShopFilterMeta = async (shopId) => {
  const rows = await GroceryProduct.find({ shopId })
    .select("price soldCount categoryId subCategoryId subSubCategoryId")
    .populate("categoryId subCategoryId subSubCategoryId")
    .lean();

  const catMap = new Map();
  const subMap = new Map();
  const subSubMap = new Map();
  let minPrice = null;
  let maxPrice = null;

  for (const row of rows) {
    const price = Number(row.price || 0);
    const sold = Math.max(0, Number(row.soldCount || 0));
    if (price > 0) {
      minPrice = minPrice === null ? price : Math.min(minPrice, price);
      maxPrice = maxPrice === null ? price : Math.max(maxPrice, price);
    }
    if (row.categoryId?._id) {
      const k = String(row.categoryId._id);
      const prev = catMap.get(k) || {
        _id: row.categoryId._id,
        name: row.categoryId.name,
        totalSold: 0,
        itemCount: 0,
      };
      prev.totalSold += sold;
      prev.itemCount += 1;
      catMap.set(k, prev);
    }
    if (row.subCategoryId?._id) {
      const k = String(row.subCategoryId._id);
      const prev = subMap.get(k) || {
        _id: row.subCategoryId._id,
        name: row.subCategoryId.name,
        parentId: row.subCategoryId.parentId,
        totalSold: 0,
        itemCount: 0,
      };
      prev.totalSold += sold;
      prev.itemCount += 1;
      subMap.set(k, prev);
    }
    if (row.subSubCategoryId?._id) {
      const k = String(row.subSubCategoryId._id);
      const prev = subSubMap.get(k) || {
        _id: row.subSubCategoryId._id,
        name: row.subSubCategoryId.name,
        categoryId: row.subSubCategoryId.categoryId,
        subCategoryId: row.subSubCategoryId.subCategoryId,
        totalSold: 0,
        itemCount: 0,
      };
      prev.totalSold += sold;
      prev.itemCount += 1;
      subSubMap.set(k, prev);
    }
  }

  return {
    categories: [...catMap.values()].sort(bySalesDesc),
    subCategories: [...subMap.values()].sort(bySalesDesc),
    subSubCategories: [...subSubMap.values()].sort(bySalesDesc),
    priceRange: { min: minPrice ?? 0, max: maxPrice ?? 0 },
    ratingOptions: [4, 3, 2],
  };
};
const sendError = (res, error, status = 500) =>
  res.status(status).json({ error: true, success: false, message: error.message || error });

const sponsoredFirst = (a, b) => Number(Boolean(b.isSponsored)) - Number(Boolean(a.isSponsored));
const followedFirst = (a, b) => Number(Boolean(b.isFollowing)) - Number(Boolean(a.isFollowing));
const byRatingDesc = (a, b) => (b.rating || 0) - (a.rating || 0);
const byNameAsc = (a, b) => String(a.displayName || "").localeCompare(String(b.displayName || ""));

const resolveOutletSort = (sortKey) => {
  const map = {
    rating: (a, b) => byRatingDesc(a, b) || (b.followerCount || 0) - (a.followerCount || 0) || byNameAsc(a, b),
    rating_asc: (a, b) => (a.rating || 0) - (b.rating || 0) || byNameAsc(a, b),
    distance: (a, b) => (a.distance ?? 99999) - (b.distance ?? 99999) || byRatingDesc(a, b) || byNameAsc(a, b),
    products: (a, b) => (b.totalProducts || 0) - (a.totalProducts || 0) || byRatingDesc(a, b) || byNameAsc(a, b),
    name: byNameAsc,
    name_desc: (a, b) => String(b.displayName || "").localeCompare(String(a.displayName || "")),
    followers: (a, b) => (b.followerCount || 0) - (a.followerCount || 0) || byRatingDesc(a, b) || byNameAsc(a, b),
    newest: (a, b) => new Date(b.createdAt) - new Date(a.createdAt) || byRatingDesc(a, b) || byNameAsc(a, b),
  };
  const selectedSort = map[sortKey] || map.rating;
  return (a, b) => sponsoredFirst(a, b) || followedFirst(a, b) || selectedSort(a, b);
};

const mapGroceryOutlet = (shop, userId = null, baseUrl = "", userLat = null, userLng = null, outletCoords = null) => {
  const followers = Array.isArray(shop.followers) ? shop.followers : [];
  
  // Use fallback images if empty
  const bannerUrl = shop.shopBanner?.trim() ? resolveMediaUrl(shop.shopBanner, baseUrl) : GROCERY_BANNER_FALLBACK;
  const logoUrl = shop.shopLogo?.trim() ? resolveMediaUrl(shop.shopLogo, baseUrl) : LOGO_FALLBACK;

  const shopLat = outletCoords?.lat ?? null;
  const shopLng = outletCoords?.lng ?? null;

  // Apply 1.35x road factor for accurate distance
  const distanceKm = haversineKm(userLat, userLng, shopLat, shopLng, true);
  const distanceDisplay = formatDistanceKm(distanceKm);
  const estimatedTime = distanceKm == null
    ? null  // no distance = no time shown
    : estimateDeliveryMinutes(distanceKm, shop.deliveryMinutes || 10);

  return {
    _id: shop._id,
    outletType: shop.shopType || "grocery",
    shopType: shop.shopType || "grocery",
    displayName: shop.shopName,
    name: shop.shopName,
    banner: bannerUrl,
    logo: logoUrl,
    address: shop.address,
    latitude: shopLat,
    longitude: shopLng,
    deliveryMinutes: shop.deliveryMinutes || 10,
    rating: shop.rating || 0,
    reviewCount: shop.reviewCount ?? shop.totalReviews ?? 0,
    followerCount: followers.length,
    isFollowing: userId
      ? followers.some((f) => String(f?._id || f) === String(userId))
      : false,
    isOpen: shop.isOpen !== false,
    isSponsored: Boolean(shop.isSponsored),
    totalProducts: shop.totalProducts || 0,
    meta: `${shop.totalProducts || 0} products`,
    distance: distanceKm != null ? parseFloat(distanceKm.toFixed(2)) : null,
    distanceDisplay,
    estimatedTime,
    createdAt: shop.createdAt,
  };
};

const mapRestaurantOutlet = (r, userId = null, baseUrl = "", userLat = null, userLng = null, outletCoords = null) => {
  const followers = Array.isArray(r.followers) ? r.followers : [];
  
  // Use fallback images if empty
  const bannerUrl = r.restaurantBanner?.trim() ? resolveMediaUrl(r.restaurantBanner, baseUrl) : RESTAURANT_BANNER_FALLBACK;
  const logoUrl = r.restaurantLogo?.trim() ? resolveMediaUrl(r.restaurantLogo, baseUrl) : LOGO_FALLBACK;

  const restLat = outletCoords?.lat ?? null;
  const restLng = outletCoords?.lng ?? null;

  // Apply 1.35x road factor for accurate distance
  const distanceKm = haversineKm(userLat, userLng, restLat, restLng, true);
  const distanceDisplay = formatDistanceKm(distanceKm);
  const estimatedTime = distanceKm == null
    ? null  // no distance = no time shown
    : estimateDeliveryMinutes(distanceKm, 20);

  return {
    _id: r._id,
    outletType: "restaurant",
    displayName: r.restaurantName,
    name: r.restaurantName,
    banner: bannerUrl,
    logo: logoUrl,
    address: r.address,
    latitude: restLat,
    longitude: restLng,
    deliveryMinutes: (r.deliveryMinutes || 10) + (r.avgPrepMinutes || 0),
    rating: r.rating || 0,
    reviewCount: r.reviewCount ?? r.totalReviews ?? 0,
    followerCount: followers.length,
    isFollowing: userId
      ? followers.some((f) => String(f?._id || f) === String(userId))
      : false,
    isOpen: r.isOpen !== false,
    isSponsored: Boolean(r.isSponsored),
    totalProducts: r.totalItems || 0,
    meta: `${r.totalMenus || 0} menus · ${r.totalItems || 0} dishes`,
    distance: distanceKm != null ? parseFloat(distanceKm.toFixed(2)) : null,
    distanceDisplay,
    estimatedTime,
    createdAt: r.createdAt,
  };
};

export const marketShopSearchSuggestions = async (req, res) => {
  try {
    const { marketId } = req.params;
    if (!isObjectId(marketId)) return sendError(res, "Invalid market id", 400);

    const q = String(req.query.q || req.query.search || "").trim();
    if (!q) return ok(res, { suggestions: [] });

    // Fetch all shops and restaurants in this market
    const [groceryShops, restaurants] = await Promise.all([
      GroceryShop.find({ marketId }).select("shopName address shopType").lean(),
      Restaurant.find({ marketId }).select("restaurantName address").lean(),
    ]);

    // Combine outlets with normalized structure
    const outlets = [
      ...groceryShops.map(s => ({ 
        _id: s._id, 
        name: s.shopName, 
        address: s.address,
        type: s.shopType || "grocery" 
      })),
      ...restaurants.map(r => ({ 
        _id: r._id, 
        name: r.restaurantName, 
        address: r.address,
        type: "restaurant" 
      })),
    ];

    // Use fuzzy search with typo tolerance
    const suggestions = rankSuggestions(q, outlets, {
      limit: 8,
      getLabel: (o) => o.name,
    }).map((o) => ({
      _id: o._id,
      label: o.name,
      address: o.address,
      type: o.type === "restaurant" ? "restaurant" : (o.type || "grocery"),
    }));

    ok(res, { suggestions });
  } catch (error) {
    sendError(res, error);
  }
};

export const listMarketOutlets = async (req, res) => {
  try {
    // Set cache-control headers to prevent client-side caching
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    
    const { marketId } = req.params;
    if (!isObjectId(marketId)) return sendError(res, "Invalid market id", 400);

    const market = await Market.findOne({ _id: marketId, status: "active" }).lean();
    if (!market) return sendError(res, "No Market Available", 404);

    const type = String(req.query.type || "all").toLowerCase();
    const page = Math.max(parseInt(req.query.page || "1", 10), 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit || "12", 10), 1), 48);
    const search = String(req.query.search || req.query.q || "").trim().toLowerCase();
    const minRating = Number(req.query.minRating || 0);
    const maxDistance = Number(req.query.maxDistance || req.query.maxDistanceKm || 0);
    const openOnly = req.query.openOnly === "true" || req.query.isOpen === "true";
    const followingOnly = req.query.followingOnly === "true";
    const userLat = req.query.userLat ? parseFloat(req.query.userLat) : null;
    const userLng = req.query.userLng ? parseFloat(req.query.userLng) : null;

    let outlets = [];

    const userId = req.userId || null;
    const baseUrl = apiBaseFromRequest(req);

    // All non-restaurant shop types
    const SHOP_TYPES = ["grocery","fashion","electronics","medical","beauty","home_kitchen","gifts_toys","books_stationery","jewellery","hardware","automobile"];
    const isShopType = SHOP_TYPES.includes(type);

    const fetchGroceryBranch = async () => {
      if (!(type === "all" || type === "grocery" || isShopType)) return [];
      const groceryFilter = { marketId };
      if (type === "grocery") {
        groceryFilter.$or = [
          { shopType: "grocery" },
          { shopType: { $exists: false } },
          { shopType: null },
        ];
      } else if (isShopType) {
        groceryFilter.shopType = type;
      }
      if (openOnly) groceryFilter.isOpen = true;

      const shops = await GroceryShop.find(groceryFilter).populate("ownerId").lean();
      if (!shops.length) return [];

      const shopIds = shops.map((s) => s._id);
      const [productCounts, productRatingMap, directRatingMap, shopCoordsList] = await Promise.all([
        GroceryProduct.aggregate([
          { $match: { shopId: { $in: shopIds } } },
          { $group: { _id: "$shopId", count: { $sum: 1 } } },
        ]),
        batchOutletProductRatingStats("grocery", shopIds),
        batchOutletDirectReviewStats(OUTLET_TARGET.GROCERY, shopIds),
        Promise.all(shops.map((s) => resolveOutletCoords(s, market))),
      ]);
      const productCountMap = Object.fromEntries(productCounts.map((pc) => [String(pc._id), pc.count]));

      return shops.map((s, index) => {
        const mapped = mapGroceryOutlet(s, userId, baseUrl, userLat, userLng, shopCoordsList[index]);
        const productCount = productCountMap[String(s._id)] || 0;
        const combined = combineReviewStats(directRatingMap[String(s._id)], productRatingMap[String(s._id)]);
        return {
          ...mapped,
          rating: combined.rating,
          reviewCount: combined.reviewCount,
          totalReviews: combined.reviewCount,
          outletAverageRating: combined.outletAverageRating,
          outletReviewCount: combined.outletReviewCount,
          productAverageRating: combined.productAverageRating,
          productReviewCount: combined.productReviewCount,
          totalProducts: productCount,
          meta: `${productCount} products`,
        };
      });
    };

    const fetchRestaurantBranch = async () => {
      if (!(type === "all" || type === "restaurant" || type === "restaurants")) return [];
      const restFilter = { marketId };
      if (openOnly) restFilter.isOpen = true;

      const restaurants = await Restaurant.find(restFilter).populate("ownerId").lean();
      if (!restaurants.length) return [];

      const restaurantIds = restaurants.map((r) => r._id);
      const [itemCounts, productRatingMap, directRatingMap, restaurantCoordsList] = await Promise.all([
        RestaurantItem.aggregate([
          { $match: { restaurantId: { $in: restaurantIds } } },
          { $group: { _id: "$restaurantId", count: { $sum: 1 } } },
        ]),
        batchOutletProductRatingStats("restaurant", restaurantIds),
        batchOutletDirectReviewStats(OUTLET_TARGET.RESTAURANT, restaurantIds),
        Promise.all(restaurants.map((r) => resolveOutletCoords(r, market))),
      ]);
      const itemCountMap = Object.fromEntries(itemCounts.map((ic) => [String(ic._id), ic.count]));

      return restaurants.map((r, index) => {
        const mapped = mapRestaurantOutlet(r, userId, baseUrl, userLat, userLng, restaurantCoordsList[index]);
        const itemCount = itemCountMap[String(r._id)] || 0;
        const combined = combineReviewStats(directRatingMap[String(r._id)], productRatingMap[String(r._id)]);
        return {
          ...mapped,
          rating: combined.rating,
          reviewCount: combined.reviewCount,
          totalReviews: combined.reviewCount,
          outletAverageRating: combined.outletAverageRating,
          outletReviewCount: combined.outletReviewCount,
          productAverageRating: combined.productAverageRating,
          productReviewCount: combined.productReviewCount,
          totalProducts: itemCount,
          meta: `${itemCount} dishes`,
        };
      });
    };

    const [groceryOutlets, restaurantOutlets, shopTypeCountsAgg, totalRestaurantsCount, openGroceryTotal, openRestaurantTotal] = await Promise.all([
      fetchGroceryBranch(),
      fetchRestaurantBranch(),
      GroceryShop.aggregate([
        { $match: { marketId: market._id } },
        { $group: { _id: { $ifNull: ["$shopType", "grocery"] }, count: { $sum: 1 } } },
      ]),
      Restaurant.countDocuments({ marketId }),
      GroceryShop.countDocuments({ marketId, isOpen: { $ne: false } }),
      Restaurant.countDocuments({ marketId, isOpen: { $ne: false } }),
    ]);

    outlets = [...groceryOutlets, ...restaurantOutlets];

    // Apply fuzzy search if query exists
    if (search) {
      outlets = rankSuggestions(search, outlets, {
        limit: 999,
        getLabel: (o) => `${o.displayName} ${o.address}`,
      });
    }
    if (minRating > 0) outlets = outlets.filter((o) => (o.rating || 0) >= minRating);
    if (followingOnly) outlets = outlets.filter((o) => o.isFollowing);
    if (maxDistance > 0 && Number.isFinite(userLat) && Number.isFinite(userLng)) {
      outlets = outlets.filter((o) => o.distance != null && o.distance <= maxDistance);
    }

    outlets.sort(resolveOutletSort(req.query.sort || "rating"));

    const total = outlets.length;
    const openCount = outlets.filter((o) => o.isOpen).length;
    const start = (page - 1) * limit;
    const data = outlets.slice(start, start + limit);

    const marketOut = market
      ? { ...market, banner: resolveMediaUrl(market.banner, baseUrl) }
      : market;

    const typeCounts = {};
    let totalGroceryAll = 0;
    for (const row of shopTypeCountsAgg) {
      const k = row?._id || "grocery";
      const cnt = Number(row.count || 0);
      if (cnt > 0) {
        typeCounts[k] = cnt;
        totalGroceryAll += cnt;
      }
    }
    if (totalRestaurantsCount > 0) {
      typeCounts.restaurant = totalRestaurantsCount;
    }

    ok(res, {
      market: marketOut,
      data,
      typeCounts,
      counts: {
        grocery: totalGroceryAll,
        restaurant: totalRestaurantsCount,
        open: openCount,
        openTotal: openGroceryTotal + openRestaurantTotal,
        total: totalGroceryAll + totalRestaurantsCount,
      },
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) || 1 },
    });
  } catch (error) {
    sendError(res, error);
  }
};

const productSort = (query) => {
  const map = {
    price_asc: "price",
    price: "price",
    price_desc: "-price",
    name: "name",
    name_desc: "-name",
    stock: "-stock",
    popular: "-soldCount -createdAt",
    newest: "-createdAt",
    latest: "-createdAt",
    featured: "-isFeatured -createdAt",
  };
  return map[query.sort] || query.sort || "-createdAt";
};

const itemSort = (query) => {
  const map = {
    price_asc: "price",
    price: "price",
    price_desc: "-price",
    name: "itemName",
    name_desc: "-itemName",
    newest: "-createdAt",
    latest: "-createdAt",
    popular: "-soldCount -createdAt",
    featured: "-isFeatured -createdAt",
    all: "-soldCount -isFeatured -createdAt",
  };
  return map[query.sort] || map[String(query.tab || "featured").toLowerCase()] || "-isFeatured -createdAt";
};

const buildGroceryBaseFilter = (req, shopId) => {
  const filter = { shopId };
  if (req.query.inStock === "true") filter.stock = { $gt: 0 };
  if (req.query.categoryId && isObjectId(req.query.categoryId)) filter.categoryId = req.query.categoryId;
  if (req.query.subCategoryId && isObjectId(req.query.subCategoryId)) filter.subCategoryId = req.query.subCategoryId;
  if (req.query.subSubCategoryId && isObjectId(req.query.subSubCategoryId)) filter.subSubCategoryId = req.query.subSubCategoryId;
  const minPrice = Number(req.query.minPrice || 0);
  const maxPrice = Number(req.query.maxPrice || 0);
  if (minPrice > 0 || maxPrice > 0) {
    filter.price = {};
    if (minPrice > 0) filter.price.$gte = minPrice;
    if (maxPrice > 0) filter.price.$lte = maxPrice;
  }
  if (req.query.onOffer === "true") {
    filter.$expr = {
      $and: [
        { $gt: [{ $ifNull: ["$discountPrice", 0] }, 0] },
        { $lt: [{ $ifNull: ["$discountPrice", 0] }, { $ifNull: ["$price", 0] }] },
      ],
    };
  }
  return filter;
};

export const listShopProductsCatalog = async (req, res) => {
  try {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");

    const { shopId } = req.params;
    if (!isObjectId(shopId)) return sendError(res, "Invalid shop id", 400);

    const baseUrl = apiBaseFromRequest(req);
    const page = Math.max(parseInt(req.query.page || "1", 10), 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit || "16", 10), 1), 60);
    const rawQuery = String(req.query.q || req.query.search || "").trim();
    const sortKey = String(req.query.sort || "").toLowerCase();
    const tab = String(req.query.tab || "all").toLowerCase();
    const minRating = Number(req.query.minRating || 0);
    const onOffer = req.query.onOffer === "true";

    const shopDoc = await GroceryShop.findById(shopId).populate("marketId ownerId").lean();
    if (!shopDoc) return sendError(res, "Grocery shop not found", 404);

    const [shopRaw, productStats, totalProducts, filterMeta] = await Promise.all([
      enrichOutletWithReviews(shopDoc, OUTLET_TARGET.GROCERY, req.userId),
      outletProductRatingStats("grocery", shopId),
      GroceryProduct.countDocuments({ shopId }),
      page === 1 ? buildShopFilterMeta(shopId) : Promise.resolve(null),
    ]);

    const combined = combineReviewStats(shopRaw, productStats);
    const shop = {
      ...shopRaw,
      shopBanner: shopRaw.shopBanner?.trim() ? resolveMediaUrl(shopRaw.shopBanner, baseUrl) : GROCERY_BANNER_FALLBACK,
      shopLogo: shopRaw.shopLogo?.trim() ? resolveMediaUrl(shopRaw.shopLogo, baseUrl) : LOGO_FALLBACK,
      ...combined,
      totalProducts,
    };

    const needsInMemory = Boolean(rawQuery) || sortKey === "discount" || sortKey === "rating";
    let productsWithShopData = [];
    let pagination = { page, limit, total: 0, totalPages: 1 };
    let searchMeta = null;
    let relatedItems = [];

    if (needsInMemory) {
      const baseFilter = buildGroceryBaseFilter(req, shopId);
      if (!rawQuery && tab === "featured") baseFilter.isFeatured = true;
      const rows = await GroceryProduct.find(baseFilter)
        .populate("categoryId subCategoryId subSubCategoryId")
        .limit(600)
        .lean();
      let enriched = await applyProductReviewStats(rows, baseUrl);
      const allPool = enriched;
      if (minRating > 0) enriched = enriched.filter((p) => Number(p.rating || p.averageRating || 0) >= minRating);
      if (onOffer) enriched = enriched.filter((p) => getDiscountPercent(p) > 0);

      if (rawQuery) {
        const searchRes = advancedFilterAndRankOutletItems(enriched, rawQuery, { kind: "grocery" });
        enriched = searchRes.items;
        searchMeta = {
          query: rawQuery,
          parsedPriceMax: searchRes.parsedPriceMax,
          parsedPriceMin: searchRes.parsedPriceMin,
          correctedHint: searchRes.correctedHint,
          matchMode: searchRes.matchMode,
          isRelatedFallback: searchRes.isRelatedFallback,
        };
        if (page === 1) {
          relatedItems = computeOutletRelatedItems(allPool, enriched, { kind: "grocery", limit: 8 }).map((p) => ({
            ...p,
            shopId,
            shopLatitude: shopDoc.latitude,
            shopLongitude: shopDoc.longitude,
          }));
        }
      }
      if (sortKey) {
        enriched = sortOutletItemsInMemory(enriched, sortKey, "grocery");
      } else if (!rawQuery) {
        enriched = sortOutletItemsInMemory(enriched, tab === "latest" ? "newest" : tab, "grocery");
      }
      const total = enriched.length;
      const start = (page - 1) * limit;
      productsWithShopData = enriched.slice(start, start + limit).map((p) => ({
        ...p,
        shopId,
        shopLatitude: shopDoc.latitude,
        shopLongitude: shopDoc.longitude,
      }));
      pagination = { page, limit, total, totalPages: Math.ceil(total / limit) || 1 };
    } else {
      const filter = await buildGroceryCatalogFilter(req, shopId);
      if (tab === "all") delete filter.isFeatured;
      const sort = req.query.sort ? productSort(req.query) : sortForCatalogTab(tab);
      const result = await paginate(GroceryProduct, filter, { ...req.query, page, limit, sort }, "categoryId subCategoryId subSubCategoryId");
      productsWithShopData = (await applyProductReviewStats(result.data || [], baseUrl)).map((p) => ({
        ...p,
        shopId,
        shopLatitude: shopDoc.latitude,
        shopLongitude: shopDoc.longitude,
      }));
      pagination = result.pagination;
    }

    ok(res, {
      shop,
      tab,
      ...(filterMeta ? { filterMeta } : {}),
      ...(searchMeta ? { searchMeta } : {}),
      ...(rawQuery && page === 1 ? { relatedItems } : {}),
      data: productsWithShopData,
      pagination,
    });
  } catch (error) {
    sendError(res, error);
  }
};

export const shopProductSearchSuggestions = async (req, res) => {
  try {
    const { shopId } = req.params;
    if (!isObjectId(shopId)) return sendError(res, "Invalid shop id", 400);

    const q = String(req.query.q || req.query.search || "").trim();
    if (!q) return ok(res, { suggestions: [] });

    const products = await GroceryProduct.find({ shopId })
      .select("name title keywords tags searchKeywords seoDescription attributes")
      .limit(200)
      .lean();

    const suggestions = rankSuggestions(q, products, {
      limit: 8,
      getLabel: (p) => {
        // Combine all SEO fields for better fuzzy matching
        const searchFields = [
          displayProductTitle(p, p.name),
          p.title || "",
          p.keywords || "",
          p.tags || "",
          p.searchKeywords || "",
          p.seoDescription || "",
          p.attributes || "",
        ].filter(Boolean).join(" ");
        return searchFields;
      },
    }).map((p) => ({
      _id: p._id,
      label: displayProductTitle(p, p.name),
      type: "product",
    }));

    ok(res, { suggestions });
  } catch (error) {
    sendError(res, error);
  }
};

export const searchShopProducts = async (req, res) => {
  try {
    const { shopId } = req.params;
    if (!isObjectId(shopId)) return sendError(res, "Invalid shop id", 400);

    const baseUrl = apiBaseFromRequest(req);
    const page = Math.max(parseInt(req.query.page || "1", 10), 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit || "16", 10), 1), 60);
    const queryLabel = String(req.query.q || req.query.search || "").trim();
    const sortKey = String(req.query.sort || "").toLowerCase();
    const minRating = Number(req.query.minRating || 0);
    const onOffer = req.query.onOffer === "true";

    const shopDoc = await GroceryShop.findById(shopId).populate("marketId ownerId").lean();
    if (!shopDoc) return sendError(res, "Grocery shop not found", 404);

    const [shopRaw, productStats, totalProducts, filterMeta] = await Promise.all([
      enrichOutletWithReviews(shopDoc, OUTLET_TARGET.GROCERY, req.userId),
      outletProductRatingStats("grocery", shopId),
      GroceryProduct.countDocuments({ shopId }),
      page === 1 ? buildShopFilterMeta(shopId) : Promise.resolve(null),
    ]);

    const combined = combineReviewStats(shopRaw, productStats);
    const shop = {
      ...shopRaw,
      shopBanner: shopRaw.shopBanner?.trim() ? resolveMediaUrl(shopRaw.shopBanner, baseUrl) : GROCERY_BANNER_FALLBACK,
      shopLogo: shopRaw.shopLogo?.trim() ? resolveMediaUrl(shopRaw.shopLogo, baseUrl) : LOGO_FALLBACK,
      ...combined,
      totalProducts,
    };

    const baseFilter = buildGroceryBaseFilter(req, shopId);
    const rows = await GroceryProduct.find(baseFilter)
      .populate("categoryId subCategoryId subSubCategoryId")
      .limit(600)
      .lean();
    let enriched = await applyProductReviewStats(rows, baseUrl);
    const allPool = enriched;
    if (minRating > 0) enriched = enriched.filter((p) => Number(p.rating || p.averageRating || 0) >= minRating);
    if (onOffer) enriched = enriched.filter((p) => getDiscountPercent(p) > 0);

    const searchRes = advancedFilterAndRankOutletItems(enriched, queryLabel, { kind: "grocery" });
    enriched = searchRes.items;
    const relatedItems = queryLabel && page === 1
      ? computeOutletRelatedItems(allPool, enriched, { kind: "grocery", limit: 8 }).map((p) => ({
          ...p,
          shopId,
          shopLatitude: shopDoc.latitude,
          shopLongitude: shopDoc.longitude,
        }))
      : [];
    if (sortKey) enriched = sortOutletItemsInMemory(enriched, sortKey, "grocery");

    const total = enriched.length;
    const start = (page - 1) * limit;
    const productsWithShopData = enriched.slice(start, start + limit).map((p) => ({
      ...p,
      shopId,
      shopLatitude: shopDoc.latitude,
      shopLongitude: shopDoc.longitude,
    }));

    ok(res, {
      shop,
      query: queryLabel,
      searchMeta: {
        query: queryLabel,
        parsedPriceMax: searchRes.parsedPriceMax,
        parsedPriceMin: searchRes.parsedPriceMin,
        correctedHint: searchRes.correctedHint,
        matchMode: searchRes.matchMode,
        isRelatedFallback: searchRes.isRelatedFallback,
      },
      ...(queryLabel && page === 1 ? { relatedItems } : {}),
      ...(filterMeta ? { filterMeta } : {}),
      data: productsWithShopData,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) || 1 },
    });
  } catch (error) {
    sendError(res, error);
  }
};

const getRestaurantItemFoodType = (item = {}) => {
  const direct = String(item.foodType || item.food_type || item.foodtype || "").trim();
  if (direct) return direct;

  const specs = Array.isArray(item.specifications) ? item.specifications : [];
  const spec = specs.find((row) => {
    const key = String(row?.key || row?.name || row?.label || "").trim().toLowerCase();
    return key === "food type" || key === "foodtype" || key === "food_type";
  });

  return String(spec?.value || spec?.text || "").trim();
};

const buildRestaurantCatalogFilter = async (req, restaurantId) => {
  const filter = buildQuery({ ...req.query, restaurantId }, ["itemName", "description", "title", "keywords", "tags", "searchKeywords", "seoDescription", "attributes"]);
  const tab = String(req.query.tab || "featured").toLowerCase();
  const hasSearchQuery = Boolean(String(req.query.q || req.query.search || "").trim());
  
  // Only apply tab filter if NOT searching
  if (tab === "featured" && !hasSearchQuery) filter.isFeatured = true;
  
  if (req.query.availableOnly === "true" || req.query.inStock === "true") filter.isAvailable = { $ne: false };
  if (req.query.menuId && isObjectId(req.query.menuId)) filter.menuId = req.query.menuId;
  if (req.query.categoryId && isObjectId(req.query.categoryId)) filter.categoryId = req.query.categoryId;
  if (req.query.subCategoryId && isObjectId(req.query.subCategoryId)) filter.subCategoryId = req.query.subCategoryId;
  if (req.query.subSubCategoryId && isObjectId(req.query.subSubCategoryId)) filter.subSubCategoryId = req.query.subSubCategoryId;
  if (req.query.foodType) {
    const escapedFoodType = String(req.query.foodType).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (escapedFoodType) {
      filter.$and = [
        ...(filter.$and || []),
        {
          $or: [
            { foodType: { $regex: `^${escapedFoodType}$`, $options: "i" } },
            {
              specifications: {
                $elemMatch: {
                  key: { $regex: "^food[ _-]*type$", $options: "i" },
                  value: { $regex: `^${escapedFoodType}$`, $options: "i" },
                },
              },
            },
          ],
        },
      ];
    }
  }
  if (req.query.minPrice) filter.price = { ...(filter.price || {}), $gte: Number(req.query.minPrice) };
  if (req.query.maxPrice) filter.price = { ...(filter.price || {}), $lte: Number(req.query.maxPrice) };
  const minRating = Number(req.query.minRating || 0);
  if (minRating > 0) {
    const rated = await ReviewModel.aggregate([
      { $match: { productId: { $exists: true, $ne: "" } } },
      { $addFields: { _rNum: { $convert: { input: "$rating", to: "double", onError: 0, onNull: 0 } } } },
      { $group: { _id: "$productId", avg: { $avg: "$_rNum" } } },
      { $match: { avg: { $gte: minRating } } },
    ]);
    const ids = rated.map((r) => r._id).filter((id) => isObjectId(id));
    filter._id = ids.length ? { $in: ids } : { $in: [] };
  }
  if (req.query.onOffer === "true") {
    filter.$expr = {
      $and: [
        { $gt: [{ $ifNull: ["$discountPrice", 0] }, 0] },
        { $lt: [{ $ifNull: ["$discountPrice", 0] }, { $ifNull: ["$price", 0] }] },
      ],
    };
  }
  return filter;
};

const buildRestaurantFilterMeta = async (restaurantId) => {
  const [rows, menus] = await Promise.all([
    RestaurantItem.find({ restaurantId })
      .select("price soldCount categoryId subCategoryId subSubCategoryId menuId foodType specifications")
      .populate("categoryId subCategoryId subSubCategoryId")
      .lean(),
    RestaurantMenu.find({ restaurantId }).select("_id menuName").limit(100).lean(),
  ]);
  
  const catMap = new Map();
  const subMap = new Map();
  const menuMap = new Map();
  const subSubMap = new Map();
  const foodTypeMap = new Map();
  let minPrice = null;
  let maxPrice = null;

  menus.forEach((menu) => {
    menuMap.set(String(menu._id), {
      _id: menu._id,
      name: menu.menuName,
      totalSold: 0,
      itemCount: 0,
    });
  });
  
  rows.forEach((row) => {
    const price = Number(row.price || 0);
    const sold = Math.max(0, Number(row.soldCount || 0));
    if (price > 0) {
      minPrice = minPrice === null ? price : Math.min(minPrice, price);
      maxPrice = maxPrice === null ? price : Math.max(maxPrice, price);
    }
    if (row.menuId) {
      const mk = String(row.menuId?._id || row.menuId);
      const prevMenu = menuMap.get(mk);
      if (prevMenu) {
        prevMenu.totalSold += sold;
        prevMenu.itemCount += 1;
        menuMap.set(mk, prevMenu);
      }
    }
    if (row.categoryId?._id) {
      const k = String(row.categoryId._id);
      const prev = catMap.get(k) || {
        _id: row.categoryId._id,
        name: row.categoryId.name,
        totalSold: 0,
        itemCount: 0,
      };
      prev.totalSold += sold;
      prev.itemCount += 1;
      catMap.set(k, prev);
    }
    if (row.subCategoryId?._id) {
      const k = String(row.subCategoryId._id);
      const prev = subMap.get(k) || {
        _id: row.subCategoryId._id,
        name: row.subCategoryId.name,
        parentId: row.subCategoryId.parentId,
        totalSold: 0,
        itemCount: 0,
      };
      prev.totalSold += sold;
      prev.itemCount += 1;
      subMap.set(k, prev);
    }
    if (row.subSubCategoryId?._id) {
      const k = String(row.subSubCategoryId._id);
      const prev = subSubMap.get(k) || {
        _id: row.subSubCategoryId._id,
        name: row.subSubCategoryId.name,
        categoryId: row.subSubCategoryId.categoryId,
        subCategoryId: row.subSubCategoryId.subCategoryId,
        totalSold: 0,
        itemCount: 0,
      };
      prev.totalSold += sold;
      prev.itemCount += 1;
      subSubMap.set(k, prev);
    }
    const foodType = getRestaurantItemFoodType(row);
    if (foodType) foodTypeMap.set(foodType.toLowerCase(), { _id: foodType, name: foodType });
  });
  
  return {
    categories: [...catMap.values()].sort(bySalesDesc),
    subCategories: [...subMap.values()].sort(bySalesDesc),
    subSubCategories: [...subSubMap.values()].sort(bySalesDesc),
    menus: [...menuMap.values()].sort(bySalesDesc),
    foodTypes: [...foodTypeMap.values()].sort((a, b) => a.name.localeCompare(b.name)),
    priceRange: { min: minPrice ?? 0, max: maxPrice ?? 0 },
  };
};

const buildRestaurantBaseFilter = (req, restaurantId) => {
  const filter = { restaurantId };
  if (req.query.availableOnly === "true" || req.query.inStock === "true") filter.isAvailable = { $ne: false };
  if (req.query.menuId && isObjectId(req.query.menuId)) filter.menuId = req.query.menuId;
  if (req.query.categoryId && isObjectId(req.query.categoryId)) filter.categoryId = req.query.categoryId;
  if (req.query.subCategoryId && isObjectId(req.query.subCategoryId)) filter.subCategoryId = req.query.subCategoryId;
  if (req.query.subSubCategoryId && isObjectId(req.query.subSubCategoryId)) filter.subSubCategoryId = req.query.subSubCategoryId;
  if (req.query.foodType) {
    const escapedFoodType = String(req.query.foodType).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (escapedFoodType) {
      filter.$and = [
        ...(filter.$and || []),
        {
          $or: [
            { foodType: { $regex: `^${escapedFoodType}$`, $options: "i" } },
            {
              specifications: {
                $elemMatch: {
                  key: { $regex: "^food[ _-]*type$", $options: "i" },
                  value: { $regex: `^${escapedFoodType}$`, $options: "i" },
                },
              },
            },
          ],
        },
      ];
    }
  }
  if (req.query.minPrice) filter.price = { ...(filter.price || {}), $gte: Number(req.query.minPrice) };
  if (req.query.maxPrice) filter.price = { ...(filter.price || {}), $lte: Number(req.query.maxPrice) };
  if (req.query.onOffer === "true") {
    filter.$expr = {
      $and: [
        { $gt: [{ $ifNull: ["$discountPrice", 0] }, 0] },
        { $lt: [{ $ifNull: ["$discountPrice", 0] }, { $ifNull: ["$price", 0] }] },
      ],
    };
  }
  return filter;
};

export const listRestaurantItemsCatalog = async (req, res) => {
  try {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");

    const { restaurantId } = req.params;
    if (!isObjectId(restaurantId)) return sendError(res, "Invalid restaurant id", 400);

    const baseUrl = apiBaseFromRequest(req);
    const page = Math.max(parseInt(req.query.page || "1", 10), 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit || "16", 10), 1), 60);
    const queryLabel = String(req.query.q || req.query.search || "").trim();
    const tab = String(req.query.tab || "all").toLowerCase();
    const sortKey = String(req.query.sort || "").toLowerCase();
    const minRating = Number(req.query.minRating || 0);
    const onOffer = req.query.onOffer === "true";

    const restaurantDoc = await Restaurant.findById(restaurantId).populate("marketId ownerId").lean();
    if (!restaurantDoc) return sendError(res, "Restaurant not found", 404);

    const [restaurant, productStats, totalItems, totalMenus, filterMeta] = await Promise.all([
      enrichOutletWithReviews(restaurantDoc, OUTLET_TARGET.RESTAURANT, req.userId),
      outletProductRatingStats("restaurant", restaurantId),
      RestaurantItem.countDocuments({ restaurantId }),
      RestaurantMenu.countDocuments({ restaurantId }),
      page === 1 ? buildRestaurantFilterMeta(restaurantId) : Promise.resolve(null),
    ]);

    const combined = combineReviewStats(restaurant, productStats);
    const normalizedRestaurant = {
      ...restaurant,
      ...combined,
      totalItems,
      totalMenus,
      restaurantBanner: restaurant.restaurantBanner?.trim() ? resolveMediaUrl(restaurant.restaurantBanner, baseUrl) : RESTAURANT_BANNER_FALLBACK,
      restaurantLogo: restaurant.restaurantLogo?.trim() ? resolveMediaUrl(restaurant.restaurantLogo, baseUrl) : LOGO_FALLBACK,
    };

    const mapAndRateItems = async (rawItems = []) => {
      const productIds = rawItems.map((item) => String(item._id));
      const reviewsAgg = productIds.length
        ? await ReviewModel.aggregate([
            { $match: { productId: { $in: productIds } } },
            { $addFields: { _rNum: { $convert: { input: "$rating", to: "double", onError: 0, onNull: 0 } } } },
            { $group: { _id: "$productId", averageRating: { $avg: "$_rNum" }, reviewCount: { $sum: 1 } } },
          ])
        : [];
      const productRatings = {};
      reviewsAgg.forEach((r) => {
        productRatings[r._id] = {
          rating: r.averageRating ? Number(Number(r.averageRating).toFixed(1)) : 0,
          reviewCount: r.reviewCount || 0,
        };
      });

      return rawItems.map((item) => {
        const selling = item.discountPrice > 0 ? item.discountPrice : item.price;
        const discount = item.discountPrice > 0 && item.price > item.discountPrice
          ? Math.round(((item.price - item.discountPrice) / item.price) * 100)
          : 0;
        const itemRating = productRatings[String(item._id)] || { rating: 0, reviewCount: 0 };
        return {
          ...item,
          foodType: getRestaurantItemFoodType(item),
          image: resolveMediaUrl(item.image, baseUrl),
          price: selling,
          oldPrice: item.price,
          mrp: item.price,
          discount,
          productOptions: item.productOptions || [],
          restaurantId,
          restaurantLatitude: restaurantDoc.latitude,
          restaurantLongitude: restaurantDoc.longitude,
          rating: itemRating.rating,
          averageRating: itemRating.rating,
          reviewCount: itemRating.reviewCount,
          totalReviews: itemRating.reviewCount,
        };
      });
    };

    const needsInMemory = Boolean(queryLabel) || sortKey === "discount" || sortKey === "rating";
    let data = [];
    let pagination = { page, limit, total: 0, totalPages: 1 };
    let searchMeta = null;
    let relatedItems = [];

    if (needsInMemory) {
      const baseFilter = buildRestaurantBaseFilter(req, restaurantId);
      if (!queryLabel && tab === "featured") baseFilter.isFeatured = true;
      const rows = await RestaurantItem.find(baseFilter)
        .populate("categoryId subCategoryId subSubCategoryId menuId")
        .limit(600)
        .lean();
      let enriched = await mapAndRateItems(rows);
      const allPool = enriched;
      if (minRating > 0) enriched = enriched.filter((it) => Number(it.rating || it.averageRating || 0) >= minRating);
      if (onOffer) enriched = enriched.filter((it) => getDiscountPercent(it) > 0);

      if (queryLabel) {
        const searchRes = advancedFilterAndRankOutletItems(enriched, queryLabel, { kind: "restaurant" });
        enriched = searchRes.items;
        searchMeta = {
          query: queryLabel,
          parsedPriceMax: searchRes.parsedPriceMax,
          parsedPriceMin: searchRes.parsedPriceMin,
          correctedHint: searchRes.correctedHint,
          matchMode: searchRes.matchMode,
          isRelatedFallback: searchRes.isRelatedFallback,
        };
        if (page === 1) {
          relatedItems = computeOutletRelatedItems(allPool, enriched, { kind: "restaurant", limit: 8 });
        }
      }
      if (sortKey) {
        enriched = sortOutletItemsInMemory(enriched, sortKey, "restaurant");
      } else if (!queryLabel) {
        enriched = sortOutletItemsInMemory(enriched, tab === "latest" ? "newest" : tab, "restaurant");
      }
      const total = enriched.length;
      const start = (page - 1) * limit;
      data = enriched.slice(start, start + limit);
      pagination = { page, limit, total, totalPages: Math.ceil(total / limit) || 1 };
    } else {
      const filter = await buildRestaurantCatalogFilter(req, restaurantId);
      if (tab === "all") delete filter.isFeatured;
      const sort = req.query.sort ? itemSort(req.query) : itemSort({ tab });
      const result = await paginate(RestaurantItem, filter, { ...req.query, page, limit, sort }, "categoryId subCategoryId subSubCategoryId menuId");
      data = await mapAndRateItems(result.data || []);
      pagination = result.pagination;
    }

    ok(res, {
      restaurant: normalizedRestaurant,
      tab,
      ...(filterMeta ? { filterMeta } : {}),
      ...(searchMeta ? { searchMeta } : {}),
      ...(queryLabel && page === 1 ? { relatedItems } : {}),
      data,
      pagination,
    });
  } catch (error) {
    sendError(res, error);
  }
};

export const restaurantItemSearchSuggestions = async (req, res) => {
  try {
    const { restaurantId } = req.params;
    if (!isObjectId(restaurantId)) return sendError(res, "Invalid restaurant id", 400);
    const q = String(req.query.q || req.query.search || "").trim();
    if (!q) return ok(res, { suggestions: [] });
    const items = await RestaurantItem.find({ restaurantId }).select("itemName title keywords tags searchKeywords seoDescription attributes").limit(200).lean();
    const suggestions = rankSuggestions(q, items, {
      limit: 8,
      getLabel: (p) => {
        // Combine all SEO fields for better fuzzy matching
        const searchFields = [
          displayProductTitle(p, p.itemName),
          p.title || "",
          p.keywords || "",
          p.tags || "",
          p.searchKeywords || "",
          p.seoDescription || "",
          p.attributes || "",
        ].filter(Boolean).join(" ");
        return searchFields;
      },
    }).map((p) => ({ _id: p._id, label: displayProductTitle(p, p.itemName), type: "dish" }));
    ok(res, { suggestions });
  } catch (error) {
    sendError(res, error);
  }
};

const reviewStats = async (productId) => {
  const [totalReviews, statsAgg] = await Promise.all([
    ReviewModel.countDocuments({ productId: String(productId) }),
    ReviewModel.aggregate([
      { $match: { productId: String(productId) } },
      {
        $addFields: {
          _rNum: { $convert: { input: "$rating", to: "double", onError: 0, onNull: 0 } },
        },
      },
      {
        $group: {
          _id: null,
          sum: { $sum: "$_rNum" },
          count: { $sum: 1 },
        },
      },
    ]),
  ]);
  const s = statsAgg[0];
  const averageRating = s?.count
    ? Number((s.sum / s.count).toFixed(1))
    : 0;
  return { averageRating, totalReviews };
};

const buildSpecs = (entity, category, subCategory, extra = []) =>
  mergeSpecifications(entity.specifications, [
    category?.name ? { key: "Category", value: category.name } : null,
    subCategory?.name ? { key: "Sub category", value: subCategory.name } : null,
    ...extra,
  ]);

  const resolveProductImages = (entity, baseUrl) => {
  const raw = Array.isArray(entity?.images) ? entity.images.filter(Boolean) : [];
  if (entity?.image && !raw.includes(entity.image)) raw.unshift(entity.image);
  return [...new Set(raw)].map((image) => resolveMediaUrl(image, baseUrl)).filter(Boolean);
};

export const getGroceryProductStorefront = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isObjectId(id)) return sendError(res, "Invalid product id", 400);

    const baseUrl = apiBaseFromRequest(req);
    const product = await GroceryProduct.findById(id)
      .populate("categoryId subCategoryId subSubCategoryId")
      .lean();
    if (!product) return sendError(res, "Product not found", 404);

    const relatedPage = Math.max(parseInt(req.query.relatedPage || req.query.page || "1", 10), 1);
    const relatedLimit = Math.min(Math.max(parseInt(req.query.relatedLimit || req.query.limit || "8", 10), 1), 24);
    const relatedSkip = (relatedPage - 1) * relatedLimit;
    const relatedFilter = { shopId: product.shopId, _id: { $ne: product._id } };

    const [shop, { averageRating, totalReviews }, related, relatedTotal] = await Promise.all([
      GroceryShop.findById(product.shopId).populate("marketId").lean(),
      reviewStats(id),
      GroceryProduct.find(relatedFilter)
        .sort({ soldCount: -1, isFeatured: -1, createdAt: -1 })
        .skip(relatedSkip)
        .limit(relatedLimit)
        .lean(),
      GroceryProduct.countDocuments(relatedFilter),
    ]);
    const displayName = displayProductTitle(product, product.name);

    const sellingPrice = product.discountPrice > 0 ? product.discountPrice : product.price;
    const discount =
      product.discountPrice > 0 && product.price > product.discountPrice
        ? Math.round(((product.price - product.discountPrice) / product.price) * 100)
        : 0;

    const mergedSpecs = buildSpecs(product, product.categoryId, product.subCategoryId, [
      { key: "Sold by", value: shop?.shopName },
      { key: "Stock", value: String(product.stock ?? 0) },
    ]);
    const { productOptions, displaySpecs } = buildProductOptionsFromSpecs(mergedSpecs, product.productOptions);
    const productImages = resolveProductImages(product, baseUrl);
    const imageUrl = productImages[0] || resolveMediaUrl(product.image, baseUrl);

    ok(res, {
      kind: "grocery",
      product: {
        _id: product._id,
        name: displayName,
        title: displayName,
        internalName: product.name,
        description: product.description,
        image: imageUrl,
        images: productImages.length ? productImages : (imageUrl ? [imageUrl] : []),
        price: sellingPrice,
        oldPrice: product.price,
        mrp: product.price,
        discount,
        stock: product.stock,
        countInStock: product.stock,
        soldCount: product.soldCount || 0,
        isFeatured: Boolean(product.isFeatured),
        rating: averageRating || shop?.rating || 0,
        brand: shop?.shopName,
        shopId: shop?._id,
        marketId: shop?.marketId?._id || shop?.marketId,
        isGoMarket: true,
        goMarketKind: "grocery",
        productOptions,
      },
      shop: shop
        ? {
            ...shop,
            shopBanner: shop.shopBanner?.trim() ? resolveMediaUrl(shop.shopBanner, baseUrl) : GROCERY_BANNER_FALLBACK,
            shopLogo: shop.shopLogo?.trim() ? resolveMediaUrl(shop.shopLogo, baseUrl) : LOGO_FALLBACK,
          }
        : shop,
      specifications: displaySpecs,
      averageRating,
      totalReviews,
      related: (await applyProductReviewStats(related, baseUrl)).map((p) => ({
        _id: p._id,
        name: displayProductTitle({ name: p.name, title: p.title }, p.name),
        image: p.image,
        images: p.images,
        price: p.price,
        oldPrice: p.oldPrice,
        mrp: p.mrp,
        discount: p.discount,
        stock: p.stock || p.countInStock,
        description: p.description,
        rating: p.averageRating || p.rating || 0,
        averageRating: p.averageRating || p.rating || 0,
        reviewCount: p.totalReviews || 0,
        totalReviews: p.totalReviews || 0,
        goMarketKind: "grocery",
      })),
      relatedPagination: {
        page: relatedPage,
        limit: relatedLimit,
        total: relatedTotal,
        totalPages: Math.ceil(relatedTotal / relatedLimit) || 1,
      },
    });
  } catch (error) {
    sendError(res, error);
  }
};

export const getRestaurantItemStorefront = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isObjectId(id)) return sendError(res, "Invalid item id", 400);

    const baseUrl = apiBaseFromRequest(req);
    const item = await RestaurantItem.findById(id)
      .populate("categoryId subCategoryId subSubCategoryId menuId")
      .lean();
    if (!item) return sendError(res, "Item not found", 404);

    const relatedPage = Math.max(parseInt(req.query.relatedPage || req.query.page || "1", 10), 1);
    const relatedLimit = Math.min(Math.max(parseInt(req.query.relatedLimit || req.query.limit || "8", 10), 1), 24);
    const relatedSkip = (relatedPage - 1) * relatedLimit;
    const relatedFilter = {
      restaurantId: item.restaurantId,
      _id: { $ne: item._id },
      isAvailable: { $ne: false },
    };

    const [restaurant, { averageRating, totalReviews }, related, relatedTotal] = await Promise.all([
      Restaurant.findById(item.restaurantId).populate("marketId").lean(),
      reviewStats(id),
      RestaurantItem.find(relatedFilter)
        .sort({ soldCount: -1, isFeatured: -1, createdAt: -1 })
        .skip(relatedSkip)
        .limit(relatedLimit)
        .lean(),
      RestaurantItem.countDocuments(relatedFilter),
    ]);
    const displayName = displayProductTitle(item, item.itemName);

      const sellingPrice = item.discountPrice > 0 ? item.discountPrice : item.price;
    const discount = item.discountPrice > 0 && item.price > item.discountPrice
      ? Math.round(((item.price - item.discountPrice) / item.price) * 100)
      : 0;
    const mergedSpecs = buildSpecs(item, item.categoryId, item.subCategoryId, [
      { key: "Restaurant", value: restaurant?.restaurantName },
      item.menuId?.menuName ? { key: "Menu", value: item.menuId.menuName } : null,
      { key: "Availability", value: item.isAvailable === false ? "Unavailable" : "Available" },
    ]);
    const { productOptions, displaySpecs } = buildProductOptionsFromSpecs(mergedSpecs, item.productOptions);
    const productImages = resolveProductImages(item, baseUrl);
    const imageUrl = productImages[0] || resolveMediaUrl(item.image, baseUrl);


    ok(res, {
      kind: "restaurant",
      product: {
        _id: item._id,
        name: displayName,
        title: displayName,
        internalName: item.itemName,
        description: item.description,
        image: imageUrl,
        images: productImages.length ? productImages : (imageUrl ? [imageUrl] : []),
        price: sellingPrice,
        oldPrice: item.price,
        mrp: item.price,
        discount,
        stock: item.isAvailable === false ? 0 : 99,
        countInStock: item.isAvailable === false ? 0 : 99,
        isAvailable: item.isAvailable !== false,
        soldCount: item.soldCount || 0,
        isFeatured: Boolean(item.isFeatured),
        rating: averageRating || restaurant?.rating || 0,
        brand: restaurant?.restaurantName,
        restaurantId: restaurant?._id,
        marketId: restaurant?.marketId?._id || restaurant?.marketId,
        isGoMarket: true,
        goMarketKind: "restaurant",
        productOptions,
        foodType: getRestaurantItemFoodType(item),
      },
      restaurant: restaurant
        ? {
            ...restaurant,
            restaurantBanner: restaurant.restaurantBanner?.trim() ? resolveMediaUrl(restaurant.restaurantBanner, baseUrl) : RESTAURANT_BANNER_FALLBACK,
            restaurantLogo: restaurant.restaurantLogo?.trim() ? resolveMediaUrl(restaurant.restaurantLogo, baseUrl) : LOGO_FALLBACK,
          }
        : restaurant,
      specifications: displaySpecs,
      averageRating,
      totalReviews,
      related: await (async () => {
        const statsMap = await productReviewStatsForIds(related.map((p) => p._id));
        return related.map((p) => {
          const stats = statsMap.get(String(p._id));
          const selling = p.discountPrice > 0 ? p.discountPrice : p.price;
          const discount = p.discountPrice > 0 && p.price > p.discountPrice 
            ? Math.round(((p.price - p.discountPrice) / p.price) * 100) 
            : 0;
          return {
            _id: p._id,
            name: p.itemName,
            image: resolveProductImages(p, baseUrl)[0] || resolveMediaUrl(p.image, baseUrl),
            price: selling,
            oldPrice: p.price,
            discount,
            isAvailable: p.isAvailable !== false,
            description: p.description,
            rating: stats?.averageRating || 0,
            averageRating: stats?.averageRating || 0,
            reviewCount: stats?.totalReviews || 0,
            totalReviews: stats?.totalReviews || 0,
            goMarketKind: "restaurant",
            foodType: getRestaurantItemFoodType(p),
          };
        });
      })(),
      relatedPagination: {
        page: relatedPage,
        limit: relatedLimit,
        total: relatedTotal,
        totalPages: Math.ceil(relatedTotal / relatedLimit) || 1,
      },
    });
  } catch (error) {
    sendError(res, error);
  }
};


/**
 * Get default search content for shop (dynamic trending from actual categories/products + popular products)
 */
export const shopSearchDefaults = async (req, res) => {
  try {
    const { shopId } = req.params;
    if (!isObjectId(shopId)) return sendError(res, "Invalid shop id", 400);

    const baseUrl = apiBaseFromRequest(req);

    let popularProducts = await GroceryProduct.find({
      shopId,
      $or: [{ isFeatured: true }, { soldCount: { $gt: 0 } }],
    })
      .select("_id name price discountPrice image soldCount rating stock brand categoryId productOptions")
      .populate("categoryId", "name")
      .sort("-soldCount -isFeatured -createdAt")
      .limit(10)
      .lean();

    if (popularProducts.length < 6) {
      const existingIds = popularProducts.map((p) => p._id);
      const fallbackRows = await GroceryProduct.find({
        shopId,
        _id: { $nin: existingIds },
      })
        .select("_id name price discountPrice image soldCount rating stock brand categoryId productOptions")
        .populate("categoryId", "name")
        .sort("-createdAt")
        .limit(10 - popularProducts.length)
        .lean();
      popularProducts = [...popularProducts, ...fallbackRows];
    }

    const trendingSet = new Set();
    for (const p of popularProducts) {
      const catName = String(p.categoryId?.name || "").trim();
      if (catName && catName.length <= 24) trendingSet.add(catName);
      if (trendingSet.size >= 4) break;
    }
    for (const p of popularProducts) {
      const shortName = String(p.name || "").split(/[-–(]/)[0].trim().split(/\s+/).slice(0, 2).join(" ");
      if (shortName && shortName.length >= 2 && shortName.length <= 22) trendingSet.add(shortName);
      if (trendingSet.size >= 8) break;
    }
    const trendingSearches = [...trendingSet].slice(0, 8);

    const statsMap = await productReviewStatsForIds(popularProducts.map((p) => p._id));

    const data = {
      recentSearches: [],
      trendingSearches,
      topSearches: trendingSearches.slice(0, 5),
      popularProducts: popularProducts.map((p) => {
        const sell = p.discountPrice > 0 ? p.discountPrice : p.price;
        const disc = p.discountPrice > 0 && p.price > p.discountPrice
          ? Math.round(((p.price - p.discountPrice) / p.price) * 100)
          : 0;
        const rs = statsMap.get(String(p._id));
        return {
          _id: p._id,
          name: p.name,
          brand: p.brand || "",
          categoryName: p.categoryId?.name || "",
          price: sell,
          oldPrice: p.price,
          discount: disc,
          stock: p.stock ?? 99,
          image: resolveMediaUrl(p.image, baseUrl),
          rating: rs?.averageRating || p.rating || 0,
          reviewCount: rs?.totalReviews || 0,
          productOptions: p.productOptions || [],
        };
      }),
    };

    ok(res, { data });
  } catch (error) {
    sendError(res, error);
  }
};

/**
 * Enhanced shop search suggestions with typo/Hinglish/category matching + rich product previews
 */
export const shopSearchSuggestionsEnhanced = async (req, res) => {
  try {
    const { shopId } = req.params;
    if (!isObjectId(shopId)) return sendError(res, "Invalid shop id", 400);

    const q = String(req.query.q || req.query.search || "").trim();
    if (!q) return ok(res, { data: { suggestions: [], popularProducts: [], categorySuggestions: [] } });

    const baseUrl = apiBaseFromRequest(req);

    const products = await GroceryProduct.find({ shopId })
      .select("_id name title brand keywords tags searchKeywords seoDescription attributes price discountPrice image soldCount isFeatured rating stock categoryId subCategoryId productOptions")
      .populate("categoryId subCategoryId", "name")
      .limit(400)
      .lean();

    let suggestionItems = rankSuggestions(q, products, {
      limit: 8,
      getLabel: (p) =>
        [
          displayProductTitle(p, p.name),
          p.brand || "",
          p.categoryId?.name || "",
          p.subCategoryId?.name || "",
          p.title || "",
          p.keywords || "",
          p.tags || "",
          p.searchKeywords || "",
          p.seoDescription || "",
          p.attributes || "",
        ].filter(Boolean).join(" "),
    });

    let correctedHint = null;
    let matchMode = "exact";

    if (suggestionItems.length < 5) {
      const smart = advancedFilterAndRankOutletItems(products, q, { kind: "grocery" });
      correctedHint = smart.correctedHint || null;
      matchMode = smart.matchMode || "exact";
      const seen = new Set(suggestionItems.map((x) => String(x._id)));
      for (const it of smart.items) {
        if (!seen.has(String(it._id))) {
          suggestionItems.push(it);
          seen.add(String(it._id));
        }
        if (suggestionItems.length >= 8) break;
      }
    }

    const qLow = q.toLowerCase();
    const catMap = new Map();
    for (const p of products) {
      const cat = p.categoryId;
      if (cat?._id && cat.name) {
        const cn = String(cat.name).toLowerCase();
        if (cn.includes(qLow) || diceSimilarity(qLow, cn) >= 0.45) {
          catMap.set(String(cat._id), { _id: cat._id, name: cat.name });
        }
      }
    }
    const categorySuggestions = [...catMap.values()].slice(0, 4);

    const suggestions = suggestionItems.map((p) => ({
      _id: p._id,
      label: displayProductTitle(p, p.name),
      type: "product",
      subtitle: p.categoryId?.name || p.brand || "",
      categoryId: p.categoryId?._id || "",
    }));

    const topPreview = suggestionItems.slice(0, 6);
    const statsMap = await productReviewStatsForIds(topPreview.map((p) => p._id));
    const popularProducts = topPreview.map((p) => {
      const sell = p.discountPrice > 0 ? p.discountPrice : p.price;
      const disc = p.discountPrice > 0 && p.price > p.discountPrice
        ? Math.round(((p.price - p.discountPrice) / p.price) * 100)
        : 0;
      const rs = statsMap.get(String(p._id));
      return {
        _id: p._id,
        name: displayProductTitle(p, p.name),
        brand: p.brand || "",
        categoryName: p.categoryId?.name || "",
        price: sell,
        oldPrice: p.price,
        discount: disc,
        stock: p.stock ?? 99,
        image: resolveMediaUrl(p.image, baseUrl),
        soldCount: p.soldCount || 0,
        rating: rs?.averageRating || p.rating || 0,
        reviewCount: rs?.totalReviews || 0,
        productOptions: p.productOptions || [],
      };
    });

    ok(res, {
      data: {
        suggestions,
        popularProducts,
        categorySuggestions,
        correctedHint,
        matchMode,
        trendingSearches: [],
        topSearches: [],
      },
    });
  } catch (error) {
    sendError(res, error);
  }
};

/**
 * Restaurant search defaults (dynamic trending from actual menus/categories/dishes)
 */
export const restaurantSearchDefaults = async (req, res) => {
  try {
    const { restaurantId } = req.params;
    if (!isObjectId(restaurantId)) return sendError(res, "Invalid restaurant id", 400);

    const baseUrl = apiBaseFromRequest(req);

    let popularItems = await RestaurantItem.find({
      restaurantId,
      $or: [{ isFeatured: true }, { soldCount: { $gt: 0 } }],
    })
      .select("_id itemName price discountPrice image soldCount rating isAvailable foodType specifications menuId categoryId productOptions")
      .populate("menuId", "menuName")
      .populate("categoryId", "name")
      .sort("-soldCount -isFeatured -createdAt")
      .limit(10)
      .lean();

    if (popularItems.length < 6) {
      const existingIds = popularItems.map((p) => p._id);
      const fallbackRows = await RestaurantItem.find({
        restaurantId,
        _id: { $nin: existingIds },
      })
        .select("_id itemName price discountPrice image soldCount rating isAvailable foodType specifications menuId categoryId productOptions")
        .populate("menuId", "menuName")
        .populate("categoryId", "name")
        .sort("-createdAt")
        .limit(10 - popularItems.length)
        .lean();
      popularItems = [...popularItems, ...fallbackRows];
    }

    const trendingSet = new Set();
    for (const p of popularItems) {
      const mName = String(p.menuId?.menuName || p.categoryId?.name || "").trim();
      if (mName && mName.length <= 24) trendingSet.add(mName);
      if (trendingSet.size >= 4) break;
    }
    for (const p of popularItems) {
      const shortName = String(p.itemName || "").split(/[-–(]/)[0].trim().split(/\s+/).slice(0, 2).join(" ");
      if (shortName && shortName.length >= 2 && shortName.length <= 22) trendingSet.add(shortName);
      if (trendingSet.size >= 8) break;
    }
    const trendingSearches = [...trendingSet].slice(0, 8);

    const statsMap = await productReviewStatsForIds(popularItems.map((p) => p._id));

    const data = {
      recentSearches: [],
      trendingSearches,
      topSearches: trendingSearches.slice(0, 5),
      popularProducts: popularItems.map((p) => {
        const sell = p.discountPrice > 0 ? p.discountPrice : p.price;
        const disc = p.discountPrice > 0 && p.price > p.discountPrice
          ? Math.round(((p.price - p.discountPrice) / p.price) * 100)
          : 0;
        const rs = statsMap.get(String(p._id));
        return {
          _id: p._id,
          name: p.itemName,
          itemName: p.itemName,
          categoryName: p.menuId?.menuName || p.categoryId?.name || "",
          foodType: getRestaurantItemFoodType(p),
          isAvailable: p.isAvailable !== false,
          price: sell,
          oldPrice: p.price,
          discount: disc,
          image: resolveMediaUrl(p.image, baseUrl),
          rating: rs?.averageRating || p.rating || 0,
          reviewCount: rs?.totalReviews || 0,
          productOptions: p.productOptions || [],
        };
      }),
    };

    ok(res, { data });
  } catch (error) {
    sendError(res, error);
  }
};

/**
 * Enhanced restaurant search suggestions with typo/Hinglish/menu matching + rich dish previews
 */
export const restaurantSearchSuggestionsEnhanced = async (req, res) => {
  try {
    const { restaurantId } = req.params;
    if (!isObjectId(restaurantId)) return sendError(res, "Invalid restaurant id", 400);

    const q = String(req.query.q || req.query.search || "").trim();
    if (!q) return ok(res, { data: { suggestions: [], popularProducts: [], categorySuggestions: [] } });

    const baseUrl = apiBaseFromRequest(req);

    const items = await RestaurantItem.find({ restaurantId })
      .select("_id itemName title keywords tags searchKeywords seoDescription attributes price discountPrice image soldCount isFeatured rating isAvailable foodType specifications menuId categoryId subCategoryId productOptions")
      .populate("categoryId subCategoryId", "name")
      .populate("menuId", "menuName")
      .limit(400)
      .lean();

    let suggestionItems = rankSuggestions(q, items, {
      limit: 8,
      getLabel: (i) =>
        [
          i.itemName,
          getRestaurantItemFoodType(i),
          i.menuId?.menuName || "",
          i.categoryId?.name || "",
          i.subCategoryId?.name || "",
          i.title || "",
          i.keywords || "",
          i.tags || "",
          i.searchKeywords || "",
          i.seoDescription || "",
          i.attributes || "",
        ].filter(Boolean).join(" "),
    });

    let correctedHint = null;
    let matchMode = "exact";

    if (suggestionItems.length < 5) {
      const smart = advancedFilterAndRankOutletItems(items, q, { kind: "restaurant" });
      correctedHint = smart.correctedHint || null;
      matchMode = smart.matchMode || "exact";
      const seen = new Set(suggestionItems.map((x) => String(x._id)));
      for (const it of smart.items) {
        if (!seen.has(String(it._id))) {
          suggestionItems.push(it);
          seen.add(String(it._id));
        }
        if (suggestionItems.length >= 8) break;
      }
    }

    const qLow = q.toLowerCase();
    const catMap = new Map();
    for (const i of items) {
      const m = i.menuId;
      if (m?._id && m.menuName) {
        const mn = String(m.menuName).toLowerCase();
        if (mn.includes(qLow) || diceSimilarity(qLow, mn) >= 0.45) {
          catMap.set(String(m._id), { _id: m._id, name: m.menuName, isMenu: true });
        }
      }
    }
    const categorySuggestions = [...catMap.values()].slice(0, 4);

    const suggestions = suggestionItems.map((i) => ({
      _id: i._id,
      label: i.itemName,
      type: "dish",
      subtitle: i.menuId?.menuName || getRestaurantItemFoodType(i) || i.categoryId?.name || "",
      menuId: i.menuId?._id || "",
    }));

    const topPreview = suggestionItems.slice(0, 6);
    const statsMap = await productReviewStatsForIds(topPreview.map((i) => i._id));
    const popularProducts = topPreview.map((i) => {
      const sell = i.discountPrice > 0 ? i.discountPrice : i.price;
      const disc = i.discountPrice > 0 && i.price > i.discountPrice
        ? Math.round(((i.price - i.discountPrice) / i.price) * 100)
        : 0;
      const rs = statsMap.get(String(i._id));
      return {
        _id: i._id,
        name: i.itemName,
        itemName: i.itemName,
        categoryName: i.menuId?.menuName || i.categoryId?.name || "",
        foodType: getRestaurantItemFoodType(i),
        isAvailable: i.isAvailable !== false,
        price: sell,
        oldPrice: i.price,
        discount: disc,
        image: resolveMediaUrl(i.image, baseUrl),
        soldCount: i.soldCount || 0,
        rating: rs?.averageRating || i.rating || 0,
        reviewCount: rs?.totalReviews || 0,
        productOptions: i.productOptions || [],
      };
    });

    ok(res, {
      data: {
        suggestions,
        popularProducts,
        categorySuggestions,
        correctedHint,
        matchMode,
        trendingSearches: [],
        topSearches: [],
      },
    });
  } catch (error) {
    sendError(res, error);
  }
};