/**
 * API integration tests: the real app (routes, middleware, container,
 * services) booted on an ephemeral port with the in-memory persistence
 * driver — one command, zero external services.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';

import type { CursorPage } from '@shared/api/cursor-pagination';
import { APP_VERSION_HEADER, PLATFORM_HEADER } from '@shared/api/headers';
import { VERSION_HEADER } from '@shared/api/version';
import type { Sitemap } from '@shared/domain/sitemap';
import type { Todo } from '@shared/domain/todo';
import type { User } from '@shared/domain/user';

import { bridgePubSubToWebSocket, buildApp, type SocketData } from '../app';
import { memberCookie as signedInCookie, startFakeIssuer } from '../auth/fake-issuer';
import { loadServerConfig, type ServerConfig } from '../config';
import { createContainer, type Container } from '../container';
import { silentLogger } from '../lib/log';
import type { PushMessage, PushSender } from '../push/types';
import type { DevicePushToken } from '../repositories/types';
import type { AppState } from '../routes/health';
import { startWorker } from '../worker';

const ALLOWED_ORIGIN = 'https://allowed.example.com';
const ADMIN_TOKEN = 'integration-test-admin-token';
const VOICE_TOKEN = 'integration-test-voice-token';

/** The member server, standing in: signs members in and says who they are. */
const issuer = startFakeIssuer();
let config: ServerConfig;
let container: Container;
let state: AppState;
let server: Bun.Server<SocketData>;
let baseUrl: string;
let stopBridge: () => Promise<void>;
let stopWorker: () => Promise<void>;
let pushSends: { tokens: readonly DevicePushToken[]; message: PushMessage }[];

const recordingPushSender: PushSender = {
  driver: 'recording',
  send(tokens, message) {
    pushSends.push({ tokens, message });
    return Promise.resolve(tokens.map(({ token }) => ({ token, ok: true })));
  },
};
/** Session cookie of a signed-in member — writing todos needs one. */
let memberCookie: string;

beforeAll(async () => {
  config = issuer.config({
    APP_ENV: 'local',
    PUBSUB_DRIVER: 'memory',
    CORS_ORIGINS: ALLOWED_ORIGIN,
    ADMIN_TOKEN,
    VOICE_TOKEN,
  });
  container = createContainer(config, {
    log: silentLogger,
    pushSender: recordingPushSender,
    versionPolicyCacheTtlMs: 0, // upserted policies must be visible immediately
  });
  state = { shuttingDown: false };
  const app = buildApp(container, state);
  server = Bun.serve({ port: 0, ...app });
  baseUrl = String(server.url).replace(/\/$/, '');
  stopBridge = await bridgePubSubToWebSocket(server, container);
  stopWorker = await startWorker(container);
  memberCookie = signedInCookie(config, { userId: 'tester', displayName: 'Tester' });
});

afterAll(async () => {
  await stopWorker();
  await stopBridge();
  await server.stop(true);
  await container.dispose();
  await issuer.stop();
});

beforeEach(async () => {
  pushSends = [];
  // Isolate tests: wipe every todo through the public API.
  let page = await api<{ items: Todo[] }>('GET', '/api/todos?pageSize=100');
  while (page.body.items.length > 0) {
    for (const todo of page.body.items) await api('DELETE', `/api/todos/${todo.id}`);
    page = await api<{ items: Todo[] }>('GET', '/api/todos?pageSize=100');
  }
  state.shuttingDown = false;
});

/**
 * Calls the API as the signed-in member by default; `as: 'guest'` sends no
 * session. An explicit `cookie` header wins over either.
 */
