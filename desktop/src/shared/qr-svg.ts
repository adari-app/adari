// QR Model 2, byte mode, level M. Each row is [data codewords, ECC words
// per block, block count]. V15 holds 412 bytes. V33 covers a full v2 pairing URI.
const layouts: readonly [number, number, number][] = [
  [16, 10, 1], [28, 16, 1], [44, 26, 1], [64, 18, 2], [86, 24, 2],
  [108, 16, 4], [124, 18, 4], [154, 22, 4], [182, 22, 5], [216, 26, 5],
  [254, 30, 5], [290, 22, 8], [334, 22, 9], [365, 24, 9], [415, 24, 10],
  [453, 28, 10], [507, 28, 11], [563, 26, 13], [627, 26, 14], [669, 26, 16],
  [714, 26, 17], [782, 28, 17], [860, 28, 18], [914, 28, 20], [1000, 28, 21],
  [1062, 28, 23], [1128, 28, 25], [1193, 28, 26], [1267, 28, 28],
  [1373, 28, 29], [1455, 28, 31], [1541, 28, 33], [1631, 28, 35],
];

type Matrix = boolean[][];

function multiply(a: number, b: number): number {
  let product = 0;
  while (b) {
    if (b & 1) product ^= a;
    a = (a << 1) ^ (a & 128 ? 0x11d : 0);
    b >>= 1;
  }
  return product;
}

function generator(degree: number): number[] {
  let coefficients = [1];
  let root = 1;
  for (let i = 0; i < degree; i++) {
    const next = [...coefficients, 0];
    coefficients.forEach((value, j) => { next[j + 1] = next[j + 1]! ^ multiply(value, root); });
    coefficients = next;
    root = multiply(root, 2);
  }
  return coefficients.slice(1);
}

function parity(block: number[], divisor: number[]): number[] {
  const remainder = divisor.map(() => 0);
  for (const byte of block) {
    const factor = byte ^ remainder.shift()!;
    remainder.push(0);
    divisor.forEach((value, i) => { remainder[i] = remainder[i]! ^ multiply(value, factor); });
  }
  return remainder;
}

function codewords(bytes: Uint8Array, version: number): number[] {
  const [capacity, degree, count] = layouts[version - 1]!;
  // The mode and terminator are four bits each. The byte count uses 8 or 16 bits.
  const data = version < 10 ? [0x40 | (bytes.length >> 4)] : [0x40, bytes.length >> 4];
  let carry = bytes.length & 15;
  for (const byte of bytes) {
    data.push((carry << 4) | (byte >> 4));
    carry = byte & 15;
  }
  data.push(carry << 4);
  for (let i = 0; data.length < capacity; i++) data.push(i % 2 ? 0x11 : 0xec);

  const divisor = generator(degree);
  const blocks: number[][] = [];
  const checks: number[][] = [];
  let start = 0;
  for (let i = 0; i < count; i++) {
    const length = Math.floor(capacity / count) + Number(i >= count - capacity % count);
    const block = data.slice(start, start + length);
    blocks.push(block);
    checks.push(parity(block, divisor));
    start += length;
  }
  const result: number[] = [];
  for (const group of [blocks, checks]) {
    for (let i = 0; i < group[count - 1]!.length; i++) {
      for (const block of group) if (i < block.length) result.push(block[i]!);
    }
  }
  return result;
}

function bch(value: number, polynomial: number, degree: number): number {
  let remainder = value;
  for (let i = 0; i < degree; i++) {
    remainder <<= 1;
    if (remainder & (1 << degree)) remainder ^= polynomial;
  }
  return (value << degree) | remainder;
}

type Draw = (x: number, y: number, dark: boolean) => void;

function format(size: number, mask: number, draw: Draw) {
  const bits = bch(mask, 0x537, 10) ^ 0x5412; // M has level bits 00.
  for (let i = 0; i < 15; i++) {
    const bit = !!(bits & (1 << i));
    if (i < 8) draw(8, i < 6 ? i : i + 1, bit);
    else draw(i === 8 ? 7 : 14 - i, 8, bit);
    if (i < 8) draw(size - 1 - i, 8, bit);
    else draw(8, size - 15 + i, bit);
  }
  draw(8, size - 8, true);
}

