export const DEFAULT_COMMISSION_RATE = 20;

export const GO_MARKET_TYPES = [
  "grocery",
  "restaurant",
  "fashion",
  "electronics",
  "medical",
  "beauty",
  "home_kitchen",
  "gifts_toys",
  "books_stationery",
  "jewellery",
  "hardware",
  "automobile",
];

export const COMMISSION_SELLER_ROLES = [
  { role: "SELLER", label: "Standard Seller (Outside Go Market)", group: "standard", goMarketType: null },
  { role: "MARKET_SELLER", label: "Market Seller", group: "go_market", goMarketType: null },
  { role: "GROCERY_SELLER", label: "Grocery Seller", group: "go_market", goMarketType: "grocery" },
  { role: "RESTAURANT_SELLER", label: "Restaurant Seller", group: "go_market", goMarketType: "restaurant" },
  { role: "FASHION_SELLER", label: "Fashion Seller", group: "go_market", goMarketType: "fashion" },
  { role: "ELECTRONICS_SELLER", label: "Electronics Seller", group: "go_market", goMarketType: "electronics" },
  { role: "MEDICAL_SELLER", label: "Medical Seller", group: "go_market", goMarketType: "medical" },
  { role: "BEAUTY_SELLER", label: "Beauty Seller", group: "go_market", goMarketType: "beauty" },
  { role: "HOME_KITCHEN_SELLER", label: "Home & Kitchen Seller", group: "go_market", goMarketType: "home_kitchen" },
  { role: "GIFTS_TOYS_SELLER", label: "Gifts & Toys Seller", group: "go_market", goMarketType: "gifts_toys" },
  { role: "BOOKS_STATIONERY_SELLER", label: "Books & Stationery Seller", group: "go_market", goMarketType: "books_stationery" },
  { role: "JEWELLERY_SELLER", label: "Jewellery Seller", group: "go_market", goMarketType: "jewellery" },
  { role: "HARDWARE_SELLER", label: "Hardware Seller", group: "go_market", goMarketType: "hardware" },
  { role: "AUTOMOBILE_SELLER", label: "Automobile Seller", group: "go_market", goMarketType: "automobile" },
];

export const VALID_COMMISSION_ROLES = new Set(COMMISSION_SELLER_ROLES.map((r) => r.role));

export const GO_MARKET_TYPE_TO_ROLE = COMMISSION_SELLER_ROLES.reduce((acc, item) => {
  if (item.goMarketType) acc[item.goMarketType] = item.role;
  return acc;
}, {});

const roundRate = (value) => Number(Number(value).toFixed(2));

const hasOwn = (obj, key) =>
  obj != null && key != null && Object.prototype.hasOwnProperty.call(obj, key);

export const toPlainRateMap = (input) => {
  const result = {};
  if (!input) return result;

  const entries = input instanceof Map ? Array.from(input.entries()) : typeof input === "object" && !Array.isArray(input) ? Object.entries(input) : [];

  for (const [rawKey, rawVal] of entries) {
    if (rawVal === null || rawVal === undefined || rawVal === "") continue;
    const key = String(rawKey).trim();
    if (!key || key.includes(".") || key.includes("$")) continue;
    const num = Number(rawVal);
    if (!Number.isFinite(num) || num < 0 || num > 100) continue;
    result[key] = roundRate(num);
  }

  return result;
};

export const sanitizeRateMapInput = (
  rawMap,
  { allowedKeys = null, requireValidKey = null, fieldName = "rates" } = {}
) => {
  if (rawMap == null) return {};
  if (typeof rawMap !== "object" || Array.isArray(rawMap)) {
    throw new Error(`Invalid ${fieldName}: expected an object map`);
  }

  const entries = rawMap instanceof Map ? Array.from(rawMap.entries()) : Object.entries(rawMap);
  const result = {};

  for (const [rawKey, rawVal] of entries) {
    if (rawVal === null || rawVal === undefined || String(rawVal).trim() === "") {
      continue;
    }

    const key = String(rawKey).trim();
    if (!key || key.includes(".") || key.includes("$")) {
      throw new Error(`Invalid key "${rawKey}" in ${fieldName}`);
    }

    if (allowedKeys && !allowedKeys.has(key)) {
      throw new Error(`Unsupported key "${key}" in ${fieldName}`);
    }

    if (typeof requireValidKey === "function" && !requireValidKey(key)) {
      throw new Error(`Invalid ID key "${key}" in ${fieldName}`);
    }

    const num = Number(rawVal);
    if (!Number.isFinite(num) || num < 0 || num > 100) {
      throw new Error(`Invalid commission rate for ${fieldName}[${key}]: must be between 0 and 100`);
    }

    result[key] = roundRate(num);
  }

  return result;
};