async function api<T = unknown>(
  method: string,
  path: string,
  options: { body?: unknown; headers?: Record<string, string>; as?: 'member' | 'guest' } = {},
): Promise<{ status: number; body: T; headers: Headers }> {
  const response = await fetch(baseUrl + path, {
    method,
    redirect: 'manual', // the sign-in routes answer with redirects to check
    headers: {
      ...((options.as ?? 'member') === 'member' ? { cookie: memberCookie } : {}),
      ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...options.headers,
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const text = await response.text();
  const isJson = response.headers.get('content-type')?.includes('application/json') ?? false;
  return {
    status: response.status,
    body: (isJson && text ? JSON.parse(text) : undefined) as T,
    headers: response.headers,
  };
}

const asAdmin = { authorization: `Bearer ${ADMIN_TOKEN}` };
const asVoice = { authorization: `Bearer ${VOICE_TOKEN}` };

interface VoiceBody {
  speech: string;
  data: Record<string, unknown>;
}

describe('voice intents (/api/voice/*)', () => {
  test('executes an api intent and answers with a spoken sentence', async () => {
    const { status, body } = await api<VoiceBody>('POST', '/api/voice/todo.create', {
      headers: asVoice,
      body: { title: 'Call the garage' },
    });
    expect(status).toBe(200);
    expect(body.speech).toContain('Call the garage');
    expect(body.data.id).toBeString();

    // The spoken action really landed in the domain, not in a side channel.
    const list = await api<{ items: Todo[] }>('GET', '/api/todos?pageSize=100');
    expect(list.body.items.map((todo) => todo.title)).toContain('Call the garage');
  });

  test('localizes the spoken answer from Accept-Language', async () => {
    const { body } = await api<VoiceBody>('POST', '/api/voice/todo.summary', {
      headers: { ...asVoice, 'accept-language': 'ko' },
    });
    expect(body.speech).toBe('남은 할 일이 없어요.');
  });

  test('counts open todos for the summary intent', async () => {
    await api('POST', '/api/todos', { body: { title: 'one' } });
    await api('POST', '/api/todos', { body: { title: 'two' } });
    const { body } = await api<VoiceBody>('POST', '/api/voice/todo.summary', { headers: asVoice });
    expect(body.data.count).toBe(2);
    expect(body.speech).toContain('2');
  });

  test('rejects a call without a voice token', async () => {
    const { status } = await api('POST', '/api/voice/todo.summary', {});
    expect(status).toBe(401);
  });

  test('rejects a wrong voice token', async () => {
    const { status } = await api('POST', '/api/voice/todo.summary', {
      headers: { authorization: 'Bearer nope' },
    });
    expect(status).toBe(401);
  });

  test('404s for deeplink intents — they have no server representation', async () => {
    const { status } = await api('POST', '/api/voice/todos.search', {
      headers: asVoice,
      body: { query: 'milk' },
    });
    expect(status).toBe(404);
  });

  test('404s for an id that is not in the catalog', async () => {
    const { status } = await api('POST', '/api/voice/nope.nope', { headers: asVoice });
    expect(status).toBe(404);
  });

  test('rejects a blank dictation with a validation error', async () => {
    const { status, body } = await api<{ error: { code: string } }>(
      'POST',
      '/api/voice/todo.create',
      { headers: asVoice, body: { title: '   ' } },
    );
    expect(status).toBe(400);
    expect(body.error.code).toBe('VALIDATION_ERROR');
  });

  test('is exempt from the 426 upgrade gate (assistants have no app version)', async () => {
    await api('PUT', '/api/admin/version-policy/ios', {
      headers: asAdmin,
      body: {
        minSupportedVersion: '9.0.0',
        latestVersion: '9.0.0',
        updateMode: 'force',
        storeUrl: 'https://apps.apple.com/app/id0',
      },
    });
    const { status } = await api<VoiceBody>('POST', '/api/voice/todo.summary', {
      headers: { ...asVoice, [PLATFORM_HEADER]: 'ios', [APP_VERSION_HEADER]: '1.0.0' },
    });
    expect(status).toBe(200);

    // Restore: other tests rely on there being no forcing policy.
    await api('PUT', '/api/admin/version-policy/ios', {
      headers: asAdmin,
      body: {
        minSupportedVersion: '1.0.0',
        latestVersion: '1.0.0',
        updateMode: 'none',
        storeUrl: 'https://apps.apple.com/app/id0',
      },
    });
  });
});

describe('health endpoints', () => {
  test('liveness reports ok + version', async () => {
    const { status, body } = await api<{ status: string; version: string }>(
      'GET',
      '/api/health/live',
    );
    expect(status).toBe(200);
    expect(body.status).toBe('ok');
    expect(body.version).toBe('dev');
  });

  test('readiness reports db state', async () => {
    const { status, body } = await api<{ ready: boolean; db: string }>('GET', '/api/health/ready');
    expect(status).toBe(200);
    expect(body).toMatchObject({ ready: true, db: 'up' });
  });

  test('readiness turns 503 while shutting down (LB drain)', async () => {
    state.shuttingDown = true;
    const { status, body } = await api<{ ready: boolean }>('GET', '/api/health/ready');
    expect(status).toBe(503);
    expect(body.ready).toBe(false);
  });
});

describe('todos CRUD', () => {
  test('full lifecycle: create → read → update → delete', async () => {
    const created = await api<Todo>('POST', '/api/todos', { body: { title: 'Integration' } });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ title: 'Integration', status: 'open' });
    expect(created.body.createdAt).toMatch(/Z$/); // UTC at the boundary

    const fetched = await api<Todo>('GET', `/api/todos/${created.body.id}`);
    expect(fetched.status).toBe(200);
    expect(fetched.body.id).toBe(created.body.id);

    const updated = await api<Todo>('PATCH', `/api/todos/${created.body.id}`, {
      body: { status: 'done' },
    });
    expect(updated.status).toBe(200);
    expect(updated.body.status).toBe('done');

    const deleted = await api('DELETE', `/api/todos/${created.body.id}`);
    expect(deleted.status).toBe(204);

    const gone = await api<{ error: { code: string } }>('GET', `/api/todos/${created.body.id}`);
    expect(gone.status).toBe(404);
    expect(gone.body.error.code).toBe('NOT_FOUND');
  });

  test('rejects invalid bodies with the error envelope', async () => {
    const { status, body } = await api<{ error: { code: string; details: unknown[] } }>(
      'POST',
      '/api/todos',
      { body: { title: '' } },
    );
    expect(status).toBe(400);
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(Array.isArray(body.error.details)).toBe(true);
  });

  test('rejects malformed JSON as a validation error, not a 500', async () => {
    const response = await fetch(`${baseUrl}/api/todos`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: memberCookie },
      body: '{not json',
    });
    expect(response.status).toBe(400);
  });

  test('localizes error messages from Accept-Language and ?lang', async () => {
    const korean = await api<{ error: { message: string } }>('POST', '/api/todos', {
      body: {},
      headers: { 'accept-language': 'ko-KR,ko;q=0.9' },
    });
    expect(korean.body.error.message).toBe('요청에 잘못된 데이터가 포함되어 있습니다.');

    const override = await api<{ error: { message: string } }>('GET', '/api/todos/none?lang=ko');
    expect(override.body.error.message).toBe('요청한 리소스를 찾을 수 없습니다.');
  });
});

