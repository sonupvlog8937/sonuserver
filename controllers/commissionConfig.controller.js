import mongoose from "mongoose";
import CommissionConfig from "../models/commissionConfig.model.js";
import GoMarketCategory from "../models/goMarketCategory.model.js";
import GoMarketSubCategory from "../models/goMarketSubCategory.model.js";
import GoMarketSubSubCategory from "../models/goMarketSubSubCategory.model.js";
import CategoryModel from "../models/category.modal.js";
import {
  DEFAULT_COMMISSION_RATE,
  GO_MARKET_TYPES,
  COMMISSION_SELLER_ROLES,
  VALID_COMMISSION_ROLES,
  normalizeCommissionConfig,
  sanitizeRateMapInput,
} from "../utils/commissionResolver.js";

const getOrCreateConfigDoc = () =>
  CommissionConfig.findOneAndUpdate(
    { key: "default" },
    { $setOnInsert: { key: "default", defaultRate: DEFAULT_COMMISSION_RATE } },
    { new: true, upsert: true, runValidators: true }
  )
    .populate("updatedBy", "name email")
    .lean();

const buildStandardCategoryCatalog = (rawCategories = []) => {
  const byId = new Map(rawCategories.map((cat) => [String(cat._id), cat]));

  const resolveChain = (cat) => {
    const chain = [];
    const visited = new Set();
    let current = cat;
    while (current && !visited.has(String(current._id))) {
      visited.add(String(current._id));
      chain.unshift(current);
      if (!current.parentId) break;
      current = byId.get(String(current.parentId)) || null;
    }
    return chain;
  };

  return rawCategories
    .map((cat) => {
      const chain = resolveChain(cat);
      const level = Math.min(Math.max(chain.length, 1), 3);
      const rootId = chain[0] ? String(chain[0]._id) : String(cat._id);
      const subId = chain.length >= 2 ? String(chain[1]._id) : null;
      const parentId = cat.parentId ? String(cat.parentId) : null;
      const breadcrumb = chain.map((node) => node.name).join(" › ");

      return {
        _id: String(cat._id),
        name: cat.name,
        level,
        rootId,
        subId,
        parentId,
        parentCatName: cat.parentCatName || (chain.length >= 2 ? chain[chain.length - 2].name : ""),
        breadcrumb,
        image: Array.isArray(cat.images) && cat.images[0] ? cat.images[0] : "",
      };
    })
    .sort((a, b) => a.breadcrumb.localeCompare(b.breadcrumb));
};

export const getCommissionConfig = async (_req, res) => {
  try {
    const [
      configDoc,
      rawGoMarketCategories,
      rawGoMarketSubCategories,
      rawGoMarketSubSubCategories,
      rawStandardCategories,
    ] = await Promise.all([
      getOrCreateConfigDoc(),
      GoMarketCategory.find({}).select("_id name type status image").sort({ type: 1, name: 1 }).lean(),
      GoMarketSubCategory.find({}).select("_id name type categoryId parentId status image").sort({ type: 1, name: 1 }).lean(),
      GoMarketSubSubCategory.find({}).select("_id name type categoryId subCategoryId status image").sort({ type: 1, name: 1 }).lean(),
      CategoryModel.find({}).select("_id name parentId parentCatName images").sort({ name: 1 }).lean(),
    ]);

    const gmCatNameMap = new Map(rawGoMarketCategories.map((c) => [String(c._id), c.name]));
    const gmSubNameMap = new Map(rawGoMarketSubCategories.map((s) => [String(s._id), s.name]));

    const goMarketCategories = rawGoMarketCategories.map((c) => ({
      _id: String(c._id),
      name: c.name,
      type: c.type,
      status: c.status || "active",
      image: c.image || "",
    }));

    const goMarketSubCategories = rawGoMarketSubCategories.map((s) => ({
      _id: String(s._id),
      name: s.name,
      type: s.type,
      categoryId: s.categoryId ? String(s.categoryId) : null,
      parentId: s.parentId ? String(s.parentId) : null,
      categoryName: s.categoryId ? gmCatNameMap.get(String(s.categoryId)) || "" : "",
      status: s.status || "active",
      image: s.image || "",
    }));

    const goMarketSubSubCategories = rawGoMarketSubSubCategories.map((ss) => ({
      _id: String(ss._id),
      name: ss.name,
      type: ss.type,
      categoryId: ss.categoryId ? String(ss.categoryId) : null,
      subCategoryId: ss.subCategoryId ? String(ss.subCategoryId) : null,
      categoryName: ss.categoryId ? gmCatNameMap.get(String(ss.categoryId)) || "" : "",
      subCategoryName: ss.subCategoryId ? gmSubNameMap.get(String(ss.subCategoryId)) || "" : "",
      status: ss.status || "active",
      image: ss.image || "",
    }));

    const standardCategories = buildStandardCategoryCatalog(rawStandardCategories);

    return res.json({
      error: false,
      success: true,
      data: {
        config: normalizeCommissionConfig(configDoc),
        catalog: {
          roles: COMMISSION_SELLER_ROLES,
          goMarketTypes: GO_MARKET_TYPES,
          goMarketCategories,
          goMarketSubCategories,
          goMarketSubSubCategories,
          standardCategories,
        },
      },
    });
  } catch (error) {
    console.error("❌ Error fetching commission config:", error);
    return res.status(500).json({
      error: true,
      success: false,
      message: error.message || "Failed to load commission configuration",
    });
  }
};