function patterns(version: number, size: number, draw: Draw) {
  for (let i = 0; i < size; i++) {
    draw(6, i, i % 2 === 0);
    draw(i, 6, i % 2 === 0);
  }
  function square(cx: number, cy: number, radius: number) {
    for (let y = Math.max(cy - radius, 0); y <= Math.min(cy + radius, size - 1); y++) {
      for (let x = Math.max(cx - radius, 0); x <= Math.min(cx + radius, size - 1); x++) {
        const distance = Math.max(Math.abs(x - cx), Math.abs(y - cy));
        draw(x, y, radius === 4 ? distance !== 2 && distance !== 4 : distance !== 1);
      }
    }
  }
  square(3, 3, 4);
  square(size - 4, 3, 4);
  square(3, size - 4, 4);
  if (version > 1) {
    const count = Math.floor(version / 7) + 2;
    const step = version === 32 ? 26 : Math.ceil((size - 13) / (2 * (count - 1))) * 2;
    const centers = Array.from({ length: count }, (_, i) => i ? size - 7 - (count - 1 - i) * step : 6);
    for (const x of centers) for (const y of centers) {
      if ((x === 6 && (y === 6 || y === size - 7)) || (y === 6 && x === size - 7)) continue;
      square(x, y, 2);
    }
  }
  format(size, 0, draw);
  if (version >= 7) {
    const bits = bch(version, 0x1f25, 12);
    for (let i = 0; i < 18; i++) {
      const x = size - 11 + i % 3;
      const y = Math.floor(i / 3);
      draw(x, y, !!(bits & (1 << i)));
      draw(y, x, !!(bits & (1 << i)));
    }
  }
}

const masks: ((x: number, y: number) => boolean)[] = [
  (x, y) => (x + y) % 2 === 0,
  (_, y) => y % 2 === 0,
  x => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0,
  (x, y) => (x * y) % 2 + (x * y) % 3 === 0,
  (x, y) => ((x * y) % 2 + (x * y) % 3) % 2 === 0,
  (x, y) => ((x + y) % 2 + (x * y) % 3) % 2 === 0,
];

function linePenalty(line: boolean[]): number {
  // Alternating white and dark runs, including the light boundary for N3.
  const runs = [0];
  let score = 0;
  for (const dark of line) {
    if (dark !== (runs.length % 2 === 0)) runs.push(0);
    const last = runs.length - 1;
    const length = runs[last]! + 1;
    runs[last] = length;
    if (length >= 5) score += length === 5 ? 3 : 1;
  }
  if (runs.length % 2 === 0) runs.push(0);
  runs[0] = runs[0]! + line.length;
  runs[runs.length - 1] = runs[runs.length - 1]! + line.length;
  for (let i = 1; i + 5 < runs.length; i += 2) {
    const unit = runs[i]!;
    if (runs[i + 1] !== unit || runs[i + 2] !== 3 * unit || runs[i + 3] !== unit || runs[i + 4] !== unit) continue;
    const left = runs[i - 1]!;
    const right = runs[i + 5]!;
    if (left >= 4 * unit && right >= unit) score += 40;
    if (right >= 4 * unit && left >= unit) score += 40;
  }
  return score;
}

function penalty(matrix: Matrix): number {
  let score = 0;
  let dark = 0;
  matrix.forEach((row, y) => {
    score += linePenalty(row) + linePenalty(matrix.map(other => other[y]!));
    row.forEach((cell, x) => {
      if (cell) dark++;
      if (x && y && row[x - 1] === cell && matrix[y - 1]![x] === cell && matrix[y - 1]![x - 1] === cell) score += 3;
    });
  });
  const total = matrix.length ** 2;
  return score + 10 * Math.floor(Math.abs(20 * dark - 10 * total) / total);
}

export function qrMatrix(text: string): Matrix {
  const bytes = new TextEncoder().encode(text);
  const version = 1 + layouts.findIndex(([capacity], index) => bytes.length + (index < 9 ? 2 : 3) <= capacity);
  if (!version) throw new RangeError("Too many bytes for a version 33 QR code");
  const words = codewords(bytes, version);
  const size = 17 + 4 * version;
  const blank = () => Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const reserved = blank();
  const base = blank();
  patterns(version, size, (x, y, dark) => {
    reserved[y]![x] = true;
    base[y]![x] = dark;
  });

  let bit = 0;
  let up = true;
  for (let right = size - 1; right > 0; right -= 2) {
    if (right === 6) right--;
    for (let row = 0; row < size; row++) {
      const y = up ? size - 1 - row : row;
      for (const x of [right, right - 1]) {
        if (reserved[y]![x]) continue;
        base[y]![x] = !!((words[bit >> 3] ?? 0) & (128 >> (bit % 8)));
        bit++;
      }
    }
    up = !up;
  }

  let best = base;
  let minimum = Infinity;
  masks.forEach((invert, mask) => {
    const candidate = base.map((row, y) => row.map((cell, x) => cell !== (!reserved[y]![x] && invert(x, y))));
    format(size, mask, (x, y, dark) => { candidate[y]![x] = dark; });
    const score = penalty(candidate);
    if (score < minimum) {
      minimum = score;
      best = candidate;
    }
  });
  return best;
}

export function qrSvg(text: string): string {
  const matrix = qrMatrix(text);
  const size = matrix.length + 8;
  const path: string[] = [];
  matrix.forEach((row, y) => {
    for (let x = 0; x < row.length;) {
      if (!row[x]) { x++; continue; }
      const start = x;
      while (row[x]) x++;
      path.push("M" + (start + 4) + " " + (y + 4) + "h" + (x - start) + "v1H" + (start + 4) + "z");
    }
  });
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + size + " " + size
    + '" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="white"/><path fill="black" d="'
    + path.join("") + '"/></svg>';
}
