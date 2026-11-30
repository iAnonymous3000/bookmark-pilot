/**
 * Utilities for iterative flattening, exact/near URL matching,
 * managed/localized root safety, and public-suffix domain parsing.
 */

// Common multi-part public suffixes and shared multi-tenant hosting suffixes
// so unrelated tenants (e.g. a.co.uk vs b.co.uk, alice.github.io vs bob.github.io,
// app1.workers.dev vs app2.workers.dev) are never collapsed into the same site domain.
const MULTI_PART_SUFFIXES = new Set([
  // Major international ccTLD public suffixes
  'co.uk', 'org.uk', 'gov.uk', 'ac.uk', 'me.uk', 'net.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au',
  'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'go.jp', 'org.jp', 'net.jp',
  'co.in', 'net.in', 'org.in', 'ac.in', 'gov.in', 'edu.in', 'res.in',
  'com.br', 'org.br', 'net.br', 'edu.br', 'gov.br',
  'com.mx', 'org.mx', 'edu.mx', 'gob.mx',
  'co.nz', 'net.nz', 'org.nz', 'ac.nz', 'govt.nz',
  'co.kr', 'or.kr', 'go.kr', 'ac.kr', 'ne.kr', 're.kr',
  'com.cn', 'org.cn', 'net.cn', 'edu.cn', 'gov.cn',
  'com.sg', 'org.sg', 'edu.sg', 'gov.sg',
  'com.tw', 'org.tw', 'net.tw', 'edu.tw', 'gov.tw',
  'com.hk', 'org.hk', 'edu.hk', 'gov.hk',
  'com.mo', 'org.mo', 'edu.mo', 'gov.mo',
  'co.za', 'org.za', 'edu.za', 'net.za', 'ac.za', 'gov.za',
  'com.tr', 'org.tr', 'net.tr', 'edu.tr', 'gov.tr',
  'com.ar', 'org.ar', 'net.ar', 'edu.ar', 'gob.ar',
  'com.co', 'org.co', 'net.co', 'edu.co', 'gov.co',
  'com.pe', 'org.pe', 'net.pe', 'edu.pe', 'gob.pe',
  'com.uy', 'org.uy', 'net.uy', 'edu.uy', 'gub.uy',
  'com.ec', 'org.ec', 'net.ec', 'edu.ec', 'gob.ec',
  'com.ve', 'org.ve', 'net.ve', 'edu.ve', 'gob.ve',
  'com.py', 'org.py', 'net.py', 'edu.py', 'gov.py',
  'com.bo', 'org.bo', 'net.bo', 'edu.bo', 'gob.bo',
  'co.cr', 'or.cr', 'ac.cr', 'go.cr',
  'com.do', 'org.do', 'net.do', 'edu.do', 'gob.do',
  'com.gt', 'org.gt', 'net.gt', 'edu.gt', 'gob.gt',
  'com.pa', 'org.pa', 'net.pa', 'edu.pa', 'gob.pa',
  'com.sv', 'org.sv', 'edu.sv', 'gob.sv',
  'com.ni', 'org.ni', 'edu.ni', 'gob.ni',
  'com.hn', 'org.hn', 'edu.hn', 'gob.hn',
  'com.ua', 'org.ua', 'net.ua',
  'com.pl', 'net.pl', 'org.pl',
  'com.es', 'nom.es', 'org.es',
  'com.pt', 'org.pt', 'com.gr', 'org.gr', 'com.ro', 'org.ro', 'com.ru', 'org.ru',
  'com.cy', 'org.cy', 'ac.cy', 'gov.cy',
  'com.mt', 'org.mt', 'edu.mt', 'gov.mt',
  'com.vn', 'org.vn', 'net.vn', 'edu.vn', 'gov.vn',
  'com.my', 'org.my', 'net.my', 'edu.my', 'gov.my',
  'com.ph', 'org.ph', 'net.ph', 'edu.ph', 'gov.ph',
  'co.th', 'ac.th', 'or.th', 'go.th', 'in.th',
  'co.id', 'or.id', 'ac.id', 'go.id',
  'com.bd', 'org.bd', 'net.bd', 'edu.bd', 'ac.bd', 'gov.bd',
  'com.pk', 'org.pk', 'edu.pk', 'gov.pk',
  'com.np', 'org.np', 'net.np', 'edu.np', 'gov.np',
  'com.lk', 'org.lk', 'edu.lk', 'ac.lk', 'gov.lk',
  'com.mm', 'org.mm', 'edu.mm', 'gov.mm',
  'com.kh', 'org.kh', 'edu.kh', 'gov.kh',
  'com.la', 'org.la', 'edu.la', 'gov.la',
  'com.bn', 'org.bn', 'edu.bn', 'gov.bn',
  'com.fj', 'org.fj', 'ac.fj', 'gov.fj',
  'co.il', 'org.il', 'ac.il', 'gov.il',
  'com.eg', 'org.eg', 'net.eg', 'edu.eg', 'gov.eg',
  'com.sa', 'org.sa', 'net.sa', 'edu.sa', 'gov.sa',
  'com.ae', 'org.ae', 'net.ae', 'ac.ae', 'gov.ae',
  'com.qa', 'org.qa', 'net.qa', 'edu.qa', 'gov.qa',
  'com.kw', 'org.kw', 'net.kw', 'edu.kw', 'gov.kw',
  'com.bh', 'org.bh', 'edu.bh', 'gov.bh',
  'com.om', 'org.om', 'edu.om', 'gov.om',
  'com.jo', 'org.jo', 'edu.jo', 'gov.jo',
  'com.lb', 'org.lb', 'edu.lb', 'gov.lb',
  'com.ng', 'org.ng', 'net.ng', 'edu.ng', 'gov.ng',
  'com.gh', 'org.gh', 'edu.gh', 'gov.gh',
  'co.ke', 'or.ke', 'ac.ke', 'go.ke', 'ne.ke',
  'co.tz', 'or.tz', 'ac.tz', 'go.tz',
  'co.ug', 'or.ug', 'ac.ug', 'go.ug',
  'co.zw', 'org.zw', 'ac.zw', 'gov.zw',
  'co.bw', 'org.bw', 'ac.bw', 'gov.bw',
  'co.mz', 'com.na', 'org.na', 'edu.na', 'gov.na',
  'com.et', 'org.et', 'net.et', 'edu.et', 'gov.et',
  // Shared multi-tenant web & cloud hosting suffixes
  'github.io', 'gitlab.io', 'bitbucket.io', 'codeberg.page', 'sourceforge.io',
  'netlify.app', 'vercel.app', 'vercel.sh', 'pages.dev', 'workers.dev', 'r2.dev',
  'web.app', 'firebaseapp.com', 'appspot.com', 'run.app', 'cloudfunctions.net',
  'herokuapp.com', 'fly.dev', 'onrender.com', 'deno.dev', 'glitch.me',
  'replit.app', 'repl.co', 'surge.sh', 'azurewebsites.net', 'googleusercontent.com',
  'blogspot.com', 'wordpress.com', 'substack.com', 'medium.com', 'tumblr.com',
  'notion.site', 'readthedocs.io', 'wixsite.com', 'webflow.io', 'myshopify.com',
  'carrd.co', 'ghost.io', 'cloudfront.net', 'digitaloceanspaces.com'
]);

