import { readFileSync } from 'node:fs';

const DEFAULT_METRICS = Object.freeze({
  large: Object.freeze({ hotspotX: 0.0764, hotspotY: 0.0695 }),
  mini: Object.freeze({ hotspotX: 0.1008, hotspotY: 0.092 }),
});

let cached;

export function getCursorMetrics() {
  if (cached) return cached;
  try {
    const raw = JSON.parse(
      readFileSync(new URL('../assets/cursor-metrics.json', import.meta.url), 'utf8')
    );
    cached = Object.freeze({
      large: Object.freeze({
        hotspotX: Number(raw?.large?.hotspotX) || DEFAULT_METRICS.large.hotspotX,
        hotspotY: Number(raw?.large?.hotspotY) || DEFAULT_METRICS.large.hotspotY,
      }),
      mini: Object.freeze({
        hotspotX: Number(raw?.mini?.hotspotX) || DEFAULT_METRICS.mini.hotspotX,
        hotspotY: Number(raw?.mini?.hotspotY) || DEFAULT_METRICS.mini.hotspotY,
      }),
    });
  } catch {
    cached = DEFAULT_METRICS;
  }
  return cached;
}

export function hotspotForVariant(variant) {
  const metrics = getCursorMetrics();
  return variant === 'mini' ? metrics.mini : metrics.large;
}
