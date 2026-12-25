import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_COMMISSION_RATE,
  normalizeCommissionConfig,
  sanitizeRateMapInput,
  resolveRoleEffectiveRate,
  resolveItemCommissionRate,
  calculateCommissionAmount,
  VALID_COMMISSION_ROLES,
} from "./commissionResolver.js";

test("null or empty config falls back to default 20%", () => {
  const config = normalizeCommissionConfig(null);
  assert.equal(config.defaultRate, DEFAULT_COMMISSION_RATE);
  assert.equal(config.defaultRate, 20);
  assert.deepEqual(config.roleRates, {});
  assert.deepEqual(resolveRoleEffectiveRate(null, "GROCERY_SELLER"), { rate: 20, source: "default" });
  assert.deepEqual(resolveItemCommissionRate({ config: null, isGoMarket: true }), { rate: 20, source: "default" });
  assert.deepEqual(resolveItemCommissionRate({ config: null, isGoMarket: false }), { rate: 20, source: "default" });
});

test("0% commission is preserved explicitly at every precedence level", () => {
  const config = {
    defaultRate: 0,
    roleRates: { SELLER: 0, GROCERY_SELLER: 0 },
    goMarketCategoryRates: { cat1: 0 },
    goMarketSubCategoryRates: { sub1: 0 },
    goMarketSubSubCategoryRates: { subsub1: 0 },
    standardCategoryRates: { std1: 0, std2: 0, std3: 0 },
  };

  assert.equal(normalizeCommissionConfig(config).defaultRate, 0);
  assert.deepEqual(resolveRoleEffectiveRate(config, "SELLER"), { rate: 0, source: "role" });
  assert.deepEqual(resolveItemCommissionRate({ config, isGoMarket: true, goMarketSubSubCategoryId: "subsub1" }), {
    rate: 0,
    source: "go_market_sub_sub_category",
  });
  assert.deepEqual(resolveItemCommissionRate({ config, isGoMarket: true, goMarketSubCategoryId: "sub1" }), {
    rate: 0,
    source: "go_market_sub_category",
  });
  assert.deepEqual(resolveItemCommissionRate({ config, isGoMarket: true, goMarketCategoryId: "cat1" }), {
    rate: 0,
    source: "go_market_category",
  });
  assert.deepEqual(resolveItemCommissionRate({ config, isGoMarket: false, standardThirdSubCatId: "std3" }), {
    rate: 0,
    source: "standard_third_category",
  });
  assert.deepEqual(resolveItemCommissionRate({ config, isGoMarket: false, standardSubCatId: "std2" }), {
    rate: 0,
    source: "standard_sub_category",
  });
  assert.deepEqual(resolveItemCommissionRate({ config, isGoMarket: false, standardCatId: "std1" }), {
    rate: 0,
    source: "standard_category",
  });
});

test("Go Market precedence: sub-sub > sub > category > seller role > goMarketType role > default", () => {
  const config = {
    defaultRate: 20,
    roleRates: new Map([
      ["GROCERY_SELLER", 12],
      ["FASHION_SELLER", 15],
    ]),
    goMarketCategoryRates: { catG: 10 },
    goMarketSubCategoryRates: { subG: 8 },
    goMarketSubSubCategoryRates: { subSubG: 5 },
  };

  const base = {
    config,
    isGoMarket: true,
    goMarketType: "grocery",
    sellerRole: "FASHION_SELLER",
    goMarketCategoryId: "catG",
    goMarketSubCategoryId: "subG",
    goMarketSubSubCategoryId: "subSubG",
  };

  assert.deepEqual(resolveItemCommissionRate(base), { rate: 5, source: "go_market_sub_sub_category" });
  assert.deepEqual(resolveItemCommissionRate({ ...base, goMarketSubSubCategoryId: "other" }), {
    rate: 8,
    source: "go_market_sub_category",
  });
  assert.deepEqual(
    resolveItemCommissionRate({ ...base, goMarketSubSubCategoryId: "other", goMarketSubCategoryId: "other" }),
    { rate: 10, source: "go_market_category" }
  );
  assert.deepEqual(
    resolveItemCommissionRate({
      ...base,
      goMarketSubSubCategoryId: "other",
      goMarketSubCategoryId: "other",
      goMarketCategoryId: "other",
    }),
    { rate: 15, source: "role" }
  );
  assert.deepEqual(
    resolveItemCommissionRate({
      ...base,
      sellerRole: "MARKET_SELLER",
      goMarketSubSubCategoryId: "other",
      goMarketSubCategoryId: "other",
      goMarketCategoryId: "other",
    }),
    { rate: 12, source: "go_market_type_role" }
  );
  assert.deepEqual(
    resolveItemCommissionRate({
      config,
      isGoMarket: true,
      goMarketType: "medical",
      sellerRole: "MARKET_SELLER",
    }),
    { rate: 20, source: "default" }
  );
});

