import jwt from 'jsonwebtoken'

const generatedAccessToken = async (userId) => {
    const token = await jwt.sign(
        { id: userId },
        process.env.SECRET_KEY_ACCESS_TOKEN,
        { expiresIn: '365d' }
    )

    return token
}

export default generatedAccessToken