import mongoose from "mongoose";

const commissionConfigSchema = new mongoose.Schema(
  {
    key: {
      type: String,
      required: true,
      unique: true,
      index: true,
      default: "default",
    },
    defaultRate: {
      type: Number,
      default: 20,
      min: 0,
      max: 100,
    },
    roleRates: {
      type: Map,
      of: { type: Number, min: 0, max: 100 },
      default: {},
    },
    goMarketCategoryRates: {
      type: Map,
      of: { type: Number, min: 0, max: 100 },
      default: {},
    },
    goMarketSubCategoryRates: {
      type: Map,
      of: { type: Number, min: 0, max: 100 },
      default: {},
    },
    goMarketSubSubCategoryRates: {
      type: Map,
      of: { type: Number, min: 0, max: 100 },
      default: {},
    },
    standardCategoryRates: {
      type: Map,
      of: { type: Number, min: 0, max: 100 },
      default: {},
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
  },
  { timestamps: true }
);

export default mongoose.model("CommissionConfig", commissionConfigSchema);
