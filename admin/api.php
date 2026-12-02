<?php
/**
 * Admin CMS Backend API (Hardened Apache + PHP)
 * - Zero hardcoded/pre-injected credentials (first-time setup lock)
 * - IP brute-force rate limiting
 * - Same-origin & per-session CSRF token validation
 * - Allowlist HTML & upload path sanitization
 */

declare(strict_types=1);

header('Content-Type: application/json; charset=UTF-8');
header('Cache-Control: no-store, no-cache, must-revalidate, max-age=0');
header('X-Content-Type-Options: nosniff');
header('X-Frame-Options: DENY');
header('Referrer-Policy: no-referrer');

$ROOT_DIR       = dirname(__DIR__);
$AUTH_FILE      = __DIR__ . '/.admin-auth.json';
$RATE_FILE      = __DIR__ . '/.rate-limit.json';
$OVERRIDES_FILE = $ROOT_DIR . '/content/site-overrides.json';
$BACKUP_FILE    = $ROOT_DIR . '/content/site-overrides.bak.json';
$UPLOAD_DIR     = $ROOT_DIR . '/assets/images/uploads';
$COOKIE_NAME    = 'jb_admin_session';
$TOKEN_TTL      = 60 * 60 * 24 * 7; // 7 days
$MAX_ATTEMPTS   = 5;
$LOCK_WINDOW    = 900; // 15 minutes

