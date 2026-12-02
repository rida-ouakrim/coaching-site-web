const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_PORT = 3000;
const FALLBACK_PORT = 3001;
const COOKIE_NAME = 'jb_admin_session';
const TOKEN_TTL_SEC = 60 * 60 * 24 * 7;
const MAX_ATTEMPTS = 5;
const LOCK_WINDOW_SEC = 900;

const AUTH_FILE = path.join(__dirname, 'admin', '.admin-auth.json');
const RATE_FILE = path.join(__dirname, 'admin', '.rate-limit.json');
const OVERRIDES_FILE = path.join(__dirname, 'content', 'site-overrides.json');
const BACKUP_FILE = path.join(__dirname, 'content', 'site-overrides.bak.json');
const UPLOAD_DIR = path.join(__dirname, 'assets', 'images', 'uploads');

const MIME_TYPES = {
  '.html': 'text/html; charset=UTF-8',
  '.css': 'text/css; charset=UTF-8',
  '.js': 'application/javascript; charset=UTF-8',
  '.json': 'application/json; charset=UTF-8',
  '.xml': 'application/xml; charset=UTF-8',
  '.txt': 'text/plain; charset=UTF-8',
  '.webmanifest': 'application/manifest+json; charset=UTF-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf'
};

function sendJson(res, payload, status = 200, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=UTF-8',
    'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    ...extraHeaders
  });
  res.end(JSON.stringify(payload));
}

function readAuthStoreOptional() {
  if (!fs.existsSync(AUTH_FILE)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8'));
    if (!parsed?.email || !parsed?.passwordHash || !parsed?.tokenSecret) return null;
    return parsed;
  } catch {
    return null;
  }
}

function verifyPbkdf2(password, stored) {
  const idx = stored.indexOf(':');
  if (idx === -1) return false;
  const salt = stored.slice(0, idx);
  const expectedHex = stored.slice(idx + 1).toLowerCase();
  const c120 = crypto.pbkdf2Sync(password, salt, 120000, 32, 'sha256').toString('hex').toLowerCase();
  if (crypto.timingSafeEqual(Buffer.from(expectedHex), Buffer.from(c120))) return true;
  const c100 = crypto.pbkdf2Sync(password, salt, 100000, 32, 'sha256').toString('hex').toLowerCase();
  return crypto.timingSafeEqual(Buffer.from(expectedHex), Buffer.from(c100));
}

function makePbkdf2(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.pbkdf2Sync(password, salt, 120000, 32, 'sha256').toString('hex');
  return `${salt}:${hash}`;
}

function b64urlEncode(str) {
  return Buffer.from(str, 'utf8').toString('base64url');
}

function signToken(email, secret) {
  const payload = b64urlEncode(JSON.stringify({
    email,
    nonce: crypto.randomBytes(8).toString('hex'),
    exp: Math.floor(Date.now() / 1000) + TOKEN_TTL_SEC
  }));
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

function deriveCsrf(token, secret) {
  return crypto.createHmac('sha256', secret).update(`csrf:${token}`).digest('hex');
}

function verifyToken(token, secret) {
  if (!token || typeof token !== 'string') return null;
  const idx = token.indexOf('.');
  if (idx === -1) return null;
  const payloadB64 = token.slice(0, idx);
  const sig = token.slice(idx + 1);
  const expectedSig = crypto.createHmac('sha256', secret).update(payloadB64).digest('hex');
  if (sig.length !== expectedSig.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expectedSig))) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (!parsed.email || !parsed.exp || parsed.exp < Math.floor(Date.now() / 1000)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader) return cookies;
  cookieHeader.split(';').forEach(pair => {
    const idx = pair.indexOf('=');
    if (idx > 0) {
      cookies[pair.slice(0, idx).trim()] = decodeURIComponent(pair.slice(idx + 1).trim());
    }
  });
  return cookies;
}

function getSessionToken(req) {
  const cookies = parseCookies(req.headers.cookie || '');
  if (cookies[COOKIE_NAME]) return cookies[COOKIE_NAME];
  const auth = req.headers.authorization || '';
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  return '';
}

