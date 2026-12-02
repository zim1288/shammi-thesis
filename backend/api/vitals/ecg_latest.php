<?php
/**
 * Controller: Latest Recorded ECG Waveform Batch
 */
require_once __DIR__ . '/../../src/Core/Response.php';
require_once __DIR__ . '/../../src/Core/Request.php';
require_once __DIR__ . '/../../src/Repositories/EcgBatchRepository.php';
require_once __DIR__ . '/../../src/Repositories/PatientRepository.php';

use App\Core\Response;
use App\Core\Request;
use App\Repositories\EcgBatchRepository;
use App\Repositories\PatientRepository;

$request = new Request();
$patientId = $request->get('patient_id', '');
$patientRepo = new PatientRepository();

if (empty($patientId)) {
    $all = $patientRepo->getAll();
    $patientId = !empty($all) ? ($all[0]['id'] ?? $all[0]['patient_code']) : 'UNASSIGNED';
}

$patient = !empty($patientId) ? $patientRepo->findById($patientId) : null;
$targetCode = $patient['patient_code'] ?? null;
$targetId   = $patient['id'] ?? null;

$repo = new EcgBatchRepository();
$recentBatches = [];

if (!empty($targetCode)) {
    $recentBatches = $repo->getRecentBatches($targetCode, 4);
}
if (empty($recentBatches) && !empty($targetId)) {
    $recentBatches = $repo->getRecentBatches($targetId, 4);
}
if (empty($recentBatches) && !empty($patientId)) {
    $recentBatches = $repo->getRecentBatches($patientId, 4);
}

if (empty($recentBatches)) {
    Response::success([
        'has_data' => false,
        'samples'  => [],
        'batches'  => []
    ], 'No ECG batch recorded yet');
}

$latestBatch = $recentBatches[count($recentBatches) - 1];
$formattedBatches = array_map(function($b) {
    return [
        'batch_id'       => $b['id'] ?? '',
        'sample_rate_hz' => $b['sample_rate_hz'] ?? 125,
        'lead_name'      => $b['lead_name'] ?? 'Lead-II',
        'samples'        => $b['samples'] ?? [],
        'created_at'     => $b['created_at'] ?? null
    ];
}, $recentBatches);

Response::success([
    'has_data'       => true,
    'batch_id'       => $latestBatch['id'] ?? '',
    'sample_rate_hz' => $latestBatch['sample_rate_hz'] ?? 125,
    'lead_name'      => $latestBatch['lead_name'] ?? 'Lead-II',
    'samples'        => $latestBatch['samples'] ?? [],
    'batches'        => $formattedBatches
]);
