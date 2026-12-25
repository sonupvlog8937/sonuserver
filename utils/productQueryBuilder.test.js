import test from "node:test";
import assert from "node:assert/strict";
import {
  buildStandardProductQuery,
  buildGoMarketShopQuery,
  buildRestaurantItemQuery,
  buildProductSort,
} from "./productQueryBuilder.js";

test("standard stockStatus filters out/low/in/healthy accurately", () => {
  assert.deepEqual(buildStandardProductQuery({ stockStatus: "out" }).countInStock, { $lte: 0 });
  assert.deepEqual(buildStandardProductQuery({ stockStatus: "low" }).countInStock, { $gt: 0, $lte: 5 });
  assert.deepEqual(buildStandardProductQuery({ stockStatus: "in" }).countInStock, { $gt: 0 });
  assert.deepEqual(buildStandardProductQuery({ stockStatus: "healthy" }).countInStock, { $gt: 5 });
});

test("standard query builder handles price, rating, discount, featured, sponsored, badge, search", () => {
  const q = buildStandardProductQuery(
    {
      search: "iPhone+",
      minPrice: "1000",
      maxPrice: "50000",
      minRating: "4",
      discountFilter: "20plus",
      featured: "true",
      sponsored: "false",
      badge: "Best Seller",
      catId: "cat1",
    },
    { seller: "seller123" }
  );

  assert.equal(q.seller, "seller123");
  assert.equal(q.catId, "cat1");
  assert.deepEqual(q.price, { $gte: 1000, $lte: 50000 });
  assert.deepEqual(q.rating, { $gte: 4 });
  assert.deepEqual(q.discount, { $gte: 20 });
  assert.equal(q.isFeatured, true);
  assert.deepEqual(q.isSponsored, { $ne: true });
  assert.equal(q.badge, "Best Seller");
  assert.ok(Array.isArray(q.$and) && q.$and[0].$or.length >= 6);
  assert.equal(q.$and[0].$or[0].name.test("iPhone+ 16"), true);

  const unrated = buildStandardProductQuery({ minRating: "unrated", badge: "none" });
  assert.deepEqual(unrated.badge, { $in: ["", null] });
  assert.ok(unrated.$and[0].$or);
});

test("go market shop query builder handles stockStatus, discount, and categoryId", () => {
  const outQ = buildGoMarketShopQuery("shop1", { stockStatus: "out", featured: "true", discountFilter: "discounted" });
  assert.equal(outQ.shopId, "shop1");
  assert.deepEqual(outQ.stock, { $lte: 0 });
  assert.equal(outQ.isFeatured, true);
  assert.ok(outQ.$and[0].$expr);

  const lowQ = buildGoMarketShopQuery("shop1", { stockStatus: "low" });
  assert.deepEqual(lowQ.stock, { $gt: 0, $lt: 10 });
});

test("restaurant item query builder handles availability and price", () => {
  const unavail = buildRestaurantItemQuery("rest1", { stockStatus: "out", minPrice: "100" });
  assert.equal(unavail.restaurantId, "rest1");
  assert.equal(unavail.isAvailable, false);
  assert.deepEqual(unavail.price, { $gte: 100 });

  const avail = buildRestaurantItemQuery("rest1", { stockStatus: "in" });
  assert.deepEqual(avail.isAvailable, { $ne: false });
});

test("buildProductSort returns valid sorts for standard, grocery, and restaurant", () => {
  assert.deepEqual(buildProductSort("price_asc", "standard"), { price: 1, createdAt: -1 });
  assert.deepEqual(buildProductSort("stock_asc", "standard"), { countInStock: 1, createdAt: -1 });
  assert.deepEqual(buildProductSort("stock_asc", "grocery"), { stock: 1, createdAt: -1 });
  assert.deepEqual(buildProductSort("sales_desc", "grocery"), { soldCount: -1, createdAt: -1 });
  assert.deepEqual(buildProductSort("stock_asc", "restaurant"), { isAvailable: 1, createdAt: -1 });
  assert.deepEqual(buildProductSort("", "standard"), { sale: -1, createdAt: -1 });
});
