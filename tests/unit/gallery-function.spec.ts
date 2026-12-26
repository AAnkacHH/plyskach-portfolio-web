import { test, expect } from '@playwright/test';
import { onRequestGet } from '../../functions/api/gallery';

// The Pages Function, run in Node with a stubbed upstream `fetch` and a stubbed Cache API.

const KEY = 'wap_0123456789abcdef0123456789abcdef';
const CONFIGURED = { GALLERY_API_BASE_URL: 'https://admin.example.test', GALLERY_API_KEY: KEY };

const photo = (id: number) => ({
    id,
    full: { url: `https://img.example.test/${id}-full.webp`, width: 1600, height: 1200 },
    thumb: { url: `https://img.example.test/${id}-thumb.webp`, width: 960, height: 720 },
    captions: { cs: `Fotka ${id}` },
});
const upstreamList = (ids: number[] = [1, 2]) => ({
    updatedAt: '2026-12-26T10:15:00.000Z',
    photos: ids.map(photo),
    internalNote: 'must not reach the browser',
});
const jsonReply = (body: unknown, status = 200) => async () =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

interface UpstreamCall {
    url: string;
    headers: Headers;
    redirect: unknown;
}

class FakeCache {
    entries = new Map<string, Response>();
    async match(key: string) {
        return this.entries.get(key)?.clone();
    }
    async put(key: string, response: Response) {
        this.entries.set(key, response);
    }
}

const globals = globalThis as unknown as { fetch: unknown; caches: unknown };
const original = { fetch: globals.fetch, caches: globals.caches, warn: console.warn, error: console.error };
let logs: string[] = [];

test.beforeEach(() => {
    logs = [];
    console.warn = (...args: unknown[]) => void logs.push(args.join(' '));
    console.error = (...args: unknown[]) => void logs.push(args.join(' '));
});

test.afterEach(() => {
    globals.fetch = original.fetch;
    globals.caches = original.caches;
    console.warn = original.warn;
    console.error = original.error;
});

async function run(
    env: Record<string, string>,
    upstream?: (call: UpstreamCall) => Promise<Response>,
    cache?: FakeCache,
    url = 'https://site.example.test/api/gallery',
) {
    const calls: UpstreamCall[] = [];
    globals.fetch = async (input: string, init: RequestInit) => {
        const call = { url: input, headers: new Headers(init.headers), redirect: init.redirect };
        calls.push(call);
        if (!upstream) throw new Error('unexpected upstream call');
        return upstream(call);
    };
    // Left undefined when no cache is passed: touching the Cache API then throws.
    globals.caches = cache ? { default: cache } : undefined;

    const background: Promise<unknown>[] = [];
    const response: Response = await (onRequestGet as (context: unknown) => Promise<Response>)({
        request: new Request(url),
        env,
        waitUntil: (promise: Promise<unknown>) => void background.push(promise),
    });
    await Promise.all(background);
    return { response, body: await response.clone().json(), text: await response.text(), calls };
}

test.describe('bindings', () => {
    test('unset: says not_configured and calls nothing', async () => {
        const { response, body, calls } = await run({});
        expect(response.status).toBe(200);
        expect(response.headers.get('Content-Type')).toContain('application/json');
        expect(response.headers.get('Cache-Control')).toBe('no-store');
        expect(body).toEqual({ available: false, reason: 'not_configured' });
        expect(calls).toHaveLength(0);
        expect(logs).toEqual([]);
    });

    for (const [name, env] of [
        ['only the URL', { GALLERY_API_BASE_URL: 'https://admin.example.test' }],
        ['only the key', { GALLERY_API_KEY: KEY }],
        ['an empty key', { GALLERY_API_BASE_URL: 'https://admin.example.test', GALLERY_API_KEY: '' }],
        ['a URL that does not parse', { GALLERY_API_BASE_URL: 'admin.example.test', GALLERY_API_KEY: KEY }],
        ['a plain-http URL', { GALLERY_API_BASE_URL: 'http://admin.example.test', GALLERY_API_KEY: KEY }],
    ] as const) {
        test(`${name}: says not_configured, calls nothing, logs without the key`, async () => {
            const { body, calls } = await run(env);
            expect(body).toEqual({ available: false, reason: 'not_configured' });
            expect(calls).toHaveLength(0);
            expect(logs).toHaveLength(1);
            expect(logs.join()).not.toContain(KEY);
        });
    }
});

