const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_PORT = 3000;
const FALLBACK_PORT = 3001;
const COOKIE_NAME = 'jb_admin_session';
const TOKEN_TTL_SEC = 60 * 60 * 24 * 7;

const AUTH_FILE = path.join(__dirname, 'admin', '.admin-auth.json');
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
    ...extraHeaders
  });
  res.end(JSON.stringify(payload));
}

function readAuthStore() {
  if (!fs.existsSync(AUTH_FILE)) {
    const tplFile = path.join(__dirname, 'admin', 'auth-template.json');
    if (fs.existsSync(tplFile)) {
      const tpl = JSON.parse(fs.readFileSync(tplFile, 'utf8'));
      const initData = {
        email: tpl.email,
        passwordHash: tpl.passwordHash,
        tokenSecret: crypto.randomBytes(32).toString('hex'),
        updatedAt: new Date().toISOString()
      };
      fs.writeFileSync(AUTH_FILE, JSON.stringify(initData, null, 2) + '\n', 'utf8');
      return initData;
    }
    return null;
  }
  return JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8'));
}

function verifyPbkdf2(password, stored) {
  const idx = stored.indexOf(':');
  if (idx === -1) return false;
  const salt = stored.slice(0, idx);
  const expectedHex = stored.slice(idx + 1);
  const computed = crypto.pbkdf2Sync(password, salt, 100000, 32, 'sha256').toString('hex');
  return crypto.timingSafeEqual(Buffer.from(expectedHex.toLowerCase()), Buffer.from(computed.toLowerCase()));
}

function makePbkdf2(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.pbkdf2Sync(password, salt, 100000, 32, 'sha256').toString('hex');
  return `${salt}:${hash}`;
}

function b64urlEncode(str) {
  return Buffer.from(str, 'utf8').toString('base64url');
}

function signToken(email, secret) {
  const payload = b64urlEncode(JSON.stringify({
    email,
    exp: Math.floor(Date.now() / 1000) + TOKEN_TTL_SEC
  }));
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  return `${payload}.${sig}`;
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
      file = {
        fieldName,
        filename: fileMatch[1],
        data: Buffer.from(bodyLatin, 'latin1')
      };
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
      texts: {
        de: parsed?.texts?.de || {},
        ar: parsed?.texts?.ar || {}
      },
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
  const authStore = readAuthStore();
  if (!authStore) return sendJson(res, { ok: false, error: 'auth_not_configured' }, 500);

  if (action === 'session' && req.method === 'GET') {
    const session = verifyToken(getSessionToken(req), authStore.tokenSecret);
    return sendJson(res, session ? { ok: true, authenticated: true, email: session.email } : { ok: true, authenticated: false });
  }

  if (action === 'login' && req.method === 'POST') {
    const raw = await readRawBody(req, 64 * 1024);
    const body = JSON.parse(raw.toString('utf8') || '{}');
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');

    if (email !== authStore.email.toLowerCase() || !verifyPbkdf2(password, authStore.passwordHash)) {
      await new Promise(r => setTimeout(r, 400));
      return sendJson(res, { ok: false, error: 'invalid_credentials' }, 401);
    }

    const token = signToken(authStore.email, authStore.tokenSecret);
    return sendJson(res, { ok: true, email: authStore.email, token }, 200, {
      'Set-Cookie': `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${TOKEN_TTL_SEC}`
    });
  }

  if (action === 'logout' && req.method === 'POST') {
    return sendJson(res, { ok: true }, 200, {
      'Set-Cookie': `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`
    });
  }

  const session = verifyToken(getSessionToken(req), authStore.tokenSecret);
  if (!session) return sendJson(res, { ok: false, error: 'unauthorized' }, 401);

  if (action === 'content' && req.method === 'GET') {
    return sendJson(res, { ok: true, overrides: readOverrides() });
  }

  if (action === 'save' && req.method === 'POST') {
    const raw = await readRawBody(req, 4 * 1024 * 1024);
    const body = JSON.parse(raw.toString('utf8') || '{}');

    const filterObj = (obj) => {
      const out = {};
      if (!obj || typeof obj !== 'object') return out;
      for (const [k, v] of Object.entries(obj)) {
        if (typeof k === 'string' && (typeof v === 'string' || typeof v === 'number') && String(v) !== '') {
          out[k] = String(v);
        }
      }
      return out;
    };

    const payload = {
      texts: {
        de: filterObj(body?.texts?.de),
        ar: filterObj(body?.texts?.ar)
      },
      images: filterObj(body?.images),
      contact: filterObj(body?.contact),
      kpis: filterObj(body?.kpis),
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
    if (String(body.newPassword || '').length < 8) {
      return sendJson(res, { ok: false, error: 'password_too_short' }, 422);
    }
    authStore.passwordHash = makePbkdf2(String(body.newPassword));
    authStore.updatedAt = new Date().toISOString();
    fs.writeFileSync(AUTH_FILE, JSON.stringify(authStore, null, 2) + '\n', 'utf8');
    return sendJson(res, { ok: true });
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
    reqPath === '/admin/auth-template.json'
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
    const isDynamicJson = reqPath === '/content/site-overrides.json';

    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': (ext === '.html' || isDynamicJson) ? 'no-cache, no-store, must-revalidate' : 'public, max-age=86400',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'SAMEORIGIN',
      'X-XSS-Protection': '1; mode=block',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
      'Access-Control-Allow-Origin': '*'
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
