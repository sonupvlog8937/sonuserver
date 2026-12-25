import { Router } from 'express'
import {addReview, approveWalletRequest, authWithGoogle, authWithPhoneController, changePasswordController, createSellerByAdminController, createWalletRequest, deleteMultiple, deleteUser, forgotPasswordController, getAllReviews, getAllUsers, getCommissionOverview, getWalletSellersController, getReviews, getSellerStoreProfile, loginUserController, sendPhoneLoginOtpController, verifyPhoneLoginOtpController, completePhoneLoginController, sendRegisterPhoneOtpController, verifyRegisterPhoneOtpController, logoutController, refreshToken, registerUserController, removeImageFromCloudinary, resetpassword, resendOtpController, updateUserAccessByAdminController, updateUserDetails, updateOwnPassword, upsertSellerStoreProfile, userAvatarController, userDetails, verifyEmailController, verifyForgotPasswordOtp, registerSellerController, deleteMyAccount, sendLoginOtpController, verifyLoginOtpController, sendRegisterOtpController, verifyRegisterOtpController} from '../controllers/user.controller.js';
import {
  getQuickCommerceOutlet,
  updateQuickCommerceOutlet,
  getQuickCommerceDashboard,
} from '../controllers/quickCommerceSeller.controller.js';
import upload from '../middlewares/multer.js';
import auth from '../middlewares/auth.js';
import optionalAuth from '../middlewares/optionalAuth.js';
import authorizeRole from '../middlewares/authorizeRole.js';
import { toggleReviewLike } from '../controllers/product.controller.js';

// Seller role constants for authorization
const ALL_SELLER_ROLES = ['SELLER', 'MARKET_SELLER', 'GROCERY_SELLER', 'RESTAURANT_SELLER', 'FASHION_SELLER', 'ELECTRONICS_SELLER', 'MEDICAL_SELLER', 'BEAUTY_SELLER', 'HOME_KITCHEN_SELLER', 'GIFTS_TOYS_SELLER', 'BOOKS_STATIONERY_SELLER', 'JEWELLERY_SELLER', 'HARDWARE_SELLER', 'AUTOMOBILE_SELLER'];

// GoMarket shop sellers (all except restaurant - they have different menu structure)
const GO_MARKET_SHOP_SELLERS = ['GROCERY_SELLER', 'FASHION_SELLER', 'ELECTRONICS_SELLER', 'MEDICAL_SELLER', 'BEAUTY_SELLER', 'HOME_KITCHEN_SELLER', 'GIFTS_TOYS_SELLER', 'BOOKS_STATIONERY_SELLER', 'JEWELLERY_SELLER', 'HARDWARE_SELLER', 'AUTOMOBILE_SELLER'];

// All GoMarket sellers (shops + restaurant)
const ALL_GO_MARKET_SELLERS = [...GO_MARKET_SHOP_SELLERS, 'RESTAURANT_SELLER'];

const userRouter = Router()
userRouter.post('/register',registerUserController)
userRouter.post('/verify-email', verifyEmailController)
userRouter.post('/resend-otp',resendOtpController)
userRouter.post('/login',loginUserController)

// OTP-based Email Login/Register
userRouter.post('/send-login-otp', sendLoginOtpController)
userRouter.post('/verify-login-otp', verifyLoginOtpController)
userRouter.post('/send-register-otp', sendRegisterOtpController)
userRouter.post('/verify-register-otp', verifyRegisterOtpController)

userRouter.post('/login-phone-otp/send',sendPhoneLoginOtpController)
userRouter.post('/login-phone-otp/verify',verifyPhoneLoginOtpController)
userRouter.post('/login-phone-otp/complete',completePhoneLoginController)
userRouter.post('/register-phone-otp/send',sendRegisterPhoneOtpController)
userRouter.post('/register-phone-otp/verify',verifyRegisterPhoneOtpController)
userRouter.post('/authWithGoogle',authWithGoogle)
userRouter.post('/auth-with-phone', authWithPhoneController)
userRouter.get('/logout',auth,logoutController);
userRouter.put('/user-avatar',auth,upload.single('avatar'),userAvatarController);
userRouter.delete('/deteleImage',auth,removeImageFromCloudinary);
userRouter.put('/:id',auth,updateUserDetails);
userRouter.post('/profile/change-password',auth,updateOwnPassword);
userRouter.post('/forgot-password',forgotPasswordController)
userRouter.post('/verify-forgot-password-otp',verifyForgotPasswordOtp)
userRouter.post('/verify-otp',verifyForgotPasswordOtp)
userRouter.post('/reset-password',resetpassword)
userRouter.post('/forgot-password/change-password',changePasswordController)
userRouter.post('/refresh-token',refreshToken)
userRouter.get('/user-details',auth,userDetails);
userRouter.delete('/delete-account',auth,deleteMyAccount);
userRouter.post('/create-seller',auth,authorizeRole('ADMIN'),createSellerByAdminController);
userRouter.put('/admin/user-access',auth,authorizeRole('ADMIN'),updateUserAccessByAdminController);
userRouter.post('/addReview',auth,addReview);
userRouter.get('/getReviews',optionalAuth,getReviews);
userRouter.post('/reviews/:id/like',auth,toggleReviewLike);
userRouter.get('/getAllReviews',auth,authorizeRole('ADMIN',...ALL_SELLER_ROLES),getAllReviews);
userRouter.get('/getAllUsers',auth,authorizeRole('ADMIN','VICE_ADMIN'),getAllUsers);
userRouter.delete('/deleteMultiple',auth,authorizeRole('ADMIN'),deleteMultiple);
userRouter.delete('/deleteUser/:id',auth,authorizeRole('ADMIN'),deleteUser);

userRouter.put('/seller/store-profile',auth,authorizeRole(...ALL_SELLER_ROLES,'USER'),upsertSellerStoreProfile);
userRouter.get('/seller/store-profile',auth,authorizeRole(...ALL_SELLER_ROLES,'USER'),getSellerStoreProfile);
userRouter.get('/seller/store-profile/:sellerId',getSellerStoreProfile);
userRouter.get('/seller/quick-commerce/outlet', auth, authorizeRole(...ALL_GO_MARKET_SELLERS), getQuickCommerceOutlet);
userRouter.put('/seller/quick-commerce/outlet', auth, authorizeRole(...ALL_GO_MARKET_SELLERS), updateQuickCommerceOutlet);
userRouter.get('/seller/quick-commerce/dashboard', auth, authorizeRole(...ALL_GO_MARKET_SELLERS), getQuickCommerceDashboard);
userRouter.get('/wallet/overview',auth,authorizeRole('ADMIN',...ALL_SELLER_ROLES,'DELIVERY_RIDER'),getCommissionOverview);
userRouter.get('/seller/commission',auth,authorizeRole(...ALL_SELLER_ROLES),getCommissionOverview);
userRouter.post('/wallet/request',auth,authorizeRole(...ALL_SELLER_ROLES),createWalletRequest);
userRouter.put('/wallet/request/approve',auth,authorizeRole('ADMIN'),approveWalletRequest);
userRouter.get('/wallet/sellers',auth,authorizeRole('ADMIN'),getWalletSellersController);
userRouter.post('/register-seller', registerSellerController);

export default userRouter