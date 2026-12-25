import mongoose from "mongoose";
import ReviewModel from "../models/reviews.model.js";

/**
 * Strip raw `likes` user-ID array for privacy and return dynamic
 * `likesCount` + `isLikedByMe` for the current viewer.
 */
export function formatReviewWithLikes(doc, viewerUserId = "") {
  if (!doc) return doc;
  const obj = typeof doc.toObject === "function" ? doc.toObject() : { ...doc };
  const rawLikes = Array.isArray(obj.likes) ? obj.likes : null;
  const likesCount = rawLikes
    ? rawLikes.length
    : Math.max(0, Number(obj.likesCount || 0));
  const viewer = viewerUserId ? String(viewerUserId) : "";
  const isLikedByMe = Boolean(
    viewer && rawLikes && rawLikes.some((id) => String(id) === viewer),
  );

  delete obj.likes;
  return {
    ...obj,
    likesCount,
    isLikedByMe,
  };
}

export function formatReviewsWithLikes(list = [], viewerUserId = "") {
  if (!Array.isArray(list)) return [];
  return list.map((item) => formatReviewWithLikes(item, viewerUserId));
}

/**
 * Atomically toggle a like for `userId` on `reviewId` and keep `likesCount`
 * strictly reconciled with the `likes` array length.
 */
export async function toggleReviewLikeById(reviewId, userId) {
  const rid = String(reviewId || "").trim();
  const uid = String(userId || "").trim();

  if (!uid) {
    const err = new Error("Login required");
    err.statusCode = 401;
    throw err;
  }
  if (!mongoose.Types.ObjectId.isValid(rid)) {
    const err = new Error("Invalid review id");
    err.statusCode = 400;
    throw err;
  }

  // 1) Try unlike atomically
  let updated = await ReviewModel.findOneAndUpdate(
    { _id: rid, likes: uid },
    { $pull: { likes: uid }, $inc: { likesCount: -1 } },
    { new: true },
  );
  let liked = false;

  // 2) If viewer had not liked yet, try like atomically
  if (!updated) {
    updated = await ReviewModel.findOneAndUpdate(
      { _id: rid, likes: { $ne: uid } },
      { $addToSet: { likes: uid }, $inc: { likesCount: 1 } },
      { new: true },
    );
    liked = true;
  }

  if (!updated) {
    const err = new Error("Review not found");
    err.statusCode = 404;
    throw err;
  }

  const exactCount = Array.isArray(updated.likes)
    ? updated.likes.length
    : Math.max(0, Number(updated.likesCount || 0));

  if (updated.likesCount !== exactCount) {
    await ReviewModel.updateOne(
      { _id: rid },
      { $set: { likesCount: exactCount } },
    );
  }

  return {
    reviewId: String(updated._id),
    liked,
    isLikedByMe: liked,
    likesCount: exactCount,
  };
}