test("Outside Go Market precedence: third-level > sub > main > seller role > default", () => {
  const config = {
    defaultRate: 22,
    roleRates: { SELLER: 14 },
    standardCategoryRates: {
      rootCat: 11,
      subCat: 9,
      thirdCat: 6.5,
    },
  };

  const base = {
    config,
    isGoMarket: false,
    sellerRole: "SELLER",
    standardCatId: "rootCat",
    standardSubCatId: "subCat",
    standardThirdSubCatId: "thirdCat",
  };

  assert.deepEqual(resolveItemCommissionRate(base), { rate: 6.5, source: "standard_third_category" });
  assert.deepEqual(resolveItemCommissionRate({ ...base, standardThirdSubCatId: "x" }), {
    rate: 9,
    source: "standard_sub_category",
  });
  assert.deepEqual(resolveItemCommissionRate({ ...base, standardThirdSubCatId: "x", standardSubCatId: "y" }), {
    rate: 11,
    source: "standard_category",
  });
  assert.deepEqual(
    resolveItemCommissionRate({ ...base, standardThirdSubCatId: "x", standardSubCatId: "y", standardCatId: "z" }),
    { rate: 14, source: "role" }
  );
  assert.deepEqual(
    resolveItemCommissionRate({ config, isGoMarket: false, sellerRole: "OTHER_ROLE" }),
    { rate: 22, source: "default" }
  );
});

test("sanitizeRateMapInput handles valid decimals, omits blank/null, rejects invalid inputs", () => {
  const cleaned = sanitizeRateMapInput(
    {
      SELLER: "12.5",
      GROCERY_SELLER: 0,
      RESTAURANT_SELLER: "",
      FASHION_SELLER: null,
    },
    { allowedKeys: VALID_COMMISSION_ROLES, fieldName: "roleRates" }
  );
  assert.deepEqual(cleaned, { SELLER: 12.5, GROCERY_SELLER: 0 });

  assert.throws(() => sanitizeRateMapInput({ SELLER: -1 }, { allowedKeys: VALID_COMMISSION_ROLES }));
  assert.throws(() => sanitizeRateMapInput({ SELLER: 101 }, { allowedKeys: VALID_COMMISSION_ROLES }));
  assert.throws(() => sanitizeRateMapInput({ SELLER: "abc" }, { allowedKeys: VALID_COMMISSION_ROLES }));
  assert.throws(() => sanitizeRateMapInput({ INVALID_ROLE: 10 }, { allowedKeys: VALID_COMMISSION_ROLES }));
  assert.throws(() => sanitizeRateMapInput({ "bad.key": 10 }));
  assert.throws(() => sanitizeRateMapInput({ "$bad": 10 }));
});

test("calculateCommissionAmount rounds cleanly to 2 decimal places", () => {
  assert.equal(calculateCommissionAmount(1000, 12.5), 125);
  assert.equal(calculateCommissionAmount(333.33, 15), 50);
  assert.equal(calculateCommissionAmount(99.99, 7.5), 7.5);
  assert.equal(calculateCommissionAmount(500, 0), 0);
  assert.equal(calculateCommissionAmount(-100, 10), 0);
});
