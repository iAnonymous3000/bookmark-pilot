#!/usr/bin/env node
/**
 * Benchmarks the popup's built-in ranking pipeline on synthetic bookmark libraries.
 *
 * Every popup open starts a brand-new JavaScript realm, so nothing is ever "warm" in production.
 * To match that, each measurement runs in a FRESH Node process and times the first (cold) call of:
 *   flattenBookmarkTree → findExactBookmarks + findNearBookmarks → rankFoldersLocally
 *   → suggestLocalNewFolder + suggestLocalCleanTitle + detectLooseCluster
 * Browser API time (chrome.bookmarks.getTree, page extraction) is NOT included.
 *
 * Usage: node scripts/bench-ranking.mjs [--runs 7] [--sizes 2000,10000,30000]
 */
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const SRC_CORE = path.resolve(import.meta.dirname, '..', 'src', 'core');
const args = process.argv.slice(2);
const argValue = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

// Deterministic synthetic library: 12 topics, nested folders, varied titles, loose root links.
const TOPICS = {
  Dev: ['rust', 'tokio', 'axum', 'python', 'django', 'react', 'typescript', 'docker', 'kubernetes', 'postgres', 'graphql', 'testing', 'compiler', 'linux', 'git', 'api'],
  Design: ['typography', 'figma', 'color', 'palette', 'icons', 'layout', 'accessibility', 'animation', 'tailwind', 'grid', 'branding', 'logo'],
  Recipes: ['sourdough', 'pasta', 'curry', 'espresso', 'baking', 'dessert', 'noodles', 'salad', 'grill', 'soup', 'dumplings', 'brunch'],
  Travel: ['kyoto', 'tokyo', 'lisbon', 'flights', 'hotel', 'itinerary', 'rail', 'hiking', 'museum', 'beach', 'visa', 'ferry'],
  Finance: ['taxes', 'budget', 'mortgage', 'invoice', 'retirement', 'stocks', 'savings', 'insurance', 'payroll', 'receipts'],
  Health: ['running', 'yoga', 'sleep', 'nutrition', 'strength', 'mobility', 'marathon', 'cycling', 'swimming', 'meditation'],
  Reading: ['essay', 'newsletter', 'paper', 'novel', 'history', 'physics', 'philosophy', 'poetry', 'biography', 'science'],
  Media: ['podcast', 'playlist', 'album', 'documentary', 'series', 'film', 'trailer', 'concert', 'vinyl', 'soundtrack'],
  Work: ['roadmap', 'hiring', 'interview', 'meeting', 'okr', 'onboarding', 'standup', 'review', 'planning', 'retro'],
  Home: ['garden', 'furniture', 'lighting', 'kitchen', 'renovation', 'plants', 'cleaning', 'storage', 'paint', 'tools'],
  Shopping: ['laptop', 'camera', 'headphones', 'backpack', 'shoes', 'monitor', 'keyboard', 'jacket', 'watch', 'bike'],
  Learning: ['spanish', 'calculus', 'chess', 'guitar', 'drawing', 'statistics', 'japanese', 'writing', 'piano', 'economics']
};
const FILLER = ['guide', 'notes', 'tips', 'deep dive', 'overview', 'checklist', 'best of', 'tutorial', 'reference', 'how to', '2026', 'review'];

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function buildLibrary(size, seed) {
  const rand = rng(seed);
  const pick = (list) => list[Math.floor(rand() * list.length)];
  let id = 10;
  const topicNames = Object.keys(TOPICS);
  const folders = [];
  const bar = { id: '1', parentId: '0', title: 'Bookmarks Bar', folderType: 'bookmarks-bar', children: [] };
  const other = { id: '2', parentId: '0', title: 'Other Bookmarks', folderType: 'other', children: [] };
  const folderCount = Math.max(24, Math.round(size / 20));
  for (let f = 0; f < folderCount; f++) {
    const topic = topicNames[f % topicNames.length];
    const words = TOPICS[topic];
    const top = f < topicNames.length;
    const parent = top ? (f % 3 === 0 ? other : bar) : folders[Math.floor(rand() * folders.length)].node;
    const node = { id: String(id++), parentId: parent.id, title: top ? topic : `${pick(words)} ${pick(FILLER)}`, children: [] };
    parent.children.push(node);
    folders.push({ node, words });
  }
  for (let b = 0; b < size; b++) {
    const { node, words } = folders[Math.floor(rand() * folders.length)];
    const title = `${pick(words)} ${pick(words)} ${pick(FILLER)} ${b % 97}`;
    const host = `${pick(words)}${b % 40}.example.com`;
    node.children.push({ id: String(id++), parentId: node.id, title, url: `https://${host}/${pick(words)}/${b}` });
  }
  for (let l = 0; l < Math.round(size / 25); l++) {
    const words = TOPICS[pick(topicNames)];
    bar.children.push({ id: String(id++), parentId: '1', title: `${pick(words)} ${pick(words)} ${pick(FILLER)}`, url: `https://loose${l}.example.org/${pick(words)}` });
  }
  return [{ id: '0', title: '', children: [bar, other] }];
}