describe('todos list — pagination / sorting / filtering', () => {
  beforeEach(async () => {
    for (const title of ['Alpha', 'Bravo', 'Charlie']) {
      await api('POST', '/api/todos', { body: { title } });
    }
    const list = await api<{ items: Todo[] }>('GET', '/api/todos?q=Bravo');
    const bravo = list.body.items[0];
    if (!bravo) throw new Error('seed failed');
    await api('PATCH', `/api/todos/${bravo.id}`, { body: { status: 'done' } });
  });

  test('returns the Page envelope with working pagination', async () => {
    const first = await api<{
      items: Todo[];
      totalItems: number;
      totalPages: number;
      hasNextPage: boolean;
    }>('GET', '/api/todos?page=1&pageSize=2');
    expect(first.status).toBe(200);
    expect(first.body.items).toHaveLength(2);
    expect(first.body).toMatchObject({ totalItems: 3, totalPages: 2, hasNextPage: true });

    const second = await api<{ items: Todo[]; hasNextPage: boolean }>(
      'GET',
      '/api/todos?page=2&pageSize=2',
    );
    expect(second.body.items).toHaveLength(1);
    expect(second.body.hasNextPage).toBe(false);
  });

  test('filters by status and q', async () => {
    const done = await api<{ items: Todo[] }>('GET', '/api/todos?status=done');
    expect(done.body.items.map((todo) => todo.title)).toEqual(['Bravo']);

    const searched = await api<{ items: Todo[] }>('GET', '/api/todos?q=alp');
    expect(searched.body.items.map((todo) => todo.title)).toEqual(['Alpha']);
  });

  test('sorts by the whitelisted fields', async () => {
    const byTitle = await api<{ items: Todo[] }>('GET', '/api/todos?sortBy=title&sortOrder=asc');
    expect(byTitle.body.items.map((todo) => todo.title)).toEqual(['Alpha', 'Bravo', 'Charlie']);
  });

  test('rejects out-of-contract list params', async () => {
    expect((await api('GET', '/api/todos?pageSize=1000')).status).toBe(400);
    expect((await api('GET', '/api/todos?page=abc')).status).toBe(400);
    expect((await api('GET', '/api/todos?sortBy=id')).status).toBe(400);
  });
});

describe('todos list — cursor pagination (the app’s infinite scroll)', () => {
  beforeEach(async () => {
    for (const title of ['Alpha', 'Bravo', 'Charlie']) {
      await api('POST', '/api/todos', { body: { title } });
    }
  });

  test('walks pages via nextCursor to the end', async () => {
    const first = await api<CursorPage<Todo>>('GET', '/api/todos?limit=2');
    expect(first.status).toBe(200);
    expect(first.body.items).toHaveLength(2);
    expect(first.body.nextCursor).not.toBeNull();

    const second = await api<CursorPage<Todo>>(
      'GET',
      `/api/todos?limit=2&cursor=${encodeURIComponent(first.body.nextCursor!)}`,
    );
    expect(second.body.items).toHaveLength(1);
    expect(second.body.nextCursor).toBeNull();

    const seen = [...first.body.items, ...second.body.items].map((todo) => todo.title);
    expect(seen.sort()).toEqual(['Alpha', 'Bravo', 'Charlie']);
  });

  test('cursor stays correct when rows are inserted between pages', async () => {
    const first = await api<CursorPage<Todo>>('GET', '/api/todos?limit=2');
    // The guarantee is for rows that are strictly NEWER than the cursor. The
    // in-memory store stamps createdAt in milliseconds, so an insert in the
    // same millisecond as the seed rows ties with them and the tie is broken
    // by the random id — sometimes after the cursor. Step past that tick.
    await Bun.sleep(2);
    await api('POST', '/api/todos', { body: { title: 'Delta (inserted mid-scroll)' } });

    const second = await api<CursorPage<Todo>>(
      'GET',
      `/api/todos?limit=2&cursor=${encodeURIComponent(first.body.nextCursor!)}`,
    );
    // Keyset pagination: the new (newer) row does NOT shift already-read
    // pages — no duplicates, no skipped rows.
    const seen = [...first.body.items, ...second.body.items].map((todo) => todo.title);
    expect(seen).toHaveLength(3);
    expect(new Set(seen).size).toBe(3);
    expect(seen).not.toContain('Delta (inserted mid-scroll)');
  });

  test('honours the same filters and sorting as the page mode', async () => {
    const byTitle = await api<CursorPage<Todo>>(
      'GET',
      '/api/todos?limit=10&sortBy=title&sortOrder=asc',
    );
    expect(byTitle.body.items.map((todo) => todo.title)).toEqual(['Alpha', 'Bravo', 'Charlie']);

    const searched = await api<CursorPage<Todo>>('GET', '/api/todos?limit=10&q=alp');
    expect(searched.body.items.map((todo) => todo.title)).toEqual(['Alpha']);
  });

  test('rejects out-of-contract cursor params and foreign cursors', async () => {
    expect((await api('GET', '/api/todos?limit=1000')).status).toBe(400);
    expect((await api('GET', '/api/todos?limit=abc')).status).toBe(400);
    expect((await api('GET', '/api/todos?cursor=%21%21garbage')).status).toBe(400);
  });
});

