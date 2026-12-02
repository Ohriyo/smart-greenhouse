import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { toDeviceDto, toReadingDto, toThresholdsDto } from '../../domain/dto.js';
import {
  DeviceIdSchema,
  DeviceRenameBodySchema,
  HeatmapQuerySchema,
  HistoryQuerySchema,
  RecentQuerySchema,
  SoilCalibrationBodySchema,
  ThresholdsBodySchema,
  type DeviceCommand,
} from '../../domain/schemas.js';
import type { CommandRouter } from '../../ingest/commands.js';
import type { Ingest } from '../../ingest/ingest.js';
import type { Realtime } from '../../realtime/socket.js';
import { getDeviceOr404, listDevices, renameDevice } from '../../services/devices.js';
import { getHeatmap } from '../../services/heatmap.js';
import { getHistory } from '../../services/history.js';
import { getRecentReadings } from '../../services/recent.js';
import { getThresholds, replaceThresholds } from '../../services/thresholds.js';
import { ApiError } from '../errors.js';

function deviceIdParam(raw: string | undefined): string {
  const parsed = DeviceIdSchema.safeParse(raw);
  if (!parsed.success) throw new ApiError(404, 'NOT_FOUND', 'Device not found');
  return parsed.data;
}

export function devicesRouter(
  commands: Pick<CommandRouter, 'deliver'>,
  realtime: Realtime,
  ingest: Pick<Ingest, 'latestReading'>,
): Router {
  const router = Router();

  router.get('/', async (_req, res) => {
    const devices = await listDevices();
    res.json(devices.map(toDeviceDto));
  });

  router.patch('/:id', async (req, res) => {
    const device = await getDeviceOr404(deviceIdParam(req.params.id));
    const { name } = DeviceRenameBodySchema.parse(req.body);
    const dto = toDeviceDto(await renameDevice(device.id, name));
    realtime.emitDeviceStatus(dto);
    res.json(dto);
  });

  router.get('/:id/latest', async (req, res) => {
    const device = await getDeviceOr404(deviceIdParam(req.params.id));
    res.json({
      device: toDeviceDto(device),
      reading: await ingest.latestReading(device.id),
    });
  });

  router.get('/:id/history', async (req, res) => {
    const device = await getDeviceOr404(deviceIdParam(req.params.id));
    const query = HistoryQuerySchema.parse(req.query);
    res.json(await getHistory(device.id, query.metric, query.range));
  });

  router.get('/:id/heatmap', async (req, res) => {
    const device = await getDeviceOr404(deviceIdParam(req.params.id));
    const { metric, days } = HeatmapQuerySchema.parse(req.query);
    res.json(await getHeatmap(device.id, metric, days));
  });

  router.get('/:id/recent', async (req, res) => {
    const device = await getDeviceOr404(deviceIdParam(req.params.id));
    const { minutes } = RecentQuerySchema.parse(req.query);
    const to = new Date();
    const from = new Date(to.getTime() - minutes * 60_000);
    const readings = await getRecentReadings(device.id, from);
    res.json({
      deviceId: device.id,
      minutes,
      from: from.toISOString(),
      to: to.toISOString(),
      readings: readings.map(toReadingDto),
    });
  });

  router.get('/:id/thresholds', async (req, res) => {
    const device = await getDeviceOr404(deviceIdParam(req.params.id));
    res.json(toThresholdsDto(await getThresholds(device.id)));
  });

  router.put('/:id/thresholds', async (req, res) => {
    const device = await getDeviceOr404(deviceIdParam(req.params.id));
    const body = ThresholdsBodySchema.parse(req.body);
    const saved = await replaceThresholds(device.id, body);
    res.json({ thresholds: toThresholdsDto(saved) });
  });

  router.post('/:id/soil-calibration', async (req, res) => {
    const device = await getDeviceOr404(deviceIdParam(req.params.id));
    const { point } = SoilCalibrationBodySchema.parse(req.body);
    if (!device.online) {
      throw new ApiError(409, 'DEVICE_OFFLINE', `Device "${device.id}" is offline`);
    }
    const command: DeviceCommand = {
      id: randomUUID(),
      type: 'calibrateSoil',
      point,
      issuedAt: new Date().toISOString(),
    };
    const delivery = await commands.deliver(device.id, command);
    res
      .status(202)
      .json({ commandId: command.id, deviceId: device.id, point, status: 'queued', delivery });
  });

  return router;
}
