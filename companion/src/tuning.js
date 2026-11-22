// Estimate how far a recording is from concert pitch (A4 = 440 Hz), in cents.
//
// Method (the same idea as librosa's estimate_tuning): take high-resolution spectra of
// the audio, find the strong peaks (notes and their harmonics), measure each peak's
// distance from the nearest equal-tempered semitone, and find the most common offset.
// Offsets wrap around (+50 and -50 cents are the same distance between two notes),
// so the statistics are circular.

const FFT_SIZE = 16384;          // ~2.9 Hz bins at 48 kHz; peaks are refined below a bin
const HOP = FFT_SIZE / 2;
const F_MIN = 120;               // below this, bins are too coarse for cent accuracy
const F_MAX = 2500;              // above this, real instruments' partials drift sharp
const PEAKS_PER_FRAME = 40;
const DYNAMIC_RANGE_DB = 35;     // ignore peaks this far below the frame's loudest
const NEAR_CENTS = 15;           // "agrees with the estimate" window used for confidence
const REFINE_CENTS = 12;         // measurements averaged around the histogram peak

// ---- FFT (iterative radix-2, in place) --------------------------------------------
function makeFft(n) {
  const levels = Math.log2(n);
  if (!Number.isInteger(levels)) throw new Error('FFT size must be a power of 2');
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    for (let b = 0; b < levels; b++) r |= ((i >> b) & 1) << (levels - 1 - b);
    rev[i] = r;
  }
  const cos = new Float64Array(n / 2);
  const sin = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) {
    cos[i] = Math.cos((2 * Math.PI * i) / n);
    sin[i] = -Math.sin((2 * Math.PI * i) / n);
  }
  return (re, im) => {
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1;
      const step = n / size;
      for (let start = 0; start < n; start += size) {
        for (let k = 0; k < half; k++) {
          const tw = k * step;
          const a = start + k;
          const b = a + half;
          const tr = re[b] * cos[tw] - im[b] * sin[tw];
          const ti = re[b] * sin[tw] + im[b] * cos[tw];
          re[b] = re[a] - tr; im[b] = im[a] - ti;
          re[a] += tr; im[a] += ti;
        }
      }
    }
  };
}

const wrapCents = (c) => c - 100 * Math.round(c / 100);           // -> [-50, 50]
const circDist = (a, b) => Math.abs(wrapCents(a - b));

/**
 * @param {Float32Array} samples mono audio
 * @param {number} rate sample rate in Hz
 * @returns {{ cents:number|null, confidence:'high'|'medium'|'low'|'none', score:number,
 *            a4:number|null, frames:number, peaks:number, seconds:number }}
 */
