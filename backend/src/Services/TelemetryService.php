<?php
namespace App\Services;

require_once __DIR__ . '/../../config/app.php';
require_once __DIR__ . '/../Repositories/PatientRepository.php';
require_once __DIR__ . '/../Repositories/DeviceRepository.php';
require_once __DIR__ . '/../Repositories/VitalsRepository.php';
require_once __DIR__ . '/../Repositories/BloodPressureRepository.php';
require_once __DIR__ . '/../Repositories/AlertRepository.php';

use App\Repositories\PatientRepository;
use App\Repositories\DeviceRepository;
use App\Repositories\VitalsRepository;
use App\Repositories\BloodPressureRepository;
use App\Repositories\AlertRepository;

/**
 * Telemetry Aggregator for Dashboard Views
 */
class TelemetryService {
    private PatientRepository $patientRepo;
    private DeviceRepository $deviceRepo;
    private VitalsRepository $vitalsRepo;
    private BloodPressureRepository $bpRepo;
    private AlertRepository $alertRepo;

    public function __construct() {
        $this->patientRepo = new PatientRepository();
        $this->deviceRepo  = new DeviceRepository();
        $this->vitalsRepo  = new VitalsRepository();
        $this->bpRepo      = new BloodPressureRepository();
        $this->alertRepo   = new AlertRepository();
    }

    /**
     * Evaluate physiological risk tier strictly from positive (> 0) vital signs.
     */
    public static function evaluatePhysiologicalRisk(string $baseRisk, ?array $latestVitals): string {
        $map = ['critical' => 'Critical', 'caution' => 'Caution', 'warning' => 'Caution'];
        $risk = $map[strtolower(trim($baseRisk))] ?? 'Normal';

        if (!$latestVitals) {
            return $risk;
        }

        $ecgHr = (isset($latestVitals['ecg_heart_rate']) && (int)$latestVitals['ecg_heart_rate'] > 0)
            ? (int)$latestVitals['ecg_heart_rate']
            : null;
        $ppgPr = (isset($latestVitals['max30102_pulse_rate']) && (int)$latestVitals['max30102_pulse_rate'] > 0)
            ? (int)$latestVitals['max30102_pulse_rate']
            : null;
        $hr = $ecgHr ?? $ppgPr;

        $rawSpo2 = $latestVitals['spo2'] ?? null;
        $spo2 = ($rawSpo2 !== null && (float)$rawSpo2 > 0) ? (float)$rawSpo2 : null;

        if (($spo2 !== null && $spo2 < 93) || ($hr !== null && ($hr > 115 || $hr < 48))) {
            return 'Critical';
        }
        if (($spo2 !== null && $spo2 < 95) || ($hr !== null && ($hr > 100 || $hr < 55))) {
            return ($risk === 'Critical') ? 'Critical' : 'Caution';
        }

        return $risk;
    }

    public function getDashboardTelemetry(string $patientId): array {
        // 1. Patient Profile
        $patient = null;
        if (!empty($patientId) && $patientId !== 'PT-8802') {
            $patient = $this->patientRepo->findById($patientId);
        }
        if (!$patient) {
            $all = $this->patientRepo->getAll();
            if (!empty($all)) {
                $patient = $all[0];
            } else {
                $patient = [
                    'id'           => $patientId ?: 'UNASSIGNED',
                    'patient_code' => $patientId ?: 'UNASSIGNED',
                    'full_name'    => 'No Active Patient Selected',
                    'ward_origin'  => 'None',
                    'room_bed'     => 'No Ward Bed Assigned',
                    'age'          => '--',
                    'gender'       => 'N/A',
                    'medical_notes'=> 'No active patient profile found in database. Please enroll a patient from the Patient Roster.'
                ];
            }
        }

        // 2. Hardware Device State
        $assignedDeviceUid = $patient['assigned_device_uid'] ?? 'ESP32-NODE-01';
        $device = $this->deviceRepo->findByUid($assignedDeviceUid) ?: [
            'device_uid'     => $assignedDeviceUid,
            'status'         => 'offline',
            'battery_level'  => null,
            'wifi_rssi'      => null,
            'last_heartbeat' => null
        ];

        // Heartbeat timeout check (offline if no message in last 35 seconds)
        if (!empty($device['last_heartbeat'])) {
            $lastTime = strtotime($device['last_heartbeat']);
            if ((time() - $lastTime) > 35) {
                $device['status'] = 'offline';
            }
        }

        // 3. Latest Automatic Sensor Vitals (Supports both patient_code like PT-8893 and MongoDB ObjectId)
        $targetCode = $patient['patient_code'] ?? null;
        $targetId   = $patient['id'] ?? $patientId;

        $latestVitals = ($targetCode ? $this->vitalsRepo->getLatestByPatient($targetCode) : null)
            ?: $this->vitalsRepo->getLatestByPatient($targetId)
            ?: $this->vitalsRepo->getLatestByPatient($patientId);

        // 4. Latest Manual BP Record (Strictly Separated)
        $latestManualBp = ($targetCode ? $this->bpRepo->getLatest($targetCode) : null)
            ?: $this->bpRepo->getLatest($targetId)
            ?: $this->bpRepo->getLatest($patientId);

        // 5. Active Alerts Count
        $activeAlerts = ($targetCode ? $this->alertRepo->countActive($targetCode) : 0)
            ?: $this->alertRepo->countActive($targetId)
            ?: $this->alertRepo->countActive($patientId);

        // 6. Dynamic Physiological Risk Tier (shared with Patient Roster calculation)
        $patient['risk_status'] = self::evaluatePhysiologicalRisk(
            (string)($patient['risk_status'] ?? 'Normal'),
            $latestVitals
        );

        return [
            'prototype_notice'    => \SYSTEM_NOTICE,
            'patient'             => $patient,
            'device'              => $device,
            'latest_vitals'       => $latestVitals,
            'latest_manual_bp'    => $latestManualBp,
            'active_alerts_count' => $activeAlerts,
            'server_time'         => date('c')
        ];
    }
}
