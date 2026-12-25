import ReviewModel from "../models/reviews.model.js";
import { formatReviewsWithLikes, toggleReviewLikeById } from "../utils/reviewLikes.js";
import UserModel from "../models/user.model.js";
import ProductModel from "../models/product.modal.js";
import ProductRAMSModel from "../models/productRAMS.js";
import ProductWEIGHTModel from "../models/productWEIGHT.js";
import ProductSIZEModel from "../models/productSIZE.js";
import GroceryShop from "../models/groceryShop.model.js";
import Restaurant from "../models/restaurant.model.js";
import GroceryProduct from "../models/groceryProduct.model.js";
import RestaurantItem from "../models/restaurantItem.model.js";
import RestaurantMenu from "../models/restaurantMenu.model.js";
import {
  buildStandardProductQuery,
  buildGoMarketShopQuery,
  buildRestaurantItemQuery,
  buildProductSort,
} from "../utils/productQueryBuilder.js";
import {
  assertSellerOwnsGroceryProduct,
  assertSellerOwnsRestaurantItem,
  bumpGroceryShopProductCount,
  getOrCreateDefaultRestaurantMenu,
  getSellerGroceryShop,
  getSellerRestaurant,
  mapGroceryProductToAdminProduct,
  mapRestaurantItemToAdminProduct,
} from "../utils/goMarketSellerCatalog.js";
import { normalizeSpecifications } from "../utils/productSpecs.js";
import { rankSuggestions } from "../utils/searchSuggest.js";
import { invalidateCatalogIndex } from "../services/search.service.js";
import { getProductImageOptions, getBannerImageOptions } from "../utils/imageCompression.js";
import {
  applyUserRatingFields,
  applyUserRatingFieldsList,
  backfillProductRatingsOnce,
  recalculateProductRating,
  setProductRatingCacheInvalidator,
} from "../services/productRating.service.js";

import { v2 as cloudinary } from "cloudinary";
import fs from "fs";
import mongoose from "mongoose";

const ALLOWED_PRODUCT_BADGES = new Set(["", "Best Seller", "Trending", "Zeedaddy Choice", "Sale"]);
const SELLER_ROLES = ["SELLER", "GROCERY_SELLER", "RESTAURANT_SELLER"];

// All GoMarket shop sellers (use grocery-style product management with GroceryShop model)
const GO_MARKET_SHOP_SELLERS = [
  "GROCERY_SELLER",
  "FASHION_SELLER",
  "ELECTRONICS_SELLER",
  "MEDICAL_SELLER",
  "BEAUTY_SELLER",
  "HOME_KITCHEN_SELLER",
  "GIFTS_TOYS_SELLER",
  "BOOKS_STATIONERY_SELLER",
  "JEWELLERY_SELLER",
  "HARDWARE_SELLER",
  "AUTOMOBILE_SELLER",
];

const isSellerRole = (role) => SELLER_ROLES.includes(role) || GO_MARKET_SHOP_SELLERS.includes(role);

const resolveRequestRole = async (request) => {
  if (request.currentUser?.role) return request.currentUser.role;
  const user = await UserModel.findById(request.userId).select("role email status").lean();
  if (user) request.currentUser = { ...request.currentUser, ...user };
  return user?.role;
};

const normalizeKeywords = (keywords) => {
  if (Array.isArray(keywords)) {
    return keywords
      .map((item) =>
        String(item || "")
          .trim()
          .toLowerCase(),
      )
      .filter(Boolean);
  }

  if (typeof keywords === "string") {
    return keywords
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean);
  }

  return [];
};

const normalizeSearchText = (value = "") =>
  String(value)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/gi, " ")
    .replace(/\s+/g, " ")
    .trim();

const tokenizeText = (value = "") =>
  normalizeSearchText(value).split(" ").filter(Boolean);

const SEARCH_STOP_WORDS = new Set([
  "for",
  "the",
  "and",
  "with",
  "from",
  "new",
  "latest",
  "best",
  "buy",
  "shop",
  "online",
]);

const getMeaningfulSearchTokens = (value = "") => {
  const tokens = tokenizeText(value);
  const filtered = tokens.filter(
    (token) => token.length > 1 && !SEARCH_STOP_WORDS.has(token),
  );

  return filtered.length ? filtered : tokens;
};

const levenshteinDistance = (a = "", b = "") => {
  const first = normalizeSearchText(a);
  const second = normalizeSearchText(b);

  if (!first.length) return second.length;
  if (!second.length) return first.length;

  const matrix = Array.from({ length: first.length + 1 }, () =>
    Array(second.length + 1).fill(0),
  );

  for (let i = 0; i <= first.length; i++) matrix[i][0] = i;
  for (let j = 0; j <= second.length; j++) matrix[0][j] = j;

  for (let i = 1; i <= first.length; i++) {
    for (let j = 1; j <= second.length; j++) {
      const cost = first[i - 1] === second[j - 1] ? 0 : 1;
      matrix[i][j] = Math.min(
        matrix[i - 1][j] + 1,
        matrix[i][j - 1] + 1,
        matrix[i - 1][j - 1] + cost,
      );
    }
  }

  return matrix[first.length][second.length];
};

const buildSearchVocabulary = (products = []) => {
  const vocabulary = new Set();

  products.forEach((item) => {
    [
      item?.name,
      item?.brand,
      item?.catName,
      item?.subCat,
      item?.thirdsubCat,
      ...(item?.keywords || []),
    ].forEach((field) => {
      tokenizeText(field).forEach((token) => {
        if (token.length > 1) {
          vocabulary.add(token);
        }
      });
    });
  });

  return Array.from(vocabulary);
};

const getSpellCorrectedQuery = (query = "", vocabulary = []) => {
  const words = tokenizeText(query);
  if (!words.length || !vocabulary.length) {
    return null;
  }

  let isModified = false;
  const correctedWords = words.map((word) => {
    if (vocabulary.includes(word)) {
      return word;
    }

    let bestMatch = word;
    let bestDistance = Number.POSITIVE_INFINITY;

    for (const token of vocabulary) {
      if (Math.abs(token.length - word.length) > 3) continue;
      const distance = levenshteinDistance(word, token);
      if (distance < bestDistance) {
        bestDistance = distance;
        bestMatch = token;
      }
    }

    const maxDistance = word.length > 7 ? 2 : 1;
    if (bestDistance <= maxDistance && bestMatch !== word) {
      isModified = true;
      return bestMatch;
    }

    return word;
  });

  if (!isModified) {
    return null;
  }

  return correctedWords.join(" ");
};

const buildSearchIntentPhrases = (query = "") => {
  const tokens = getMeaningfulSearchTokens(query);
  if (!tokens.length) return [];

  const phrases = [tokens.join(" ")];
  if (tokens.length >= 2) {
    phrases.push(tokens.slice(0, 2).join(" "));
  }

  return Array.from(new Set(phrases.filter(Boolean)));
};

const buildAiSearchInsights = (products = [], correctedQuery = "") => {
  if (!products.length) {
    return {
      title: "AI Search Assistant",
      summary:
        "Mujhe exact product match nahi mila. Aap brand, category ya short keywords try karein.",
      highlights: [],
    };
  }

  const topProducts = products.slice(0, 3);
  const priceList = topProducts.map((item) => Number(item?.price) || 0);
  const minPrice = Math.min(...priceList);
  const maxPrice = Math.max(...priceList);

  return {
    title: "AI Search Assistant",
    summary: correctedQuery
      ? `Aapke search ke liye "${correctedQuery}" use kiya gaya hai. Yeh top relevant options hain.`
      : "Yeh products relevance, popularity aur pricing ke hisaab se recommend kiye gaye hain.",
    highlights: [
      `Top ${topProducts.length} recommendations curated by relevance score`,
      `Best visible price range: ₹${minPrice} - ₹${maxPrice}`,
      topProducts[0]?.brand
        ? `Leading brand in results: ${topProducts[0].brand}`
        : "Mixed brand results available",
    ],
  };
};

const buildSearchSuggestions = (
  products = [],
  query = "",
  correctedQuery = "",
) => {
  const cleanQuery = normalizeSearchText(query);
  if (!cleanQuery) return [];

  const collectedSuggestions = [];

  products.slice(0, 40).forEach((item) => {
    [
      item?.name,
      item?.brand,
      item?.catName,
      item?.subCat,
      item?.thirdsubCat,
      ...(item?.keywords || []),
      item?.title,
      item?.searchKeywords,
      item?.seoDescription,
      item?.attributes,
      item?.productType,
    ].forEach((value) => {
      const normalized = normalizeSearchText(value);
      if (
        normalized &&
        (normalized.includes(cleanQuery) || cleanQuery.includes(normalized))
      ) {
        collectedSuggestions.push(normalized);
      }
    });
    normalizeKeywords(item?.keywords).forEach((keyword) => {
      if (keyword.includes(cleanQuery) || cleanQuery.includes(keyword)) {
        collectedSuggestions.push(keyword);
      }
    });
  });

  const suggestionSet = new Set([
    ...(correctedQuery ? [normalizeSearchText(correctedQuery)] : []),
    ...collectedSuggestions,
  ]);

  return Array.from(suggestionSet).filter(Boolean).slice(0, 12);
};

const buildSuggestionProducts = (products = []) => {
  return products.slice(0, 6).map((item) => ({
    _id: item?._id,
    name: item?.name || "",
    brand: item?.brand || "",
    description: item?.description || "",
    image: Array.isArray(item?.images) ? item.images[0] : "",
  }));
};

cloudinary.config({
  cloud_name: process.env.cloudinary_Config_Cloud_Name,
  api_key: process.env.cloudinary_Config_api_key,
  api_secret: process.env.cloudinary_Config_api_secret,
  secure: true,
});


// ═══════════════════════════════════════════════════════════════════
// SERVER-SIDE PRODUCT CACHE
// getProduct fast karne ke liye — same product dobara click pe
// DB hit nahi hogi, cache se instant response milega.
// TTL: 5 min. Update/Delete pe auto-invalidate.
// ═══════════════════════════════════════════════════════════════════
const _productCache = new Map();
const _CACHE_TTL = 5 * 60 * 1000; // 5 minutes

function _cacheSet(id, data) {
  _productCache.set(String(id), { data, exp: Date.now() + _CACHE_TTL });
}
function _cacheGet(id) {
  const e = _productCache.get(String(id));
  if (!e) return null;
  if (Date.now() > e.exp) { _productCache.delete(String(id)); return null; }
  return e.data;
}
function _cacheDel(id) { _productCache.delete(String(id)); }
setProductRatingCacheInvalidator(_cacheDel);

// filterOptions poore DB se ek baar fetch karo, 10 min cache rakho
// (filters/search function bar-bar ye fetch karta tha — ab nahi)
let _filterOptionsCache = null;
let _filterOptionsCacheExp = 0;
async function _getFilterOptions() {
  if (_filterOptionsCache && Date.now() < _filterOptionsCacheExp) {
    return _filterOptionsCache;
  }
  const items = await ProductModel.find({})
    .select("brand size productType thirdsubCat subCat catName productWeight productRam colorOptions.name")
    .lean();
  _filterOptionsCache = {
    brands:       [...new Set(items.map(i => i?.brand?.trim()).filter(Boolean))],
    sizes:        [...new Set(items.flatMap(i => i?.size || []).filter(Boolean))],
    productTypes: [...new Set(items.map(i => i?.productType || i?.thirdsubCat || i?.subCat || i?.catName).filter(Boolean))],
    weights:      [...new Set(items.flatMap(i => i?.productWeight || []).filter(Boolean))],
    ramOptions:   [...new Set(items.flatMap(i => i?.productRam || []).filter(Boolean))],
    colors:       [...new Set(items.flatMap(i => (i?.colorOptions || []).map(c => c?.name)).filter(Boolean))],
  };
  _filterOptionsCacheExp = Date.now() + 10 * 60 * 1000; // 10 min
  return _filterOptionsCache;
}
//image upload
var imagesArr = [];
export async function uploadImages(request, response) {
  try {
    const uploaded = [];
    const image = request.files || [];
    const options = getProductImageOptions();

    for (let i = 0; i < image.length; i++) {
      const result = await cloudinary.uploader.upload(image[i].path, options);
      if (result?.secure_url) {
        uploaded.push(result.secure_url);
      }
      if (request.files[i]?.filename) {
        try {
          fs.unlinkSync(`uploads/${request.files[i].filename}`);
        } catch {}
      }
    }

    imagesArr = uploaded;

    return response.status(200).json({
      images: uploaded,
    });
  } catch (error) {
    return response.status(500).json({
      message: error.message || error,
      error: true,
      success: false,
    });
  }
}

var bannerImage = [];
export async function uploadBannerImages(request, response) {
  try {
    const uploaded = [];
    const image = request.files || [];
    const options = getBannerImageOptions();

    for (let i = 0; i < image.length; i++) {
      const result = await cloudinary.uploader.upload(image[i].path, options);
      if (result?.secure_url) {
        uploaded.push(result.secure_url);
      }
      if (request.files[i]?.filename) {
        try {
          fs.unlinkSync(`uploads/${request.files[i].filename}`);
        } catch {}
      }
    }

    bannerImage = uploaded;

    return response.status(200).json({
      images: uploaded,
    });
  } catch (error) {
    return response.status(500).json({
      message: error.message || error,
      error: true,
      success: false,
    });
  }
}

