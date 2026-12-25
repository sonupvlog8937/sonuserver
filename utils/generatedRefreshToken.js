import UserModel from "../models/user.model.js"
import jwt from 'jsonwebtoken'

const MAX_ACTIVE_REFRESH_TOKENS = 5;

const genertedRefreshToken = async (userId, previousRefreshToken = null) => {
    const token = await jwt.sign(
        { id: userId },
        process.env.SECRET_KEY_REFRESH_TOKEN,
        { expiresIn: '365d' }
    )

    const existingUser = await UserModel.findById(userId)
        .select('refresh_token refresh_tokens')
        .lean();

    const existingList = Array.isArray(existingUser?.refresh_tokens)
        ? existingUser.refresh_tokens
        : [];
    const merged = existingUser?.refresh_token
        ? [...existingList, existingUser.refresh_token]
        : [...existingList];

    const filtered = merged.filter(
        (t) => typeof t === 'string' && t && t !== previousRefreshToken && t !== token
    );
    const uniqueTokens = Array.from(new Set(filtered));
    const trimmedTokens = [...uniqueTokens, token].slice(-MAX_ACTIVE_REFRESH_TOKENS);

    await UserModel.updateOne(
        { _id: userId },
        {
            refresh_token: token,
            refresh_tokens: trimmedTokens,
        }
    )

    return token
}

export default genertedRefreshToken