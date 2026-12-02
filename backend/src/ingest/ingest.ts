import { toDeviceDto, toReadingDto, type ReadingDto } from '../domain/dto.js';
import type { DeviceCommand, ReadingBody } from '../domain/schemas.js';
import type { DevTools } from '../dev/devTools.js';
import { createLogger } from '../lib/logger.js';
import type { Realtime } from '../realtime/socket.js';
import type { RulesEngine } from '../rules/engine.js';
import { setPresence, type PresenceResult } from '../services/devices.js';
import {
  getLatestReading,
  pickTimestamp,
  saveReading,
  type SensorValues,
} from '../services/readings.js';
import type { CommandRouter, Transport } from './commands.js';

const log = createLogger('ingest');

export interface IngestResult {
  /** The reading; `id` is null when it went live only and was not stored. */
  reading: ReadingDto;
  /** Commands queued for this device (delivered once: in the HTTP response, or published over MQTT). */
  commands: DeviceCommand[];
}

export interface Ingest {
  /**
   * Handles a reading (MQTT telemetry or POST /api/readings) and resolves once the
   * device is updated and the reading stored (or skipped, see `storeIntervalMs`).
   * Alert rules, SMS/push and live updates run afterwards in the background:
   * their failures are logged and never reach the device.
   */
  ingestReading(
    deviceId: string,
    body: ReadingBody,
    receivedAt: Date,
    via: Transport,
  ): Promise<IngestResult>;
  /** The newest reading of a device, stored or live-only; null before any. */
  latestReading(deviceId: string): Promise<ReadingDto | null>;
  /** Resolves when all queued background work has finished (tests, shutdown). */
  idle(): Promise<void>;
}

interface IngestDeps {
  realtime: Realtime;
  rules: RulesEngine;
  /** Remembers which devices are the simulator (dev-only Demo tools). */
  devTools: Pick<DevTools, 'noteTelemetry'>;
  commands: Pick<CommandRouter, 'takeFor'>;
  /**
   * Store at most one reading per device in this many ms (0 = store every reading).
   * The others still go to the app and through the alert rules.
   */
  storeIntervalMs: number;
}

function liveReadingDto(deviceId: string, ts: Date, v: SensorValues): ReadingDto {
  return {
    id: null,
    deviceId,
    ts: ts.toISOString(),
    airTemp: v.airTemp,
    humidity: v.humidity,
    soilMoisture: v.soilMoisture,
    soilRaw: v.soilRaw,
    lux: v.lux,
    rssi: v.rssi,
  };
}

