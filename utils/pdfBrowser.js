const puppeteer = require('puppeteer');

const IDLE_CLOSE_MS = 5 * 60 * 1000; // Close idle Chromium after 5 minutes to free RSS

let browserPromise = null;
let idleTimer = null;

const clearIdleTimer = () => {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
};

const scheduleIdleClose = () => {
  clearIdleTimer();
  idleTimer = setTimeout(() => {
    closeBrowser();
  }, IDLE_CLOSE_MS);
  if (typeof idleTimer.unref === 'function') {
    idleTimer.unref();
  }
};

/**
 * Returns a single shared Puppeteer browser instance across all PDF controllers.
 */
const getBrowser = () => {
  clearIdleTimer();
  if (!browserPromise) {
    browserPromise = puppeteer
      .launch({
        headless: true,
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
        ],
      })
      .then((browser) => {
        browser.on('disconnected', () => {
          clearIdleTimer();
          browserPromise = null;
        });
        return browser;
      })
      .catch((err) => {
        clearIdleTimer();
        browserPromise = null;
        throw err;
      });
  }
  return browserPromise;
};

/**
 * Renders HTML to a PDF Buffer using a temporary page that is always closed.
 */
const renderPdfFromHtml = async (htmlContent, options = {}) => {
  const { waitUntil = 'load' } = options;
  const browser = await getBrowser();
  const page = await browser.newPage();
  try {
    await page.setContent(htmlContent, { waitUntil });
    await page.evaluateHandle('document.fonts.ready');
    const pdfBuffer = await page.pdf({
      format: 'A4',
      printBackground: true,
      margin: { top: '5mm', right: '5mm', bottom: '5mm', left: '5mm' },
    });
    return Buffer.from(pdfBuffer);
  } finally {
    await page.close().catch(() => {});
    scheduleIdleClose();
  }
};

/**
 * Closes the shared Chromium instance cleanly (for idle eviction or server shutdown).
 */
const closeBrowser = async () => {
  clearIdleTimer();
  if (!browserPromise) return;
  try {
    const browser = await browserPromise;
    await browser.close();
  } catch (_) {
    /* ignore */
  } finally {
    browserPromise = null;
  }
};

module.exports = {
  getBrowser,
  renderPdfFromHtml,
  closeBrowser,
};