//create product
export async function createProduct(request, response) {
  try {
    const role = await resolveRequestRole(request);
    const requestImages = Array.isArray(request.body.images) ? request.body.images.filter(Boolean) : [];
    const uploadedImages = Array.isArray(imagesArr) ? imagesArr.filter(Boolean) : [];
    const imageList = [...new Set([...uploadedImages, ...requestImages, request.body.image].filter(Boolean))];
    const imageUrl = imageList[0] || "";

    // All GoMarket shop sellers (Fashion, Electronics, Grocery, etc.) use GroceryShop model
    if (GO_MARKET_SHOP_SELLERS.includes(role)) {
      const shop = await getSellerGroceryShop(request.userId, request.currentUser.email);
      if (!shop) {
        return response.status(400).json({
          message: "No shop found. Please complete store setup first.",
          error: true,
          success: false,
        });
      }

      const groceryProduct = await GroceryProduct.create({
        shopId: shop._id,
        name: request.body.name,
        title: request.body.title || request.body.name || "",
        specifications: normalizeSpecifications(request.body.specifications),
        productOptions: request.body.productOptions || [],
        image: imageUrl,
        images: imageList,
        categoryId: request.body.goMarketCategoryId || request.body.categoryId || null,
        subCategoryId: request.body.goMarketSubCategoryId || request.body.subCategoryId || null,
        price: Number(request.body.price || 0),
        discountPrice: Number(request.body.oldPrice || request.body.discountPrice || 0),
        stock: Number(request.body.countInStock || 0),
        description: request.body.description || "",
        isFeatured: Boolean(request.body.isFeatured),
        keywords: request.body.keywords || "",
        tags: request.body.tags || "",
        searchKeywords: request.body.searchKeywords || "",
        seoDescription: request.body.seoDescription || "",
        attributes: request.body.attributes || "",
        productType: request.body.productType || "",
      });
      await bumpGroceryShopProductCount(shop._id, 1);
      imagesArr = [];

      return response.status(200).json({
        message: "Product added to your grocery shop successfully",
        error: false,
        success: true,
        product: mapGroceryProductToAdminProduct(groceryProduct.toObject()),
      });
    }

    if (role === "RESTAURANT_SELLER") {
      const restaurant = await getSellerRestaurant(request.userId, request.currentUser.email);
      if (!restaurant) {
        return response.status(400).json({
          message: "No restaurant found. Please complete store setup first.",
          error: true,
          success: false,
        });
      }

      const menu = await getOrCreateDefaultRestaurantMenu(restaurant._id);
      const restaurantItem = await RestaurantItem.create({
        restaurantId: restaurant._id,
        menuId: menu._id,
        itemName: request.body.name,
        title: request.body.title || request.body.name || "",
        specifications: normalizeSpecifications(request.body.specifications),
        productOptions: request.body.productOptions || [],
        image: imageUrl,
        images: imageList,
        categoryId: request.body.goMarketCategoryId || request.body.categoryId || null,
        subCategoryId: request.body.goMarketSubCategoryId || request.body.subCategoryId || null,
        price: Number(request.body.price || 0),
        discountPrice: Number(request.body.oldPrice || request.body.discountPrice || 0),
        description: request.body.description || "",
        foodType: request.body.foodType || "",
        isAvailable: request.body.isAvailable !== undefined
          ? Boolean(request.body.isAvailable)
          : true,
        isFeatured: Boolean(request.body.isFeatured),
        keywords: request.body.keywords || "",
        tags: request.body.tags || "",
        searchKeywords: request.body.searchKeywords || "",
        seoDescription: request.body.seoDescription || "",
        attributes: request.body.attributes || "",
        productType: request.body.productType || "",
      });
      imagesArr = [];

      return response.status(200).json({
        message: "Item added to your restaurant successfully",
        error: false,
        success: true,
        product: mapRestaurantItemToAdminProduct(restaurantItem.toObject()),
      });
    }

    console.log("[DEBUG] Creating product with productOptions:", request.body.productOptions);

    const coverImage = typeof request.body.coverImage === "string" ? request.body.coverImage.trim() : "";
    const bodyImages = Array.isArray(request.body.images) ? request.body.images.filter(Boolean) : [];
    const finalImages = bodyImages.length > 0
      ? bodyImages
      : (imagesArr.length > 0 ? imagesArr : (coverImage ? [coverImage] : []));
    const finalBannerImages = Array.isArray(request.body.bannerimages)
      ? request.body.bannerimages.filter(Boolean)
      : bannerImage;
    
    const incomingBadge = typeof request.body.badge === "string" ? request.body.badge.trim() : "";
    const safeBadge = role === "ADMIN" && ALLOWED_PRODUCT_BADGES.has(incomingBadge) ? incomingBadge : "";

    let product = new ProductModel({
      name: request.body.name,
      description: request.body.description,
      coverImage,
      images: finalImages,
      bannerimages: finalBannerImages,
      bannerTitleName: request.body.bannerTitleName,
      isDisplayOnHomeBanner: request.body.isDisplayOnHomeBanner,
      brand: request.body.brand,
      keywords: normalizeKeywords(request.body.keywords),
      price: request.body.price,
      oldPrice: request.body.oldPrice,
      catName: request.body.catName,
      category: request.body.category,
      catId: request.body.catId,
      subCatId: request.body.subCatId,
      subCat: request.body.subCat,
      thirdsubCat: request.body.thirdsubCat,
      thirdsubCatId: request.body.thirdsubCatId,
      countInStock: request.body.countInStock,
      rating: 0,
      numReviews: 0,
      isFeatured: request.body.isFeatured,
      badge: safeBadge,
      discount: request.body.discount,
      productRam: request.body.productRam,
      size: request.body.size,
      productWeight: request.body.productWeight,
      sale: request.body.sale || 0,
      colorOptions: request.body.colorOptions || [],
      specifications: request.body.specifications || [],
      productOptions: request.body.productOptions || [],
      seller: request.userId,
    });

    product = await product.save();

    console.log(product);

    if (!product) {
      response.status(500).json({
        error: true,
        success: false,
        message: "Product Not created",
      });
    }

    imagesArr = [];
    invalidateCatalogIndex();

    return response.status(200).json({
      message: "Product Created successfully",
      error: false,
      success: true,
      product: product,
    });
  } catch (error) {
    return response.status(500).json({
      message: error.message || error,
      error: true,
      success: false,
    });
  }
}


//get all products (supports advanced filtering, sorting & catalog analytics)
export async function getAllProducts(request, response) {
  try {
    backfillProductRatingsOnce();
    const page = Math.max(parseInt(request.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(request.query.limit, 10) || 20, 1), 200);
    const filter = buildStandardProductQuery(request.query);
    const sort = buildProductSort(request.query.sortBy, "standard");

    const [products, filteredCount, aggArr] = await Promise.all([
      ProductModel.find(filter)
        .populate("seller", "name email role status storeProfile")
        .sort(sort)
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      ProductModel.countDocuments(filter),
      ProductModel.aggregate([
        {
          $facet: {
            stats: [
              {
                $group: {
                  _id: null,
                  totalCount: { $sum: 1 },
                  inStockCount: {
                    $sum: { $cond: [{ $gt: [{ $ifNull: ["$countInStock", 0] }, 0] }, 1, 0] },
                  },
                  lowStockCount: {
                    $sum: {
                      $cond: [
                        {
                          $and: [
                            { $gt: [{ $ifNull: ["$countInStock", 0] }, 0] },
                            { $lte: [{ $ifNull: ["$countInStock", 0] }, 5] },
                          ],
                        },
                        1,
                        0,
                      ],
                    },
                  },
                  outOfStock: {
                    $sum: { $cond: [{ $lte: [{ $ifNull: ["$countInStock", 0] }, 0] }, 1, 0] },
                  },
                  featuredCount: {
                    $sum: { $cond: [{ $eq: ["$isFeatured", true] }, 1, 0] },
                  },
                  sponsoredCount: {
                    $sum: { $cond: [{ $eq: ["$isSponsored", true] }, 1, 0] },
                  },
                  discountedCount: {
                    $sum: { $cond: [{ $gt: [{ $ifNull: ["$discount", 0] }, 0] }, 1, 0] },
                  },
                  totalSales: { $sum: { $ifNull: ["$sale", 0] } },
                  avgPrice: { $avg: { $ifNull: ["$price", 0] } },
                  avgRating: { $avg: { $ifNull: ["$rating", 0] } },
                  totalInventoryValue: {
                    $sum: {
                      $multiply: [
                        { $max: [{ $ifNull: ["$countInStock", 0] }, 0] },
                        { $ifNull: ["$price", 0] },
                      ],
                    },
                  },
                },
              },
            ],
            brands: [
              { $match: { brand: { $type: "string", $nin: ["", " "] } } },
              { $group: { _id: "$brand", count: { $sum: 1 } } },
              { $sort: { count: -1 } },
              { $limit: 40 },
            ],
          },
        },
      ]),
    ]);

    const rawStats = aggArr?.[0]?.stats?.[0] || {};
    const stats = {
      totalCount: Number(rawStats.totalCount || 0),
      inStockCount: Number(rawStats.inStockCount || 0),
      lowStockCount: Number(rawStats.lowStockCount || 0),
      outOfStock: Number(rawStats.outOfStock || 0),
      featuredCount: Number(rawStats.featuredCount || 0),
      sponsoredCount: Number(rawStats.sponsoredCount || 0),
      discountedCount: Number(rawStats.discountedCount || 0),
      totalSales: Number(rawStats.totalSales || 0),
      avgPrice: Math.round(Number(rawStats.avgPrice || 0)),
      avgRating: Number(Number(rawStats.avgRating || 0).toFixed(1)),
      totalInventoryValue: Math.round(Number(rawStats.totalInventoryValue || 0)),
    };
    const brands = (aggArr?.[0]?.brands || []).map((b) => b._id).filter(Boolean);
    const totalPages = Math.ceil(filteredCount / limit);

    return response.status(200).json({
      error: false,
      success: true,
      products: applyUserRatingFieldsList(products),
      total: filteredCount,
      totalProducts: filteredCount,
      filteredCount,
      page,
      totalPages,
      totalCount: stats.totalCount,
      inStockCount: stats.inStockCount,
      lowStockCount: stats.lowStockCount,
      outOfStock: stats.outOfStock,
      featuredCount: stats.featuredCount,
      sponsoredCount: stats.sponsoredCount,
      analytics: stats,
      brands,
    });
  } catch (error) {
    return response.status(500).json({ message: error.message || error, error: true, success: false });
  }
}

export async function updateProductStock(request, response) {
  try {
    const { id } = request.params;
    const rawStock = request.body?.countInStock ?? request.body?.stock;
    const countInStock = Math.max(0, Number(rawStock));

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return response.status(400).json({ error: true, success: false, message: "Invalid product ID" });
    }
    if (!Number.isFinite(countInStock)) {
      return response.status(400).json({ error: true, success: false, message: "Stock must be a valid number" });
    }

    const filter = request.currentUser?.role === "ADMIN" ? { _id: id } : { _id: id, seller: request.userId };
    const product = await ProductModel.findOneAndUpdate(
      filter,
      { $set: { countInStock } },
      { new: true }
    )
      .select("_id countInStock")
      .lean();

    if (!product) {
      return response.status(404).json({ error: true, success: false, message: "Product not found or access denied" });
    }

    invalidateCatalogIndex();
    return response.status(200).json({ error: false, success: true, product });
  } catch (error) {
    return response.status(500).json({ message: error.message || error, error: true, success: false });
  }
}

export async function updateFeaturedProductStatus(request, response) {
  try {
    const { id } = request.params;
    const { isFeatured } = request.body;
    const role = request.currentUser?.role;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return response.status(400).json({ error: true, success: false, message: "Invalid product ID" });
    }
    if (typeof isFeatured !== "boolean") {
      return response.status(400).json({ error: true, success: false, message: "isFeatured must be a boolean" });
    }

    let updated = null;
    if (GO_MARKET_SHOP_SELLERS.includes(role)) {
      const owned = await assertSellerOwnsGroceryProduct(id, request.userId, request.currentUser.email);
      if (owned) {
        updated = await GroceryProduct.findByIdAndUpdate(id, { $set: { isFeatured } }, { new: true })
          .select("_id isFeatured")
          .lean();
      }
    } else if (role === "RESTAURANT_SELLER") {
      const owned = await assertSellerOwnsRestaurantItem(id, request.userId, request.currentUser.email);
      if (owned) {
        updated = await RestaurantItem.findByIdAndUpdate(id, { $set: { isFeatured } }, { new: true })
          .select("_id isFeatured")
          .lean();
      }
    } else {
      const filter = role === "ADMIN" ? { _id: id } : { _id: id, seller: request.userId };
      updated = await ProductModel.findOneAndUpdate(filter, { $set: { isFeatured } }, { new: true })
        .select("_id isFeatured")
        .lean();
    }

    if (!updated) {
      return response.status(404).json({ error: true, success: false, message: "Product not found or access denied" });
    }

    invalidateCatalogIndex();
    return response.status(200).json({ error: false, success: true, product: updated });
  } catch (error) {
    return response.status(500).json({ message: error.message || error, error: true, success: false });
  }
}

export async function updateSponsoredProductStatus(request, response) {
  try {
    const { id } = request.params;
    const { isSponsored } = request.body;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return response.status(400).json({
        error: true,
        success: false,
        message: "Invalid product ID",
      });
    }

    if (typeof isSponsored !== "boolean") {
      return response.status(400).json({
        error: true,
        success: false,
        message: "isSponsored must be a boolean",
      });
    }

    const product = await ProductModel.findByIdAndUpdate(
      id,
      { $set: { isSponsored } },
      { new: true, runValidators: true },
    )
      .select("_id isSponsored")
      .lean();

    if (!product) {
      return response.status(404).json({
        error: true,
        success: false,
        message: "Product not found",
      });
    }

    invalidateCatalogIndex();

    return response.status(200).json({
      error: false,
      success: true,
      product,
    });
  } catch (error) {
    return response.status(500).json({
      message: error.message || error,
      error: true,
      success: false,
    });
  }
}

