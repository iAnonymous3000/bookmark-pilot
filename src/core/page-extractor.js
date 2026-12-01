/**
 * Read-only page metadata extractor injected on demand via chrome.scripting.executeScript.
 * Captures the live document URL and contentType so empty PDF wrappers or SPA navigations
 * are detected accurately.
 */

import { stripFragmentDirective } from './bookmark-tree.js';

export function extractPageSignalsInTab() {
  const getMeta = (selectors) => {
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      const val = el?.getAttribute('content')?.trim();
      if (val) return val;
    }
    return '';
  };

  const capturedUrl = location.href;
  const contentType = document.contentType || '';
  const isPdfWrapper =
    contentType.toLowerCase().includes('pdf') ||
    (Boolean(document.querySelector('embed[type="application/pdf"]')) &&
      (document.body?.children?.length || 0) <= 2);

  // Only text the page actually renders may be summarized. Hidden text (collapsed sections,
  // display:none, visibility:hidden, zero opacity, or clipped "visually hidden" text) must never
  // reach the page summary or the optional local-model prompt.
  const isHiddenOrNonContent = (node) => {
    if (!node) return true;
    if (node.hidden) return true;
    if (
      typeof node.closest === 'function' &&
      node.closest('[hidden], [aria-hidden="true"], template, script, style, noscript, nav, footer')
    ) {
      return true;
    }
    try {
      if (typeof node.checkVisibility === 'function') {
        // Checks the element AND every ancestor: display, content-visibility (closed <details>),
        // visibility and opacity. Both option spellings are passed for older and newer engines.
        const rendered = node.checkVisibility({
          opacityProperty: true,
          visibilityProperty: true,
          checkOpacity: true,
          checkVisibilityCSS: true
        });
        if (!rendered) return true;
      } else {
        for (let n = node; n && n.nodeType === 1; n = n.parentElement) {
          const style = window.getComputedStyle(n);
          if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
            return true;
          }
        }
      }
      // Clipped or collapsed to (nearly) nothing, e.g. off-screen "visually hidden" text.
      const rect = node.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2) return true;
    } catch {
      // If rendering can't be confirmed, leave the text out.
      return true;
    }
    return false;
  };

  // innerText reflects rendering (it skips hidden descendants). Never fall back to textContent,
  // which includes hidden text.
  const getVisibleText = (node, maxChars) => {
    const raw = typeof node.innerText === 'string' ? node.innerText : '';
    return raw.slice(0, maxChars).replace(/\s+/g, ' ').trim();
  };

  const title = document.title?.trim() || '';
  const ogTitle = getMeta(['meta[property="og:title"]', 'meta[name="twitter:title"]']);
  const description = getMeta([
    'meta[name="description"]',
    'meta[property="og:description"]',
    'meta[name="twitter:description"]'
  ]);
  const keywords = getMeta(['meta[name="keywords"]']);
  const siteName = getMeta(['meta[property="og:site_name"]', 'meta[name="application-name"]']);

  const headings = [];
  if (!isPdfWrapper) {
    const headingEls = document.querySelectorAll('main h1, article h1, h1, main h2, article h2');
    const seenHeadings = new Set();
    const maxHeadingsScan = Math.min(headingEls.length, 60);
    for (let i = 0; i < maxHeadingsScan; i++) {
      const el = headingEls[i];
      if (isHiddenOrNonContent(el)) continue;
      const text = getVisibleText(el, 400);
      if (text.length >= 3 && text.length <= 160 && !seenHeadings.has(text)) {
        seenHeadings.add(text);
        headings.push(text);
        if (headings.length >= 6) break;
      }
    }
  }

  let snippet = '';
  if (!isPdfWrapper) {
    const container =
      document.querySelector('main, article, [role="main"]') || document.body;
    if (container) {
      const paragraphs = container.querySelectorAll('p, li');
      const chunks = [];
      let totalLen = 0;
      const maxNodesScan = Math.min(paragraphs.length, 250);
      for (let i = 0; i < maxNodesScan; i++) {
        const node = paragraphs[i];
        if (isHiddenOrNonContent(node)) continue;
        if (node.tagName === 'LI' && node.querySelector('ul, ol, p')) continue;
        const text = getVisibleText(node, 2000);
        if (text.length < 30) continue;
        chunks.push(text);
        totalLen += text.length;
        if (totalLen >= 900) break;
      }
      snippet = chunks.join(' ').slice(0, 950);
    }
  }

  return {
    capturedUrl,
    contentType,
    isPdfWrapper,
    title: title || ogTitle,
    ogTitle,
    description: description.slice(0, 350),
    keywords: keywords.slice(0, 200),
    siteName: siteName.slice(0, 80),
    headings,
    snippet
  };
}

/**
 * Safely collects signals for a tab, falling back cleanly to tab.title + tab.url
 * on restricted pages, local files, or PDF wrappers.
 *
 * @param {chrome.tabs.Tab} tab
 */
export async function getActivePageSignals(tab, opts = {}) {
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 1200;
  // Normalize away Text Fragment directives so the tab URL and the in-page URL agree.
  const tabUrl = stripFragmentDirective(tab?.url || '');
  const base = {
    title: tab?.title || '',
    url: tabUrl,
    capturedUrl: tabUrl,
    contentType: '',
    isPdfWrapper: false,
    description: '',
    keywords: '',
    siteName: '',
    headings: [],
    snippet: '',
    usedDomExtraction: false
  };

  if (!tab?.id || !tab?.url || !/^https?:\/\//i.test(tab.url)) {
    return base;
  }

  let timerId = null;
  try {
    const execPromise = (async () => {
      try {
        return await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: extractPageSignalsInTab
        });
      } catch {
        return null;
      }
    })();
    const timeoutPromise = new Promise((resolve) => {
      timerId = setTimeout(() => resolve(null), timeoutMs);
    });
    const results = await Promise.race([execPromise, timeoutPromise]);
    const extracted = results?.[0]?.result;
    if (extracted) {
      const hasDomSignals =
        !extracted.isPdfWrapper &&
        Boolean(
          extracted.description ||
            (extracted.headings && extracted.headings.length > 0) ||
            extracted.snippet
        );

      const liveUrl = stripFragmentDirective(extracted.capturedUrl || '') || base.url;
      return {
        ...base,
        ...extracted,
        title: extracted.title || base.title,
        url: liveUrl,
        capturedUrl: liveUrl,
        usedDomExtraction: hasDomSignals
      };
    }
  } catch {
    // Restricted page, activeTab unavailable, or busy tab — graceful fallback to title + URL
  } finally {
    if (timerId !== null) clearTimeout(timerId);
  }

  return base;
}
