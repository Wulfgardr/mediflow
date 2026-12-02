import { expect } from '@playwright/test';
import { test } from './fixtures/isolated-runtime';

test('i font locali seguono i caratteri e i pesi usati, anche in stampa', async ({ page, isolatedRuntime }) => {
  const fonts: URL[] = [];
  page.on('request', request => {
    if (request.resourceType() === 'font') fonts.push(new URL(request.url()));
  });
  await page.goto(isolatedRuntime.url);
  await page.waitForLoadState('networkidle');
  const loadFace = (property: string, weight: number, text: string) =>
    page.evaluate(async ({ property, weight, text }) => {
      const family = getComputedStyle(document.documentElement).getPropertyValue(property);
      const faces = await document.fonts.load(`${weight} 24px ${family}`, text);
      return faces.map(face => face.status);
    }, { property, weight, text });

  expect(await loadFace('--font-voce', 400, 'È già l’ora: 37 °C, 5 µg ± 1, glicemia ≥ 95. Đặng')).toContain('loaded');
  expect(fonts.map(font => font.pathname)).toEqual([expect.stringMatching(/Newsreader.*Latin.*\.woff2$/i)]);

  await page.emulateMedia({ media: 'print' });
  expect(await loadFace('--font-voce', 800, '№')).toContain('loaded');
  expect(fonts.filter(font => /\.ttf$/i.test(font.pathname))).toHaveLength(1);
  for (const weight of [400, 500, 600]) {
    expect(await loadFace('--font-registro', weight, 'ABC 123')).toContain('loaded');
    expect(fonts.filter(font => font.pathname.includes(String(weight)))).toHaveLength(1);
  }
  expect(fonts).toHaveLength(5);
  expect(fonts.every(font => font.origin === isolatedRuntime.url)).toBe(true);
});