test.describe('admin API call', () => {
    test('sends the key in x-api-key to <base>/public/gallery and does not follow redirects', async () => {
        const { calls } = await run(CONFIGURED, jsonReply(upstreamList()), new FakeCache());
        expect(calls).toHaveLength(1);
        expect(calls[0].url).toBe('https://admin.example.test/public/gallery');
        expect(calls[0].headers.get('x-api-key')).toBe(KEY);
        expect(calls[0].redirect).toBe('manual');
    });

    test('keeps a path prefix of the base URL and drops its trailing slash', async () => {
        const env = { ...CONFIGURED, GALLERY_API_BASE_URL: 'https://admin.example.test/api/' };
        const { calls } = await run(env, jsonReply(upstreamList()), new FakeCache());
        expect(calls[0].url).toBe('https://admin.example.test/api/public/gallery');
    });

    test('plain http is accepted for a local stub', async () => {
        const env = { ...CONFIGURED, GALLERY_API_BASE_URL: 'http://127.0.0.1:8799' };
        const { body, calls } = await run(env, jsonReply(upstreamList()), new FakeCache());
        expect(calls[0].url).toBe('http://127.0.0.1:8799/public/gallery');
        expect(body.available).toBe(true);
    });

    test('a valid list reaches the browser normalised, without the key', async () => {
        const { response, body, text } = await run(CONFIGURED, jsonReply(upstreamList([3, 1])), new FakeCache());
        expect(response.status).toBe(200);
        expect(response.headers.get('Cache-Control')).toBe('public, max-age=60');
        expect(body).toEqual({
            available: true,
            updatedAt: '2026-12-26T10:15:00.000Z',
            photos: [photo(3), photo(1)],
        });
        expect(text).not.toContain(KEY);
        expect(text).not.toContain('internalNote');
    });

    test('an empty list is reported as empty', async () => {
        const { body } = await run(CONFIGURED, jsonReply(upstreamList([])), new FakeCache());
        expect(body).toEqual({ available: false, reason: 'empty' });
    });

    const failures: [string, (call: UpstreamCall) => Promise<Response>][] = [
        ['a 401', jsonReply({ message: 'Invalid or revoked API key', error: 'Unauthorized', statusCode: 401 }, 401)],
        ['a 500', jsonReply({ statusCode: 500, message: 'Internal server error' }, 500)],
        ['a redirect', async () => new Response(null, { status: 302, headers: { Location: 'https://elsewhere.example.test/' } })],
        ['a body that is not JSON', async () => new Response('<html>maintenance</html>')],
        ['an invalid list', jsonReply({ updatedAt: '2026-12-26T10:15:00.000Z', photos: [{ ...photo(1), id: 'one' }] })],
        ['an http image URL', jsonReply({ updatedAt: '2026-12-26T10:15:00.000Z', photos: [{ ...photo(1), thumb: { url: 'http://img.example.test/t.webp', width: 1, height: 1 } }] })],
        ['a body over 512 KB', async () => new Response(JSON.stringify({ ...upstreamList(), padding: 'x'.repeat(600 * 1024) }))],
        ['a network error', async () => { throw new TypeError('fetch failed'); }],
        ['a timeout', async () => { throw new DOMException('The operation timed out', 'TimeoutError'); }],
    ];

    for (const [name, upstream] of failures) {
        test(`${name}: says upstream_error, caches nothing, logs without the key`, async () => {
            const cache = new FakeCache();
            const { response, body } = await run(CONFIGURED, upstream, cache);
            expect(response.status).toBe(200);
            expect(response.headers.get('Cache-Control')).toBe('no-store');
            expect(body).toEqual({ available: false, reason: 'upstream_error' });
            expect(cache.entries.size).toBe(0);
            expect(logs).toHaveLength(1);
            expect(logs.join()).not.toContain(KEY);
        });
    }
});

test.describe('cache', () => {
    test('a fresh entry is served without calling the admin API', async () => {
        const cache = new FakeCache();
        await run(CONFIGURED, jsonReply(upstreamList([1, 2])), cache);
        expect(cache.entries.size).toBe(1);

        const second = await run(CONFIGURED, undefined, cache);
        expect(second.calls).toHaveLength(0);
        expect(second.body.photos.map((p: { id: number }) => p.id)).toEqual([1, 2]);
        expect(second.response.headers.get('x-gallery-fetched-at')).toBeNull();
    });

    test('the query string does not create another entry or another upstream call', async () => {
        const cache = new FakeCache();
        await run(CONFIGURED, jsonReply(upstreamList()), cache);
        const second = await run(CONFIGURED, undefined, cache, 'https://site.example.test/api/gallery?bust=1');
        expect(second.calls).toHaveLength(0);
        expect(cache.entries.size).toBe(1);
    });

    const makeStale = (cache: FakeCache) => {
        for (const [key, entry] of cache.entries) {
            const headers = new Headers(entry.headers);
            headers.set('x-gallery-fetched-at', String(Date.now() - 61 * 1000));
            cache.entries.set(key, new Response(entry.body, { headers }));
        }
    };

    test('an entry older than a minute is refreshed before answering', async () => {
        const cache = new FakeCache();
        await run(CONFIGURED, jsonReply(upstreamList([1, 2])), cache);
        makeStale(cache);

        const refreshed = await run(CONFIGURED, jsonReply(upstreamList([9])), cache);
        expect(refreshed.calls).toHaveLength(1);
        expect(refreshed.body.photos.map((p: { id: number }) => p.id)).toEqual([9]);

        const next = await run(CONFIGURED, undefined, cache);
        expect(next.body.photos.map((p: { id: number }) => p.id)).toEqual([9]);
    });

    test('the old entry is served while the admin API fails, and replaced when it recovers', async () => {
        const cache = new FakeCache();
        await run(CONFIGURED, jsonReply(upstreamList([1, 2])), cache);
        makeStale(cache);

        for (const failing of [jsonReply({ message: 'down' }, 503), jsonReply({ updatedAt: 'x', photos: 'broken' })]) {
            const during = await run(CONFIGURED, failing, cache);
            expect(during.response.headers.get('Cache-Control')).toBe('public, max-age=60');
            expect(during.body.photos.map((p: { id: number }) => p.id)).toEqual([1, 2]);
        }

        const after = await run(CONFIGURED, jsonReply(upstreamList([9])), cache);
        expect(after.body.photos.map((p: { id: number }) => p.id)).toEqual([9]);
    });

    test('with the bindings removed a cached list is no longer served', async () => {
        const cache = new FakeCache();
        await run(CONFIGURED, jsonReply(upstreamList()), cache);
        const { body } = await run({}, undefined, cache);
        expect(body).toEqual({ available: false, reason: 'not_configured' });
    });
});