export async function updateProductBadge(request, response) {
  try {
    const { id } = request.params;
    const badge = typeof request.body?.badge === "string" ? request.body.badge.trim() : "";

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return response.status(400).json({
        error: true,
        success: false,
        message: "Invalid product ID",
      });
    }

    if (!ALLOWED_PRODUCT_BADGES.has(badge)) {
      return response.status(400).json({
        error: true,
        success: false,
        message: "Invalid badge value",
      });
    }

    const product = await ProductModel.findByIdAndUpdate(
      id,
      { $set: { badge } },
      { new: true, runValidators: true },
    )
      .select("_id badge")
      .lean();

    if (!product) {
      return response.status(404).json({
        error: true,
        success: false,
        message: "Product not found",
      });
    }

    _cacheDel(id);
    invalidateCatalogIndex();

    return response.status(200).json({
      error: false,
      success: true,
      message: badge ? `Badge updated to ${badge}` : "Badge removed",
      product,
    });
  } catch (error) {
    return response.status(500).json({
      message: error.message || error,
      error: true,
      success: false,
    });
  }
}

//get all products by category id
export async function getAllProductsByCatId(request, response) {
  try {
    const page = parseInt(request.query.page) || 1;
    const perPage = parseInt(request.query.limit) || parseInt(request.query.perPage) || 10;

    // ✅ Fix: sirf is catId ke products count karo
    const totalPosts = await ProductModel.countDocuments({ catId: request.params.id });
    const totalPages = Math.ceil(totalPosts / perPage) || 1;

    const products = await ProductModel.find({ catId: request.params.id })
      .populate("category")
       .populate("seller", "name email role status storeProfile")
      .skip((page - 1) * perPage)
      .limit(perPage)
      .lean().exec();

    return response.status(200).json({
      error: false,
      success: true,
      products: applyUserRatingFieldsList(products),
      totalPages: totalPages,
      totalProducts: totalPosts,
      page: page,
    });
  } catch (error) {
    return response.status(500).json({
      message: error.message || error,
      error: true,
      success: false,
    });
  }
}

//get all products by category name
export async function getAllProductsByCatName(request, response) {
  try {
    const page = parseInt(request.query.page) || 1;
    const perPage = parseInt(request.query.perPage) || 10000;

    const totalPosts = await ProductModel.countDocuments();
    const totalPages = Math.ceil(totalPosts / perPage);

    if (page > totalPages) {
      return response.status(404).json({
        message: "Page not found",
        success: false,
        error: true,
      });
    }

    const products = await ProductModel.find({
      catName: request.query.catName,
    })
      .populate("category")
      .populate("seller", "name email role status storeProfile")
      .skip((page - 1) * perPage)
      .limit(perPage)
      .lean().exec();

    if (!products) {
      response.status(500).json({
        error: true,
        success: false,
      });
    }

    return response.status(200).json({
      error: false,
      success: true,
      products: products,
      totalPages: totalPages,
      page: page,
    });
  } catch (error) {
    return response.status(500).json({
      message: error.message || error,
      error: true,
      success: false,
    });
  }
}

//get all products by sub category id
export async function getAllProductsBySubCatId(request, response) {
  try {
    const page = parseInt(request.query.page) || 1;
    // ✅ Fix: frontend 'limit' bhejta hai, 'perPage' nahi — dono support karo
    const perPage = parseInt(request.query.limit) || parseInt(request.query.perPage) || 10;

    // ✅ Fix: totalPages sirf is subCatId ke products se calculate karo, poore DB se nahi
    const totalPosts = await ProductModel.countDocuments({ subCatId: request.params.id });
    const totalPages = Math.ceil(totalPosts / perPage) || 1;

    const products = await ProductModel.find({ subCatId: request.params.id })
      .populate("category")
      .populate("seller", "name email role status storeProfile")
      .skip((page - 1) * perPage)
      .limit(perPage)
      .lean().exec();

    return response.status(200).json({
      error: false,
      success: true,
      products: applyUserRatingFieldsList(products),
      totalPages: totalPages,
      totalProducts: totalPosts,
      page: page,
    });
  } catch (error) {
    return response.status(500).json({
      message: error.message || error,
      error: true,
      success: false,
    });
  }
}

//get all products by sub category name
export async function getAllProductsBySubCatName(request, response) {
  try {
    const page = parseInt(request.query.page) || 1;
    const perPage = parseInt(request.query.perPage) || 10000;

    const totalPosts = await ProductModel.countDocuments();
    const totalPages = Math.ceil(totalPosts / perPage);

    if (page > totalPages) {
      return response.status(404).json({
        message: "Page not found",
        success: false,
        error: true,
      });
    }

    const products = await ProductModel.find({
      subCat: request.query.subCat,
    })
      .populate("category")
      .populate("seller", "name email role status storeProfile")
      .skip((page - 1) * perPage)
      .limit(perPage)
      .lean().exec();

    if (!products) {
      response.status(500).json({
        error: true,
        success: false,
      });
    }

    return response.status(200).json({
      error: false,
      success: true,
      products: products,
      totalPages: totalPages,
      page: page,
    });
  } catch (error) {
    return response.status(500).json({
      message: error.message || error,
      error: true,
      success: false,
    });
  }
}

//get all products by third level category id
export async function getAllProductsByThirdLavelCatId(request, response) {
  try {
    const page = parseInt(request.query.page) || 1;
    const perPage = parseInt(request.query.limit) || parseInt(request.query.perPage) || 10;

    // ✅ Fix: sirf is thirdsubCatId ke products count karo
    const totalPosts = await ProductModel.countDocuments({ thirdsubCatId: request.params.id });
    const totalPages = Math.ceil(totalPosts / perPage) || 1;

    const products = await ProductModel.find({ thirdsubCatId: request.params.id })
      .populate("category")
       .populate("seller", "name email role status storeProfile")
      .skip((page - 1) * perPage)
      .limit(perPage)
      .lean().exec();

    return response.status(200).json({
      error: false,
      success: true,
      products: applyUserRatingFieldsList(products),
      totalPages: totalPages,
      totalProducts: totalPosts,
      page: page,
    });
  } catch (error) {
    return response.status(500).json({
      message: error.message || error,
      error: true,
      success: false,
    });
  }
}

//get all products by sub category name
export async function getAllProductsByThirdLavelCatName(request, response) {
  try {
    const page = parseInt(request.query.page) || 1;
    const perPage = parseInt(request.query.perPage) || 10000;

    const totalPosts = await ProductModel.countDocuments();
    const totalPages = Math.ceil(totalPosts / perPage);

    if (page > totalPages) {
      return response.status(404).json({
        message: "Page not found",
        success: false,
        error: true,
      });
    }

    const products = await ProductModel.find({
      thirdsubCat: request.query.thirdsubCat,
    })
      .populate("category")
      .skip((page - 1) * perPage)
      .limit(perPage)
      .lean().exec();

    if (!products) {
      response.status(500).json({
        error: true,
        success: false,
      });
    }

    return response.status(200).json({
      error: false,
      success: true,
      products: products,
      totalPages: totalPages,
      page: page,
    });
  } catch (error) {
    return response.status(500).json({
      message: error.message || error,
      error: true,
      success: false,
    });
  }
}

//get all products by price

export async function getAllProductsByPrice(request, response) {
  let productList = [];

  if (request.query.catId !== "" && request.query.catId !== undefined) {
    const productListArr = await ProductModel.find({
      catId: request.query.catId,
    }).populate("category");

    productList = productListArr;
  }

  if (request.query.subCatId !== "" && request.query.subCatId !== undefined) {
    const productListArr = await ProductModel.find({
      subCatId: request.query.subCatId,
    }).populate("category");

    productList = productListArr;
  }

  if (
    request.query.thirdsubCatId !== "" &&
    request.query.thirdsubCatId !== undefined
  ) {
    const productListArr = await ProductModel.find({
      thirdsubCatId: request.query.thirdsubCatId,
    }).populate("category");

    productList = productListArr;
  }

  const filteredProducts = productList.filter((product) => {
    if (
      request.query.minPrice &&
      product.price < parseInt(+request.query.minPrice)
    ) {
      return false;
    }
    if (
      request.query.maxPrice &&
      product.price > parseInt(+request.query.maxPrice)
    ) {
      return false;
    }
    return true;
  });

  return response.status(200).json({
    error: false,
    success: true,
    products: filteredProducts,
    totalPages: 0,
    page: 0,
  });
}

