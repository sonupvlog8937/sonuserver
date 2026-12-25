import test from "node:test";
import assert from "node:assert/strict";
import { formatReviewWithLikes, formatReviewsWithLikes } from "./reviewLikes.js";

test("formatReviewWithLikes computes likesCount and isLikedByMe and strips raw likes", () => {
  const doc = {
    _id: "r1",
    userName: "Sonu",
    review: "Great product",
    likes: ["u1", "u2", "u3"],
    likesCount: 99,
  };

  const guest = formatReviewWithLikes(doc, "");
  assert.equal(guest.likesCount, 3);
  assert.equal(guest.isLikedByMe, false);
  assert.equal("likes" in guest, false);

  const liker = formatReviewWithLikes(doc, "u2");
  assert.equal(liker.likesCount, 3);
  assert.equal(liker.isLikedByMe, true);
  assert.equal("likes" in liker, false);

  const other = formatReviewWithLikes(doc, "u9");
  assert.equal(other.likesCount, 3);
  assert.equal(other.isLikedByMe, false);
  assert.equal("likes" in other, false);
});

test("formatReviewWithLikes handles missing likes array safely", () => {
  const doc = { _id: "r2", likesCount: 4 };
  const res = formatReviewWithLikes(doc, "u1");
  assert.equal(res.likesCount, 4);
  assert.equal(res.isLikedByMe, false);

  const neg = formatReviewWithLikes({ _id: "r3", likesCount: -2 }, "u1");
  assert.equal(neg.likesCount, 0);
});

test("formatReviewsWithLikes maps array and handles non-array safely", () => {
  const out = formatReviewsWithLikes(
    [
      { _id: "a", likes: ["u1"] },
      { _id: "b", likes: ["u2", "u3"] },
    ],
    "u1",
  );
  assert.equal(out.length, 2);
  assert.equal(out[0].isLikedByMe, true);
  assert.equal(out[0].likesCount, 1);
  assert.equal(out[1].isLikedByMe, false);
  assert.equal(out[1].likesCount, 2);
  assert.deepEqual(formatReviewsWithLikes(null, "u1"), []);
});
