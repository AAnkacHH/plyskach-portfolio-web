# Gallery API contract

How the photo gallery gets its list (Linear ANK-226). Three parties:

1. **Admin API** (`web-admin-panel`, .NET) — owns photos, captions, order and visibility. The gallery
   module does not exist yet; **section 1 is its specification**.
2. **Pages Function** `functions/api/gallery.ts` — calls the admin API with the key, validates, caches,
   answers the browser on the site's own origin. The key never leaves it.
3. **Browser** — shows the photos bundled in the repo first and replaces them with the list from
   `/api/gallery` when a valid, non-empty one arrives.

Lines marked **Choice** are points where an alternative existed; the alternative and the reason are
given so the decision can be revisited.

## 1. Admin API endpoint (to be implemented)

```
GET {base}/public/gallery
x-api-key: wap_…
```

- Same conventions as `PublicArticles` / `PublicPhotoEvents`: scheme `ApiKey`, header `x-api-key`, and
  **the app is taken from the key, never from the request**. A key of another app must never return
  this app's photos.
- No query parameters, no pagination, no CORS (the caller is a server).
- **Choice — one gallery per app**, path `/public/gallery`. Alternative: `/public/galleries/{slug}` for
  several albums per app; not needed by any site today and addable later without breaking this path.
- **Choice — no `?locale=`**, unlike `/public/articles`: all captions are returned and the site picks.
  One response then serves all three languages from one cache entry, and the fallback between
  languages is decided where the current language is known.

### Response `200 OK`, `application/json`

```json
{
  "updatedAt": "2026-12-26T10:15:00.000Z",
  "photos": [
    {
      "id": 42,
      "full":  { "url": "https://<image-host>/gallery/3/2026/9f2c….webp", "width": 2000, "height": 1500 },
      "thumb": { "url": "https://<image-host>/gallery/3/2026/9f2c…-t.webp", "width": 960, "height": 720 },
      "captions": { "cs": "Rekonstrukce koupelny" }
    }
  ]
}
```

| Field | Type | Required | Rules |
|---|---|---|---|
| `updatedAt` | string | yes | ISO 8601 date-time, UTC (the API's usual `yyyy-MM-ddTHH:mm:ss.fffZ`). Moves on **every** change of what this response contains: upload, delete, reorder, show/hide, caption edit. A delete must move it too, so `max(photo.updatedAt)` is not enough. |
| `photos` | array | yes | Only **visible** photos, **in display order**. Position in the array is the order; there is no `order` field. `[]` when there are none. At most 200 items. |
| `photos[].id` | integer | yes | Positive, unique within the list, stable for the life of the photo. |
| `photos[].full` | object | yes | Image for the lightbox. |
| `photos[].thumb` | object | yes | Image for grid and marquee tiles. |
| `….url` | string | yes | Absolute `https://` URL, no credentials, at most 500 characters. `full.url` unique within the list. **Immutable**: a replaced image gets a new URL (as `R2Storage.PutAsync` already does with random keys), so the site and CDN may cache it forever. |
| `….width`, `….height` | integer | yes | Pixel size of that file, `1..20000`, after EXIF rotation. |
| `photos[].captions` | object | no | Keys `cs`, `en`, `uk`, each optional. A missing key, `null`, `""` and whitespace all mean "no caption"; `captions` itself may be missing or `null`. Plain text (never HTML or Markdown), at most 200 characters after trimming. Other keys are ignored. |

Unknown fields anywhere are ignored and never forwarded to the browser, so adding fields is safe.
Removing or renaming a field, or changing a type, is a breaking change: agree it with the site first.

**Choice — two files per photo (`thumb` + `full`)**, not one URL. One file cannot be both light enough
for a page of 4-column tiles and sharp in a full-screen lightbox; today's single 1280×960 file is that
compromise. Phone uploads make it worse. If thumbnails are not ready in the first backend version,
`thumb` may point at the same file as `full` — the contract still holds.

**Choice — `width`/`height` are required although today's layout does not use them** (tiles are a fixed
4:5 crop). They are free at upload time and expensive to backfill; any future layout that follows the
photo's own proportions needs them.

**Choice — no separate `alt`.** The site uses the caption as alt text, and a generic "Photo N" when
there is none. A second free-text field would be a second thing for the uploader to fill in a single
language. It can be added later as an optional field without breaking anything.

### Image files (requirements on the upload side)

