import { prisma } from '../db.js';
import type { Device } from '../generated/prisma/client.js';
import { ApiError } from '../http/errors.js';

/** Diagnostics the device reports in telemetry (stored on the Device row). */
export interface DeviceReport {
  rssi?: number | null;
  uptimeSec?: number;
  soilDryMv?: number;
  soilWetMv?: number;
  /** How this reading arrived. */
  transport?: 'mqtt' | 'https';
}

export interface PresenceResult {
  device: Device;
  /** true when `online` flipped (or the device was just created). */
  changed: boolean;
  /** true when the device was auto-registered by this call. */
  created: boolean;
  /** true when a live message had been received from the device before this call. */
  seenBefore: boolean;
  /** true when the reported soil calibration differs from the stored one (acknowledgement). */
  calibrationChanged: boolean;
  /** true when the reading arrived over a different transport than the previous one. */
  transportChanged: boolean;
}

/** Prisma data for the reported fields that are present (undefined = not reported). */
function reportData(report: DeviceReport | undefined, at: Date | null) {
  if (!report) return {};
  return {
    ...(report.rssi !== undefined ? { rssi: report.rssi } : {}),
    ...(report.uptimeSec !== undefined && at ? { uptimeSec: report.uptimeSec, uptimeAt: at } : {}),
    ...(report.soilDryMv !== undefined ? { soilDryMv: report.soilDryMv } : {}),
    ...(report.soilWetMv !== undefined ? { soilWetMv: report.soilWetMv } : {}),
    ...(report.transport !== undefined ? { transport: report.transport } : {}),
  };
}

/**
 * Create the device if unknown (auto-registration, with default thresholds),
 * then set its online flag and, when given, its lastSeen time, telemetry interval
 * and reported diagnostics (RSSI, uptime, soil calibration) in the same write.
 */
export async function setPresence(
  id: string,
  online: boolean,
  seenAt: Date | null,
  intervalSec?: number,
  report?: DeviceReport,
): Promise<PresenceResult> {
  const existing = await prisma.device.findUnique({ where: { id } });
  if (!existing) {
    const device = await prisma.device.create({
      data: {
        id,
        name: id,
        online,
        lastSeen: seenAt,
        telemetryIntervalSec: intervalSec ?? null,
        ...reportData(report, seenAt),
        thresholds: { create: {} },
      },
    });
    return {
      device,
      changed: true,
      created: true,
      seenBefore: false,
      calibrationChanged: false,
      transportChanged: device.transport !== null,
    };
  }
  const device = await prisma.device.update({
    where: { id },
    data: {
      online,
      ...(seenAt ? { lastSeen: seenAt } : {}),
      ...(intervalSec !== undefined ? { telemetryIntervalSec: intervalSec } : {}),
      ...reportData(report, seenAt),
    },
  });
  return {
    device,
    changed: existing.online !== online,
    created: false,
    seenBefore: existing.lastSeen !== null,
    calibrationChanged:
      existing.soilDryMv !== device.soilDryMv || existing.soilWetMv !== device.soilWetMv,
    transportChanged: existing.transport !== device.transport,
  };
}

/** Renames a device. The id (the deviceId the ESP32 sends) never changes. */
export function renameDevice(id: string, name: string): Promise<Device> {
  return prisma.device.update({ where: { id }, data: { name } });
}

export function getDevice(id: string): Promise<Device | null> {
  return prisma.device.findUnique({ where: { id } });
}

export function listDevices(): Promise<Device[]> {
  return prisma.device.findMany({ orderBy: { id: 'asc' } });
}

export async function getDeviceOr404(id: string): Promise<Device> {
  const device = await prisma.device.findUnique({ where: { id } });
  if (!device) throw new ApiError(404, 'NOT_FOUND', `Device "${id}" not found`);
  return device;
}

/**
 * The device a single-greenhouse endpoint (/api/readings/latest, /api/stats, …)
 * refers to: `requested` if given (404 if unknown), otherwise `defaultId` if it
 * exists, otherwise the first device by id. null = no device has reported yet.
 */
export async function resolveDevice(
  requested: string | undefined,
  defaultId: string,
): Promise<Device | null> {
  if (requested !== undefined) return getDeviceOr404(requested);
  return (
    (await prisma.device.findUnique({ where: { id: defaultId } })) ??
    (await prisma.device.findFirst({ orderBy: { id: 'asc' } }))
  );
}

/**
 * Marks the device offline unless a reading arrived after `since` (used after its
 * MQTT Last Will, once the grace period has passed). Returns the device if it flipped.
 */
export async function markOfflineIfSilentSince(id: string, since: Date): Promise<Device | null> {
  const { count } = await prisma.device.updateMany({
    where: { id, online: true, OR: [{ lastSeen: null }, { lastSeen: { lte: since } }] },
    data: { online: false },
  });
  return count === 1 ? prisma.device.findUnique({ where: { id } }) : null;
}

/** Extra slack on top of 3 intervals for network jitter. */
const OFFLINE_GRACE_MS = 2_000;

/** How long a device may stay silent before it is considered offline. */
export function offlineAfterMs(device: Device, fallbackSec: number): number {
  return device.telemetryIntervalSec
    ? 3 * device.telemetryIntervalSec * 1000 + OFFLINE_GRACE_MS
    : fallbackSec * 1000;
}

/** Since when the backend could have received readings, per transport. */
export interface ListeningSince {
  /** POST /api/readings: the backend's start. */
  https: Date;
  /** The broker: since the backend's (re)connection to it; null while disconnected. */
  mqtt: Date | null;
}

/**
 * Marks online devices offline when silent for 3 reading intervals (or
 * `fallbackSec` if the interval is unknown). Silence is only counted since the
 * backend could hear the device: since its start (while it was down or asleep on
 * Render it could not have received anything) and, for a device on MQTT, since
 * its connection to the broker. While that is down, MQTT devices are not checked:
 * they keep publishing to the broker and don't switch to HTTPS, so their silence
 * says nothing. Returns the devices that flipped.
 */
export async function markStaleDevicesOffline(
  now: Date,
  fallbackSec: number,
  listeningSince: ListeningSince,
): Promise<Device[]> {
  const online = await prisma.device.findMany({ where: { online: true } });
  const flipped: Device[] = [];
  for (const d of online) {
    const heardSince = d.transport === 'mqtt' ? listeningSince.mqtt : listeningSince.https;
    if (!heardSince) continue; // broker connection down: can't tell
    const since = Math.max(d.lastSeen?.getTime() ?? 0, heardSince.getTime());
    const silentMs = now.getTime() - since;
    if (silentMs <= offlineAfterMs(d, fallbackSec)) continue;
    // Conditional update: skip if a message arrived meanwhile (lastSeen changed).
    const { count } = await prisma.device.updateMany({
      where: { id: d.id, online: true, lastSeen: d.lastSeen },
      data: { online: false },
    });
    if (count === 1) flipped.push({ ...d, online: false });
  }
  return flipped;
}
