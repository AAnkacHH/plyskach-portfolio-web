import { test, expect } from '@playwright/test';
import { fetchGalleryPhotos, parseGalleryList, pickCaption } from '../../src/lib/galleryApi';

// Pure logic, no browser: these run in the Playwright runner because the repo has no unit-test runner.

const photo = (id: number, extra: Record<string, unknown> = {}) => ({
    id,
    full: { url: `https://img.example.test/${id}-full.webp`, width: 1600, height: 1200 },
    thumb: { url: `https://img.example.test/${id}-thumb.webp`, width: 960, height: 720 },
    captions: { cs: `Fotka ${id}` },
    ...extra,
});

const list = (photos: unknown[] = [photo(1), photo(2)]) => ({
    updatedAt: '2026-12-26T10:15:00.000Z',
    photos,
});

test.describe('parseGalleryList', () => {
    test('accepts a valid list and keeps the order', () => {
        const result = parseGalleryList(list([photo(7), photo(3), photo(5)]));
        expect(typeof result).not.toBe('string');
        if (typeof result === 'string') return;
        expect(result.updatedAt).toBe('2026-12-26T10:15:00.000Z');
        expect(result.photos.map((p) => p.id)).toEqual([7, 3, 5]);
        expect(result.photos[0]).toEqual({
            id: 7,
            full: { url: 'https://img.example.test/7-full.webp', width: 1600, height: 1200 },
            thumb: { url: 'https://img.example.test/7-thumb.webp', width: 960, height: 720 },
            captions: { cs: 'Fotka 7' },
        });
    });

    test('accepts an empty list', () => {
        expect(parseGalleryList(list([]))).toEqual({ updatedAt: '2026-12-26T10:15:00.000Z', photos: [] });
    });

    test('drops unknown fields', () => {
        const result = parseGalleryList({
            ...list([photo(1, { secret: 'x', full: { url: 'https://img.example.test/a.webp', width: 1, height: 1, etag: 'y' } })]),
            total: 1,
        });
        expect(JSON.stringify(result)).not.toContain('secret');
        expect(JSON.stringify(result)).not.toContain('etag');
        expect(JSON.stringify(result)).not.toContain('total');
    });

    test('captions: missing, null, empty and unknown locales are all "no caption"; text is trimmed', () => {
        const result = parseGalleryList(
            list([
                photo(1, { captions: undefined }),
                photo(2, { captions: null }),
                photo(3, { captions: { cs: '  ', en: null, uk: '  Фото  ', de: 'Bild' } }),
            ]),
        );
        if (typeof result === 'string') throw new Error(result);
        expect(result.photos.map((p) => p.captions)).toEqual([{}, {}, { uk: 'Фото' }]);
    });

    const rejected: [string, unknown, string][] = [
        ['a non-object body', 'nope', 'body'],
        ['an array body', [], 'body'],
        ['a missing updatedAt', { photos: [] }, 'updatedAt'],
        ['an unparseable updatedAt', { updatedAt: 'yesterday', photos: [] }, 'updatedAt'],
        ['photos that are not an array', { updatedAt: '2026-12-26T10:15:00Z', photos: {} }, 'photos'],
        ['more than 200 photos', list(Array.from({ length: 201 }, (_, i) => photo(i + 1))), 'photos'],
        ['a photo that is not an object', list([photo(1), 'x']), 'photos[1]'],
        ['a string id', list([photo(1, { id: '1' })]), 'photos[0].id'],
        ['a zero id', list([photo(1, { id: 0 })]), 'photos[0].id'],
        ['a duplicate id', list([photo(1), photo(1, { full: photo(2).full })]), 'photos[1].id'],
        ['a duplicate full URL', list([photo(1), photo(2, { full: photo(1).full })]), 'photos[1].full.url'],
        ['a missing thumb', list([photo(1, { thumb: undefined })]), 'photos[0].thumb'],
        ['an http URL', list([photo(1, { full: { url: 'http://img.example.test/a.webp', width: 1, height: 1 } })]), 'photos[0].full.url'],
        ['a relative URL', list([photo(1, { thumb: { url: '/gallery/a.webp', width: 1, height: 1 } })]), 'photos[0].thumb.url'],
        ['a javascript: URL', list([photo(1, { full: { url: 'javascript:alert(1)', width: 1, height: 1 } })]), 'photos[0].full.url'],
        ['a data: URL', list([photo(1, { full: { url: 'data:image/webp;base64,AAAA', width: 1, height: 1 } })]), 'photos[0].full.url'],
        ['a URL with credentials', list([photo(1, { full: { url: 'https://user:pw@img.example.test/a.webp', width: 1, height: 1 } })]), 'photos[0].full.url'],
        ['a URL over 500 characters', list([photo(1, { full: { url: `https://img.example.test/${'a'.repeat(500)}`, width: 1, height: 1 } })]), 'photos[0].full.url'],
        ['a non-string URL', list([photo(1, { full: { url: 42, width: 1, height: 1 } })]), 'photos[0].full.url'],
        ['a fractional width', list([photo(1, { full: { url: 'https://img.example.test/a.webp', width: 1.5, height: 1 } })]), 'photos[0].full.width'],
        ['a zero height', list([photo(1, { thumb: { url: 'https://img.example.test/a.webp', width: 1, height: 0 } })]), 'photos[0].thumb.height'],
        ['a string width', list([photo(1, { full: { url: 'https://img.example.test/a.webp', width: '100', height: 1 } })]), 'photos[0].full.width'],
        ['captions that are an array', list([photo(1, { captions: ['x'] })]), 'photos[0].captions'],
        ['a non-string caption', list([photo(1, { captions: { en: 5 } })]), 'photos[0].captions.en'],
        ['a caption over 200 characters', list([photo(1, { captions: { uk: 'я'.repeat(201) } })]), 'photos[0].captions.uk'],
    ];

    for (const [name, input, where] of rejected) {
        test(`rejects ${name}`, () => {
            const result = parseGalleryList(input);
            expect(typeof result).toBe('string');
            expect(result as string).toContain(where);
        });
    }

    test('the error names the field, not the received value', () => {
        const result = parseGalleryList(
            list([photo(1, { full: { url: 'http://leaky.example.test/private', width: 1, height: 1 } })]),
        );
        expect(result).toBe('photos[0].full.url: not https');
    });
});