export const updateCommissionConfig = async (req, res) => {
  try {
    const body = req.body || {};
    const existing = await CommissionConfig.findOne({ key: "default" }).select("defaultRate").lean();

    let defaultRate =
      existing?.defaultRate !== undefined && existing?.defaultRate !== null
        ? Number(existing.defaultRate)
        : DEFAULT_COMMISSION_RATE;

    if (body.defaultRate !== undefined && body.defaultRate !== null && String(body.defaultRate).trim() !== "") {
      const parsed = Number(body.defaultRate);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
        return res.status(400).json({
          error: true,
          success: false,
          message: "Default commission rate must be a number between 0 and 100",
        });
      }
      defaultRate = Number(parsed.toFixed(2));
    }

    const isValidObjectId = (key) => mongoose.Types.ObjectId.isValid(key);

    const roleRates = sanitizeRateMapInput(body.roleRates, {
      allowedKeys: VALID_COMMISSION_ROLES,
      fieldName: "roleRates",
    });
    const goMarketCategoryRates = sanitizeRateMapInput(body.goMarketCategoryRates, {
      requireValidKey: isValidObjectId,
      fieldName: "goMarketCategoryRates",
    });
    const goMarketSubCategoryRates = sanitizeRateMapInput(body.goMarketSubCategoryRates, {
      requireValidKey: isValidObjectId,
      fieldName: "goMarketSubCategoryRates",
    });
    const goMarketSubSubCategoryRates = sanitizeRateMapInput(body.goMarketSubSubCategoryRates, {
      requireValidKey: isValidObjectId,
      fieldName: "goMarketSubSubCategoryRates",
    });
    const standardCategoryRates = sanitizeRateMapInput(body.standardCategoryRates, {
      requireValidKey: isValidObjectId,
      fieldName: "standardCategoryRates",
    });

    const updated = await CommissionConfig.findOneAndUpdate(
      { key: "default" },
      {
        $set: {
          defaultRate,
          roleRates,
          goMarketCategoryRates,
          goMarketSubCategoryRates,
          goMarketSubSubCategoryRates,
          standardCategoryRates,
          updatedBy: req.userId || null,
        },
        $setOnInsert: { key: "default" },
      },
      { new: true, upsert: true, runValidators: true }
    )
      .populate("updatedBy", "name email")
      .lean();

    return res.json({
      error: false,
      success: true,
      message: "Commission configuration saved successfully",
      data: normalizeCommissionConfig(updated),
    });
  } catch (error) {
    console.error("❌ Error updating commission config:", error);
    return res.status(400).json({
      error: true,
      success: false,
      message: error.message || "Invalid commission configuration",
    });
  }
};