describe('version policy + 426 upgrade gate', () => {
  beforeEach(async () => {
    await api('PUT', '/api/admin/version-policy/ios', {
      headers: asAdmin,
      body: {
        minSupportedVersion: '2.0.0',
        latestVersion: '2.1.0',
        updateMode: 'ota',
        storeUrl: 'https://apps.apple.com/app/id0000000000',
      },
    });
  });

  test('GET /api/version-policy returns the platform policy', async () => {
    const { status, body } = await api<{ minSupportedVersion: string }>(
      'GET',
      '/api/version-policy?platform=ios',
    );
    expect(status).toBe(200);
    expect(body.minSupportedVersion).toBe('2.0.0');

    const viaHeader = await api<{ platform: string }>('GET', '/api/version-policy', {
      headers: { [PLATFORM_HEADER]: 'ios' },
    });
    expect(viaHeader.body.platform).toBe('ios');
  });

  test('unknown/missing platform → 400; unconfigured platform → 404', async () => {
    expect((await api('GET', '/api/version-policy?platform=web')).status).toBe(400);
    expect((await api('GET', '/api/version-policy')).status).toBe(400);
    expect((await api('GET', '/api/version-policy?platform=android')).status).toBe(404);
  });

  test('an app below minSupportedVersion is rejected with 426 + upgrade details', async () => {
    const { status, body } = await api<{
      error: { code: string; details: { storeUrl: string; minSupportedVersion: string } };
    }>('GET', '/api/todos', {
      headers: { [APP_VERSION_HEADER]: '1.9.0', [PLATFORM_HEADER]: 'ios' },
    });
    expect(status).toBe(426);
    expect(body.error.code).toBe('UPGRADE_REQUIRED');
    expect(body.error.details).toMatchObject({
      minSupportedVersion: '2.0.0',
      clientVersion: '1.9.0',
      storeUrl: 'https://apps.apple.com/app/id0000000000',
    });
  });

  test('supported versions pass the gate', async () => {
    const atMin = await api('GET', '/api/todos', {
      headers: { [APP_VERSION_HEADER]: '2.0.0', [PLATFORM_HEADER]: 'ios' },
    });
    expect(atMin.status).toBe(200);
  });

  test('the policy/config endpoints stay reachable for outdated apps', async () => {
    const outdated = { [APP_VERSION_HEADER]: '1.0.0', [PLATFORM_HEADER]: 'ios' };
    expect(
      (await api('GET', '/api/version-policy?platform=ios', { headers: outdated })).status,
    ).toBe(200);
    expect((await api('GET', '/api/app-config', { headers: outdated })).status).toBe(200);
    expect((await api('GET', '/api/todos', { headers: outdated })).status).toBe(426);
  });

  test('requests without app headers (browser client, curl, probes) bypass the gate', async () => {
    expect((await api('GET', '/api/todos')).status).toBe(200);
    // Platform without version / unknown platform: also not an app build.
    expect((await api('GET', '/api/todos', { headers: { [PLATFORM_HEADER]: 'ios' } })).status).toBe(
      200,
    );
    expect(
      (
        await api('GET', '/api/todos', {
          headers: { [APP_VERSION_HEADER]: '1.0.0', [PLATFORM_HEADER]: 'windows' },
        })
      ).status,
    ).toBe(200);
  });

  test('an app semver never trips the browser deployment handshake', async () => {
    // Same header, different meaning: `X-Platform` decides which check runs.
    const { status } = await api('GET', '/api/todos', {
      headers: { [APP_VERSION_HEADER]: '2.5.0', [PLATFORM_HEADER]: 'android' },
    });
    expect(status).toBe(200);
  });
});

