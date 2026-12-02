<?php
namespace App\Repositories;

require_once __DIR__ . '/../Core/MongoConnection.php';

use App\Core\MongoConnection;

/**
 * Repository: Clinician User Accounts & Credentials Manager
 * ESP32 Home Patient Monitoring System
 *
 * Persists clinician user accounts in MongoDB Atlas (cloud database) so credentials
 * remain permanent across Render server restarts/spin-downs, while keeping
 * local JSON file fallback as an atomic local backup.
 */
class UserRepository {
    private MongoConnection $db;
    private string $collection = 'users';
    private string $filePath;

    public function __construct() {
        $this->db = MongoConnection::getInstance();
        $this->filePath = __DIR__ . '/../../data_store/users.json';

        // Ensure default clinician accounts exist if store is empty
        $this->seedDefaultsIfEmpty();
    }

    /**
     * Seed default doctor accounts if neither MongoDB nor local file has users
     */
    private function seedDefaultsIfEmpty(): void {
        $existingCount = 0;
        try {
            $existingCount = $this->db->count($this->collection);
        } catch (\Throwable $e) {
            $existingCount = count($this->readJson());
        }

        if ($existingCount === 0) {
            $initialPassword = getenv('INITIAL_DOCTOR_PASSWORD') ?: 'Doctor@2026!';
            $defaultUsers = [
                [
                    'id'            => 'USR-001',
                    'username'      => 'doctor@hospital.gov.bd',
                    'email'         => 'doctor@hospital.gov.bd',
                    'password_hash' => password_hash($initialPassword, PASSWORD_DEFAULT),
                    'full_name'     => 'Dr. S. Jenkins, MD',
                    'role'          => 'attending_physician',
                    'ward'          => 'ICU Step-Down',
                    'created_at'    => date('c')
                ],
                [
                    'id'            => 'USR-002',
                    'username'      => 'admin',
                    'email'         => 'admin@monitoring.local',
                    'password_hash' => password_hash($initialPassword, PASSWORD_DEFAULT),
                    'full_name'     => 'Dr. S. Jenkins, MD',
                    'role'          => 'lead_researcher',
                    'ward'          => 'ICU Step-Down',
                    'created_at'    => date('c')
                ]
            ];

            if ($this->db->isConnected()) {
                foreach ($defaultUsers as $u) {
                    try {
                        $this->db->insert($this->collection, $u);
                    } catch (\Throwable $e) {}
                }
            }
            $this->writeJson($defaultUsers);
        }
    }

    private function readJson(): array {
        if (!file_exists($this->filePath)) {
            return [];
        }
        $content = file_get_contents($this->filePath);
        $data = json_decode($content, true);
        return is_array($data) ? $data : [];
    }

    private function writeJson(array $users): bool {
        return file_put_contents(
            $this->filePath,
            json_encode($users, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES),
            LOCK_EX
        ) !== false;
    }

    /**
     * Retrieve all user records
     */
    public function getAll(): array {
        try {
            $mongoUsers = $this->db->query($this->collection);
            if (!empty($mongoUsers)) {
                return $mongoUsers;
            }
        } catch (\Throwable $e) {}

        return $this->readJson();
    }

    /**
     * Persist user records (backward-compatible helper)
     */
    public function saveAll(array $users): bool {
        return $this->writeJson($users);
    }

    /**
     * Find user by username or email (case-insensitive)
     */
    public function findByUsernameOrEmail(string $identifier): ?array {
        $cleanId = trim($identifier);
        if (empty($cleanId)) {
            return null;
        }

        // 1. Direct query in MongoDB
        try {
            $found = $this->db->findOne($this->collection, ['email' => strtolower($cleanId)])
                ?: $this->db->findOne($this->collection, ['username' => $cleanId])
                ?: $this->db->findOne($this->collection, ['email' => $cleanId]);

            if ($found) {
                return $found;
            }
        } catch (\Throwable $e) {}

        // 2. Fallback case-insensitive scan across records
        $users = $this->getAll();
        foreach ($users as $u) {
            if ((!empty($u['username']) && strcasecmp($u['username'], $cleanId) === 0) || 
                (!empty($u['email']) && strcasecmp($u['email'], $cleanId) === 0)) {
                return $u;
            }
        }
        return null;
    }

