// Guitar chord shapes for diagrams.
//
// Common shape format (what the app draws), strings ordered low E -> high e:
//   { frets: [6] absolute fret, 0 = open, -1 = muted,
//     fingers: [6] 0 = none,
//     barres: [{ fret, from, to, finger }]   string indices, from <= to }
//
// Sources: Ultimate Guitar's own voicings for the chords in a sheet ("applicature"),
// and @tombatossals/chords-db (MIT) for anything else, e.g. transposed chords.

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const db = require('@tombatossals/chords-db/lib/guitar.json');

const MAX_SHAPES = 6;

// ---- Ultimate Guitar applicature -------------------------------------------

/** UG lists strings high e -> low E with absolute frets; barres come as listCapos. */
export function fromUgApplicature(applicature) {
  const out = {};
  for (const [name, voicings] of Object.entries(applicature || {})) {
    if (!Array.isArray(voicings)) continue;
    const shapes = voicings.slice(0, MAX_SHAPES).filter((v) => Array.isArray(v.frets) && v.frets.length === 6).map((v) => ({
      frets: [...v.frets].reverse().map((f) => (f == null ? -1 : f)),
      fingers: [...(v.fingers || [0, 0, 0, 0, 0, 0])].reverse(),
      barres: (v.listCapos || []).map((c) => ({
        fret: c.fret, from: 5 - c.lastString, to: 5 - c.startString, finger: c.finger || 1,
      })),
    }));
    if (shapes.length) out[name] = shapes;
  }
  return out;
}

// ---- chord library ---------------------------------------------------------

const ROOT_GROUP = {
  C: 'C', 'B#': 'C', 'C#': 'Csharp', Db: 'Csharp', D: 'D', 'D#': 'Eb', Eb: 'Eb', E: 'E', Fb: 'E',
  F: 'F', 'E#': 'F', 'F#': 'Fsharp', Gb: 'Fsharp', G: 'G', 'G#': 'Ab', Ab: 'Ab', A: 'A',
  'A#': 'Bb', Bb: 'Bb', B: 'B', Cb: 'B',
};
// The library's slash-chord bass names.
const BASS_NAME = {
  C: 'C', 'B#': 'C', 'C#': 'C#', Db: 'C#', D: 'D', 'D#': 'D#', Eb: 'D#', E: 'E', Fb: 'E', F: 'F', 'E#': 'F',
  'F#': 'F#', Gb: 'F#', G: 'G', 'G#': 'G#', Ab: 'G#', A: 'A', 'A#': 'Bb', Bb: 'Bb', B: 'B', Cb: 'B',
};
const SEMITONE = { C: 0, 'B#': 0, 'C#': 1, Db: 1, D: 2, 'D#': 3, Eb: 3, E: 4, Fb: 4, F: 5, 'E#': 5,
  'F#': 6, Gb: 6, G: 7, 'G#': 8, Ab: 8, A: 9, 'A#': 10, Bb: 10, B: 11, Cb: 11 };

// Common ways chord sheets write a quality -> the library's suffix.
const SUFFIX_ALIASES = {
  '': 'major', M: 'major', maj: 'major', major: 'major',
  m: 'minor', min: 'minor', '-': 'minor', minor: 'minor',
  M7: 'maj7', Maj7: 'maj7', maj7: 'maj7', 'Δ': 'maj7', 'Δ7': 'maj7', j7: 'maj7', ma7: 'maj7',
  min7: 'm7', '-7': 'm7', mi7: 'm7',
  sus: 'sus4', 2: 'sus2', add2: 'add9', 'add9': 'add9', madd2: 'madd9',
  '+': 'aug', '+5': 'aug', '#5': 'aug', aug: 'aug', '7+': 'aug7', '7#5': 'aug7', '+7': 'aug7',
  '°': 'dim', o: 'dim', dim: 'dim', '°7': 'dim7', o7: 'dim7',
  'ø': 'm7b5', 'ø7': 'm7b5', m7b5: 'm7b5',
  '7sus': '7sus4', '7sus4': '7sus4', sus7: '7sus4',
  '6/9': '69', 'm6/9': 'm69', min6: 'm6', mM7: 'mmaj7', 'm(maj7)': 'mmaj7', mmaj7: 'mmaj7',
};

function libraryShape(p) {
  const abs = (f) => (f > 0 ? f + p.baseFret - 1 : f);
  const frets = p.frets.map(abs);
  const barres = (p.barres || []).map((b) => {
    const fret = abs(b);
    const idx = frets.map((f, i) => (f === fret ? i : -1)).filter((i) => i >= 0);
    return { fret, from: Math.min(...idx), to: Math.max(...idx), finger: 1 };
  }).filter((b) => Number.isFinite(b.from));
  return { frets, fingers: [...p.fingers], barres };
}

function findSuffix(group, suffix) {
  const entry = (db.chords[group] || []).find((c) => c.suffix === suffix);
  return entry ? entry.positions.slice(0, MAX_SHAPES).map(libraryShape) : null;
}

/** Power chord (X5): root on the low E string, plus the A-string-rooted alternative. */
function powerChord(root) {
  const r = SEMITONE[root];
  const e = (r - 4 + 12) % 12;
  const a = (r - 9 + 12) % 12;
  return [
    { frets: [e, e + 2, e + 2, -1, -1, -1], fingers: e ? [1, 3, 4, 0, 0, 0] : [0, 1, 2, 0, 0, 0], barres: [] },
    { frets: [-1, a, a + 2, a + 2, -1, -1], fingers: a ? [0, 1, 3, 4, 0, 0] : [0, 0, 1, 2, 0, 0], barres: [] },
  ];
}

/**
 * Shapes for a chord name. `exact` is false when we fell back to a simpler chord
 * (e.g. C/G shown as C, or an unknown extension shown as its major/minor triad).
 */
export function lookupChord(name) {
  const m = String(name || '').trim().match(/^([A-G][#b]?)(.*?)(?:\/([A-G][#b]?))?$/);
  if (!m || !ROOT_GROUP[m[1]]) return { name, shapes: [], exact: false, shown: null };
  const [, root, rawQuality, bass] = m;
  const group = ROOT_GROUP[root];
  const quality = rawQuality.replace(/[()]/g, '');

  if (quality === '5' && !bass) return { name, shapes: powerChord(root), exact: true, shown: name };

  const suffix = SUFFIX_ALIASES[quality] ?? quality;
  if (bass && BASS_NAME[bass]) {
    const slash = suffix === 'major' ? `/${BASS_NAME[bass]}` : suffix === 'minor' ? `m/${BASS_NAME[bass]}` : null;
    const shapes = slash && findSuffix(group, slash);
    if (shapes) return { name, shapes, exact: true, shown: name };
  }
  let shapes = findSuffix(group, suffix);
  if (shapes) return { name, shapes, exact: !bass, shown: `${root}${rawQuality}` };

  // Unknown extension: fall back to the plain triad.
  const triad = /^m(?!aj)/.test(quality) ? 'minor' : /^dim|^°|^o$/.test(quality) ? 'dim' : 'major';
  shapes = findSuffix(group, triad) || [];
  return { name, shapes, exact: false, shown: `${root}${triad === 'minor' ? 'm' : triad === 'dim' ? 'dim' : ''}` };
}
