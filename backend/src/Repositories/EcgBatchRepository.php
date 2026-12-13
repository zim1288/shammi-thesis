<?php
namespace App\Repositories;

require_once __DIR__ . '/../Core/MongoConnection.php';

use App\Core\MongoConnection;

/**
 * High-Speed ECG Waveform Batch Repository
 */
class EcgBatchRepository {
    private MongoConnection $db;
    private string $collection = 'ecg_batches';

    public function __construct() {
        $this->db = MongoConnection::getInstance();
    }

    public function insertBatch(array $batch): string {
        if (empty($batch['created_at'])) {
            $batch['created_at'] = (new \DateTimeImmutable())->format('Y-m-d\TH:i:s.uP');
        }
        return $this->db->insert($this->collection, $batch);
    }

    public function getLatestBatch(string $patientId): ?array {
        return $this->db->findOne(
            $this->collection,
            ['patient_id' => $patientId],
            ['sort' => ['created_at' => -1]]
        );
    }

    /**
     * Retrieve recent ECG waveform batches in chronological order
     */
    public function getRecentBatches(string $patientId, int $limit = 4): array {
        $batches = $this->db->query(
            $this->collection,
            ['patient_id' => $patientId],
            [
                'sort'  => ['created_at' => -1],
                'limit' => $limit
            ]
        );
        return array_reverse($batches);
    }
}