async function child(size, seed) {
  const { flattenBookmarkTree, findExactBookmarks, findNearBookmarks } = await import(pathToFileURL(path.join(SRC_CORE, 'bookmark-tree.js')).href);
  const ranker = await import(pathToFileURL(path.join(SRC_CORE, 'ranker.js')).href);
  const tree = buildLibrary(size, seed);
  const page = {
    url: 'https://docs.example.com/rust/tokio-axum-guide',
    title: 'Building async web services with Tokio and Axum — Rust guide',
    description: 'A practical guide to async Rust web services with tokio, axum, and tower middleware.',
    headings: ['Getting started', 'Routing with axum', 'Middleware with tower'],
    snippet: 'Axum is a web framework that focuses on ergonomics and modularity. '.repeat(8),
    siteName: 'Example Docs'
  };
  const t0 = performance.now();
  const flat = flattenBookmarkTree(tree);
  const t1 = performance.now();
  findExactBookmarks(flat.folders, page.url);
  findNearBookmarks(flat.folders, page.url);
  const t2 = performance.now();
  const tier1 = ranker.rankFoldersLocally(page, flat.folders, {});
  const t3 = performance.now();
  ranker.suggestLocalNewFolder(page, flat.folders, flat.defaultRootId, tier1);
  ranker.suggestLocalCleanTitle(page.title, page.url, page.siteName);
  ranker.detectLooseCluster(page, flat.looseBookmarks, flat.defaultRootId);
  const t4 = performance.now();
  process.stdout.write(JSON.stringify({
    flatten: t1 - t0, match: t2 - t1, rank: t3 - t2, extras: t4 - t3, total: t4 - t0, folders: flat.folders.length
  }));
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

async function main() {
  if (args.includes('--child')) {
    await child(Number(argValue('--size', 2000)), Number(argValue('--seed', 1)));
    return;
  }
  const runs = Number(argValue('--runs', 7));
  const sizes = argValue('--sizes', '2000,10000,30000').split(',').map(Number);
  console.log(`Cold ranking pipeline, ${runs} fresh processes per size · ${os.cpus()[0]?.model || 'unknown CPU'} · Node ${process.version}`);
  console.log('bookmarks  folders  flatten  match  rank  new-folder+title+cluster  total (median ms)');
  for (const size of sizes) {
    const samples = [];
    for (let r = 0; r < runs; r++) {
      const out = execFileSync(process.execPath, [import.meta.filename, '--child', '--size', String(size), '--seed', String(r + 1)], { encoding: 'utf8' });
      samples.push(JSON.parse(out));
    }
    const m = (k) => median(samples.map((s) => s[k])).toFixed(1).padStart(6);
    console.log(`${String(size).padStart(9)}  ${String(samples[0].folders).padStart(7)}  ${m('flatten')}  ${m('match')}  ${m('rank')}  ${m('extras').padStart(24)}  ${m('total')}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
