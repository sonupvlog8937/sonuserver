import mongoose from "mongoose";

export const escapeRegex = (str) =>
  String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const isValidObjId = (val) =>
  val !== null && val !== undefined && mongoose.Types.ObjectId.isValid(String(val));

const toFiniteNumber = (val) => {
  if (val === undefined || val === null || String(val).trim() === "") return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
};

const normalizeStockKey = (val) => String(val || "").trim().toLowerCase();

const appendAndCondition = (filter, condition) => {
  if (!filter.$and) filter.$and = [];
  filter.$and.push(condition);
};

export const buildStandardProductQuery = (query = {}, baseFilter = {}) => {
  const filter = { ...baseFilter };

  const search = String(query.search || "").trim();
  if (search) {
    const rx = new RegExp(escapeRegex(search), "i");
    const orConds = [
      { name: rx },
      { title: rx },
      { brand: rx },
      { catName: rx },
      { subCat: rx },
      { thirdsubCat: rx },
      { searchKeywords: rx },
    ];
    if (isValidObjId(search)) {
      orConds.unshift({ _id: new mongoose.Types.ObjectId(search) });
    }
    appendAndCondition(filter, { $or: orConds });
  }

  const stockStatus = normalizeStockKey(query.stockStatus);
  if (stockStatus === "out") {
    filter.countInStock = { $lte: 0 };
  } else if (stockStatus === "low") {
    filter.countInStock = { $gt: 0, $lte: 5 };
  } else if (stockStatus === "in") {
    filter.countInStock = { $gt: 0 };
  } else if (stockStatus === "healthy") {
    filter.countInStock = { $gt: 5 };
  }

  const catId = String(query.catId || "").trim();
  if (catId) filter.catId = catId;

  const subCatId = String(query.subCatId || "").trim();
  if (subCatId) filter.subCatId = subCatId;

  const thirdsubCatId = String(query.thirdsubCatId || "").trim();
  if (thirdsubCatId) filter.thirdsubCatId = thirdsubCatId;

  const brand = String(query.brand || "").trim();
  if (brand) {
    filter.brand = { $regex: `^${escapeRegex(brand)}$`, $options: "i" };
  }

  if (!filter.seller && query.sellerId && isValidObjId(query.sellerId)) {
    filter.seller = new mongoose.Types.ObjectId(String(query.sellerId));
  }

  const minPrice = toFiniteNumber(query.minPrice);
  const maxPrice = toFiniteNumber(query.maxPrice);
  if (minPrice !== null || maxPrice !== null) {
    filter.price = {};
    if (minPrice !== null && minPrice >= 0) filter.price.$gte = minPrice;
    if (maxPrice !== null && maxPrice >= 0) filter.price.$lte = maxPrice;
    if (Object.keys(filter.price).length === 0) delete filter.price;
  }

  const minRatingRaw = String(query.minRating || "").trim().toLowerCase();
  if (minRatingRaw === "unrated") {
    appendAndCondition(filter, { $or: [{ rating: { $lte: 0 } }, { rating: null }] });
  } else {
    const minRating = toFiniteNumber(minRatingRaw);
    if (minRating !== null && minRating > 0) {
      filter.rating = { $gte: minRating };
    }
  }

  const discountFilter = String(query.discountFilter || "").trim().toLowerCase();
  if (discountFilter === "discounted") {
    filter.discount = { $gt: 0 };
  } else if (discountFilter === "20plus") {
    filter.discount = { $gte: 20 };
  } else if (discountFilter === "50plus") {
    filter.discount = { $gte: 50 };
  } else if (discountFilter === "none") {
    filter.discount = { $lte: 0 };
  }

  const featured = String(query.featured || "").trim().toLowerCase();
  if (featured === "true") filter.isFeatured = true;
  else if (featured === "false") filter.isFeatured = { $ne: true };

  const sponsored = String(query.sponsored || "").trim().toLowerCase();
  if (sponsored === "true") filter.isSponsored = true;
  else if (sponsored === "false") filter.isSponsored = { $ne: true };

  const badge = String(query.badge || "").trim();
  if (badge === "none") {
    filter.badge = { $in: ["", null] };
  } else if (badge && badge.toLowerCase() !== "all") {
    filter.badge = badge;
  }

  return filter;
};

export const buildGoMarketShopQuery = (shopId, query = {}) => {
  const filter = { shopId };

  const search = String(query.search || "").trim();
  if (search) {
    const rx = new RegExp(escapeRegex(search), "i");
    const orConds = [
      { name: rx },
      { title: rx },
      { description: rx },
      { keywords: rx },
      { tags: rx },
    ];
    if (isValidObjId(search)) {
      orConds.unshift({ _id: new mongoose.Types.ObjectId(search) });
    }
    appendAndCondition(filter, { $or: orConds });
  }

  const stockStatus = normalizeStockKey(query.stockStatus);
  if (stockStatus === "out") {
    filter.stock = { $lte: 0 };
  } else if (stockStatus === "low") {
    filter.stock = { $gt: 0, $lt: 10 };
  } else if (stockStatus === "in") {
    filter.stock = { $gt: 0 };
  } else if (stockStatus === "healthy") {
    filter.stock = { $gte: 10 };
  }

  const catId = String(query.catId || query.categoryId || "").trim();
  if (catId && isValidObjId(catId)) {
    filter.categoryId = new mongoose.Types.ObjectId(catId);
  }

  const subCatId = String(query.subCatId || query.subCategoryId || "").trim();
  if (subCatId && isValidObjId(subCatId)) {
    filter.subCategoryId = new mongoose.Types.ObjectId(subCatId);
  }

  const minPrice = toFiniteNumber(query.minPrice);
  const maxPrice = toFiniteNumber(query.maxPrice);
  if (minPrice !== null || maxPrice !== null) {
    filter.price = {};
    if (minPrice !== null && minPrice >= 0) filter.price.$gte = minPrice;
    if (maxPrice !== null && maxPrice >= 0) filter.price.$lte = maxPrice;
    if (Object.keys(filter.price).length === 0) delete filter.price;
  }

  const discountFilter = String(query.discountFilter || "").trim().toLowerCase();
  if (discountFilter === "discounted" || discountFilter === "20plus" || discountFilter === "50plus") {
    appendAndCondition(filter, {
      $expr: {
        $and: [
          { $gt: ["$discountPrice", 0] },
          { $lt: ["$discountPrice", "$price"] },
        ],
      },
    });
  } else if (discountFilter === "none") {
    appendAndCondition(filter, {
      $or: [
        { discountPrice: { $lte: 0 } },
        { discountPrice: null },
        { $expr: { $gte: ["$discountPrice", "$price"] } },
      ],
    });
  }

  const featured = String(query.featured || "").trim().toLowerCase();
  if (featured === "true") filter.isFeatured = true;
  else if (featured === "false") filter.isFeatured = { $ne: true };

  return filter;
};

