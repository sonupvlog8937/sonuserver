import mongoose from "mongoose";
import OrderModel from "../models/order.model.js";
import GroceryProduct from "../models/groceryProduct.model.js";
import RestaurantItem from "../models/restaurantItem.model.js";
import UserModel from "../models/user.model.js";
import CommissionConfig from "../models/commissionConfig.model.js";
import { normalizeCommissionConfig, resolveRoleEffectiveRate } from "../utils/commissionResolver.js";
import {
  buildLastNDaysBuckets,
  getStartOfDaysAgo,
  mergeDailySeries,
  buildPaymentSplit,
} from "../utils/dashboardSeries.js";
import {
  getSellerGroceryShop,
  getSellerRestaurant,
  assertSellerOwnsGroceryProduct,
  assertSellerOwnsRestaurantItem,
  mapGroceryProductToAdminProduct,
  mapRestaurantItemToAdminProduct,
} from "../utils/goMarketSellerCatalog.js";

const startOfToday = () => {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
};

const buildOrderStats = (orders) => {
  let todayOrders = 0;
  let todayRevenue = 0;
  let pendingOrders = 0;
  let preparingOrders = 0;
  let outForDelivery = 0;
  let deliveredToday = 0;

  const todayStart = startOfToday();

  for (const order of orders) {
    const status = (order.order_status || "").toLowerCase();
    const amt = Number(order.totalAmt || 0);
    const created = order.createdAt ? new Date(order.createdAt) : null;
    const isToday = created && created >= todayStart;

    if (status === "pending") pendingOrders++;
    if (status === "confirmed") preparingOrders++;
    if (status === "shipped") outForDelivery++;
    if (isToday) {
      todayOrders++;
      if (status === "delivered") {
        todayRevenue += amt;
        deliveredToday++;
      }
    }
  }

  return {
    todayOrders,
    todayRevenue,
    pendingOrders,
    preparingOrders,
    outForDelivery,
    deliveredToday,
    activeOrders: pendingOrders + preparingOrders + outForDelivery,
  };
};

export const getQuickCommerceOutlet = async (req, res) => {
  try {
    const role = req.currentUser?.role;
    const userId = req.userId;
    const email = req.currentUser?.email;

    // All GoMarket shop sellers (grocery, fashion, electronics, etc.) use GroceryShop model
    const GO_MARKET_SHOP_SELLERS = ['GROCERY_SELLER', 'FASHION_SELLER', 'ELECTRONICS_SELLER', 'MEDICAL_SELLER', 'BEAUTY_SELLER', 'HOME_KITCHEN_SELLER', 'GIFTS_TOYS_SELLER', 'BOOKS_STATIONERY_SELLER', 'JEWELLERY_SELLER', 'HARDWARE_SELLER', 'AUTOMOBILE_SELLER'];
    
    if (GO_MARKET_SHOP_SELLERS.includes(role)) {
      const shop = await getSellerGroceryShop(userId, email);
      if (!shop) {
        return res.status(404).json({ error: true, success: false, message: "Shop not found" });
      }
      return res.status(200).json({
        error: false,
        success: true,
        kind: "grocery",
        outlet: {
          _id: shop._id,
          name: shop.shopName,
          address: shop.address,
          banner: shop.shopBanner,
          logo: shop.shopLogo,
          isOpen: shop.isOpen !== false,
          deliveryMinutes: shop.deliveryMinutes ?? 15,
          minOrderValue: shop.minOrderValue ?? 99,
          totalProducts: shop.totalProducts ?? 0,
          rating: shop.rating ?? 0,
        },
      });
    }

    if (role === "RESTAURANT_SELLER") {
      const restaurant = await getSellerRestaurant(userId, email);
      if (!restaurant) {
        return res.status(404).json({ error: true, success: false, message: "Restaurant not found" });
      }
      return res.status(200).json({
        error: false,
        success: true,
        kind: "restaurant",
        outlet: {
          _id: restaurant._id,
          name: restaurant.restaurantName,
          address: restaurant.address,
          banner: restaurant.restaurantBanner,
          logo: restaurant.restaurantLogo,
          isOpen: restaurant.isOpen !== false,
          deliveryMinutes: restaurant.deliveryMinutes ?? 20,
          minOrderValue: restaurant.minOrderValue ?? 149,
          avgPrepMinutes: restaurant.avgPrepMinutes ?? 25,
          totalItems: restaurant.totalItems ?? 0,
          rating: restaurant.rating ?? 0,
        },
      });
    }

    return res.status(403).json({ error: true, success: false, message: "Quick commerce outlet is only for GoMarket sellers" });
  } catch (error) {
    return res.status(500).json({ error: true, success: false, message: error.message || error });
  }
};

