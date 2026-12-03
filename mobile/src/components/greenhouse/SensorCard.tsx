// button-check-ignore: pressable sensor *card* (keeps its rounded-rectangle shape), not a button
import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from 'react';
import {
  Pressable,
  StyleSheet,
  TextInput,
  View,
  type StyleProp,
  type TextInputProps,
  type ViewStyle,
} from 'react-native';
import Animated from 'react-native-reanimated';

import { IconTile, PulseSparkline, StatusPill, Text, type PulseStatus } from '@/components/ui';
import { cardShadow, fonts, useTheme, type StatusTone } from '@/theme';
import type { AlertMetric } from '@/types/api';
import type { SparkPoint } from '@/utils/sparkGeometry';
import { formatMetric, METRICS, type SensorStatus } from '@/utils/sensors';
import { useAnimatedNumber } from '@/utils/useAnimatedNumber';

/** TextInput whose `text` prop Reanimated drives on the UI thread (the counting number). */
const AnimatedTextInput = Animated.createAnimatedComponent(
  TextInput as ComponentType<TextInputProps & { text?: string }>,
);

interface SensorCardProps {
  metric: AlertMetric;
  value: number | null;
  status: SensorStatus;
  /** Latest − previous reading, in the sensor's raw unit (null = fewer than 2 readings). */
  delta: number | null;
  /** Last readings, oldest → newest, for the sparkline (the last 20 are drawn). */
  history: readonly SparkPoint[];
  onPress?: () => void;
}

/** |delta| below this shows as "→ 0.0". */
const UNCHANGED = 0.05;

function pulseStatus(tone: StatusTone): PulseStatus {
  if (tone === 'offline') return 'idle';
  if (tone === 'danger') return 'critical';
  if (tone === 'warning') return 'warning';
  return 'good';
}

/** The number shown in the card and how it counts: "21" lux, "27.8" k lux, "28.9" °C. */
function shownNumber(metric: AlertMetric, value: number | null) {
  if (value === null) return { num: null, decimals: 0, text: '—' };
  if (metric === 'lux' && value >= 1000) {
    const k = value / 1000;
    const decimals = k < 10 ? 1 : 0;
    return { num: k, decimals, text: k.toFixed(decimals) };
  }
  const decimals = metric === 'lux' ? 0 : METRICS[metric].decimals;
  return { num: value, decimals, text: value.toFixed(decimals) };
}

function deltaWords(delta: number): string {
  if (Math.abs(delta) < UNCHANGED) return 'unchanged since the last reading';
  return `${delta > 0 ? 'up' : 'down'} ${Math.abs(delta).toFixed(1)} since the last reading`;
}

interface Settled {
  delta: number | null;
  critical: boolean;
  text: string;
}

/**
 * Live sensor tile (2×2 grid on Home): icon tile, status, label, big value that
 * counts to each new reading, the change since the previous reading, and a live
 * sparkline along the bottom. The delta (arrow, number, color) updates when the
 * count finishes. Memoized: it only re-renders when its own props change.
 */
