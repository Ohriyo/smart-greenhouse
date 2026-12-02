import { toAlertDto, type AlertDto } from '../domain/dto.js';
import { ALERT_METRICS, SeveritySchema, type AlertMetric } from '../domain/schemas.js';
import type { Device, Thresholds } from '../generated/prisma/client.js';
import { createLogger } from '../lib/logger.js';
import type { Realtime } from '../realtime/socket.js';
import { insertAlert, latestMetricAlerts, type NewAlert } from '../services/alerts.js';
import type { SensorValues } from '../services/readings.js';
import { getThresholds } from '../services/thresholds.js';
import type { SmsCandidate } from '../sms/notifier.js';
import {
  EMPTY_STATE,
  evaluateMetric,
  transitions,
  type MetricState,
  type RuleAlert,
} from './thresholdRule.js';

const log = createLogger('rules');

const LABEL: Record<AlertMetric, { name: string; unit: string; decimals: number }> = {
  airTemp: { name: 'Air temperature', unit: ' °C', decimals: 1 },
  humidity: { name: 'Humidity', unit: ' %', decimals: 1 },
  soilMoisture: { name: 'Soil moisture', unit: ' %', decimals: 1 },
  lux: { name: 'Light', unit: ' lx', decimals: 0 },
};

const LIMITS: Record<AlertMetric, (t: Thresholds) => [number | null, number | null]> = {
  airTemp: (t) => [t.airTempMin, t.airTempMax],
  humidity: (t) => [t.humidityMin, t.humidityMax],
  soilMoisture: (t) => [t.soilMoistureMin, t.soilMoistureMax],
  lux: (t) => [t.luxMin, t.luxMax],
};

/** Rounded to the metric's decimals, without a trailing ".0" (35 °C, 35.2 °C, 39.8 %). */
function fmt(metric: AlertMetric, v: number): string {
  const l = LABEL[metric];
  return `${String(Number(v.toFixed(l.decimals)))}${l.unit}`;
}

function messageFor(metric: AlertMetric, a: RuleAlert, value: number): string {
  const { name } = LABEL[metric];
  if (a.type === 'recovered') return `${name} back in range: ${fmt(metric, value)}`;
  const very = a.severity === 'critical' ? 'very ' : '';
  const word = a.type === 'above_max' ? 'high' : 'low';
  const limitText =
    a.limit === null ? '' : ` (${a.type === 'above_max' ? 'max' : 'min'} ${fmt(metric, a.limit)})`;
  return `${name} ${very}${word}: ${fmt(metric, value)}${limitText}`;
}

export interface RulesEngine {
  /** Check a stored reading against the device's thresholds. */
  evaluateReading(device: Device, reading: SensorValues): Promise<void>;
  /** Called once per online→offline transition. */
  deviceWentOffline(device: Device, reason: string): Promise<void>;
  /** Called once per offline→online transition (not for newly created devices). */
  deviceCameOnline(device: Device): Promise<void>;
}

export function createRulesEngine(opts: {
  realtime: Realtime;
  /** ALERT_COOLDOWN_MINUTES: a new episode within it (same metric) stays silent in the app. */
  cooldownMs: number;
  /** Called for every new alert (push notifications). Must not throw; not awaited. */
  onAlert?: (alert: AlertDto) => void;
  /**
   * Called when a reading crosses a limit or comes back inside it (SMS alerts,
   * which apply their own cooldown). Must not throw; not awaited.
   */
  onSmsCandidate?: (candidate: SmsCandidate) => void;
  /** Injected in tests. */
  clock?: () => number;
}): RulesEngine {
  const { realtime, cooldownMs, onAlert, onSmsCandidate } = opts;
  const clock = opts.clock ?? Date.now;
  const states = new Map<string, MetricState>();

  async function raise(alert: NewAlert): Promise<AlertDto> {
    const saved = await insertAlert(alert);
    log.info(`[${saved.severity}] ${saved.deviceId}: ${saved.message}`);
    const dto = toAlertDto(saved);
    realtime.emitAlert(dto); // app open: live list + toast
    onAlert?.(dto); // app closed: push notification (in the background, never blocks ingest)
    return dto;
  }

  /** In-memory state, restored from the alert table after a restart. */
  async function loadState(deviceId: string, metric: AlertMetric): Promise<MetricState> {
    const key = `${deviceId}:${metric}`;
    const cached = states.get(key);
    if (cached) return cached;

    const { breach, recovered } = await latestMetricAlerts(deviceId, metric);
    let state: MetricState = EMPTY_STATE;
    if (breach) {
      const severity = SeveritySchema.parse(breach.severity);
      const open = !recovered || recovered.id < breach.id;
      state = {
        episode: open
          ? {
              direction: breach.type === 'below_min' ? 'below_min' : 'above_max',
              announcedSeverity: severity,
            }
          : null,
        lastBreachAlertAt: breach.ts.getTime(),
        lastBreachAlertSeverity: severity,
      };
    }
    states.set(key, state);
    return state;
  }

  return {
    async evaluateReading(device, reading) {
      const thresholds = await getThresholds(device.id);
      const now = clock();
      for (const metric of ALERT_METRICS) {
        const value = reading[metric];
        if (value === null) continue; // sensor failure: keep the current state
        const [min, max] = LIMITS[metric](thresholds);
        const state = await loadState(device.id, metric);
        const result = evaluateMetric(metric, value, min, max, state, now, cooldownMs);
        states.set(`${device.id}:${metric}`, result.next);
        let alert: AlertDto | null = null;
        if (result.alert) {
          alert = await raise({
            deviceId: device.id,
            type: result.alert.type,
            severity: result.alert.severity,
            metric,
            value,
            // Only breach alerts carry the limit that was crossed.
            limit: result.alert.type === 'recovered' ? null : result.alert.limit,
            message: messageFor(metric, result.alert, value),
          });
        }
        if (!onSmsCandidate) continue;
        for (const t of transitions(state, result.next)) {
          const breach = t.kind !== 'recovered';
          // Link the SMS to the in-app alert of this same change, if one was created.
          const linked =
            alert && (breach ? alert.type === t.direction : alert.type === 'recovered')
              ? alert.id
              : null;
          onSmsCandidate({
            deviceId: device.id,
            metric,
            condition: breach ? (t.direction === 'above_max' ? 'HIGH' : 'LOW') : 'NORMAL',
            value,
            limit: breach ? (t.direction === 'above_max' ? max : min) : null,
            alertId: linked,
          });
        }
      }
    },

    async deviceWentOffline(device, reason) {
      await raise({
        deviceId: device.id,
        type: 'offline',
        severity: 'warning',
        metric: null,
        value: null,
        message: `${device.name} went offline (${reason})`,
      });
    },

    async deviceCameOnline(device) {
      await raise({
        deviceId: device.id,
        type: 'online',
        severity: 'info',
        metric: null,
        value: null,
        message: `${device.name} is back online`,
      });
    },
  };
}
