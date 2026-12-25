import crypto from "crypto";
import mongoose from "mongoose";
import OrderModel from "../models/order.model.js";
import ProductModel from '../models/product.modal.js';
import UserModel from '../models/user.model.js';
import GroceryProduct from '../models/groceryProduct.model.js';
import RestaurantItem from '../models/restaurantItem.model.js';
import ShopOwner from '../models/shopOwner.model.js';
import GroceryShop from '../models/groceryShop.model.js';
import Restaurant from '../models/restaurant.model.js';
import paypal from "@paypal/checkout-server-sdk";
import OrderConfirmationEmail from "../utils/orderEmailTemplate.js";
import getOtpEmailHtml from "../utils/emailTemplates.js";
import sendEmailFun from "../config/sendEmail.js";
import { getRazorpayCredentials } from "./payment.controller.js";
import { calculateGoMarketFees, isGoMarketOrder } from "../utils/goMarketPricing.js";
import AppSettings from "../models/appSettings.model.js";
import CommissionConfig from "../models/commissionConfig.model.js";
import {
    normalizeCommissionConfig,
    resolveItemCommissionRate,
    calculateCommissionAmount,
} from "../utils/commissionResolver.js";
import CategoryModel from "../models/category.modal.js";
import ReviewModel from "../models/reviews.model.js";
import CouponModel from "../models/coupon.model.js";
import { haversineKm, resolveCoordPair, formatDistanceKm } from "../utils/geoCoords.js";
import { sendFast2SMS } from "./user.controller.js";
import { normalizeOrderStatus } from "../utils/orderStatus.js";
import {
    buildLastNDaysBuckets,
    getStartOfDaysAgo,
    mergeDailySeries,
    buildPaymentSplit,
} from "../utils/dashboardSeries.js";

const ADMIN_DASHBOARD_CACHE_TTL_MS = 20 * 1000;
let adminDashboardCache = { data: null, expiresAt: 0 };
const invalidateAdminDashboardCache = () => {
    adminDashboardCache = { data: null, expiresAt: 0 };
};

const isRazorpaySignaturePayload = (body = {}) =>
    Boolean(body.razorpay_order_id || body.razorpay_signature);

const verifyRazorpayPaymentSignature = (body = {}) => {
    const { keySecret } = getRazorpayCredentials();
    const razorpayOrderId = String(body.razorpay_order_id || "");
    const paymentId = String(body.paymentId || body.razorpay_payment_id || "");
    const razorpaySignature = String(body.razorpay_signature || "");

    if (!keySecret || !razorpayOrderId || !paymentId || !razorpaySignature) {
        return false;
    }

    const expectedSignature = crypto
        .createHmac("sha256", keySecret)
        .update(`${razorpayOrderId}|${paymentId}`)
        .digest("hex");

    const expectedBuffer = Buffer.from(expectedSignature, "hex");
    const actualBuffer = Buffer.from(razorpaySignature, "hex");

    return (
        expectedBuffer.length === actualBuffer.length &&
        crypto.timingSafeEqual(expectedBuffer, actualBuffer)
    );
};

const updateProductsInventory = async (products = []) => {
    if (!Array.isArray(products) || products.length === 0) {
        return;
    }

    const operations = products
        .filter((item) => item?.productId && Number(item?.quantity) > 0)
        .map((item) => ({
            updateOne: {
                filter: { _id: item.productId },
                update: {
                    $inc: {
                        countInStock: -Number(item.quantity),
                        sale: Number(item.quantity)
                    }
                }
            }
        }));

    if (operations.length > 0) {
        await ProductModel.bulkWrite(operations);
    }
};

const attachSellerToProducts = async (products = []) => {
    if (!Array.isArray(products) || products.length === 0) {
        return [];
    }

    const productIds = products.map((item) => item?.productId).filter(Boolean);
    const [marketProducts, groceryProducts, restaurantItems] = await Promise.all([
        ProductModel.find({ _id: { $in: productIds } }).select("_id seller").lean(),
        GroceryProduct.find({ _id: { $in: productIds } }).populate({ path: "shopId", populate: { path: "ownerId", select: "userId email" } }).lean(),
        RestaurantItem.find({ _id: { $in: productIds } }).populate({ path: "restaurantId", populate: { path: "ownerId", select: "userId email" } }).lean(),
    ]);

    const sellerMap = new Map(marketProducts.map((item) => [String(item._id), item?.seller ? String(item.seller) : null]));
    groceryProducts.forEach((item) => {
        const sellerId = item?.shopId?.ownerId?.userId;
        if (sellerId) sellerMap.set(String(item._id), String(sellerId));
    });
    restaurantItems.forEach((item) => {
        const sellerId = item?.restaurantId?.ownerId?.userId;
        if (sellerId) sellerMap.set(String(item._id), String(sellerId));
    });

    return products.map((item) => ({
        ...item,
        sellerId: sellerMap.get(String(item.productId)) || item?.sellerId || null,
    }));
};

// ─── MARKET_SELLER helpers ────────────────────────────────────────────────────
// MARKET_SELLER is a market-scoped manager: admin assigns one market via
// user.sellerMarketId and the seller sees ALL orders/products/riders/reviews
// of that market (not just orders containing their own products).

const getMarketSellerMarketId = async (userId) => {
    const user = await UserModel.findById(userId).select("sellerMarketId storeProfile.marketId").lean();
    return user?.sellerMarketId || user?.storeProfile?.marketId || null;
};

// All user ids that sell inside a market — used to match legacy orders that
// were created before orders carried marketIds.
const getMarketSellerUserIds = async (marketId) => {
    if (!marketId) return [];
    const [profileSellers, shops, restaurants] = await Promise.all([
        UserModel.find({ "storeProfile.marketId": marketId }).select("_id").lean(),
        GroceryShop.find({ marketId }).select("ownerId").lean(),
        Restaurant.find({ marketId }).select("ownerId").lean(),
    ]);
    const ownerIds = [...shops, ...restaurants].map((o) => o.ownerId).filter(Boolean);
    const owners = ownerIds.length
        ? await ShopOwner.find({ _id: { $in: ownerIds } }).select("userId").lean()
        : [];
    const ids = new Set([
        ...profileSellers.map((u) => String(u._id)),
        ...owners.map((o) => String(o.userId)).filter((id) => id !== "undefined" && id !== "null"),
    ]);
    ids.delete("undefined");
    ids.delete("null");
    return [...ids];
};

// Mongo filter matching orders that belong to a market: new orders carry
// marketIds; legacy orders are matched through their products' sellerIds.
const marketOrderFilter = (marketId, sellerIds = []) => ({
    $or: [
        { marketIds: marketId },
        { marketIds: { $exists: false }, "products.sellerId": { $in: sellerIds } },
    ],
});

const isOrderInMarket = (order, marketId, sellerIds = []) => {
    if (!order || !marketId) return false;
    const tagged = (order.marketIds || []).map(String);
    if (tagged.length) return tagged.includes(String(marketId));
    const sellerSet = new Set(sellerIds.map(String));
    return (order.products || []).some((p) =>
        sellerSet.has(String(p.sellerId?._id || p.sellerId))
    );
};

// Resolve which markets an order touches from its products.
const resolveOrderMarketIds = async (products = []) => {
    const productIds = (products || []).map((p) => p?.productId).filter(Boolean);
    if (!productIds.length) return [];

    const [groceryProducts, restaurantItems, marketProducts] = await Promise.all([
        GroceryProduct.find({ _id: { $in: productIds } })
            .select("shopId")
            .populate({ path: "shopId", select: "marketId" })
            .lean(),
        RestaurantItem.find({ _id: { $in: productIds } })
            .select("restaurantId")
            .populate({ path: "restaurantId", select: "marketId" })
            .lean(),
        ProductModel.find({ _id: { $in: productIds } }).select("seller").lean(),
    ]);

    const marketSet = new Set();
    groceryProducts.forEach((p) => p.shopId?.marketId && marketSet.add(String(p.shopId.marketId)));
    restaurantItems.forEach((p) => p.restaurantId?.marketId && marketSet.add(String(p.restaurantId.marketId)));

    const sellerIds = [...new Set(marketProducts.map((p) => p.seller).filter(Boolean).map(String))];
    if (sellerIds.length) {
        const sellers = await UserModel.find({ _id: { $in: sellerIds } })
            .select("storeProfile.marketId")
            .lean();
        sellers.forEach((s) => s.storeProfile?.marketId && marketSet.add(String(s.storeProfile.marketId)));
    }

    return [...marketSet];
};

const updateGoMarketSales = async (products = []) => {
    const groceryOps = [];
    const restaurantOps = [];
    for (const item of products || []) {
        if (!item?.productId || Number(item?.quantity || 0) <= 0) continue;
        const op = {
            updateOne: {
                filter: { _id: item.productId },
                update: { $inc: { soldCount: Number(item.quantity) } },
            },
        };
        groceryOps.push(op);
        restaurantOps.push(op);
    }
    if (groceryOps.length) await GroceryProduct.bulkWrite(groceryOps, { ordered: false }).catch(() => { });
    if (restaurantOps.length) await RestaurantItem.bulkWrite(restaurantOps, { ordered: false }).catch(() => { });
};

const queueOrderConfirmationEmail = async (userId, order) => {
    try {
        const user = await UserModel.findById(userId).select("name email").lean();
        if (!user?.email) {
            console.warn("Order email skipped — no email found for userId:", userId);
            return;
        }

        const storeName = process.env.STORE_NAME || 'Zeedaddy';

        const sent = await sendEmailFun({
            sendTo: user.email,
            subject: `✅ Order Confirmed – #${order?._id?.toString().slice(-8).toUpperCase()} | ${storeName}`,
            text: `Hi ${user.name}, your order has been placed successfully! Order ID: ${order?._id}. Total: ₹${order?.totalAmt}`,
            html: OrderConfirmationEmail(user.name, order)
        });

        if (!sent) {
            console.error("❌ Order confirmation email failed", { userId, orderId: order?._id });
        } else {
            console.log(`📧 Order confirmation email sent to ${user.email}`);
        }
    } catch (error) {
        console.error("Order confirmation email error:", error.message);
    }
};

const normalizeLatLng = (value = {}) => {
    const lat = Number(value?.lat ?? value?.latitude);
    const lng = Number(value?.lng ?? value?.longitude);
    return Number.isFinite(lat) && Number.isFinite(lng) && lat !== 0 && lng !== 0 ? { lat, lng } : null;
};

const getSavedGoMarketLocation = async (userId) => {
    const user = await UserModel.findById(userId).select("goMarketLocation").lean();
    const coords = user?.goMarketLocation?.coordinates;
    console.log("📍 getSavedGoMarketLocation for user:", userId);
    console.log("   Raw coordinates from DB:", coords);

    if (Array.isArray(coords) && coords.length >= 2) {
        const location = normalizeLatLng({ lat: coords[1], lng: coords[0] }); // GeoJSON: [lng, lat]
        console.log("   ✅ Normalized location:", location);
        return location;
    }
    console.log("   ⚠️ No valid coordinates found");
    return null;
};

export const computeGoMarketDistance = async ({ products = [], userId, requestLocation }) => {
    console.log("\n🧮 computeGoMarketDistance called:");
    console.log("   userId:", userId);
    console.log("   requestLocation:", requestLocation);
    console.log("   products count:", products?.length);

    const userLocation = normalizeLatLng(requestLocation) || await getSavedGoMarketLocation(userId);
    console.log("   Final userLocation:", userLocation);

    if (!userLocation || !Array.isArray(products) || products.length === 0) {
        console.log("   ⚠️ Returning zero distance - invalid data");
        return { distanceKm: 0, distanceDisplay: null, userLocation, farthestSource: null };
    }

    const productIds = products.map((p) => p?.productId).filter(Boolean);
    const [groceryProducts, restaurantItems, standardProducts] = await Promise.all([
        GroceryProduct.find({ _id: { $in: productIds } }).populate({ path: "shopId", populate: { path: "marketId" } }).lean(),
        RestaurantItem.find({ _id: { $in: productIds } }).populate({ path: "restaurantId", populate: { path: "marketId" } }).lean(),
        ProductModel.find({ _id: { $in: productIds } }).populate({ path: "seller", select: "storeProfile", populate: { path: "storeProfile.marketId" } }).lean(),
    ]);

    const outletByProduct = new Map();
    groceryProducts.forEach((p) => outletByProduct.set(String(p._id), { kind: "grocery", name: p.shopId?.shopName, outlet: p.shopId, market: p.shopId?.marketId }));
    restaurantItems.forEach((p) => outletByProduct.set(String(p._id), { kind: "restaurant", name: p.restaurantId?.restaurantName, outlet: p.restaurantId, market: p.restaurantId?.marketId }));
    standardProducts.forEach((p) => {
        if (p?.seller?.storeProfile?.marketId) outletByProduct.set(String(p._id), { kind: "seller", name: p.seller.storeProfile.storeName, outlet: p.seller.storeProfile, market: p.seller.storeProfile.marketId });
    });

    let farthest = null;
    for (const item of products) {
        const meta = outletByProduct.get(String(item?.productId));
        if (!meta) continue;
        const coords = resolveCoordPair(meta.outlet?.latitude, meta.outlet?.longitude, meta.market?.latitude, meta.market?.longitude);
        const distanceKm = haversineKm(userLocation.lat, userLocation.lng, coords.lat, coords.lng);
        if (distanceKm == null) continue;
        if (!farthest || distanceKm > farthest.distanceKm) {
            farthest = { distanceKm, kind: meta.kind, name: meta.name || "Go Market seller", locationSource: coords.source };
        }
    }

    return {
        distanceKm: farthest ? Number(farthest.distanceKm.toFixed(2)) : 0,
        distanceDisplay: farthest ? (formatDistanceKm(farthest.distanceKm) || `${farthest.distanceKm.toFixed(1)} km`) : null,
        userLocation,
        farthestSource: farthest,
    };
};