export function estimateTuning(samples, rate) {
  const fft = makeFft(FFT_SIZE);
  const win = new Float64Array(FFT_SIZE);
  for (let i = 0; i < FFT_SIZE; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FFT_SIZE - 1));
  const re = new Float64Array(FFT_SIZE);
  const im = new Float64Array(FFT_SIZE);
  const logMag = new Float64Array(FFT_SIZE / 2);
  const kMin = Math.max(2, Math.floor((F_MIN * FFT_SIZE) / rate));
  const kMax = Math.min(FFT_SIZE / 2 - 2, Math.ceil((F_MAX * FFT_SIZE) / rate));

  const hist = new Float64Array(100); // 1-cent bins over [-50, 50)
  const devs = [];                    // [cents, weight] for the refinement pass
  let frames = 0;

  for (let start = 0; start + FFT_SIZE <= samples.length; start += HOP) {
    let energy = 0;
    for (let i = 0; i < FFT_SIZE; i++) {
      const v = samples[start + i];
      energy += v * v;
      re[i] = v * win[i];
      im[i] = 0;
    }
    if (Math.sqrt(energy / FFT_SIZE) < 1e-3) continue; // silence (paused, gaps)
    fft(re, im);
    let maxLm = -Infinity;
    for (let k = kMin - 1; k <= kMax + 1; k++) {
      const lm = 0.5 * Math.log(re[k] * re[k] + im[k] * im[k] + 1e-30);
      logMag[k] = lm;
      if (lm > maxLm) maxLm = lm;
    }
    const floor = maxLm - (DYNAMIC_RANGE_DB / 20) * Math.LN10;
    const peaks = [];
    for (let k = kMin; k <= kMax; k++) {
      const b = logMag[k];
      if (b < floor || b <= logMag[k - 1] || b < logMag[k + 1]) continue;
      if (k >= 2 && b <= logMag[k - 2]) continue;
      if (k + 2 <= kMax + 1 && b < logMag[k + 2]) continue;
      // Parabolic interpolation on log magnitude: sub-bin peak position for a Hann window.
      const a = logMag[k - 1];
      const c = logMag[k + 1];
      const denom = a - 2 * b + c;
      const p = denom !== 0 ? (0.5 * (a - c)) / denom : 0;
      const f = ((k + p) * rate) / FFT_SIZE;
      peaks.push([f, b]);
    }
    if (!peaks.length) continue;
    peaks.sort((x, y) => y[1] - x[1]);
    frames++;
    for (const [f, lm] of peaks.slice(0, PEAKS_PER_FRAME)) {
      const d = wrapCents(1200 * Math.log2(f / 440));
      const w = Math.exp(lm - maxLm); // relative amplitude, 1 for the loudest peak
      hist[Math.min(99, Math.floor(d + 50))] += w;
      devs.push([d, w]);
    }
  }

  const seconds = samples.length / rate;
  const total = devs.reduce((s, x) => s + x[1], 0);
  if (frames < 5 || total <= 0) {
    return { cents: null, confidence: 'none', score: 0, a4: null, frames, peaks: devs.length, seconds };
  }

  // Mode of the circularly smoothed histogram ...
  let best = 0;
  let bestVal = -1;
  for (let i = 0; i < 100; i++) {
    let v = 0;
    for (let j = -6; j <= 6; j++) v += hist[(i + j + 100) % 100] * Math.exp(-(j * j) / (2 * 3 * 3));
    if (v > bestVal) { bestVal = v; best = i; }
  }
  const mode = best - 50 + 0.5;
  // ... refined by the circular weighted mean of the measurements near it. The window is
  // kept narrow on purpose: natural harmonics aren't on the equal-tempered grid (the 5th
  // harmonic sits ~14 cents flat, the 7th ~31 flat), and a wide window lets them drag
  // the estimate flat.
  let C = 0;
  let S = 0;
  let near = 0;
  for (const [d, w] of devs) {
    if (circDist(d, mode) > REFINE_CENTS) continue;
    const th = (2 * Math.PI * d) / 100;
    C += w * Math.cos(th);
    S += w * Math.sin(th);
  }
  const cents = wrapCents((Math.atan2(S, C) * 100) / (2 * Math.PI));
  for (const [d, w] of devs) if (circDist(d, cents) <= NEAR_CENTS) near += w;

  // Share of evidence agreeing with the estimate, rescaled so that random/uniform
  // offsets score 0 (a ±15 cent window covers 30% of the circle) and perfect agreement 1.
  const uniform = (2 * NEAR_CENTS) / 100;
  const score = Math.max(0, Math.min(1, (near / total - uniform) / (1 - uniform)));
  const confidence = frames < 15 ? 'low' : score >= 0.45 ? 'high' : score >= 0.25 ? 'medium' : 'low';
  const rounded = Math.round(cents * 10) / 10;
  return {
    cents: rounded,
    confidence,
    score: Math.round(score * 100) / 100,
    a4: Math.round(440 * Math.pow(2, rounded / 1200) * 10) / 10,
    frames,
    peaks: devs.length,
    seconds: Math.round(seconds * 10) / 10,
  };
}
