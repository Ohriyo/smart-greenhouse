import { memo, useEffect, useId, useRef } from 'react';
import { View } from 'react-native';
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedProps,
  useDerivedValue,
  useSharedValue,
  withDelay,
  withRepeat,
  withTiming,
} from 'react-native-reanimated';
import Svg, { Circle, ClipPath, Defs, G, LinearGradient, Path, Rect, Stop } from 'react-native-svg';
import { scheduleOnUI } from 'react-native-worklets';

import { planSpark, sparkFrame, sparkScale, sparkY, type SparkPoint } from '@/utils/sparkGeometry';
import { useLayoutWidth } from '@/utils/useLayoutWidth';
import { useReducedMotion } from '@/utils/useReducedMotion';

const AnimatedPath = Animated.createAnimatedComponent(Path);
const AnimatedCircle = Animated.createAnimatedComponent(Circle);

/** Pulse speed: good / warning / critical; idle (offline, last known) = still dot. */
export type PulseStatus = 'good' | 'warning' | 'critical' | 'idle';

/** Readings shown: the newest sits at the right edge, older ones one step apart. */
export const SPARK_SLOTS = 20;
const SLIDE_MS = 450;
const LANDING_MS = 900;
const PULSE_MS: Record<Exclude<PulseStatus, 'idle'>, number> = {
  good: 1200,
  warning: 2000,
  critical: 600,
};
/** More new readings than this at once (reconnect, reseed) redraw without sliding. */
const MAX_SLIDE_STEPS = 3;
const DOT_R = 3;
const PLOT_TOP = 10;
const BOTTOM_INSET = 12;
/** Room right of the dot for the pulse rings. */
const RIGHT_INSET = 12;
const FILL_OPACITY = 0.25;

interface Geometry {
  right: number;
  step: number;
  base: number;
}

interface PulseSparklineProps {
  /** Readings, oldest → newest (only the last 20 are drawn). */
  data: readonly SparkPoint[];
  color: string;
  status: PulseStatus;
  height?: number;
}

/**
 * Live sparkline of the last 20 readings: smooth line, gradient fill, end dot
 * with a looping pulse. A new reading slides the line left by one step while
 * the y scale morphs and the dot glides, all on the UI thread from one shared
 * progress value. A reading that lands mid-animation continues from the current
 * frame. Reduced motion: no slide / morph, still dot. Decorative for TalkBack.
 */