//get all products by rating
export async function getAllProductsByRating(request, response) {
  try {
    const page = parseInt(request.query.page) || 1;
    const perPage = parseInt(request.query.perPage) || 10000;

    const totalPosts = await ProductModel.countDocuments();
    const totalPages = Math.ceil(totalPosts / perPage);

    if (page > totalPages) {
      return response.status(404).json({
        message: "Page not found",
        success: false,
        error: true,
      });
    }

    console.log(request.query.subCatId);

    let products = [];

    if (request.query.catId !== undefined) {
      products = await ProductModel.find({
        rating: request.query.rating,
        catId: request.query.catId,
      })
        .populate("category")
        .skip((page - 1) * perPage)
        .limit(perPage)
        .lean().exec();
    }

    if (request.query.subCatId !== undefined) {
      products = await ProductModel.find({
        rating: request.query.rating,
        subCatId: request.query.subCatId,
      })
        .populate("category")
        .skip((page - 1) * perPage)
        .limit(perPage)
        .lean().exec();
    }

    if (request.query.thirdsubCatId !== undefined) {
      products = await ProductModel.find({
        rating: request.query.rating,
        thirdsubCatId: request.query.thirdsubCatId,
      })
        .populate("category")
        .skip((page - 1) * perPage)
        .limit(perPage)
        .lean().exec();
    }

    if (!products) {
      response.status(500).json({
        error: true,
        success: false,
      });
    }

    return response.status(200).json({
      error: false,
      success: true,
      products: products,
      totalPages: totalPages,
      page: page,
    });
  } catch (error) {
    return response.status(500).json({
      message: error.message || error,
      error: true,
      success: false,
    });
  }
}
export async function getProductsBySellerPublic(request, response) {
  try {
    const sellerId = request.params.sellerId;
    const page  = Math.max(parseInt(request.query.page)  || 1, 1);
    const limit = Math.min(Math.max(parseInt(request.query.limit) || 12, 1), 60);
    const sortBy     = request.query.sortBy    || "latest";
    const minPrice   = Number(request.query.minPrice   || 0);
    const maxPrice   = Number(request.query.maxPrice   || 0);
    const minRating  = Number(request.query.minRating  || 0);
    const catId      = request.query.catId      || "";
    const search     = String(request.query.search     || "").trim();
    const stockStatus = request.query.stockStatus || ""; // "inStock" | "outOfStock"
    const saleOnly   = request.query.saleOnly === "true";

    // Multi-value params (comma-separated)
    const brands     = request.query.brands    ? String(request.query.brands).split(",").map(s => s.trim()).filter(Boolean)  : [];
    const colors     = request.query.colors    ? String(request.query.colors).split(",").map(s => s.trim()).filter(Boolean)  : [];
    const sizes      = request.query.sizes     ? String(request.query.sizes).split(",").map(s => s.trim()).filter(Boolean)   : [];
    const ramOptions = request.query.ramOptions ? String(request.query.ramOptions).split(",").map(s => s.trim()).filter(Boolean) : [];
    const weights    = request.query.weights   ? String(request.query.weights).split(",").map(s => s.trim()).filter(Boolean) : [];
    const discountMin = Number(request.query.discountMin || 0);

    // Build mongo query
    const query = { seller: sellerId };

    if (catId) query.catId = catId;

    if (search) {
      const tokens = search
        .split(/\s+/)
        .map((t) => t.trim())
        .filter(Boolean)
        .slice(0, 6);

      const tokenClauses = tokens.map((tok) => {
        const escaped = tok.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const rx = new RegExp(escaped, "i");
        return {
          $or: [
            { name: rx },
            { brand: rx },
            { description: rx },
            { catName: rx },
            { subCat: rx },
            { thirdsubCat: rx },
            { title: rx },
            { searchKeywords: rx },
            { seoDescription: rx },
            { attributes: rx },
            { productType: rx },
          ],
        };
      });

      if (tokenClauses.length === 1) {
        query.$or = tokenClauses[0].$or;
      } else if (tokenClauses.length > 1) {
        query.$and = [...(query.$and || []), ...tokenClauses];
      }
    }

    if (minPrice > 0 || maxPrice > 0) {
      query.price = {};
      if (minPrice > 0) query.price.$gte = minPrice;
      if (maxPrice > 0) query.price.$lte = maxPrice;
    }

    if (minRating > 0) query.rating = { $gte: minRating };
    if (brands.length)     query.brand = { $in: brands };
    if (colors.length)     query["colorOptions.name"] = { $in: colors };
    if (sizes.length)      query.size = { $in: sizes };
    if (ramOptions.length) query.productRam = { $in: ramOptions };
    if (weights.length)    query.productWeight = { $in: weights };
    if (saleOnly)          query.discount = { $gt: 0 };
    if (discountMin > 0)   query.discount = { ...(query.discount || {}), $gte: discountMin };

    if (stockStatus === "inStock")    query.countInStock = { $gt: 0 };
    if (stockStatus === "outOfStock") query.countInStock = { $lte: 0 };

    const sortMap = {
      latest:         { createdAt: -1 },
      oldest:         { createdAt:  1 },
      priceLowToHigh: { price:  1 },
      priceHighToLow: { price: -1 },
      popularity:     { sale: -1, createdAt: -1 },
      rating:         { rating: -1, createdAt: -1 },
      nameAZ:         { name:  1 },
      nameZA:         { name: -1 },
      discount:       { discount: -1 },
    };
    const sortOption = sortMap[sortBy] || sortMap.latest;

    // Mongoose aggregate does NOT auto-cast string sellerId to ObjectId
    const sellerMatch = mongoose.Types.ObjectId.isValid(sellerId)
      ? { $in: [String(sellerId), new mongoose.Types.ObjectId(sellerId)] }
      : String(sellerId);

    // Run all queries in parallel
    const [products, total, categoryFacets, filterOptionsRaw] = await Promise.all([
      ProductModel.find(query)
        .populate("seller", "name email role status storeProfile")
        .sort(sortOption)
        .skip((page - 1) * limit)
        .limit(limit).lean(),
      ProductModel.countDocuments(query),
      ProductModel.aggregate([
        { $match: { seller: sellerMatch } },
        { $group: { _id: "$catId", name: { $first: "$catName" }, total: { $sum: 1 } } },
        { $sort: { total: -1 } },
      ]),
      // filterOptions always from ALL seller products (not filtered) so options stay stable
      ProductModel.find({ seller: sellerId })
        .select("brand size productWeight productRam colorOptions.name discount countInStock rating price catId catName")
        .lean(),
    ]);

    const categories = (categoryFacets || [])
      .filter((item) => item?._id)
      .map((item) => ({ _id: String(item._id), name: item.name || "Uncategorized", total: item.total || 0 }));

    const filterOptions = {
      brands:     [...new Set(filterOptionsRaw.map(i => i?.brand?.trim()).filter(Boolean))].sort(),
      sizes:      [...new Set(filterOptionsRaw.flatMap(i => i?.size || []).filter(Boolean))].sort(),
      colors:     [...new Set(filterOptionsRaw.flatMap(i => (i?.colorOptions || []).map(c => c?.name)).filter(Boolean))].sort(),
      ramOptions: [...new Set(filterOptionsRaw.flatMap(i => i?.productRam || []).filter(Boolean))].sort(),
      weights:    [...new Set(filterOptionsRaw.flatMap(i => i?.productWeight || []).filter(Boolean))].sort(),
      hasDiscount: filterOptionsRaw.some(i => (i?.discount || 0) > 0),
      hasOutOfStock: filterOptionsRaw.some(i => (i?.countInStock || 0) <= 0),
    };

    const totalStoreProducts = filterOptionsRaw.length;
    const inStockCount = filterOptionsRaw.filter(i => Number(i?.countInStock || 0) > 0).length;
    const saleCount = filterOptionsRaw.filter(i => Number(i?.discount || 0) > 0).length;
    const positivePrices = filterOptionsRaw.map(i => Number(i?.price || 0)).filter(p => Number.isFinite(p) && p > 0);
    const priceBounds = positivePrices.length
      ? { min: Math.floor(Math.min(...positivePrices)), max: Math.ceil(Math.max(...positivePrices)) }
      : { min: 0, max: 0 };

    // Real rating stats from ReviewModel across all products of this seller (fallback to product rating field)
    let ratingStats = { avg: 0, totalReviews: 0, breakdown: {} };
    const sellerProductIds = filterOptionsRaw.map((p) => String(p._id)).filter(Boolean);
    if (sellerProductIds.length > 0) {
      const safeRating = {
        $convert: { input: "$rating", to: "double", onError: 0, onNull: 0 },
      };
      const reviewAgg = await ReviewModel.aggregate([
        {
          $match: {
            productId: { $in: sellerProductIds },
            $or: [
              { targetType: "product" },
              { targetType: { $exists: false } },
              { targetType: "" },
              { targetType: null },
            ],
          },
        },
        {
          $group: {
            _id: null,
            sum: { $sum: safeRating },
            count: { $sum: 1 },
            s1: { $sum: { $cond: [{ $eq: [{ $round: [safeRating] }, 1] }, 1, 0] } },
            s2: { $sum: { $cond: [{ $eq: [{ $round: [safeRating] }, 2] }, 1, 0] } },
            s3: { $sum: { $cond: [{ $eq: [{ $round: [safeRating] }, 3] }, 1, 0] } },
            s4: { $sum: { $cond: [{ $eq: [{ $round: [safeRating] }, 4] }, 1, 0] } },
            s5: { $sum: { $cond: [{ $eq: [{ $round: [safeRating] }, 5] }, 1, 0] } },
          },
        },
      ]);

      const agg = reviewAgg?.[0];
      if (agg && agg.count > 0) {
        ratingStats = {
          avg: parseFloat((agg.sum / agg.count).toFixed(1)),
          totalReviews: agg.count,
          breakdown: { 1: agg.s1, 2: agg.s2, 3: agg.s3, 4: agg.s4, 5: agg.s5 },
        };
      } else {
        const ratingList = filterOptionsRaw.map(i => Number(i?.rating) || 0).filter(r => r > 0);
        ratingStats = {
          avg: ratingList.length ? parseFloat((ratingList.reduce((s, r) => s + r, 0) / ratingList.length).toFixed(1)) : 0,
          totalReviews: ratingList.length,
          breakdown: ratingList.reduce((acc, r) => {
            const key = Math.round(r);
            acc[key] = (acc[key] || 0) + 1;
            return acc;
          }, {}),
        };
      }
    }

    return response.status(200).json({
      error: false,
      success: true,
      products: applyUserRatingFieldsList(products),
      total,
      totalStoreProducts,
      inStockCount,
      saleCount,
      priceBounds,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      hasMore: page * limit < total,
      categories,
      filterOptions,
      ratingStats,
    });
  } catch (error) {
    return response.status(500).json({
      message: error.message || error,
      error: true,
      success: false,
    });
  }
}

export async function getSellerProducts(request, response) {
  try {
    const role = request.currentUser?.role;
    const page = Math.max(parseInt(request.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(request.query.limit, 10) || 25, 1), 200);
    const skip = (page - 1) * limit;

    // All GoMarket shop sellers (Fashion, Electronics, Grocery, etc.) use GroceryShop model
    if (GO_MARKET_SHOP_SELLERS.includes(role)) {
      const shop = await getSellerGroceryShop(request.userId, request.currentUser.email);
      if (!shop) {
        return response.status(200).json({
          error: false, success: true, products: [], total: 0, totalCount: 0, filteredCount: 0,
          totalPages: 0, page, outOfStock: 0, lowStockCount: 0, inStockCount: 0, featuredCount: 0,
          analytics: {}, filterCategories: [],
        });
      }

      const filter = buildGoMarketShopQuery(shop._id, request.query);
      const sort = buildProductSort(request.query.sortBy, "grocery");

      const [products, filteredCount, aggArr, catDocs] = await Promise.all([
        GroceryProduct.find(filter)
          .sort(sort)
          .populate("categoryId subCategoryId")
          .skip(skip)
          .limit(limit)
          .lean(),
        GroceryProduct.countDocuments(filter),
        GroceryProduct.aggregate([
          { $match: { shopId: shop._id } },
          {
            $group: {
              _id: null,
              totalCount: { $sum: 1 },
              inStockCount: { $sum: { $cond: [{ $gt: [{ $ifNull: ["$stock", 0] }, 0] }, 1, 0] } },
              lowStockCount: {
                $sum: {
                  $cond: [
                    { $and: [{ $gt: [{ $ifNull: ["$stock", 0] }, 0] }, { $lt: [{ $ifNull: ["$stock", 0] }, 10] }] },
                    1,
                    0,
                  ],
                },
              },
              outOfStock: { $sum: { $cond: [{ $lte: [{ $ifNull: ["$stock", 0] }, 0] }, 1, 0] } },
              featuredCount: { $sum: { $cond: [{ $eq: ["$isFeatured", true] }, 1, 0] } },
              discountedCount: {
                $sum: {
                  $cond: [
                    { $and: [{ $gt: [{ $ifNull: ["$discountPrice", 0] }, 0] }, { $lt: ["$discountPrice", "$price"] }] },
                    1,
                    0,
                  ],
                },
              },
              totalSales: { $sum: { $ifNull: ["$soldCount", 0] } },
              avgPrice: { $avg: { $ifNull: ["$price", 0] } },
              totalInventoryValue: {
                $sum: { $multiply: [{ $max: [{ $ifNull: ["$stock", 0] }, 0] }, { $ifNull: ["$price", 0] }] },
              },
            },
          },
        ]),
        GroceryProduct.find({ shopId: shop._id, categoryId: { $ne: null } })
          .select("categoryId")
          .populate("categoryId", "name")
          .lean(),
      ]);

      const raw = aggArr?.[0] || {};
      const catMap = new Map();
      catDocs.forEach((doc) => {
        if (doc.categoryId?._id && doc.categoryId?.name) {
          catMap.set(String(doc.categoryId._id), { _id: String(doc.categoryId._id), name: doc.categoryId.name });
        }
      });

      const stats = {
        totalCount: Number(raw.totalCount || 0),
        inStockCount: Number(raw.inStockCount || 0),
        lowStockCount: Number(raw.lowStockCount || 0),
        outOfStock: Number(raw.outOfStock || 0),
        featuredCount: Number(raw.featuredCount || 0),
        discountedCount: Number(raw.discountedCount || 0),
        totalSales: Number(raw.totalSales || 0),
        avgPrice: Math.round(Number(raw.avgPrice || 0)),
        totalInventoryValue: Math.round(Number(raw.totalInventoryValue || 0)),
      };

      return response.status(200).json({
        error: false,
        success: true,
        products: products.map(mapGroceryProductToAdminProduct),
        total: filteredCount,
        filteredCount,
        totalCount: stats.totalCount,
        inStockCount: stats.inStockCount,
        outOfStock: stats.outOfStock,
        lowStockCount: stats.lowStockCount,
        featuredCount: stats.featuredCount,
        analytics: stats,
        filterCategories: [...catMap.values()].sort((a, b) => a.name.localeCompare(b.name)),
        totalPages: Math.ceil(filteredCount / limit),
        page,
      });
    }

    if (role === "RESTAURANT_SELLER") {
      const restaurant = await getSellerRestaurant(request.userId, request.currentUser.email);
      if (!restaurant) {
        return response.status(200).json({
          error: false, success: true, products: [], total: 0, totalCount: 0, filteredCount: 0,
          totalPages: 0, page, totalOnMenu: 0, totalMenuCount: 0, analytics: {}, filterCategories: [],
        });
      }

      const filter = buildRestaurantItemQuery(restaurant._id, request.query);
      const sort = buildProductSort(request.query.sortBy, "restaurant");

      const [items, filteredCount, totalMenuCount, aggArr, catDocs] = await Promise.all([
        RestaurantItem.find(filter)
          .sort(sort)
          .populate("categoryId subCategoryId")
          .skip(skip)
          .limit(limit)
          .lean(),
        RestaurantItem.countDocuments(filter),
        RestaurantMenu.countDocuments({ restaurantId: restaurant._id }),
        RestaurantItem.aggregate([
          { $match: { restaurantId: restaurant._id } },
          {
            $group: {
              _id: null,
              totalCount: { $sum: 1 },
              availableCount: { $sum: { $cond: [{ $ne: ["$isAvailable", false] }, 1, 0] } },
              unavailableCount: { $sum: { $cond: [{ $eq: ["$isAvailable", false] }, 1, 0] } },
              featuredCount: { $sum: { $cond: [{ $eq: ["$isFeatured", true] }, 1, 0] } },
              discountedCount: {
                $sum: {
                  $cond: [
                    { $and: [{ $gt: [{ $ifNull: ["$discountPrice", 0] }, 0] }, { $lt: ["$discountPrice", "$price"] }] },
                    1,
                    0,
                  ],
                },
              },
              totalSales: { $sum: { $ifNull: ["$soldCount", 0] } },
              avgPrice: { $avg: { $ifNull: ["$price", 0] } },
            },
          },
        ]),
        RestaurantItem.find({ restaurantId: restaurant._id, categoryId: { $ne: null } })
          .select("categoryId")
          .populate("categoryId", "name")
          .lean(),
      ]);

      const raw = aggArr?.[0] || {};
      const catMap = new Map();
      catDocs.forEach((doc) => {
        if (doc.categoryId?._id && doc.categoryId?.name) {
          catMap.set(String(doc.categoryId._id), { _id: String(doc.categoryId._id), name: doc.categoryId.name });
        }
      });

      const stats = {
        totalCount: Number(raw.totalCount || 0),
        inStockCount: Number(raw.availableCount || 0),
        outOfStock: Number(raw.unavailableCount || 0),
        lowStockCount: 0,
        featuredCount: Number(raw.featuredCount || 0),
        discountedCount: Number(raw.discountedCount || 0),
        totalSales: Number(raw.totalSales || 0),
        avgPrice: Math.round(Number(raw.avgPrice || 0)),
        totalInventoryValue: 0,
      };

      return response.status(200).json({
        error: false,
        success: true,
        products: items.map(mapRestaurantItemToAdminProduct),
        total: filteredCount,
        filteredCount,
        totalCount: stats.totalCount,
        totalOnMenu: stats.inStockCount,
        inStockCount: stats.inStockCount,
        outOfStock: stats.outOfStock,
        featuredCount: stats.featuredCount,
        totalMenuCount,
        analytics: stats,
        filterCategories: [...catMap.values()].sort((a, b) => a.name.localeCompare(b.name)),
        totalPages: Math.ceil(filteredCount / limit),
        page,
      });
    }

    if (role === "MARKET_SELLER") {
      const user = await UserModel.findById(request.userId).select("sellerMarketId storeProfile.marketId").lean();
      const marketId = user?.sellerMarketId || user?.storeProfile?.marketId || null;
      if (!marketId) {
        return response.status(200).json({
          error: false, success: true, products: [], total: 0, totalCount: 0, filteredCount: 0,
          totalPages: 0, page, analytics: {}, brands: [],
        });
      }

      const [shops, restaurants, profileSellers] = await Promise.all([
        GroceryShop.find({ marketId }).select("_id").lean(),
        Restaurant.find({ marketId }).select("_id").lean(),
        UserModel.find({ "storeProfile.marketId": marketId }).select("_id").lean(),
      ]);

      const sellerIds = profileSellers.map((s) => s._id);
      const filter = buildStandardProductQuery(request.query, { seller: { $in: sellerIds } });
      const sort = buildProductSort(request.query.sortBy, "standard");

      const [stdProducts, filteredCount, aggArr] = sellerIds.length
        ? await Promise.all([
            ProductModel.find(filter)
              .populate("seller", "name email role status storeProfile")
              .sort(sort)
              .skip(skip)
              .limit(limit)
              .lean(),
            ProductModel.countDocuments(filter),
            ProductModel.aggregate([
              { $match: { seller: { $in: sellerIds } } },
              {
                $group: {
                  _id: null,
                  totalCount: { $sum: 1 },
                  inStockCount: { $sum: { $cond: [{ $gt: [{ $ifNull: ["$countInStock", 0] }, 0] }, 1, 0] } },
                  lowStockCount: {
                    $sum: {
                      $cond: [
                        { $and: [{ $gt: [{ $ifNull: ["$countInStock", 0] }, 0] }, { $lte: [{ $ifNull: ["$countInStock", 0] }, 5] }] },
                        1,
                        0,
                      ],
                    },
                  },
                  outOfStock: { $sum: { $cond: [{ $lte: [{ $ifNull: ["$countInStock", 0] }, 0] }, 1, 0] } },
                  featuredCount: { $sum: { $cond: [{ $eq: ["$isFeatured", true] }, 1, 0] } },
                  totalSales: { $sum: { $ifNull: ["$sale", 0] } },
                  avgPrice: { $avg: { $ifNull: ["$price", 0] } },
                  totalInventoryValue: {
                    $sum: { $multiply: [{ $max: [{ $ifNull: ["$countInStock", 0] }, 0] }, { $ifNull: ["$price", 0] }] },
                  },
                },
              },
            ]),
          ])
        : [[], 0, []];

      const raw = aggArr?.[0] || {};
      const stats = {
        totalCount: Number(raw.totalCount || 0),
        inStockCount: Number(raw.inStockCount || 0),
        lowStockCount: Number(raw.lowStockCount || 0),
        outOfStock: Number(raw.outOfStock || 0),
        featuredCount: Number(raw.featuredCount || 0),
        totalSales: Number(raw.totalSales || 0),
        avgPrice: Math.round(Number(raw.avgPrice || 0)),
        totalInventoryValue: Math.round(Number(raw.totalInventoryValue || 0)),
        shopsCount: shops.length,
        restaurantsCount: restaurants.length,
      };

      return response.status(200).json({
        error: false,
        success: true,
        products: applyUserRatingFieldsList(stdProducts),
        total: filteredCount,
        filteredCount,
        totalCount: stats.totalCount,
        inStockCount: stats.inStockCount,
        lowStockCount: stats.lowStockCount,
        outOfStock: stats.outOfStock,
        featuredCount: stats.featuredCount,
        analytics: stats,
        brands: [],
        totalPages: Math.ceil(filteredCount / limit),
        page,
      });
    }

    // Standard SELLER
    const sellerObjId = mongoose.Types.ObjectId.isValid(String(request.userId))
      ? new mongoose.Types.ObjectId(String(request.userId))
      : request.userId;
    const filter = buildStandardProductQuery(request.query, { seller: sellerObjId });
    const sort = buildProductSort(request.query.sortBy, "standard");

    const [products, filteredCount, aggArr] = await Promise.all([
      ProductModel.find(filter)
        .sort(sort)
        .populate("seller", "name email role status storeProfile")
        .skip(skip)
        .limit(limit)
        .lean(),
      ProductModel.countDocuments(filter),
      ProductModel.aggregate([
        { $match: { seller: sellerObjId } },
        {
          $facet: {
            stats: [
              {
                $group: {
                  _id: null,
                  totalCount: { $sum: 1 },
                  inStockCount: { $sum: { $cond: [{ $gt: [{ $ifNull: ["$countInStock", 0] }, 0] }, 1, 0] } },
                  lowStockCount: {
                    $sum: {
                      $cond: [
                        { $and: [{ $gt: [{ $ifNull: ["$countInStock", 0] }, 0] }, { $lte: [{ $ifNull: ["$countInStock", 0] }, 5] }] },
                        1,
                        0,
                      ],
                    },
                  },
                  outOfStock: { $sum: { $cond: [{ $lte: [{ $ifNull: ["$countInStock", 0] }, 0] }, 1, 0] } },
                  featuredCount: { $sum: { $cond: [{ $eq: ["$isFeatured", true] }, 1, 0] } },
                  discountedCount: { $sum: { $cond: [{ $gt: [{ $ifNull: ["$discount", 0] }, 0] }, 1, 0] } },
                  totalSales: { $sum: { $ifNull: ["$sale", 0] } },
                  avgPrice: { $avg: { $ifNull: ["$price", 0] } },
                  avgRating: { $avg: { $ifNull: ["$rating", 0] } },
                  totalInventoryValue: {
                    $sum: { $multiply: [{ $max: [{ $ifNull: ["$countInStock", 0] }, 0] }, { $ifNull: ["$price", 0] }] },
                  },
                },
              },
            ],
            brands: [
              { $match: { brand: { $type: "string", $nin: ["", " "] } } },
              { $group: { _id: "$brand", count: { $sum: 1 } } },
              { $sort: { count: -1 } },
              { $limit: 30 },
            ],
          },
        },
      ]),
    ]);

    const raw = aggArr?.[0]?.stats?.[0] || {};
    const stats = {
      totalCount: Number(raw.totalCount || 0),
      inStockCount: Number(raw.inStockCount || 0),
      lowStockCount: Number(raw.lowStockCount || 0),
      outOfStock: Number(raw.outOfStock || 0),
      featuredCount: Number(raw.featuredCount || 0),
      discountedCount: Number(raw.discountedCount || 0),
      totalSales: Number(raw.totalSales || 0),
      avgPrice: Math.round(Number(raw.avgPrice || 0)),
      avgRating: Number(Number(raw.avgRating || 0).toFixed(1)),
      totalInventoryValue: Math.round(Number(raw.totalInventoryValue || 0)),
    };
    const brands = (aggArr?.[0]?.brands || []).map((b) => b._id).filter(Boolean);

    return response.status(200).json({
      error: false,
      success: true,
      products: applyUserRatingFieldsList(products),
      total: filteredCount,
      filteredCount,
      totalCount: stats.totalCount,
      inStockCount: stats.inStockCount,
      lowStockCount: stats.lowStockCount,
      outOfStock: stats.outOfStock,
      featuredCount: stats.featuredCount,
      analytics: stats,
      brands,
      totalPages: Math.ceil(filteredCount / limit),
      page,
    });
  } catch (error) {
    return response.status(500).json({
      message: error.message || error,
      error: true,
      success: false,
    });
  }
}
//get all products count

