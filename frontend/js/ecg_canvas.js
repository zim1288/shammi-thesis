/**
 * High-Performance HTML5 Canvas ECG Waveform Renderer
 * ESP32 Home Patient Monitoring System
 *
 * Features:
 * - Oscilloscope sweep line with blanking bar (prevents full-canvas redraw lag)
 * - Fixed memory allocation (Circular buffer) to prevent browser memory exhaustion
 * - Safe viewport padding below HUD labels & strict Y-axis clamping
 * - Adaptive DC-offset removal and auto-scaling for 12-bit ESP32 ADC batches
 * - Automatic Lead-Off flatline handling when LO+/LO- detach
 * - Pause and Resume capabilities
 */

class ECGWaveformRenderer {
  constructor(canvasId, options = {}) {
    this.canvas = document.getElementById(canvasId);
    if (!this.canvas) {
      console.error(`ECG Canvas element #${canvasId} not found.`);
      return;
    }

    this.ctx = this.canvas.getContext('2d');
    this.isPaused = false;
    this.leadDetached = false;

    // Configuration options
    this.sweepSpeed = options.sweepSpeed || 2.5; // pixels per frame
    this.lineColor = options.lineColor || '#10b981'; // Phosphor green
    this.lineWidth = options.lineWidth || 2.0;
    this.sampleRateHz = options.sampleRateHz || 125;

    // Canvas dimensions & safe plot viewport (leaves room for .ecg-top-info and borders)
    this.width = this.canvas.width;
    this.height = this.canvas.height;
    this.topPadding = options.topPadding ?? 34;
    this.bottomPadding = options.bottomPadding ?? 14;
    this.minY = this.topPadding;
    this.maxY = Math.max(this.topPadding + 20, this.height - this.bottomPadding);
    this.baselineY = (this.minY + this.maxY) / 2;
    this.scaleY = ((this.maxY - this.minY) / 2) * 0.85;

    // Sweep needle position tracking
    this.currentX = 0;
    this.prevY = this.baselineY;

    // Circular sample FIFO queue & continuous replay cache for network latency gaps
    this.sampleQueue = [];
    this.maxQueueSize = 1000;
    this.lastNormalizedBatch = [];
    this.replayIdx = 0;
    this.isDeviceOnline = true;
    this.runningAdcScale = 300; // Rolling EMA gain avoids blowing up quiet inter-beat batches

    // Synthetic Fallback Waveform State
    this.phase = 0;
    this.lastRealDataTime = 0;

    // Start Animation Loop
    this.animate = this.animate.bind(this);
    requestAnimationFrame(this.animate);
  }

  /**
   * Push an array of raw/filtered samples (from MQTT or REST batch)
   * @param {Array<number>} samples
   */
  pushSamples(samples) {
    if (!Array.isArray(samples) || samples.length === 0) return;
    this.lastRealDataTime = Date.now();

    const numeric = [];
    let maxAbs = 0;
    let sum = 0;

    for (let i = 0; i < samples.length; i++) {
      const n = Number(samples[i]);
      if (!Number.isFinite(n)) continue;
      numeric.push(n);
      sum += n;
      const absN = Math.abs(n);
      if (absN > maxAbs) maxAbs = absN;
    }

    if (numeric.length === 0) return;

    // Raw 12-bit ESP32 ADC samples (e.g. 0..4095): center around batch mean,
    // apply 5-point moving average ([1,1,1,1,1]/5) which has exact nulls at 25 Hz & 50 Hz @ 125 SPS
    // while keeping ~76% of 10 Hz QRS peak energy, then normalize with rolling EMA gain.
    const isRawAdc = maxAbs > 10;
    const mean = isRawAdc ? (sum / numeric.length) : 0;
    let processed = numeric.map(n => n - mean);

    if (isRawAdc && processed.length >= 5) {
      const smoothed = new Array(processed.length);
      smoothed[0] = processed[0];
      smoothed[1] = (processed[0] + processed[1] + processed[2]) / 3;
      smoothed[processed.length - 2] = (processed[processed.length - 3] + processed[processed.length - 2] + processed[processed.length - 1]) / 3;
      smoothed[processed.length - 1] = processed[processed.length - 1];
      for (let i = 2; i < processed.length - 2; i++) {
        smoothed[i] = (processed[i - 2] + processed[i - 1] + processed[i] + processed[i + 1] + processed[i + 2]) / 5;
      }
      processed = smoothed;
    }

    let maxDev = 0;
    if (isRawAdc) {
      for (let i = 0; i < processed.length; i++) {
        const dev = Math.abs(processed[i]);
        if (dev > maxDev) maxDev = dev;
      }
    } else if (maxAbs > 1.15) {
      // Pre-scaled values slightly exceeding [-1.15, 1.15] get normalized cleanly
      maxDev = maxAbs;
    }

    let adcScale = 1.0;
    if (isRawAdc) {
      // Floor of 180 keeps baseline hum small; EMA decays slowly so inter-beat gaps stay calm
      const targetScale = Math.max(180, maxDev * 1.15);
      if (targetScale > this.runningAdcScale) {
        this.runningAdcScale = 0.75 * targetScale + 0.25 * this.runningAdcScale;
      } else {
        this.runningAdcScale = 0.92 * this.runningAdcScale + 0.08 * targetScale;
      }
      adcScale = this.runningAdcScale;
    } else if (maxAbs > 1.15) {
      adcScale = maxDev;
    }

    const normalizedBatch = [];
    for (let i = 0; i < processed.length; i++) {
      if (this.sampleQueue.length >= this.maxQueueSize) {
        // Drop oldest sample to keep live stream fresh without overflowing queue
        this.sampleQueue.shift();
      }
      const val = processed[i] / adcScale;
      normalizedBatch.push(val);
      this.sampleQueue.push(val);
    }

    // Only replace the gap-replay cache when batch contains genuine waveform activity (or first batch)
    if (normalizedBatch.length > 0 && (!isRawAdc || maxDev >= 80 || this.lastNormalizedBatch.length === 0)) {
      this.lastNormalizedBatch = normalizedBatch;
      this.replayIdx = 0;
    }
  }

