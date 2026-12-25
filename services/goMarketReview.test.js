import test from "node:test";
import assert from "node:assert/strict";
import { combineReviewStats } from "./goMarketReview.service.js";

test("combineReviewStats handles zero reviews", () => {
  const res = combineReviewStats({}, {});
  assert.equal(res.rating, 0);
  assert.equal(res.reviewCount, 0);
  assert.equal(res.totalReviews, 0);
  assert.equal(res.outletReviewCount, 0);
  assert.equal(res.productReviewCount, 0);
});

test("combineReviewStats uses outlet reviews only when no product reviews exist", () => {
  const res = combineReviewStats({ averageRating: 4.5, totalReviews: 2, ratingSum: 9 }, {});
  assert.equal(res.rating, 4.5);
  assert.equal(res.reviewCount, 2);
  assert.equal(res.outletAverageRating, 4.5);
  assert.equal(res.productReviewCount, 0);
});

test("combineReviewStats uses product reviews only when no outlet reviews exist", () => {
  const res = combineReviewStats({}, { rating: 3.5, reviewCount: 2, ratingSum: 7 });
  assert.equal(res.rating, 3.5);
  assert.equal(res.reviewCount, 2);
  assert.equal(res.productAverageRating, 3.5);
  assert.equal(res.outletReviewCount, 0);
});

test("combineReviewStats computes exact weighted average from both outlet and product reviews", () => {
  // 2 outlet reviews totaling 10 (5.0 avg) + 3 product reviews totaling 12 (4.0 avg) = 22 / 5 = 4.4
  const res = combineReviewStats(
    { totalReviews: 2, ratingSum: 10, averageRating: 5.0 },
    { reviewCount: 3, ratingSum: 12, rating: 4.0 },
  );
  assert.equal(res.reviewCount, 5);
  assert.equal(res.totalReviews, 5);
  assert.equal(res.rating, 4.4);
  assert.equal(res.outletReviewCount, 2);
  assert.equal(res.productReviewCount, 3);
  assert.equal(res.outletAverageRating, 5.0);
  assert.equal(res.productAverageRating, 4.0);
});

test("combineReviewStats falls back to average * count when ratingSum is omitted", () => {
  // 1 * 5.0 + 3 * 3.0 = 14 / 4 = 3.5
  const res = combineReviewStats(
    { totalReviews: 1, averageRating: 5 },
    { reviewCount: 3, rating: 3 },
  );
  assert.equal(res.reviewCount, 4);
  assert.equal(res.rating, 3.5);
});
