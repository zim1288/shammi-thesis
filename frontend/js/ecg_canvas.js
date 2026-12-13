/**
 * High-Performance HTML5 Canvas ECG Waveform Renderer
 * ESP32 Home Patient Monitoring System
 *
 * Features:
 * - Real-time 125 Hz synchronized oscilloscope sweep with blanking bar
 * - Isoelectric baseline continuity (running median tracker eliminates 1s batch seam steps)
 * - Adaptive continuous filtering (full 25/50 Hz notch when noisy, crisp QRS preservation when clean)
 * - Rolling EMA auto-gain & flat isoelectric gap handling (never loops out-of-phase fragments)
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
    this.sampleRateHz = options.sampleRateHz || 125;
    // Horizontal advance per sample: ~1.5 px/sample => ~187.5 px/s (~5.87s visible across 1100px canvas)
    this.pxPerSample = options.pxPerSample || ((options.sweepSpeed ? options.sweepSpeed * 0.68 : 1.5));
    this.sweepSpeed = options.sweepSpeed || 2.5;
    this.lineColor = options.lineColor || '#10b981';
    this.lineWidth = options.lineWidth || 2.0;

    // Canvas dimensions & safe plot viewport (leaves room for .ecg-top-info and borders)
    this.width = this.canvas.width;
    this.height = this.canvas.height;
    this.topPadding = options.topPadding ?? 34;
    this.bottomPadding = options.bottomPadding ?? 14;
    this.minY = this.topPadding;
    this.maxY = Math.max(this.topPadding + 20, this.height - this.bottomPadding);
    this.baselineY = (this.minY + this.maxY) / 2;
    this.scaleY = ((this.maxY - this.minY) / 2) * 0.85;

    // Sweep needle & real-time delta-time state
    this.currentX = 0;
    this.prevY = this.baselineY;
    this.lastFrameMs = null;
    this.sampleAccumulator = 0;
    this.lastRenderedVal = 0;

    // Circular sample FIFO queue & stateful DSP filters across batch seams
    this.sampleQueue = [];
    this.maxQueueSize = 750;
    this.lastNormalizedBatch = [];
    this.isDeviceOnline = true;
    this.runningAdcScale = 300;
    this.runningAdcBaseline = null;
    this.rawHistory = []; // Last 4 raw samples across batch boundaries

    // Synthetic Fallback Waveform State (used only before first real ESP32 packet arrives)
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

    for (let i = 0; i < samples.length; i++) {
      const n = Number(samples[i]);
      if (!Number.isFinite(n)) continue;
      numeric.push(n);
      const absN = Math.abs(n);
      if (absN > maxAbs) maxAbs = absN;
    }

    if (numeric.length === 0) return;

    // 1. Continuous cross-batch filtering (preserves sharp QRS when clean, kills 25/50 Hz ripple when noisy)
    const isRawAdc = maxAbs > 10;
    let processed;

    if (isRawAdc) {
      // Measure high-frequency alternans vs peak swing to decide between gentle de-glitch vs full 5-tap notch
      let hfDiffSum = 0;
      let minV = numeric[0];
      let maxV = numeric[0];
      for (let i = 0; i < numeric.length; i++) {
        if (numeric[i] < minV) minV = numeric[i];
        if (numeric[i] > maxV) maxV = numeric[i];
        if (i >= 2) {
          hfDiffSum += Math.abs(numeric[i] - 2 * numeric[i - 1] + numeric[i - 2]);
        }
      }
      const swing = Math.max(1, maxV - minV);
      const avgHfRatio = numeric.length > 2 ? (hfDiffSum / (numeric.length - 2)) / swing : 0;
      const useStrongNotch = (avgHfRatio > 0.18) || (swing < 120);

      const padded = this.rawHistory.concat(numeric);
      const offset = this.rawHistory.length;
      const filteredRaw = new Array(numeric.length);

      for (let i = 0; i < numeric.length; i++) {
        const pIdx = offset + i;
        if (useStrongNotch && pIdx >= 4) {
          filteredRaw[i] = (
            padded[pIdx - 4] + padded[pIdx - 3] + padded[pIdx - 2] + padded[pIdx - 1] + padded[pIdx]
          ) / 5;
        } else if (pIdx >= 2) {
          filteredRaw[i] = 0.15 * padded[pIdx - 2] + 0.70 * padded[pIdx - 1] + 0.15 * padded[pIdx];
        } else if (pIdx >= 1) {
          filteredRaw[i] = 0.30 * padded[pIdx - 1] + 0.70 * padded[pIdx];
        } else {
          filteredRaw[i] = padded[pIdx];
        }
      }
      this.rawHistory = numeric.slice(-4);

      // 2. Estimate isoelectric baseline via batch median (immune to QRS peaks shifting batch mean)
      const sorted = filteredRaw.slice().sort((a, b) => a - b);
      const batchMedian = sorted[Math.floor(sorted.length / 2)];
      if (this.runningAdcBaseline === null) {
        this.runningAdcBaseline = batchMedian;
      } else {
        this.runningAdcBaseline = 0.75 * this.runningAdcBaseline + 0.25 * batchMedian;
      }

      processed = filteredRaw.map(n => n - this.runningAdcBaseline);
    } else {
      processed = numeric.slice();
    }

    // 3. Rolling EMA gain tracker so quiet baseline periods stay flat & R-peaks stay consistent
    let maxDev = 0;
    if (isRawAdc) {
      for (let i = 0; i < processed.length; i++) {
        const dev = Math.abs(processed[i]);
        if (dev > maxDev) maxDev = dev;
      }
    } else if (maxAbs > 1.15) {
      maxDev = maxAbs;
    }

    let adcScale = 1.0;
    if (isRawAdc) {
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
        this.sampleQueue.shift();
      }
      const val = processed[i] / adcScale;
      normalizedBatch.push(val);
      this.sampleQueue.push(val);
    }

    if (normalizedBatch.length > 0 && (!isRawAdc || maxDev >= 80 || this.lastNormalizedBatch.length === 0)) {
      this.lastNormalizedBatch = normalizedBatch;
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
    if (!this.isPaused) {
      this.lastFrameMs = null;
    }
    return this.isPaused;
  }

  /**
   * Synthetic P-Q-R-S-T wave generator for initial boot preview before hardware connects
   */
  getSyntheticSample() {
    if (this.leadDetached) {
      return (Math.random() - 0.5) * 0.04;
    }

    // Advance phase at ~72 BPM equivalent when stepped at 125 Hz (0.0096 per sample)
    this.phase = (this.phase + 0.0096) % 1.0;
    let v = 0;

    if (this.phase > 0.15 && this.phase < 0.25) {
      v += Math.sin((this.phase - 0.15) * Math.PI / 0.10) * 0.18;
    } else if (this.phase >= 0.35 && this.phase < 0.38) {
      v -= Math.sin((this.phase - 0.35) * Math.PI / 0.03) * 0.14;
    } else if (this.phase >= 0.38 && this.phase < 0.43) {
      v += Math.sin((this.phase - 0.38) * Math.PI / 0.05) * 1.05;
    } else if (this.phase >= 0.43 && this.phase < 0.47) {
      v -= Math.sin((this.phase - 0.43) * Math.PI / 0.04) * 0.32;
    } else if (this.phase >= 0.60 && this.phase < 0.78) {
      v += Math.sin((this.phase - 0.60) * Math.PI / 0.18) * 0.28;
    }

    v += (Math.random() - 0.5) * 0.02;
    return v;
  }

  _nextSampleValue() {
    let sampleVal;
    if (this.sampleQueue.length > 0) {
      sampleVal = this.sampleQueue.shift();
    } else if (this.leadDetached) {
      sampleVal = 0;
    } else if (this.lastRealDataTime > 0) {
      // Hold smooth flat isoelectric baseline during short network stalls instead of splicing out-of-phase beats
      this.lastRenderedVal *= 0.80;
      if (Math.abs(this.lastRenderedVal) < 0.005) this.lastRenderedVal = 0;
      sampleVal = this.lastRenderedVal;
    } else {
      sampleVal = this.getSyntheticSample();
    }

    if (Math.abs(sampleVal) > 10) {
      sampleVal = (sampleVal - 2048.0) / 1800.0;
    }

    this.lastRenderedVal = sampleVal;
    return sampleVal;
  }

  /**
   * Delta-Time Synchronized 125 Hz Animation Loop
   */
  animate(nowMs) {
    const now = typeof nowMs === 'number' ? nowMs : Date.now();

    if (!this.isPaused) {
      if (this.lastFrameMs === null) {
        this.lastFrameMs = now;
      }
      const dtSec = Math.min(0.05, Math.max(0.001, (now - this.lastFrameMs) / 1000));
      this.lastFrameMs = now;

      // Elastic buffer pacing: gently ease speed (0.85x) when buffer runs low (< 120 samples)
      // and catch up smoothly (1.15x) when ahead (> 300 samples) to prevent network-jitter gaps
      let effectiveRate = this.sampleRateHz;
      if (this.sampleQueue.length > 300) {
        effectiveRate = this.sampleRateHz * 1.15;
      } else if (this.sampleQueue.length > 0 && this.sampleQueue.length < 120) {
        effectiveRate = this.sampleRateHz * 0.85;
      }

      this.sampleAccumulator += dtSec * effectiveRate;
      const steps = Math.min(12, Math.floor(this.sampleAccumulator));
      this.sampleAccumulator -= steps;

      if (steps > 0) {
        const totalSweepX = steps * this.pxPerSample;

        // Clear phosphor wipe bar ahead of the active beam
        this.ctx.clearRect(this.currentX, 0, totalSweepX + 16, this.height);

        this.ctx.beginPath();
        this.ctx.strokeStyle = this.leadDetached ? '#f87171' : this.lineColor;
        this.ctx.lineWidth = this.lineWidth;
        this.ctx.lineCap = 'round';
        this.ctx.lineJoin = 'round';
        this.ctx.moveTo(this.currentX, this.prevY);

        for (let s = 0; s < steps; s++) {
          const sampleVal = this._nextSampleValue();
          const clampedVal = Math.max(-1.1, Math.min(1.1, sampleVal));
          const rawY = this.baselineY - (clampedVal * this.scaleY);
          const targetY = Math.max(this.minY, Math.min(this.maxY, rawY));
          const nextX = this.currentX + this.pxPerSample;

          this.ctx.lineTo(nextX, targetY);
          this.prevY = targetY;
          this.currentX = nextX;

          if (this.currentX >= this.width) {
            this.ctx.stroke();
            this.currentX = 0;
            this.prevY = targetY;
            this.ctx.clearRect(0, 0, 20, this.height);
            this.ctx.beginPath();
            this.ctx.moveTo(0, this.prevY);
          }
        }
        this.ctx.stroke();
      }
    }

    requestAnimationFrame(this.animate);
  }
}
