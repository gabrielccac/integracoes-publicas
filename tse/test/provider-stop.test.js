import { test } from 'node:test';
import assert from 'node:assert/strict';
import { solveBrowserChallenge } from '../src/challenge.js';

test('inferência cancelada não é registrada como erro do modelo', async () => {
  const controller = new AbortController();
  const records = [];
  const canvas = {
    first() { return this; },
    isVisible: async () => true,
    screenshot: async () => Buffer.from('fixture')
  };
  const frame = {
    url: () => 'https://newassets.hcaptcha.com/static#frame=challenge',
    frameElement: async () => ({ isVisible: async () => true }),
    locator: selector => selector === '.task-grid' ? { first: () => ({ isVisible: async () => false }) } : canvas
  };
  const result = await solveBrowserChallenge({ isClosed: () => false, frames: () => [frame] }, {
    signal: controller.signal,
    telemetry: { event: (event, fields) => records.push({ event, ...fields }) },
    locatePoints: async () => {
      controller.abort();
      throw Object.assign(new Error('cancelled'), { code: 'vision_cancelled' });
    }
  });
  assert.equal(result.status, 'interrompido');
  const completion = records.find(record => record.event === 'vision.completed');
  assert.equal(completion.outcome, 'cancelled');
  assert.equal(completion.error_code, undefined);
  assert.equal(records.some(record => record.outcome === 'error'), false);
});
