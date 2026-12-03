import { useCallback, useEffect, useRef } from 'react';
import {
  cancelAnimation,
  Easing,
  useAnimatedProps,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';

import { useReducedMotion } from './useReducedMotion';

export const COUNT_MS = 450;

interface AnimatedNumberOptions {
  decimals: number;
  /** Changes with every reading, so `onSettled` fires even when the value repeats. */
  readingKey?: string | number;
  /** A different key (e.g. "lux" → "k lux") jumps instead of counting. */
  snapKey?: string;
  /** Called once each count finishes (or right away when it jumps). */
  onSettled?: () => void;
}

/**
 * Counts a number from its current shown value to `value` over 450 ms on the UI
 * thread (no re-renders while counting). Returns animated props with `text` for
 * an Animated TextInput. A new value mid-count continues from the shown value.
 * Reduced motion, null values and `snapKey` changes jump.
 */
export function useAnimatedNumber(
  value: number | null,
  { decimals, readingKey, snapKey, onSettled }: AnimatedNumberOptions,
) {
  const reducedMotion = useReducedMotion();
  const shown = useSharedValue(value ?? 0);
  const format = useSharedValue({ decimals, empty: value === null });

  const settledRef = useRef(onSettled);
  useEffect(() => {
    settledRef.current = onSettled;
  }, [onSettled]);
  const settle = useCallback(() => settledRef.current?.(), []);

  const mounted = useRef(false);
  const lastSnapKey = useRef(snapKey);
  const lastWasEmpty = useRef(value === null);

  useEffect(() => {
    const jump =
      !mounted.current ||
      reducedMotion ||
      value === null ||
      lastWasEmpty.current ||
      lastSnapKey.current !== snapKey;
    mounted.current = true;
    lastSnapKey.current = snapKey;
    lastWasEmpty.current = value === null;
    if (jump) {
      cancelAnimation(shown);
      shown.set(value ?? 0);
      format.set({ decimals, empty: value === null });
      settle();
      return;
    }
    format.set({ decimals, empty: false });
    shown.set(
      withTiming(value, { duration: COUNT_MS, easing: Easing.out(Easing.cubic) }, (finished) => {
        if (finished) scheduleOnRN(settle);
      }),
    );
  }, [value, readingKey, snapKey, decimals, reducedMotion, shown, format, settle]);

  return useAnimatedProps(() => ({
    text: format.value.empty ? '—' : shown.value.toFixed(format.value.decimals),
  }));
}