function send_json(array $payload, int $status = 200): void {
    http_response_code($status);
    echo json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

function read_auth_store_optional(string $authFile): ?array {
    if (!is_file($authFile)) return null;
    $raw = @file_get_contents($authFile);
    $data = json_decode($raw ?: '', true);
    if (!is_array($data) || empty($data['email']) || empty($data['passwordHash']) || empty($data['tokenSecret'])) {
        return null;
    }
    return $data;
}

function verify_pbkdf2(string $password, string $stored): bool {
    $parts = explode(':', $stored, 2);
    if (count($parts) !== 2) return false;
    [$salt, $expectedHex] = $parts;
    $computed = hash_pbkdf2('sha256', $password, $salt, 120000, 64, false);
    // Support legacy 100k hashes transparently if an account was created earlier
    if (!hash_equals(strtolower($expectedHex), strtolower($computed))) {
        $legacy = hash_pbkdf2('sha256', $password, $salt, 100000, 64, false);
        return hash_equals(strtolower($expectedHex), strtolower($legacy));
    }
    return true;
}

function make_pbkdf2(string $password): string {
    $salt = bin2hex(random_bytes(16));
    $hash = hash_pbkdf2('sha256', $password, $salt, 120000, 64, false);
    return $salt . ':' . $hash;
}

function b64url_encode(string $data): string {
    return rtrim(strtr(base64_encode($data), '+/', '-_'), '=');
}

function b64url_decode(string $data): string {
    $pad = strlen($data) % 4;
    if ($pad > 0) $data .= str_repeat('=', 4 - $pad);
    $decoded = base64_decode(strtr($data, '-_', '+/'), true);
    return $decoded === false ? '' : $decoded;
}

function sign_token(string $email, string $secret, int $ttl): string {
    $payload = b64url_encode(json_encode([
        'email' => $email,
        'nonce' => bin2hex(random_bytes(8)),
        'exp'   => time() + $ttl,
    ], JSON_UNESCAPED_SLASHES));
    $sig = hash_hmac('sha256', $payload, $secret);
    return $payload . '.' . $sig;
}

function derive_csrf(string $token, string $secret): string {
    return hash_hmac('sha256', 'csrf:' . $token, $secret);
}

function verify_token(string $token, string $secret): ?array {
    $parts = explode('.', $token, 2);
    if (count($parts) !== 2) return null;
    [$payloadB64, $sig] = $parts;
    $expectedSig = hash_hmac('sha256', $payloadB64, $secret);
    if (!hash_equals($expectedSig, $sig)) return null;
    $decoded = json_decode(b64url_decode($payloadB64), true);
    if (!is_array($decoded) || empty($decoded['email']) || empty($decoded['exp'])) return null;
    if ((int)$decoded['exp'] < time()) return null;
    return $decoded;
}

function get_session_token(string $cookieName): string {
    if (!empty($_COOKIE[$cookieName])) {
        return (string)$_COOKIE[$cookieName];
    }
    $authHeader = $_SERVER['HTTP_AUTHORIZATION'] ?? '';
    if (stripos($authHeader, 'Bearer ') === 0) {
        return trim(substr($authHeader, 7));
    }
    return '';
}

function set_session_cookie(string $cookieName, string $value, int $ttl): void {
    $isSecure = (!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off');
    if (PHP_VERSION_ID >= 70300) {
        setcookie($cookieName, $value, [
            'expires'  => $ttl > 0 ? time() + $ttl : time() - 3600,
            'path'     => '/',
            'httponly' => true,
            'samesite' => 'Strict',
            'secure'   => $isSecure,
        ]);
    } else {
        setcookie($cookieName, $value, $ttl > 0 ? time() + $ttl : time() - 3600, '/');
    }
}

function verify_same_origin(): void {
    $host = strtolower((string)($_SERVER['HTTP_HOST'] ?? ''));
    $origin = (string)($_SERVER['HTTP_ORIGIN'] ?? '');
    if ($origin !== '' && $host !== '') {
        $originHost = strtolower((string)(parse_url($origin, PHP_URL_HOST) ?? ''));
        $originPort = parse_url($origin, PHP_URL_PORT);
        $originFull = $originPort ? ($originHost . ':' . $originPort) : $originHost;
        if ($originFull !== $host && $originHost !== explode(':', $host)[0]) {
            send_json(['ok' => false, 'error' => 'csrf_origin_mismatch'], 403);
        }
    }
}

function require_auth(array $authStore, string $cookieName, bool $requireCsrf = false): array {
    $token = get_session_token($cookieName);
    if ($token === '') send_json(['ok' => false, 'error' => 'unauthorized'], 401);
    $session = verify_token($token, $authStore['tokenSecret']);
    if (!$session) send_json(['ok' => false, 'error' => 'unauthorized'], 401);

    if ($requireCsrf) {
        verify_same_origin();
        $expectedCsrf = derive_csrf($token, $authStore['tokenSecret']);
        $givenCsrf = (string)($_SERVER['HTTP_X_CSRF_TOKEN'] ?? '');
        if ($givenCsrf === '' || !hash_equals($expectedCsrf, $givenCsrf)) {
            send_json(['ok' => false, 'error' => 'invalid_csrf_token'], 403);
        }
    }
    return ['session' => $session, 'token' => $token];
}

function get_client_ip(): string {
    return (string)($_SERVER['REMOTE_ADDR'] ?? 'unknown');
}

function check_rate_limit(string $rateFile, string $ip, int $maxAttempts, int $windowSec): void {
    if (!is_file($rateFile)) return;
    $data = json_decode((string)@file_get_contents($rateFile), true);
    if (!is_array($data) || empty($data[$ip])) return;
    $entry = $data[$ip];
    $now = time();
    if (($now - (int)($entry['firstAt'] ?? 0)) > $windowSec) return;
    if ((int)($entry['count'] ?? 0) >= $maxAttempts) {
        $retry = max(1, $windowSec - ($now - (int)$entry['firstAt']));
        send_json(['ok' => false, 'error' => 'rate_limited', 'retryAfter' => $retry], 429);
    }
}

function record_failed_attempt(string $rateFile, string $ip, int $windowSec): void {
    $data = is_file($rateFile) ? (json_decode((string)@file_get_contents($rateFile), true) ?: []) : [];
    $now = time();
    foreach ($data as $k => $v) {
        if (($now - (int)($v['firstAt'] ?? 0)) > $windowSec) unset($data[$k]);
    }
    if (empty($data[$ip]) || ($now - (int)$data[$ip]['firstAt']) > $windowSec) {
        $data[$ip] = ['count' => 1, 'firstAt' => $now];
    } else {
        $data[$ip]['count'] = (int)$data[$ip]['count'] + 1;
    }
    @file_put_contents($rateFile, json_encode($data, JSON_PRETTY_PRINT), LOCK_EX);
}

function clear_failed_attempts(string $rateFile, string $ip): void {
    if (!is_file($rateFile)) return;
    $data = json_decode((string)@file_get_contents($rateFile), true);
    if (!is_array($data) || !isset($data[$ip])) return;
    unset($data[$ip]);
    @file_put_contents($rateFile, json_encode($data, JSON_PRETTY_PRINT), LOCK_EX);
}

function sanitize_safe_html(string $val, string $key): string {
    $richKeys = ['hero_title', 'final_title', 'mod_5', 'faq_a3', 'gallery_desc_19'];
    if (!in_array($key, $richKeys, true)) {
        return trim(strip_tags($val));
    }
    $clean = strip_tags($val, '<strong><em><br><span>');
    // Strip any event handlers or non-class attributes from allowed tags
    $clean = preg_replace_callback('/<(span|strong|em|br)\b([^>]*)>/i', static function ($m) {
        $tag = strtolower($m[1]);
        if ($tag === 'br') return '<br>';
        if ($tag === 'span' && preg_match('/\bclass\s*=\s*["\'](gold-gradient-text|module-name-sub)["\']/i', $m[2], $cm)) {
            return '<span class="' . $cm[1] . '">';
        }
        return '<' . $tag . '>';
    }, $clean);
    return trim((string)$clean);
}

function sanitize_image_path(string $val): ?string {
    $clean = trim(str_replace('\\', '/', $val));
    if ($clean === '' || strpos($clean, '..') !== false || strpos($clean, '//') !== false) return null;
    if (!preg_match('/^assets\/images\/[a-zA-Z0-9_.\/-]+(\?v=[a-zA-Z0-9_.-]+)?$/', $clean)) {
        return null;
    }
    return $clean;
}

function get_json_input(): array {
    $raw = file_get_contents('php://input');
    $data = json_decode($raw ?: '', true);
    return is_array($data) ? $data : [];
}

function read_overrides(string $overridesFile): array {
    $defaults = [
        'texts'     => ['de' => new stdClass(), 'ar' => new stdClass()],
        'images'    => new stdClass(),
        'contact'   => new stdClass(),
        'kpis'      => new stdClass(),
        'updatedAt' => null,
    ];
    if (!is_file($overridesFile)) return $defaults;
    $data = json_decode((string)file_get_contents($overridesFile), true);
    if (!is_array($data)) return $defaults;
    return [
        'texts' => [
            'de' => !empty($data['texts']['de']) && is_array($data['texts']['de']) ? $data['texts']['de'] : new stdClass(),
            'ar' => !empty($data['texts']['ar']) && is_array($data['texts']['ar']) ? $data['texts']['ar'] : new stdClass(),
        ],
        'images'    => !empty($data['images']) && is_array($data['images']) ? $data['images'] : new stdClass(),
        'contact'   => !empty($data['contact']) && is_array($data['contact']) ? $data['contact'] : new stdClass(),
        'kpis'      => !empty($data['kpis']) && is_array($data['kpis']) ? $data['kpis'] : new stdClass(),
        'updatedAt' => $data['updatedAt'] ?? null,
    ];
}

$action = (string)($_GET['action'] ?? '');
$authStore = read_auth_store_optional($AUTH_FILE);

if ($action === 'session' && $_SERVER['REQUEST_METHOD'] === 'GET') {
    if ($authStore === null) {
        send_json(['ok' => true, 'authenticated' => false, 'setupRequired' => true]);
    }
    $token = get_session_token($COOKIE_NAME);
    $session = $token !== '' ? verify_token($token, $authStore['tokenSecret']) : null;
    if ($session) {
        send_json([
            'ok'            => true,
            'authenticated' => true,
            'setupRequired' => false,
            'email'         => $session['email'],
            'csrfToken'     => derive_csrf($token, $authStore['tokenSecret']),
        ]);
    }
    send_json(['ok' => true, 'authenticated' => false, 'setupRequired' => false]);
}

if ($action === 'setup' && $_SERVER['REQUEST_METHOD'] === 'POST') {
    verify_same_origin();
    if ($authStore !== null || is_file($AUTH_FILE)) {
        send_json(['ok' => false, 'error' => 'setup_already_completed'], 403);
    }

    $body = get_json_input();
    $email = strtolower(trim((string)($body['email'] ?? '')));
    $password = (string)($body['password'] ?? '');

    if (!filter_var($email, FILTER_VALIDATE_EMAIL)) {
        send_json(['ok' => false, 'error' => 'invalid_email'], 422);
    }
    if (strlen($password) < 10) {
        send_json(['ok' => false, 'error' => 'password_too_short'], 422);
    }

    $newStore = [
        'email'        => $email,
        'passwordHash' => make_pbkdf2($password),
        'tokenSecret'  => bin2hex(random_bytes(32)),
        'updatedAt'    => gmdate('c'),
    ];

    $fp = @fopen($AUTH_FILE, 'xb');
    if ($fp === false) {
        send_json(['ok' => false, 'error' => 'setup_already_completed'], 403);
    }
    fwrite($fp, json_encode($newStore, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES) . "\n");
    fclose($fp);
    @chmod($AUTH_FILE, 0600);

    $token = sign_token($email, $newStore['tokenSecret'], $TOKEN_TTL);
    set_session_cookie($COOKIE_NAME, $token, $TOKEN_TTL);
    send_json([
        'ok'        => true,
        'email'     => $email,
        'token'     => $token,
        'csrfToken' => derive_csrf($token, $newStore['tokenSecret']),
    ]);
}

if ($authStore === null) {
    send_json(['ok' => false, 'error' => 'setup_required', 'setupRequired' => true], 403);
}

if ($action === 'login' && $_SERVER['REQUEST_METHOD'] === 'POST') {
    verify_same_origin();
    $ip = get_client_ip();
    check_rate_limit($RATE_FILE, $ip, $MAX_ATTEMPTS, $LOCK_WINDOW);

    $body = get_json_input();
    $email = strtolower(trim((string)($body['email'] ?? '')));
    $password = (string)($body['password'] ?? '');

    if ($email !== strtolower($authStore['email']) || !verify_pbkdf2($password, $authStore['passwordHash'])) {
        record_failed_attempt($RATE_FILE, $ip, $LOCK_WINDOW);
        usleep(450000);
        send_json(['ok' => false, 'error' => 'invalid_credentials'], 401);
    }

    clear_failed_attempts($RATE_FILE, $ip);
    $token = sign_token($authStore['email'], $authStore['tokenSecret'], $TOKEN_TTL);
    set_session_cookie($COOKIE_NAME, $token, $TOKEN_TTL);
    send_json([
        'ok'        => true,
        'email'     => $authStore['email'],
        'token'     => $token,
        'csrfToken' => derive_csrf($token, $authStore['tokenSecret']),
    ]);
}

if ($action === 'logout' && $_SERVER['REQUEST_METHOD'] === 'POST') {
    verify_same_origin();
    set_session_cookie($COOKIE_NAME, '', 0);
    send_json(['ok' => true]);
}

if ($action === 'content' && $_SERVER['REQUEST_METHOD'] === 'GET') {
    require_auth($authStore, $COOKIE_NAME, false);
    send_json(['ok' => true, 'overrides' => read_overrides($OVERRIDES_FILE)]);
}

if ($action === 'save' && $_SERVER['REQUEST_METHOD'] === 'POST') {
    require_auth($authStore, $COOKIE_NAME, true);
    $body = get_json_input();

    $sanitizeTextMap = static function ($arr): array {
        if (!is_array($arr)) return [];
        $out = [];
        foreach ($arr as $k => $v) {
            if (is_string($k) && preg_match('/^[a-zA-Z0-9_]+$/', $k) && (is_string($v) || is_numeric($v))) {
                $clean = sanitize_safe_html((string)$v, $k);
                if ($clean !== '') $out[$k] = $clean;
            }
        }
        return $out;
    };

    $cleanImages = [];
    if (!empty($body['images']) && is_array($body['images'])) {
        foreach ($body['images'] as $slot => $rawPath) {
            if (is_string($slot) && preg_match('/^[a-zA-Z0-9_]+$/', $slot) && is_string($rawPath)) {
                $safe = sanitize_image_path($rawPath);
                if ($safe !== null) $cleanImages[$slot] = $safe;
            }
        }
    }

    $cleanContact = [];
    if (!empty($body['contact']) && is_array($body['contact'])) {
        if (!empty($body['contact']['phone']) && preg_match('/^[+\d\s().-]{6,32}$/', (string)$body['contact']['phone'])) {
            $cleanContact['phone'] = trim((string)$body['contact']['phone']);
        }
        if (!empty($body['contact']['email']) && filter_var((string)$body['contact']['email'], FILTER_VALIDATE_EMAIL)) {
            $cleanContact['email'] = trim((string)$body['contact']['email']);
        }
        if (!empty($body['contact']['address'])) {
            $addr = trim(strip_tags((string)$body['contact']['address']));
            if ($addr !== '') $cleanContact['address'] = mb_substr($addr, 0, 160, 'UTF-8');
        }
    }

    $cleanKpis = [];
    if (!empty($body['kpis']) && is_array($body['kpis'])) {
        foreach ($body['kpis'] as $k => $v) {
            if (is_string($k) && preg_match('/^kpi_[1-4]$/', $k)) {
                $digits = preg_replace('/\D+/', '', (string)$v);
                if ($digits !== '') $cleanKpis[$k] = $digits;
            }
        }
    }

    $payload = [
        'texts' => [
            'de' => (object)$sanitizeTextMap($body['texts']['de'] ?? []),
            'ar' => (object)$sanitizeTextMap($body['texts']['ar'] ?? []),
        ],
        'images'    => (object)$cleanImages,
        'contact'   => (object)$cleanContact,
        'kpis'      => (object)$cleanKpis,
        'updatedAt' => gmdate('c'),
    ];

    $contentDir = dirname($OVERRIDES_FILE);
    if (!is_dir($contentDir) && !mkdir($contentDir, 0755, true) && !is_dir($contentDir)) {
        send_json(['ok' => false, 'error' => 'cannot_create_content_dir'], 500);
    }

    if (is_file($OVERRIDES_FILE)) @copy($OVERRIDES_FILE, $BACKUP_FILE);

    $encoded = json_encode($payload, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    if ($encoded === false || file_put_contents($OVERRIDES_FILE, $encoded . "\n", LOCK_EX) === false) {
        send_json(['ok' => false, 'error' => 'save_failed'], 500);
    }

    send_json(['ok' => true, 'overrides' => $payload]);
}

if ($action === 'upload' && $_SERVER['REQUEST_METHOD'] === 'POST') {
    require_auth($authStore, $COOKIE_NAME, true);

    if (empty($_FILES['image']) || !is_uploaded_file($_FILES['image']['tmp_name'])) {
        send_json(['ok' => false, 'error' => 'no_file_uploaded'], 400);
    }

    $file = $_FILES['image'];
    if (($file['error'] ?? UPLOAD_ERR_OK) !== UPLOAD_ERR_OK) send_json(['ok' => false, 'error' => 'upload_error'], 400);
    if (($file['size'] ?? 0) > 10 * 1024 * 1024) send_json(['ok' => false, 'error' => 'file_too_large'], 413);

    $imgInfo = @getimagesize($file['tmp_name']);
    $mime = $imgInfo['mime'] ?? '';
    $extMap = ['image/jpeg' => 'jpg', 'image/png' => 'png', 'image/webp' => 'webp'];
    if (!isset($extMap[$mime])) send_json(['ok' => false, 'error' => 'invalid_image_type'], 415);

    if (!is_dir($UPLOAD_DIR) && !mkdir($UPLOAD_DIR, 0755, true) && !is_dir($UPLOAD_DIR)) {
        send_json(['ok' => false, 'error' => 'cannot_create_upload_dir'], 500);
    }

    $rawSlot = (string)($_POST['slot'] ?? 'custom');
    $safeSlot = preg_replace('/[^a-zA-Z0-9_-]/', '_', $rawSlot) ?: 'image';
    $filename = $safeSlot . '_' . time() . '_' . bin2hex(random_bytes(3)) . '.' . $extMap[$mime];
    $destPath = $UPLOAD_DIR . '/' . $filename;

    if (!move_uploaded_file($file['tmp_name'], $destPath)) {
        send_json(['ok' => false, 'error' => 'move_failed'], 500);
    }
    @chmod($destPath, 0644);

    send_json(['ok' => true, 'path' => 'assets/images/uploads/' . $filename]);
}

if ($action === 'change_password' && $_SERVER['REQUEST_METHOD'] === 'POST') {
    require_auth($authStore, $COOKIE_NAME, true);
    $body = get_json_input();
    $currentPassword = (string)($body['currentPassword'] ?? '');
    $newPassword     = (string)($body['newPassword'] ?? '');

    if (!verify_pbkdf2($currentPassword, $authStore['passwordHash'])) {
        send_json(['ok' => false, 'error' => 'wrong_current_password'], 403);
    }
    if (strlen($newPassword) < 10) {
        send_json(['ok' => false, 'error' => 'password_too_short'], 422);
    }

    $authStore['passwordHash'] = make_pbkdf2($newPassword);
    $authStore['tokenSecret']  = bin2hex(random_bytes(32)); // Rotate session secret on password change
    $authStore['updatedAt']    = gmdate('c');

    $encoded = json_encode($authStore, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES);
    if ($encoded === false || file_put_contents($AUTH_FILE, $encoded . "\n", LOCK_EX) === false) {
        send_json(['ok' => false, 'error' => 'password_save_failed'], 500);
    }
    @chmod($AUTH_FILE, 0600);

    $newToken = sign_token($authStore['email'], $authStore['tokenSecret'], $TOKEN_TTL);
    set_session_cookie($COOKIE_NAME, $newToken, $TOKEN_TTL);
    send_json([
        'ok'        => true,
        'token'     => $newToken,
        'csrfToken' => derive_csrf($newToken, $authStore['tokenSecret']),
    ]);
}

send_json(['ok' => false, 'error' => 'unknown_action'], 404);
