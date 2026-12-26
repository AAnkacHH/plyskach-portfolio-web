// Gallery list as it travels admin API → Pages Function → browser. One set of rules for both
// hops: the Function validates the admin API with it, the browser validates /api/gallery.
// Contract: docs/gallery-api.md.

export type GalleryLocale = 'cs' | 'en' | 'uk';

export interface GalleryImage {
    url: string;
    width: number;
    height: number;
}

export interface GalleryPhoto {
    id: number;
    full: GalleryImage;
    thumb: GalleryImage;
    captions: Partial<Record<GalleryLocale, string>>;
}

export interface GalleryList {
    updatedAt: string;
    photos: GalleryPhoto[];
}

const GALLERY_ENDPOINT = '/api/gallery';
const FETCH_TIMEOUT_MS = 5000;

const MAX_PHOTOS = 200;
const MAX_CAPTION_LENGTH = 200;
const MAX_URL_LENGTH = 500;
const MAX_DIMENSION = 20_000;
const MAX_DATE_LENGTH = 40;

// Also the order in which a caption in another language stands in for a missing one.
const CAPTION_LOCALES: GalleryLocale[] = ['cs', 'uk', 'en'];

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// The parsers below return the parsed value, or a string: the failed rule, prefixed with the
// path inside the value ('.url: not https'), so the caller can put its own path in front.
function parseImage(value: unknown): GalleryImage | string {
    if (!isRecord(value)) return ': not an object';
    const { url, width, height } = value;
    if (typeof url !== 'string' || url.length > MAX_URL_LENGTH) return '.url: not a string or too long';
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        return '.url: not an absolute URL';
    }
    if (parsed.protocol !== 'https:') return '.url: not https';
    if (parsed.username !== '' || parsed.password !== '') return '.url: has credentials';
    for (const [name, size] of [['width', width], ['height', height]] as const) {
        if (!Number.isInteger(size) || (size as number) < 1 || (size as number) > MAX_DIMENSION) {
            return `.${name}: not an integer in 1..${MAX_DIMENSION}`;
        }
    }
    return { url: parsed.href, width: width as number, height: height as number };
}

function parseCaptions(value: unknown): GalleryPhoto['captions'] | string {
    const captions: GalleryPhoto['captions'] = {};
    if (value === undefined || value === null) return captions;
    if (!isRecord(value)) return ': not an object';
    for (const locale of CAPTION_LOCALES) {
        const raw = value[locale];
        if (raw === undefined || raw === null) continue;
        if (typeof raw !== 'string') return `.${locale}: not a string`;
        const text = raw.trim();
        if (text.length > MAX_CAPTION_LENGTH) return `.${locale}: too long`;
        if (text) captions[locale] = text;
    }
    return captions;
}

function parsePhoto(value: unknown): GalleryPhoto | string {
    if (!isRecord(value)) return ': not an object';
    const { id } = value;
    if (!Number.isSafeInteger(id) || (id as number) < 1) return '.id: not a positive integer';
    const full = parseImage(value.full);
    if (typeof full === 'string') return `.full${full}`;
    const thumb = parseImage(value.thumb);
    if (typeof thumb === 'string') return `.thumb${thumb}`;
    const captions = parseCaptions(value.captions);
    if (typeof captions === 'string') return `.captions${captions}`;
    return { id: id as number, full, thumb, captions };
}

/**
 * Returns the list with known fields only, or a string saying which rule failed.
 * One bad photo rejects the whole list: a partial list would silently renumber the gallery.
 * The message names a field and a rule, never a received value.
 */
export function parseGalleryList(input: unknown): GalleryList | string {
    if (!isRecord(input)) return 'body: not an object';
    const { updatedAt, photos } = input;
    if (typeof updatedAt !== 'string' || updatedAt.length > MAX_DATE_LENGTH || Number.isNaN(Date.parse(updatedAt))) {
        return 'updatedAt: not a date-time string';
    }
    if (!Array.isArray(photos)) return 'photos: not an array';
    if (photos.length > MAX_PHOTOS) return `photos: more than ${MAX_PHOTOS}`;

    const ids = new Set<number>();
    const urls = new Set<string>();
    const result: GalleryPhoto[] = [];
    for (let i = 0; i < photos.length; i++) {
        const photo = parsePhoto(photos[i]);
        if (typeof photo === 'string') return `photos[${i}]${photo}`;
        if (ids.has(photo.id)) return `photos[${i}].id: duplicate`;
        // The lightbox keys its image by the full URL.
        if (urls.has(photo.full.url)) return `photos[${i}].full.url: duplicate`;
        ids.add(photo.id);
        urls.add(photo.full.url);
        result.push(photo);
    }
    return { updatedAt, photos: result };
}

/** Caption for the locale, else the first one that exists (cs, uk, en), else ''. */
export function pickCaption(captions: GalleryPhoto['captions'], locale: string): string {
    const own = captions[locale as GalleryLocale];
    if (own) return own;
    for (const other of CAPTION_LOCALES) {
        const caption = captions[other];
        if (caption) return caption;
    }
    return '';
}

/**
 * Photos from /api/gallery, or null — "keep the bundled list". Null covers every way it can go
 * wrong: not configured, unreachable, slow, not JSON (where there are no Functions the SPA
 * fallback answers with index.html), invalid or empty.
 */
export async function fetchGalleryPhotos(fetchFn: typeof fetch = fetch): Promise<GalleryPhoto[] | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    let body: unknown;
    try {
        const response = await fetchFn(GALLERY_ENDPOINT, {
            headers: { Accept: 'application/json' },
            signal: controller.signal,
        });
        if (!response.ok) return null;
        body = await response.json();
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
    if (!isRecord(body) || body.available !== true) return null;
    const list = parseGalleryList(body);
    if (typeof list === 'string' || list.photos.length === 0) return null;
    return list.photos;
}