export const updateQuickCommerceOutlet = async (req, res) => {
  try {
    const role = req.currentUser?.role;
    const userId = req.userId;
    const email = req.currentUser?.email;
    const { isOpen, deliveryMinutes, minOrderValue, avgPrepMinutes } = req.body;

    const patch = {};
    if (isOpen !== undefined) patch.isOpen = Boolean(isOpen);
    if (deliveryMinutes !== undefined) {
      const minutes = Number(deliveryMinutes) || (role === "RESTAURANT_SELLER" ? 25 : 15);
      patch.deliveryMinutes = Math.max(role === "RESTAURANT_SELLER" ? 25 : 15, Math.min(120, minutes));
    }
    if (minOrderValue !== undefined) patch.minOrderValue = Math.max(0, Number(minOrderValue) || 0);
    if (avgPrepMinutes !== undefined) patch.avgPrepMinutes = Math.max(5, Math.min(90, Number(avgPrepMinutes) || 25));

    // All GoMarket shop sellers (grocery, fashion, electronics, etc.) use GroceryShop model
    const GO_MARKET_SHOP_SELLERS = ['GROCERY_SELLER', 'FASHION_SELLER', 'ELECTRONICS_SELLER', 'MEDICAL_SELLER', 'BEAUTY_SELLER', 'HOME_KITCHEN_SELLER', 'GIFTS_TOYS_SELLER', 'BOOKS_STATIONERY_SELLER', 'JEWELLERY_SELLER', 'HARDWARE_SELLER', 'AUTOMOBILE_SELLER'];
    
    if (GO_MARKET_SHOP_SELLERS.includes(role)) {
      const shop = await getSellerGroceryShop(userId, email);
      if (!shop) {
        return res.status(404).json({ error: true, success: false, message: "Shop not found" });
      }
      const GroceryShop = (await import("../models/groceryShop.model.js")).default;
      const updated = await GroceryShop.findByIdAndUpdate(shop._id, patch, { new: true }).lean();
      return res.status(200).json({
        error: false,
        success: true,
        message: updated.isOpen ? "Store is now accepting orders" : "Store is paused",
        outlet: {
          _id: updated._id,
          name: updated.shopName,
          isOpen: updated.isOpen !== false,
          deliveryMinutes: updated.deliveryMinutes ?? 10,
          minOrderValue: updated.minOrderValue ?? 99,
        },
      });
    }

    if (role === "RESTAURANT_SELLER") {
      const restaurant = await getSellerRestaurant(userId, email);
      if (!restaurant) {
        return res.status(404).json({ error: true, success: false, message: "Restaurant not found" });
      }
      const Restaurant = (await import("../models/restaurant.model.js")).default;
      const updated = await Restaurant.findByIdAndUpdate(restaurant._id, patch, { new: true }).lean();
      return res.status(200).json({
        error: false,
        success: true,
        message: updated.isOpen ? "Kitchen is open for orders" : "Kitchen is paused",
        outlet: {
          _id: updated._id,
          name: updated.restaurantName,
          isOpen: updated.isOpen !== false,
          deliveryMinutes: updated.deliveryMinutes ?? 20,
          minOrderValue: updated.minOrderValue ?? 149,
          avgPrepMinutes: updated.avgPrepMinutes ?? 25,
        },
      });
    }

    return res.status(403).json({ error: true, success: false, message: "Not allowed" });
  } catch (error) {
    return res.status(500).json({ error: true, success: false, message: error.message || error });
  }
};