function verifySameOrigin(req) {
  const host = String(req.headers.host || '').toLowerCase();
  const origin = String(req.headers.origin || '');
  if (origin && host) {
    try {
      const u = new URL(origin);
      if (u.host.toLowerCase() !== host && u.hostname.toLowerCase() !== host.split(':')[0]) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

function getClientIp(req) {
  return String(req.socket?.remoteAddress || 'unknown');
}

function isRateLimited(ip) {
  if (!fs.existsSync(RATE_FILE)) return 0;
  try {
    const data = JSON.parse(fs.readFileSync(RATE_FILE, 'utf8'));
    const entry = data[ip];
    if (!entry) return 0;
    const now = Math.floor(Date.now() / 1000);
    if (now - entry.firstAt > LOCK_WINDOW_SEC) return 0;
    if (entry.count >= MAX_ATTEMPTS) return Math.max(1, LOCK_WINDOW_SEC - (now - entry.firstAt));
  } catch {}
  return 0;
}

function recordFailure(ip) {
  let data = {};
  if (fs.existsSync(RATE_FILE)) {
    try { data = JSON.parse(fs.readFileSync(RATE_FILE, 'utf8')) || {}; } catch {}
  }
  const now = Math.floor(Date.now() / 1000);
  for (const k of Object.keys(data)) {
    if (now - data[k].firstAt > LOCK_WINDOW_SEC) delete data[k];
  }
  if (!data[ip] || now - data[ip].firstAt > LOCK_WINDOW_SEC) {
    data[ip] = { count: 1, firstAt: now };
  } else {
    data[ip].count += 1;
  }
  fs.writeFileSync(RATE_FILE, JSON.stringify(data, null, 2), 'utf8');
}

function clearFailure(ip) {
  if (!fs.existsSync(RATE_FILE)) return;
  try {
    const data = JSON.parse(fs.readFileSync(RATE_FILE, 'utf8')) || {};
    if (data[ip]) {
      delete data[ip];
      fs.writeFileSync(RATE_FILE, JSON.stringify(data, null, 2), 'utf8');
    }
  } catch {}
}

function sanitizeSafeHtml(val, key) {
  const richKeys = new Set(['hero_title', 'final_title', 'mod_5', 'faq_a3', 'gallery_desc_19']);
  const str = String(val || '');
  if (!richKeys.has(key)) {
    return str.replace(/<[^>]*>/g, '').trim();
  }
  // Allow only <strong>, <em>, <br>, and <span class="gold-gradient-text|module-name-sub">
  return str
    .replace(/<(?!\/?(?:strong|em|br|span)\b)[^>]*>/gi, '')
    .replace(/<(span|strong|em|br)\b([^>]*)>/gi, (_, tag, attrs) => {
      const t = tag.toLowerCase();
      if (t === 'br') return '<br>';
      if (t === 'span') {
        const m = /\bclass\s*=\s*["'](gold-gradient-text|module-name-sub)["']/i.exec(attrs);
        return m ? `<span class="${m[1]}">` : '<span>';
      }
      return `<${t}>`;
    })
    .trim();
}

function sanitizeImagePath(val) {
  const clean = String(val || '').replace(/\\/g, '/').trim();
  if (!clean || clean.includes('..') || clean.includes('//')) return null;
  if (!/^assets\/images\/[a-zA-Z0-9_./-]+(\?v=[a-zA-Z0-9_.-]+)?$/.test(clean)) return null;
  return clean;
}

function readRawBody(req, limitBytes = 12 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > limitBytes) {
        reject(new Error('PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function parseMultipart(buffer, contentType) {
  const match = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType || '');
  if (!match) return { fields: {}, file: null };
  const boundary = `--${match[1] || match[2]}`;
  const rawStr = buffer.toString('latin1');
  const parts = rawStr.split(boundary);
  const fields = {};
  let file = null;

  for (const part of parts) {
    if (!part || part === '--\r\n' || part === '--') continue;
    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd === -1) continue;
    const rawHeaders = part.slice(0, headerEnd);
    let bodyLatin = part.slice(headerEnd + 4);
    if (bodyLatin.endsWith('\r\n')) bodyLatin = bodyLatin.slice(0, -2);

    const nameMatch = /name="([^"]+)"/i.exec(rawHeaders);
    if (!nameMatch) continue;
    const fieldName = nameMatch[1];
    const fileMatch = /filename="([^"]*)"/i.exec(rawHeaders);

    if (fileMatch) {
      file = { fieldName, filename: fileMatch[1], data: Buffer.from(bodyLatin, 'latin1') };
    } else {
      fields[fieldName] = Buffer.from(bodyLatin, 'latin1').toString('utf8');
    }
  }
  return { fields, file };
}