describe('remote config: polling with ETag/304 + admin writes + WS push', () => {
  test('GET returns the envelope with an ETag; If-None-Match saves traffic', async () => {
    const first = await api<{ revision: number; entries: Record<string, unknown> }>(
      'GET',
      '/api/app-config',
    );
    expect(first.status).toBe(200);
    const etag = first.headers.get('etag');
    expect(etag).toBe(`"cfg-${first.body.revision}"`);

    const notModified = await api('GET', '/api/app-config', {
      headers: { 'if-none-match': etag! },
    });
    expect(notModified.status).toBe(304);
    expect(notModified.body).toBeUndefined();
    expect(notModified.headers.get('etag')).toBe(etag);
  });

  test('admin write bumps the revision → old ETag misses; GET reflects the change', async () => {
    const before = await api<{ revision: number }>('GET', '/api/app-config');
    const etag = before.headers.get('etag')!;

    const put = await api<{ revision: number }>('PUT', '/api/admin/app-config/maintenance', {
      headers: asAdmin,
      body: { value: { enabled: true, message: 'Back soon' } },
    });
    expect(put.status).toBe(200);
    expect(put.body.revision).toBe(before.body.revision + 1);

    const after = await api<{ revision: number; entries: Record<string, unknown> }>(
      'GET',
      '/api/app-config',
      { headers: { 'if-none-match': etag } },
    );
    expect(after.status).toBe(200); // ETag miss → full body again
    expect(after.body.entries.maintenance).toEqual({ enabled: true, message: 'Back soon' });
  });

  test('a config change is pushed to connected WebSocket clients', async () => {
    const socket = new WebSocket(`${baseUrl.replace('http', 'ws')}/ws`);
    const received: unknown[] = [];
    const gotMessage = new Promise<void>((resolve) => {
      socket.onmessage = (event) => {
        received.push(JSON.parse(String(event.data)));
        resolve();
      };
    });
    await new Promise<void>((resolve) => (socket.onopen = () => resolve()));

    await api('PUT', '/api/admin/app-config/features', {
      headers: asAdmin,
      body: { value: { pushDemo: true } },
    });

    await gotMessage;
    socket.close();
    expect(received[0]).toMatchObject({ type: 'config.changed' });
    expect((received[0] as { revision: number }).revision).toBeGreaterThan(0);
  });

  test('admin endpoints reject missing/wrong tokens with 401', async () => {
    const noAuth = await api<{ error: { code: string } }>('PUT', '/api/admin/app-config/features', {
      body: { value: {} },
    });
    expect(noAuth.status).toBe(401);
    expect(noAuth.body.error.code).toBe('UNAUTHORIZED');

    const wrong = await api('PUT', '/api/admin/app-config/features', {
      headers: { authorization: 'Bearer wrong-token' },
      body: { value: {} },
    });
    expect(wrong.status).toBe(401);
  });

  test('rejects malformed config keys', async () => {
    const { status } = await api('PUT', '/api/admin/app-config/..%2Fetc', {
      headers: asAdmin,
      body: { value: 1 },
    });
    expect(status).toBe(400);
  });
});

describe('push tokens + broadcast', () => {
  test('register / unregister round trip', async () => {
    const registered = await api('POST', '/api/push-tokens', {
      body: { token: 'ExponentPushToken[abc]', platform: 'ios', appVersion: '1.0.0' },
    });
    expect(registered.status).toBe(204);

    const unregistered = await api('POST', '/api/push-tokens/unregister', {
      body: { token: 'ExponentPushToken[abc]' },
    });
    expect(unregistered.status).toBe(204);
  });

  test('rejects invalid registrations', async () => {
    expect(
      (await api('POST', '/api/push-tokens', { body: { token: '', platform: 'ios' } })).status,
    ).toBe(400);
    expect(
      (await api('POST', '/api/push-tokens', { body: { token: 'x', platform: 'web' } })).status,
    ).toBe(400);
  });

  test('admin broadcast fans out to registered devices via the worker', async () => {
    await api('POST', '/api/push-tokens', {
      body: { token: 'ExponentPushToken[dev1]', platform: 'ios' },
    });
    await api('POST', '/api/push-tokens', {
      body: { token: 'ExponentPushToken[dev2]', platform: 'android' },
    });

    const { status } = await api('POST', '/api/admin/push/broadcast', {
      headers: asAdmin,
      body: { title: 'Hello', body: 'Broadcast test' },
    });
    expect(status).toBe(202);

    // The worker consumes the job asynchronously off the in-memory bus.
    await Bun.sleep(10);
    expect(pushSends).toHaveLength(1);
    expect(pushSends[0]!.tokens).toHaveLength(2);
    expect(pushSends[0]!.message.title).toBe('Hello');
  });
});

describe('deployment-version handshake', () => {
  test('matching version passes', async () => {
    const { status } = await api('GET', '/api/todos', {
      headers: { [VERSION_HEADER]: 'dev' },
    });
    expect(status).toBe(200);
  });

  test('mismatched version is rejected with 409 VERSION_MISMATCH', async () => {
    const { status, body } = await api<{ error: { code: string } }>('GET', '/api/todos', {
      headers: { [VERSION_HEADER]: 'other-build' },
    });
    expect(status).toBe(409);
    expect(body.error.code).toBe('VERSION_MISMATCH');
  });

  test('requests without the header (curl, probes) are unaffected', async () => {
    expect((await api('GET', '/api/todos')).status).toBe(200);
  });
});

describe('CORS', () => {
  test('preflight from an allowed origin succeeds', async () => {
    const { status, headers } = await api('OPTIONS', '/api/todos', {
      headers: { origin: ALLOWED_ORIGIN, 'access-control-request-method': 'POST' },
    });
    expect(status).toBe(204);
    expect(headers.get('access-control-allow-origin')).toBe(ALLOWED_ORIGIN);
    expect(headers.get('access-control-allow-headers')).toContain(VERSION_HEADER);
  });

  test('preflight from a disallowed origin is denied', async () => {
    const { status, headers } = await api('OPTIONS', '/api/todos', {
      headers: { origin: 'https://evil.example.com', 'access-control-request-method': 'POST' },
    });
    expect(status).toBe(403);
    expect(headers.get('access-control-allow-origin')).toBeNull();
  });

  test('actual responses carry CORS headers only for allowed origins', async () => {
    const allowed = await api('GET', '/api/todos', { headers: { origin: ALLOWED_ORIGIN } });
    expect(allowed.headers.get('access-control-allow-origin')).toBe(ALLOWED_ORIGIN);

    const denied = await api('GET', '/api/todos', {
      headers: { origin: 'https://evil.example.com' },
    });
    expect(denied.headers.get('access-control-allow-origin')).toBeNull();
  });
});