const MULTI_TENANT_CLOUD_ENDINGS = [
  '.amazonaws.com',
  '.storage.googleapis.com',
  '.blob.core.windows.net',
  '.s3.amazonaws.com'
];

const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/**
 * Computes a collision-safe site domain key (handling IP addresses, regional cloud
 * bucket hosts like *.s3.us-east-1.amazonaws.com, and multi-part public/private suffixes).
 * @param {string} hostname
 * @returns {string}
 */
export function getRegisteredDomain(hostname) {
  if (!hostname) return '';
  if (IPV4_RE.test(hostname) || hostname.includes(':') || hostname === 'localhost') {
    return hostname;
  }
  for (const ending of MULTI_TENANT_CLOUD_ENDINGS) {
    if (hostname.endsWith(ending)) {
      return hostname;
    }
  }
  const parts = hostname.split('.').filter(Boolean);
  if (parts.length <= 2) return hostname;

  const lastTwo = parts.slice(-2).join('.');
  if (MULTI_PART_SUFFIXES.has(lastTwo)) {
    return parts.slice(-3).join('.');
  }
  return lastTwo;
}

/**
 * Removes a Text Fragment directive (`#:~:text=…`, or the `:~:…` tail of `#section:~:text=…`).
 * Chromium hides the directive from `location.href` but keeps it in the tab URL, so every URL
 * that is compared or saved must be normalized the same way. Fragments without `:~:` are untouched.
 * @param {string} rawUrl
 * @returns {string}
 */
export function stripFragmentDirective(rawUrl) {
  const url = String(rawUrl || '');
  const hashIdx = url.indexOf('#');
  if (hashIdx === -1) return url;
  const fragment = url.slice(hashIdx + 1);
  const directiveIdx = fragment.indexOf(':~:');
  if (directiveIdx === -1) return url;
  const keptFragment = fragment.slice(0, directiveIdx);
  return keptFragment ? `${url.slice(0, hashIdx)}#${keptFragment}` : url.slice(0, hashIdx);
}

