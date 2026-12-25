import jwt from 'jsonwebtoken';
import UserModel from '../models/user.model.js';

const normalizeToken = (value) => {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed === 'null' || trimmed === 'undefined') return '';
  return trimmed;
};

const extractAccessToken = (request) => {
  const authHeader = request?.headers?.authorization;
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    const bearerToken = normalizeToken(authHeader.slice(7));
    if (bearerToken) return bearerToken;
  }

  const cookieToken = normalizeToken(request?.cookies?.accessToken);
  if (cookieToken) return cookieToken;

  return '';
};

const optionalAuth = async (request, response, next) => {
  try {
    const token = extractAccessToken(request);
    if (!token) return next();

    const decode = jwt.verify(token, process.env.SECRET_KEY_ACCESS_TOKEN);
    if (!decode?.id) return next();

    const user = await UserModel.findById(decode.id).select('role status email');
    if (user && user.status === 'Active') {
      request.userId = decode.id;
      request.currentUser = user;
    }
  } catch (error) {
    // Public Go Market endpoints should continue to work without auth.
  }
  return next();
};

export default optionalAuth;
