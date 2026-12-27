import { parseGalleryList } from '../../src/lib/galleryApi';

// Contract with the admin API and with the browser: docs/gallery-api.md.

interface Env {
  GALLERY_API_BASE_URL?: string;
  GALLERY_API_KEY?: string;
}

type UnavailableReason = 'not_configured' | 'upstream_error' | 'empty';

const UPSTREAM_PATH = '/public/gallery';
const UPSTREAM_TIMEOUT_MS = 3000;
const MAX_UPSTREAM_BYTES = 512 * 1024;

// A cached list is served as is for FRESH_MS. After that the admin API is asked again, and the
// cached copy is used only if that fails — for up to STALE_SECONDS, so a shorter outage of the
// admin API goes unnoticed.
const FRESH_MS = 60 * 1000;
const STALE_SECONDS = 24 * 60 * 60;
const FETCHED_AT_HEADER = 'x-gallery-fetched-at';
// A deploy does not purge the Cache API: bump the version when the stored body changes shape.
// The fixed key also keeps query strings from multiplying cache entries and upstream calls.
const CACHE_KEY_PATH = '/api/gallery?cache=v1';

const BROWSER_CACHE = 'public, max-age=60';

function jsonResponse(body: string, cacheControl: string): Response {
  return new Response(body, {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': cacheControl,
    },
  });
}

// Always 200: "show the bundled photos" is a normal state of this site, not an error, and a
// 5xx here would put a failed request in every visitor's console while the bindings are unset.
function unavailableBody(reason: UnavailableReason): string {
  return JSON.stringify({ available: false, reason });
}

function unavailable(reason: UnavailableReason): Response {
  return jsonResponse(unavailableBody(reason), 'no-store');
}

function upstreamUrl(env: Env): string | null {
  if (!env.GALLERY_API_BASE_URL || !env.GALLERY_API_KEY) return null;
  let base: URL;
  try {
    base = new URL(env.GALLERY_API_BASE_URL);
  } catch {
    return null;
  }
  // The key must not travel in clear text; plain http is accepted only for a local stub.
  const isLocal = base.hostname === 'localhost' || base.hostname === '127.0.0.1';
  if (base.protocol !== 'https:' && !(base.protocol === 'http:' && isLocal)) return null;
  return base.origin + base.pathname.replace(/\/+$/, '') + UPSTREAM_PATH;
}

async function readLimited(response: Response, maxBytes: number): Promise<string | null> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > maxBytes) {
      await reader.cancel();
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

/**
 * The body to send to the browser for a valid admin API answer, or null when the answer is
 * missing or unusable. Logs say what failed, never the key or anything the upstream sent.
 */
async function loadFromUpstream(url: string, apiKey: string): Promise<string | null> {
  let text: string | null;
  try {
    const response = await fetch(url, {
      headers: { 'x-api-key': apiKey, Accept: 'application/json' },
      // Following a redirect would hand the key to whatever host it points at.
      redirect: 'manual',
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      console.warn('gallery: admin API answered', response.status);
      return null;
    }
    text = await readLimited(response, MAX_UPSTREAM_BYTES);
  } catch (error) {
    console.warn('gallery: admin API request failed:', error instanceof Error ? error.name : 'unknown error');
    return null;
  }
  if (text === null) {
    console.warn('gallery: admin API body is empty or over', MAX_UPSTREAM_BYTES, 'bytes');
    return null;
  }

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    console.warn('gallery: admin API body is not JSON');
    return null;
  }
  const list = parseGalleryList(json);
  if (typeof list === 'string') {
    console.warn('gallery: admin API list rejected —', list);
    return null;
  }
  // An empty gallery is a valid answer and is cached like a list; the site then keeps its own photos.
  if (list.photos.length === 0) return unavailableBody('empty');
  return JSON.stringify({ available: true, ...list });
}

function cacheEntry(body: string): Response {
  return new Response(body, {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': `public, max-age=${STALE_SECONDS}`,
      [FETCHED_AT_HEADER]: String(Date.now()),
    },
  });
}

export const onRequestGet: PagesFunction<Env> = async (context) => {
  const { request, env } = context;

  const url = upstreamUrl(env);
  if (!url) {
    if (env.GALLERY_API_BASE_URL || env.GALLERY_API_KEY) {
      console.error('gallery: set both GALLERY_API_BASE_URL (https) and GALLERY_API_KEY, or neither');
    }
    return unavailable('not_configured');
  }
  const apiKey = env.GALLERY_API_KEY as string;

  const cache = caches.default;
  const cacheKey = new URL(CACHE_KEY_PATH, request.url).toString();

  const cached = await cache.match(cacheKey);
  if (cached) {
    const age = Date.now() - Number(cached.headers.get(FETCHED_AT_HEADER));
    if (age < FRESH_MS) return jsonResponse(await cached.text(), BROWSER_CACHE);
  }

  const body = await loadFromUpstream(url, apiKey);
  if (body !== null) {
    context.waitUntil(cache.put(cacheKey, cacheEntry(body)));
    return jsonResponse(body, BROWSER_CACHE);
  }
  if (cached) return jsonResponse(await cached.text(), BROWSER_CACHE);
  return unavailable('upstream_error');
};
