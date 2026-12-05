<?php
declare(strict_types=1);

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store, private');

const MAX_BODY_BYTES = 7 * 1024 * 1024;
const MAX_AUDIO_BYTES = 5 * 1024 * 1024;

function respond(int $status, array $payload): void
{
    http_response_code($status);
    $json = json_encode($payload, JSON_INVALID_UTF8_SUBSTITUTE);
    echo $json === false ? '{"error":"server_error"}' : $json;
    exit;
}

function failRequest(int $status, string $error, string $message, ?string $id): void
{
    respond($status, [
        'id' => $id,
        'user' => '',
        'text' => '',
        'audio' => '',
        'error' => $error,
        'message' => $message,
    ]);
}

function postApi(string $url, array $headers, $fields, int $timeout): array
{
    $handle = curl_init($url);
    curl_setopt_array($handle, [
        CURLOPT_POST => true,
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_HTTPHEADER => $headers,
        CURLOPT_POSTFIELDS => $fields,
        CURLOPT_CONNECTTIMEOUT => 15,
        CURLOPT_TIMEOUT => $timeout,
    ]);

    $body = curl_exec($handle);
    if ($body === false) {
        error_log('Gash AI outbound request failed: ' . curl_error($handle));
        curl_close($handle);
        return [0, ''];
    }

    $status = (int) curl_getinfo($handle, CURLINFO_RESPONSE_CODE);
    curl_close($handle);
    return [$status, $body];
}

function valueFromConfig(array $config, string $key): string
{
    $value = $config[$key] ?? '';
    return is_string($value) ? trim($value) : '';
}

function isPlaceholder(string $value): bool
{
    return $value === '' || in_array(strtolower($value), [
        'your_groq_api_key',
        'your_elevenlabs_api_key',
        'your_elevenlabs_voice_id',
        'placeholder',
    ], true);
}

if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST') {
    failRequest(405, 'invalid_request', 'This endpoint accepts POST requests only.', null);
}

$origin = $_SERVER['HTTP_ORIGIN'] ?? '';
$host = strtolower((string) ($_SERVER['HTTP_HOST'] ?? ''));
if (strpos($host, ':') !== false) {
    $host = explode(':', $host, 2)[0];
}
if ($origin !== '') {
    $originHost = parse_url($origin, PHP_URL_HOST);
    if (!is_string($originHost) || strtolower($originHost) !== $host) {
        failRequest(403, 'invalid_request', 'Requests must come from this site.', null);
    }
}

$contentType = strtolower(trim(explode(';', $_SERVER['CONTENT_TYPE'] ?? '')[0]));
if ($contentType !== 'application/json') {
    failRequest(415, 'invalid_request', 'Send the request as JSON.', null);
}

$contentLength = (int) ($_SERVER['CONTENT_LENGTH'] ?? 0);
if ($contentLength > MAX_BODY_BYTES) {
    failRequest(413, 'invalid_request', 'The recording is too large.', null);
}

$rawBody = file_get_contents('php://input');
if ($rawBody === false || strlen($rawBody) > MAX_BODY_BYTES) {
    failRequest(413, 'invalid_request', 'The recording is too large.', null);
}

$request = json_decode($rawBody, true);
if (!is_array($request)) {
    failRequest(400, 'invalid_request', 'The request could not be read.', null);
}

$id = isset($request['id']) && is_string($request['id']) ? substr($request['id'], 0, 100) : null;
$configPath = __DIR__ . DIRECTORY_SEPARATOR . 'config.php';
if (!is_file($configPath)) {
    failRequest(503, 'server_error', 'Create config.php from config.example.php and add the API credentials.', $id);
}

$config = require $configPath;
if (!is_array($config)) {
    failRequest(500, 'server_error', 'The server configuration is invalid.', $id);
}

$groqKey = valueFromConfig($config, 'groq_api_key');
if (isPlaceholder($groqKey)) {
    failRequest(503, 'server_error', 'Add GROQ_API_KEY to config.php.', $id);
}
if (!function_exists('curl_init')) {
    failRequest(500, 'server_error', 'PHP cURL must be enabled by the hosting provider.', $id);
}

$audioBase64 = $request['audio'] ?? '';
$mime = $request['mime'] ?? '';
if (!is_string($audioBase64) || !is_string($mime) || $audioBase64 === '') {
    failRequest(400, 'invalid_request', 'The recording is missing.', $id);
}

$audioBytes = base64_decode($audioBase64, true);
if ($audioBytes === false || $audioBytes === '') {
    failRequest(400, 'invalid_request', 'The recording data is invalid.', $id);
}
if (strlen($audioBytes) > MAX_AUDIO_BYTES) {
    failRequest(413, 'invalid_request', 'The recording is too large.', $id);
}

$mime = strtolower(trim(explode(';', $mime)[0]));
$extensions = [
    'audio/webm' => 'webm',
    'audio/mp4' => 'mp4',
    'audio/ogg' => 'ogg',
    'audio/wav' => 'wav',
    'audio/x-wav' => 'wav',
    'audio/mpeg' => 'mp3',
];
if (!isset($extensions[$mime])) {
    failRequest(415, 'invalid_request', 'This browser recording format is not supported.', $id);
}