export const PulseSparkline = memo(function PulseSparkline({
  data,
  color,
  status,
  height = 44,
}: PulseSparklineProps) {
  const [width, onLayout] = useLayoutWidth();
  const reducedMotion = useReducedMotion();
  const ids = useId().replace(/:/g, '');
  const gradientId = `spark-fill-${ids}`;
  const clipId = `spark-clip-${ids}`;

  const fromY = useSharedValue<number[]>([]);
  const toY = useSharedValue<number[]>([]);
  const progress = useSharedValue(1);
  const shift = useSharedValue(0);
  const geom = useSharedValue<Geometry>({ right: 0, step: 0, base: height });
  const pulse = useSharedValue(0);
  const landing = useSharedValue(1);

  const frame = useDerivedValue(() => {
    const p = progress.value;
    const f = fromY.value;
    const t = toY.value;
    const g = geom.value;
    const n = t.length;
    const offset = shift.value * (1 - p);
    const xs: number[] = [];
    const ys: number[] = [];
    for (let i = 0; i < n; i++) {
      const target = t[i]!;
      const start = f.length === n ? f[i]! : target;
      ys.push(start + (target - start) * p);
      xs.push(g.right - (n - 1 - i) * g.step + offset);
    }
    return sparkFrame(xs, ys, g.base, g.right);
  });

  const lastDrawn = useRef<SparkPoint[]>([]);
  const lastLayout = useRef('');

  useEffect(() => {
    if (width === 0) return;
    const layoutKey = `${width}x${height}`;
    const plan = planSpark(lastDrawn.current, data, SPARK_SLOTS);
    const relayout = layoutKey !== lastLayout.current;
    if (plan.unchanged && !relayout) return;
    lastDrawn.current = plan.draw;
    lastLayout.current = layoutKey;

    const right = width - RIGHT_INSET;
    const g: Geometry = { right, step: right / (SPARK_SLOTS - 1), base: height };
    const plotBottom = height - BOTTOM_INSET;
    const scaled = plan.ghost ? plan.draw.slice(1) : plan.draw;
    const scale = sparkScale(scaled.map((p) => p.v));
    const ys = plan.draw.map((p) =>
      Math.min(height * 2, Math.max(-height, sparkY(p.v, scale, PLOT_TOP, plotBottom))),
    );
    const snap = reducedMotion || relayout || !plan.overlap || plan.appended > MAX_SLIDE_STEPS;
    const steps = snap ? 0 : plan.appended;
    const land = !snap && plan.appended > 0;

    scheduleOnUI(
      (
        targets: number[],
        from: number[],
        slideSteps: number,
        g2: Geometry,
        jump: boolean,
        pop: boolean,
      ) => {
        'worklet';
        const p = progress.value;
        const f = fromY.value;
        const t = toY.value;
        const tip = frame.value.tipY;
        geom.value = g2;
        toY.value = targets;
        if (jump) {
          cancelAnimation(progress);
          fromY.value = targets;
          shift.value = 0;
          progress.value = 1;
          return;
        }
        const now = t.map((y, i) => (f.length === t.length ? f[i]! + (y - f[i]!) * p : y));
        fromY.value = from.map((j, i) =>
          j >= 0 ? (now[j] ?? targets[i]!) : j === -1 ? tip : targets[i]!,
        );
        shift.value = shift.value * (1 - p) + slideSteps * g2.step;
        progress.value = 0;
        progress.value = withTiming(1, { duration: SLIDE_MS, easing: Easing.out(Easing.cubic) });
        if (pop) {
          landing.value = 0;
          landing.value = withDelay(
            SLIDE_MS,
            withTiming(1, { duration: LANDING_MS, easing: Easing.out(Easing.quad) }),
          );
        }
      },
      ys,
      plan.from,
      steps,
      g,
      snap,
      land,
    );
  }, [data, width, height, reducedMotion, frame, fromY, toY, progress, shift, geom, landing]);

  const animated = !reducedMotion && status !== 'idle';
  useEffect(() => {
    cancelAnimation(pulse);
    pulse.set(0);
    if (!animated) return undefined;
    pulse.set(
      withRepeat(
        withTiming(1, { duration: PULSE_MS[status], easing: Easing.out(Easing.quad) }),
        -1,
        false,
      ),
    );
    return () => cancelAnimation(pulse);
  }, [animated, status, pulse]);

  const lineProps = useAnimatedProps(() => ({ d: frame.value.line }));
  const areaProps = useAnimatedProps(() => ({ d: frame.value.area }));
  const dotProps = useAnimatedProps(() => ({
    cy: frame.value.tipY,
    opacity: toY.value.length > 0 ? 1 : 0,
  }));
  const ringProps = useAnimatedProps(() => {
    const p = pulse.value;
    return { cy: frame.value.tipY, r: DOT_R * (1 + 2 * p), opacity: 0.5 * (1 - p) };
  });
  const ring2Props = useAnimatedProps(() => {
    const p = (pulse.value + 0.5) % 1;
    return { cy: frame.value.tipY, r: DOT_R * (1 + 2 * p), opacity: 0.5 * (1 - p) };
  });
  const landingProps = useAnimatedProps(() => {
    const l = landing.value;
    const visible = l > 0 && l < 1;
    return { cy: frame.value.tipY, r: DOT_R * (1 + 3 * l), opacity: visible ? 0.6 * (1 - l) : 0 };
  });

  const right = width - RIGHT_INSET;
  const hasData = data.length > 0;

  return (
    <View onLayout={onLayout} style={{ height }} importantForAccessibility="no-hide-descendants">
      {width > 0 && hasData ? (
        <Svg width={width} height={height}>
          <Defs>
            <LinearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
              <Stop offset="0" stopColor={color} stopOpacity={FILL_OPACITY} />
              <Stop offset="1" stopColor={color} stopOpacity={0} />
            </LinearGradient>
            <ClipPath id={clipId}>
              <Rect x={0} y={0} width={right} height={height} />
            </ClipPath>
          </Defs>
          <G clipPath={`url(#${clipId})`}>
            <AnimatedPath animatedProps={areaProps} fill={`url(#${gradientId})`} />
            <AnimatedPath
              animatedProps={lineProps}
              stroke={color}
              strokeWidth={2}
              strokeLinecap="round"
              strokeLinejoin="round"
              fill="none"
            />
          </G>
          {animated ? <AnimatedCircle cx={right} fill={color} animatedProps={ringProps} /> : null}
          {status === 'critical' && !reducedMotion ? (
            <AnimatedCircle cx={right} fill={color} animatedProps={ring2Props} />
          ) : null}
          {!reducedMotion ? (
            <AnimatedCircle cx={right} fill={color} animatedProps={landingProps} />
          ) : null}
          <AnimatedCircle cx={right} r={DOT_R} fill={color} animatedProps={dotProps} />
        </Svg>
      ) : null}
    </View>
  );
});