export const normalizeCommissionConfig = (doc = null) => {
  const hasDefault =
    doc?.defaultRate !== undefined &&
    doc?.defaultRate !== null &&
    doc?.defaultRate !== "" &&
    Number.isFinite(Number(doc.defaultRate)) &&
    Number(doc.defaultRate) >= 0 &&
    Number(doc.defaultRate) <= 100;

  return {
    defaultRate: hasDefault ? roundRate(doc.defaultRate) : DEFAULT_COMMISSION_RATE,
    roleRates: toPlainRateMap(doc?.roleRates),
    goMarketCategoryRates: toPlainRateMap(doc?.goMarketCategoryRates),
    goMarketSubCategoryRates: toPlainRateMap(doc?.goMarketSubCategoryRates),
    goMarketSubSubCategoryRates: toPlainRateMap(doc?.goMarketSubSubCategoryRates),
    standardCategoryRates: toPlainRateMap(doc?.standardCategoryRates),
    updatedAt: doc?.updatedAt || null,
    updatedBy: doc?.updatedBy || null,
  };
};

export const resolveRoleEffectiveRate = (config, sellerRole) => {
  const normalized = normalizeCommissionConfig(config);
  const roleKey = sellerRole ? String(sellerRole).trim().toUpperCase() : "";
  if (roleKey && hasOwn(normalized.roleRates, roleKey) && typeof normalized.roleRates[roleKey] === "number") {
    return { rate: normalized.roleRates[roleKey], source: "role" };
  }
  return { rate: normalized.defaultRate, source: "default" };
};

const pickRate = (map, id) => {
  if (id === null || id === undefined || id === "") return undefined;
  const key = String(id).trim();
  if (!key || !hasOwn(map, key)) return undefined;
  const val = map[key];
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
};

export const resolveItemCommissionRate = ({
  config,
  isGoMarket = false,
  goMarketType = null,
  goMarketCategoryId = null,
  goMarketSubCategoryId = null,
  goMarketSubSubCategoryId = null,
  standardCatId = null,
  standardSubCatId = null,
  standardThirdSubCatId = null,
  sellerRole = null,
} = {}) => {
  const normalized = normalizeCommissionConfig(config);
  const normalizedSellerRole = sellerRole ? String(sellerRole).trim().toUpperCase() : null;

  if (isGoMarket) {
    const subSubRate = pickRate(normalized.goMarketSubSubCategoryRates, goMarketSubSubCategoryId);
    if (subSubRate !== undefined) return { rate: subSubRate, source: "go_market_sub_sub_category" };

    const subRate = pickRate(normalized.goMarketSubCategoryRates, goMarketSubCategoryId);
    if (subRate !== undefined) return { rate: subRate, source: "go_market_sub_category" };

    const catRate = pickRate(normalized.goMarketCategoryRates, goMarketCategoryId);
    if (catRate !== undefined) return { rate: catRate, source: "go_market_category" };

    const roleRate = pickRate(normalized.roleRates, normalizedSellerRole);
    if (roleRate !== undefined) return { rate: roleRate, source: "role" };

    const typeRole = goMarketType ? GO_MARKET_TYPE_TO_ROLE[String(goMarketType).trim().toLowerCase()] : null;
    const typeRoleRate = pickRate(normalized.roleRates, typeRole);
    if (typeRoleRate !== undefined) return { rate: typeRoleRate, source: "go_market_type_role" };

    return { rate: normalized.defaultRate, source: "default" };
  }

  const thirdRate = pickRate(normalized.standardCategoryRates, standardThirdSubCatId);
  if (thirdRate !== undefined) return { rate: thirdRate, source: "standard_third_category" };

  const subRate = pickRate(normalized.standardCategoryRates, standardSubCatId);
  if (subRate !== undefined) return { rate: subRate, source: "standard_sub_category" };

  const catRate = pickRate(normalized.standardCategoryRates, standardCatId);
  if (catRate !== undefined) return { rate: catRate, source: "standard_category" };

  const roleRate = pickRate(normalized.roleRates, normalizedSellerRole);
  if (roleRate !== undefined) return { rate: roleRate, source: "role" };

  return { rate: normalized.defaultRate, source: "default" };
};

export const calculateCommissionAmount = (subTotal, ratePercent) => {
  const safeSubTotal = Math.max(0, Number(subTotal) || 0);
  const safeRate = Number(ratePercent);
  if (!Number.isFinite(safeRate) || safeRate <= 0) return 0;
  return Number((safeSubTotal * (safeRate / 100)).toFixed(2));
};