export const buildRestaurantItemQuery = (restaurantId, query = {}) => {
  const filter = { restaurantId };

  const search = String(query.search || "").trim();
  if (search) {
    const rx = new RegExp(escapeRegex(search), "i");
    const orConds = [
      { itemName: rx },
      { title: rx },
      { description: rx },
      { foodType: rx },
      { keywords: rx },
      { tags: rx },
    ];
    if (isValidObjId(search)) {
      orConds.unshift({ _id: new mongoose.Types.ObjectId(search) });
    }
    appendAndCondition(filter, { $or: orConds });
  }

  const stockStatus = normalizeStockKey(query.stockStatus);
  if (stockStatus === "out" || stockStatus === "unavailable") {
    filter.isAvailable = false;
  } else if (stockStatus === "in" || stockStatus === "available" || stockStatus === "healthy") {
    filter.isAvailable = { $ne: false };
  }

  const catId = String(query.catId || query.categoryId || "").trim();
  if (catId && isValidObjId(catId)) {
    filter.categoryId = new mongoose.Types.ObjectId(catId);
  }

  const subCatId = String(query.subCatId || query.subCategoryId || "").trim();
  if (subCatId && isValidObjId(subCatId)) {
    filter.subCategoryId = new mongoose.Types.ObjectId(subCatId);
  }

  const minPrice = toFiniteNumber(query.minPrice);
  const maxPrice = toFiniteNumber(query.maxPrice);
  if (minPrice !== null || maxPrice !== null) {
    filter.price = {};
    if (minPrice !== null && minPrice >= 0) filter.price.$gte = minPrice;
    if (maxPrice !== null && maxPrice >= 0) filter.price.$lte = maxPrice;
    if (Object.keys(filter.price).length === 0) delete filter.price;
  }

  const discountFilter = String(query.discountFilter || "").trim().toLowerCase();
  if (discountFilter === "discounted" || discountFilter === "20plus" || discountFilter === "50plus") {
    appendAndCondition(filter, {
      $expr: {
        $and: [
          { $gt: ["$discountPrice", 0] },
          { $lt: ["$discountPrice", "$price"] },
        ],
      },
    });
  } else if (discountFilter === "none") {
    appendAndCondition(filter, {
      $or: [
        { discountPrice: { $lte: 0 } },
        { discountPrice: null },
        { $expr: { $gte: ["$discountPrice", "$price"] } },
      ],
    });
  }

  const featured = String(query.featured || "").trim().toLowerCase();
  if (featured === "true") filter.isFeatured = true;
  else if (featured === "false") filter.isFeatured = { $ne: true };

  return filter;
};

export const buildProductSort = (sortBy = "", kind = "standard") => {
  const key = String(sortBy || "").trim().toLowerCase();

  if (kind === "grocery") {
    switch (key) {
      case "oldest":        return { createdAt: 1 };
      case "sales_desc":    return { soldCount: -1, createdAt: -1 };
      case "price_asc":     return { price: 1, createdAt: -1 };
      case "price_desc":    return { price: -1, createdAt: -1 };
      case "stock_asc":     return { stock: 1, createdAt: -1 };
      case "stock_desc":    return { stock: -1, createdAt: -1 };
      case "newest":
      default:              return { createdAt: -1 };
    }
  }

  if (kind === "restaurant") {
    switch (key) {
      case "oldest":        return { createdAt: 1 };
      case "sales_desc":    return { soldCount: -1, createdAt: -1 };
      case "price_asc":     return { price: 1, createdAt: -1 };
      case "price_desc":    return { price: -1, createdAt: -1 };
      case "stock_asc":     return { isAvailable: 1, createdAt: -1 };
      case "stock_desc":    return { isAvailable: -1, createdAt: -1 };
      case "newest":
      default:              return { createdAt: -1 };
    }
  }

  switch (key) {
    case "newest":          return { createdAt: -1 };
    case "oldest":          return { createdAt: 1 };
    case "price_asc":       return { price: 1, createdAt: -1 };
    case "price_desc":      return { price: -1, createdAt: -1 };
    case "stock_asc":       return { countInStock: 1, createdAt: -1 };
    case "stock_desc":      return { countInStock: -1, createdAt: -1 };
    case "rating_desc":     return { rating: -1, numReviews: -1, createdAt: -1 };
    case "discount_desc":   return { discount: -1, createdAt: -1 };
    case "sales_desc":
    default:                return { sale: -1, createdAt: -1 };
  }
};
