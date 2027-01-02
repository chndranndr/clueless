'use strict';

const DEFAULT_GRID_ROWS = 4;
const DEFAULT_GRID_COLS = 4;
const TILE_WIDTH = 9;
const TILE_HEIGHT = 8;
const GRID_BITMAP_WIDTH = TILE_WIDTH * DEFAULT_GRID_COLS;
const GRID_BITMAP_HEIGHT = TILE_HEIGHT * DEFAULT_GRID_ROWS;

function pixelLuminance(bitmap, offset, format) {
  const b = format === 'rgba' ? bitmap[offset + 2] : bitmap[offset];
  const g = bitmap[offset + 1];
  const r = format === 'rgba' ? bitmap[offset] : bitmap[offset + 2];
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

function hashFromLuminanceGrid(luma, width, height) {
  if (width !== TILE_WIDTH || height !== TILE_HEIGHT) {
    throw new Error(`Expected ${TILE_WIDTH}x${TILE_HEIGHT} luminance grid, got ${width}x${height}`);
  }
  let hash = 0n;
  for (let y = 0; y < TILE_HEIGHT; y++) {
    const rowOffset = y * TILE_WIDTH;
    for (let x = 0; x < TILE_WIDTH - 1; x++) {
      hash = (hash << 1n) | (luma[rowOffset + x] > luma[rowOffset + x + 1] ? 1n : 0n);
    }
  }
  return hash;
}

function computeDHashFromBitmap(bitmap, width = TILE_WIDTH, height = TILE_HEIGHT, format = 'bgra') {
  if (!bitmap || typeof bitmap.length !== 'number') {
    throw new TypeError('Bitmap buffer is required');
  }
  if (width !== TILE_WIDTH || height !== TILE_HEIGHT) {
    throw new Error(`Expected ${TILE_WIDTH}x${TILE_HEIGHT} bitmap, got ${width}x${height}`);
  }
  const requiredLength = width * height * 4;
  if (bitmap.length < requiredLength) {
    throw new Error(`Bitmap buffer too short: expected at least ${requiredLength} bytes, got ${bitmap.length}`);
  }
  const luma = new Float32Array(width * height);
  for (let i = 0; i < width * height; i++) {
    luma[i] = pixelLuminance(bitmap, i * 4, format);
  }
  return hashFromLuminanceGrid(luma, width, height);
}

function computeGridSignatureFromBitmap(
  bitmap,
  width = GRID_BITMAP_WIDTH,
  height = GRID_BITMAP_HEIGHT,
  options = {}
) {
  const rows = options.rows || DEFAULT_GRID_ROWS;
  const cols = options.cols || DEFAULT_GRID_COLS;
  const format = options.format || 'bgra';
  if (!bitmap || typeof bitmap.length !== 'number') {
    throw new TypeError('Bitmap buffer is required');
  }
  const expectedWidth = TILE_WIDTH * cols;
  const expectedHeight = TILE_HEIGHT * rows;
  if (width !== expectedWidth || height !== expectedHeight) {
    throw new Error(`Expected ${expectedWidth}x${expectedHeight} bitmap for ${cols}x${rows} grid, got ${width}x${height}`);
  }
  const requiredLength = width * height * 4;
  if (bitmap.length < requiredLength) {
    throw new Error(`Bitmap buffer too short: expected at least ${requiredLength} bytes, got ${bitmap.length}`);
  }

  const luma = new Float32Array(width * height);
  for (let i = 0; i < width * height; i++) {
    luma[i] = pixelLuminance(bitmap, i * 4, format);
  }

  const tiles = [];
  const tileLuma = new Float32Array(TILE_WIDTH * TILE_HEIGHT);
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const startX = col * TILE_WIDTH;
      const startY = row * TILE_HEIGHT;
      for (let y = 0; y < TILE_HEIGHT; y++) {
        const srcOffset = (startY + y) * width + startX;
        const dstOffset = y * TILE_WIDTH;
        for (let x = 0; x < TILE_WIDTH; x++) {
          tileLuma[dstOffset + x] = luma[srcOffset + x];
        }
      }
      tiles.push(hashFromLuminanceGrid(tileLuma, TILE_WIDTH, TILE_HEIGHT));
    }
  }

  const fullLuma = new Float32Array(TILE_WIDTH * TILE_HEIGHT);
  const blockArea = rows * cols;
  for (let y = 0; y < TILE_HEIGHT; y++) {
    const startY = y * rows;
    for (let x = 0; x < TILE_WIDTH; x++) {
      const startX = x * cols;
      let sum = 0;
      for (let by = 0; by < rows; by++) {
        const rowOffset = (startY + by) * width + startX;
        for (let bx = 0; bx < cols; bx++) {
          sum += luma[rowOffset + bx];
        }
      }
      fullLuma[y * TILE_WIDTH + x] = sum / blockArea;
    }
  }

  return {
    fullHash: hashFromLuminanceGrid(fullLuma, TILE_WIDTH, TILE_HEIGHT),
    tiles
  };
}

