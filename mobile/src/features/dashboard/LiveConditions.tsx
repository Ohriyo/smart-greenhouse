import { router } from 'expo-router';
import { memo, useCallback, useMemo, type ReactNode } from 'react';
import { StyleSheet, useWindowDimensions, View } from 'react-native';

import { useShallow } from 'zustand/react/shallow';

import { SensorCard } from '@/components/greenhouse';
import { SectionHeader, SPARK_SLOTS } from '@/components/ui';
import { useLiveStore } from '@/store/liveStore';
import { selectRecent, useRecentStore, type RecentPoint } from '@/store/recentStore';
import type { AlertMetric, Thresholds } from '@/types/api';
import { MANILA_TZ } from '@/utils/manilaTime';
import { limitsFor, sensorStatus } from '@/utils/sensors';
import type { SparkPoint } from '@/utils/sparkGeometry';

import { useLiveness } from './useLiveness';

const ORDER: AlertMetric[] = ['airTemp', 'humidity', 'soilMoisture', 'lux'];
/** Below this width (or with big fonts) the grid uses one column. */
const ONE_COLUMN_BELOW = 360;

/** "LIVE CONDITIONS / Right now · Asia/Manila" + 2×2 sensor cards. */
export function LiveConditions({
  deviceId,
  thresholds,
}: {
  deviceId: string;
  thresholds: Thresholds | undefined;
}) {
  const { width, fontScale } = useWindowDimensions();
  const columns = width < ONE_COLUMN_BELOW || fontScale > 1.3 ? 1 : 2;
  const open = useCallback((metric: AlertMetric) => {
    router.push({ pathname: '/sensor/[metric]', params: { metric } });
  }, []);

  return (
    <View style={styles.section}>
      <SectionHeader eyebrow="Live conditions" title="Right now" right={MANILA_TZ} />
      <Grid columns={columns}>
        {ORDER.map((metric) => {
          const [min, max] = thresholds ? limitsFor(metric, thresholds) : [null, null];
          return (
            <HomeSensorCard
              key={metric}
              deviceId={deviceId}
              metric={metric}
              min={min}
              max={max}
              onOpen={open}
            />
          );
        })}
      </Grid>
    </View>
  );
}

/** The last `count` readings of one metric that have a value, oldest → newest (same point objects). */
function lastReadings(
  points: readonly RecentPoint[],
  metric: AlertMetric,
  count: number,
): RecentPoint[] {
  const out: RecentPoint[] = [];
  for (let i = points.length - 1; i >= 0 && out.length < count; i--) {
    const p = points[i];
    if (p && p[metric] !== null) out.push(p);
  }
  return out.reverse();
}

/**
 * One card bound to the stores. Selectors return primitives or shallow-equal
 * arrays, so a card re-renders only when its own sensor's data changes — never
 * on the 1-second "Updated 2 s ago" tick (that text owns its own timer).
 */
const HomeSensorCard = memo(function HomeSensorCard({
  deviceId,
  metric,
  min,
  max,
  onOpen,
}: {
  deviceId: string;
  metric: AlertMetric;
  min: number | null;
  max: number | null;
  onOpen: (metric: AlertMetric) => void;
}) {
  const value = useLiveStore((s) => s.readings[deviceId]?.[metric] ?? null);
  const liveness = useLiveness(deviceId);
  const recent = useRecentStore(
    useShallow((s) => lastReadings(selectRecent(s, deviceId), metric, SPARK_SLOTS)),
  );

  const { history, delta } = useMemo(() => {
    const series: SparkPoint[] = recent.flatMap((p) => {
      const v = p[metric];
      return v === null ? [] : [{ t: p.t, v }];
    });
    const last = series[series.length - 1];
    const prev = series[series.length - 2];
    return { history: series, delta: last && prev ? last.v - prev.v : null };
  }, [recent, metric]);

  const status = useMemo(
    () => sensorStatus(metric, value, min, max, liveness),
    [metric, value, min, max, liveness],
  );
  const press = useCallback(() => onOpen(metric), [onOpen, metric]);

  return (
    <SensorCard
      metric={metric}
      value={value}
      status={status}
      delta={delta}
      history={history}
      onPress={press}
    />
  );
});

function Grid({ columns, children }: { columns: number; children: ReactNode[] }) {
  const rows: ReactNode[][] = [];
  for (let i = 0; i < children.length; i += columns) rows.push(children.slice(i, i + columns));
  return (
    <View style={styles.grid}>
      {rows.map((row, r) => (
        <View key={r} style={styles.gridRow}>
          {row}
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  section: { gap: 12 },
  grid: { gap: 12 },
  gridRow: { flexDirection: 'row', gap: 12 },
});