/**
 * Safely parses a URL and extracts normalized hostname, site domain, path tokens, and loose URL key.
 * @param {string} rawUrl
 */
export function parseUrlMeta(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const hostname = u.hostname.toLowerCase().replace(/^www\./, '');
    const registeredDomain = getRegisteredDomain(hostname);

    const isHttpScheme = u.protocol === 'http:' || u.protocol === 'https:';
    let pathSegments = [];
    if (isHttpScheme) {
      let decodedPath = u.pathname.slice(0, 512);
      try {
        decodedPath = decodeURIComponent(decodedPath).slice(0, 512);
      } catch {
        // Keep raw pathname if percent-encoding is malformed
      }

      pathSegments = decodedPath
        .split(/[\/_\-.]+/)
        .map((s) => s.trim().toLowerCase())
        .filter((s) => s.length >= 2 && s.length <= 48 && !/^\d+$/.test(s))
        .slice(0, 16);
    }

    const cleanPath = u.pathname.replace(/\/+$/, '') || '/';
    const portPart = u.port ? `:${u.port}` : '';
    const nearKey = `${u.protocol}//${hostname}${portPart}${cleanPath}`;

    return {
      protocol: u.protocol,
      hostname,
      registeredDomain,
      pathSegments,
      nearKey
    };
  } catch {
    return {
      protocol: '',
      hostname: '',
      registeredDomain: '',
      pathSegments: [],
      nearKey: String(rawUrl || '').trim()
    };
  }
}

/**
 * Iteratively flattens a chrome.bookmarks.getTree() array into structured folders
 * and writable loose root bookmarks. Safe on deeply nested trees, localized root names,
 * synced vs local duplicate root titles, and managed/read-only folders.
 *
 * @param {Array<object>} treeNodes
 */
export function flattenBookmarkTree(treeNodes) {
  const folders = [];
  const looseBookmarks = [];

  // Count duplicate top-level root titles (e.g. account + local Bookmarks Bar) to disambiguate
  const topLevelNodes = [];
  for (const root of treeNodes || []) {
    if (!root) continue;
    const isSyntheticRoot = root.id === '0' || !root.title;
    if (isSyntheticRoot) {
      for (const child of root.children || []) {
        if (child && !child.url) topLevelNodes.push(child);
      }
    } else if (!root.url) {
      topLevelNodes.push(root);
    }
  }

  const rootTitleCounts = new Map();
  for (const node of topLevelNodes) {
    const key = (node.title || '').trim().toLowerCase();
    rootTitleCounts.set(key, (rootTitleCounts.get(key) || 0) + 1);
  }

  // Iterative DFS stack preserving document order
  const stack = [];
  for (let i = (treeNodes || []).length - 1; i >= 0; i--) {
    const root = treeNodes[i];
    if (root) {
      const isSynthetic = root.id === '0' || !root.title;
      stack.push({
        node: root,
        ancestorNames: [],
        depth: 0,
        parentManaged: false,
        isRootContainer: !isSynthetic
      });
    }
  }

  let defaultRootId = null;
  let firstWritableRootId = null;

  while (stack.length > 0) {
    const { node, ancestorNames, depth, parentManaged, isRootContainer: frameIsRoot } = stack.pop();
    if (!node || node.url) continue;

    const isSyntheticRoot = node.id === '0' || (depth === 0 && !node.title);
    const isManaged = Boolean(
      parentManaged || node.unmodifiable === 'managed' || node.folderType === 'managed'
    );
    const isRootContainer = !isSyntheticRoot && Boolean(frameIsRoot);

    let displayTitle = node.title || 'Untitled Folder';
    if (isRootContainer) {
      const titleKey = displayTitle.trim().toLowerCase();
      if ((rootTitleCounts.get(titleKey) || 0) > 1 && typeof node.syncing === 'boolean') {
        displayTitle = `${displayTitle} (${node.syncing ? 'Synced' : 'Local'})`;
      }
    }

    const currentNames = isSyntheticRoot
      ? ancestorNames
      : [...ancestorNames, displayTitle];

    const directBookmarks = [];
    const childFolders = [];

    for (const child of node.children || []) {
      if (!child) continue;
      if (child.url) {
        const meta = parseUrlMeta(child.url);
        const rawTitle = (child.title || '').trim();
        directBookmarks.push({
          id: String(child.id),
          parentId: String(node.id),
          title: rawTitle,
          displayTitle: rawTitle || meta.hostname || 'Untitled bookmark',
          url: child.url,
          hostname: meta.hostname,
          registeredDomain: meta.registeredDomain,
          pathSegments: meta.pathSegments,
          nearKey: meta.nearKey,
          dateAdded: child.dateAdded || 0,
          writable: !isManaged && child.unmodifiable !== 'managed'
        });
      } else {
        childFolders.push(child);
      }
    }

    if (!isSyntheticRoot) {
      const folderId = String(node.id);
      const writable = !isManaged;

      if (isRootContainer && writable) {
        if (!firstWritableRootId) firstWritableRootId = folderId;
        if (!defaultRootId && node.folderType === 'bookmarks-bar') {
          defaultRootId = folderId;
        }
      }

      const lastModified = directBookmarks.reduce(
        (max, b) => Math.max(max, b.dateAdded || 0),
        node.dateGroupModified || node.dateAdded || 0
      );

      folders.push({
        id: folderId,
        title: displayTitle,
        rawTitle: String(node.title || ''),
        parentId: String(node.parentId || '0'),
        folderType: node.folderType || null,
        depth: Math.max(0, currentNames.length - 1),
        path: currentNames.join(' / '),
        pathSegments: currentNames,
        isRootContainer,
        writable,
        unmodifiable: isManaged,
        bookmarks: directBookmarks,
        directBookmarkCount: directBookmarks.length,
        lastModified
      });

      if (isRootContainer && writable) {
        for (const bm of directBookmarks) {
          if (bm.writable) {
            looseBookmarks.push({
              ...bm,
              parentTitle: displayTitle
            });
          }
        }
      }
    }

    // Push child folders in reverse so popping visits them in natural tree order
    for (let i = childFolders.length - 1; i >= 0; i--) {
      stack.push({
        node: childFolders[i],
        ancestorNames: currentNames,
        depth: depth + 1,
        parentManaged: isManaged,
        isRootContainer: isSyntheticRoot
      });
    }
  }

  const resolvedDefaultRootId =
    defaultRootId ||
    firstWritableRootId ||
    folders.find((f) => f.writable)?.id ||
    folders[0]?.id ||
    '1';

  return { folders, looseBookmarks, defaultRootId: resolvedDefaultRootId };
}

