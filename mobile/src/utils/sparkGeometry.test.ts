import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  FLAT_LINE_AT,
  planSpark,
  sparkFrame,
  sparkScale,
  sparkY,
  type SparkPoint,
} from './sparkGeometry';

const pts = (values: number[], start = 0): SparkPoint[] =>
  values.map((v, i) => ({ t: (start + i) * 10_000, v }));

describe('sparkScale / sparkY', () => {
  it('pads min/max by 10 % of the span', () => {
    assert.deepEqual(sparkScale([10, 20]), { lo: 9, hi: 21 });
  });

  it('returns null for equal values and draws them low in the plot', () => {
    const scale = sparkScale([0, 0, 0]);
    assert.equal(scale, null);
    const y = sparkY(0, scale, 10, 32);
    assert.equal(y, 10 + 22 * FLAT_LINE_AT);
    assert.ok(Number.isFinite(y));
  });

  it('maps the highest value near the top and the lowest near the bottom', () => {
    const scale = sparkScale([10, 20]);
    assert.ok(sparkY(20, scale, 0, 100) < sparkY(10, scale, 0, 100));
  });
});

describe('planSpark', () => {
  it('appends one reading and keeps the one that scrolled out as a ghost', () => {
    const prev = pts(Array.from({ length: 20 }, (_, i) => i));
    const next = pts(
      Array.from({ length: 20 }, (_, i) => i + 1),
      1,
    );
    const plan = planSpark(prev, next, 20);
    assert.equal(plan.ghost, true);
    assert.equal(plan.draw.length, 21);
    assert.equal(plan.draw[0]?.t, prev[0]?.t);
    assert.equal(plan.appended, 1);
    assert.equal(plan.overlap, true);
    assert.deepEqual(plan.from.slice(0, 3), [0, 1, 2]);
    assert.equal(plan.from[20], -1);
  });

  it('has no ghost while the window is not full', () => {
    const plan = planSpark(pts([1, 2, 3]), pts([1, 2, 3, 4]), 20);
    assert.equal(plan.ghost, false);
    assert.equal(plan.appended, 1);
    assert.deepEqual(plan.from, [0, 1, 2, -1]);
  });

  it('reports unchanged data', () => {
    const data = pts([1, 2, 3]);
    assert.equal(planSpark(data, pts([1, 2, 3]), 20).unchanged, true);
    assert.equal(planSpark(data, pts([1, 2, 4]), 20).unchanged, false);
  });

  it('has no overlap on first draw', () => {
    const plan = planSpark([], pts([1, 2]), 20);
    assert.equal(plan.overlap, false);
  });
});

describe('sparkFrame', () => {
  it('puts the tip on the newest point when it sits at the right edge', () => {
    const f = sparkFrame([0, 10, 20], [30, 10, 20], 44, 20);
    assert.equal(f.tipY, 20);
    assert.match(f.line, /^M0\.00,30\.00C/);
    assert.match(f.area, /Z$/);
  });

  it('follows the last segment while the line slides in', () => {
    const f = sparkFrame([0, 10, 20], [30, 30, 10], 44, 15);
    assert.ok(f.tipY < 30 && f.tipY > 10);
  });

  it('handles empty and single-point data without NaN', () => {
    assert.equal(sparkFrame([], [], 44, 20).tipY, 44);
    const one = sparkFrame([20], [12], 44, 20);
    assert.equal(one.tipY, 12);
    assert.ok(!one.line.includes('NaN'));
  });

  it('draws a flat line without NaN', () => {
    const f = sparkFrame([0, 10, 20], [28, 28, 28], 44, 20);
    assert.ok(!f.line.includes('NaN'));
    assert.equal(f.tipY, 28);
  });
});
