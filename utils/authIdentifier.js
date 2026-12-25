const escapeRegex = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const normalizeEmail = (value) =>
  String(value || '').trim().toLowerCase();

export const normalizeUsername = (value) =>
  String(value || '').trim().replace(/^@+/, '').toLowerCase();

export const validateUsername = (value) => {
  const username = normalizeUsername(value);
  if (!username) {
    return { valid: false, username: '', error: 'Username is required' };
  }
  if (username.includes('@')) {
    return { valid: false, username, error: 'Username cannot contain "@"' };
  }
  if (username.length < 3 || username.length > 30) {
    return { valid: false, username, error: 'Username must be 3 to 30 characters long' };
  }
  if (!/^[a-z0-9._-]+$/.test(username)) {
    return {
      valid: false,
      username,
      error: 'Username can only contain letters, numbers, dots (.), underscores (_), and hyphens (-)',
    };
  }
  return { valid: true, username };
};

export const parseIdentifier = (body = {}) => {
  const rawValue =
    typeof body === 'string'
      ? body
      : body?.identifier ?? body?.email ?? body?.username ?? '';
  const raw = String(rawValue || '').trim();
  const normalized = raw.toLowerCase();
  const isEmail = normalized.includes('@');
  return { raw, normalized, isEmail };
};

export const buildIdentifierQuery = (identifierOrBody) => {
  const { normalized, isEmail } = parseIdentifier(identifierOrBody);
  if (!normalized) return null;
  if (isEmail) {
    return { email: { $regex: `^${escapeRegex(normalized)}$`, $options: 'i' } };
  }
  return { username: normalizeUsername(normalized) };
};

export const maskEmailAddress = (email) => {
  const clean = normalizeEmail(email);
  if (!clean || !clean.includes('@')) return '';
  const [local, domain] = clean.split('@');
  if (!local || !domain) return clean;
  const visible = local.slice(0, Math.min(2, local.length));
  const stars = '*'.repeat(Math.min(Math.max(local.length - visible.length, 2), 6));
  return `${visible}${stars}@${domain}`;
};
