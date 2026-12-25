import mongoose from "mongoose";

const userSchema = mongoose.Schema({
    name: {
        type: String,
        default: ""
    },
    email: {
        type: String,
        required: [true, "Provide email"],
        unique: true
    },
    username: {
        type: String,
        trim: true,
        lowercase: true,
        default: undefined
    },
    password_reset_verified_until: {
        type: Date,
        default: null
    },
    password: {
        type: String,
        required: [true, "Provide password"]
    },
    avatar: {
        type: String,
        default: ""
    },
    mobile: {
        type: Number,
        default: null
    },
    verify_email: {
        type: Boolean,
        default: false
    },
    access_token: {
        type: String,
        default: ''
    },
    refresh_token: {
        type: String,
        default: ''
    },
    refresh_tokens: {
        type: [String],
        default: []
    },
    last_login_date: {
        type: Date,
        default: ""
    },
    status: {
        type: String,
        enum: ["Active", "Inactive", "Suspended", "Pending"],
        default: "Active"
    },
    address_details: [
        {
            type: mongoose.Schema.ObjectId,
            ref: 'address'
        }
    ],
    orderHistory: [
        {
            type: mongoose.Schema.ObjectId,
            ref: 'order'
        }
    ],
    otp:{
        type:String
    },
    otpExpires:{
        type:Date
    },
    phone_login_otp: {
        type: String,
        default: null
    },
    phone_login_otp_expires: {
        type: Date,
        default: null
    },
    // OTP Rate Limiting - Track attempts and suspension
    otp_attempts: {
        type: Number,
        default: 0
    },
    otp_attempts_reset_at: {
        type: Date,
        default: null
    },
    otp_suspended_until: {
        type: Date,
        default: null
    },
    login_otp: {
        type: String,
        default: null
    },
    login_otp_expires: {
        type: Date,
        default: null
    },
    register_otp: {
        type: String,
        default: null
    },
    register_otp_expires: {
        type: Date,
        default: null
    },
    role: {
        type: String,
        enum: ['ADMIN', 'VICE_ADMIN', 'USER', 'SELLER', 'MARKET_SELLER', 'GROCERY_SELLER', 'RESTAURANT_SELLER', 'FASHION_SELLER', 'ELECTRONICS_SELLER', 'MEDICAL_SELLER', 'BEAUTY_SELLER', 'HOME_KITCHEN_SELLER', 'GIFTS_TOYS_SELLER', 'BOOKS_STATIONERY_SELLER', 'JEWELLERY_SELLER', 'HARDWARE_SELLER', 'AUTOMOBILE_SELLER', 'DELIVERY_RIDER'],
        default: "USER"
    },
    signUpWithGoogle:{
        type:Boolean,
        default:false
    },
    firebaseUid: {
        type: String,
        default: "",
        index: true
    },
    storeProfile: {
        storeName:    { type: String, default: "" },
        description:  { type: String, default: "" },
        image:        { type: String, default: "" },
        location:     { type: String, default: "" },
        contactNo:    { type: String, default: "" },
        moreInfo:     { type: String, default: "" },
        category:     { type: String, default: "" },
        returnPolicy: { type: String, default: "" },
        shippingTime: { type: String, default: "" },
        openHours:    { type: String, default: "" },
        supportEmail: { type: String, default: "" },
        marketId:     { type: mongoose.Schema.ObjectId, ref: 'Market', default: null },
        goMarketOwnerId: { type: mongoose.Schema.ObjectId, ref: 'ShopOwner', default: null },
        storeStatus:  { type: String, enum: ["open", "closed"], default: "open" },
    },
    bankDetails: {
        accountHolderName: { type: String, default: "" },
        bankName: { type: String, default: "" },
        accountNumber: { type: String, default: "" },
        ifscCode: { type: String, default: "" }
    },
    wallet: {
        availableBalance: { type: Number, default: 0 },
        pendingCommission: { type: Number, default: 0 },
        totalCommissionPaid: { type: Number, default: 0 },
        totalDeposited: { type: Number, default: 0 },
        totalWithdrawn: { type: Number, default: 0 }
    },
    walletTransactions: [
        {
            type: {
                type: String,
                enum: ["COMMISSION", "DEPOSIT", "WITHDRAW", "RIDER_EARNING", "RIDER_PAYOUT", "ADMIN_TRANSFER"],
                required: true
            },
            amount: { type: Number, required: true },
            status: {
                type: String,
                enum: ["PENDING", "APPROVED", "REJECTED"],
                default: "PENDING"
            },
            note: { type: String, default: "" },
            referenceId: { type: String, default: "" },
            createdBy: { type: mongoose.Schema.ObjectId, ref: 'User', default: null },
            approvedBy: { type: mongoose.Schema.ObjectId, ref: 'User', default: null },
            createdAt: { type: Date, default: Date.now }
        }
    ],
    preferredMarketId: {
        type: mongoose.Schema.ObjectId,
        ref: 'Market',
        default: null
         },
    // MARKET_SELLER: single market this seller manages (orders, riders, coupons, reviews scoped to it)
    sellerMarketId: {
        type: mongoose.Schema.ObjectId,
        ref: 'Market',
        default: null
    },
    goMarketLocation: {
        type: {
            type: String,
            default: "Point"
        },
        coordinates: {
            type: [Number],
            default: [0, 0]
        },
        address: {
            type: String,
            default: ""
        },
        // How the pin was chosen: "gps" (current location), "manual" (map pick/search) or "saved"
        source: {
            type: String,
            default: ""
        },
        accuracy: {
            type: Number,
            default: null
        },
        updatedAt: {
            type: Date,
            default: null
        }
    },
    riderProfile: {
        marketId: { type: mongoose.Schema.ObjectId, ref: 'Market', default: null },
        drivingLicense: { type: String, default: "" },
        isAvailable: { type: Boolean, default: true },
        totalDelivered: { type: Number, default: 0 },
        totalEarnings: { type: Number, default: 0 }
    }
},
    { timestamps: true }
)


userSchema.index(
    { username: 1 },
    { unique: true, partialFilterExpression: { username: { $type: "string", $gt: "" } } }
);

const UserModel = mongoose.model("User",userSchema);

export default UserModel