- WebP. `full`: longer edge at most 2000 px. `thumb`: shorter edge about 720 px (tiles are cropped to
  4:5 by CSS, so the shorter edge is what must stay sharp). Never upscale.
- **Strip metadata.** Phone photos carry GPS coordinates, and these are photos of clients' homes.
  Apply the EXIF orientation to the pixels before stripping it.
- Served with a long immutable `Cache-Control`, as `R2Storage` already sets.

### Errors

| Case | Response |
|---|---|
| Key missing / invalid / revoked | `401`, the existing body `{ "message", "error": "Unauthorized", "statusCode": 401 }` |
| App has no photos, or none visible | `200` with `"photos": []` — not `404` |
| Anything else | the API's usual `5xx` body |

The Function treats every non-`200` the same way (section 2), so error bodies are for humans only.

### Limits and timing

| What | Limit | On breach |
|---|---|---|
| Photos in the list | 200 | whole response rejected — the admin must refuse to make a 201st photo visible |
| Caption | 200 characters | whole response rejected — validate on save |
| URL | 500 characters | whole response rejected |
| Response body | 512 KB | rejected |
| Response time | 3 s hard timeout; aim for well under 500 ms | treated as unavailable |

**Choice — one invalid photo rejects the whole list** instead of being dropped. A silently shortened
list renumbers the gallery and hides a backend bug; a rejected one is loud in the Function log, and
the visitor still sees photos (the cached list, or the bundled ones). Enforce the rules in the admin
when saving, and the public endpoint cannot produce an invalid list.

Caching headers of this endpoint are ignored by the Function; it caches on its own schedule. Expected
load: at most about one request per minute per Cloudflare data centre that is serving visitors, and
none while nobody visits. (`x-api-key` validation costs a bcrypt check and a DB write per request,
which is one more reason the Function caches.)

## 2. What the Function does (`GET /api/gallery`)

Bindings (Cloudflare Pages → Settings → Variables and Secrets):

| Name | Kind | Value |
|---|---|---|
| `GALLERY_API_BASE_URL` | variable | Origin of the admin API, optionally with a path prefix, e.g. `https://admin-api.example.com`. Must be `https`; `http` is accepted only for `localhost` / `127.0.0.1`. `/public/gallery` is appended. |
| `GALLERY_API_KEY` | **secret** | An API key of the site's app in the admin panel (`wap_…`). |

Behaviour:

1. Either binding missing or the URL unusable → answers "not configured" **without calling anything
   and without touching the cache**. This is the state of production until the bindings are set.
