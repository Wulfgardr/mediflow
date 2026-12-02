import { expect } from '@playwright/test';
import { test } from './fixtures/isolated-runtime';

test('i font locali seguono i caratteri e i pesi usati, anche in stampa', async ({ page, isolatedRuntime }) => {
  const fonts: URL[] = [];
  page.on('request', request => {
    if (request.resourceType() === 'font') fonts.push(new URL(request.url()));
  });
  await page.goto(isolatedRuntime.url);
  await page.waitForLoadState('networkidle');

  await page.evaluate(() => {
    const sample = document.createElement('span');
    sample.id = 'font-sample';
    document.body.append(sample);
  });
  const sample = page.locator('#font-sample');
  const protocol = await page.context().newCDPSession(page);
  await protocol.send('DOM.enable');
  await protocol.send('CSS.enable');
  const { root } = await protocol.send('DOM.getDocument');
  const { nodeId } = await protocol.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#font-sample' });

  const expectFace = async (property: string, weight: number, text: string, postScriptName: string | RegExp) => {
    await sample.evaluate(async (element, { property, weight, text }) => {
      element.style.font = `${weight} 24px var(${property})`;
      element.textContent = text;
      element.getBoundingClientRect();
      await document.fonts.ready;
    }, { property, weight, text });
    const usage = await protocol.send('CSS.getPlatformFontsForNode', { nodeId });
    expect(usage.fonts).toHaveLength(1);
    expect(usage.fonts[0].isCustomFont).toBe(true);
    expect(usage.fonts[0].glyphCount).toBeGreaterThan(0);
    expect(usage.fonts[0].postScriptName).toMatch(postScriptName);
  };

  await expectFace('--font-voce', 400, 'È già l’ora: 37 °C, 5 µg ± 1, glicemia ≥ 95. Đặng', /^Newsreader/);
  expect(fonts.map(font => font.pathname)).toEqual([expect.stringMatching(/Newsreader.*Latin.*\.woff2$/i)]);

  await page.emulateMedia({ media: 'print' });
  await expectFace('--font-voce', 800, '№', /^Newsreader/);
  expect(fonts.filter(font => /\.ttf$/i.test(font.pathname))).toHaveLength(1);
  for (const [weight, face] of [[400, 'Regular'], [500, 'Medium'], [600, 'SemiBold']] as const) {
    await expectFace('--font-registro', weight, 'ABC 123', `IBMPlexMono-${face}`);
    expect(fonts.filter(font => font.pathname.includes(String(weight)))).toHaveLength(1);
  }
  expect(fonts).toHaveLength(5);
  expect(fonts.every(font => font.origin === isolatedRuntime.url)).toBe(true);
});