export const calculateGoMarketDistanceController = async (request, response) => {
    try {
        const products = Array.isArray(request.body?.products) ? request.body.products : [];
        const distance = await computeGoMarketDistance({
            products,
            userId: request.body?.userId || request.userId,
            requestLocation: request.body?.userLocation,
        });

        return response.status(200).json({
            error: false,
            success: true,
            data: distance,
        });
    } catch (error) {
        return response.status(500).json({
            message: error.message || error,
            error: true,
            success: false,
        });
    }
};


const countSellerGoMarketProducts = async (sellerId) => {
    const ownerIds = (await ShopOwner.find({ userId: sellerId }).select("_id").lean()).map((owner) => owner._id);
    if (!ownerIds.length) return 0;

    const [shopIds, restaurantIds] = await Promise.all([
        GroceryShop.find({ ownerId: { $in: ownerIds } }).select("_id").lean(),
        Restaurant.find({ ownerId: { $in: ownerIds } }).select("_id").lean(),
    ]);

    const [groceryCount, restaurantItemCount] = await Promise.all([
        GroceryProduct.countDocuments({ shopId: { $in: shopIds.map((shop) => shop._id) } }),
        RestaurantItem.countDocuments({ restaurantId: { $in: restaurantIds.map((restaurant) => restaurant._id) } }),
    ]);

    return groceryCount + restaurantItemCount;
};

const applySellerCommission = async (order) => {
    if (!order?._id) return;
    if (order.sellerCommissionCredited) return;

    const orderProducts = Array.isArray(order.products) ? order.products : [];
    const validProductIds = [
        ...new Set(
            orderProducts
                .map((item) => item?.productId)
                .filter((id) => id && mongoose.Types.ObjectId.isValid(String(id)))
                .map(String)
        ),
    ];
    const validSellerIds = [
        ...new Set(
            orderProducts
                .map((item) => (item?.sellerId ? String(item.sellerId?._id || item.sellerId) : null))
                .filter((id) => id && mongoose.Types.ObjectId.isValid(id))
        ),
    ];

    const [configDoc, marketProducts, groceryProducts, restaurantItems, sellers] = await Promise.all([
        CommissionConfig.findOne({ key: "default" }).lean(),
        validProductIds.length
            ? ProductModel.find({ _id: { $in: validProductIds } })
                .select("_id catId subCatId thirdsubCatId category seller")
                .lean()
            : [],
        validProductIds.length
            ? GroceryProduct.find({ _id: { $in: validProductIds } })
                .select("_id categoryId subCategoryId subSubCategoryId shopId")
                .populate({ path: "shopId", select: "shopType" })
                .lean()
            : [],
        validProductIds.length
            ? RestaurantItem.find({ _id: { $in: validProductIds } })
                .select("_id categoryId subCategoryId subSubCategoryId")
                .lean()
            : [],
        validSellerIds.length
            ? UserModel.find({ _id: { $in: validSellerIds } }).select("_id role").lean()
            : [],
    ]);

    const config = normalizeCommissionConfig(configDoc);
    const marketProductMap = new Map(marketProducts.map((p) => [String(p._id), p]));
    const groceryProductMap = new Map(groceryProducts.map((p) => [String(p._id), p]));
    const restaurantItemMap = new Map(restaurantItems.map((p) => [String(p._id), p]));
    const sellerRoleMap = new Map(sellers.map((s) => [String(s._id), s.role]));

    const commissionBySeller = new Map();

    for (const item of orderProducts) {
        const sellerId = item?.sellerId ? String(item.sellerId?._id || item.sellerId) : null;
        if (!sellerId) continue;

        const productIdStr = item?.productId ? String(item.productId) : null;
        const groceryProd = productIdStr ? groceryProductMap.get(productIdStr) : null;
        const restaurantItem = productIdStr ? restaurantItemMap.get(productIdStr) : null;
        const standardProd = productIdStr ? marketProductMap.get(productIdStr) : null;
        const sellerRole = sellerRoleMap.get(sellerId) || null;

        let resolutionInput;
        if (groceryProd) {
            resolutionInput = {
                config,
                isGoMarket: true,
                goMarketType: groceryProd?.shopId?.shopType || "grocery",
                goMarketCategoryId: groceryProd.categoryId,
                goMarketSubCategoryId: groceryProd.subCategoryId,
                goMarketSubSubCategoryId: groceryProd.subSubCategoryId,
                sellerRole,
            };
        } else if (restaurantItem) {
            resolutionInput = {
                config,
                isGoMarket: true,
                goMarketType: "restaurant",
                goMarketCategoryId: restaurantItem.categoryId,
                goMarketSubCategoryId: restaurantItem.subCategoryId,
                goMarketSubSubCategoryId: restaurantItem.subSubCategoryId,
                sellerRole,
            };
        } else if (standardProd) {
            resolutionInput = {
                config,
                isGoMarket: false,
                standardCatId: standardProd.catId || standardProd.category || null,
                standardSubCatId: standardProd.subCatId || null,
                standardThirdSubCatId: standardProd.thirdsubCatId || null,
                sellerRole,
            };
        } else {
            resolutionInput = {
                config,
                isGoMarket: order?.goMarketData?.orderType === "go_market" || isGoMarketOrder([item]),
                sellerRole,
            };
        }

        const { rate } = resolveItemCommissionRate(resolutionInput);
        const subTotal = Number(item?.subTotal || (Number(item?.price || 0) * Number(item?.quantity || 1)));
        const commission = calculateCommissionAmount(subTotal, rate);

        const existing = commissionBySeller.get(sellerId) || { amount: 0, rates: new Set() };
        existing.amount += commission;
        existing.rates.add(rate);
        commissionBySeller.set(sellerId, existing);
    }

    for (const [sellerId, entry] of commissionBySeller.entries()) {
        const commissionAmount = Number(entry.amount.toFixed(2));
        if (commissionAmount <= 0) continue;

        const rateList = [...entry.rates].sort((a, b) => a - b);
        const note =
            rateList.length === 1
                ? `${rateList[0]}% commission charged for delivered order ${order._id}`
                : `Commission (${rateList.map((r) => `${r}%`).join(", ")}) charged for delivered order ${order._id}`;

        await UserModel.findOneAndUpdate({
            _id: sellerId,
            "walletTransactions.referenceId": { $ne: String(order._id) },
        }, {
            $inc: {
                "wallet.pendingCommission": commissionAmount,
                "wallet.totalCommissionPaid": commissionAmount,
            },
            $push: {
                walletTransactions: {
                    type: "COMMISSION",
                    amount: commissionAmount,
                    status: "APPROVED",
                    note,
                    referenceId: String(order._id),
                },
            },
        });
    }

    await OrderModel.updateOne(
        { _id: order._id },
        { $set: { sellerCommissionCredited: true } }
    );
};

export const createOrderController = async (request, response) => {
    try {

        if (isRazorpaySignaturePayload(request.body) && !verifyRazorpayPaymentSignature(request.body)) {
            return response.status(400).json({
                message: "Razorpay payment verification failed.",
                error: true,
                success: false
            });
        }

        const productsWithSeller = await attachSellerToProducts(request.body.products);
        const goMarketOrder = isGoMarketOrder(productsWithSeller);
        const orderMarketIds = await resolveOrderMarketIds(productsWithSeller);

        // Check if this is user's first order
        const existingOrders = await OrderModel.countDocuments({ userId: request.body.userId });
        const isFirstOrder = existingOrders === 0;

        let settings = await AppSettings.findOne({ key: "commerce" }).lean();
        settings = settings || {};

        // Check if first order free delivery is enabled in admin settings
        const firstOrderFreeDeliveryEnabled = settings.firstOrderFreeDelivery === true;
        const applyFirstOrderDiscount = isFirstOrder && firstOrderFreeDeliveryEnabled;

        let shippingFee = 0;
        let deliveryFee = 0;
        let totalAmt = request.body.totalAmt;
        let goMarketDistance = { distanceKm: Number(request.body.distanceKm || 0), userLocation: request.body.userLocation || null, farthestSource: null };

        if (goMarketOrder) {
            goMarketDistance = await computeGoMarketDistance({
                products: productsWithSeller,
                userId: request.body.userId,
                requestLocation: request.body.userLocation,
            });
            const hasNormalProducts = productsWithSeller.some((item) => !isGoMarketOrder([item]));
            const normalShippingFee = hasNormalProducts ? Number(request.body.shippingFee || 0) : 0;
            const normalDeliveryFee = hasNormalProducts ? Number(request.body.deliveryFee || 0) : 0;
            const orderSubtotal = Number(request.body.subtotal || request.body.subTotal || productsWithSeller.reduce((sum, item) => sum + Number(item?.subTotal || (Number(item?.price || 0) * Number(item?.quantity || 1))), 0));
            const discount = Number(request.body.discount_amount || request.body.discountAmount || 0);
            const feeResult = calculateGoMarketFees({
                settings,
                subtotal: orderSubtotal,
                distanceKm: goMarketDistance.distanceKm,
                isFirstOrder: applyFirstOrderDiscount,
            });
            shippingFee = feeResult.shippingFee + (applyFirstOrderDiscount ? 0 : normalShippingFee);
            deliveryFee = feeResult.deliveryFee + (applyFirstOrderDiscount ? 0 : normalDeliveryFee);
            totalAmt = Math.max(orderSubtotal - discount, 0) + shippingFee + deliveryFee;
        } else {
            console.log("🔍 First Order Check:", {
                userId: request.body.userId,
                existingOrders,
                isFirstOrder,
                firstOrderFreeDeliveryEnabled,
                applyFirstOrderDiscount,
                requestShipping: request.body.shippingFee,
                requestDelivery: request.body.deliveryFee,
                requestTotal: request.body.totalAmt
            });

            shippingFee = applyFirstOrderDiscount ? 0 : (request.body.shippingFee || 0);
            deliveryFee = applyFirstOrderDiscount ? 0 : (request.body.deliveryFee || 0);

            if (applyFirstOrderDiscount && (request.body.shippingFee || request.body.deliveryFee)) {
                totalAmt = totalAmt - (request.body.shippingFee || 0) - (request.body.deliveryFee || 0);
            }
        }

        console.log("✅ Final Order Values:", {
            goMarketOrder,
            shippingFee,
            deliveryFee,
            totalAmt,
            firstOrderDiscount: applyFirstOrderDiscount
        });

        let order = new OrderModel({
            userId: request.body.userId,
            products: productsWithSeller,
            paymentId: request.body.paymentId,
            payment_status: request.body.payment_status,
            razorpayOrderId: request.body.razorpay_order_id,
            razorpaySignature: request.body.razorpay_signature,
            delivery_address: request.body.delivery_address,
            totalAmt: totalAmt,
            shippingFee: shippingFee,
            deliveryFee: deliveryFee,
            discount_amount: request.body.discount_amount || request.body.discountAmount || 0,
            marketIds: orderMarketIds,
            goMarketData: {
                orderType: goMarketOrder ? "go_market" : "standard",
                distanceKm: Number(goMarketDistance.distanceKm || 0),
                distanceDisplay: goMarketDistance.distanceDisplay || null,
                userLocation: goMarketDistance.userLocation || request.body.userLocation || null,
                farthestSource: goMarketDistance.farthestSource || null,
            },
            date: request.body.date
        });

        // Debug log for user location
        console.log("📍 Order created with goMarketData:", {
            orderType: order.goMarketData.orderType,
            userLocation: order.goMarketData.userLocation,
            distanceKm: order.goMarketData.distanceKm,
            hasCoordinates: order.goMarketData.userLocation?.coordinates ? 'YES' : 'NO'
        });

        if (!order) {
            response.status(500).json({
                error: true,
                success: false
            })
        }

        order = await order.save();

        await updateProductsInventory(productsWithSeller);
        await updateGoMarketSales(productsWithSeller);

        void queueOrderConfirmationEmail(request.body.userId, order);
        invalidateAdminDashboardCache();

        return response.status(200).json({
            error: false,
            success: true,
            message: "Order Placed",
            order: order
        });


    } catch (error) {
        return response.status(500).json({
            message: error.message || error,
            error: true,
            success: false
        })
    }
}