/**
 * Finds ONLY exact serialized URL matches (safe for Edit / Remove / duplicate detection).
 * Never collapses distinct hash routes, query params, or ports into the same match.
 *
 * @param {Array<object>} folders
 * @param {string} url
 * @returns {Array<{ bookmark: object, folder: object }>}
 */
export function findExactBookmarks(folders, url) {
  if (!url) return [];
  const matches = [];
  for (const folder of folders) {
    for (const bm of folder.bookmarks) {
      if (bm.url === url) {
        matches.push({ bookmark: bm, folder });
      }
    }
  }
  return matches;
}

/**
 * Finds non-exact near-match bookmarks (same origin + path ignoring trailing slash, query, or fragment)
 * strictly for read-only informational hints—never for Edit/Remove mutation.
 *
 * @param {Array<object>} folders
 * @param {string} url
 * @returns {Array<{ bookmark: object, folder: object }>}
 */
export function findNearBookmarks(folders, url) {
  if (!url) return [];
  const targetMeta = parseUrlMeta(url);
  if (!targetMeta.nearKey) return [];

  const near = [];
  for (const folder of folders) {
    for (const bm of folder.bookmarks) {
      if (bm.url !== url && bm.nearKey === targetMeta.nearKey) {
        near.push({ bookmark: bm, folder });
      }
    }
  }
  return near;
}

/**
 * Finds the primary exact bookmark matching the current tab URL.
 * @param {Array<object>} folders
 * @param {string} url
 */
export function findExistingBookmark(folders, url) {
  const exact = findExactBookmarks(folders, url);
  return exact.length > 0 ? exact[0] : null;
}

/**
 * Multi-token case-insensitive filter across folder title and full path.
 * @param {Array<object>} folders
 * @param {string} query
 */
export function filterFolders(folders, query) {
  const trimmed = String(query || '').trim().toLowerCase();
  if (!trimmed) return folders;
  const terms = trimmed.split(/\s+/).filter(Boolean);
  return folders.filter((f) => {
    const haystack = `${f.title} ${f.path}`.toLowerCase();
    return terms.every((t) => haystack.includes(t));
  });
}

/**
 * Checks if a sibling folder with the same name already exists under parentId.
 * @param {Array<object>} folders
 * @param {string} parentId
 * @param {string} name
 */
export function findDuplicateChildFolder(folders, parentId, name) {
  const normalized = String(name || '').trim().toLowerCase();
  if (!normalized) return null;
  return (
    folders.find(
      (f) =>
        String(f.parentId) === String(parentId) &&
        String(f.rawTitle ?? f.title ?? '').trim().toLowerCase() === normalized
    ) || null
  );
}
