// Adapted from teav-lagrange/ZotSeek 70e1fcd. The kernel is embedded so
// packaged searches never need to fetch, locate or compile a .wat file.
// Regenerate with: wat2wasm src/core/similarity-simd.wat -o - | base64
const SCAN_BASE64 =
  'AGFzbQEAAAABCQFgBX9/f39/AAIMAQNlbnYDbWVtAgABAwIBAAcMAQhzY2FuX2YzMgAACosCAYgCAgR/BXsgBEECdCEFAkADQCAG' +
  'IANPDQEgACAGIAVsaiEH/QwAAAAAAAAAAAAAAAAAAAAAIQkgCSEKIAkhCyAJIQxBACEIA0AgCSAHIAhq/QAEACABIAhq/QAEAP3m' +
  'Af3kASEJIAogByAIav0ABBAgASAIav0ABBD95gH95AEhCiALIAcgCGr9AAQgIAEgCGr9AAQg/eYB/eQBIQsgDCAHIAhq/QAEMCAB' +
  'IAhq/QAEMP3mAf3kASEMIAhBwABqIQggCCAFSQ0ACyAJIAr95AEgCyAM/eQB/eQBIQ0gAiAGQQJ0aiAN/R8AIA39HwGSIA39HwIg' +
  'Df0fA5KSOAIAIAZBAWohBgwACwsL';
const BLOCK_ROWS = 512;
const SLICE_MS = 40;

type Scan = (matrix: number, query: number, output: number, rows: number, dimensions: number) => void;

let scanModule: WebAssembly.Module | undefined;


interface Candidate {
  itemPk: number;
  embedding: Float32Array;
}

interface Selection {
  topK: number;
  minSimilarity: number;
  returnAllChunks: boolean;
}

/**
 * Select passages worth scoring exactly. A missing accelerator, unsupported
 * shape or failed scan returns null: use the original JavaScript for every row.
 * Only the compiled module is shared. Each concurrent request owns its memory.
 */
export async function simdShortlist(
  sources: Float32Array[],
  candidates: readonly Candidate[],
  options: Selection,
  similar: boolean,
  yieldToUI: () => Promise<void>,
): Promise<Uint8Array | null> {
  const dimensions = sources[0]?.length;
  if (!candidates.length || (dimensions !== 768 && dimensions !== 1024) ||
      sources.some(v => v.length !== dimensions)) return null;

  const rowBytes = dimensions * Float32Array.BYTES_PER_ELEMENT;
  const scoreOffset = sources.length * rowBytes;
  const matrixOffset = scoreOffset + BLOCK_ROWS * Float32Array.BYTES_PER_ELEMENT;
  const scoreIndex = scoreOffset / Float32Array.BYTES_PER_ELEMENT;
  const matrixIndex = matrixOffset / Float32Array.BYTES_PER_ELEMENT;
  let scan: Scan;
  let data: Float32Array;
  let scores: Float32Array;
  try {
    scanModule ??= new WebAssembly.Module(Uint8Array.from(atob(SCAN_BASE64), value => value.charCodeAt(0)));
    const bytes = matrixOffset + Math.min(BLOCK_ROWS, candidates.length) * rowBytes;
    const memory = new WebAssembly.Memory({ initial: Math.ceil(bytes / 65536) });
    const instance = new WebAssembly.Instance(scanModule, { env: { mem: memory } });
    scan = instance.exports.scan_f32 as Scan;
    data = new Float32Array(memory.buffer);
    for (const [i, source] of sources.entries()) data.set(source, i * dimensions);
    scores = new Float32Array(candidates.length);
  } catch {
    return null;
  }

  const now = () => globalThis.performance?.now() ?? Date.now();
  let started = now();
  for (let first = 0; first < candidates.length; first += BLOCK_ROWS) {
    const rows = Math.min(BLOCK_ROWS, candidates.length - first);
    try {
      for (let row = 0; row < rows; row++) {
        const vector = candidates[first + row].embedding;
        if (vector?.length !== dimensions) return null;
        data.set(vector, matrixIndex + row * dimensions);
      }
      for (let source = 0; source < sources.length; source++) {
        scan(matrixOffset, source * rowBytes, scoreOffset, rows, dimensions);
        if (!similar) {
          scores.set(data.subarray(scoreIndex, scoreIndex + rows), first);
          break;
        }
        // Similar Documents takes MaxSim over all sources, with a zero floor.
        for (let row = 0; row < rows; row++) {
          const value = data[scoreIndex + row];
          if (value > scores[first + row]) scores[first + row] = value;
        }
      }
    } catch {
      return null;
    }
    // A caller cancellation or revision error must never trigger a JS retry.
    if (first + rows < candidates.length && now() - started >= SLICE_MS) {
      await yieldToUI();
      started = now();
    }
  }

  // At most 64 products per lane, followed by reduction of 16 lanes. With
  // unit-length stored vectors, 1e-5 * max(1, ||q||) covers f32 roundoff.
  if (scores.some(value => !Number.isFinite(value))) return null;
  let normSquared = 1;
  for (const source of sources) {
    let squared = 0;
    for (const value of source) squared += value * value;
    normSquared = Math.max(normSquared, squared);
  }
  const error = 1e-5 * Math.sqrt(normSquared);
  const cutoff = scoreCutoff(scores, candidates, options, error);
  const keep = new Uint8Array(scores.length);
  for (let i = 0; i < scores.length; i++) keep[i] = scores[i] < cutoff ? 0 : 1;
  return keep;
}

function scoreCutoff(
  scores: Float32Array, candidates: readonly Candidate[], options: Selection, error: number,
): number {
  const { topK, minSimilarity, returnAllChunks } = options;
  const threshold = minSimilarity - error;
  if (!Number.isInteger(topK) || topK <= 0 || topK >= scores.length) return threshold;

  // A subset's Kth score is a lower bound. Sampling limits the sort cost,
  // and grouping prevents a single paper with many passages from taking K slots.
  const stride = Math.ceil(scores.length / 16384);
  const maxima = new Map<number, number>();
  for (let i = 0; i < scores.length; i += stride) {
    const key = returnAllChunks ? i : candidates[i].itemPk;
    if (scores[i] > (maxima.get(key) ?? -Infinity)) maxima.set(key, scores[i]);
  }
  if (topK >= maxima.size) return threshold;
  const best = Float32Array.from(maxima.values()).sort();
  // Both the candidate and the Kth score can be rounded towards each other.
  return Math.max(threshold, best[best.length - topK] - 2 * error);
}