function detectImageType(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return 'webp';
  return null;
}

function readOverrides() {
  const defaults = { texts: { de: {}, ar: {} }, images: {}, contact: {}, kpis: {}, updatedAt: null };
  if (!fs.existsSync(OVERRIDES_FILE)) return defaults;
  try {
    const parsed = JSON.parse(fs.readFileSync(OVERRIDES_FILE, 'utf8'));
    return {
      texts: { de: parsed?.texts?.de || {}, ar: parsed?.texts?.ar || {} },
      images: parsed?.images || {},
      contact: parsed?.contact || {},
      kpis: parsed?.kpis || {},
      updatedAt: parsed?.updatedAt || null
    };
  } catch {
    return defaults;
  }
}

async function handleAdminApi(req, res, parsedUrl) {
  const action = parsedUrl.searchParams.get('action') || '';
  const authStore = readAuthStoreOptional();

  if (action === 'session' && req.method === 'GET') {
    if (!authStore) {
      return sendJson(res, { ok: true, authenticated: false, setupRequired: true });
    }
    const token = getSessionToken(req);
    const session = verifyToken(token, authStore.tokenSecret);
    if (session) {
      return sendJson(res, {
        ok: true,
        authenticated: true,
        setupRequired: false,
        email: session.email,
        csrfToken: deriveCsrf(token, authStore.tokenSecret)
      });
    }
    return sendJson(res, { ok: true, authenticated: false, setupRequired: false });
  }

  if (action === 'setup' && req.method === 'POST') {
    if (!verifySameOrigin(req)) return sendJson(res, { ok: false, error: 'csrf_origin_mismatch' }, 403);
    if (authStore || fs.existsSync(AUTH_FILE)) {
      return sendJson(res, { ok: false, error: 'setup_already_completed' }, 403);
    }

    const raw = await readRawBody(req, 64 * 1024);
    const body = JSON.parse(raw.toString('utf8') || '{}');
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return sendJson(res, { ok: false, error: 'invalid_email' }, 422);
    }
    if (password.length < 10) {
      return sendJson(res, { ok: false, error: 'password_too_short' }, 422);
    }

    const newStore = {
      email,
      passwordHash: makePbkdf2(password),
      tokenSecret: crypto.randomBytes(32).toString('hex'),
      updatedAt: new Date().toISOString()
    };

    try {
      fs.writeFileSync(AUTH_FILE, JSON.stringify(newStore, null, 2) + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    } catch {
      return sendJson(res, { ok: false, error: 'setup_already_completed' }, 403);
    }

    const token = signToken(email, newStore.tokenSecret);
    const csrfToken = deriveCsrf(token, newStore.tokenSecret);
    return sendJson(res, { ok: true, email, token, csrfToken }, 200, {
      'Set-Cookie': `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${TOKEN_TTL_SEC}`
    });
  }

  if (!authStore) {
    return sendJson(res, { ok: false, error: 'setup_required', setupRequired: true }, 403);
  }

  if (action === 'login' && req.method === 'POST') {
    if (!verifySameOrigin(req)) return sendJson(res, { ok: false, error: 'csrf_origin_mismatch' }, 403);
    const ip = getClientIp(req);
    const retryAfter = isRateLimited(ip);
    if (retryAfter > 0) {
      return sendJson(res, { ok: false, error: 'rate_limited', retryAfter }, 429);
    }

    const raw = await readRawBody(req, 64 * 1024);
    const body = JSON.parse(raw.toString('utf8') || '{}');
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');

    if (email !== authStore.email.toLowerCase() || !verifyPbkdf2(password, authStore.passwordHash)) {
      recordFailure(ip);
      await new Promise(r => setTimeout(r, 450));
      return sendJson(res, { ok: false, error: 'invalid_credentials' }, 401);
    }

    clearFailure(ip);
    const token = signToken(authStore.email, authStore.tokenSecret);
    const csrfToken = deriveCsrf(token, authStore.tokenSecret);
    return sendJson(res, { ok: true, email: authStore.email, token, csrfToken }, 200, {
      'Set-Cookie': `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${TOKEN_TTL_SEC}`
    });
  }

  if (action === 'logout' && req.method === 'POST') {
    if (!verifySameOrigin(req)) return sendJson(res, { ok: false, error: 'csrf_origin_mismatch' }, 403);
    return sendJson(res, { ok: true }, 200, {
      'Set-Cookie': `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`
    });
  }

  const token = getSessionToken(req);
  const session = verifyToken(token, authStore.tokenSecret);
  if (!session) return sendJson(res, { ok: false, error: 'unauthorized' }, 401);

  if (req.method === 'POST') {
    if (!verifySameOrigin(req)) return sendJson(res, { ok: false, error: 'csrf_origin_mismatch' }, 403);
    const expectedCsrf = deriveCsrf(token, authStore.tokenSecret);
    const givenCsrf = String(req.headers['x-csrf-token'] || '');
    if (!givenCsrf || givenCsrf.length !== expectedCsrf.length || !crypto.timingSafeEqual(Buffer.from(expectedCsrf), Buffer.from(givenCsrf))) {
      return sendJson(res, { ok: false, error: 'invalid_csrf_token' }, 403);
    }
  }

  if (action === 'content' && req.method === 'GET') {
    return sendJson(res, { ok: true, overrides: readOverrides() });
  }

  if (action === 'save' && req.method === 'POST') {
    const raw = await readRawBody(req, 4 * 1024 * 1024);
    const body = JSON.parse(raw.toString('utf8') || '{}');

    const sanitizeTextMap = (obj) => {
      const out = {};
      if (!obj || typeof obj !== 'object') return out;
      for (const [k, v] of Object.entries(obj)) {
        if (/^[a-zA-Z0-9_]+$/.test(k) && (typeof v === 'string' || typeof v === 'number')) {
          const clean = sanitizeSafeHtml(v, k);
          if (clean !== '') out[k] = clean;
        }
      }
      return out;
    };

    const cleanImages = {};
    if (body?.images && typeof body.images === 'object') {
      for (const [slot, val] of Object.entries(body.images)) {
        if (/^[a-zA-Z0-9_]+$/.test(slot) && typeof val === 'string') {
          const safe = sanitizeImagePath(val);
          if (safe) cleanImages[slot] = safe;
        }
      }
    }

    const cleanContact = {};
    if (body?.contact && typeof body.contact === 'object') {
      if (body.contact.phone && /^[+\d\s().-]{6,32}$/.test(String(body.contact.phone))) {
        cleanContact.phone = String(body.contact.phone).trim();
      }
      if (body.contact.email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(body.contact.email))) {
        cleanContact.email = String(body.contact.email).trim();
      }
      if (body.contact.address) {
        const addr = String(body.contact.address).replace(/<[^>]*>/g, '').trim().slice(0, 160);
        if (addr) cleanContact.address = addr;
      }
    }

    const cleanKpis = {};
    if (body?.kpis && typeof body.kpis === 'object') {
      for (const [k, v] of Object.entries(body.kpis)) {
        if (/^kpi_[1-4]$/.test(k)) {
          const digits = String(v).replace(/\D+/g, '');
          if (digits) cleanKpis[k] = digits;
        }
      }
    }

    const payload = {
      texts: {
        de: sanitizeTextMap(body?.texts?.de),
        ar: sanitizeTextMap(body?.texts?.ar)
      },
      images: cleanImages,
      contact: cleanContact,
      kpis: cleanKpis,
      updatedAt: new Date().toISOString()
    };

    fs.mkdirSync(path.dirname(OVERRIDES_FILE), { recursive: true });
    if (fs.existsSync(OVERRIDES_FILE)) fs.copyFileSync(OVERRIDES_FILE, BACKUP_FILE);
    fs.writeFileSync(OVERRIDES_FILE, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    return sendJson(res, { ok: true, overrides: payload });
  }

  if (action === 'upload' && req.method === 'POST') {
    const raw = await readRawBody(req, 11 * 1024 * 1024);
    const { fields, file } = parseMultipart(raw, req.headers['content-type']);
    if (!file || !file.data || file.data.length === 0) {
      return sendJson(res, { ok: false, error: 'no_file_uploaded' }, 400);
    }
    if (file.data.length > 10 * 1024 * 1024) {
      return sendJson(res, { ok: false, error: 'file_too_large' }, 413);
    }
    const ext = detectImageType(file.data);
    if (!ext) {
      return sendJson(res, { ok: false, error: 'invalid_image_type' }, 415);
    }
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    const safeSlot = String(fields.slot || 'custom').replace(/[^a-zA-Z0-9_-]/g, '_') || 'image';
    const filename = `${safeSlot}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}.${ext}`;
    fs.writeFileSync(path.join(UPLOAD_DIR, filename), file.data);
    return sendJson(res, { ok: true, path: `assets/images/uploads/${filename}` });
  }

  if (action === 'change_password' && req.method === 'POST') {
    const raw = await readRawBody(req, 64 * 1024);
    const body = JSON.parse(raw.toString('utf8') || '{}');
    if (!verifyPbkdf2(String(body.currentPassword || ''), authStore.passwordHash)) {
      return sendJson(res, { ok: false, error: 'wrong_current_password' }, 403);
    }
    if (String(body.newPassword || '').length < 10) {
      return sendJson(res, { ok: false, error: 'password_too_short' }, 422);
    }
    authStore.passwordHash = makePbkdf2(String(body.newPassword));
    authStore.tokenSecret = crypto.randomBytes(32).toString('hex');
    authStore.updatedAt = new Date().toISOString();
    fs.writeFileSync(AUTH_FILE, JSON.stringify(authStore, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });

    const newToken = signToken(authStore.email, authStore.tokenSecret);
    const csrfToken = deriveCsrf(newToken, authStore.tokenSecret);
    return sendJson(res, { ok: true, token: newToken, csrfToken }, 200, {
      'Set-Cookie': `${COOKIE_NAME}=${encodeURIComponent(newToken)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${TOKEN_TTL_SEC}`
    });
  }

  return sendJson(res, { ok: false, error: 'unknown_action' }, 404);
}