describe('sitemap', () => {
  test('serves the service directory from public/sitemap.json', async () => {
    const { status, body, headers } = await api<Sitemap>('GET', '/sitemap.json');
    expect(status).toBe(200);
    expect(headers.get('cache-control')).toContain('max-age');
    // The shipped file is sample data — assert the shape, not its entries.
    expect(Array.isArray(body.services)).toBe(true);
    for (const service of body.services) {
      expect(service.name.length).toBeGreaterThan(0);
      expect(service.url).toMatch(/^(https?:\/\/|\/)/);
    }
  });
});

describe('fallback', () => {
  test('unknown paths return 404', async () => {
    expect((await api('GET', '/definitely-not-a-route')).status).toBe(404);
  });

  test('unknown API paths return the JSON 404 envelope, not the SPA', async () => {
    const { status, body } = await api<{ error: { code: string; message: string } }>(
      'GET',
      '/api/definitely-not-a-route?lang=ko',
    );
    expect(status).toBe(404);
    expect(body.error.code).toBe('NOT_FOUND');
    expect(body.error.message).toBe('요청한 리소스를 찾을 수 없습니다.');
  });

  test('a method a known API path does not define also gets the JSON 404 envelope', async () => {
    const { status, body } = await api<{ error: { code: string } }>('PUT', '/api/todos');
    expect(status).toBe(404);
    expect(body.error.code).toBe('NOT_FOUND');
  });
});

/** The `name=value` pair of the cookie `name` a response sets, ready to send back. */
function cookieFrom(headers: Headers, name: string): string | undefined {
  return headers
    .getSetCookie()
    .map((cookie) => cookie.split(';')[0] ?? '')
    .find((pair) => pair.startsWith(`${name}=`));
}

const SESSION = 'session-test-service';
const SIGN_IN = 'sign-in-test-service';