export async function getProductsCount(request, response) {
  try {
    const productsCount = await ProductModel.countDocuments();

    if (!productsCount) {
      response.status(500).json({
        error: true,
        success: false,
      });
    }

    return response.status(200).json({
      error: false,
      success: true,
      productCount: productsCount,
    });
  } catch (error) {
    return response.status(500).json({
      message: error.message || error,
      error: true,
      success: false,
    });
  }
}

//get all features products
export async function getAllFeaturedProducts(request, response) {
  try {
    const products = await ProductModel.find({
      isFeatured: true,
    }).populate("category");

    if (!products) {
      response.status(500).json({
        error: true,
        success: false,
      });
    }

    return response.status(200).json({
      error: false,
      success: true,
      products: applyUserRatingFieldsList(products),
    });
  } catch (error) {
    return response.status(500).json({
      message: error.message || error,
      error: true,
      success: false,
    });
  }
}

//get all features products have banners
export async function getAllProductsBanners(request, response) {
  try {
    const products = await ProductModel.find({
      isDisplayOnHomeBanner: true,
    }).populate("category");

    if (!products) {
      response.status(500).json({
        error: true,
        success: false,
      });
    }

    return response.status(200).json({
      error: false,
      success: true,
      products: products,
    });
  } catch (error) {
    return response.status(500).json({
      message: error.message || error,
      error: true,
      success: false,
    });
  }
}

//delete product
export async function deleteProduct(request, response) {
  if (GO_MARKET_SHOP_SELLERS.includes(request.currentUser?.role)) {
    const owned = await assertSellerOwnsGroceryProduct(
      request.params.id,
      request.userId,
      request.currentUser.email,
    );
    if (!owned) {
      return response.status(404).json({ message: "Product Not found", error: true, success: false });
    }
    await GroceryProduct.findByIdAndDelete(request.params.id);
    await bumpGroceryShopProductCount(owned.shop._id, -1);
    return response.status(200).json({ success: true, error: false, message: "Product Deleted!" });
  }

  if (request.currentUser?.role === "RESTAURANT_SELLER") {
    const owned = await assertSellerOwnsRestaurantItem(
      request.params.id,
      request.userId,
      request.currentUser.email,
    );
    if (!owned) {
      return response.status(404).json({ message: "Product Not found", error: true, success: false });
    }
    await RestaurantItem.findByIdAndDelete(request.params.id);
    return response.status(200).json({ success: true, error: false, message: "Product Deleted!" });
  }

  const product = await ProductModel.findById(request.params.id).populate("category");
  if (!product) {
    return response.status(404).json({ message: "Product Not found", error: true, success: false });
  }
  for (const img of product.images) {
    const imageName = img.split("/").pop().split(".")[0];
    if (imageName) cloudinary.uploader.destroy(imageName, () => {});
  }
  const deletedProduct = await ProductModel.findByIdAndDelete(request.params.id);
  if (!deletedProduct) {
    return response.status(404).json({ message: "Product not deleted!", success: false, error: true });
  }
  _cacheDel(request.params.id); // ✅ FIX: cache invalidate
  invalidateCatalogIndex();
  return response.status(200).json({ success: true, error: false, message: "Product Deleted!" });
}

//delete multiple products
export async function deleteMultipleProduct(request, response) {
  const { ids } = request.body;
  if (!ids || !Array.isArray(ids)) {
    return response.status(400).json({ error: true, success: false, message: "Invalid input" });
  }

  if (GO_MARKET_SHOP_SELLERS.includes(request.currentUser?.role)) {
    const shop = await getSellerGroceryShop(request.userId, request.currentUser.email);
    if (!shop) {
      return response.status(400).json({ error: true, success: false, message: "No grocery shop found" });
    }
    const result = await GroceryProduct.deleteMany({ _id: { $in: ids }, shopId: shop._id });
    if (result.deletedCount) await bumpGroceryShopProductCount(shop._id, -result.deletedCount);
    return response.status(200).json({
      message: "Product delete successfully",
      error: false,
      success: true,
    });
  }

  if (request.currentUser?.role === "RESTAURANT_SELLER") {
    const restaurant = await getSellerRestaurant(request.userId, request.currentUser.email);
    if (!restaurant) {
      return response.status(400).json({ error: true, success: false, message: "No restaurant found" });
    }
    await RestaurantItem.deleteMany({ _id: { $in: ids }, restaurantId: restaurant._id });
    return response.status(200).json({
      message: "Product delete successfully",
      error: false,
      success: true,
    });
  }

  for (const id of ids) {
    const product = await ProductModel.findById(id);
    if (product) {
      for (const img of product.images) {
        const imageName = img.split("/").pop().split(".")[0];
        if (imageName) cloudinary.uploader.destroy(imageName, () => {});
      }
    }
    _cacheDel(id); // ✅ FIX: cache invalidate
  }
  try {
    await ProductModel.deleteMany({ _id: { $in: ids } });
    invalidateCatalogIndex();
    return response.status(200).json({ message: "Product delete successfully", error: false, success: true });
  } catch (error) {
    return response.status(500).json({ message: error.message || error, error: true, success: false });
  }
}

// ── GET SINGLE PRODUCT — OPTIMIZED ──────────────────────────────────────────
// FIX 1: .lean() → plain JS object, 2-3x faster (no Mongoose document overhead)
// FIX 2: In-memory cache (5 min TTL) → dobara click pe instant response
// FIX 3: Cache-Control header → browser bhi cache kar sakta hai
export async function getProduct(request, response) {
  try {
    const id = request.params.id;

    if (GO_MARKET_SHOP_SELLERS.includes(request.currentUser?.role)) {
      const owned = await assertSellerOwnsGroceryProduct(id, request.userId, request.currentUser.email);
      if (!owned) {
        return response.status(404).json({ message: "The product is not found", error: true, success: false });
      }
      const product = await GroceryProduct.findById(id).populate("categoryId subCategoryId").lean();
      return response.status(200).json({
        error: false,
        success: true,
        product: mapGroceryProductToAdminProduct(product),
      });
    }

    if (request.currentUser?.role === "RESTAURANT_SELLER") {
      const owned = await assertSellerOwnsRestaurantItem(id, request.userId, request.currentUser.email);
      if (!owned) {
        return response.status(404).json({ message: "The product is not found", error: true, success: false });
      }
      const product = await RestaurantItem.findById(id).populate("categoryId subCategoryId").lean();
      return response.status(200).json({
        error: false,
        success: true,
        product: mapRestaurantItemToAdminProduct(product),
      });
    }

    // Cache hit — instant return, no DB call
    const cached = _cacheGet(id);
    if (cached) {
      return response
        .status(200)
        .set("Cache-Control", "public, max-age=60, stale-while-revalidate=300")
        .json({ error: false, success: true, product: applyUserRatingFields({ ...cached }) });
    }

    // Cache miss — DB se fetch, lean() se fast
    const product = await ProductModel.findById(id)
      .populate("category")
      .lean(); // ✅ KEY FIX
    
    if (!product) {
      const groceryProduct = await GroceryProduct.findById(id)
        .populate("categoryId subCategoryId")
        .lean();
      if (groceryProduct) {
        return response.status(200).json({
          error: false,
          success: true,
          product: mapGroceryProductToAdminProduct(groceryProduct),
        });
      }

      const restaurantItem = await RestaurantItem.findById(id)
        .populate("categoryId subCategoryId")
        .lean();
      if (restaurantItem) {
        return response.status(200).json({
          error: false,
          success: true,
          product: mapRestaurantItemToAdminProduct(restaurantItem),
        });
      }

      return response.status(404).json({ message: "The product is not found", error: true, success: false });
    }

    applyUserRatingFields(product);
    _cacheSet(id, product); // save for next request

    return response
      .status(200)
      .set("Cache-Control", "public, max-age=60, stale-while-revalidate=300")
      .json({ error: false, success: true, product });
  } catch (error) {
    return response.status(500).json({ message: error.message || error, error: true, success: false });
  }
}

