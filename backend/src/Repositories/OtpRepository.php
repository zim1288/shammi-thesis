<?php
namespace App\Repositories;

require_once __DIR__ . '/../Core/MongoConnection.php';

use App\Core\MongoConnection;

/**
 * Repository: OTP Lifecycle, Rate Limiting & Verification Store
 * ESP32 Home Patient Monitoring System
 *
 * Persists OTP sessions and password-reset tokens in MongoDB Atlas
 * (with local JSON fallback) so verification flows remain reliable
 * across Render server restarts and spin-downs.
 */
class OtpRepository {
    private MongoConnection $db;
    private string $collection = 'active_otps';
    private string $filePath;
    public const VALIDITY_WINDOW_SECONDS = 1800; // 30 minutes
    public const RESEND_COOLDOWN_SECONDS = 120;  // 2 minutes

    public function __construct() {
        $this->db = MongoConnection::getInstance();
        $this->filePath = __DIR__ . '/../../data_store/active_otps.json';
        if (!$this->db->isConnected() && !file_exists($this->filePath)) {
            $this->saveStore([]);
        }
    }

    /**
     * Retrieve all active OTP sessions (JSON fallback)
     */
    public function getStore(): array {
        if (!file_exists($this->filePath)) {
            return [];
        }
        $content = file_get_contents($this->filePath);
        $data = json_decode($content, true);
        return is_array($data) ? $data : [];
    }

    /**
     * Persist OTP sessions with exclusive lock (LOCK_EX)
     */
    public function saveStore(array $store): bool {
        return file_put_contents(
            $this->filePath,
            json_encode($store, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES),
            LOCK_EX
        ) !== false;
    }

    /**
     * Find existing OTP entry by email
     */
    public function findByEmail(string $email): ?array {
        $cleanEmail = strtolower(trim($email));
        if (empty($cleanEmail)) {
            return null;
        }

        if ($this->db->isConnected()) {
            try {
                $found = $this->db->findOne($this->collection, ['email' => $cleanEmail]);
                if ($found) {
                    return $found;
                }
            } catch (\Throwable $e) {
                error_log("OTP Mongo find warning: " . $e->getMessage());
            }
        }

        $store = $this->getStore();
        foreach ($store as $entry) {
            if (strcasecmp($entry['email'] ?? '', $cleanEmail) === 0) {
                return $entry;
            }
        }
        return null;
    }

    /**
     * Persist or update an OTP entry by email in MongoDB & local JSON fallback
     */
    private function upsertByEmail(string $cleanEmail, array $record): void {
        if ($this->db->isConnected()) {
            try {
                $existing = $this->db->findOne($this->collection, ['email' => $cleanEmail]);
                if ($existing) {
                    $this->db->update($this->collection, ['email' => $cleanEmail], $record);
                } else {
                    $this->db->insert($this->collection, $record);
                }
                return;
            } catch (\Throwable $e) {
                error_log("OTP Mongo upsert warning: " . $e->getMessage());
            }
        }

        $store = $this->getStore();
        $foundIndex = -1;
        foreach ($store as $idx => $entry) {
            if (strcasecmp($entry['email'] ?? '', $cleanEmail) === 0) {
                $foundIndex = $idx;
                break;
            }
        }

        if ($foundIndex >= 0) {
            $store[$foundIndex] = array_merge($store[$foundIndex], $record);
        } else {
            $store[] = $record;
        }
        $this->saveStore($store);
    }

