<?php
/**
 * Admin CMS Backend API (Apache + PHP)
 * Handles login, session verification, content overrides, image uploads, and password updates.
 */

declare(strict_types=1);

header('Content-Type: application/json; charset=UTF-8');
header('Cache-Control: no-store, no-cache, must-revalidate, max-age=0');
header('X-Content-Type-Options: nosniff');

$ROOT_DIR      = dirname(__DIR__);
$AUTH_FILE     = __DIR__ . '/.admin-auth.json';
$OVERRIDES_FILE = $ROOT_DIR . '/content/site-overrides.json';
$BACKUP_FILE   = $ROOT_DIR . '/content/site-overrides.bak.json';
$UPLOAD_DIR    = $ROOT_DIR . '/assets/images/uploads';
$COOKIE_NAME   = 'jb_admin_session';
$TOKEN_TTL     = 60 * 60 * 24 * 7; // 7 days

function send_json(array $payload, int $status = 200): void {
    http_response_code($status);
    echo json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

function read_auth_store(string $authFile): array {
    if (!is_file($authFile)) {
        $templateFile = __DIR__ . '/auth-template.json';
        if (is_file($templateFile)) {
            $tpl = json_decode((string)file_get_contents($templateFile), true);
            if (is_array($tpl) && !empty($tpl['email']) && !empty($tpl['passwordHash'])) {
                $initData = [
                    'email'        => $tpl['email'],
                    'passwordHash' => $tpl['passwordHash'],
                    'tokenSecret'  => bin2hex(random_bytes(32)),
                    'updatedAt'    => gmdate('c'),
                ];
                @file_put_contents($authFile, json_encode($initData, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES) . "\n", LOCK_EX);
                return $initData;
            }
        }
        send_json(['ok' => false, 'error' => 'auth_not_configured'], 500);
    }
    $raw = file_get_contents($authFile);
    $data = json_decode($raw ?: '', true);
    if (!is_array($data) || empty($data['email']) || empty($data['passwordHash'])) {
        send_json(['ok' => false, 'error' => 'auth_store_invalid'], 500);
    }
    if (empty($data['tokenSecret'])) {
        $data['tokenSecret'] = bin2hex(random_bytes(32));
        @file_put_contents($authFile, json_encode($data, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES) . "\n", LOCK_EX);
    }
    return $data;
}

function verify_pbkdf2(string $password, string $stored): bool {
    $parts = explode(':', $stored, 2);
    if (count($parts) !== 2) return false;
    [$salt, $expectedHex] = $parts;
    $computed = hash_pbkdf2('sha256', $password, $salt, 100000, 64, false);
    return hash_equals(strtolower($expectedHex), strtolower($computed));
}

function make_pbkdf2(string $password): string {
    $salt = bin2hex(random_bytes(16));
    $hash = hash_pbkdf2('sha256', $password, $salt, 100000, 64, false);
    return $salt . ':' . $hash;
}

function b64url_encode(string $data): string {
    return rtrim(strtr(base64_encode($data), '+/', '-_'), '=');
}

function b64url_decode(string $data): string {
    $pad = strlen($data) % 4;
    if ($pad > 0) {
        $data .= str_repeat('=', 4 - $pad);
    }
    $decoded = base64_decode(strtr($data, '-_', '+/'), true);
    return $decoded === false ? '' : $decoded;
}

function sign_token(string $email, string $secret, int $ttl): string {
    $payload = b64url_encode(json_encode([
        'email' => $email,
        'exp'   => time() + $ttl,
    ], JSON_UNESCAPED_SLASHES));
    $sig = hash_hmac('sha256', $payload, $secret);
    return $payload . '.' . $sig;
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

function require_auth(array $authStore, string $cookieName): array {
    $token = get_session_token($cookieName);
    if ($token === '') {
        send_json(['ok' => false, 'error' => 'unauthorized'], 401);
    }
    $session = verify_token($token, $authStore['tokenSecret']);
    if (!$session) {
        send_json(['ok' => false, 'error' => 'unauthorized'], 401);
    }
    return $session;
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
    if (!is_file($overridesFile)) {
        return $defaults;
    }
    $raw = file_get_contents($overridesFile);
    $data = json_decode($raw ?: '', true);
    if (!is_array($data)) {
        return $defaults;
    }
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

$action = $_GET['action'] ?? '';
$authStore = read_auth_store($AUTH_FILE);

if ($action === 'session' && $_SERVER['REQUEST_METHOD'] === 'GET') {
    $token = get_session_token($COOKIE_NAME);
    $session = $token !== '' ? verify_token($token, $authStore['tokenSecret']) : null;
    if ($session) {
        send_json(['ok' => true, 'authenticated' => true, 'email' => $session['email']]);
    }
    send_json(['ok' => true, 'authenticated' => false]);
}

if ($action === 'login' && $_SERVER['REQUEST_METHOD'] === 'POST') {
    $body = get_json_input();
    $email = strtolower(trim((string)($body['email'] ?? '')));
    $password = (string)($body['password'] ?? '');

    if ($email !== strtolower($authStore['email']) || !verify_pbkdf2($password, $authStore['passwordHash'])) {
        usleep(400000); // Gentle slowdown on invalid attempts
        send_json(['ok' => false, 'error' => 'invalid_credentials'], 401);
    }

    $token = sign_token($authStore['email'], $authStore['tokenSecret'], $TOKEN_TTL);
    set_session_cookie($COOKIE_NAME, $token, $TOKEN_TTL);
    send_json([
        'ok'    => true,
        'email' => $authStore['email'],
        'token' => $token,
    ]);
}

if ($action === 'logout' && $_SERVER['REQUEST_METHOD'] === 'POST') {
    set_session_cookie($COOKIE_NAME, '', 0);
    send_json(['ok' => true]);
}

if ($action === 'content' && $_SERVER['REQUEST_METHOD'] === 'GET') {
    require_auth($authStore, $COOKIE_NAME);
    send_json([
        'ok'        => true,
        'overrides' => read_overrides($OVERRIDES_FILE),
    ]);
}

if ($action === 'save' && $_SERVER['REQUEST_METHOD'] === 'POST') {
    require_auth($authStore, $COOKIE_NAME);
    $body = get_json_input();

    $deTexts = isset($body['texts']['de']) && is_array($body['texts']['de']) ? $body['texts']['de'] : [];
    $arTexts = isset($body['texts']['ar']) && is_array($body['texts']['ar']) ? $body['texts']['ar'] : [];
    $images  = isset($body['images']) && is_array($body['images']) ? $body['images'] : [];
    $contact = isset($body['contact']) && is_array($body['contact']) ? $body['contact'] : [];
    $kpis    = isset($body['kpis']) && is_array($body['kpis']) ? $body['kpis'] : [];

    // Filter out empty or non-scalar entries cleanly
    $filterScalar = static function (array $arr): array {
        $out = [];
        foreach ($arr as $k => $v) {
            if (is_string($k) && (is_string($v) || is_int($v) || is_float($v))) {
                $val = (string)$v;
                if ($val !== '') {
                    $out[$k] = $val;
                }
            }
        }
        return $out;
    };

    $payload = [
        'texts' => [
            'de' => (object)$filterScalar($deTexts),
            'ar' => (object)$filterScalar($arTexts),
        ],
        'images'    => (object)$filterScalar($images),
        'contact'   => (object)$filterScalar($contact),
        'kpis'      => (object)$filterScalar($kpis),
        'updatedAt' => gmdate('c'),
    ];

    $contentDir = dirname($OVERRIDES_FILE);
    if (!is_dir($contentDir) && !mkdir($contentDir, 0755, true) && !is_dir($contentDir)) {
        send_json(['ok' => false, 'error' => 'cannot_create_content_dir'], 500);
    }

    if (is_file($OVERRIDES_FILE)) {
        @copy($OVERRIDES_FILE, $BACKUP_FILE);
    }

    $encoded = json_encode($payload, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    if ($encoded === false || file_put_contents($OVERRIDES_FILE, $encoded . "\n", LOCK_EX) === false) {
        send_json(['ok' => false, 'error' => 'save_failed'], 500);
    }

    send_json([
        'ok'        => true,
        'overrides' => $payload,
    ]);
}

if ($action === 'upload' && $_SERVER['REQUEST_METHOD'] === 'POST') {
    require_auth($authStore, $COOKIE_NAME);

    if (empty($_FILES['image']) || !is_uploaded_file($_FILES['image']['tmp_name'])) {
        send_json(['ok' => false, 'error' => 'no_file_uploaded'], 400);
    }

    $file = $_FILES['image'];
    if (($file['error'] ?? UPLOAD_ERR_OK) !== UPLOAD_ERR_OK) {
        send_json(['ok' => false, 'error' => 'upload_error'], 400);
    }

    if (($file['size'] ?? 0) > 10 * 1024 * 1024) {
        send_json(['ok' => false, 'error' => 'file_too_large'], 413);
    }

    $imgInfo = @getimagesize($file['tmp_name']);
    $mime = $imgInfo['mime'] ?? '';
    $extMap = [
        'image/jpeg' => 'jpg',
        'image/png'  => 'png',
        'image/webp' => 'webp',
    ];
    if (!isset($extMap[$mime])) {
        send_json(['ok' => false, 'error' => 'invalid_image_type'], 415);
    }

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

    send_json([
        'ok'   => true,
        'path' => 'assets/images/uploads/' . $filename,
    ]);
}

if ($action === 'change_password' && $_SERVER['REQUEST_METHOD'] === 'POST') {
    require_auth($authStore, $COOKIE_NAME);
    $body = get_json_input();
    $currentPassword = (string)($body['currentPassword'] ?? '');
    $newPassword     = (string)($body['newPassword'] ?? '');

    if (!verify_pbkdf2($currentPassword, $authStore['passwordHash'])) {
        send_json(['ok' => false, 'error' => 'wrong_current_password'], 403);
    }
    if (strlen($newPassword) < 8) {
        send_json(['ok' => false, 'error' => 'password_too_short'], 422);
    }

    $authStore['passwordHash'] = make_pbkdf2($newPassword);
    $authStore['updatedAt']    = gmdate('c');

    $encoded = json_encode($authStore, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES);
    if ($encoded === false || file_put_contents($AUTH_FILE, $encoded . "\n", LOCK_EX) === false) {
        send_json(['ok' => false, 'error' => 'password_save_failed'], 500);
    }

    send_json(['ok' => true]);
}

send_json(['ok' => false, 'error' => 'unknown_action'], 404);
