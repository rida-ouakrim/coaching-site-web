<?php
/**
 * Termin- & Lead-Formular Mailer
 * Sendet alle Anfragen direkt an info@jamalbouassiria.de
 */

declare(strict_types=1);

header('Content-Type: application/json; charset=UTF-8');
header('X-Content-Type-Options: nosniff');

if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    http_response_code(405);
    echo json_encode(['ok' => false, 'error' => 'method_not_allowed']);
    exit;
}

$raw = file_get_contents('php://input');
$data = json_decode($raw ?: '', true);
if (!is_array($data)) {
    $data = $_POST;
}

// Anti-spam honeypot check
if (!empty($data['bot_trap'])) {
    echo json_encode(['ok' => true, 'filtered' => true]);
    exit;
}

function clean_header_value(string $val): string {
    return trim(str_replace(["\r", "\n", "\0", "%0a", "%0d"], ' ', $val));
}

function clean_text($val, int $maxLen = 600): string {
    $str = trim((string)($val ?? ''));
    if (function_exists('mb_substr')) {
        return mb_substr($str, 0, $maxLen, 'UTF-8');
    }
    return substr($str, 0, $maxLen);
}

$formType = ($data['form_type'] ?? 'booking') === 'lead' ? 'lead' : 'booking';
$name     = clean_header_value(clean_text($data['name'] ?? '', 100));
$email    = clean_header_value(clean_text($data['email'] ?? '', 120));
$siteLang = clean_text($data['site_language'] ?? 'de', 10);

if (!$email || !filter_var($email, FILTER_VALIDATE_EMAIL)) {
    http_response_code(422);
    echo json_encode(['ok' => false, 'error' => 'invalid_email']);
    exit;
}

$recipient = 'info@jamalbouassiria.de';
$fromEmail = 'noreply@jamalbouassiria.de';
$timestamp = date('d.m.Y H:i');

if ($formType === 'booking') {
    $phone     = clean_text($data['phone'] ?? '', 50);
    $slot      = clean_text($data['slot'] ?? '', 80);
    $language  = clean_text($data['language'] ?? 'Deutsch', 50);
    $status    = clean_text($data['status'] ?? '', 250);
    $challenge = clean_text($data['challenge'] ?? '', 250);
    $timeline  = clean_text($data['timeline'] ?? '', 120);
    $notes     = clean_text($data['notes'] ?? '', 1000);

    if (!$name || !$phone) {
        http_response_code(422);
        echo json_encode(['ok' => false, 'error' => 'missing_fields']);
        exit;
    }

    $subjectText = "Neue Terminanfrage: {$name} ({$slot})";
    $rows = [
        'Vollständiger Name'       => $name,
        'Telefon / WhatsApp'       => $phone,
        'E-Mail-Adresse'           => $email,
        'Wunschzeit (Rückruf)'     => $slot,
        'Beratungssprache'         => $language,
        'Aktuelle Situation'       => $status,
        'Größte Herausforderung'   => $challenge,
        'Start-Zeitrahmen'         => $timeline,
        'Notiz zum Vorhaben'       => $notes !== '' ? $notes : '– Keine Angabe –',
        'Website-Sprache'          => strtoupper($siteLang),
        'Eingegangen am'           => $timestamp . ' Uhr',
    ];
} else {
    $subjectText = 'Neue Leitfaden-Anfrage: ' . ($name !== '' ? $name : $email);
    $rows = [
        'Vorname'         => $name !== '' ? $name : '– Keine Angabe –',
        'E-Mail-Adresse'  => $email,
        'Website-Sprache' => strtoupper($siteLang),
        'Eingegangen am'  => $timestamp . ' Uhr',
    ];
}

$rowsHtml = '';
$plainLines = [];
foreach ($rows as $label => $value) {
    $safeLabel = htmlspecialchars($label, ENT_QUOTES, 'UTF-8');
    $safeVal   = nl2br(htmlspecialchars($value, ENT_QUOTES, 'UTF-8'));
    $rowsHtml .= "<tr>
        <td style='padding:10px 14px;border-bottom:1px solid #e2e8f0;font-weight:700;color:#1e293b;width:36%;vertical-align:top;'>{$safeLabel}</td>
        <td style='padding:10px 14px;border-bottom:1px solid #e2e8f0;color:#0f172a;'>{$safeVal}</td>
    </tr>";
    $plainLines[] = "{$label}: {$value}";
}

$heading = $formType === 'booking'
    ? 'Neue Terminanfrage über coaching.jamalbouassiria.de'
    : 'Neue Leitfaden-Anmeldung über coaching.jamalbouassiria.de';

$htmlBody = "<!DOCTYPE html>
<html lang='de'>
<head><meta charset='UTF-8'></head>
<body style='margin:0;padding:24px;background:#f1f5f9;font-family:Arial,Helvetica,sans-serif;color:#0f172a;'>
  <div style='max-width:640px;margin:0 auto;background:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #cbd5e1;'>
    <div style='background:#08101c;padding:20px 24px;color:#ffffff;'>
      <h2 style='margin:0;font-size:18px;color:#dab269;'>Dr. Jamal Bouassiria · Coaching</h2>
      <p style='margin:6px 0 0;font-size:13px;color:#cbd5e1;'>{$heading}</p>
    </div>
    <table style='width:100%;border-collapse:collapse;font-size:14px;'>
      {$rowsHtml}
    </table>
    <div style='padding:14px 24px;background:#f8fafc;font-size:12px;color:#64748b;'>
      Direkt antworten (Reply-To) sendet Ihre Antwort direkt an: {$email}
    </div>
  </div>
</body>
</html>";

$encodedSubject = '=?UTF-8?B?' . base64_encode($subjectText) . '?=';
$replyName = preg_replace('/[<>:"\\\\]/', '', $name !== '' ? $name : $email);
$headers = [
    'MIME-Version: 1.0',
    'Content-Type: text/html; charset=UTF-8',
    "From: Dr. Jamal Bouassiria Coaching <{$fromEmail}>",
    "Reply-To: {$replyName} <{$email}>",
    'X-Mailer: PHP/' . phpversion(),
];

$sent = @mail($recipient, $encodedSubject, $htmlBody, implode("\r\n", $headers));

if ($sent) {
    echo json_encode(['ok' => true, 'method' => 'php']);
} else {
    http_response_code(500);
    echo json_encode(['ok' => false, 'error' => 'mail_failed']);
}