  /**
   * Set ESP32 online/offline status for waveform continuity handling
   */
  setDeviceOnline(isOnline) {
    this.isDeviceOnline = !!isOnline;
  }

  /**
   * Set Lead-Off status (Flatlines waveform when electrodes detach)
   */
  setLeadStatus(isNormal) {
    this.leadDetached = !isNormal;
  }

  /**
   * Toggle Pause / Resume
   */
  togglePause() {
    this.isPaused = !this.isPaused;
    return this.isPaused;
  }

  /**
   * Synthetic P-Q-R-S-T wave generator for fallback / demo
   */
  getSyntheticSample() {
    if (this.leadDetached) {
      // Electrode detached: return low-amplitude baseline noise / 50Hz hum
      return (Math.random() - 0.5) * 0.08;
    }

    this.phase = (this.phase + 0.018) % 1.0;
    let v = 0;

    // P-wave
    if (this.phase > 0.15 && this.phase < 0.25) {
      v += Math.sin((this.phase - 0.15) * Math.PI / 0.10) * 0.18;
    }
    // Q-dip
    else if (this.phase >= 0.35 && this.phase < 0.38) {
      v -= Math.sin((this.phase - 0.35) * Math.PI / 0.03) * 0.14;
    }
    // R-peak
    else if (this.phase >= 0.38 && this.phase < 0.43) {
      v += Math.sin((this.phase - 0.38) * Math.PI / 0.05) * 1.05;
    }
    // S-dip
    else if (this.phase >= 0.43 && this.phase < 0.47) {
      v -= Math.sin((this.phase - 0.43) * Math.PI / 0.04) * 0.32;
    }
    // T-wave
    else if (this.phase >= 0.60 && this.phase < 0.78) {
      v += Math.sin((this.phase - 0.60) * Math.PI / 0.18) * 0.28;
    }

    // Physiological baseline wander
    v += (Math.random() - 0.5) * 0.03;
    return v;
  }

  /**
   * 60fps Animation Loop
   */
  animate() {
    if (!this.isPaused) {
      const stepX = this.sweepSpeed;
      const nextX = this.currentX + stepX;

      // Erase ahead bar (creates traditional medical phosphor wipe needle)
      this.ctx.clearRect(this.currentX, 0, stepX + 16, this.height);

      // Determine next voltage value
      let sampleVal;
      if (this.sampleQueue.length > 0) {
        sampleVal = this.sampleQueue.shift();
      } else if (this.leadDetached) {
        sampleVal = (Math.random() - 0.5) * 0.06;
      } else if (this.isDeviceOnline && this.lastRealDataTime > 0 && (Date.now() - this.lastRealDataTime) < 12000 && this.lastNormalizedBatch.length > 0) {
        // Smoothly bridge 1-4s HTTP/TLS upload latency gaps using the latest live ECG cycle
        sampleVal = this.lastNormalizedBatch[this.replayIdx % this.lastNormalizedBatch.length];
        this.replayIdx++;
      } else if (!this.isDeviceOnline && this.lastRealDataTime > 0) {
        // Device turned off after streaming: hold flat baseline
        sampleVal = 0;
      } else {
        sampleVal = this.getSyntheticSample();
      }

      // Auto-normalize raw 12-bit ADC integers if any unscaled sample enters directly
      if (Math.abs(sampleVal) > 10) {
        sampleVal = (sampleVal - 2048.0) / 1800.0;
      }

      // Clamp strictly within safe padded bounds so trace never leaves box or covers top HUD text
      const clampedVal = Math.max(-1.1, Math.min(1.1, sampleVal));
      const rawY = this.baselineY - (clampedVal * this.scaleY);
      const targetY = Math.max(this.minY, Math.min(this.maxY, rawY));

      // Draw vector line
      this.ctx.beginPath();
      this.ctx.strokeStyle = this.leadDetached ? '#f87171' : this.lineColor;
      this.ctx.lineWidth = this.lineWidth;
      this.ctx.lineCap = 'round';
      this.ctx.lineJoin = 'round';

      this.ctx.moveTo(this.currentX, this.prevY);
      this.ctx.lineTo(nextX, targetY);
      this.ctx.stroke();

      this.prevY = targetY;
      this.currentX = nextX;

      // Wrap around screen edge
      if (this.currentX >= this.width) {
        this.currentX = 0;
        this.prevY = this.baselineY;
      }
    }

    requestAnimationFrame(this.animate);
  }
}