//delete images
export async function removeImageFromCloudinary(request, response) {
  const imgUrl = request.query.img;
  const imageName = imgUrl.split("/").pop().split(".")[0];
  if (imageName) {
    const res = await cloudinary.uploader.destroy(imageName, () => {});
    if (res) response.status(200).send(res);
  }
}

//updated product
export async function updateProduct(request, response) {
  try {
    const incomingImages = Array.isArray(request.body.images) ? request.body.images.filter(Boolean) : [];
    const imageUrl = incomingImages[0] || request.body.image || "";

    if (GO_MARKET_SHOP_SELLERS.includes(request.currentUser?.role)) {
      const owned = await assertSellerOwnsGroceryProduct(
        request.params.id,
        request.userId,
        request.currentUser.email,
      );
      if (!owned) {
        return response.status(404).json({ error: true, success: false, message: "Product not found" });
      }

      const product = await GroceryProduct.findByIdAndUpdate(
        request.params.id,
        {
          name: request.body.name,
          title: request.body.title !== undefined ? request.body.title : owned.product.title,
          specifications: request.body.specifications !== undefined
            ? normalizeSpecifications(request.body.specifications)
            : owned.product.specifications,
            productOptions: request.body.productOptions !== undefined ? request.body.productOptions : owned.product.productOptions,
          description: request.body.description,
            isFeatured: request.body.isFeatured !== undefined
              ? Boolean(request.body.isFeatured)
              : owned.product.isFeatured,
            keywords: request.body.keywords !== undefined ? request.body.keywords : owned.product.keywords,
            tags: request.body.tags !== undefined ? request.body.tags : owned.product.tags,
            searchKeywords: request.body.searchKeywords !== undefined
              ? request.body.searchKeywords
              : owned.product.searchKeywords,
            seoDescription: request.body.seoDescription !== undefined
              ? request.body.seoDescription
              : owned.product.seoDescription,
            attributes: request.body.attributes !== undefined ? request.body.attributes : owned.product.attributes,
            productType: request.body.productType !== undefined ? request.body.productType : owned.product.productType,
          image: imageUrl || owned.product.image,
          images: incomingImages.length ? incomingImages : (owned.product.images || (owned.product.image ? [owned.product.image] : [])),
          categoryId: request.body.goMarketCategoryId || request.body.categoryId || owned.product.categoryId,
          subCategoryId: request.body.goMarketSubCategoryId || request.body.subCategoryId || owned.product.subCategoryId,
          price: Number(request.body.price ?? owned.product.price),
          discountPrice: Number(request.body.oldPrice ?? request.body.discountPrice ?? owned.product.discountPrice),
          stock: Number(request.body.countInStock ?? owned.product.stock),
        },
        { new: true },
      ).populate("categoryId subCategoryId").lean();

      return response.status(200).json({
        message: "The product is updated",
        error: false,
        success: true,
        product: mapGroceryProductToAdminProduct(product),
      });
    }

    if (request.currentUser?.role === "RESTAURANT_SELLER") {
      const owned = await assertSellerOwnsRestaurantItem(
        request.params.id,
        request.userId,
        request.currentUser.email,
      );
      if (!owned) {
        return response.status(404).json({ error: true, success: false, message: "Product not found" });
      }

      const product = await RestaurantItem.findByIdAndUpdate(
        request.params.id,
        {
          itemName: request.body.name,
          title: request.body.title !== undefined ? request.body.title : owned.item.title,
          specifications: request.body.specifications !== undefined
            ? normalizeSpecifications(request.body.specifications)
            : owned.item.specifications,
            productOptions: request.body.productOptions !== undefined ? request.body.productOptions : owned.item.productOptions,
          description: request.body.description,
          isFeatured: request.body.isFeatured !== undefined
            ? Boolean(request.body.isFeatured)
            : owned.item.isFeatured,
          keywords: request.body.keywords !== undefined ? request.body.keywords : owned.item.keywords,
          tags: request.body.tags !== undefined ? request.body.tags : owned.item.tags,
          searchKeywords: request.body.searchKeywords !== undefined
            ? request.body.searchKeywords
            : owned.item.searchKeywords,
          seoDescription: request.body.seoDescription !== undefined
            ? request.body.seoDescription
            : owned.item.seoDescription,
          attributes: request.body.attributes !== undefined ? request.body.attributes : owned.item.attributes,
          productType: request.body.productType !== undefined ? request.body.productType : owned.item.productType,
          image: imageUrl || owned.item.image,
          images: incomingImages.length ? incomingImages : (owned.item.images || (owned.item.image ? [owned.item.image] : [])),
          categoryId: request.body.goMarketCategoryId || request.body.categoryId || owned.item.categoryId,
          subCategoryId: request.body.goMarketSubCategoryId || request.body.subCategoryId || owned.item.subCategoryId,
          price: Number(request.body.price ?? owned.item.price),
          discountPrice: Number(request.body.oldPrice ?? request.body.discountPrice ?? owned.item.discountPrice),
          isAvailable: request.body.isAvailable !== undefined
            ? Boolean(request.body.isAvailable)
            : owned.item.isAvailable,
          foodType: request.body.foodType !== undefined ? request.body.foodType : owned.item.foodType,
        },
        { new: true },
      ).populate("categoryId subCategoryId").lean();

      return response.status(200).json({
        message: "The product is updated",
        error: false,
        success: true,
        product: mapRestaurantItemToAdminProduct(product),
      });
    }

    const existingProduct = await ProductModel.findById(request.params.id);
    if (!existingProduct) {
      return response.status(404).json({ error: true, success: false, message: "Product not found" });
    }
    if (isSellerRole(request.currentUser?.role) && existingProduct.seller?.toString() !== request.userId) {
      return response.status(403).json({ error: true, success: false, message: "You can update only your products" });
    }
    const incomingBadge = typeof request.body.badge === "string" ? request.body.badge.trim() : "";
    const nextBadge =
      request.currentUser?.role === "ADMIN" &&
      request.body.badge !== undefined &&
      ALLOWED_PRODUCT_BADGES.has(incomingBadge)
        ? incomingBadge
        : existingProduct.badge;

    const product = await ProductModel.findByIdAndUpdate(
      request.params.id,
      {
        name: request.body.name,
        description: request.body.description,
        coverImage: request.body.coverImage !== undefined
          ? String(request.body.coverImage || "").trim()
          : existingProduct.coverImage,
        bannerimages: request.body.bannerimages,
        bannerTitleName: request.body.bannerTitleName,
        isDisplayOnHomeBanner: request.body.isDisplayOnHomeBanner,
        images: request.body.images,
        brand: request.body.brand,
        keywords: normalizeKeywords(request.body.keywords),
        price: request.body.price,
        oldPrice: request.body.oldPrice,
        catId: request.body.catId,
        catName: request.body.catName,
        subCat: request.body.subCat,
        subCatId: request.body.subCatId,
        category: request.body.category,
        thirdsubCat: request.body.thirdsubCat,
        thirdsubCatId: request.body.thirdsubCatId,
        countInStock: request.body.countInStock,
        isFeatured: request.body.isFeatured,
        badge: nextBadge,
        discount: request.body.discount,
        productRam: request.body.productRam,
        size: request.body.size,
        productWeight: request.body.productWeight,
        sale: request.body.sale || 0,
        colorOptions: request.body.colorOptions || [],
        specifications: request.body.specifications || [],
        productOptions: request.body.productOptions || [],
        seller: request.body.seller,
      },
      { new: true },
    );
    if (!product) {
      return response.status(404).json({ message: "the product can not be updated!", status: false });
    }
    _cacheDel(request.params.id); // ✅ FIX: update ke baad cache clear
    _filterOptionsCache = null;   // ✅ FIX: filter options refresh
    invalidateCatalogIndex();
    imagesArr = [];
    return response.status(200).json({ message: "The product is updated", error: false, success: true });
  } catch (error) {
    return response.status(500).json({ message: error.message || error, error: true, success: false });
  }
}
export async function createProductRAMS(request, response) {
  try {
    let productRAMS = new ProductRAMSModel({
      name: request.body.name,
    });

    productRAMS = await productRAMS.save();

    if (!productRAMS) {
      response.status(500).json({
        error: true,
        success: false,
        message: "Product RAMS Not created",
      });
    }

    return response.status(200).json({
      message: "Product RAMS Created successfully",
      error: false,
      success: true,
      product: productRAMS,
    });
  } catch (error) {
    return response.status(500).json({
      message: error.message || error,
      error: true,
      success: false,
    });
  }
}

export async function deleteProductRAMS(request, response) {
  const productRams = await ProductRAMSModel.findById(request.params.id);

  if (!productRams) {
    return response.status(404).json({
      message: "Item Not found",
      error: true,
      success: false,
    });
  }

  const deletedProductRams = await ProductRAMSModel.findByIdAndDelete(
    request.params.id,
  );

  if (!deletedProductRams) {
    response.status(404).json({
      message: "Item not deleted!",
      success: false,
      error: true,
    });
  }

  return response.status(200).json({
    success: true,
    error: false,
    message: "Product Ram Deleted!",
  });
}

export async function updateProductRam(request, response) {
  try {
    const productRam = await ProductRAMSModel.findByIdAndUpdate(
      request.params.id,
      {
        name: request.body.name,
      },
      { new: true },
    );

    if (!productRam) {
      return response.status(404).json({
        message: "the product Ram can not be updated!",
        status: false,
      });
    }

    return response.status(200).json({
      message: "The product Ram is updated",
      error: false,
      success: true,
    });
  } catch (error) {
    return response.status(500).json({
      message: error.message || error,
      error: true,
      success: false,
    });
  }
}

export async function getProductRams(request, response) {
  try {
    const productRam = await ProductRAMSModel.find();

    if (!productRam) {
      return response.status(500).json({
        error: true,
        success: false,
      });
    }

    return response.status(200).json({
      error: false,
      success: true,
      data: productRam,
    });
  } catch (error) {
    return response.status(500).json({
      message: error.message || error,
      error: true,
      success: false,
    });
  }
}

export async function getProductRamsById(request, response) {
  try {
    const productRam = await ProductRAMSModel.findById(request.params.id);

    if (!productRam) {
      return response.status(500).json({
        error: true,
        success: false,
      });
    }

    return response.status(200).json({
      error: false,
      success: true,
      data: productRam,
    });
  } catch (error) {
    return response.status(500).json({
      message: error.message || error,
      error: true,
      success: false,
    });
  }
}

export async function createProductWEIGHT(request, response) {
  try {
    let productWeight = new ProductWEIGHTModel({
      name: request.body.name,
    });

    productWeight = await productWeight.save();

    if (!productWeight) {
      response.status(500).json({
        error: true,
        success: false,
        message: "Product WEIGHT Not created",
      });
    }

    return response.status(200).json({
      message: "Product WEIGHT Created successfully",
      error: false,
      success: true,
      product: productWeight,
    });
  } catch (error) {
    return response.status(500).json({
      message: error.message || error,
      error: true,
      success: false,
    });
  }
}

export async function deleteProductWEIGHT(request, response) {
  const productWeight = await ProductWEIGHTModel.findById(request.params.id);

  if (!productWeight) {
    return response.status(404).json({
      message: "Item Not found",
      error: true,
      success: false,
    });
  }

  const deletedProductWeight = await ProductWEIGHTModel.findByIdAndDelete(
    request.params.id,
  );

  if (!deletedProductWeight) {
    response.status(404).json({
      message: "Item not deleted!",
      success: false,
      error: true,
    });
  }

  return response.status(200).json({
    success: true,
    error: false,
    message: "Product Weight Deleted!",
  });
}

export async function updateProductWeight(request, response) {
  try {
    const productWeight = await ProductWEIGHTModel.findByIdAndUpdate(
      request.params.id,
      {
        name: request.body.name,
      },
      { new: true },
    );

    if (!productWeight) {
      return response.status(404).json({
        message: "the product weight can not be updated!",
        status: false,
      });
    }

    return response.status(200).json({
      message: "The product weight is updated",
      error: false,
      success: true,
    });
  } catch (error) {
    return response.status(500).json({
      message: error.message || error,
      error: true,
      success: false,
    });
  }
}

export async function getProductWeight(request, response) {
  try {
    const productWeight = await ProductWEIGHTModel.find();

    if (!productWeight) {
      return response.status(500).json({
        error: true,
        success: false,
      });
    }

    return response.status(200).json({
      error: false,
      success: true,
      data: productWeight,
    });
  } catch (error) {
    return response.status(500).json({
      message: error.message || error,
      error: true,
      success: false,
    });
  }
}

