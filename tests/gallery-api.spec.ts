import { test, expect, type Page } from '@playwright/test';

// The gallery with /api/gallery mocked. `vite preview` has no Pages Functions, so the plain
// smoke suite already covers "no API at all"; here the API answers, well or badly.

const IMAGE_HOST = 'https://images.example.test';
const API_COUNT = 9;

const apiList = {
    available: true,
    updatedAt: '2026-12-26T10:15:00.000Z',
    photos: Array.from({ length: API_COUNT }, (_, i) => {
        const n = i + 1;
        const captions = [{ cs: 'Nová koupelna', en: 'New bathroom' }, { uk: 'Лише українською' }, {}][i] ?? {
            cs: `Fotka ${n}`,
        };
        return {
            id: 100 + n,
            full: { url: `${IMAGE_HOST}/full-${n}.webp`, width: 1600, height: 1200 },
            thumb: { url: `${IMAGE_HOST}/thumb-${n}.webp`, width: 960, height: 720 },
            captions,
        };
    }),
};

async function mockImages(page: Page) {
    await page.route(`${IMAGE_HOST}/**`, (route) =>
        route.fulfill({ path: 'public/gallery/zelena-stena.webp', contentType: 'image/webp' }),
    );
}

const tiles = (page: Page) => page.locator('figure.gallery-tile');

test.describe('Gallery from the API', () => {
    test.beforeEach(async ({ page }) => {
        await mockImages(page);
        await page.route('**/api/gallery', (route) => route.fulfill({ json: apiList }));
    });

    test('the grid shows the API list, thumbnails in tiles', async ({ page }) => {
        await page.goto('/en/galerie');
        await expect(tiles(page)).toHaveCount(API_COUNT);
        await expect(tiles(page).first().locator('img')).toHaveAttribute('src', `${IMAGE_HOST}/thumb-1.webp`);
        await expect(tiles(page).nth(8).locator('img')).toHaveAttribute('src', `${IMAGE_HOST}/thumb-9.webp`);
    });

    test('captions: own locale, another language, none', async ({ page }) => {
        await page.goto('/en/galerie');
        await expect(tiles(page)).toHaveCount(API_COUNT);

        // English exists.
        await expect(tiles(page).nth(0).locator('.gallery-caption-text')).toHaveText('New bathroom');
        await expect(tiles(page).nth(0).locator('img')).toHaveAttribute('alt', 'New bathroom');
        // Only Ukrainian exists: shown as is.
        await expect(tiles(page).nth(1).locator('.gallery-caption-text')).toHaveText('Лише українською');
        // No caption: no caption element, but the button and image still have a name.
        await expect(tiles(page).nth(2).locator('.gallery-caption-text')).toHaveCount(0);
        await expect(tiles(page).nth(2).locator('button')).toHaveAttribute('aria-label', 'Photo 3');
        await expect(tiles(page).nth(2).locator('img')).toHaveAttribute('alt', 'Photo 3');
        // Only Czech exists.
        await expect(tiles(page).nth(3).locator('.gallery-caption-text')).toHaveText('Fotka 4');
    });

    test('the lightbox shows the full-size image and the API count', async ({ page }) => {
        await page.goto('/galerie');
        await expect(tiles(page)).toHaveCount(API_COUNT);

        await tiles(page).nth(0).locator('button').click();
        const dialog = page.getByRole('dialog');
        await expect(dialog).toContainText('Nº 01 / 09');
        await expect(dialog.locator('.gallery-modal-title')).toHaveText('Nová koupelna');
        await expect(dialog.locator('img')).toHaveAttribute('src', `${IMAGE_HOST}/full-1.webp`);

        // Third photo has no caption: no title element at all.
        await page.keyboard.press('ArrowRight');
        await page.keyboard.press('ArrowRight');
        await expect(dialog).toContainText('Nº 03 / 09');
        await expect(dialog.locator('.gallery-modal-title')).toHaveCount(0);
        await expect(dialog.locator('img')).toHaveAttribute('alt', 'Fotografie 3');
    });

    test('the home marquee shows the API list', async ({ page }) => {
        await page.goto('/');
        const marqueeImages = page.locator('#projects li.gallery-tile img');
        // The marquee renders the set twice unless reduced motion is on.
        await expect(marqueeImages).toHaveCount(API_COUNT * 2);
        await expect(marqueeImages.first()).toHaveAttribute('src', `${IMAGE_HOST}/thumb-1.webp`);
    });
});

