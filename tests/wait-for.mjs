import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

export async function until(condition, message) {
  const deadline = Date.now() + 4000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, message ?? 'Timed out waiting for ' + condition);
    await delay(10);
  }
}