export async function getProductWeightById(request, response) {
  try {
    const productWeight = await ProductWEIGHTModel.findById(request.params.id);

    if (!productWeight) {
      return response.status(500).json({
        error: true,
        success: false,
      });
    }

    return response.status(200).json({
      error: false,
      success: true,
      data: productWeight,
    });
  } catch (error) {
    return response.status(500).json({
      message: error.message || error,
      error: true,
      success: false,
    });
  }
}

export async function createProductSize(request, response) {
  try {
    let productSize = new ProductSIZEModel({
      name: request.body.name,
    });

    productSize = await productSize.save();

    if (!productSize) {
      response.status(500).json({
        error: true,
        success: false,
        message: "Product size Not created",
      });
    }

    return response.status(200).json({
      message: "Product size Created successfully",
      error: false,
      success: true,
      product: productSize,
    });
  } catch (error) {
    return response.status(500).json({
      message: error.message || error,
      error: true,
      success: false,
    });
  }
}

export async function deleteProductSize(request, response) {
  const productSize = await ProductSIZEModel.findById(request.params.id);

  if (!productSize) {
    return response.status(404).json({
      message: "Item Not found",
      error: true,
      success: false,
    });
  }

  const deletedProductSize = await ProductSIZEModel.findByIdAndDelete(
    request.params.id,
  );

  if (!deletedProductSize) {
    response.status(404).json({
      message: "Item not deleted!",
      success: false,
      error: true,
    });
  }

  return response.status(200).json({
    success: true,
    error: false,
    message: "Product size Deleted!",
  });
}

export async function updateProductSize(request, response) {
  try {
    const productSize = await ProductSIZEModel.findByIdAndUpdate(
      request.params.id,
      {
        name: request.body.name,
      },
      { new: true },
    );

    if (!productSize) {
      return response.status(404).json({
        message: "the product size can not be updated!",
        status: false,
      });
    }

    return response.status(200).json({
      message: "The product size is updated",
      error: false,
      success: true,
    });
  } catch (error) {
    return response.status(500).json({
      message: error.message || error,
      error: true,
      success: false,
    });
  }
}

export async function getProductSize(request, response) {
  try {
    const productSize = await ProductSIZEModel.find();

    if (!productSize) {
      return response.status(500).json({
        error: true,
        success: false,
      });
    }

    return response.status(200).json({
      error: false,
      success: true,
      data: productSize,
    });
  } catch (error) {
    return response.status(500).json({
      message: error.message || error,
      error: true,
      success: false,
    });
  }
}

export async function getProductSizeById(request, response) {
  try {
    const productSize = await ProductSIZEModel.findById(request.params.id);

    if (!productSize) {
      return response.status(500).json({
        error: true,
        success: false,
      });
    }

    return response.status(200).json({
      error: false,
      success: true,
      data: productSize,
    });
  } catch (error) {
    return response.status(500).json({
      message: error.message || error,
      error: true,
      success: false,
    });
  }
}

export async function filters(request, response) {
  const {
    catId, subCatId, thirdsubCatId, minPrice, maxPrice, rating, ratingBands,
    colors, page, limit, brands, sizes, productTypes, priceRanges,
    saleOnly, stockStatus, discountRanges, weights, ramOptions, sortType, query,
  } = request.body;

  const filterQuery = {};
  if (catId?.length)         filterQuery.catId         = { $in: catId };
  if (subCatId?.length)      filterQuery.subCatId      = { $in: subCatId };
  if (thirdsubCatId?.length) filterQuery.thirdsubCatId = { $in: thirdsubCatId };
  if ((minPrice !== undefined && minPrice !== null && minPrice !== "" && Number(minPrice) > 0) || (maxPrice !== undefined && maxPrice !== null && maxPrice !== "" && Number(maxPrice) > 0 && Number(maxPrice) < 60000)) {
    filterQuery.price = {
      ...(Number(minPrice) > 0 ? { $gte: Number(minPrice) } : {}),
      ...(Number(maxPrice) > 0 && Number(maxPrice) < 60000 ? { $lte: Number(maxPrice) } : {}),
    };
  }
  if (rating?.length)        filterQuery.rating        = { $in: rating };
  if (ratingBands?.length) {
    const nums = ratingBands
      .map((rb) => (typeof rb === "object" && rb !== null ? Number(rb.min ?? rb.value) : Number(rb)))
      .filter((n) => Number.isFinite(n) && n > 0);
    if (nums.length) {
      filterQuery.rating = { $gte: Math.min(...nums) };
    }
  }
  if (colors?.length)        filterQuery["colorOptions.name"] = { $in: colors };
  if (brands?.length)        filterQuery.brand         = { $in: brands };
  if (sizes?.length)         filterQuery.size          = { $in: sizes };
  if (weights?.length)       filterQuery.productWeight = { $in: weights };
  if (ramOptions?.length)    filterQuery.productRam    = { $in: ramOptions };
  if (saleOnly)              filterQuery.discount      = { $gt: 0 };
  if (stockStatus === "inStock")    filterQuery.countInStock = { $gt: 0 };
  if (stockStatus === "outOfStock") filterQuery.countInStock = { $lte: 0 };
  if (discountRanges?.length) {
    const minDiscount = Math.min(...discountRanges.map(Number).filter(Boolean));
    if (Number.isFinite(minDiscount)) filterQuery.discount = { ...(filterQuery.discount || {}), $gte: minDiscount };
  }

  const andConditions = [];
  if (productTypes?.length) {
    andConditions.push({ $or: [
      { productType: { $in: productTypes } }, { thirdsubCat: { $in: productTypes } },
      { subCat: { $in: productTypes } },      { catName: { $in: productTypes } },
    ]});
  }
  if (query?.trim()) {
    const qr = new RegExp(query.trim(), "i");
    andConditions.push({ $or: [{ name: qr }, { description: qr }, { brand: qr }, { catName: qr }, { subCat: qr }, { thirdsubCat: qr }] });
  }
  if (priceRanges?.length) {
    const rangeFilters = priceRanges.map(r => { const [mn, mx] = String(r).split("-").map(Number); return (isNaN(mn)||isNaN(mx)) ? null : { price: { $gte: mn, $lte: mx } }; }).filter(Boolean);
    if (rangeFilters.length) andConditions.push({ $or: rangeFilters });
  }
  if (andConditions.length) filterQuery.$and = [...(filterQuery.$and || []), ...andConditions];

  const sortConfig = {
    bestSeller: { sale: -1, rating: -1, createdAt: -1, _id: -1 },
    bestseller: { sale: -1, rating: -1, createdAt: -1, _id: -1 },
    relevance:  { sale: -1, rating: -1, createdAt: -1, _id: -1 },
    latest:     { createdAt: -1, _id: -1 },
    popular:    { rating: -1, sale: -1, _id: -1 },
    rating:     { rating: -1, sale: -1, _id: -1 },
    featured:   { isFeatured: -1, sale: -1, _id: -1 },
    priceAsc:   { price: 1, _id: 1 },
    priceDesc:  { price: -1, _id: -1 },
    nameAsc:    { name: 1, _id: 1 },
    nameDesc:   { name: -1, _id: -1 },
  };

  try {
    const currentPage = Math.max(1, parseInt(page) || 1);
    const perPage     = Math.max(1, parseInt(limit) || 20);

    // ✅ FIX: products + count parallel mein, aur filterOptions cached
    const [products, total, filterOptions] = await Promise.all([
      ProductModel.find(filterQuery)
        .populate("category")
        .sort(sortConfig[sortType] || sortConfig.bestSeller)
        .skip((currentPage - 1) * perPage)
        .limit(perPage)
        .lean(), // ✅ lean()
      ProductModel.countDocuments(filterQuery),
      _getFilterOptions(), // ✅ FIX: cached — bar-bar poora DB scan nahi
    ]);

    return response.status(200).json({
      error: false, success: true, products: applyUserRatingFieldsList(products), total,
      page: currentPage, totalPages: Math.max(1, Math.ceil(total / perPage)),
      filterOptions,
    });
  } catch (error) {
    return response.status(500).json({ message: error.message || error, error: true, success: false });
  }
}

// Sort function
const sortItems = (products, sortBy, order) => products.sort((a, b) => {
  if (sortBy === "name")  return order === "asc" ? a.name.localeCompare(b.name) : b.name.localeCompare(a.name);
  if (sortBy === "price") return order === "asc" ? a.price - b.price : b.price - a.price;
  return 0;
});

export async function sortBy(request, response) {
  const { products, sortBy, order } = request.body;
  const sortedItems = sortItems([...products?.products], sortBy, order);
  return response.status(200).json({ error: false, success: true, products: sortedItems, totalPages: 0, page: 0 });
}

// Product search suggestions with fuzzy matching
export async function productSearchSuggestions(request, response) {
  try {
    const { q } = request.query;
    const query = String(q || "").trim();

    if (!query || query.length < 2) {
      return response.status(200).json({ 
        error: false, 
        success: true, 
        suggestions: [] 
      });
    }

    // Fetch products with basic search
    const products = await ProductModel.find({
      $or: [
        { name: new RegExp(query, "i") },
        { brand: new RegExp(query, "i") },
        { keywords: new RegExp(query, "i") },
        { catName: new RegExp(query, "i") },
        { subCat: new RegExp(query, "i") },
        { title: new RegExp(query, "i") },
        { searchKeywords: new RegExp(query, "i") },
        { seoDescription: new RegExp(query, "i") },
        { attributes: new RegExp(query, "i") },
        { productType: new RegExp(query, "i") },
      ]
    })
    .select("name brand catName subCat images image price discount title searchKeywords seoDescription attributes productType isSponsored")
    .sort({ isSponsored: -1 })
    .limit(200)
    .lean();

    // Use fuzzy matching to rank suggestions
    const rankedProducts = rankSuggestions(query, products, {
      limit: products.length,
      getLabel: (p) => {
        // Combine all SEO fields for better fuzzy matching
        const searchFields = [
          p.name,
          p.brand,
          p.catName,
          p.subCat,
          p.title || "",
          p.searchKeywords || "",
          p.seoDescription || "",
          p.attributes || "",
          p.productType || "",
          ...(p.keywords || []),
        ].filter(Boolean).join(" ");
        return searchFields;
      },
    });
    const suggestions = rankedProducts
      .sort((a, b) => Number(Boolean(b.isSponsored)) - Number(Boolean(a.isSponsored)))
      .slice(0, 8)
      .map((p) => ({
        _id: p._id,
        name: p.name,
        brand: p.brand,
        category: p.catName || p.subCat,
        image: p.image,
        price: p.price,
        discount: p.discount,
        isSponsored: p.isSponsored || false,
      }));

    return response.status(200).json({
      error: false,
      success: true,
      suggestions,
    });
  } catch (error) {
    return response.status(500).json({ 
      message: error.message || error, 
      error: true, 
      success: false 
    });
  }
}