export const getQuickCommerceDashboard = async (req, res) => {
  try {
    const role = req.currentUser?.role;
    const userId = req.userId;
    const email = req.currentUser?.email;

    // All GoMarket shop sellers (grocery, fashion, electronics, etc.) use GroceryShop model
    const GO_MARKET_SHOP_SELLERS = ['GROCERY_SELLER', 'FASHION_SELLER', 'ELECTRONICS_SELLER', 'MEDICAL_SELLER', 'BEAUTY_SELLER', 'HOME_KITCHEN_SELLER', 'GIFTS_TOYS_SELLER', 'BOOKS_STATIONERY_SELLER', 'JEWELLERY_SELLER', 'HARDWARE_SELLER', 'AUTOMOBILE_SELLER'];
    
    if (!GO_MARKET_SHOP_SELLERS.includes(role) && role !== "RESTAURANT_SELLER") {
      return res.status(403).json({ error: true, success: false, message: "Not allowed" });
    }

    const sellerObjId = mongoose.Types.ObjectId.isValid(String(userId))
      ? new mongoose.Types.ObjectId(String(userId))
      : null;
    const sellerMatch = sellerObjId
      ? { "products.sellerId": { $in: [sellerObjId, String(userId)] } }
      : { "products.sellerId": String(userId) };

    const now = new Date();
    const todayStart = startOfToday();
    const sevenDaysAgo = getStartOfDaysAgo(7, now);
    const dayBuckets = buildLastNDaysBuckets(7, now);

    const [aggResult, recentOrderDocs, userDoc, commissionDoc] = await Promise.all([
      OrderModel.aggregate([
        { $match: sellerMatch },
        {
          $addFields: {
            _statusLower: { $toLower: { $ifNull: ["$order_status", ""] } },
            _amt: { $ifNull: ["$totalAmt", 0] },
            _isCod: {
              $or: [
                { $eq: [{ $ifNull: ["$paymentId", ""] }, ""] },
                {
                  $regexMatch: {
                    input: { $ifNull: ["$payment_status", ""] },
                    regex: /cash|cod/i,
                  },
                },
              ],
            },
          },
        },
        {
          $facet: {
            summary: [
              {
                $group: {
                  _id: null,
                  totalOrders: { $sum: 1 },
                  totalRevenue: { $sum: "$_amt" },
                  deliveredRevenue: {
                    $sum: { $cond: [{ $eq: ["$_statusLower", "delivered"] }, "$_amt", 0] },
                  },
                  pendingOrders: {
                    $sum: { $cond: [{ $eq: ["$_statusLower", "pending"] }, 1, 0] },
                  },
                  preparingOrders: {
                    $sum: { $cond: [{ $in: ["$_statusLower", ["confirmed", "confirm"]] }, 1, 0] },
                  },
                  outForDelivery: {
                    $sum: { $cond: [{ $eq: ["$_statusLower", "shipped"] }, 1, 0] },
                  },
                  deliveredOrders: {
                    $sum: { $cond: [{ $eq: ["$_statusLower", "delivered"] }, 1, 0] },
                  },
                  cancelledOrders: {
                    $sum: { $cond: [{ $eq: ["$_statusLower", "cancelled"] }, 1, 0] },
                  },
                },
              },
            ],
            today: [
              { $match: { createdAt: { $gte: todayStart } } },
              {
                $group: {
                  _id: null,
                  todayOrders: { $sum: 1 },
                  todayRevenue: {
                    $sum: { $cond: [{ $eq: ["$_statusLower", "delivered"] }, "$_amt", 0] },
                  },
                  todayGross: { $sum: "$_amt" },
                  deliveredToday: {
                    $sum: { $cond: [{ $eq: ["$_statusLower", "delivered"] }, 1, 0] },
                  },
                },
              },
            ],
            last7Days: [
              { $match: { createdAt: { $gte: sevenDaysAgo } } },
              {
                $group: {
                  _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } },
                  TotalSales: { $sum: "$_amt" },
                  OrderCount: { $sum: 1 },
                  DeliveredCount: {
                    $sum: { $cond: [{ $eq: ["$_statusLower", "delivered"] }, 1, 0] },
                  },
                },
              },
              { $sort: { _id: 1 } },
            ],
            paymentSplit: [
              {
                $group: {
                  _id: "$_isCod",
                  count: { $sum: 1 },
                  revenue: { $sum: "$_amt" },
                },
              },
            ],
          },
        },
      ]),
      OrderModel.find(sellerMatch, {
        order_status: 1,
        totalAmt: 1,
        createdAt: 1,
        userId: 1,
        delivery_address: 1,
        paymentId: 1,
        products: 1,
      })
        .sort({ createdAt: -1 })
        .limit(10)
        .populate("userId", "name mobile")
        .populate("delivery_address", "address_line1 city state pincode mobile")
        .lean(),
      UserModel.findById(userId).select("wallet role").lean(),
      CommissionConfig.findOne({ key: "default" }).lean(),
    ]);

    const summary = aggResult?.[0]?.summary?.[0] || {};
    const today = aggResult?.[0]?.today?.[0] || {};
    const pendingOrders = Number(summary.pendingOrders || 0);
    const preparingOrders = Number(summary.preparingOrders || 0);
    const outForDelivery = Number(summary.outForDelivery || 0);
    const deliveredOrders = Number(summary.deliveredOrders || 0);
    const totalOrders = Number(summary.totalOrders || 0);

    const orderStats = {
      totalOrders,
      totalRevenue: Math.round(Number(summary.totalRevenue || 0)),
      deliveredRevenue: Math.round(Number(summary.deliveredRevenue || 0)),
      todayOrders: Number(today.todayOrders || 0),
      todayRevenue: Math.round(Number(today.todayRevenue || 0)),
      todayGross: Math.round(Number(today.todayGross || 0)),
      pendingOrders,
      preparingOrders,
      outForDelivery,
      deliveredOrders,
      cancelledOrders: Number(summary.cancelledOrders || 0),
      deliveredToday: Number(today.deliveredToday || 0),
      activeOrders: pendingOrders + preparingOrders + outForDelivery,
      avgOrderValue: totalOrders > 0 ? Math.round(Number(summary.totalRevenue || 0) / totalOrders) : 0,
      deliveryRate: totalOrders > 0 ? Number(((deliveredOrders / totalOrders) * 100).toFixed(1)) : 0,
    };

    const paymentSplitRaw = buildPaymentSplit(aggResult?.[0]?.paymentSplit || []);
    const paymentSplit = {
      codCount: paymentSplitRaw.codCount,
      codRevenue: Math.round(paymentSplitRaw.codRevenue),
      onlineCount: paymentSplitRaw.onlineCount,
      onlineRevenue: Math.round(paymentSplitRaw.onlineRevenue),
    };
    const last7Days = mergeDailySeries(dayBuckets, aggResult?.[0]?.last7Days || []);

    const recentOrders = recentOrderDocs.map((o) => ({
      _id: o._id,
      order_status: o.order_status,
      totalAmt: o.totalAmt,
      paymentId: o.paymentId || "",
      itemCount: Array.isArray(o.products) ? o.products.length : 0,
      createdAt: o.createdAt,
      customerName: o.userId?.name || "Customer",
      customerPhone: o.delivery_address?.mobile || o.userId?.mobile || "",
      address: [
        o.delivery_address?.address_line1,
        o.delivery_address?.city,
        o.delivery_address?.pincode,
      ]
        .filter(Boolean)
        .join(", "),
    }));

    let catalog = { totalItems: 0, lowStock: 0, outOfStock: 0, unavailable: 0 };
    let alertItems = [];
    let outletRes = null;

    if (GO_MARKET_SHOP_SELLERS.includes(role)) {
      const shop = await getSellerGroceryShop(userId, email);
      if (shop) {
        const products = await GroceryProduct.find({ shopId: shop._id })
          .select("_id name stock price image images")
          .lean();
        catalog.totalItems = products.length;
        catalog.lowStock = products.filter((p) => Number(p.stock) > 0 && Number(p.stock) < 10).length;
        catalog.outOfStock = products.filter((p) => Number(p.stock) <= 0).length;
        alertItems = products
          .filter((p) => Number(p.stock) < 10)
          .sort((a, b) => Number(a.stock || 0) - Number(b.stock || 0))
          .slice(0, 6)
          .map((p) => ({
            _id: p._id,
            name: p.name,
            stock: Number(p.stock || 0),
            price: Number(p.price || 0),
            image: p.image || p.images?.[0] || "",
            kind: "shop",
          }));
        outletRes = {
          kind: "grocery",
          name: shop.shopName,
          isOpen: shop.isOpen !== false,
          deliveryMinutes: shop.deliveryMinutes ?? 15,
          minOrderValue: shop.minOrderValue ?? 99,
          rating: shop.rating ?? 0,
        };
      }
    } else if (role === "RESTAURANT_SELLER") {
      const restaurant = await getSellerRestaurant(userId, email);
      if (restaurant) {
        const items = await RestaurantItem.find({ restaurantId: restaurant._id })
          .select("_id itemName isAvailable price image images")
          .lean();
        catalog.totalItems = items.length;
        catalog.unavailable = items.filter((p) => p.isAvailable === false).length;
        alertItems = items
          .filter((p) => p.isAvailable === false)
          .slice(0, 6)
          .map((p) => ({
            _id: p._id,
            name: p.itemName,
            isAvailable: false,
            price: Number(p.price || 0),
            image: p.image || p.images?.[0] || "",
            kind: "restaurant",
          }));
        outletRes = {
          kind: "restaurant",
          name: restaurant.restaurantName,
          isOpen: restaurant.isOpen !== false,
          deliveryMinutes: restaurant.deliveryMinutes ?? 25,
          minOrderValue: restaurant.minOrderValue ?? 149,
          avgPrepMinutes: restaurant.avgPrepMinutes ?? 25,
          rating: restaurant.rating ?? 0,
        };
      }
    }

    const commissionConfig = normalizeCommissionConfig(commissionDoc);
    const { rate: commissionRate } = resolveRoleEffectiveRate(commissionConfig, role);

    return res.status(200).json({
      error: false,
      success: true,
      role,
      outlet: outletRes,
      orderStats,
      catalog,
      alertItems,
      last7Days,
      paymentSplit,
      wallet: userDoc?.wallet || { availableBalance: 0, totalCommissionPaid: 0, pendingCommission: 0 },
      commissionRate,
      recentOrders,
    });
  } catch (error) {
    return res.status(500).json({ error: true, success: false, message: error.message || error });
  }
};

