import { type ProjectStore } from './project-store.js';
import { launchBrowser } from './render.js';
import { now } from './util.js';

type Extracted = {
  title: string;
  description: string;
  logo: string;
  colors: { accent: string; background: string; foreground: string };
  fonts: { title: string; body: string };
  sample: string;
};

export async function extractBrand(
  store: ProjectStore,
  id: string,
  input: { url: string; baseRevision: string },
) {
  const url = new URL(input.url);
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw Object.assign(new Error('brand extraction accepts http(s) URLs only'), { statusCode: 400 });
  }
  const browser = await launchBrowser();
  let extracted: Extracted;
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const page = await context.newPage();
    try {
      await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      await page.waitForTimeout(800);
      extracted = await page.evaluate(() => {
        const css = getComputedStyle(document.body);
        const title = document.querySelector('h1') as HTMLElement | null;
        const titleStyle = title ? getComputedStyle(title) : css;
        const meta = (name: string) =>
          document.querySelector<HTMLMetaElement>(`meta[name="${name}"],meta[property="${name}"]`)?.content ?? '';
        const icon =
          document.querySelector<HTMLLinkElement>('link[rel="icon"],link[rel="shortcut icon"],link[rel="apple-touch-icon"]')?.href ??
          document.querySelector<HTMLImageElement>('img[alt*="logo" i],img[src*="logo" i]')?.src ??
          '';
        const hex = (value: string) => {
          const match = value.match(/#[0-9a-f]{6}/i);
          return match?.[0] ?? '';
        };
        const buttons = [...document.querySelectorAll('button,a')]
          .map((node) => getComputedStyle(node))
          .map((style) => hex(style.backgroundColor))
          .filter(Boolean);
        return {
          title: document.title,
          description: meta('description') || meta('og:description'),
          logo: icon,
          colors: {
            accent: buttons[0] || hex(css.borderTopColor) || '#ff7a45',
            background: hex(css.backgroundColor) || '#0b0d12',
            foreground: hex(css.color) || '#f6f2ea',
          },
          fonts: {
            title: titleStyle.fontFamily || css.fontFamily,
            body: css.fontFamily,
          },
          sample: (title?.innerText || document.querySelector('main')?.innerText || document.body.innerText || '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 420),
        };
      });
    } finally {
      await context.close();
    }
  } finally {
    await browser.close();
  }

  const brand = {
    schema: 'openstudio.brand/1',
    status: 'draft',
    name: extracted.title || new URL(input.url).hostname,
    handle: '',
    logo: extracted.logo,
    colors: extracted.colors,
    fonts: extracted.fonts,
    safe: { top: 0.06, bottom: 0.14, left: 0.06, right: 0.06 },
    rights: { source: input.url, confirmed: false },
    source: {
      url: input.url,
      title: extracted.title,
      description: extracted.description,
      sample: extracted.sample,
      extractedAt: now(),
    },
    updatedAt: now(),
  };
  return store.mutate(id, {
    baseRevision: input.baseRevision,
    actor: { kind: 'human', id: 'owner' },
    intent: 'extract brand kit',
    mutation: { brand },
  });
}
