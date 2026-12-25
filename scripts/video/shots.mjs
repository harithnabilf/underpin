// submission/thumb.png (1500x1000) and three 1920x1080 screenshots, all of the real product.
import { loadPlaywright, serve, driver, sleep, ROOT } from './lib.mjs';

const { chromium } = loadPlaywright();
const server = await serve();
const browser = await chromium.launch();
const out = (f) => `${ROOT}/submission/${f}`;
let code = 0;
try {
  const page = await (await browser.newContext({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 2 })).newPage();
  const d = driver(page);
  await page.goto(`${server.url}?delay=400`);
  await d.click('run');
  await d.ready('gate-thousands');
  await sleep(400);
  await page.screenshot({ path: out('screenshot-1.png'), scale: 'css' });
  await d.click('gate-thousands');
  await d.see(/batch (1[4-9]|[2-9]\d) of/, ['status']);
  // The thumbnail uses crops of this live state: the row field and the plug.
  const field = await d.t('field').screenshot();
  const plug = await d.t('plug').screenshot();
  await d.click('plug');
  await d.see(/process killed/i, ['status']);
  await sleep(700);
  await page.screenshot({ path: out('screenshot-2.png'), scale: 'css' });

  const thumb = await browser.newPage({ viewport: { width: 1500, height: 1000 } });
  const css = await page.evaluate(() => { const c = getComputedStyle(document.body); return { bg: c.backgroundColor, fg: c.color }; });
  const bg = /rgba\(0, 0, 0, 0\)/.test(css.bg) ? '#fff' : css.bg;
  await thumb.goto(server.url);
  await thumb.setContent(`<style>
    @font-face{font-family:A;src:url(${server.url}fonts/archivo-latin-wdth-normal.woff2);font-weight:100 900;font-stretch:62% 125%}
    body{margin:0;width:1500px;height:1000px;overflow:hidden;background:${bg};color:${css.fg};font-family:A,sans-serif}
    h1{margin:44px 0 0 60px;font-size:250px;line-height:.95;font-weight:800;letter-spacing:-.03em}
    p{margin:22px 0 34px 70px;font-size:56px;line-height:1.1;font-weight:600}
    .v{margin-left:70px;width:1430px;height:600px;overflow:hidden}.v img{width:1430px;height:600px;object-fit:cover;object-position:left top;display:block}
    .plug{position:absolute;right:0;bottom:0;width:640px;display:block;border:28px solid #13211F;border-right:0;border-bottom:0}
  </style><h1>Underpin</h1><p>Kill a live migration. Watch it resume.</p><div class=v><img src="data:image/png;base64,${field.toString('base64')}"></div><img class=plug src="data:image/png;base64,${plug.toString('base64')}">`);
  await thumb.evaluate(() => document.fonts.ready);
  await sleep(300);
  await thumb.screenshot({ path: out('thumb.png') });

  await page.reload();
  await d.click('resume');
  await d.ready('approve', 180000);
  await sleep(500);
  await page.screenshot({ path: out('screenshot-3.png'), scale: 'css' });
  console.log('thumb.png and screenshot-1..3.png written');
} catch (e) { console.error(e); code = 1; }
await browser.close();
server.stop();
process.exit(code);