test.describe('Gallery falls back to the bundled photos', () => {
    const invalidList = {
        ...apiList,
        photos: [{ ...apiList.photos[0], full: { url: 'http://insecure.example.test/a.webp', width: 1, height: 1 } }],
    };

    const failures: [string, Parameters<Page['route']>[1]][] = [
        ['the Function is not configured', (route) => route.fulfill({ json: { available: false, reason: 'not_configured' } })],
        ['the admin API is down', (route) => route.fulfill({ json: { available: false, reason: 'upstream_error' } })],
        ['the Function fails', (route) => route.fulfill({ status: 500, body: 'Internal Server Error' })],
        ['the list is invalid', (route) => route.fulfill({ json: invalidList })],
        ['the list is empty', (route) => route.fulfill({ json: { ...apiList, photos: [] } })],
        ['the request fails', (route) => route.abort('failed')],
    ];

    for (const [name, handler] of failures) {
        test(`when ${name}`, async ({ page }) => {
            const pageErrors: string[] = [];
            page.on('pageerror', (error) => pageErrors.push(error.message));
            await page.route('**/api/gallery', handler);

            const settled = page.waitForEvent('requestfinished', (r) => r.url().endsWith('/api/gallery')).catch(() => null);
            const failed = page.waitForEvent('requestfailed', (r) => r.url().endsWith('/api/gallery')).catch(() => null);
            await page.goto('/galerie');
            await Promise.race([settled, failed]);
            // Nothing should happen next; give a wrong swap the time to show up.
            await page.waitForTimeout(200);

            await expect(tiles(page).first().locator('img')).toHaveAttribute('src', /^\/gallery\/.+\.webp$/);
            expect(await tiles(page).count()).toBeGreaterThanOrEqual(8);
            await expect(tiles(page).first().locator('.gallery-caption-text')).toHaveText('Rekonstrukce pokoje');
            expect(pageErrors).toEqual([]);
        });
    }
});

test('Lightbox opened before the API list arrives keeps the list it was opened with', async ({ page }) => {
    await mockImages(page);
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route('**/api/gallery', async (route) => {
        await held;
        await route.fulfill({ json: apiList });
    });

    await page.goto('/galerie');
    const bundledCount = await tiles(page).count();
    expect(bundledCount).toBeGreaterThan(API_COUNT);
    const total = String(bundledCount).padStart(2, '0');

    await tiles(page).nth(2).locator('button').click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText(`Nº 03 / ${total}`);
    const openedSrc = await dialog.locator('img').getAttribute('src');
    expect(openedSrc).toMatch(/^\/gallery\//);

    // The API list arrives while the lightbox is open: the grid behind it swaps…
    release();
    await expect(tiles(page)).toHaveCount(API_COUNT);
    // …the lightbox does not.
    await expect(dialog).toContainText(`Nº 03 / ${total}`);
    await expect(dialog.locator('img')).toHaveAttribute('src', openedSrc!);
    await page.keyboard.press('ArrowRight');
    await expect(dialog).toContainText(`Nº 04 / ${total}`);
    await expect(dialog.locator('img')).toHaveAttribute('src', /^\/gallery\//);

    // Closing returns focus to the tile it was opened from: the tile survived the swap.
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(tiles(page).nth(2).locator('button')).toBeFocused();

    // Reopened, it shows the new list.
    await tiles(page).nth(0).locator('button').click();
    await expect(dialog).toContainText('Nº 01 / 09');
    await expect(dialog.locator('img')).toHaveAttribute('src', `${IMAGE_HOST}/full-1.webp`);
});