    /**
     * Request or Resend OTP
     *
     * @return array [success => bool, status => string, error => ?string, code => ?string, wait_seconds => int, expires_in => int]
     */
    public function requestOrResend(string $email, bool $isExplicitResend = false): array {
        $cleanEmail = strtolower(trim($email));
        $now = time();
        $existing = $this->findByEmail($cleanEmail);

        // 1. Rate-Limit Check: 2-minute cooldown between dispatches
        if ($existing && !empty($existing['last_sent_at'])) {
            $elapsed = $now - (int)$existing['last_sent_at'];
            if ($elapsed < self::RESEND_COOLDOWN_SECONDS && $isExplicitResend) {
                $waitRemaining = self::RESEND_COOLDOWN_SECONDS - $elapsed;
                return [
                    'success'      => false,
                    'status'       => 'rate_limited',
                    'error'        => "Rate limit active. Please wait {$waitRemaining} seconds before requesting a new code.",
                    'wait_seconds' => $waitRemaining
                ];
            }
        }

        // 2. 30-Minute Reuse Check (for initial request navigation):
        // If an OTP exists, has not expired, and is not an explicit resend, reuse active session
        if (!$isExplicitResend && $existing && !empty($existing['expires_at']) && $now < (int)$existing['expires_at'] && ($existing['status'] ?? '') === 'active') {
            $remainingValidity = (int)$existing['expires_at'] - $now;
            $cooldownRemaining = max(0, self::RESEND_COOLDOWN_SECONDS - ($now - (int)$existing['last_sent_at']));

            return [
                'success'       => true,
                'status'        => 'active_reused',
                'expires_in'    => $remainingValidity,
                'can_resend_in' => $cooldownRemaining,
                'code'          => $existing['code'],
                'message'       => 'Existing 30-minute verification code is active'
            ];
        }

        // 3. Generate fresh 4-digit code and mark 30-minute window
        $newCode = str_pad((string)random_int(1000, 9999), 4, '0', STR_PAD_LEFT);
        $otpRecord = [
            'email'                  => $cleanEmail,
            'code'                   => $newCode,
            'created_at'             => $now,
            'last_sent_at'           => $now,
            'expires_at'             => $now + self::VALIDITY_WINDOW_SECONDS,
            'status'                 => 'active',
            'reset_token'            => null,
            'reset_token_expires_at' => null
        ];

        $this->upsertByEmail($cleanEmail, $otpRecord);

        return [
            'success'       => true,
            'status'        => 'newly_issued',
            'expires_in'    => self::VALIDITY_WINDOW_SECONDS,
            'can_resend_in' => self::RESEND_COOLDOWN_SECONDS,
            'code'          => $newCode,
            'message'       => 'Verification code dispatched successfully'
        ];
    }

    /**
     * Verify an entered OTP
     *
     * @return array [success => bool, error => ?string, http_code => int]
     */
    public function verify(string $email, string $enteredCode): array {
        $cleanEmail = strtolower(trim($email));
        $cleanCode = trim($enteredCode);
        $now = time();
        $matched = $this->findByEmail($cleanEmail);

        if (!$matched) {
            return [
                'success'   => false,
                'error'     => 'No active verification session found. Please request a verification code.',
                'http_code' => 404
            ];
        }

        if (($matched['status'] ?? '') === 'superseded') {
            return [
                'success'   => false,
                'error'     => 'This verification code has been superseded by a newly requested code. Please enter the latest code.',
                'http_code' => 400
            ];
        }

        if (($matched['status'] ?? '') === 'used') {
            return [
                'success'   => false,
                'error'     => 'This verification code has already been used. Please request a new code.',
                'http_code' => 400
            ];
        }

        if ($now > (int)($matched['expires_at'] ?? 0)) {
            $this->upsertByEmail($cleanEmail, ['status' => 'expired']);
            return [
                'success'   => false,
                'error'     => 'The verification code has expired (30-minute validity limit). Please request a new code.',
                'http_code' => 410,
                'expired'   => true
            ];
        }

        if (($matched['code'] ?? '') !== $cleanCode) {
            return [
                'success'   => false,
                'error'     => 'Incorrect verification code. Please check your email and try again.',
                'http_code' => 400
            ];
        }

        // Success: Mark used and issue single-use reset token (valid for 15 minutes)
        $resetToken = bin2hex(random_bytes(24));
        $this->upsertByEmail($cleanEmail, [
            'status'                 => 'used',
            'verified_at'            => $now,
            'reset_token'            => $resetToken,
            'reset_token_expires_at' => $now + 900 // 15 mins
        ]);

        return [
            'success'     => true,
            'http_code'   => 200,
            'reset_token' => $resetToken
        ];
    }

    /**
     * Validate single-use reset token for an email
     */
    public function verifyResetToken(string $email, string $token): bool {
        $cleanEmail = strtolower(trim($email));
        $cleanToken = trim($token);
        if (empty($cleanEmail) || empty($cleanToken)) {
            return false;
        }

        $now = time();
        $entry = $this->findByEmail($cleanEmail);
        if ($entry && !empty($entry['reset_token']) && hash_equals($entry['reset_token'], $cleanToken)) {
            return !empty($entry['reset_token_expires_at']) && $now <= (int)$entry['reset_token_expires_at'];
        }
        return false;
    }

    /**
     * Invalidate reset token after successful password reset
     */
    public function invalidateResetToken(string $email): bool {
        $cleanEmail = strtolower(trim($email));
        $existing = $this->findByEmail($cleanEmail);
        if (!$existing) {
            return false;
        }

        $this->upsertByEmail($cleanEmail, [
            'reset_token'            => null,
            'reset_token_expires_at' => null
        ]);
        return true;
    }
}