describe('auth (AUTH_DRIVER=oidc)', () => {
  /** Starts a sign-in the way a browser does; returns what comes back to the callback. */
  async function startSignIn(returnTo: string, appearance: Record<string, string> = {}) {
    const query = new URLSearchParams({ returnTo, ...appearance });
    const login = await api('GET', `/api/auth/login?${query}`, { as: 'guest' });
    const location = new URL(login.headers.get('location') ?? '');
    return {
      login,
      location,
      cookie: cookieFrom(login.headers, SIGN_IN) ?? '',
      state: location.searchParams.get('state') ?? '',
    };
  }

  /** The member server's answer to a sign-in, as the browser brings it back. */
  const callback = (query: string, cookie: string) =>
    api('GET', `/api/auth/callback?${query}`, { headers: { cookie } });

  test('login → the member server → callback: signed in, back where it started', async () => {
    const { login, location, cookie, state } = await startSignIn('/todos?page=2');
    expect(login.status).toBe(302);
    expect(location.origin + location.pathname).toBe(`${issuer.url}/oauth2/auth`);
    expect(location.searchParams.get('client_id')).toBe('test-service');
    expect(login.headers.getSetCookie()[0]).toContain('HttpOnly');

    const code = issuer.issueCode({ sub: 'alice', name: 'Alice', sid: 'sid-a' });
    const back = await callback(`code=${code}&state=${state}`, cookie);
    expect(back.status).toBe(302);
    expect(back.headers.get('location')).toBe('/todos?page=2');
    expect(cookieFrom(back.headers, SIGN_IN)).toBe(`${SIGN_IN}=`); // used up
    const session = cookieFrom(back.headers, SESSION) ?? '';

    const me = await api<User>('GET', '/api/auth/me', { headers: { cookie: session } });
    expect(me.status).toBe(200);
    expect(me.body).toEqual({ id: 'alice', displayName: 'Alice' });
  });

  test("the member server's sign-in page is asked to look like the page it started on", async () => {
    const { location } = await startSignIn('/', {
      theme: 'dark',
      design: 'office',
      ui_locales: 'ko',
    });
    expect(location.searchParams.get('theme')).toBe('dark');
    expect(location.searchParams.get('design')).toBe('office');
    expect(location.searchParams.get('ui_locales')).toBe('ko');

    // Unknown values are dropped, not passed through.
    const odd = await startSignIn('/', { theme: 'sepia', design: '<x>', ui_locales: 'fr' });
    expect(odd.location.searchParams.has('theme')).toBe(false);
    expect(odd.location.searchParams.has('design')).toBe(false);
    expect(odd.location.searchParams.has('ui_locales')).toBe(false);
  });

  test('a sign-in that cannot finish lands on /sign-in-failed and signs nobody in', async () => {
    const turnedDown = await startSignIn('/');
    const notStartedHere = await startSignIn('/');
    const first = await startSignIn('/');
    const second = await startSignIn('/');
    const code = issuer.issueCode({ sub: 'alice' });
    await callback(`code=${code}&state=${first.state}`, first.cookie);

    for (const answer of [
      await callback(`error=access_denied&state=${turnedDown.state}`, turnedDown.cookie),
      // Another browser's sign-in (no sign-in cookie here), or a state that does not match.
      await callback(
        `code=${issuer.issueCode({ sub: 'mallory' })}&state=${notStartedHere.state}`,
        '',
      ),
      await callback(
        `code=${issuer.issueCode({ sub: 'mallory' })}&state=wrong`,
        notStartedHere.cookie,
      ),
      // The same answer brought back twice (the back button).
      await callback(`code=${code}&state=${second.state}`, second.cookie),
    ]) {
      expect(answer.status).toBe(302);
      expect(answer.headers.get('location')).toBe('/sign-in-failed');
      expect(cookieFrom(answer.headers, SESSION)).toBeUndefined();
    }
  });

  test('a sign-in only ever comes back to a page on this site', async () => {
    for (const returnTo of [
      'https://elsewhere.test/',
      '//elsewhere.test/',
      '/\\elsewhere.test',
      '/\t/elsewhere.test',
    ]) {
      const { cookie, state } = await startSignIn(returnTo);
      const back = await callback(
        `code=${issuer.issueCode({ sub: 'alice' })}&state=${state}`,
        cookie,
      );
      expect(back.headers.get('location')).toBe('/');
    }
  });

  test('me without a session, or with one this service did not sign, is 401', async () => {
    const { status, body } = await api<{ error: { code: string; message: string } }>(
      'GET',
      '/api/auth/me?lang=ko',
      { as: 'guest' },
    );
    expect(status).toBe(401);
    expect(body.error).toMatchObject({ code: 'UNAUTHORIZED', message: '로그인이 필요합니다.' });
    const forged = `${SESSION}=${Buffer.from('{"userId":"ghost"}').toString('base64url')}.x`;
    expect((await api('GET', '/api/auth/me', { headers: { cookie: forged } })).status).toBe(401);
  });

  test('signing out goes to the member server; its front-channel call ends only the session it names', async () => {
    const logout = await api('GET', '/api/auth/logout');
    expect(logout.status).toBe(302);
    expect(logout.headers.get('location')).toBe(`${issuer.url}/oauth2/sessions/logout`);
    expect(cookieFrom(logout.headers, SESSION)).toBeUndefined(); // the member server confirms first

    const cookie = signedInCookie(config, { userId: 'alice', sid: 'sid-a' });
    const iss = encodeURIComponent(issuer.url);
    const frontChannel = (query: string) =>
      api('GET', `/api/auth/frontchannel-logout?${query}`, { headers: { cookie } });

    const newer = await frontChannel(`iss=${iss}&sid=sid-b`);
    expect(newer.status).toBe(200);
    expect(cookieFrom(newer.headers, SESSION)).toBeUndefined();
    const stranger = await frontChannel(
      `iss=${encodeURIComponent('http://elsewhere.test')}&sid=sid-a`,
    );
    expect(cookieFrom(stranger.headers, SESSION)).toBeUndefined();

    const named = await frontChannel(`iss=${iss}&sid=sid-a`);
    expect(cookieFrom(named.headers, SESSION)).toBe(`${SESSION}=`);
  });

  describe('the app signs in through the phone browser', () => {
    const APP_SIGN_IN = 'app-sign-in-test-service';
    const appLink = 'mobileboilerplate-dev://sign-in';

    /** The app asks to sign in; the phone browser then walks to the member server. */
    async function startAppSignIn(redirect = appLink, appearance: Record<string, string> = {}) {
      const query = new URLSearchParams({ redirect, ...appearance });
      const started = await api<{ url: string }>('POST', `/api/auth/app/sign-in?${query}`, {
        as: 'guest',
      });
      const url = new URL(started.body.url);
      const login = await api('GET', url.pathname + url.search, { as: 'guest' });
      const location = new URL(login.headers.get('location') ?? '');
      return {
        started,
        url,
        appCookie: cookieFrom(started.headers, APP_SIGN_IN) ?? '',
        browserCookie: cookieFrom(login.headers, SIGN_IN) ?? '',
        state: location.searchParams.get('state') ?? '',
      };
    }

    const collect = (code: string, cookie: string) =>
      api<User>('POST', '/api/auth/app/session', { body: { code }, headers: { cookie } });

    test('sign-in → back to the app link → the app collects it and is signed in', async () => {
      const { started, url, appCookie, browserCookie, state } = await startAppSignIn(appLink, {
        theme: 'dark',
      });
      expect(started.status).toBe(200);
      expect(url.origin + url.pathname).toBe('http://service.test/api/auth/login');
      expect(url.searchParams.get('theme')).toBe('dark');
      expect(started.headers.getSetCookie()[0]).toContain('HttpOnly');

      const code = issuer.issueCode({ sub: 'alice', name: 'Alice' });
      const back = await callback(`code=${code}&state=${state}`, browserCookie);
      expect(back.status).toBe(302);
      const link = new URL(back.headers.get('location') ?? '');
      expect(`${link.protocol}//${link.host}${link.pathname}`).toBe(appLink);
      // The browser is not signed in: the sign-in belongs to the app.
      expect(cookieFrom(back.headers, SESSION)).toBeUndefined();

      const collected = await collect(link.searchParams.get('code') ?? '', appCookie);
      expect(collected.status).toBe(200);
      expect(collected.body).toEqual({ id: 'alice', displayName: 'Alice' });
      const session = cookieFrom(collected.headers, SESSION) ?? '';
      const me = await api<User>('GET', '/api/auth/me', { headers: { cookie: session } });
      expect(me.body).toEqual({ id: 'alice', displayName: 'Alice' });
    });

    test('only the app that started the sign-in can collect it', async () => {
      const mine = await startAppSignIn();
      const other = await startAppSignIn();
      const back = await callback(
        `code=${issuer.issueCode({ sub: 'alice' })}&state=${mine.state}`,
        mine.browserCookie,
      );
      const code = new URL(back.headers.get('location') ?? '').searchParams.get('code') ?? '';

      for (const cookie of ['', other.appCookie]) {
        const stolen = await collect(code, cookie);
        expect(stolen.status).toBe(401);
        expect(cookieFrom(stolen.headers, SESSION)).toBeUndefined();
      }
      expect((await collect('forged', mine.appCookie)).status).toBe(401);
    });

    test('a sign-in that cannot finish goes back to the app with an error', async () => {
      const { browserCookie, state } = await startAppSignIn();
      const back = await callback(`error=access_denied&state=${state}`, browserCookie);
      expect(back.headers.get('location')).toBe(`${appLink}?error=sign_in_failed`);
    });

    test('only an app link is accepted to come back to', async () => {
      for (const redirect of ['https://elsewhere.test/', 'javascript:alert(1)', 'not a url']) {
        const query = new URLSearchParams({ redirect });
        const answer = await api<{ error: { code: string } }>(
          'POST',
          `/api/auth/app/sign-in?${query}`,
          { as: 'guest' },
        );
        expect(answer.status).toBe(400);
        expect(answer.body.error.code).toBe('VALIDATION_ERROR');
      }
    });

    test('a forged app sign-in never reaches the member server', async () => {
      const login = await api('GET', '/api/auth/login?app=forged', { as: 'guest' });
      expect(login.headers.get('location')).toBe('/sign-in-failed');
    });

    test('the app signs itself out', async () => {
      const out = await api('DELETE', '/api/auth/app/session');
      expect(out.status).toBe(204);
      expect(cookieFrom(out.headers, SESSION)).toBe(`${SESSION}=`);
    });
  });

  test('with AUTH_DRIVER=none the auth routes are not mounted', () => {
    const none = loadServerConfig({ DB_DRIVER: 'memory', AUTH_DRIVER: 'none' });
    const app = buildApp(createContainer(none, { log: silentLogger }), state);
    expect(Object.keys(app.routes).filter((path) => path.startsWith('/api/auth'))).toEqual([]);
  });
});