const server = http.createServer(async (req, res) => {
  const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  let reqPath = decodeURI(parsedUrl.pathname);

  if (reqPath === '/admin/api.php') {
    try {
      await handleAdminApi(req, res, parsedUrl);
    } catch (err) {
      if (err.message === 'PAYLOAD_TOO_LARGE') {
        return sendJson(res, { ok: false, error: 'file_too_large' }, 413);
      }
      console.error('Admin API error:', err);
      sendJson(res, { ok: false, error: 'server_error' }, 500);
    }
    return;
  }

  if (reqPath === '/') reqPath = '/index.html';
  if (reqPath === '/admin') {
    res.writeHead(302, { Location: '/admin/' });
    res.end();
    return;
  }
  if (reqPath === '/admin/') reqPath = '/admin/index.html';

  const filePath = path.join(__dirname, reqPath);
  const relative = path.relative(__dirname, filePath);

  if (
    relative.startsWith('..') ||
    path.isAbsolute(relative) ||
    relative.split(path.sep).some(part => part.startsWith('.')) ||
    reqPath.toLowerCase().endsWith('.php') ||
    reqPath.toLowerCase().endsWith('.bak.json') ||
    reqPath.toLowerCase().endsWith('.log')
  ) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('403 Forbidden');
    return;
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('404 Not Found');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const isAdminPath = reqPath.startsWith('/admin/');
    const isDynamicJson = reqPath === '/content/site-overrides.json';

    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': (ext === '.html' || isDynamicJson || isAdminPath) ? 'no-store, no-cache, must-revalidate' : 'public, max-age=86400',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': isAdminPath ? 'DENY' : 'SAMEORIGIN',
      'X-XSS-Protection': '1; mode=block',
      'Referrer-Policy': isAdminPath ? 'no-referrer' : 'strict-origin-when-cross-origin',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()'
    });

    fs.createReadStream(filePath).pipe(res);
  });
});

function startServer(port) {
  server.listen(port, '0.0.0.0', () => {
    console.log(`Server running at http://localhost:${port}/`);
  });
}

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.log(`Port ${DEFAULT_PORT} is in use, falling back to ${FALLBACK_PORT}...`);
    startServer(FALLBACK_PORT);
  } else {
    console.error('Server error:', err);
  }
});

startServer(DEFAULT_PORT);