export async function getOrderDetailsController(request, response) {
    try {
        const { page, limit, startAt, endAt, analytics } = request.query;
        const analyticsOnly = analytics === "true";
        const query = {};
        if (startAt || endAt) {
            const start = new Date(startAt);
            const end = new Date(endAt);
            if (!startAt || !endAt || !Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || start >= end) {
                return response.status(400).json({
                    message: "A valid startAt and endAt date range is required",
                    error: true,
                    success: false
                });
            }
            query.createdAt = { $gte: start, $lt: end };
        }

        let orderlist;
        if (page && limit) {
            let orderQuery = OrderModel.find(query).sort({ createdAt: -1 });
            if (analyticsOnly) {
                orderQuery = orderQuery
                    .select('_id userId products.productId products.productTitle products.quantity products.price products.subTotal products.sellerId paymentId payment_status order_status totalAmt shippingFee deliveryFee discount_amount goMarketData.orderType refund createdAt')
                    .populate({ path: 'userId', select: 'name' })
                    .lean();
            } else {
                orderQuery = orderQuery
                    .populate('delivery_address')
                    .populate({ path: 'userId', select: 'name email phone goMarketLocation' })
                    .populate('deliveryAssignment.riderId')
                    .populate('products.sellerId');
            }
            orderlist = await orderQuery
                .skip((page - 1) * limit)
                .limit(parseInt(limit));
        } else {
            let orderQuery = OrderModel.find(query).sort({ createdAt: -1 });
            if (analyticsOnly) {
                orderQuery = orderQuery
                    .select('_id userId products.productId products.productTitle products.quantity products.price products.subTotal products.sellerId paymentId payment_status order_status totalAmt shippingFee deliveryFee discount_amount goMarketData.orderType refund createdAt')
                    .populate({ path: 'userId', select: 'name' })
                    .lean();
            } else {
                orderQuery = orderQuery
                    .populate('delivery_address')
                    .populate({ path: 'userId', select: 'name email phone goMarketLocation' })
                    .populate('deliveryAssignment.riderId')
                    .populate('products.sellerId');
            }
            orderlist = await orderQuery;
        }

        if (analyticsOnly) {
            const productIds = [...new Set(orderlist.flatMap((order) =>
                (order.products || []).map((item) => String(item?.productId || ""))
                    .filter((id) => /^[a-f\d]{24}$/i.test(id))
            ))];
            if (productIds.length > 0) {
                const [marketProducts, groceryProducts, restaurantItems] = await Promise.all([
                    ProductModel.find({ _id: { $in: productIds } })
                        .select("_id seller")
                        .populate({ path: "seller", select: "name storeProfile.storeName" })
                        .lean(),
                    GroceryProduct.find({ _id: { $in: productIds } })
                        .select("_id shopId")
                        .populate({
                            path: "shopId",
                            select: "shopName ownerId",
                            populate: { path: "ownerId", select: "userId" },
                        })
                        .lean(),
                    RestaurantItem.find({ _id: { $in: productIds } })
                        .select("_id restaurantId")
                        .populate({
                            path: "restaurantId",
                            select: "restaurantName ownerId",
                            populate: { path: "ownerId", select: "userId" },
                        })
                        .lean(),
                ]);
                const catalogByProductId = new Map();
                marketProducts.forEach((product) => {
                    const seller = product.seller;
                    if (!seller?._id) return;
                    const productId = String(product._id);
                    const mappings = catalogByProductId.get(productId) || [];
                    mappings.push({
                        shopId: String(seller._id),
                        shopName: seller.storeProfile?.storeName || seller.name || "",
                        sellerId: String(seller._id),
                    });
                    catalogByProductId.set(productId, mappings);
                });
                [...groceryProducts, ...restaurantItems].forEach((product) => {
                    const productId = String(product._id);
                    const relatedShop = product.shopId || product.restaurantId;
                    if (!relatedShop?._id) return;
                    const mappings = catalogByProductId.get(productId) || [];
                    mappings.push({
                        shopId: String(relatedShop._id),
                        shopName: relatedShop.shopName || relatedShop.restaurantName || "",
                        sellerId: relatedShop.ownerId?.userId ? String(relatedShop.ownerId.userId) : "",
                    });
                    catalogByProductId.set(productId, mappings);
                });

                orderlist = orderlist.map((order) => ({
                    ...order,
                    products: (order.products || []).map((item) => {
                        const candidates = catalogByProductId.get(String(item?.productId || "")) || [];
                        const sellerId = String(item?.sellerId || "");
                        const explicitShopId = String(item?.shopId?._id || item?.shopId || item?.restaurantId?._id || item?.restaurantId || "");
                        const explicitMatches = explicitShopId
                            ? candidates.filter((candidate) => candidate.shopId === explicitShopId)
                            : [];
                        const sellerMatches = sellerId
                            ? candidates.filter((candidate) => candidate.sellerId === sellerId)
                            : [];
                        const mapping = explicitMatches.length === 1
                            ? explicitMatches[0]
                            : sellerMatches.length === 1
                                ? sellerMatches[0]
                                : candidates.length === 1
                                    ? candidates[0]
                                    : null;
                        if (!mapping) return item;
                        return {
                            ...item,
                            shopId: item.shopId || mapping.shopId,
                            shopName: item.shopName || mapping.shopName,
                            analyticsShopId: mapping.shopId,
                            analyticsShopName: mapping.shopName,
                        };
                    }),
                }));
            }
        }

        const total = page && limit ? await OrderModel.countDocuments(query) : orderlist.length;

        return response.json({
            message: "order list",
            data: orderlist,
            error: false,
            success: true,
            total: total,
            page: parseInt(page) || 1,
            totalPages: page && limit ? Math.ceil(total / limit) : 1
        })
    } catch (error) {
        return response.status(500).json({
            message: error.message || error,
            error: true,
            success: false
        })
    }
}