describe('todos: members write, guests only read (AUTH_DRIVER=oidc)', () => {
  test('a guest can list and read todos', async () => {
    const created = await api<Todo>('POST', '/api/todos', { body: { title: 'Visible' } });
    expect((await api('GET', '/api/todos', { as: 'guest' })).status).toBe(200);
    expect((await api('GET', `/api/todos/${created.body.id}`, { as: 'guest' })).status).toBe(200);
  });

  test('a guest cannot create, update or delete — 401, and nothing changes', async () => {
    const created = await api<Todo>('POST', '/api/todos', { body: { title: 'Keep me' } });
    const id = created.body.id;

    const attempts = [
      await api<{ error: { code: string } }>('POST', '/api/todos', {
        body: { title: 'Guest todo' },
        as: 'guest',
      }),
      await api<{ error: { code: string } }>('PATCH', `/api/todos/${id}`, {
        body: { status: 'done' },
        as: 'guest',
      }),
      await api<{ error: { code: string } }>('DELETE', `/api/todos/${id}`, { as: 'guest' }),
    ];
    for (const { status, body } of attempts) {
      expect(status).toBe(401);
      expect(body.error.code).toBe('UNAUTHORIZED');
    }

    const list = await api<{ items: Todo[] }>('GET', '/api/todos');
    expect(list.body.items.map((todo) => [todo.title, todo.status])).toEqual([['Keep me', 'open']]);
  });
});

describe('todos without sign-in (AUTH_DRIVER=none)', () => {
  test('there are no guests to turn away: anyone can write', async () => {
    const none = loadServerConfig({ DB_DRIVER: 'memory', AUTH_DRIVER: 'none' });
    const noAuth = createContainer(none, { log: silentLogger });
    const noAuthServer = Bun.serve({ port: 0, ...buildApp(noAuth, { shuttingDown: false }) });
    try {
      const response = await fetch(new URL('/api/todos', noAuthServer.url), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'No sign-in needed' }),
      });
      expect(response.status).toBe(201);
    } finally {
      await noAuthServer.stop(true);
      await noAuth.dispose();
    }
  });
});
