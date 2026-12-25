import { sanitizeSearchQuery } from "../utils/searchEngine.js";

const VALID_PLATFORMS = ["website", "android", "ios", "unknown"];
const VALID_SCOPES = ["all", "products", "grocery", "restaurant"];
const VALID_SORT = [
  "relevance",
  "popular",
  "bestseller",
  "priceAsc",
  "priceDesc",
  "rating",
  "latest",
  "nameAsc",
  "nameDesc",
];
const VALID_PERIODS = ["all", "today", "week", "month"];

const parseCsvList = (val, max = 30) =>
  String(val || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, max);

const parseOptionalNumber = (val) => {
  if (val === undefined || val === null || val === "") return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
};

/**
 * Validate GET /api/search query params.
 */
export const validateSearchQuery = (req, res, next) => {
  const q = sanitizeSearchQuery(req.query.q || req.query.query || "");
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
  const scope = VALID_SCOPES.includes(req.query.scope) ? req.query.scope : "all";
  const sortBy = VALID_SORT.includes(req.query.sortBy) ? req.query.sortBy : "relevance";
  const platform = VALID_PLATFORMS.includes(String(req.query.platform || "").toLowerCase())
    ? String(req.query.platform).toLowerCase()
    : undefined;

  const filters = {};
  if (req.query.brands) filters.brands = parseCsvList(req.query.brands, 30);
  if (req.query.catId) filters.catId = parseCsvList(req.query.catId, 20);
  if (req.query.subCatId) filters.subCatId = parseCsvList(req.query.subCatId, 20);
  if (req.query.thirdsubCatId) filters.thirdsubCatId = parseCsvList(req.query.thirdsubCatId, 20);
  if (req.query.sizes) filters.sizes = parseCsvList(req.query.sizes, 30);
  if (req.query.productTypes) filters.productTypes = parseCsvList(req.query.productTypes, 30);
  if (req.query.colors) filters.colors = parseCsvList(req.query.colors, 30);
  if (req.query.weights) filters.weights = parseCsvList(req.query.weights, 30);
  if (req.query.ramOptions) filters.ramOptions = parseCsvList(req.query.ramOptions, 20);
  if (req.query.priceRanges) filters.priceRanges = parseCsvList(req.query.priceRanges, 20);

  const minPrice = parseOptionalNumber(req.query.minPrice);
  const maxPrice = parseOptionalNumber(req.query.maxPrice);
  const minDiscount = parseOptionalNumber(req.query.minDiscount);
  const minRating = parseOptionalNumber(req.query.minRating);

  if (minPrice !== null) filters.minPrice = minPrice;
  if (maxPrice !== null) filters.maxPrice = maxPrice;
  if (minDiscount !== null) filters.minDiscount = minDiscount;
  if (minRating !== null) filters.minRating = minRating;

  if (req.query.inStock === "true") filters.inStock = true;
  if (req.query.stockStatus === "inStock" || req.query.stockStatus === "outOfStock") {
    filters.stockStatus = req.query.stockStatus;
  }
  if (req.query.saleOnly === "true" || req.query.saleOnly === "1") filters.saleOnly = true;
  if (req.query.shopId) filters.shopId = String(req.query.shopId);

  req.searchParams = { q, page, limit, scope, sortBy, platform, filters };
  next();
};

/**
 * Validate suggestions endpoint.
 */
export const validateSuggestionsQuery = (req, res, next) => {
  const q = sanitizeSearchQuery(req.query.q || req.query.query || "");
  const limit = Math.min(20, Math.max(1, parseInt(req.query.limit, 10) || 10));
  const scope = req.query.scope || "all"; // all, products, grocery, restaurant, gomarket
  req.suggestionParams = { q, limit, scope };
  next();
};

/**
 * Validate top searches endpoint.
 */
export const validateTopSearchQuery = (req, res, next) => {
  const period = VALID_PERIODS.includes(req.query.period) ? req.query.period : "all";
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
  req.topSearchParams = { period, limit };
  next();
};

/**
 * Validate POST /api/search/history body.
 */
export const validateHistoryBody = (req, res, next) => {
  const keyword = sanitizeSearchQuery(req.body.keyword || req.body.query || "");
  if (!keyword) {
    return res.status(400).json({ success: false, message: "Keyword is required" });
  }

  req.historyParams = {
    keyword,
    resultCount: Math.max(0, parseInt(req.body.resultCount, 10) || 0),
    clickedProduct: req.body.clickedProduct || null,
    clickedProductType: req.body.clickedProductType || null,
  };
  next();
};

/**
 * Validate DELETE recent search.
 */
export const validateRecentDelete = (req, res, next) => {
  const keyword = sanitizeSearchQuery(req.query.keyword || req.body.keyword || "");
  if (!keyword) {
    return res.status(400).json({ success: false, message: "Keyword is required" });
  }
  req.recentKeyword = keyword;
  next();
};

export default {
  validateSearchQuery,
  validateSuggestionsQuery,
  validateTopSearchQuery,
  validateHistoryBody,
  validateRecentDelete,
};