export const patchGroceryStock = async (req, res) => {
  try {
    const owned = await assertSellerOwnsGroceryProduct(
      req.params.id,
      req.userId,
      req.currentUser.email,
    );
    if (!owned) {
      return res.status(404).json({ error: true, success: false, message: "Product not found" });
    }

    const stock = Math.max(0, Number(req.body.stock ?? req.body.countInStock ?? owned.product.stock));
    const product = await GroceryProduct.findByIdAndUpdate(
      req.params.id,
      { stock },
      { new: true },
    ).lean();

    return res.status(200).json({
      error: false,
      success: true,
      product: mapGroceryProductToAdminProduct(product),
    });
  } catch (error) {
    return res.status(500).json({ error: true, success: false, message: error.message || error });
  }
};

export const patchRestaurantAvailability = async (req, res) => {
  try {
    const owned = await assertSellerOwnsRestaurantItem(
      req.params.id,
      req.userId,
      req.currentUser.email,
    );
    if (!owned) {
      return res.status(404).json({ error: true, success: false, message: "Menu item not found" });
    }

    const isAvailable = req.body.isAvailable !== undefined
      ? Boolean(req.body.isAvailable)
      : !owned.item.isAvailable;

    const item = await RestaurantItem.findByIdAndUpdate(
      req.params.id,
      { isAvailable },
      { new: true },
    ).lean();

    return res.status(200).json({
      error: false,
      success: true,
      product: mapRestaurantItemToAdminProduct(item),
    });
  } catch (error) {
    return res.status(500).json({ error: true, success: false, message: error.message || error });
  }
};
