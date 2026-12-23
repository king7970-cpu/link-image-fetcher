const { chromium } = require('playwright');

function isChatGptShareLink(url) {
  return /^https:\/\/chatgpt\.com\/s\/(m_[a-f0-9]+)/i.test(url);
}

const NAV_RACE_RE = /navigating|Execution context was destroyed/i;

async function withNavRetry(page, fn, attempts = 4) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      if (!NAV_RACE_RE.test(e.message)) throw e;
      await page.waitForLoadState('load').catch(() => {});
      await new Promise((r) => setTimeout(r, 700 * (i + 1)));
    }
  }
  throw lastErr;
}

function decodeEstuaryFileId(encUrl) {
  try {
    const b64 = encUrl.split('/public_content/enc/')[1].split(/[?#]/)[0];
    const json = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
    const fileId = String(json.id || '').split(':').pop();
    return fileId || null;
  } catch (_) {
    return null;
  }
}

async function extractChatGptImages(url) {
  const postIdMatch = url.match(/\/s\/(m_[a-f0-9]+)/i);
  if (!postIdMatch) throw new Error('Not a valid chatgpt.com share link');
  const postId = postIdMatch[1];

  const browser = await chromium.launch({ headless: true });
  let results = [];
  try {
    const page = await browser.newPage();
    await page.goto(url, { waitUntil: 'networkidle', timeout: 45000 });

    const pageTitle = await page.title();
    if (/privately shared content/i.test(pageTitle)) {
      throw new Error('הקישור משותף באופן פרטי (Privately Shared) - צריך לשנות את הגדרת השיתוף ב-ChatGPT לציבורי');
    }

    for (let pass = 0; pass < 2 && results.length === 0; pass++) {
      if (pass > 0) {
        await page.reload({ waitUntil: 'networkidle', timeout: 45000 });
      }
      await page.waitForFunction(
        () => /public_content\/enc\/|file_[0-9a-f]{32}/i.test(document.documentElement.innerHTML),
        { timeout: 15000 }
      ).catch(() => {});
      await page.waitForTimeout(500);

      const html = await withNavRetry(page, () => page.content());

      // New format: images are served directly from a signed, public, no-auth URL.
      const encUrls = Array.from(new Set(
        (html.match(/https:\/\/chatgpt\.com\/backend-api\/estuary\/public_content\/enc\/[A-Za-z0-9+/=]+/g) || [])
      ));

      for (const encUrl of encUrls) {
        const imgRes = await fetch(encUrl);
        if (!imgRes.ok) continue;
        const buffer = Buffer.from(await imgRes.arrayBuffer());
        const fileId = decodeEstuaryFileId(encUrl);
        results.push({ filename: `${fileId || 'image'}.png`, buffer, mimeType: imgRes.headers.get('content-type') || 'image/png' });
      }

      // Older format: plain file_<hex> ids handled via the backend-anon download API.
      if (results.length === 0) {
        const fileIds = Array.from(new Set(html.match(/file_[0-9a-f]{32}/g) || []));
        for (const fileId of fileIds) {
          const apiUrl = `/backend-anon/files/download/${fileId}?post_id=${postId}&include_library_file_state=true&inline=false&download_intent=false`;
          const info = await withNavRetry(page, () => page.evaluate(async (u) => {
            const res = await fetch(u);
            if (!res.ok) return null;
            return res.json();
          }, apiUrl));

          if (!info || info.status !== 'success' || !info.download_url) continue;

          const imgRes = await fetch(info.download_url);
          if (!imgRes.ok) continue;
          const buffer = Buffer.from(await imgRes.arrayBuffer());
          const baseName = (info.file_name || fileId).split('/').pop();
          results.push({ filename: baseName, buffer, mimeType: imgRes.headers.get('content-type') || 'image/png' });
        }
      }
    }
  } finally {
    await browser.close();
  }
  return results;
}

module.exports = { isChatGptShareLink, extractChatGptImages };