export async function getOrderByIdController(request, response) {
    try {
        const { id } = request.params;
        if (!/^[a-f\d]{24}$/i.test(String(id || ""))) {
            return response.status(400).json({
                message: "Invalid order id",
                error: true,
                success: false,
            });
        }

        const role = request.currentUser?.role;
        const isAdmin = ["ADMIN", "VICE_ADMIN"].includes(role);
        const isMarketSeller = role === "MARKET_SELLER";
        const isSeller = [
            "SELLER", "GROCERY_SELLER", "RESTAURANT_SELLER", "FASHION_SELLER",
            "ELECTRONICS_SELLER", "MEDICAL_SELLER", "BEAUTY_SELLER",
            "HOME_KITCHEN_SELLER", "GIFTS_TOYS_SELLER", "BOOKS_STATIONERY_SELLER",
            "JEWELLERY_SELLER", "HARDWARE_SELLER", "AUTOMOBILE_SELLER",
        ].includes(role);

        const accessFilter = { _id: id };
        if (isMarketSeller) {
            const marketId = await getMarketSellerMarketId(request.userId);
            const sellerIds = await getMarketSellerUserIds(marketId);
            accessFilter.$or = marketId
                ? [
                    { marketIds: marketId },
                    { marketIds: { $exists: false }, "products.sellerId": { $in: sellerIds } },
                ]
                : [{ _id: null }]; // no market assigned → sees nothing
        } else if (isSeller) {
            accessFilter["products.sellerId"] = request.userId;
        } else if (role === "DELIVERY_RIDER") {
            accessFilter["deliveryAssignment.riderId"] = request.userId;
        } else if (!isAdmin) {
            accessFilter.userId = request.userId;
        }

        const order = await OrderModel.findOne(accessFilter)
            .populate("delivery_address")
            .populate({ path: "userId", select: "name email phone mobile goMarketLocation" })
            .populate({ path: "deliveryAssignment.riderId", select: "name mobile email" })
            .populate({ path: "products.sellerId", select: "name" })
            .lean();

        if (!order) {
            return response.status(404).json({
                message: "Order not found",
                error: true,
                success: false,
            });
        }

        if (isSeller) {
            order.products = (order.products || []).filter((product) =>
                String(product.sellerId?._id || product.sellerId) === String(request.userId)
            );
        }

        order.order_status = normalizeOrderStatus(order.order_status);

        return response.json({
            message: "Order details",
            data: order,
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

export async function getUserOrderDetailsController(request, response) {
    try {
        const userId = request.userId;

        const { page, limit, status, search, sort } = request.query;

        // Compute user-wide normalized status counts
        const allStatuses = await OrderModel.find({ userId }).select("order_status").lean();
        const statusCounts = { all: allStatuses.length };
        for (const row of allStatuses) {
            const norm = normalizeOrderStatus(row?.order_status);
            statusCounts[norm] = (statusCounts[norm] || 0) + 1;
        }
        const totalAll = allStatuses.length;

        // Build filtered query
        const query = { userId };
        const rawStatus = String(status || "").trim().toLowerCase();
        if (rawStatus && rawStatus !== "all") {
            const normStatus = normalizeOrderStatus(rawStatus);
            const aliasMap = {
                confirmed: ["confirmed", "confirm"],
                cancelled: ["cancelled", "canceled"],
                processing: ["processing", "assigned", "assigned to rider", "assigned_to_rider"],
            };
            const aliases = aliasMap[normStatus] || [normStatus];
            query.order_status = {
                $in: aliases.map(
                    (s) => new RegExp("^" + s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$", "i")
                ),
            };
        }

        const rawSearch = String(search || "").trim();
        if (rawSearch) {
            const safeSearch = rawSearch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            const idPart = rawSearch.replace(/^zd-/i, "");
            const safeIdSearch = idPart.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            const orConds = [
                { "products.productTitle": { $regex: safeSearch, $options: "i" } },
            ];
            if (safeIdSearch) {
                orConds.push({
                    $expr: {
                        $regexMatch: {
                            input: { $toString: "$_id" },
                            regex: safeIdSearch,
                            options: "i",
                        },
                    },
                });
            }
            query.$or = orConds;
        }

        const sortKey = String(sort || "newest").trim();
        let sortObj = { createdAt: -1 };
        if (sortKey === "oldest") sortObj = { createdAt: 1 };
        else if (sortKey === "highestPrice") sortObj = { totalAmt: -1, createdAt: -1 };
        else if (sortKey === "lowestPrice") sortObj = { totalAmt: 1, createdAt: -1 };

        const pageNum = Math.max(1, parseInt(page) || 1);
        const limitNum = Math.min(50, Math.max(1, parseInt(limit) || 10));

        let orderlist;
        let total;
        if (page && limit) {
            const [rows, count] = await Promise.all([
                OrderModel.find(query)
                    .sort(sortObj)
                    .populate('delivery_address')
                    .populate({ path: 'userId', select: 'name email phone goMarketLocation' })
                    .populate('deliveryAssignment.riderId')
                    .skip((pageNum - 1) * limitNum)
                    .limit(limitNum),
                OrderModel.countDocuments(query),
            ]);
            orderlist = rows;
            total = count;
        } else {
            orderlist = await OrderModel.find(query)
                .sort(sortObj)
                .populate('delivery_address')
                .populate({ path: 'userId', select: 'name email phone goMarketLocation' })
                .populate('deliveryAssignment.riderId');
            total = orderlist?.length || 0;
        }

        const normalizedOrders = (orderlist || []).map((order) => {
            const plainOrder = order?.toObject ? order.toObject() : order;
            return {
                ...plainOrder,
                order_status: normalizeOrderStatus(plainOrder?.order_status),
            };
        });

        return response.json({
            message: "order list",
            data: normalizedOrders,
            error: false,
            success: true,
            total,
            totalCount: total,
            totalAll,
            statusCounts,
            page: page && limit ? pageNum : 1,
            totalPages: page && limit ? Math.max(1, Math.ceil(total / limitNum)) : 1,
        });
    } catch (error) {
        return response.status(500).json({
            message: error.message || error,
            error: true,
            success: false
        })
    }
}


export async function getTotalOrdersCountController(request, response) {
    try {
        const ordersCount = await OrderModel.countDocuments();
        return response.status(200).json({
            error: false,
            success: true,
            count: ordersCount
        })

    } catch (error) {
        return response.status(500).json({
            message: error.message || error,
            error: true,
            success: false
        })
    }
}



function getPayPalClient() {

    const environment =
        process.env.PAYPAL_MODE === "live"
            ? new paypal.core.LiveEnvironment(
                process.env.PAYPAL_CLIENT_ID_LIVE,
                process.env.PAYPAL_SECRET_LIVE
            )
            : new paypal.core.SandboxEnvironment(
                process.env.PAYPAL_CLIENT_ID_TEST,
                process.env.PAYPAL_SECRET_TEST
            );

    return new paypal.core.PayPalHttpClient(environment);


}


export const createOrderPaypalController = async (request, response) => {
    try {

        const req = new paypal.orders.OrdersCreateRequest();
        req.prefer("return=representation");

        req.requestBody({
            intent: "CAPTURE",
            purchase_units: [{
                amount: {
                    currency_code: 'USD',
                    value: request.query.totalAmount
                }
            }]
        });


        try {
            const client = getPayPalClient();
            const order = await client.execute(req);
            response.json({ id: order.result.id });
        } catch (error) {
            console.error(error);
            response.status(500).send("Error creating PayPal order");
        }

    } catch (error) {
        return response.status(500).json({
            message: error.message || error,
            error: true,
            success: false
        })
    }
}




export const captureOrderPaypalController = async (request, response) => {
    try {
        const { paymentId } = request.body;

        const req = new paypal.orders.OrdersCaptureRequest(paymentId);
        req.requestBody({});

        const productsWithSeller = await attachSellerToProducts(request.body.products);
        const paypalMarketIds = await resolveOrderMarketIds(productsWithSeller);

        // Check if this is user's first order
        const existingOrders = await OrderModel.countDocuments({ userId: request.body.userId });
        const isFirstOrder = existingOrders === 0;

        // Get admin settings for first order free delivery
        let settings = await AppSettings.findOne({ key: "commerce" }).lean();
        settings = settings || {};
        const firstOrderFreeDeliveryEnabled = settings.firstOrderFreeDelivery === true;
        const applyFirstOrderDiscount = isFirstOrder && firstOrderFreeDeliveryEnabled;

        // Recalculate shipping and delivery fees for first order
        const shippingFee = applyFirstOrderDiscount ? 0 : (request.body.shippingFee || 0);
        const deliveryFee = applyFirstOrderDiscount ? 0 : (request.body.deliveryFee || 0);

        // Recalculate total amount if first order (subtract fees from frontend total)
        let totalAmt = request.body.totalAmount;
        if (applyFirstOrderDiscount && (request.body.shippingFee || request.body.deliveryFee)) {
            totalAmt = totalAmt - (request.body.shippingFee || 0) - (request.body.deliveryFee || 0);
        }

        const orderInfo = {
            userId: request.body.userId,
            products: productsWithSeller,
            paymentId: request.body.paymentId,
            payment_status: request.body.payment_status,
            delivery_address: request.body.delivery_address,
            totalAmt: totalAmt,
            shippingFee: shippingFee,
            deliveryFee: deliveryFee,
            discount_amount: request.body.discount_amount || request.body.discountAmount || 0,
            marketIds: paypalMarketIds,
            date: request.body.date
        }

        const order = new OrderModel(orderInfo);
        await order.save();

        await updateProductsInventory(productsWithSeller);
        await updateGoMarketSales(productsWithSeller);

        void queueOrderConfirmationEmail(request.body.userId, order);


        return response.status(200).json(
            {
                success: true,
                error: false,
                order: order,
                message: "Order Placed"
            }
        );

    } catch (error) {
        return response.status(500).json({
            message: error.message || error,
            error: true,
            success: false
        })
    }
}



export const updateOrderStatusController = async (request, response) => {
    try {
        const id = request.params.id || request.body.id;
        const { order_status } = request.body;

        if (!id || !order_status) {
            return response.status(400).json({
                message: "Order id and status are required",
                error: true,
                success: false
            });
        }

        const normalizedStatus = normalizeOrderStatus(order_status);

        const statusUpdateFilter = { _id: id };
        const statusRole = request.currentUser?.role;
        if (statusRole === "MARKET_SELLER") {
            const marketId = await getMarketSellerMarketId(request.userId);
            const sellerIds = await getMarketSellerUserIds(marketId);
            const existing = await OrderModel.findById(id).select("marketIds products.sellerId").lean();
            if (!isOrderInMarket(existing, marketId, sellerIds)) {
                return response.status(404).json({
                    message: "Order not found",
                    error: true,
                    success: false
                });
            }
        } else if (!["ADMIN", "VICE_ADMIN"].includes(statusRole)) {
            statusUpdateFilter["products.sellerId"] = request.userId;
        }

        const updateOrder = await OrderModel.findOneAndUpdate(
            statusUpdateFilter,
            {
                order_status: normalizedStatus,
            },
            { new: true }
        );

        if (!updateOrder) {
            return response.status(404).json({
                message: "Order not found",
                error: true,
                success: false
            });
        }

        if (normalizedStatus === "delivered") {
            await applySellerCommission(updateOrder);
        }

        invalidateAdminDashboardCache();

        return response.json({
            message: "Update order status",
            success: true,
            error: false,
            data: updateOrder
        })
    } catch (error) {
        return response.status(500).json({
            message: error.message || error,
            error: true,
            success: false
        })
    }

}

export const requestOrderReturnController = async (request, response) => {
    try {
        const { id } = request.params;
        const { reason } = request.body;

        const order = await OrderModel.findOne({ _id: id, userId: request.userId });

        if (!order) {
            return response.status(404).json({
                message: "Order not found",
                error: true,
                success: false,
            });
        }

        const status = (order.order_status || "").toLowerCase();
        if (status !== "delivered") {
            return response.status(400).json({
                message: "Return can be requested only for delivered orders",
                error: true,
                success: false,
            });
        }

        if (order.returnRequest?.requested && order.returnRequest?.status !== "rejected") {
            return response.status(400).json({
                message: "Return request already exists for this order",
                error: true,
                success: false,
            });
        }

        order.returnRequest = {
            requested: true,
            reason: reason || "No reason provided",
            requestedAt: new Date(),
            status: "requested",
        };

        await order.save();
        invalidateAdminDashboardCache();

        return response.status(200).json({
            message: "Return requested successfully",
            error: false,
            success: true,
            data: order,
        });
    } catch (error) {
        return response.status(500).json({
            message: error.message || error,
            error: true,
            success: false,
        });
    }
};

export const updateReturnRefundStatusController = async (request, response) => {
    try {
        const { id } = request.params;
        const { returnStatus, refundStatus, refundMethod, refundAmount } = request.body;

        const orderFilter = { _id: id };
        const refundRole = request.currentUser?.role;
        if (refundRole === "MARKET_SELLER") {
            const marketId = await getMarketSellerMarketId(request.userId);
            const sellerIds = await getMarketSellerUserIds(marketId);
            const existing = await OrderModel.findById(id).select("marketIds products.sellerId").lean();
            if (!isOrderInMarket(existing, marketId, sellerIds)) {
                return response.status(404).json({
                    message: "Order not found",
                    error: true,
                    success: false,
                });
            }
        } else if (!["ADMIN", "VICE_ADMIN"].includes(refundRole)) {
            orderFilter["products.sellerId"] = request.userId;
        }
        const order = await OrderModel.findOne(orderFilter);

        if (!order) {
            return response.status(404).json({
                message: "Order not found",
                error: true,
                success: false,
            });
        }

        if (returnStatus) {
            order.returnRequest = {
                ...(order.returnRequest || {}),
                requested: true,
                status: returnStatus,
            };
        }

        if (refundStatus) {
            order.refund = {
                ...(order.refund || {}),
                status: refundStatus,
                method: refundMethod || order.refund?.method || "",
                amount: Number(refundAmount ?? order.refund?.amount ?? order.totalAmt ?? 0),
                processedAt: refundStatus === "processed" ? new Date() : order.refund?.processedAt || null,
            };

            if (refundStatus === "processed") {
                order.order_status = "refunded";
            }
        }

        await order.save();
        invalidateAdminDashboardCache();

        return response.status(200).json({
            message: "Return/refund status updated",
            error: false,
            success: true,
            data: order,
        });
    } catch (error) {
        return response.status(500).json({
            message: error.message || error,
            error: true,
            success: false,
        });
    }
};



export async function getSellerOrdersController(request, response) {
    try {
        const { page = 1, limit = 10 } = request.query;
        const skip = (Number(page) - 1) * Number(limit);

        let orderFilter;
        if (request.currentUser?.role === "MARKET_SELLER") {
            // Market seller sees ALL orders of their assigned market
            const marketId = await getMarketSellerMarketId(request.userId);
            const sellerIds = await getMarketSellerUserIds(marketId);
            orderFilter = marketId ? marketOrderFilter(marketId, sellerIds) : { _id: null };
        } else {
            orderFilter = { "products.sellerId": request.userId };
        }

        const orders = await OrderModel.find(orderFilter)
            .sort({ createdAt: -1 })
            .populate('delivery_address')
            .populate({ path: 'userId', select: 'name email phone goMarketLocation' })
            .populate('products.sellerId')
            .populate('deliveryAssignment.riderId')
            .skip(skip)
            .limit(Number(limit));

        const total = await OrderModel.countDocuments(orderFilter);

        return response.status(200).json({
            message: "seller order list",
            data: orders,
            error: false,
            success: true,
            total,
            page: Number(page),
            totalPages: Math.ceil(total / Number(limit))
        });
    } catch (error) {
        return response.status(500).json({
            message: error.message || error,
            error: true,
            success: false,
        });
    }
}



export const totalSalesController = async (request, response) => {
    try {
        const currentYear = new Date().getFullYear();

        const ordersList = await OrderModel.find();

        let totalSales = 0;
        let monthlySales = [
            {
                name: 'JAN',
                TotalSales: 0
            },
            {
                name: 'FEB',
                TotalSales: 0
            },
            {
                name: 'MAR',
                TotalSales: 0
            },
            {
                name: 'APRIL',
                TotalSales: 0
            },
            {
                name: 'MAY',
                TotalSales: 0
            },
            {
                name: 'JUNE',
                TotalSales: 0
            },
            {
                name: 'JULY',
                TotalSales: 0
            },
            {
                name: 'AUG',
                TotalSales: 0
            },
            {
                name: 'SEP',
                TotalSales: 0
            },
            {
                name: 'OCT',
                TotalSales: 0
            },
            {
                name: 'NOV',
                TotalSales: 0
            },
            {
                name: 'DEC',
                TotalSales: 0
            },
        ]


        for (let i = 0; i < ordersList.length; i++) {
            totalSales = totalSales + parseInt(ordersList[i].totalAmt);
            const str = JSON.stringify(ordersList[i]?.createdAt);
            const year = str.substr(1, 4);
            const monthStr = str.substr(6, 8);
            const month = parseInt(monthStr.substr(0, 2));

            if (currentYear == year) {

                if (month === 1) {
                    monthlySales[0] = {
                        name: 'JAN',
                        TotalSales: monthlySales[0].TotalSales = parseInt(monthlySales[0].TotalSales) + parseInt(ordersList[i].totalAmt)
                    }
                }

                if (month === 2) {

                    monthlySales[1] = {
                        name: 'FEB',
                        TotalSales: monthlySales[1].TotalSales = parseInt(monthlySales[1].TotalSales) + parseInt(ordersList[i].totalAmt)
                    }
                }

                if (month === 3) {
                    monthlySales[2] = {
                        name: 'MAR',
                        TotalSales: monthlySales[2].TotalSales = parseInt(monthlySales[2].TotalSales) + parseInt(ordersList[i].totalAmt)
                    }
                }

                if (month === 4) {
                    monthlySales[3] = {
                        name: 'APRIL',
                        TotalSales: monthlySales[3].TotalSales = parseInt(monthlySales[3].TotalSales) + parseInt(ordersList[i].totalAmt)
                    }
                }

                if (month === 5) {
                    monthlySales[4] = {
                        name: 'MAY',
                        TotalSales: monthlySales[4].TotalSales = parseInt(monthlySales[4].TotalSales) + parseInt(ordersList[i].totalAmt)
                    }
                }

                if (month === 6) {
                    monthlySales[5] = {
                        name: 'JUNE',
                        TotalSales: monthlySales[5].TotalSales = parseInt(monthlySales[5].TotalSales) + parseInt(ordersList[i].totalAmt)
                    }
                }

                if (month === 7) {
                    monthlySales[6] = {
                        name: 'JULY',
                        TotalSales: monthlySales[6].TotalSales = parseInt(monthlySales[6].TotalSales) + parseInt(ordersList[i].totalAmt)
                    }
                }

                if (month === 8) {
                    monthlySales[7] = {
                        name: 'AUG',
                        TotalSales: monthlySales[7].TotalSales = parseInt(monthlySales[7].TotalSales) + parseInt(ordersList[i].totalAmt)
                    }
                }

                if (month === 9) {
                    monthlySales[8] = {
                        name: 'SEP',
                        TotalSales: monthlySales[8].TotalSales = parseInt(monthlySales[8].TotalSales) + parseInt(ordersList[i].totalAmt)
                    }
                }

                if (month === 10) {
                    monthlySales[9] = {
                        name: 'OCT',
                        TotalSales: monthlySales[9].TotalSales = parseInt(monthlySales[9].TotalSales) + parseInt(ordersList[i].totalAmt)
                    }
                }

                if (month === 11) {
                    monthlySales[10] = {
                        name: 'NOV',
                        TotalSales: monthlySales[10].TotalSales = parseInt(monthlySales[10].TotalSales) + parseInt(ordersList[i].totalAmt)
                    }
                }

                if (month === 12) {
                    monthlySales[11] = {
                        name: 'DEC',
                        TotalSales: monthlySales[11].TotalSales = parseInt(monthlySales[11].TotalSales) + parseInt(ordersList[i].totalAmt)
                    }
                }

            }


        }


        return response.status(200).json({
            totalSales: totalSales,
            monthlySales: monthlySales,
            error: false,
            success: true
        })

    } catch (error) {
        return response.status(500).json({
            message: error.message || error,
            error: true,
            success: false
        })
    }
}





export const totalUsersController = async (request, response) => {
    try {
        const users = await UserModel.aggregate([
            {
                $group: {
                    _id: {
                        year: { $year: "$createdAt" },
                        month: { $month: "$createdAt" }
                    },
                    count: { $sum: 1 },
                },
            },
            {
                $sort: { "_id.year": 1, "_id.month": 1 },
            },
        ]);



        let monthlyUsers = [
            {
                name: 'JAN',
                TotalUsers: 0
            },
            {
                name: 'FEB',
                TotalUsers: 0
            },
            {
                name: 'MAR',
                TotalUsers: 0
            },
            {
                name: 'APRIL',
                TotalUsers: 0
            },
            {
                name: 'MAY',
                TotalUsers: 0
            },
            {
                name: 'JUNE',
                TotalUsers: 0
            },
            {
                name: 'JULY',
                TotalUsers: 0
            },
            {
                name: 'AUG',
                TotalUsers: 0
            },
            {
                name: 'SEP',
                TotalUsers: 0
            },
            {
                name: 'OCT',
                TotalUsers: 0
            },
            {
                name: 'NOV',
                TotalUsers: 0
            },
            {
                name: 'DEC',
                TotalUsers: 0
            },
        ]




        for (let i = 0; i < users.length; i++) {

            if (users[i]?._id?.month === 1) {
                monthlyUsers[0] = {
                    name: 'JAN',
                    TotalUsers: users[i].count
                }
            }

            if (users[i]?._id?.month === 2) {
                monthlyUsers[1] = {
                    name: 'FEB',
                    TotalUsers: users[i].count
                }
            }

            if (users[i]?._id?.month === 3) {
                monthlyUsers[2] = {
                    name: 'MAR',
                    TotalUsers: users[i].count
                }
            }

            if (users[i]?._id?.month === 4) {
                monthlyUsers[3] = {
                    name: 'APRIL',
                    TotalUsers: users[i].count
                }
            }

            if (users[i]?._id?.month === 5) {
                monthlyUsers[4] = {
                    name: 'MAY',
                    TotalUsers: users[i].count
                }
            }

            if (users[i]?._id?.month === 6) {
                monthlyUsers[5] = {
                    name: 'JUNE',
                    TotalUsers: users[i].count
                }
            }

            if (users[i]?._id?.month === 7) {
                monthlyUsers[6] = {
                    name: 'JULY',
                    TotalUsers: users[i].count
                }
            }

            if (users[i]?._id?.month === 8) {
                monthlyUsers[7] = {
                    name: 'AUG',
                    TotalUsers: users[i].count
                }
            }

            if (users[i]?._id?.month === 9) {
                monthlyUsers[8] = {
                    name: 'SEP',
                    TotalUsers: users[i].count
                }
            }

            if (users[i]?._id?.month === 10) {
                monthlyUsers[9] = {
                    name: 'OCT',
                    TotalUsers: users[i].count
                }
            }

            if (users[i]?._id?.month === 11) {
                monthlyUsers[10] = {
                    name: 'NOV',
                    TotalUsers: users[i].count
                }
            }

            if (users[i]?._id?.month === 12) {
                monthlyUsers[11] = {
                    name: 'DEC',
                    TotalUsers: users[i].count
                }
            }

        }



        return response.status(200).json({
            TotalUsers: monthlyUsers,
            error: false,
            success: true
        })

    } catch (error) {
        return response.status(500).json({
            message: error.message || error,
            error: true,
            success: false
        })
    }
}



export async function deleteOrder(request, response) {
    const order = await OrderModel.findById(request.params.id);

    console.log(request.params.id)

    if (!order) {
        return response.status(404).json({
            message: "Order Not found",
            error: true,
            success: false
        })
    }


    const deletedOrder = await OrderModel.findByIdAndDelete(request.params.id);

    if (!deletedOrder) {
        return response.status(404).json({
            message: "Order not deleted!",
            success: false,
            error: true
        });
    }

    invalidateAdminDashboardCache();

    return response.status(200).json({
        success: true,
        error: false,
        message: "Order Deleted!",
    });
}

// ─── Admin & Vice Admin Fast Dashboard Summary (Single Round-Trip) ────────────
const DASHBOARD_MONTH_LABELS = [
    "JAN", "FEB", "MAR", "APR", "MAY", "JUNE",
    "JULY", "AUG", "SEP", "OCT", "NOV", "DEC",
];

export async function getAdminDashboardSummaryController(request, response) {
    try {
        const forceRefresh =
            request.query.force === "true" || request.query.refresh === "true";

        if (
            !forceRefresh &&
            adminDashboardCache.data &&
            Date.now() < adminDashboardCache.expiresAt
        ) {
            return response.status(200).json({
                error: false,
                success: true,
                cached: true,
                ...adminDashboardCache.data,
            });
        }

        const now = new Date();
        const currentYear = now.getFullYear();
        const startOfToday = new Date(currentYear, now.getMonth(), now.getDate());
        const startOfMonth = new Date(currentYear, now.getMonth(), 1);
        const startOfYear = new Date(currentYear, 0, 1);
        const startOfNextYear = new Date(currentYear + 1, 0, 1);
        const sevenDaysAgo = getStartOfDaysAgo(7, now);
        const dayBuckets = buildLastNDaysBuckets(7, now);

        const [
            orderAggArr,
            recentOrders,
            productAggArr,
            userAggArr,
            reviewAggArr,
            totalCategories,
            activeCoupons,
        ] = await Promise.all([
            OrderModel.aggregate([
                {
                    $addFields: {
                        _statusLower: {
                            $toLower: { $ifNull: ["$order_status", "pending"] },
                        },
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
                                        $sum: {
                                            $cond: [
                                                { $eq: ["$_statusLower", "delivered"] },
                                                "$_amt",
                                                0,
                                            ],
                                        },
                                    },
                                    pendingOrders: {
                                        $sum: {
                                            $cond: [{ $eq: ["$_statusLower", "pending"] }, 1, 0],
                                        },
                                    },
                                    confirmedOrders: {
                                        $sum: {
                                            $cond: [
                                                { $in: ["$_statusLower", ["confirmed", "confirm"]] },
                                                1,
                                                0,
                                            ],
                                        },
                                    },
                                    shippedOrders: {
                                        $sum: {
                                            $cond: [{ $eq: ["$_statusLower", "shipped"] }, 1, 0],
                                        },
                                    },
                                    deliveredOrders: {
                                        $sum: {
                                            $cond: [{ $eq: ["$_statusLower", "delivered"] }, 1, 0],
                                        },
                                    },
                                    cancelledOrders: {
                                        $sum: {
                                            $cond: [{ $eq: ["$_statusLower", "cancelled"] }, 1, 0],
                                        },
                                    },
                                    returnedOrders: {
                                        $sum: {
                                            $cond: [
                                                {
                                                    $in: [
                                                        "$_statusLower",
                                                        ["returned", "return_requested", "refunded"],
                                                    ],
                                                },
                                                1,
                                                0,
                                            ],
                                        },
                                    },
                                },
                            },
                        ],
                        today: [
                            { $match: { createdAt: { $gte: startOfToday } } },
                            {
                                $group: {
                                    _id: null,
                                    todayOrders: { $sum: 1 },
                                    todayRevenue: { $sum: "$_amt" },
                                },
                            },
                        ],
                        monthly: [
                            {
                                $match: {
                                    createdAt: { $gte: startOfYear, $lt: startOfNextYear },
                                },
                            },
                            {
                                $group: {
                                    _id: { $month: "$createdAt" },
                                    TotalSales: { $sum: "$_amt" },
                                    OrderCount: { $sum: 1 },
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
                        channelSplit: [
                            {
                                $group: {
                                    _id: { $eq: [{ $ifNull: ["$goMarketData.orderType", "standard"] }, "go_market"] },
                                    count: { $sum: 1 },
                                    revenue: { $sum: "$_amt" },
                                },
                            },
                        ],
                    },
                },
            ]),

            OrderModel.find()
                .sort({ createdAt: -1 })
                .limit(10)
                .populate(
                    "delivery_address",
                    "address_line1 city state pincode mobile addressType landmark"
                )
                .populate("userId", "name email mobile avatar")
                .lean(),

            ProductModel.aggregate([
                {
                    $facet: {
                        counts: [
                            {
                                $group: {
                                    _id: null,
                                    totalProducts: { $sum: 1 },
                                    lowStockProducts: {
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
                                    outOfStockProducts: {
                                        $sum: {
                                            $cond: [
                                                { $lte: [{ $ifNull: ["$countInStock", 0] }, 0] },
                                                1,
                                                0,
                                            ],
                                        },
                                    },
                                    featuredProducts: {
                                        $sum: {
                                            $cond: [{ $eq: ["$isFeatured", true] }, 1, 0],
                                        },
                                    },
                                },
                            },
                        ],
                        lowStockList: [
                            { $match: { countInStock: { $lte: 5 } } },
                            { $sort: { countInStock: 1, updatedAt: -1 } },
                            { $limit: 6 },
                            {
                                $project: {
                                    _id: 1,
                                    name: 1,
                                    images: { $slice: [{ $ifNull: ["$images", []] }, 1] },
                                    countInStock: 1,
                                    price: 1,
                                    catName: 1,
                                },
                            },
                        ],
                    },
                },
            ]),

            UserModel.aggregate([
                {
                    $facet: {
                        counts: [
                            {
                                $group: {
                                    _id: null,
                                    totalUsers: { $sum: 1 },
                                    totalSellers: {
                                        $sum: {
                                            $cond: [
                                                {
                                                    $not: [
                                                        {
                                                            $in: [
                                                                "$role",
                                                                ["USER", "ADMIN", "VICE_ADMIN", "DELIVERY_RIDER"],
                                                            ],
                                                        },
                                                    ],
                                                },
                                                1,
                                                0,
                                            ],
                                        },
                                    },
                                    pendingSellers: {
                                        $sum: {
                                            $cond: [{ $eq: ["$status", "Pending"] }, 1, 0],
                                        },
                                    },
                                    totalRiders: {
                                        $sum: {
                                            $cond: [{ $eq: ["$role", "DELIVERY_RIDER"] }, 1, 0],
                                        },
                                    },
                                    newUsersThisMonth: {
                                        $sum: {
                                            $cond: [{ $gte: ["$createdAt", startOfMonth] }, 1, 0],
                                        },
                                    },
                                },
                            },
                        ],
                        monthlyUsers: [
                            {
                                $match: {
                                    createdAt: { $gte: startOfYear, $lt: startOfNextYear },
                                },
                            },
                            {
                                $group: {
                                    _id: { $month: "$createdAt" },
                                    TotalUsers: { $sum: 1 },
                                },
                            },
                            { $sort: { _id: 1 } },
                        ],
                    },
                },
            ]),

            ReviewModel.aggregate([
                {
                    $facet: {
                        stats: [
                            {
                                $addFields: {
                                    _rNum: {
                                        $convert: {
                                            input: "$rating",
                                            to: "double",
                                            onError: 0,
                                            onNull: 0,
                                        },
                                    },
                                },
                            },
                            {
                                $addFields: {
                                    _rRound: { $round: ["$_rNum", 0] },
                                },
                            },
                            {
                                $group: {
                                    _id: null,
                                    total: { $sum: 1 },
                                    ratingSum: { $sum: "$_rNum" },
                                    r5: { $sum: { $cond: [{ $eq: ["$_rRound", 5] }, 1, 0] } },
                                    r4: { $sum: { $cond: [{ $eq: ["$_rRound", 4] }, 1, 0] } },
                                    r3: { $sum: { $cond: [{ $eq: ["$_rRound", 3] }, 1, 0] } },
                                    r2: { $sum: { $cond: [{ $eq: ["$_rRound", 2] }, 1, 0] } },
                                    r1: { $sum: { $cond: [{ $eq: ["$_rRound", 1] }, 1, 0] } },
                                },
                            },
                        ],
                        recent: [
                            { $sort: { createdAt: -1 } },
                            { $limit: 5 },
                            {
                                $project: {
                                    _id: 1,
                                    userName: 1,
                                    review: 1,
                                    rating: 1,
                                    image: 1,
                                    createdAt: 1,
                                    productId: 1,
                                },
                            },
                        ],
                    },
                },
            ]),

            CategoryModel.countDocuments(),
            CouponModel.countDocuments({ isActive: true }),
        ]);

        const orderSummary = orderAggArr?.[0]?.summary?.[0] || {};
        const orderToday = orderAggArr?.[0]?.today?.[0] || {};
        const monthlySalesMap = new Map(
            (orderAggArr?.[0]?.monthly || []).map((m) => [m._id, m])
        );
        const { codCount, codRevenue, onlineCount, onlineRevenue } = buildPaymentSplit(
            orderAggArr?.[0]?.paymentSplit || []
        );
        const last7Days = mergeDailySeries(dayBuckets, orderAggArr?.[0]?.last7Days || []);
        const channelRows = orderAggArr?.[0]?.channelSplit || [];
        let goMarketOrders = 0;
        let goMarketRevenue = 0;
        let standardOrders = 0;
        let standardRevenue = 0;
        for (const row of channelRows) {
            if (row?._id === true) {
                goMarketOrders = Number(row.count || 0);
                goMarketRevenue = Math.round(Number(row.revenue || 0));
            } else {
                standardOrders = Number(row.count || 0);
                standardRevenue = Math.round(Number(row.revenue || 0));
            }
        }

        const prodCounts = productAggArr?.[0]?.counts?.[0] || {};
        const lowStockList = productAggArr?.[0]?.lowStockList || [];

        const userCounts = userAggArr?.[0]?.counts?.[0] || {};
        const monthlyUsersMap = new Map(
            (userAggArr?.[0]?.monthlyUsers || []).map((m) => [m._id, m.TotalUsers])
        );

        const revStats = reviewAggArr?.[0]?.stats?.[0] || {};
        const revTotal = Number(revStats.total || 0);
        const revAvg =
            revTotal > 0 ? Number((Number(revStats.ratingSum || 0) / revTotal).toFixed(1)) : 0;

        const monthlySeries = DASHBOARD_MONTH_LABELS.map((name, idx) => {
            const monthNum = idx + 1;
            const saleRow = monthlySalesMap.get(monthNum);
            return {
                name,
                TotalSales: Math.round(Number(saleRow?.TotalSales || 0)),
                OrderCount: Number(saleRow?.OrderCount || 0),
                TotalUsers: Number(monthlyUsersMap.get(monthNum) || 0),
            };
        });

        const totalOrders = Number(orderSummary.totalOrders || 0);
        const totalRevenue = Math.round(Number(orderSummary.totalRevenue || 0));
        const deliveredOrders = Number(orderSummary.deliveredOrders || 0);
        const avgOrderValue =
            totalOrders > 0 ? Math.round(totalRevenue / totalOrders) : 0;
        const deliveryRate =
            totalOrders > 0 ? Number(((deliveredOrders / totalOrders) * 100).toFixed(1)) : 0;

        const payload = {
            kpis: {
                totalProducts: Number(prodCounts.totalProducts || 0),
                lowStockProducts: Number(prodCounts.lowStockProducts || 0),
                outOfStockProducts: Number(prodCounts.outOfStockProducts || 0),
                featuredProducts: Number(prodCounts.featuredProducts || 0),
                totalCategories: Number(totalCategories || 0),
                activeCoupons: Number(activeCoupons || 0),
                totalUsers: Number(userCounts.totalUsers || 0),
                totalSellers: Number(userCounts.totalSellers || 0),
                pendingSellers: Number(userCounts.pendingSellers || 0),
                totalRiders: Number(userCounts.totalRiders || 0),
                newUsersThisMonth: Number(userCounts.newUsersThisMonth || 0),
                totalOrders,
                pendingOrders: Number(orderSummary.pendingOrders || 0),
                confirmedOrders: Number(orderSummary.confirmedOrders || 0),
                shippedOrders: Number(orderSummary.shippedOrders || 0),
                deliveredOrders,
                cancelledOrders: Number(orderSummary.cancelledOrders || 0),
                returnedOrders: Number(orderSummary.returnedOrders || 0),
                totalRevenue,
                deliveredRevenue: Math.round(Number(orderSummary.deliveredRevenue || 0)),
                todayOrders: Number(orderToday.todayOrders || 0),
                todayRevenue: Math.round(Number(orderToday.todayRevenue || 0)),
                avgOrderValue,
                deliveryRate,
            },
            paymentSplit: {
                codCount,
                codRevenue: Math.round(codRevenue),
                onlineCount,
                onlineRevenue: Math.round(onlineRevenue),
            },
            channelSplit: {
                goMarketOrders,
                goMarketRevenue,
                standardOrders,
                standardRevenue,
            },
            last7Days,
            monthlySeries,
            reviews: {
                total: revTotal,
                avg: revAvg,
                breakdown: {
                    5: Number(revStats.r5 || 0),
                    4: Number(revStats.r4 || 0),
                    3: Number(revStats.r3 || 0),
                    2: Number(revStats.r2 || 0),
                    1: Number(revStats.r1 || 0),
                },
                recent: reviewAggArr?.[0]?.recent || [],
            },
            lowStockList,
            recentOrders,
            totalOrderPages: Math.max(1, Math.ceil(totalOrders / 8)),
            currentYear,
            generatedAt: now.toISOString(),
        };

        adminDashboardCache = {
            data: payload,
            expiresAt: Date.now() + ADMIN_DASHBOARD_CACHE_TTL_MS,
        };

        return response.status(200).json({
            error: false,
            success: true,
            cached: false,
            ...payload,
        });
    } catch (error) {
        return response.status(500).json({
            message: error.message || error,
            error: true,
            success: false,
        });
    }
}

// ─── Seller Dashboard Stats ────────────────────────────────────────────────────
export async function getSellerDashboardStats(request, response) {
    try {
        const sellerId = request.userId; // string — same as products.sellerId in DB
        const isMarketSeller = request.currentUser?.role === "MARKET_SELLER";

        let totalProducts = 0;
        let orderQuery;
        let marketMeta = null;

        if (isMarketSeller) {
            // Market seller: stats cover the whole assigned market
            const marketId = await getMarketSellerMarketId(sellerId);
            const marketSellerIds = await getMarketSellerUserIds(marketId);

            const [shops, restaurants] = await Promise.all([
                marketId ? GroceryShop.find({ marketId }).select("_id").lean() : [],
                marketId ? Restaurant.find({ marketId }).select("_id").lean() : [],
            ]);
            const shopIds = shops.map((s) => s._id);
            const restaurantIds = restaurants.map((r) => r._id);

            const [groceryCount, restaurantCount, marketProductCount] = await Promise.all([
                shopIds.length ? GroceryProduct.countDocuments({ shopId: { $in: shopIds } }) : 0,
                restaurantIds.length ? RestaurantItem.countDocuments({ restaurantId: { $in: restaurantIds } }) : 0,
                marketSellerIds.length ? ProductModel.countDocuments({ seller: { $in: marketSellerIds } }) : 0,
            ]);
            totalProducts = groceryCount + restaurantCount + marketProductCount;
            marketMeta = {
                shopsCount: shops.length,
                restaurantsCount: restaurants.length,
            };

            orderQuery = marketId ? marketOrderFilter(marketId, marketSellerIds) : { _id: null };
        } else {
            // 1. Total products by this seller
            const [totalMarketplaceProducts, goMarketProducts] = await Promise.all([
                ProductModel.countDocuments({ seller: sellerId }),
                countSellerGoMarketProducts(sellerId),
            ]);
            totalProducts = totalMarketplaceProducts + goMarketProducts;
            orderQuery = { "products.sellerId": sellerId };
        }

        // 2. Fast MongoDB aggregation instead of loading all order documents
        const now = new Date();
        const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        const sevenDaysAgo = getStartOfDaysAgo(7, now);
        const dayBuckets = buildLastNDaysBuckets(7, now);

        const [aggResult, recentOrders, lowStockList] = await Promise.all([
            OrderModel.aggregate([
                { $match: orderQuery },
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
                                    pendingOrders: {
                                        $sum: { $cond: [{ $eq: ["$_statusLower", "pending"] }, 1, 0] },
                                    },
                                    confirmedOrders: {
                                        $sum: { $cond: [{ $in: ["$_statusLower", ["confirmed", "confirm"]] }, 1, 0] },
                                    },
                                    shippedOrders: {
                                        $sum: { $cond: [{ $eq: ["$_statusLower", "shipped"] }, 1, 0] },
                                    },
                                    deliveredOrders: {
                                        $sum: { $cond: [{ $eq: ["$_statusLower", "delivered"] }, 1, 0] },
                                    },
                                    cancelledOrders: {
                                        $sum: { $cond: [{ $eq: ["$_statusLower", "cancelled"] }, 1, 0] },
                                    },
                                    totalEarning: {
                                        $sum: { $cond: [{ $eq: ["$_statusLower", "delivered"] }, "$_amt", 0] },
                                    },
                                    pendingEarning: {
                                        $sum: {
                                            $cond: [
                                                { $in: ["$_statusLower", ["confirmed", "confirm", "shipped"]] },
                                                "$_amt",
                                                0,
                                            ],
                                        },
                                    },
                                },
                            },
                        ],
                        today: [
                            { $match: { createdAt: { $gte: startOfToday } } },
                            {
                                $group: {
                                    _id: null,
                                    todayOrders: { $sum: 1 },
                                    todayEarning: { $sum: "$_amt" },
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
            OrderModel.find(orderQuery)
                .sort({ createdAt: -1 })
                .limit(8)
                .populate("userId", "name email mobile")
                .populate("delivery_address", "address_line1 city state pincode mobile addressType")
                .lean(),
            isMarketSeller
                ? Promise.resolve([])
                : ProductModel.find({ seller: sellerId, countInStock: { $lte: 5 } })
                    .sort({ countInStock: 1, updatedAt: -1 })
                    .limit(6)
                    .select("_id name images countInStock price catName")
                    .lean(),
        ]);

        const summary = aggResult?.[0]?.summary?.[0] || {};
        const today = aggResult?.[0]?.today?.[0] || {};
        const totalOrders = Number(summary.totalOrders || 0);
        const deliveredOrders = Number(summary.deliveredOrders || 0);
        const totalEarning = Math.round(Number(summary.totalEarning || 0));
        const paymentSplitRaw = buildPaymentSplit(aggResult?.[0]?.paymentSplit || []);
        const last7Days = mergeDailySeries(dayBuckets, aggResult?.[0]?.last7Days || []);

        return response.status(200).json({
            error: false,
            success: true,
            totalProducts,
            totalOrders,
            pendingOrders: Number(summary.pendingOrders || 0),
            confirmedOrders: Number(summary.confirmedOrders || 0),
            shippedOrders: Number(summary.shippedOrders || 0),
            deliveredOrders,
            cancelledOrders: Number(summary.cancelledOrders || 0),
            totalEarning,
            pendingEarning: Math.round(Number(summary.pendingEarning || 0)),
            todayOrders: Number(today.todayOrders || 0),
            todayEarning: Math.round(Number(today.todayEarning || 0)),
            avgOrderValue: deliveredOrders > 0 ? Math.round(totalEarning / deliveredOrders) : 0,
            deliveryRate: totalOrders > 0 ? Number(((deliveredOrders / totalOrders) * 100).toFixed(1)) : 0,
            last7Days,
            paymentSplit: {
                codCount: paymentSplitRaw.codCount,
                codRevenue: Math.round(paymentSplitRaw.codRevenue),
                onlineCount: paymentSplitRaw.onlineCount,
                onlineRevenue: Math.round(paymentSplitRaw.onlineRevenue),
            },
            recentOrders,
            lowStockList,
            marketMeta,
        });

    } catch (error) {
        return response.status(500).json({
            message: error.message || error,
            error: true,
            success: false,
        });
    }
}
const RIDER_DELIVERY_FEE = 20;

const calculateRiderEarning = async (order) => {
    const settings = await AppSettings.findOne({ key: "commerce" }).lean();
    const riderPerKm = Number(settings?.goMarketRiderFeePerKm || settings?.goMarketDeliveryFeePerKm || 0);
    const pickupFee = Number(settings?.goMarketRiderPickupFee || 0);
    const distanceKm = Number(order?.goMarketData?.distanceKm || 0);
    const deliveryEarning = riderPerKm > 0 && distanceKm > 0
        ? Number((distanceKm * riderPerKm).toFixed(2))
        : Number(order?.deliveryAssignment?.deliveryEarning || order?.deliveryAssignment?.earningAmount || RIDER_DELIVERY_FEE);
    const total = Number((deliveryEarning + pickupFee).toFixed(2));
    return { deliveryEarning, pickupFee, total };
};

const getSellerMarketIds = async (sellerId, sellerEmail = "") => {
    const ownerQuery = sellerEmail ? { $or: [{ userId: sellerId }, { email: sellerEmail }] } : { userId: sellerId };
    const ownerIds = (await ShopOwner.find(ownerQuery).select("_id").lean()).map((o) => o._id);
    const [shops, restaurants] = await Promise.all([
        GroceryShop.find({ ownerId: { $in: ownerIds } }).select("marketId").lean(),
        Restaurant.find({ ownerId: { $in: ownerIds } }).select("marketId").lean(),
    ]);
    const marketIds = [...shops, ...restaurants].map((o) => o.marketId).filter(Boolean).map(String);

    // MARKET_SELLER: admin-assigned market is the source of truth
    const user = await UserModel.findById(sellerId).select("storeProfile.marketId sellerMarketId").lean();
    if (user?.sellerMarketId) {
        marketIds.push(String(user.sellerMarketId));
    }

    // Fallback: if ShopOwner chain returned nothing, check User.storeProfile.marketId directly
    if (!marketIds.length && user?.storeProfile?.marketId) {
        marketIds.push(String(user.storeProfile.marketId));
    }

    return [...new Set(marketIds)];
};

export const listDeliveryRidersController = async (request, response) => {
    try {
        const isAdmin = ["ADMIN", "VICE_ADMIN"].includes(request.currentUser?.role);
        const marketIds = isAdmin
            ? []
            : await getSellerMarketIds(request.userId, request.currentUser?.email);
        const filter = { role: "DELIVERY_RIDER", status: "Active" };
        if (marketIds.length) filter["riderProfile.marketId"] = { $in: marketIds };
        const riders = await UserModel.find(filter)
            .select("name email mobile wallet riderProfile status createdAt")
            .populate("riderProfile.marketId", "name city")
            .sort({ name: 1 })
            .lean();
        return response.json({ success: true, error: false, riders, data: riders });
    } catch (error) {
        return response.status(500).json({ success: false, error: true, message: error.message || error });
    }
};

export const broadcastOrderToMarketController = async (request, response) => {
    try {
        const isAdmin = ["ADMIN", "VICE_ADMIN"].includes(request.currentUser?.role);
        const isMarketSeller = request.currentUser?.role === "MARKET_SELLER";
        let order = null;
        if (isMarketSeller) {
            const candidate = await OrderModel.findById(request.params.id);
            const marketId = await getMarketSellerMarketId(request.userId);
            const sellerIds = await getMarketSellerUserIds(marketId);
            if (candidate && isOrderInMarket(candidate, marketId, sellerIds)) order = candidate;
        } else {
            order = await OrderModel.findOne({ _id: request.params.id, "products.sellerId": request.userId });
        }
        if (!order && !isAdmin) {
            return response.status(404).json({ success: false, error: true, message: "Seller order not found" });
        }

        const targetOrder = order || await OrderModel.findById(request.params.id);
        if (!targetOrder) return response.status(404).json({ success: false, error: true, message: "Order not found" });

        if (targetOrder.deliveryAssignment?.riderId || ["assigned", "confirmed", "otp_sent", "delivered"].includes(targetOrder.deliveryAssignment?.status)) {
            return response.status(400).json({ success: false, error: true, message: "Order is already assigned or in delivery" });
        }

        let marketIds;
        if (isAdmin) {
            // Admin: derive market from the order's product sellers
            const sellerIds = targetOrder.products.map(p => p.sellerId).filter(Boolean);
            const uniqueSellerIds = [...new Set(sellerIds.map(String))];
            marketIds = [];
            if (uniqueSellerIds.length) {
                const sellers = await UserModel.find({ _id: { $in: uniqueSellerIds } }).select("storeProfile.marketId").lean();
                marketIds = [...new Set(sellers.map(s => s?.storeProfile?.marketId).filter(Boolean).map(String))];
                if (!marketIds.length) {
                    // Fallback: try ShopOwner chain
                    const ownerIds = (await ShopOwner.find({ userId: { $in: uniqueSellerIds } }).select("_id").lean()).map(o => o._id);
                    if (ownerIds.length) {
                        const [shops, rests] = await Promise.all([
                            GroceryShop.find({ ownerId: { $in: ownerIds } }).select("marketId").lean(),
                            Restaurant.find({ ownerId: { $in: ownerIds } }).select("marketId").lean(),
                        ]);
                        marketIds = [...new Set([...shops, ...rests].map(o => o.marketId).filter(Boolean).map(String))];
                    }
                }
            }
        } else {
            marketIds = await getSellerMarketIds(request.userId, request.currentUser?.email);
        }

        const riderQuery = { role: "DELIVERY_RIDER", status: "Active" };
        if (marketIds.length) {
            riderQuery["riderProfile.marketId"] = { $in: marketIds };
        } else if (!isAdmin) {
            return response.status(400).json({ success: false, error: true, message: "No active market found for this seller" });
        }

        const activeRiders = await UserModel.find(riderQuery).lean();
        if (!activeRiders.length) {
            return response.status(400).json({ success: false, error: true, message: "No active riders found in your market" });
        }

        const earning = await calculateRiderEarning(targetOrder);
        targetOrder.deliveryAssignment = {
            ...(targetOrder.deliveryAssignment || {}),
            riderId: null,
            assignedBy: request.userId,
            assignedAt: new Date(),
            deliveryEarning: earning.deliveryEarning,
            pickupFee: earning.pickupFee,
            earningAmount: earning.total,
            status: "broadcast",
        };
        targetOrder.order_status = "assigned_to_rider";
        await targetOrder.save();

        return response.json({ success: true, error: false, message: "Order broadcast to market riders", data: targetOrder });
    } catch (error) {
        return response.status(500).json({ success: false, error: true, message: error.message || error });
    }
};

export const assignOrderToRiderController = async (request, response) => {
    try {
        const isAdmin = ["ADMIN", "VICE_ADMIN"].includes(request.currentUser?.role);
        const { riderId } = request.body || {};
        if (!riderId) return response.status(400).json({ success: false, error: true, message: "Select a delivery rider" });

        const isMarketSeller = request.currentUser?.role === "MARKET_SELLER";
        let order = null;
        if (isMarketSeller) {
            const candidate = await OrderModel.findById(request.params.id);
            const marketId = await getMarketSellerMarketId(request.userId);
            const sellerIds = await getMarketSellerUserIds(marketId);
            if (candidate && isOrderInMarket(candidate, marketId, sellerIds)) order = candidate;
        } else {
            order = await OrderModel.findOne({ _id: request.params.id, "products.sellerId": request.userId });
        }
        if (!order && !isAdmin) {
            return response.status(404).json({ success: false, error: true, message: "Seller order not found" });
        }
        const targetOrder = order || await OrderModel.findById(request.params.id);
        if (!targetOrder) return response.status(404).json({ success: false, error: true, message: "Order not found" });

        const rider = await UserModel.findOne({ _id: riderId, role: "DELIVERY_RIDER", status: "Active" });
        if (!rider) return response.status(404).json({ success: false, error: true, message: "Delivery rider not found" });

        if (!isAdmin) {
            const marketIds = await getSellerMarketIds(request.userId, request.currentUser?.email);
            const riderMarketId = rider.riderProfile?.marketId ? String(rider.riderProfile.marketId) : "";
            if (!riderMarketId || !marketIds.includes(riderMarketId)) {
                return response.status(400).json({ success: false, error: true, message: "This rider is not active in your selected market" });
            }
        }

        const earning = await calculateRiderEarning(targetOrder);
        targetOrder.deliveryAssignment = {
            ...(targetOrder.deliveryAssignment || {}),
            riderId: rider._id,
            assignedBy: request.userId,
            assignedAt: new Date(),
            deliveryEarning: earning.deliveryEarning,
            pickupFee: earning.pickupFee,
            earningAmount: earning.total,
            status: "assigned",
        };
        targetOrder.order_status = "assigned_to_rider";
        await targetOrder.save();

        return response.json({ success: true, error: false, message: "Order assigned to rider", data: targetOrder });
    } catch (error) {
        return response.status(500).json({ success: false, error: true, message: error.message || error });
    }
};

export const getRiderOrdersController = async (request, response) => {
    try {
        const status = String(request.query.status || "");
        const page = parseInt(request.query.page) || 1;
        const limit = parseInt(request.query.limit) || 20;
        const skip = (page - 1) * limit;

        const rider = await UserModel.findById(request.userId).select("riderProfile.marketId").lean();
        const riderMarketId = rider?.riderProfile?.marketId;

        const isAvailableTab = status === "broadcast";
        const isMyOrdersTab = !status || status === "assigned";

        const filters = [];

        if (isMyOrdersTab) {
            const assignedFilter = { "deliveryAssignment.riderId": request.userId };
            assignedFilter["deliveryAssignment.status"] = { $in: ["confirmed", "otp_sent", "delivered", "cancelled"] };
            filters.push(assignedFilter);
        }

        if (riderMarketId && isAvailableTab) {
            const sellerRoles = [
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
                "RESTAURANT_SELLER",
            ];
            const marketSellers = await UserModel.find({
                role: { $in: sellerRoles },
                status: "Active",
                "storeProfile.marketId": riderMarketId,
            }).select("_id").lean();
            const sellerIds = marketSellers.map((seller) => seller._id);

            // Orders tagged with the rider's market (e.g. broadcast by MARKET_SELLER)
            // or orders containing products of sellers in that market.
            const orderScopeOr = [];
            if (sellerIds.length) orderScopeOr.push({ "products.sellerId": { $in: sellerIds } });
            orderScopeOr.push({ marketIds: riderMarketId });

            if (orderScopeOr.length) {
                const availableFilter = {
                    "deliveryAssignment.status": "broadcast",
                    $and: [
                        {
                            $or: [
                                { "deliveryAssignment.riderId": { $exists: false } },
                                { "deliveryAssignment.riderId": null }
                            ]
                        },
                        { $or: orderScopeOr },
                    ],
                };
                filters.push(availableFilter);
            }
        }

        const query = filters.length === 1 ? filters[0] : { $or: filters };

        // Get total count for pagination
        const total = await OrderModel.countDocuments(query);

        // Get paginated orders
        const orders = await OrderModel.find(query)
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .populate("delivery_address userId products.sellerId")
            .lean();

        const totalPages = Math.ceil(total / limit);

        return response.json({
            success: true,
            error: false,
            data: orders,
            orders,
            total,
            page,
            limit,
            totalPages
        });
    } catch (error) {
        return response.status(500).json({ success: false, error: true, message: error.message || error });
    }
};

export const getRiderStatsController = async (request, response) => {
    try {
        const riderId = request.userId;
        const riderObjId = mongoose.Types.ObjectId.isValid(String(riderId))
            ? new mongoose.Types.ObjectId(String(riderId))
            : null;
        const riderMatchIds = riderObjId ? [riderObjId, String(riderId)] : [String(riderId)];

        const now = new Date();
        const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        const sevenDaysAgo = getStartOfDaysAgo(7, now);
        const dayBuckets = buildLastNDaysBuckets(7, now);

        const rider = await UserModel.findById(riderId)
            .select("wallet riderProfile")
            .populate("riderProfile.marketId", "name city")
            .lean();

        const marketId = rider?.riderProfile?.marketId?._id || rider?.riderProfile?.marketId || null;
        const poolFilter = {
            "deliveryAssignment.status": "broadcast",
            ...(marketId ? { marketIds: marketId } : {}),
        };

        const [aggResult, activeOrders, availablePoolCount] = await Promise.all([
            OrderModel.aggregate([
                { $match: { "deliveryAssignment.riderId": { $in: riderMatchIds } } },
                {
                    $addFields: {
                        _assignStatus: { $toLower: { $ifNull: ["$deliveryAssignment.status", ""] } },
                        _deliveredAt: "$deliveryAssignment.deliveredAt",
                        _earning: { $ifNull: ["$deliveryAssignment.earningAmount", RIDER_DELIVERY_FEE] },
                    },
                },
                {
                    $facet: {
                        pending: [
                            { $match: { _assignStatus: { $in: ["assigned", "confirmed", "otp_sent"] } } },
                            { $count: "count" },
                        ],
                        today: [
                            {
                                $match: {
                                    _assignStatus: "delivered",
                                    _deliveredAt: { $gte: startOfToday },
                                },
                            },
                            {
                                $group: {
                                    _id: null,
                                    count: { $sum: 1 },
                                    earnings: { $sum: "$_earning" },
                                },
                            },
                        ],
                        totals: [
                            { $match: { _assignStatus: "delivered" } },
                            {
                                $group: {
                                    _id: null,
                                    deliveredCount: { $sum: 1 },
                                    totalEarnings: { $sum: "$_earning" },
                                },
                            },
                        ],
                        last7Days: [
                            {
                                $match: {
                                    _assignStatus: "delivered",
                                    _deliveredAt: { $gte: sevenDaysAgo },
                                },
                            },
                            {
                                $group: {
                                    _id: { $dateToString: { format: "%Y-%m-%d", date: "$_deliveredAt" } },
                                    Deliveries: { $sum: 1 },
                                    Earnings: { $sum: "$_earning" },
                                },
                            },
                            { $sort: { _id: 1 } },
                        ],
                    },
                },
            ]),
            OrderModel.find({
                "deliveryAssignment.riderId": { $in: riderMatchIds },
                "deliveryAssignment.status": { $in: ["assigned", "confirmed", "otp_sent"] },
            })
                .sort({ updatedAt: -1 })
                .limit(6)
                .populate("userId", "name mobile")
                .populate("delivery_address", "address_line1 city pincode mobile")
                .lean(),
            OrderModel.countDocuments(poolFilter),
        ]);

        const facet = aggResult?.[0] || {};
        const pending = Number(facet.pending?.[0]?.count || 0);
        const todayCount = Number(facet.today?.[0]?.count || 0);
        const todayEarnings = Math.round(Number(facet.today?.[0]?.earnings || 0));
        const aggTotals = facet.totals?.[0] || {};

        const last7Days = mergeDailySeries(dayBuckets, facet.last7Days || [], (bucket, row) => ({
            name: bucket.label,
            date: bucket.key,
            Deliveries: Number(row.Deliveries || 0),
            Earnings: Math.round(Number(row.Earnings || 0)),
        }));
        const weeklyEarnings = last7Days.reduce((s, d) => s + d.Earnings, 0);

        const stats = {
            totalDelivered: Math.max(Number(rider?.riderProfile?.totalDelivered || 0), Number(aggTotals.deliveredCount || 0)),
            totalEarnings: Math.max(Math.round(Number(rider?.riderProfile?.totalEarnings || 0)), Math.round(Number(aggTotals.totalEarnings || 0))),
            pending,
            today: todayCount,
            todayEarnings,
            weeklyEarnings,
            availableBalance: Number(rider?.wallet?.availableBalance || 0),
            availablePoolCount: Number(availablePoolCount || 0),
            isAvailable: rider?.riderProfile?.isAvailable !== false,
            marketName: rider?.riderProfile?.marketId?.name || "",
            marketCity: rider?.riderProfile?.marketId?.city || "",
        };

        return response.json({ success: true, error: false, stats, last7Days, activeOrders });
    } catch (error) {
        return response.status(500).json({ success: false, error: true, message: error.message || error });
    }
};

export const getRiderRecentDeliveriesController = async (request, response) => {
    try {
        const limit = parseInt(request.query.limit) || 20;
        const deliveries = await OrderModel.find({
            "deliveryAssignment.riderId": request.userId,
            "deliveryAssignment.status": "delivered"
        })
            .sort({ "deliveryAssignment.deliveredAt": -1 })
            .limit(limit)
            .select('_id deliveryAssignment.deliveredAt deliveryAssignment.earningAmount totalAmt')
            .lean();

        const formattedDeliveries = deliveries.map(d => ({
            orderId: d._id,
            deliveredAt: d.deliveryAssignment?.deliveredAt,
            riderEarning: d.deliveryAssignment?.earningAmount || RIDER_DELIVERY_FEE,
            amount: d.totalAmt
        }));

        return response.json({ success: true, error: false, deliveries: formattedDeliveries, data: formattedDeliveries });
    } catch (error) {
        return response.status(500).json({ success: false, error: true, message: error.message || error });
    }
};

export const confirmRiderOrderController = async (request, response) => {
    try {
        const rider = await UserModel.findById(request.userId).select("riderProfile.marketId").lean();
        const riderMarketId = rider?.riderProfile?.marketId;

        const sellerRoles = [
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
            "RESTAURANT_SELLER",
        ];
        let sellerIds = [];

        if (riderMarketId) {
            const marketSellers = await UserModel.find({
                role: { $in: sellerRoles },
                status: "Active",
                "storeProfile.marketId": riderMarketId,
            }).select("_id").lean();
            sellerIds = marketSellers.map((seller) => seller._id);
        }

        const searchConditions = [
            { "deliveryAssignment.riderId": request.userId, "deliveryAssignment.status": { $in: ["assigned", "broadcast"] } },
        ];
        const broadcastScopeOr = [];
        if (sellerIds.length) broadcastScopeOr.push({ "products.sellerId": { $in: sellerIds } });
        if (riderMarketId) broadcastScopeOr.push({ marketIds: riderMarketId });
        if (broadcastScopeOr.length) {
            searchConditions.push({ "deliveryAssignment.status": "broadcast", $or: broadcastScopeOr });
        }

        // First check if order exists and its current status
        const existingOrder = await OrderModel.findOne({ _id: request.params.id });

        if (!existingOrder) {
            return response.status(404).json({ success: false, error: true, message: "Order not found" });
        }

        // Check if order is already confirmed by another rider
        if (existingOrder.deliveryAssignment?.status === "confirmed" &&
            String(existingOrder.deliveryAssignment?.riderId) !== String(request.userId)) {
            return response.status(400).json({
                success: false,
                error: true,
                message: "This order has already been confirmed by another rider"
            });
        }

        // Check if order is already delivered
        if (existingOrder.deliveryAssignment?.status === "delivered") {
            return response.status(400).json({
                success: false,
                error: true,
                message: "This order has already been delivered"
            });
        }

        const earning = await calculateRiderEarning(existingOrder);

        const order = await OrderModel.findOneAndUpdate(
            {
                _id: request.params.id,
                $or: searchConditions,
            },
            {
                $set: {
                    "deliveryAssignment.riderId": request.userId,
                    "deliveryAssignment.status": "confirmed",
                    "deliveryAssignment.confirmedAt": new Date(),
                    "deliveryAssignment.deliveryEarning": earning.deliveryEarning,
                    "deliveryAssignment.pickupFee": earning.pickupFee,
                    "deliveryAssignment.earningAmount": earning.total,
                    order_status: "out for delivery",
                },
            },
            { new: true }
        );

        if (!order) {
            return response.status(404).json({ success: false, error: true, message: "Assigned or available order not found" });
        }

        return response.json({ success: true, error: false, message: "Order confirmed", data: order });
    } catch (error) {
        return response.status(500).json({ success: false, error: true, message: error.message || error });
    }
};

export const sendDeliveryOtpController = async (request, response) => {
    try {
        const order = await OrderModel.findOne({ _id: request.params.id, "deliveryAssignment.riderId": request.userId })
            .populate("userId", "name email phone")
            .populate("delivery_address", "mobile");
        
        console.log('🔍 [Delivery OTP] Order lookup:', {
            orderId: request.params.id,
            riderId: request.userId,
            orderFound: !!order
        });
        
        if (!order) {
            console.error('❌ [Delivery OTP] Order not found or not assigned to this rider');
            return response.status(404).json({ 
                success: false, 
                error: true, 
                message: "Assigned order not found. Please refresh and try again." 
            });
        }
        
        console.log('🔍 [Delivery OTP] Order details:', {
            orderId: order._id,
            deliveryStatus: order.deliveryAssignment?.status,
            hasDeliveryAddress: !!order.delivery_address,
            deliveryAddressMobile: order.delivery_address?.mobile,
            userPhone: order.userId?.phone,
            userEmail: order.userId?.email,
            deliveryAddressId: order.delivery_address?._id
        });
        
        // Get customer mobile from delivery address or user profile
        let customerMobile = order.delivery_address?.mobile;
        
        // Fallback to user's phone if delivery address mobile is not available
        if (!customerMobile && order.userId?.phone) {
            customerMobile = order.userId.phone;
            console.log('⚠️ [Delivery OTP] Using user phone as fallback:', customerMobile);
        }
        
        // Get customer email for backup delivery
        const customerEmail = order.userId?.email;
        const customerName = order.userId?.name || 'Customer';
        
        // Generate 6-digit OTP
        const otp = String(Math.floor(100000 + Math.random() * 900000));
        
        // Save OTP to order before sending
        order.deliveryAssignment.deliveryOtp = otp;
        order.deliveryAssignment.deliveryOtpExpires = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes
        order.deliveryAssignment.status = "otp_sent";
        
        await order.save();
        console.log('💾 [Delivery OTP] OTP saved to database:', otp);
        
        let smsSuccess = false;
        let emailSuccess = false;
        let errorMessages = [];
        
        // Try sending SMS first if mobile number exists
        if (customerMobile) {
            try {
                console.log(`📤 [Delivery OTP] Attempting to send OTP ${otp} via SMS to ${customerMobile}`);
                
                const smsSent = await sendFast2SMS(customerMobile, otp);
                
                if (smsSent) {
                    smsSuccess = true;
                    console.log('✅ [Delivery OTP] SMS sent successfully');
                } else {
                    throw new Error('SMS sending returned false');
                }
                
            } catch (smsError) {
                console.error('❌ [Delivery OTP] SMS sending failed:', {
                    error: smsError.message,
                    mobile: customerMobile
                });
                errorMessages.push(`SMS failed: ${smsError.message}`);
            }
        } else {
            console.log('⚠️ [Delivery OTP] No mobile number available, skipping SMS');
            errorMessages.push('No mobile number found');
        }
        
        // Try sending email as backup or primary method
        if (customerEmail && !smsSuccess) {
            try {
                console.log(`📤 [Delivery OTP] Attempting to send OTP ${otp} via Email to ${customerEmail}`);
                
                const emailHtml = getOtpEmailHtml({
                    customerName,
                    otp,
                    orderId: String(order._id).slice(-8).toUpperCase(),
                    trackingUrl: `${process.env.FRONTEND_URL || 'https://zeedaddy.in'}/track-order/${order._id}`,
                    supportUrl: `${process.env.FRONTEND_URL || 'https://zeedaddy.in'}/support`,
                    customerEmail
                });
                
                const emailSent = await sendEmailFun({
                    sendTo: customerEmail,
                    subject: `🚚 Your Delivery OTP - Order #${String(order._id).slice(-8).toUpperCase()} | Zeedaddy`,
                    text: `Your delivery OTP is: ${otp}. Valid for 10 minutes. Please share this OTP with your delivery partner to confirm delivery. - Zeedaddy`,
                    html: emailHtml
                });
                
                if (emailSent) {
                    emailSuccess = true;
                    console.log('✅ [Delivery OTP] Email sent successfully');
                } else {
                    throw new Error('Email sending returned false');
                }
                
            } catch (emailError) {
                console.error('❌ [Delivery OTP] Email sending failed:', {
                    error: emailError.message,
                    email: customerEmail
                });
                errorMessages.push(`Email failed: ${emailError.message}`);
            }
        }
        
        // Determine response based on success
        if (smsSuccess || emailSuccess) {
            let successMessage = 'Delivery OTP sent successfully';
            
            if (smsSuccess && emailSuccess) {
                successMessage = `OTP sent via SMS (ending ...${String(customerMobile).slice(-4)}) and Email`;
            } else if (smsSuccess) {
                successMessage = `OTP sent via SMS to number ending with ${String(customerMobile).slice(-4)}`;
            } else if (emailSuccess) {
                successMessage = `OTP sent via Email to ${customerEmail} (SMS unavailable)`;
            }
            
            return response.json({ 
                success: true, 
                error: false, 
                message: successMessage,
                deliveryMethod: smsSuccess ? 'SMS' : 'EMAIL'
            });
            
        } else {
            // Both SMS and Email failed - rollback
            console.error('❌ [Delivery OTP] All delivery methods failed:', errorMessages);
            
            order.deliveryAssignment.deliveryOtp = "";
            order.deliveryAssignment.deliveryOtpExpires = null;
            order.deliveryAssignment.status = "confirmed";
            await order.save();
            
            console.log('🔄 [Delivery OTP] Rolled back order status to "confirmed"');
            
            return response.status(500).json({ 
                success: false, 
                error: true, 
                message: `Failed to send OTP. ${errorMessages.join('; ')}. Please ensure customer has valid contact details or try again later.` 
            });
        }
        
    } catch (error) {
        console.error('❌ [Delivery OTP] Controller error:', {
            message: error.message,
            stack: error.stack,
            orderId: request.params.id,
            riderId: request.userId
        });
        
        return response.status(500).json({ 
            success: false, 
            error: true, 
            message: `Server error: ${error.message || 'Unknown error occurred'}` 
        });
    }
};


export const deliverRiderOrderController = async (request, response) => {
    try {
        const otp = String(request.body?.otp || "").trim();
        const order = await OrderModel.findOne({ _id: request.params.id, "deliveryAssignment.riderId": request.userId });
        if (!order) return response.status(404).json({ success: false, error: true, message: "Assigned order not found" });
        if (!otp || otp !== order.deliveryAssignment.deliveryOtp || new Date(order.deliveryAssignment.deliveryOtpExpires || 0) < new Date()) {
            return response.status(400).json({ success: false, error: true, message: "Invalid or expired delivery OTP" });
        }
        order.deliveryAssignment.status = "delivered";
        order.deliveryAssignment.deliveredAt = new Date();
        order.order_status = "delivered";

        if (!order.deliveryAssignment.earningCredited) {
            const amount = Number(order.deliveryAssignment.earningAmount || RIDER_DELIVERY_FEE);
            console.log(`💰 Crediting ${amount} to rider ${request.userId} for order ${order._id}`);

            const updatedUser = await UserModel.findByIdAndUpdate(
                request.userId,
                {
                    $inc: {
                        "wallet.availableBalance": amount,
                        "riderProfile.totalDelivered": 1,
                        "riderProfile.totalEarnings": amount,
                    },
                    $push: {
                        walletTransactions: {
                            type: "RIDER_EARNING",
                            amount,
                            status: "APPROVED",
                            note: `Delivery earning for order ${order._id}`,
                            createdAt: new Date()
                        }
                    },
                },
                { new: true } // Return updated document
            );

            order.deliveryAssignment.earningCredited = true;
            console.log(`✅ Wallet updated! New balance: ₹${updatedUser?.wallet?.availableBalance || 0}`);
        }
        await order.save();
        await applySellerCommission(order);

        // Fetch updated rider data to return in response
        const riderData = await UserModel.findById(request.userId).select('wallet riderProfile');

        return response.json({
            success: true,
            error: false,
            message: `Order delivered successfully! ₹${order.deliveryAssignment.earningAmount || RIDER_DELIVERY_FEE} credited to your wallet.`,
            data: order,
            wallet: riderData?.wallet,
            riderProfile: riderData?.riderProfile
        });
    } catch (error) {
        return response.status(500).json({ success: false, error: true, message: error.message || error });
    }
};

export const cancelRiderOrderController = async (request, response) => {
    try {
        const order = await OrderModel.findOne({
            _id: request.params.id,
            "deliveryAssignment.riderId": request.userId
        });

        if (!order) {
            return response.status(404).json({ success: false, error: true, message: "Assigned order not found" });
        }

        // Only allow cancellation if order is not yet delivered
        if (order.deliveryAssignment.status === "delivered") {
            return response.status(400).json({ success: false, error: true, message: "Cannot cancel a delivered order" });
        }

        // Update order status and reset delivery assignment
        order.order_status = "cancelled";
        order.deliveryAssignment = {
            riderId: null,
            assignedBy: null,
            assignedAt: null,
            confirmedAt: null,
            deliveredAt: null,
            deliveryOtp: "",
            deliveryOtpExpires: null,
            earningAmount: 20,
            earningCredited: false,
            status: "unassigned"
        };

        await order.save();

        return response.json({
            success: true,
            error: false,
            message: "Order cancelled successfully and removed from your assignments",
            data: order
        });
    } catch (error) {
        return response.status(500).json({ success: false, error: true, message: error.message || error });
    }
};

export const payRiderWalletController = async (request, response) => {
    try {
        const { riderId, amount, note = "Rider wallet payout" } = request.body || {};
        const payout = Number(amount || 0);
        if (!riderId || payout <= 0) return response.status(400).json({ success: false, error: true, message: "Select rider and valid amount" });
        const admin = await UserModel.findById(request.userId);
        const rider = await UserModel.findOne({ _id: riderId, role: "DELIVERY_RIDER" });
        if (!rider) return response.status(404).json({ success: false, error: true, message: "Rider not found" });
        if (Number(admin.wallet?.availableBalance || 0) < payout) return response.status(400).json({ success: false, error: true, message: "Admin wallet balance is low" });
        if (Number(rider.wallet?.availableBalance || 0) < payout) return response.status(400).json({ success: false, error: true, message: "Rider wallet balance is low" });

        admin.wallet.availableBalance -= payout;
        admin.wallet.totalWithdrawn = Number(admin.wallet.totalWithdrawn || 0) + payout;
        admin.walletTransactions.push({ type: "ADMIN_TRANSFER", amount: payout, status: "APPROVED", note, createdBy: request.userId, approvedBy: request.userId });
        rider.wallet.availableBalance -= payout;
        rider.wallet.totalWithdrawn = Number(rider.wallet.totalWithdrawn || 0) + payout;
        rider.walletTransactions.push({ type: "RIDER_PAYOUT", amount: payout, status: "APPROVED", note, createdBy: request.userId, approvedBy: request.userId });
        await Promise.all([admin.save(), rider.save()]);
        return response.json({ success: true, error: false, message: "Rider payout recorded", data: { riderBalance: rider.wallet.availableBalance, adminBalance: admin.wallet.availableBalance } });
    } catch (error) {
        return response.status(500).json({ success: false, error: true, message: error.message || error });
    }
};


// User Cancel Order Controller
export const cancelUserOrderController = async (request, response) => {
    try {
        const orderId = request.params.id;
        const userId = request.userId;

        // Find order and verify it belongs to the user
        const order = await OrderModel.findById(orderId);

        if (!order || String(order.userId) !== String(userId)) {
            return response.status(404).json({
                success: false,
                error: true,
                message: "Order not found or you don't have permission to cancel this order"
            });
        }

        const currentStatus = normalizeOrderStatus(order.order_status);

        // Only allow cancellation if order status is "pending"
        if (currentStatus !== "pending") {
            return response.status(400).json({
                success: false,
                error: true,
                message: `Cannot cancel order. Order is already ${currentStatus}`
            });
        }

        // Update order status to cancelled
        order.order_status = "cancelled";
        await order.save();

        // Restore product inventory for cancelled order
        if (order.products && order.products.length > 0) {
            for (const item of order.products) {
                if (item.productId) {
                    // Check if it's a regular product
                    const product = await ProductModel.findById(item.productId);
                    if (product) {
                        product.countInStock = (product.countInStock || 0) + (item.quantity || 0);
                        await product.save();
                        continue;
                    }

                    // Check if it's a grocery product
                    const groceryProduct = await GroceryProduct.findById(item.productId);
                    if (groceryProduct) {
                        groceryProduct.stock = (groceryProduct.stock || 0) + (item.quantity || 0);
                        await groceryProduct.save();
                        continue;
                    }

                    // Check if it's a restaurant item
                    const restaurantItem = await RestaurantItem.findById(item.productId);
                    if (restaurantItem) {
                        restaurantItem.stock = (restaurantItem.stock || 0) + (item.quantity || 0);
                        await restaurantItem.save();
                    }
                }
            }
        }

        return response.json({
            success: true,
            error: false,
            message: "Order cancelled successfully",
            data: order
        });
    } catch (error) {
        return response.status(500).json({
            success: false,
            error: true,
            message: error.message || error
        });
    }
};
