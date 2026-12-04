/** Painting a product's colour scale, shared by radar.html and the main app. */

import { buildLut, PRODUCTS, type ProductId } from './colors.js';

/** Paint the part of the colour table the stops use; returns the values at its ends. */
export function drawScale(canvas: HTMLCanvasElement, product: ProductId): { low: number; high: number } {
  const { min, max, stops } = PRODUCTS[product];
  const lut = buildLut(PRODUCTS[product]);
  const low = stops[0]![0];
  const high = product === 'REF' ? 80 : stops[stops.length - 1]![0];
  const context = canvas.getContext('2d')!;
  context.clearRect(0, 0, canvas.width, canvas.height);
  for (let x = 0; x < canvas.width; x++) {
    const value = low + (x / canvas.width) * (high - low);
    const i = Math.min(255, Math.floor(((value - min) / (max - min)) * 256)) * 4;
    context.fillStyle = `rgb(${lut[i]}, ${lut[i + 1]}, ${lut[i + 2]})`;
    context.fillRect(x, 0, 1, canvas.height);
  }
  return { low, high };
}
