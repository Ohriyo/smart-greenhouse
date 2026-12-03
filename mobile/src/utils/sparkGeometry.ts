/**
 * Geometry of the Home card sparkline (PulseSparkline). The functions marked
 * 'worklet' run on the UI thread every animation frame; all are plain and testable.
 */

/** One reading of one sensor. */
export interface SparkPoint {
  /** Epoch ms (reading time); identifies the point across updates. */
  t: number;
  v: number;
}

/** Padded value range, or null when every value is equal (flat line). */
export interface SparkScale {
  lo: number;
  hi: number;
}

/** Relative height of a flat line inside the plot (0 = top, 1 = bottom). */
export const FLAT_LINE_AT = 0.85;
const SCALE_PADDING = 0.1;

/** Min/max of `values` padded by 10 % of the span; null when there is no span. */
export function sparkScale(values: readonly number[]): SparkScale | null {
  if (values.length === 0) return null;
  let lo = Infinity;
  let hi = -Infinity;
  for (const v of values) {
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  const span = hi - lo;
  if (!(span > 0)) return null;
  return { lo: lo - span * SCALE_PADDING, hi: hi + span * SCALE_PADDING };
}

/** Pixel y of `v` between `top` and `bottom`; a flat scale puts it low in the plot. */
export function sparkY(v: number, scale: SparkScale | null, top: number, bottom: number): number {
  if (!scale) return top + (bottom - top) * FLAT_LINE_AT;
  return top + (1 - (v - scale.lo) / (scale.hi - scale.lo)) * (bottom - top);
}

export interface SparkPlan {
  /** Points to draw, oldest → newest. May start with one older off-screen "ghost" point. */
  draw: SparkPoint[];
  /** Whether draw[0] is the ghost (excluded from the scale). */
  ghost: boolean;
  /**
   * Per drawn point, where it starts its animation: index in the previous draw list,
   * -1 = new reading (grows from the current tip), -2 = no previous position.
   */
  from: number[];
  /** New readings appended after the previous newest one. */
  appended: number;
  /** True when the previous and the new list share at least one reading. */
  overlap: boolean;
  /** Same readings (times and values) as before: nothing to animate. */
  unchanged: boolean;
}

/**
 * Matches the new readings against the previously drawn ones by time. When the
 * window is full, the reading that just scrolled out stays as a ghost point left
 * of the plot, so the line keeps reaching the left edge while it slides.
 */
export function planSpark(
  prev: readonly SparkPoint[],
  data: readonly SparkPoint[],
  slots: number,
): SparkPlan {
  const recent = data.slice(-slots);
  let draw = recent;
  let ghost = false;
  const first = recent[0];
  if (first && recent.length === slots) {
    let before: SparkPoint | undefined;
    for (const p of prev) if (p.t < first.t) before = p;
    if (before) {
      draw = [before, ...recent];
      ghost = true;
    }
  }
  const index = new Map<number, number>();
  prev.forEach((p, i) => index.set(p.t, i));
  const prevLast = prev[prev.length - 1];
  const prevLastT = prevLast ? prevLast.t : -Infinity;
  let appended = 0;
  let overlap = false;
  const from = draw.map((p) => {
    const j = index.get(p.t);
    if (j !== undefined) {
      overlap = true;
      return j;
    }
    if (p.t > prevLastT) {
      appended++;
      return -1;
    }
    return -2;
  });
  const unchanged =
    prev.length === draw.length && draw.every((p, i) => p.t === prev[i]?.t && p.v === prev[i]?.v);
  return { draw, ghost, from, appended, overlap, unchanged };
}

/** Paths and the dot position of one frame. */
export interface SparkFrame {
  line: string;
  area: string;
  /** y of the curve at the right edge of the plot (where the end dot sits). */
  tipY: number;
}

/** Monotone cubic tangents (no overshoot past real minima / maxima). */
function tangents(xs: readonly number[], ys: readonly number[]): number[] {
  'worklet';
  const n = ys.length;
  const dx: number[] = [];
  const slope: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    const d = xs[i + 1]! - xs[i]! || 1e-6;
    dx.push(d);
    slope.push((ys[i + 1]! - ys[i]!) / d);
  }
  const m: number[] = [slope[0] ?? 0];
  for (let i = 1; i < n - 1; i++) {
    const s0 = slope[i - 1]!;
    const s1 = slope[i]!;
    const d0 = dx[i - 1]!;
    const d1 = dx[i]!;
    m.push(s0 * s1 <= 0 ? 0 : (3 * (d0 + d1)) / ((2 * d1 + d0) / s0 + (d1 + 2 * d0) / s1));
  }
  m.push(slope[n - 2] ?? 0);
  return m;
}

const EMPTY_PATH = 'M0,0';

/**
 * Smooth line + area through (xs, ys), closed down to `baseY`, and the curve's
 * exact y at `tipX` (each Bézier segment's x is linear in its parameter).
 */
export function sparkFrame(
  xs: readonly number[],
  ys: readonly number[],
  baseY: number,
  tipX: number,
): SparkFrame {
  'worklet';
  const n = ys.length;
  if (n === 0) return { line: EMPTY_PATH, area: EMPTY_PATH, tipY: baseY };
  if (n === 1) return { line: EMPTY_PATH, area: EMPTY_PATH, tipY: ys[0]! };
  const m = tangents(xs, ys);
  let line = `M${xs[0]!.toFixed(2)},${ys[0]!.toFixed(2)}`;
  let tipY = tipX >= xs[n - 1]! ? ys[n - 1]! : ys[0]!;
  for (let i = 0; i < n - 1; i++) {
    const x0 = xs[i]!;
    const x1 = xs[i + 1]!;
    const y0 = ys[i]!;
    const y3 = ys[i + 1]!;
    const h = (x1 - x0) / 3;
    const y1 = y0 + m[i]! * h;
    const y2 = y3 - m[i + 1]! * h;
    line += `C${(x0 + h).toFixed(2)},${y1.toFixed(2)} ${(x1 - h).toFixed(2)},${y2.toFixed(2)} ${x1.toFixed(2)},${y3.toFixed(2)}`;
    if (tipX >= x0 && tipX < x1) {
      const u = (tipX - x0) / (x1 - x0);
      const r = 1 - u;
      tipY = r * r * r * y0 + 3 * r * r * u * y1 + 3 * r * u * u * y2 + u * u * u * y3;
    }
  }
  const area = `${line}L${xs[n - 1]!.toFixed(2)},${baseY}L${xs[0]!.toFixed(2)},${baseY}Z`;
  return { line, area, tipY };
}
