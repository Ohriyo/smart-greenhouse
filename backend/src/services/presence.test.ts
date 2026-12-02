// Database-backed: needs TEST_DATABASE_URL (backend/.env.test). First import = test env.
import { dbSkip, migrateTestDb, resetDb } from '../test/server.js';

import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { closeDatabase, prisma } from '../db.js';
import { markStaleDevicesOffline } from './devices.js';

const SEC = 1000;

describe('offline sweep per transport', { skip: dbSkip }, () => {
  const now = new Date();
  const ago = (sec: number) => new Date(now.getTime() - sec * SEC);
  const longAgo = ago(3600); // the backend has been listening for an hour

  before(() => {
    migrateTestDb();
  });
  beforeEach(async () => {
    await resetDb();
    // Both silent for 60 s with a 10 s interval: past 3 × 10 + 2 = 32 s.
    for (const [id, transport] of [
      ['gh-mqtt', 'mqtt'],
      ['gh-https', 'https'],
    ] as const) {
      await prisma.device.create({
        data: {
          id,
          name: id,
          online: true,
          lastSeen: ago(60),
          telemetryIntervalSec: 10,
          transport,
          thresholds: { create: {} },
        },
      });
    }
  });
  after(async () => {
    await closeDatabase();
  });

  const flippedIds = async (mqtt: Date | null) =>
    (await markStaleDevicesOffline(now, 90, { https: longAgo, mqtt })).map((d) => d.id).sort();

  it('broker connected: silent devices on either transport go offline', async () => {
    assert.deepEqual(await flippedIds(longAgo), ['gh-https', 'gh-mqtt']);
  });

  it('broker connection down: MQTT devices are not checked, HTTPS devices still are', async () => {
    assert.deepEqual(await flippedIds(null), ['gh-https']);
    const mqttDevice = await prisma.device.findUnique({ where: { id: 'gh-mqtt' } });
    assert.equal(mqttDevice?.online, true);
  });

  it('after a broker reconnection, MQTT devices get a full window from then', async () => {
    assert.deepEqual(await flippedIds(ago(20)), ['gh-https'], '20 s since reconnecting < 32 s');
    assert.deepEqual(await flippedIds(ago(40)), ['gh-mqtt'], '40 s since reconnecting > 32 s');
  });
});