    /**
     * Verify credentials strictly against bcrypt hash
     */
    public function verifyCredentials(string $identifier, string $plainPassword): ?array {
        $user = $this->findByUsernameOrEmail($identifier);

        if ($user && !empty($user['password_hash'])) {
            if (password_verify($plainPassword, $user['password_hash'])) {
                return $user;
            }
        }

        return null;
    }

    /**
     * Create a new user account (Persists in MongoDB Atlas & local backup)
     */
    public function create(array $userData): ?array {
        $cleanEmail = strtolower(trim($userData['email']));

        // Check if email or username already exists
        if ($this->findByUsernameOrEmail($cleanEmail)) {
            return null; // Already exists
        }

        $userId = 'USR-' . strtoupper(substr(md5(uniqid()), 0, 6));
        $newUser = [
            'id'            => $userId,
            'username'      => $cleanEmail,
            'email'         => $cleanEmail,
            'password_hash' => password_hash($userData['password'], PASSWORD_DEFAULT),
            'full_name'     => trim($userData['name']),
            'role'          => $userData['role'] ?? 'attending_physician',
            'ward'          => $userData['ward'] ?? 'ICU Step-Down',
            'created_at'    => date('c')
        ];

        // 1. Save to MongoDB Atlas (Persistent across Render restarts)
        if ($this->db->isConnected()) {
            try {
                $this->db->insert($this->collection, $newUser);
            } catch (\Throwable $e) {
                error_log("Failed to insert user into MongoDB: " . $e->getMessage());
            }
        }

        // 2. Sync to local JSON backup (in fallback mode insert() skips Mongo and writes directly, so avoid duplicating)
        $localUsers = $this->readJson();
        $existsLocally = false;
        foreach ($localUsers as $lu) {
            if (!empty($lu['email']) && strcasecmp($lu['email'], $cleanEmail) === 0) {
                $existsLocally = true;
                break;
            }
        }
        if (!$existsLocally) {
            $localUsers[] = $newUser;
            $this->writeJson($localUsers);
        }

        return $newUser;
    }

    /**
     * Update user password securely using bcrypt (Persists in MongoDB Atlas & local backup)
     */
    public function updatePassword(string $email, string $newPassword): bool {
        $cleanEmail = strtolower(trim($email));
        $existing = $this->findByUsernameOrEmail($cleanEmail);
        $newHash = password_hash($newPassword, PASSWORD_DEFAULT);
        $updatedAt = date('c');

        if ($existing) {
            // Update in MongoDB
            try {
                $this->db->update(
                    $this->collection,
                    ['email' => $existing['email'] ?? $cleanEmail],
                    ['password_hash' => $newHash, 'updated_at' => $updatedAt]
                );
            } catch (\Throwable $e) {
                error_log("Failed to update password in MongoDB: " . $e->getMessage());
            }

            // Sync local JSON
            $localUsers = $this->readJson();
            foreach ($localUsers as &$u) {
                if ((!empty($u['email']) && strcasecmp($u['email'], $cleanEmail) === 0) ||
                    (!empty($u['username']) && strcasecmp($u['username'], $cleanEmail) === 0)) {
                    $u['password_hash'] = $newHash;
                    $u['updated_at'] = $updatedAt;
                    break;
                }
            }
            unset($u);
            $this->writeJson($localUsers);
            return true;
        }

        // If user wasn't in system yet, create new user entry
        $newUser = [
            'id'            => 'USR-' . strtoupper(substr(md5(uniqid()), 0, 6)),
            'username'      => $cleanEmail,
            'email'         => $cleanEmail,
            'password_hash' => $newHash,
            'full_name'     => 'Dr. ' . ucfirst(explode('@', $cleanEmail)[0]) . ', MD',
            'role'          => 'attending_physician',
            'ward'          => 'ICU Step-Down',
            'created_at'    => $updatedAt,
            'updated_at'    => $updatedAt
        ];

        if ($this->db->isConnected()) {
            try {
                $this->db->insert($this->collection, $newUser);
            } catch (\Throwable $e) {}
        }

        $localUsers = $this->readJson();
        $existsLocally = false;
        foreach ($localUsers as $lu) {
            if (!empty($lu['email']) && strcasecmp($lu['email'], $cleanEmail) === 0) {
                $existsLocally = true;
                break;
            }
        }
        if (!$existsLocally) {
            $localUsers[] = $newUser;
            $this->writeJson($localUsers);
        }

        return true;
    }
}
