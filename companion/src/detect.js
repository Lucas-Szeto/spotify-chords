// Records a few seconds of what Spotify is playing (via the audio-capture helper) and
// estimates how many cents the recording is off concert pitch. The audio only exists in
// memory for the analysis; nothing is written to disk.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { estimateTuning } from './tuning.js';

const HELPER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'audio-capture.exe');

export class DetectError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function capture(processName, seconds) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(HELPER)) {
      reject(new DetectError(503, 'The audio helper isn’t built yet. Run `npm run build-helper` in the project folder (needs the .NET 6 SDK).'));
      return;
    }
    const child = spawn(HELPER, ['--process', processName, '--seconds', String(seconds)], { windowsHide: true });
    const chunks = [];
    let stderr = '';
    const timer = setTimeout(() => child.kill(), (seconds + 20) * 1000);
    child.stdout.on('data', (c) => chunks.push(c));
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', (e) => { clearTimeout(timer); reject(new DetectError(500, `Couldn’t start the audio helper: ${e.message}`)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      const err = stderr.match(/^error (.*)$/m);
      if (code === 2) return reject(new DetectError(409, 'Spotify doesn’t seem to be running.'));
      if (code !== 0) return reject(new DetectError(500, err ? err[1] : `Audio helper exited with code ${code}`));
      const rate = Number((stderr.match(/^rate (\d+)/m) || [])[1]) || 48000;
      const buf = Buffer.concat(chunks);
      const samples = new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 4));
      resolve({ samples: new Float32Array(samples), rate });
    });
  });
}

let busy = false;

/** Listen to Spotify for `seconds` (default 10) and estimate its tuning offset. */
export async function detectTuning({ seconds = 10, processName = 'Spotify' } = {}) {
  if (busy) throw new DetectError(409, 'Already listening.');
  busy = true;
  try {
    const { samples, rate } = await capture(processName, Math.max(5, Math.min(45, seconds)));
    let loud = 0;
    for (let i = 0; i < samples.length; i++) if (Math.abs(samples[i]) > 0.003) loud++;
    const heardSeconds = loud / rate;
    if (heardSeconds < 3) {
      throw new DetectError(422, 'Didn’t hear anything from Spotify. Make sure the song is playing (and not muted in Spotify), then try again.');
    }
    return { ...estimateTuning(samples, rate), heardSeconds: Math.round(heardSeconds * 10) / 10 };
  } finally {
    busy = false;
  }
}