export function createIngest({
  realtime,
  rules,
  devTools,
  commands,
  storeIntervalMs,
}: IngestDeps): Ingest {
  // Readings of one device are processed strictly in order (presence and the
  // alert rules depend on the previous reading); devices run concurrently.
  const queues = new Map<string, Promise<void>>();
  /** Last reported sensor error set per device ("dht,soil"), to log changes only. */
  const sensorErrors = new Map<string, string>();
  /** Time (ms) of the last stored reading per device, since this process started. */
  const lastStoredAt = new Map<string, number>();
  /** The newest reading per device, stored or not (for /latest). */
  const latest = new Map<string, ReadingDto>();

  function enqueue(deviceId: string, task: () => Promise<void>): void {
    const next = (queues.get(deviceId) ?? Promise.resolve()).then(task).catch((err: unknown) => {
      log.error(`processing failed for ${deviceId}`, err);
    });
    queues.set(deviceId, next);
    void next.finally(() => {
      if (queues.get(deviceId) === next) queues.delete(deviceId);
    });
  }

  function logSensorErrors(deviceId: string, errors: readonly string[] | undefined): void {
    const set = [...(errors ?? [])].sort().join(',');
    if ((sensorErrors.get(deviceId) ?? '') === set) return;
    sensorErrors.set(deviceId, set);
    if (set) log.warn(`${deviceId}: sensor error(s): ${set}`);
    else log.info(`${deviceId}: all sensors ok`);
  }

  /**
   * True if this reading should be stored. Half a device interval of slack keeps the
   * spacing near storeIntervalMs despite jitter (10 s readings: stored every ~30 s,
   * not every 40 s); a device that reports every 30 s or slower has each one stored.
   * A clock jump backwards counts like a gap, so storing never stalls.
   */
  function shouldStore(deviceId: string, tsMs: number, intervalSec: number | undefined): boolean {
    const last = lastStoredAt.get(deviceId);
    if (storeIntervalMs <= 0 || last === undefined) return true;
    const slackMs = Math.min(((intervalSec ?? 0) * 1000) / 2, storeIntervalMs / 2);
    return Math.abs(tsMs - last) >= storeIntervalMs - slackMs;
  }

  return {
    ingestReading(deviceId, body, receivedAt, via) {
      return new Promise<IngestResult>((resolve, reject) => {
        enqueue(deviceId, async () => {
          // 1. Device state + store (the request waits for this part only).
          const ts = pickTimestamp(body.ts, receivedAt);
          let presence: PresenceResult;
          let reading: ReadingDto;
          try {
            presence = await setPresence(deviceId, true, receivedAt, body.intervalSec, {
              rssi: body.rssi,
              uptimeSec: body.uptimeSec,
              soilDryMv: body.soilDryMv,
              soilWetMv: body.soilWetMv,
              transport: via,
            });
            if (shouldStore(deviceId, ts.getTime(), body.intervalSec)) {
              reading = toReadingDto(await saveReading(deviceId, body, ts));
              lastStoredAt.set(deviceId, ts.getTime());
            } else {
              reading = liveReadingDto(deviceId, ts, body);
            }
          } catch (err) {
            reject(err instanceof Error ? err : new Error(String(err)));
            return;
          }
          const previous = latest.get(deviceId);
          if (!previous || previous.ts <= reading.ts) latest.set(deviceId, reading);
          resolve({ reading, commands: commands.takeFor(deviceId, via) });

          // 2. Everything else, after the device got its answer.
          logSensorErrors(deviceId, body.errors);
          devTools.noteTelemetry(deviceId, body.simulator);
          if (presence.transportChanged) {
            log.info(
              via === 'mqtt'
                ? `${deviceId} sends over MQTT`
                : `${deviceId} sends over HTTPS${presence.created ? '' : ' (MQTT fallback)'}`,
            );
          }
          if (presence.calibrationChanged) {
            log.info(
              `${deviceId} soil calibration now dry ${body.soilDryMv} / wet ${body.soilWetMv} mV`,
            );
          }
          const deviceDto = toDeviceDto(presence.device);
          // device:status: online/offline, the transport or the soil calibration
          // (acknowledgement) changed.
          if (presence.changed || presence.calibrationChanged || presence.transportChanged) {
            realtime.emitDeviceStatus(deviceDto);
          }
          realtime.emitTelemetry(reading);
          if (presence.changed) {
            log.info(`${deviceId} is online`);
            // No "back online" alert for a device we had never heard from.
            if (presence.seenBefore) await rules.deviceCameOnline(presence.device);
          }
          // Every reading, stored or not: an alert doesn't wait for the next stored one.
          await rules.evaluateReading(presence.device, body);
        });
      });
    },

    async latestReading(deviceId) {
      const stored = await getLatestReading(deviceId);
      const storedDto = stored ? toReadingDto(stored) : null;
      const live = latest.get(deviceId) ?? null;
      // ISO strings in UTC compare correctly as text.
      if (live && (!storedDto || live.ts >= storedDto.ts)) return live;
      return storedDto;
    },

    async idle() {
      // Work may queue more work (e.g. alerts → SMS); loop until it settles.
      while (queues.size > 0) await Promise.all([...queues.values()]);
    },
  };
}