2. Looks in the Cache API under a fixed key (the request's query string is not part of it).
   - Entry younger than 60 seconds → served.
   - Otherwise → calls the admin API (3 s timeout, redirects not followed), validates with the rules
     of section 1, stores, answers.
   - If that call fails and an older entry exists → the old entry is served, for at most 24 hours
     from when it was stored. Only with no entry at all does the browser get "unavailable".
3. Never logs the key or anything received from the admin API — only the status code, the error name,
   or the path of the rule that failed (`photos[3].thumb.url: not https`).

**Choice — Cache API, written by the Function.** Checked against Cloudflare's documentation: a
Function runs before the CDN cache, so a `Cache-Control` header on its response does not make
Cloudflare cache it; and the Cache API ignores `stale-while-revalidate` / `stale-if-error`, so the
freshness logic is in the code. Alternatives: a zone Cache Rule on `/api/gallery` (lives in the
dashboard, not in the repo, and the Pages docs warn about caching in front of Functions), or KV
(global instead of per data centre, but a third binding and a namespace to create). The Cache API is
per data centre, and the docs say it has no effect on `*.workers.dev` and preview environments —
assume the same for `*.pages.dev` and preview deployments, where every request then reaches the
admin API.

**Choice — stale-if-error, not stale-while-revalidate.** With stale-while-revalidate the first visitor
after a quiet period gets the old list and only triggers the refresh. On a site with few visitors
that is most visits — including the person who has just uploaded a photo and opens the site to see
it. Asking the admin API first costs that request the upstream round trip, which delays only the
swap, never the first paint.

### Response to the browser

Always `200`, `application/json; charset=utf-8`.

```json
{ "available": true, "updatedAt": "…", "photos": [ … ] }
```

`photos` has exactly the shape of section 1, with known fields only, URLs normalised, captions trimmed
and empty ones removed. `Cache-Control: public, max-age=60`.

```json
{ "available": false, "reason": "not_configured" }
```

| `reason` | Meaning | `Cache-Control` |
|---|---|---|
| `not_configured` | bindings missing or unusable | `no-store` |
| `upstream_error` | admin API unreachable, slow, not `200`, or its answer failed validation — and nothing cached | `no-store` |
| `empty` | admin API answered with zero visible photos | as for a list |

**Choice — the "use the bundled photos" signal is `200` + `available: false`**, not `503` or `204`.
Showing the bundled list is a normal state of this site, and a `5xx` would log a failed request in
every visitor's console (and in Lighthouse) for as long as the bindings are unset. `204` carries no
reason to read with `curl`. Failures are visible in the Function's log instead.

**Consequence of `empty`:** hiding every photo in the admin does not empty the gallery on the site —
the bundled photos come back. An empty gallery page was ruled out as a requirement.

How fast a change in the admin reaches a visitor: on the next page load once the copies have aged
out — at most 60 s at the edge plus 60 s in that visitor's browser. There is no purge hook.

## 3. What the browser does

- Renders the bundled list (`src/lib/gallery.ts`) at once. First paint, the home marquee and what
  crawlers see do not depend on the API.
- Requests `/api/gallery` once per page load (5 s timeout), shared by all components.
- Validates the answer with the same rules as the Function (`src/lib/galleryApi.ts`). Anything but
  `available: true` with at least one valid photo — including `index.html` from the SPA fallback where
  there are no Functions — keeps the bundled list. Nothing is shown to the visitor, nothing is thrown.
- **Choice — swaps as soon as a valid list arrives, without comparing it to the bundled one.** Tiles
  are keyed by position, so the swap only patches attributes of the existing elements: a tile whose
  photo did not change is not touched at all, and keyboard focus stays where it was. Tiles have a
  fixed 4:5 box, so nothing moves; only the end of the grid grows or shrinks. A tile whose photo did
  change shows its grey placeholder until the new thumbnail has loaded (measured in Chromium: a lazy
  `<img>` drops the old picture when `src` changes). Alternative: preload the new thumbnails before
  swapping — rejected, it downloads a screenful of images on every page load, also on the home page
  where the marquee is below the fold. The lasting fix is to keep the bundled list equal to the API
  list (a build-time snapshot), so that a swap happens only when the list changed after the last
  deploy; that belongs to the migration, not to this change.
- A lightbox that is open during the swap keeps the list it was opened with (same photo, same count,
  same next/previous). It picks up the new list the next time it is opened.
- **Caption language:** the current locale, else the first that exists in the order `cs`, `uk`, `en`
  (site default, then the author's language). No caption in any language → no caption element is
  rendered, and the tile's accessible name is "Photo N" in the current locale.
- Captions are rendered as text (Vue interpolation), never as HTML. URLs are only ever put in
  `<img src>` after the `https:` check.

## 4. Image domain — not decided

The site takes absolute URLs as they come and hard-codes no host. These places would need to know the
host once it is chosen:

| Place | Today | When it matters |
|---|---|---|
| `public/_headers` | no `Content-Security-Policy` | If a CSP is added, `img-src` must list the image origin. Otherwise API photos are blocked **and the fallback does not kick in**, because the list itself is valid. |
| `index.html` | `preconnect` only for Google Fonts | Optional `<link rel="preconnect">` to the image host for faster first tiles. Only worth it once photos really come from there. |
| Privacy policy (`privacy` → processors, in `src/locales/*.json`) | lists Cloudflare as CDN | Before the first photo is served from the new host. A subdomain of the site's own domain on the same Cloudflare account changes little; a shared host under another domain is a different operator receiving visitors' IP addresses and must be named. |
| Privacy policy, server side | — | Not about the image host, but decided together with it: the Function calls the admin API when its cache is cold. What that API sees in `CF-Connecting-IP` depends on where it is exposed (Cloudflare docs, "CF-Connecting-IP in Worker subrequests"): another Cloudflare zone gets a fixed Worker address; a host not proxied by Cloudflare gets what the Worker sets — assume the visitor's address until checked on a deployment. Then either the admin API's host joins the processors list or the Function overwrites the header. |
| `functions/api/gallery.ts` | accepts any `https` host | Optional hardening: pin the allowed image origin in a third binding, so a wrong admin API answer cannot point tiles at another site. |

## 5. Not part of this change

The admin backend module and its UI; uploading the 35 current photos; removing `public/gallery/` and
the bundled list; any change of the gallery's design; privacy-policy wording.
