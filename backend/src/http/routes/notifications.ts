import { Router } from 'express';
import type { NotificationSettings, PushToken } from '../../generated/prisma/client.js';
import {
  ExpoPushTokenSchema,
  NotificationSettingsBodySchema,
  PushTestBodySchema,
  PushTokenBodySchema,
  SeveritySchema,
} from '../../domain/schemas.js';
import type { PushSender } from '../../push/sender.js';
import {
  deletePushToken,
  getNotificationSettings,
  updateNotificationSettings,
  upsertPushToken,
} from '../../services/notifications.js';

function toPushTokenDto(t: PushToken) {
  return {
    token: t.token,
    platform: t.platform,
    createdAt: t.createdAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
  };
}

function toSettingsDto(s: NotificationSettings) {
  return {
    enabled: s.enabled,
    minSeverity: SeveritySchema.catch('warning').parse(s.minSeverity),
    updatedAt: s.updatedAt.toISOString(),
  };
}

/** Push tokens (/api/push-tokens) and notification preferences (/api/notifications). */
export function notificationsRouter(push: PushSender): Router {
  const router = Router();

  router.post('/push-tokens', async (req, res) => {
    const body = PushTokenBodySchema.parse(req.body);
    const { pushToken, created } = await upsertPushToken(body.token, body.platform);
    res.status(created ? 201 : 200).json(toPushTokenDto(pushToken));
  });

  router.delete('/push-tokens/:token', async (req, res) => {
    const token = ExpoPushTokenSchema.parse(req.params.token);
    await deletePushToken(token);
    res.status(204).end();
  });

  router.get('/notifications/settings', async (_req, res) => {
    res.json(toSettingsDto(await getNotificationSettings()));
  });

  router.put('/notifications/settings', async (req, res) => {
    const body = NotificationSettingsBodySchema.parse(req.body);
    res.json(toSettingsDto(await updateNotificationSettings(body)));
  });

  router.post('/notifications/test', async (req, res) => {
    const { preset } = PushTestBodySchema.parse(req.body ?? {});
    res.json(await push.sendTest(preset));
  });

  return router;
}