function computeSignatureFromNativeImage(image) {
  if (!image || typeof image.resize !== 'function' || typeof image.toBitmap !== 'function') {
    throw new TypeError('NativeImage with resize() and toBitmap() is required');
  }
  const resized = image.resize({
    width: GRID_BITMAP_WIDTH,
    height: GRID_BITMAP_HEIGHT,
    quality: 'good'
  });
  const bitmap = resized.toBitmap();
  return computeGridSignatureFromBitmap(bitmap, GRID_BITMAP_WIDTH, GRID_BITMAP_HEIGHT, {
    rows: DEFAULT_GRID_ROWS,
    cols: DEFAULT_GRID_COLS,
    format: 'bgra'
  });
}

function hammingDistance(a, b) {
  let diff = (typeof a === 'bigint' ? a : BigInt(a)) ^ (typeof b === 'bigint' ? b : BigInt(b));
  let count = 0;
  while (diff !== 0n) {
    diff &= diff - 1n;
    count++;
  }
  return count;
}

function compareSignatures(sigA, sigB, options = {}) {
  const stabilityThreshold = options.stabilityThreshold ?? 3;
  const tileChangeThreshold = options.tileChangeThreshold ?? 6;
  const majorTileCount = options.majorTileCount ?? 4;
  const majorFullThreshold = options.majorFullThreshold ?? 10;

  if (!sigA || !sigB) {
    return {
      fullDistance: 64,
      changedTiles: Math.max(sigA?.tiles?.length || 0, sigB?.tiles?.length || 0) || DEFAULT_GRID_ROWS * DEFAULT_GRID_COLS,
      totalTiles: Math.max(sigA?.tiles?.length || 0, sigB?.tiles?.length || 0) || DEFAULT_GRID_ROWS * DEFAULT_GRID_COLS,
      kind: 'major'
    };
  }

  const fullDistance = hammingDistance(sigA.fullHash, sigB.fullHash);
  const tilesA = Array.isArray(sigA.tiles) ? sigA.tiles : [];
  const tilesB = Array.isArray(sigB.tiles) ? sigB.tiles : [];
  const totalTiles = Math.min(tilesA.length, tilesB.length);
  let changedTiles = 0;
  for (let i = 0; i < totalTiles; i++) {
    if (hammingDistance(tilesA[i], tilesB[i]) > tileChangeThreshold) {
      changedTiles++;
    }
  }

  let kind = 'major';
  if (fullDistance <= stabilityThreshold && changedTiles === 0) {
    kind = 'unchanged';
  } else if (changedTiles >= 1 && changedTiles < majorTileCount && fullDistance <= majorFullThreshold) {
    kind = 'minor';
  }

  return { fullDistance, changedTiles, totalTiles, kind };
}

module.exports = {
  DEFAULT_GRID_COLS,
  DEFAULT_GRID_ROWS,
  GRID_BITMAP_HEIGHT,
  GRID_BITMAP_WIDTH,
  TILE_HEIGHT,
  TILE_WIDTH,
  compareSignatures,
  computeDHashFromBitmap,
  computeGridSignatureFromBitmap,
  computeSignatureFromNativeImage,
  hammingDistance
};