$tempFile = tempnam(sys_get_temp_dir(), 'gash-audio-');
if ($tempFile === false || file_put_contents($tempFile, $audioBytes) === false) {
    if (is_string($tempFile) && is_file($tempFile)) {
        unlink($tempFile);
    }
    failRequest(500, 'server_error', 'The recording could not be prepared on the server.', $id);
}

$upload = new CURLFile($tempFile, $mime, 'recording.' . $extensions[$mime]);
[$sttStatus, $sttBody] = postApi(
    'https://api.groq.com/openai/v1/audio/transcriptions',
    ['Authorization: Bearer ' . $groqKey],
    [
        'file' => $upload,
        'model' => 'whisper-large-v3-turbo',
        'response_format' => 'json',
        'temperature' => '0.0',
    ],
    90
);
unlink($tempFile);

if ($sttStatus < 200 || $sttStatus >= 300) {
    error_log('Groq transcription returned HTTP ' . $sttStatus);
    failRequest(502, 'stt_failed', 'Groq speech recognition failed. Check the API key and try again.', $id);
}

$transcription = json_decode($sttBody, true);
$userText = is_array($transcription) && isset($transcription['text']) && is_string($transcription['text'])
    ? trim($transcription['text'])
    : '';
if ($userText === '') {
    failRequest(422, 'no_speech', 'No speech was detected in the recording.', $id);
}

$systemMessage = 'You are Gash AI, a warm, quick and friendly voice assistant. Your answers are read aloud, '
    . 'so reply in 1-3 short spoken sentences of plain text. No markdown, lists, emojis or symbols '
    . 'unless the user asks for detail.';
$messages = [['role' => 'system', 'content' => $systemMessage]];
$history = $request['history'] ?? [];
if (is_array($history)) {
    foreach (array_slice($history, -10) as $item) {
        if (!is_array($item) || !isset($item['role'], $item['content'])) {
            continue;
        }
        $role = $item['role'];
        $content = $item['content'];
        if (!in_array($role, ['user', 'assistant'], true) || !is_string($content) || $content === '') {
            continue;
        }
        $messages[] = ['role' => $role, 'content' => substr($content, 0, 5000)];
    }
}
$messages[] = ['role' => 'user', 'content' => $userText];

$chatPayload = json_encode([
    'model' => 'openai/gpt-oss-20b',
    'messages' => $messages,
    'max_tokens' => 300,
    'temperature' => 0.3,
], JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE);
if ($chatPayload === false) {
    failRequest(500, 'server_error', 'The conversation could not be prepared.', $id);
}

[$chatStatus, $chatBody] = postApi(
    'https://api.groq.com/openai/v1/chat/completions',
    ['Authorization: Bearer ' . $groqKey, 'Content-Type: application/json'],
    $chatPayload,
    60
);
if ($chatStatus < 200 || $chatStatus >= 300) {
    error_log('Groq chat completion returned HTTP ' . $chatStatus);
    failRequest(502, 'llm_failed', 'Groq could not create a reply. Check the API key and try again.', $id);
}

$completion = json_decode($chatBody, true);
$answer = $completion['choices'][0]['message']['content'] ?? '';
$answer = is_string($answer) ? trim($answer) : '';
if ($answer === '') {
    failRequest(502, 'llm_failed', 'Groq returned an empty reply. Please try again.', $id);
}

$elevenLabsKey = valueFromConfig($config, 'elevenlabs_api_key');
$voiceId = valueFromConfig($config, 'elevenlabs_voice_id');
$elevenLabsModel = valueFromConfig($config, 'elevenlabs_model');
$audio = '';
$voice = 'default';
$voiceError = null;

if (!isPlaceholder($elevenLabsKey) && strpos($elevenLabsKey, 'sk_') === 0 && !isPlaceholder($voiceId)) {
    $ttsPayload = json_encode([
        'text' => $answer,
        'model_id' => $elevenLabsModel !== '' ? $elevenLabsModel : 'eleven_multilingual_v2',
        'voice_settings' => [
            'stability' => 0.45,
            'similarity_boost' => 0.85,
            'style' => 0.2,
            'use_speaker_boost' => true,
        ],
    ], JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE);

    if ($ttsPayload !== false) {
        [$ttsStatus, $ttsBody] = postApi(
            'https://api.elevenlabs.io/v1/text-to-speech/' . rawurlencode($voiceId) . '?output_format=mp3_44100_128',
            ['xi-api-key: ' . $elevenLabsKey, 'Content-Type: application/json', 'Accept: audio/mpeg'],
            $ttsPayload,
            60
        );
        if ($ttsStatus >= 200 && $ttsStatus < 300 && $ttsBody !== '') {
            $audio = base64_encode($ttsBody);
            $voice = 'clone';
        } else {
            error_log('ElevenLabs TTS returned HTTP ' . $ttsStatus);
            $voiceError = $ttsStatus === 401 || $ttsStatus === 403
                ? 'ElevenLabs rejected the key or voice permissions; using your browser voice.'
                : 'ElevenLabs voice generation failed; using your browser voice.';
        }
    } else {
        $voiceError = 'ElevenLabs request could not be prepared; using your browser voice.';
    }
} else {
    $voiceError = 'Set the ElevenLabs API key and voice ID in config.php to use your configured voice.';
}

respond(200, [
    'id' => $id,
    'user' => $userText,
    'text' => $answer,
    'audio' => $audio,
    'voice' => $voice,
    'voice_error' => $voiceError,
]);
