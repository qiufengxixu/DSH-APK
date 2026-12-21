import assert from 'node:assert/strict';
import { test } from 'node:test';

import { sourceLoader } from './load-source.mjs';

const { RemoteClient } = sourceLoader()('client');

test('panelUrl builds the proxied URL with the device token in the path', () => {
  const client = new RemoteClient({ baseUrl: 'http://192.168.10.40:8790', token: 'abc123' });
  assert.equal(client.panelUrl(), 'http://192.168.10.40:8790/v1/panel/abc123/');
  assert.equal(
    client.panelUrl('panel/status'),
    'http://192.168.10.40:8790/v1/panel/abc123/panel/status',
  );
  assert.equal(
    client.panelUrl('/dashboard?tab=logs'),
    'http://192.168.10.40:8790/v1/panel/abc123/dashboard?tab=logs',
  );
});

test('panelUrl stays undefined until the device holds a token', () => {
  const client = new RemoteClient({ baseUrl: 'http://10.0.2.2:8790' });
  assert.equal(client.panelUrl(), undefined);
});
