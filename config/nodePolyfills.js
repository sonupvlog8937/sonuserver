import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const buffer = require('buffer');

// Node.js 25+ removed SlowBuffer, which legacy dependencies like
// buffer-equal-constant-time (via jsonwebtoken -> jwa) still reference.
if (!buffer.SlowBuffer) {
  buffer.SlowBuffer = buffer.Buffer;
}
