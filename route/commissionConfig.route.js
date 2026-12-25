import express from "express";
import auth from "../middlewares/auth.js";
import authorizeRole from "../middlewares/authorizeRole.js";
import {
  getCommissionConfig,
  updateCommissionConfig,
} from "../controllers/commissionConfig.controller.js";

const router = express.Router();

router.use(auth, authorizeRole("ADMIN"));

router.get("/", getCommissionConfig);
router.put("/", updateCommissionConfig);

export default router;