export const SensorCard = memo(function SensorCard({
  metric,
  value,
  status,
  delta,
  history,
  onPress,
}: SensorCardProps) {
  const theme = useTheme();
  const { colors } = theme;
  const meta = METRICS[metric];
  const iconColor = colors.chart[meta.colorKey];
  const shown = formatMetric(metric, value);
  const number = shownNumber(metric, value);
  const sparkStatus = pulseStatus(status.tone);
  const critical = status.tone === 'danger';
  const readingKey = `${history[history.length - 2]?.t ?? ''}:${history[history.length - 1]?.t ?? ''}:${critical}`;

  const latest = useRef<Settled>({ delta, critical, text: number.text });
  useEffect(() => {
    latest.current = { delta, critical, text: number.text };
  }, [delta, critical, number.text]);
  const [settled, setSettled] = useState<Settled>(() => ({
    delta,
    critical,
    text: number.text,
  }));
  const onSettled = useCallback(() => {
    const next = latest.current;
    setSettled((prev) =>
      prev.delta === next.delta && prev.critical === next.critical && prev.text === next.text
        ? prev
        : next,
    );
  }, []);

  const counterProps = useAnimatedNumber(number.num, {
    decimals: number.decimals,
    readingKey,
    snapKey: `${shown.unit}:${number.decimals}`,
    onSettled,
  });

  const spark = colors.spark[critical ? 'critical' : metric];
  const lineColor = sparkStatus === 'idle' ? colors.offline : spark.line;
  const showDelta = sparkStatus !== 'idle' && settled.delta !== null;
  const settledSpark = colors.spark[settled.critical ? 'critical' : metric];
  const flat = settled.delta !== null && Math.abs(settled.delta) < UNCHANGED;
  const deltaText =
    settled.delta === null
      ? ''
      : flat
        ? '→ 0.0'
        : `${settled.delta > 0 ? '↑' : '↓'} ${Math.abs(settled.delta).toFixed(1)}`;
  const sizerText = settled.text.length > number.text.length ? settled.text : number.text;

  const a11y = [
    `${meta.label}, ${shown.spoken}`,
    status.label,
    showDelta && settled.delta !== null ? deltaWords(settled.delta) : null,
  ]
    .filter(Boolean)
    .join(', ');

  const body = (
    <>
      <View style={styles.pad}>
        <View style={styles.top}>
          <IconTile icon={meta.icon} color={iconColor} background={`${iconColor}1A`} size={36} />
          <StatusPill tone={status.tone} label={status.label} variant="plain" />
        </View>
        <Text variant="caption" color="secondary" numberOfLines={1} style={styles.label}>
          {meta.label}
        </Text>
        <View style={styles.valueRow}>
          <View style={styles.value} importantForAccessibility="no-hide-descendants">
            <Text variant="metric" tabular numberOfLines={1} style={styles.sizer}>
              {sizerText}
            </Text>
            <AnimatedTextInput
              animatedProps={counterProps}
              defaultValue={number.text}
              editable={false}
              focusable={false}
              caretHidden
              contextMenuHidden
              underlineColorAndroid="transparent"
              maxFontSizeMultiplier={1.25}
              accessibilityElementsHidden
              importantForAccessibility="no"
              style={[theme.typography.metric, styles.counter, { color: colors.text }]}
            />
          </View>
          <Text variant="caption" color="secondary" style={styles.unit}>
            {shown.unit}
          </Text>
          <View style={styles.spacer} />
          {showDelta ? (
            <Text
              variant="caption"
              tabular
              numberOfLines={1}
              tint={flat ? colors.textTertiary : settledSpark.text}
              style={styles.delta}
            >
              {deltaText}
            </Text>
          ) : null}
        </View>
      </View>
      <PulseSparkline data={history} color={lineColor} status={sparkStatus} />
    </>
  );

  const frame = [
    styles.card,
    { backgroundColor: colors.surface, borderColor: colors.border, boxShadow: cardShadow(theme) },
  ];

  if (!onPress) {
    return (
      <View style={frame} accessible accessibilityLabel={a11y}>
        {body}
      </View>
    );
  }
  return (
    <PressableCard onPress={onPress} label={a11y} style={frame}>
      {body}
    </PressableCard>
  );
});

function PressableCard({
  onPress,
  label,
  style,
  children,
}: {
  onPress: () => void;
  label: string;
  style: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint="Opens sensor details"
      style={({ pressed }) => [style, pressed ? styles.pressed : null]}
    >
      {children}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  card: {
    flex: 1,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
    minHeight: 168,
    justifyContent: 'space-between',
  },
  pad: { padding: 14, paddingBottom: 4 },
  top: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between' },
  label: { marginTop: 14 },
  valueRow: { flexDirection: 'row', alignItems: 'baseline', gap: 3 },
  value: { flexShrink: 1 },
  sizer: { opacity: 0 },
  counter: {
    position: 'absolute',
    left: 0,
    top: 0,
    width: '100%',
    height: '100%',
    padding: 0,
    margin: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    fontVariant: ['tabular-nums'],
    pointerEvents: 'none',
  },
  unit: { marginLeft: 1 },
  spacer: { flex: 1 },
  delta: { fontFamily: fonts.medium },
  pressed: { opacity: 0.9 },
});