test.describe('pickCaption', () => {
    test('uses the caption of the current locale', () => {
        expect(pickCaption({ cs: 'Česky', en: 'English', uk: 'Українською' }, 'en')).toBe('English');
    });

    test('falls back in the order cs, uk, en', () => {
        expect(pickCaption({ cs: 'Česky', uk: 'Українською' }, 'en')).toBe('Česky');
        expect(pickCaption({ uk: 'Українською', en: 'English' }, 'cs')).toBe('Українською');
        expect(pickCaption({ en: 'English' }, 'uk')).toBe('English');
    });

    test('returns an empty string when there is no caption at all', () => {
        expect(pickCaption({}, 'cs')).toBe('');
    });

    test('an unknown locale gets the fallback order', () => {
        expect(pickCaption({ uk: 'Українською', en: 'English' }, 'de')).toBe('Українською');
    });
});

test.describe('fetchGalleryPhotos', () => {
    const json = (body: unknown, status = 200) =>
        (async () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;

    test('returns the photos of an available list', async () => {
        const photos = await fetchGalleryPhotos(json({ available: true, ...list() }));
        expect(photos?.map((p) => p.id)).toEqual([1, 2]);
    });

    test('asks /api/gallery for JSON', async () => {
        let seen: { url: unknown; accept: unknown } | null = null;
        await fetchGalleryPhotos((async (url: unknown, init?: RequestInit) => {
            seen = { url, accept: new Headers(init?.headers).get('Accept') };
            return new Response('{}');
        }) as typeof fetch);
        expect(seen).toEqual({ url: '/api/gallery', accept: 'application/json' });
    });

    const fallbacks: [string, typeof fetch][] = [
        ['the Function says not configured', json({ available: false, reason: 'not_configured' })],
        ['the Function says upstream error', json({ available: false, reason: 'upstream_error' })],
        ['a list without the available flag', json(list())],
        ['an available but empty list', json({ available: true, ...list([]) })],
        ['an available but invalid list', json({ available: true, ...list([photo(1, { id: -1 })]) })],
        ['a 404', json({ message: 'Not Found' }, 404)],
        ['a 500 with a valid list in it', json({ available: true, ...list() }, 500)],
        ['index.html from the SPA fallback', (async () => new Response('<!doctype html><html></html>', { headers: { 'Content-Type': 'text/html' } })) as typeof fetch],
        ['a JSON null', json(null)],
        ['a network error', (async () => { throw new TypeError('Failed to fetch'); }) as typeof fetch],
    ];

    for (const [name, fetchFn] of fallbacks) {
        test(`returns null for ${name}`, async () => {
            expect(await fetchGalleryPhotos(fetchFn)).toBeNull();
        });
    }

    test('gives up on a response that does not come within 5 s', async () => {
        const never = ((_url: unknown, init?: RequestInit) =>
            new Promise((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
            })) as typeof fetch;
        const started = Date.now();
        expect(await fetchGalleryPhotos(never)).toBeNull();
        expect(Date.now() - started).toBeLessThan(7000);
    });
});