export async function searchProductController(request, response) {
  try {
    const {
      query, page, limit, brands, sizes, productTypes, priceRanges,
      saleOnly, stockStatus, discountRanges, weights, ramOptions, ratingBands, sortType,
    } = request.body;
    const requestedPage  = parseInt(page)  || 1;
    const requestedLimit = parseInt(limit) || 20;

    if (!query) {
      return response.status(400).json({ error: true, success: false, message: "Query is required" });
    }

    const cleanQuery     = normalizeSearchText(query);
    const queryParts     = getMeaningfulSearchTokens(cleanQuery);
    const intentPhrases  = buildSearchIntentPhrases(cleanQuery);
    const fullQueryRegex = new RegExp(cleanQuery, "i");

    const intentPhraseMatchers = intentPhrases.map(phrase => {
      const r = new RegExp(phrase, "i");
      return { $or: [{ name:r },{ brand:r },{ description:r },{ keywords:r },{ catName:r },{ subCat:r },{ thirdsubCat:r },{ title:r },{ searchKeywords:r },{ seoDescription:r },{ attributes:r },{ productType:r }] };
    });
    const termBasedMatcher = queryParts.map(term => {
      const r = new RegExp(term, "i");
      return { $or: [{ name:r },{ brand:r },{ description:r },{ keywords:r },{ catName:r },{ subCat:r },{ thirdsubCat:r },{ title:r },{ searchKeywords:r },{ seoDescription:r },{ attributes:r },{ productType:r }] };
    });

    // ✅ BUILD MONGO QUERY WITH FILTERS (SERVER-SIDE)
    const mongoQuery = {
      $or: [
        { name: fullQueryRegex }, { brand: fullQueryRegex }, { description: fullQueryRegex },
        { keywords: fullQueryRegex }, { catName: fullQueryRegex }, { subCat: fullQueryRegex },
        { thirdsubCat: fullQueryRegex }, { title: fullQueryRegex }, { searchKeywords: fullQueryRegex },
        { seoDescription: fullQueryRegex }, { attributes: fullQueryRegex }, { productType: fullQueryRegex },
        ...intentPhraseMatchers,
        ...(termBasedMatcher.length ? [{ $and: termBasedMatcher }] : []),
      ],
    };

    // Apply filters to mongo query (server-side filtering)
    if (brands?.length)        mongoQuery.brand = { $in: brands };
    if (sizes?.length)         mongoQuery.size = { $in: sizes };
    if (weights?.length)       mongoQuery.productWeight = { $in: weights };
    if (ramOptions?.length)    mongoQuery.productRam = { $in: ramOptions };
    if (saleOnly)              mongoQuery.discount = { $gt: 0 };
    if (stockStatus === "inStock")    mongoQuery.countInStock = { $gt: 0 };
    if (stockStatus === "outOfStock") mongoQuery.countInStock = { $lte: 0 };
    
    if (discountRanges?.length) {
      const minDiscount = Math.min(...discountRanges.map(Number).filter(Boolean));
      if (Number.isFinite(minDiscount)) mongoQuery.discount = { ...(mongoQuery.discount || {}), $gte: minDiscount };
    }

    const andConditions = [];
    if (productTypes?.length) {
      andConditions.push({ $or: [
        { productType: { $in: productTypes } }, { thirdsubCat: { $in: productTypes } },
        { subCat: { $in: productTypes } },      { catName: { $in: productTypes } },
      ]});
    }
    if (priceRanges?.length) {
      const rangeFilters = priceRanges.map(r => { 
        const [mn, mx] = String(r).split("-").map(Number); 
        return (isNaN(mn)||isNaN(mx)) ? null : { price: { $gte: mn, $lte: mx } }; 
      }).filter(Boolean);
      if (rangeFilters.length) andConditions.push({ $or: rangeFilters });
    }
    if (ratingBands?.length) {
      const ratingFilters = ratingBands.map(({ min, max }) => {
        if (max === null) return { rating: { $gte: min } };
        return { rating: { $gte: min, $lt: max } };
      });
      if (ratingFilters.length) andConditions.push({ $or: ratingFilters });
    }
    if (andConditions.length) mongoQuery.$and = [...(mongoQuery.$and || []), ...andConditions];

    // ✅ SORT CONFIG (SERVER-SIDE)
    const sortConfig = {
      bestSeller: { isSponsored: -1, sale: -1, rating: -1, createdAt: -1, _id: -1 },
      latest:     { isSponsored: -1, createdAt: -1, _id: -1 },
      popular:    { isSponsored: -1, rating: -1, sale: -1, _id: -1 },
      featured:   { isSponsored: -1, isFeatured: -1, sale: -1, _id: -1 },
      priceAsc:   { isSponsored: -1, price: 1, _id: 1 },
      priceDesc:  { isSponsored: -1, price: -1, _id: -1 },
      nameAsc:    { isSponsored: -1, name: 1, _id: 1 },
      nameDesc:   { isSponsored: -1, name: -1, _id: -1 },
    };

    // ✅ SERVER-SIDE PAGINATION WITH SKIP & LIMIT
    const [products, total, filterOptions] = await Promise.all([
      ProductModel.find(mongoQuery)
        .populate("category")
        .sort(sortConfig[sortType] || sortConfig.bestSeller)
        .skip((requestedPage - 1) * requestedLimit)
        .limit(requestedLimit)
        .lean(),
      ProductModel.countDocuments(mongoQuery),
      _getFilterOptions(), // ✅ cached
    ]);

    // Build suggestions from first batch only (not all results)
    const suggestions = buildSearchSuggestions(products, query, "");
    const suggestionProducts = buildSuggestionProducts(products);
    const aiInsights = buildAiSearchInsights(products, "");

    return response.status(200).json({
      error: false, 
      success: true, 
      products: applyUserRatingFieldsList(products), 
      total,
      page: requestedPage, 
      totalPages: Math.max(1, Math.ceil(total/requestedLimit)),
      originalQuery: query, 
      correctedQuery: "",
      suggestions,
      suggestionProducts,
      aiInsights,
      filterOptions,
    });
  } catch (error) {
    return response.status(500).json({ message: error.message || error, error: true, success: false });
  }
}
// ─── Seller Dashboard Stats ───────────────────────────────────────────────────
// GET /api/product/seller/dashboard-stats
// Requires auth middleware — request.userId must be the seller's _id
export async function getSellerDashboardStats(request, response) {
  try {
    const sellerIdRaw = request.userId;

    let sellerId;
    try {
      sellerId = new mongoose.Types.ObjectId(sellerIdRaw);
    } catch {
      return response.status(400).json({ error: true, success: false, message: "Invalid seller ID" });
    }

    // 1. Total products this seller has listed
    const totalProducts = await ProductModel.countDocuments({ seller: sellerId });

    // 2. Dynamically import OrderModel to avoid circular deps
    //    Adjust path to match your project's order model location
    let OrderModel;
    try {
      const mod = await import("../models/order.model.js");
      OrderModel = mod.default;
    } catch {
      // Fallback: try alternate common path
      try {
        const mod = await import("../models/orders.model.js");
        OrderModel = mod.default;
      } catch {
        // Order model not found — return products only
        return response.status(200).json({
          error: false,
          success: true,
          totalProducts,
          totalOrders: 0,
          confirmedOrders: 0,
          deliveredOrders: 0,
          pendingOrders: 0,
          shippedOrders: 0,
          cancelledOrders: 0,
          totalEarning: 0,
          pendingEarning: 0,
          _note: "Order model not found — only product count available",
        });
      }
    }

    // 3. Get all orders that contain at least one product from this seller
    //    Supports two common order schemas:
    //      a) order.products[].seller  (product-level seller ref)
    //      b) order.sellerId           (order-level seller ref)
    const [orderAgg] = await OrderModel.aggregate([
      {
        $match: {
          $or: [
            { "products.seller": sellerId },
            { sellerId: sellerId },
          ],
        },
      },
      {
        $group: {
          _id: null,
          totalOrders:     { $sum: 1 },
          confirmedOrders: { $sum: { $cond: [{ $eq: [{ $toLower: "$order_status" }, "confirmed"] }, 1, 0] } },
          deliveredOrders: { $sum: { $cond: [{ $eq: [{ $toLower: "$order_status" }, "delivered"] }, 1, 0] } },
          pendingOrders:   { $sum: { $cond: [{ $eq: [{ $toLower: "$order_status" }, "pending"]   }, 1, 0] } },
          shippedOrders:   { $sum: { $cond: [{ $eq: [{ $toLower: "$order_status" }, "shipped"]   }, 1, 0] } },
          cancelledOrders: { $sum: { $cond: [{ $eq: [{ $toLower: "$order_status" }, "cancelled"] }, 1, 0] } },
          // Total earning = sum of totalAmt for delivered orders
          totalEarning:    {
            $sum: {
              $cond: [
                { $eq: [{ $toLower: "$order_status" }, "delivered"] },
                { $ifNull: ["$totalAmt", 0] },
                0,
              ],
            },
          },
          // Pending earning = sum of totalAmt for confirmed + shipped (not yet delivered)
          pendingEarning: {
            $sum: {
              $cond: [
                { $in: [{ $toLower: "$order_status" }, ["confirmed", "shipped"]] },
                { $ifNull: ["$totalAmt", 0] },
                0,
              ],
            },
          },
        },
      },
    ]);

    return response.status(200).json({
      error: false,
      success: true,
      totalProducts,
      totalOrders:     orderAgg?.totalOrders     || 0,
      confirmedOrders: orderAgg?.confirmedOrders || 0,
      deliveredOrders: orderAgg?.deliveredOrders || 0,
      pendingOrders:   orderAgg?.pendingOrders   || 0,
      shippedOrders:   orderAgg?.shippedOrders   || 0,
      cancelledOrders: orderAgg?.cancelledOrders || 0,
      totalEarning:    orderAgg?.totalEarning    || 0,
      pendingEarning:  orderAgg?.pendingEarning  || 0,
    });

  } catch (error) {
    return response.status(500).json({
      message: error.message || error,
      error: true,
      success: false,
    });
  }
}
// ═══════════════════════════════════════════════════════════════════════════════
// REVIEW CONTROLLERS
// ═══════════════════════════════════════════════════════════════════════════════

// POST /api/product/reviews/add  — Add a new review
export async function addReview(request, response) {
  try {
    const { image, userName, review, rating, productId } = request.body;
    const userId = request.userId; // auth middleware se aayega

    if (!review || !review.trim()) {
      return response.status(400).json({ error: true, message: "Review text is required" });
    }
    if (!productId) {
      return response.status(400).json({ error: true, message: "productId is required" });
    }
    if (!userId) {
      return response.status(400).json({ error: true, message: "userId is required" });
    }

    const ratingNum = Number(rating);
    if (isNaN(ratingNum) || ratingNum < 1 || ratingNum > 5) {
      return response.status(400).json({ error: true, message: "Rating must be 1–5" });
    }

    // Allow multiple reviews per user per product (removed unique constraint check)
    const newReview = await ReviewModel.create({
      image:     image     || "",
      userName:  userName  || "Anonymous",
      review:    review.trim(),
      rating:    String(ratingNum),
      userId,
      productId,
    });

    const stats = await recalculateProductRating(productId);

    return response.status(201).json({
      error:   false,
      success: true,
      message: "Review added successfully",
      review:  newReview,
      rating: stats.rating,
      numReviews: stats.numReviews,
    });
  } catch (error) {
    return response.status(500).json({ error: true, message: error.message || error });
  }
}

// GET /api/product/reviews/:productId  — Get paginated reviews for a product
// ── GET PRODUCT REVIEWS — OPTIMIZED ─────────────────────────────────────────
// FIX: Pehle 2 alag DB queries thi (paginated + full stats ke liye).
// Ab ek hi Promise.all mein — paginated reviews + aggregation stats ek saath.
export async function getProductReviews(request, response) {
  try {
    const { productId } = request.params;
    const page  = Math.max(1, parseInt(request.query.page)  || 1);
    const limit = Math.min(20, parseInt(request.query.limit) || 5);
    const sort  = request.query.sort || "NEWEST";

    if (!productId) {
      return response.status(400).json({ error: true, message: "productId is required" });
    }

    const sortMap = {
      NEWEST: { createdAt: -1 },
      OLDEST: { createdAt: 1 },
      HIGHEST: { rating: -1, createdAt: -1 },
      LOWEST: { rating: 1, createdAt: -1 },
      HELPFUL: { likesCount: -1, createdAt: -1 },
      MOST_HELPFUL: { likesCount: -1, createdAt: -1 },
    };
    const sortObj = sortMap[String(sort).toUpperCase()] || sortMap.NEWEST;

    const safeRating = {
      $convert: { input: "$rating", to: "double", onError: 0, onNull: 0 },
    };

    const baseFilter = {
      productId: String(productId),
      $or: [
        { targetType: "product" },
        { targetType: { $exists: false } },
        { targetType: "" },
        { targetType: null },
      ],
    };

    const andConditions = [baseFilter];
    const ratingNum = parseInt(request.query.rating, 10);
    if (Number.isInteger(ratingNum) && ratingNum >= 1 && ratingNum <= 5) {
      andConditions.push({
        $expr: { $eq: [{ $round: [safeRating] }, ratingNum] },
      });
    }

    const searchRaw = String(request.query.search || "").trim().slice(0, 80);
    if (searchRaw) {
      const escaped = searchRaw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const rx = new RegExp(escaped, "i");
      andConditions.push({ $or: [{ review: rx }, { userName: rx }] });
    }

    const listFilter = andConditions.length === 1 ? baseFilter : { $and: andConditions };

    // ✅ FIX: 3 kaam ek saath — filtered count + paginated find + full stats aggregation
    const [filteredTotal, reviews, statsAgg] = await Promise.all([
      ReviewModel.countDocuments(listFilter),
      ReviewModel.find(listFilter).sort(sortObj).skip((page - 1) * limit).limit(limit).lean(),
      ReviewModel.aggregate([
        { $match: baseFilter },
        { $group: {
          _id: null, sum: { $sum: safeRating }, count: { $sum: 1 },
          s1: { $sum: { $cond: [{ $eq: [{ $round: [safeRating] }, 1] }, 1, 0] } },
          s2: { $sum: { $cond: [{ $eq: [{ $round: [safeRating] }, 2] }, 1, 0] } },
          s3: { $sum: { $cond: [{ $eq: [{ $round: [safeRating] }, 3] }, 1, 0] } },
          s4: { $sum: { $cond: [{ $eq: [{ $round: [safeRating] }, 4] }, 1, 0] } },
          s5: { $sum: { $cond: [{ $eq: [{ $round: [safeRating] }, 5] }, 1, 0] } },
        }},
      ]),
    ]);

    const s = statsAgg[0] || { sum: 0, count: 0, s1: 0, s2: 0, s3: 0, s4: 0, s5: 0 };
    const total      = s.count;
    const avgRating  = s.count > 0 ? (s.sum / s.count).toFixed(1) : "0.0";
    const breakdown  = { "1": s.s1, "2": s.s2, "3": s.s3, "4": s.s4, "5": s.s5 };

    return response.status(200).json({
      error: false,
      success: true,
      reviews: formatReviewsWithLikes(reviews, request.userId),
      total,
      filteredTotal,
      avgRating,
      breakdown,
      page,
      limit,
      totalPages: Math.ceil(filteredTotal / limit) || 1,
      hasMore: page * limit < filteredTotal,
    });
  } catch (error) {
    return response.status(500).json({ error: true, message: error.message || error });
  }
}

// POST /api/product/reviews/:id/like — Toggle helpful/like on any review (standard or Go Market)
export async function toggleReviewLike(request, response) {
  try {
    const result = await toggleReviewLikeById(request.params.id, request.userId);
    return response.status(200).json({
      error: false,
      success: true,
      message: result.liked ? "Review marked helpful" : "Helpful mark removed",
      ...result,
    });
  } catch (error) {
    const status = Number(error?.statusCode) || 500;
    return response.status(status).json({
      error: true,
      success: false,
      message: error?.message || "Could not update review like",
    });
  }
}

// DELETE /api/product/reviews/:id  — Delete a review (admin only)
export async function deleteReview(request, response) {
  try {
    const deleted = await ReviewModel.findByIdAndDelete(request.params.id);
    if (!deleted) {
      return response.status(404).json({ error: true, message: "Review not found" });
    }

    await recalculateProductRating(deleted.productId);
    return response.status(200).json({ error: false, success: true, message: "Review deleted" });
  } catch (error) {
    return response.status(500).json({ error: true, message: error.message || error });
  }
}
