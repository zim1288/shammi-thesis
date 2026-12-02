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

    // Circular sample FIFO queue
    this.sampleQueue = [];
    this.maxQueueSize = 1000;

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
    // attenuate 50/60 Hz mains hum with a two-pass [0.25, 0.5, 0.25] filter, and auto-scale
    const isRawAdc = maxAbs > 10;
    const mean = isRawAdc ? (sum / numeric.length) : 0;
    let processed = numeric.map(n => n - mean);

    if (isRawAdc && processed.length >= 5) {
      for (let pass = 0; pass < 2; pass++) {
        const next = new Array(processed.length);
        next[0] = processed[0];
        next[processed.length - 1] = processed[processed.length - 1];
        for (let i = 1; i < processed.length - 1; i++) {
          next[i] = 0.25 * processed[i - 1] + 0.5 * processed[i] + 0.25 * processed[i + 1];
        }
        processed = next;
      }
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

    // Minimum ADC denominator (400) keeps flat/quiet baseline noise small instead of amplifying it
    const adcScale = isRawAdc ? Math.max(400, maxDev * 1.1) : (maxAbs > 1.15 ? maxDev : 1.0);

    for (let i = 0; i < processed.length; i++) {
      if (this.sampleQueue.length >= this.maxQueueSize) {
        // Drop oldest sample to keep live stream fresh without overflowing queue
        this.sampleQueue.shift();
      }
      const val = processed[i] / adcScale;
      this.sampleQueue.push(val);
    }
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
      } else if (this.lastRealDataTime > 0 && (Date.now() - this.lastRealDataTime) < 6000) {
        // Brief gap between live ESP32 polls: hold flat baseline instead of jumping into synthetic beats
        sampleVal = this.leadDetached ? (Math.random() - 0.5) * 0.06 : 0;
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
