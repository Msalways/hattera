// Vector arithmetic shared by the vector index (vector-index.ts) and the
// embedder process (embedder/), which must import nothing else of the server.

/** Vectors are cut to this many dimensions and normalised again (SP-7). */
export const VECTOR_DIMS = 256;

export class VectorMathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VectorMathError";
  }
}

/** A unit-length vector of VECTOR_DIMS finite numbers, or an error. */
export function checkVector(vector: Float32Array): Float32Array {
  if (!(vector instanceof Float32Array) || vector.length !== VECTOR_DIMS) throw new VectorMathError(`A vector has ${VECTOR_DIMS} dimensions.`);
  let norm = 0;
  for (const value of vector) {
    if (!Number.isFinite(value)) throw new VectorMathError("A vector holds only finite numbers.");
    norm += value * value;
  }
  if (Math.abs(Math.sqrt(norm) - 1) > 1e-3) throw new VectorMathError("A vector is normalised to unit length.");
  return vector;
}

/** Cuts a model's vector to VECTOR_DIMS and normalises it again (SP-7). */
export function truncateAndNormalise(values: ArrayLike<number>): Float32Array {
  if (values.length < VECTOR_DIMS) throw new VectorMathError(`The model gave ${values.length} dimensions; at least ${VECTOR_DIMS} are needed.`);
  const out = new Float32Array(VECTOR_DIMS);
  let norm = 0;
  for (let index = 0; index < VECTOR_DIMS; index += 1) {
    out[index] = values[index]!;
    norm += out[index]! * out[index]!;
  }
  const length = Math.sqrt(norm);
  if (!(length > 0) || !Number.isFinite(length)) throw new VectorMathError("The model gave a zero or broken vector.");
  for (let index = 0; index < VECTOR_DIMS; index += 1) out[index]! /= length;
  return out;
}

/** The bytes SQLite stores and sqlite-vec reads: little-endian float32. */
export const vectorBytes = (vector: Float32Array): Uint8Array => new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength);

export function vectorFromBytes(bytes: Uint8Array): Float32Array {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Float32Array(copy.buffer);
}

export function l2(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let index = 0; index < a.length; index += 1) {
    const d = a[index]! - b[index]!;
    sum += d * d;
  }
  return Math.sqrt(sum);
}

/** Cosine similarity of two unit vectors, from their L2 distance. */
export const similarity = (distance: number): number => 1 - (distance * distance) / 2;

/** The dot product: the cosine similarity of two unit vectors. */
export function dot(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let index = 0; index < a.length; index += 1) sum += a[index]! * b[index]!;
  return sum;
}
