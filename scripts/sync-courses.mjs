#!/usr/bin/env node
/**
 * 构建前同步脚本：
 * 读取 courses/*.json 中锁定的 GitHub Commit 快照，拉取 Markdown 章节并生成本地构建缓存
 * .cache/courses-data.json（不提交进 Git）。
 *
 * 用法：
 *   node scripts/sync-courses.mjs           # 增量同步（已缓存相同 commit 直接复用）
 *   node scripts/sync-courses.mjs --force   # 强制重新拉取全部课程
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const ROOT = process.cwd();
const COURSES_DIR = path.join(ROOT, 'courses');
const CACHE_DIR = path.join(ROOT, '.cache');
const CACHE_FILE = path.join(CACHE_DIR, 'courses-data.json');
const RESERVED_FILES = new Set(['_schema.json', 'categories.json']);

const IGNORED_FILENAMES = new Set([
  '_sidebar.md',
  '_navbar.md',
  '_coverpage.md',
  'summary.md',
  'license.md',
  'contributing.md',
  'code_of_conduct.md',
  'changelog.md',
]);

function githubHeaders() {
  const headers = {
    'User-Agent': 'logic-courses-sync',
    Accept: 'application/vnd.github+json',
  };
  if (process.env.GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  }
  return headers;
}

function encodeRepoPath(repoPath) {
  return repoPath
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

function buildRawUrl(repo, commit, repoPath) {
  return `https://raw.githubusercontent.com/${repo}/${commit}/${encodeRepoPath(repoPath)}`;
}

async function fetchRawText(repo, commit, repoPath) {
  const url = buildRawUrl(repo, commit, repoPath);
  const res = await fetch(url, { headers: { 'User-Agent': 'logic-courses-sync' } });
  if (!res.ok) {
    throw new Error(`拉取文件失败 ${url} (HTTP ${res.status})`);
  }
  return res.text();
}

async function walkMarkdownFiles(dir, prefix = '') {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const results = [];
  for (const ent of entries) {
    const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      const nested = await walkMarkdownFiles(full, rel);
      results.push(...nested);
    } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.md')) {
      results.push(rel);
    }
  }
  return results;
}

/**
 * 通过 codeload.github.com 下载锁定 Commit 的 tar.gz 并仅解压 .md 文件（不消耗 api.github.com 限流）
 */
async function loadRepoMarkdownViaTarball(repo, commit) {
  const url = `https://codeload.github.com/${repo}/tar.gz/${commit}`;
  const res = await fetch(url, { headers: { 'User-Agent': 'logic-courses-sync' } });
  if (!res.ok) {
    throw new Error(`下载快照归档失败 ${url} (HTTP ${res.status})`);
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-sync-'));
  const tarPath = path.join(tmpDir, 'repo.tar.gz');
  const extractDir = path.join(tmpDir, 'out');

  try {
    const buf = Buffer.from(await res.arrayBuffer());
    await fs.writeFile(tarPath, buf);
    await fs.mkdir(extractDir, { recursive: true });

    // 仅解压 .md/.MD 文件，跳过大图和二进制文件，兼顾速度与体积
    await execFileAsync('tar', [
      '-xzf',
      tarPath,
      '-C',
      extractDir,
      '--strip-components=1',
      '--wildcards',
      '--ignore-case',
      '*.md',
    ]).catch(async () => {
      // 某些 tar 版本不支持 --wildcards/--ignore-case，回退全量解压
      await execFileAsync('tar', ['-xzf', tarPath, '-C', extractDir, '--strip-components=1']);
    });

    const mdPaths = await walkMarkdownFiles(extractDir);
    const fileMap = new Map();
    for (const rel of mdPaths) {
      const text = await fs.readFile(path.join(extractDir, rel), 'utf8');
      fileMap.set(rel, text);
    }
    return {
      allPaths: mdPaths,
      readText: async (repoPath) => {
        if (fileMap.has(repoPath)) return fileMap.get(repoPath);
        return fetchRawText(repo, commit, repoPath);
      },
    };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * 优先使用带 Token 的 GitHub Tree API；若无 Token 或遇到 403/429 限流，自动切换 codeload 快照归档
 */
async function loadRepoSnapshot(repo, commit) {
  if (process.env.GITHUB_TOKEN) {
    const url = `https://api.github.com/repos/${repo}/git/trees/${commit}?recursive=1`;
    const res = await fetch(url, { headers: githubHeaders() });
    if (res.ok) {
      const data = await res.json();
      const allPaths = (data.tree || []).filter((item) => item.type === 'blob').map((item) => item.path);
      return {
        allPaths,
        readText: (repoPath) => fetchRawText(repo, commit, repoPath),
      };
    }
    if (res.status !== 403 && res.status !== 429) {
      throw new Error(`读取 GitHub 目录树失败 ${repo}@${commit} (HTTP ${res.status})`);
    }
  }
  return loadRepoMarkdownViaTarball(repo, commit);
}

/**
 * 尝试从 _sidebar.md 或 SUMMARY.md 解析作者编排的章节顺序与标题
 */
async function parseSidebarOrder(readText, rootPath, allRepoPaths, mdPaths) {
  const candidates = [];
  if (rootPath) {
    candidates.push(`${rootPath}/_sidebar.md`, `${rootPath}/SUMMARY.md`);
  }
  candidates.push('_sidebar.md', 'SUMMARY.md');

  const allSet = new Set(allRepoPaths);
  const mdSet = new Set(mdPaths);
  const sidebarPath = candidates.find((p) => allSet.has(p));
  if (!sidebarPath) return [];

  try {
    const content = await readText(sidebarPath);
    const sidebarDir = path.posix.dirname(sidebarPath);
    const ordered = [];
    const linkRe = /\[([^\]]+)\]\(([^)]+\.md(?:#[^)]*)?)\)/gi;
    let match;
    while ((match = linkRe.exec(content)) !== null) {
      const title = match[1].replace(/\*\*|__|`/g, '').trim();
      let href = match[2].split('#')[0].trim();
      if (/^https?:\/\//i.test(href)) continue;
      try {
        href = decodeURIComponent(href);
      } catch {
        // keep original href
      }
      const cleanHref = href.replace(/^\/+/, '');
      const resolved = href.startsWith('/')
        ? cleanHref
        : path.posix.normalize(sidebarDir === '.' ? cleanHref : path.posix.join(sidebarDir, cleanHref));
      if (mdSet.has(resolved) && !ordered.some((o) => o.path === resolved)) {
        ordered.push({ path: resolved, title });
      }
    }
    return ordered;
  } catch {
    return [];
  }
}

function naturalCompare(a, b) {
  return a.localeCompare(b, 'zh-CN', { numeric: true, sensitivity: 'base' });
}

function isPriorityEntry(filePath, rootPrefix, entryFile) {
  const rel = rootPrefix && filePath.startsWith(rootPrefix) ? filePath.slice(rootPrefix.length) : filePath;
  if (entryFile && (rel === entryFile || filePath.endsWith(entryFile))) return 0;
  // 仅对根目录级入口文件置顶，子目录中的 readme 归属各章节排序
  if (!rel.includes('/')) {
    const base = path.posix.basename(rel).toLowerCase();
    if (base === 'readme.md') return 1;
    if (base.includes('前言') || base.includes('导言') || base.includes('简介') || base.includes('intro')) {
      return 2;
    }
    if (base.includes('环境') || base.includes('准备') || base.includes('setup')) return 3;
  }
  return 10;
}

/**
 * 将 Markdown 中的相对图片与安全的 HTML <img> 标签统一转为锁定 Commit 的 Markdown 图片语法
 * （确保在关闭 allowDangerousHtml 防 XSS 的前提下仍能完整展示教材插图）
 */
function rewriteRelativeAssets(markdown, repo, branch, commit, chapterRepoPath) {
  const dir = path.posix.dirname(chapterRepoPath);
  const rawBranchPrefix = `https://raw.githubusercontent.com/${repo}/${branch || 'main'}/`;
  const rawCommitPrefix = `https://raw.githubusercontent.com/${repo}/${commit}/`;

  const resolveAssetUrl = (rawUrl) => {
    const trimmed = rawUrl.trim();
    if (!trimmed || /^(data:|mailto:|#)/i.test(trimmed)) {
      return rawUrl;
    }
    // 将指向同一仓库分支的 raw 链接也锁定到本次审核 Commit 快照
    if (trimmed.startsWith(rawBranchPrefix)) {
      return rawCommitPrefix + trimmed.slice(rawBranchPrefix.length);
    }
    if (/^https?:\/\//i.test(trimmed)) {
      return trimmed;
    }
    let decoded = trimmed;
    try {
      decoded = decodeURIComponent(trimmed);
    } catch {
      // ignore
    }
    const normalized = decoded.startsWith('/')
      ? decoded.replace(/^\/+/, '')
      : path.posix.normalize(dir === '.' ? decoded : path.posix.join(dir, decoded));
    return buildRawUrl(repo, commit, normalized);
  };

  // 1. 将常见 HTML <img src="..." alt="..."> 转为纯 Markdown 图片，同时清理外层居中 div
  let out = markdown.replace(/<img\b([^>]*?)\/?>/gi, (full, attrs) => {
    const srcMatch = attrs.match(/\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i);
    if (!srcMatch) return '';
    const src = srcMatch[1] || srcMatch[2] || srcMatch[3] || '';
    const altMatch = attrs.match(/\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    const alt = (altMatch?.[1] || altMatch?.[2] || '').replace(/[\[\]]/g, '').trim();
    return `\n\n![${alt}](${resolveAssetUrl(src)})\n\n`;
  });

  // 2. 转换简单的居中图注 <p>图...</p> 为斜体 Markdown 图注
  out = out.replace(/<p[^>]*>\s*(图[\s\S]{1,80}?)\s*<\/p>/gi, (_, caption) => `\n*${caption.trim()}*\n`);

  // 3. 改写标准 Markdown 图片语法 ![alt](url "title")
  out = out.replace(
    /!\[([^\]]*)\]\(([^)\s]+)([^)]*)\)/g,
    (full, alt, url, rest) => `![${alt}](${resolveAssetUrl(url)}${rest})`,
  );

  return out;
}

function extractTitle(markdown, fallbackPath, sidebarTitle) {
  if (sidebarTitle && sidebarTitle.length >= 2) return sidebarTitle;
  const h1 = markdown.match(/^\s*#\s+(.+)$/m);
  if (h1) {
    return h1[1]
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/[*_`~]/g, '')
      .trim();
  }
  const base = path.posix.basename(fallbackPath, '.md');
  if (base.toLowerCase() === 'readme') {
    const parent = path.posix.basename(path.posix.dirname(fallbackPath));
    return parent && parent !== '.' ? parent : '课程导览';
  }
  return base;
}

function extractHeadings(markdown) {
  const headings = [];
  const lines = markdown.split('\n');
  let inCodeFence = false;
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) continue;
    const m = line.match(/^(#{2,3})\s+(.+)$/);
    if (m) {
      const depth = m[1].length;
      const text = m[2]
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .replace(/[*_`~]/g, '')
        .replace(/\s+#+\s*$/, '')
        .trim();
      if (text) {
        headings.push({ depth, text });
      }
    }
  }
  return headings;
}

function extractPlainText(markdown) {
  return markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_~>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function estimateReadingMinutes(plainText) {
  const cjk = (plainText.match(/[\u4e00-\u9fff]/g) || []).length;
  const words = (plainText.replace(/[\u4e00-\u9fff]/g, ' ').match(/[A-Za-z0-9_]+/g) || []).length;
  return Math.max(1, Math.round(cjk / 380 + words / 220));
}

function extractSectionName(relPath) {
  const parts = relPath.split('/');
  if (parts.length <= 1) return '正文目录';
  const folder = parts[0];
  if (/^c\d+$/i.test(folder)) return `第 ${folder.slice(1)} 章`;
  if (/^chapter\s*(\d+)$/i.test(folder)) {
    const num = folder.match(/\d+/)?.[0];
    return `第 ${num} 章`;
  }
  return folder;
}

async function runPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let idx = 0;
  async function next() {
    while (idx < items.length) {
      const current = idx++;
      results[current] = await worker(items[current], current);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => next()));
  return results;
}

async function syncSingleCourse(manifest, cachedCourse, force) {
  const { repo, commit, rootPath = '', entryFile = '', maxChapters = 40 } = manifest.source;
  const cleanRoot = rootPath.replace(/^\/+|\/+$/g, '');

  const cacheKey = JSON.stringify({
    repo,
    commit,
    rootPath: cleanRoot,
    entryFile,
    maxChapters,
    includePatterns: manifest.source.includePatterns || [],
    excludePatterns: manifest.source.excludePatterns || [],
  });

  if (!force && cachedCourse && cachedCourse._cacheKey === cacheKey && cachedCourse.chapters?.length > 0) {
    console.log(`  ↺ 复用缓存：${manifest.slug} (${cachedCourse.chapters.length} 节, ${commit.slice(0, 7)})`);
    return {
      ...manifest,
      _cacheKey: cacheKey,
      chapters: cachedCourse.chapters,
      totalMinutes: cachedCourse.totalMinutes,
      syncedAt: cachedCourse.syncedAt,
    };
  }

  console.log(`  ↓ 同步课程：${manifest.slug} <- ${repo}@${commit.slice(0, 7)}`);
  const { allPaths, readText } = await loadRepoSnapshot(repo, commit);

  const rootPrefix = cleanRoot ? `${cleanRoot}/` : '';
  const includePatterns = manifest.source.includePatterns || [];
  const excludePatterns = manifest.source.excludePatterns || [];

  const mdPaths = allPaths.filter((p) => {
    if (!p.toLowerCase().endsWith('.md')) return false;
    if (rootPrefix && !p.startsWith(rootPrefix)) return false;
    const base = path.posix.basename(p).toLowerCase();
    if (IGNORED_FILENAMES.has(base)) return false;
    if (p.includes('node_modules/') || p.includes('bower_components/')) return false;
    const rel = rootPrefix ? p.slice(rootPrefix.length) : p;
    if (includePatterns.length > 0 && !includePatterns.some((pat) => rel.startsWith(pat))) {
      return false;
    }
    if (excludePatterns.some((pat) => rel.includes(pat))) {
      return false;
    }
    return true;
  });

  const sidebarItems = await parseSidebarOrder(readText, cleanRoot, allPaths, mdPaths);
  const sidebarMap = new Map(sidebarItems.map((item, idx) => [item.path, { idx, title: item.title }]));

  const sortedPaths = [...mdPaths].sort((a, b) => {
    const sa = sidebarMap.get(a);
    const sb = sidebarMap.get(b);
    if (sa && sb) return sa.idx - sb.idx;
    if (sa) return -1;
    if (sb) return 1;
    const pa = isPriorityEntry(a, rootPrefix, entryFile);
    const pb = isPriorityEntry(b, rootPrefix, entryFile);
    if (pa !== pb) return pa - pb;
    return naturalCompare(a, b);
  });

  const selectedPaths = sortedPaths.slice(0, maxChapters);
  const chapterIdByPath = new Map(
    selectedPaths.map((p, idx) => [p, `ch-${String(idx + 1).padStart(2, '0')}`]),
  );

  const rewriteChapterLinks = (md, chapterRepoPath) => {
    const dir = path.posix.dirname(chapterRepoPath);
    return md.replace(/(?<!!)\[([^\]]+)\]\(([^)\s]+)\)/g, (full, label, rawHref) => {
      const trimmed = rawHref.trim();
      if (!trimmed || /^(https?:|mailto:|#|\/)/i.test(trimmed)) return full;
      const [pathPart, hashPart] = trimmed.split('#');
      let decoded = pathPart;
      try {
        decoded = decodeURIComponent(pathPart);
      } catch {
        // ignore
      }
      const resolved = decoded.startsWith('/')
        ? decoded.replace(/^\/+/, '')
        : path.posix.normalize(dir === '.' ? decoded : path.posix.join(dir, decoded));
      const suffix = hashPart ? `#${hashPart}` : '';
      const targetChapterId = chapterIdByPath.get(resolved);
      if (targetChapterId) {
        return `[${label}](/course/${manifest.slug}/${targetChapterId}/${suffix})`;
      }
      return `[${label}](https://github.com/${repo}/blob/${commit}/${encodeRepoPath(resolved)}${suffix})`;
    });
  };

  const chapters = await runPool(selectedPaths, 6, async (repoPath, index) => {
    const rawMd = await readText(repoPath);
    const withAssets = rewriteRelativeAssets(
      rawMd,
      repo,
      manifest.source.branch || 'main',
      commit,
      repoPath,
    );
    const markdown = rewriteChapterLinks(withAssets, repoPath);
    const sidebarTitle = sidebarMap.get(repoPath)?.title;
    const title = extractTitle(markdown, repoPath, sidebarTitle);
    const relPath = rootPrefix ? repoPath.slice(rootPrefix.length) : repoPath;
    const plainText = extractPlainText(markdown);
    const readingMinutes = estimateReadingMinutes(plainText);
    const headings = extractHeadings(markdown);

    return {
      id: `ch-${String(index + 1).padStart(2, '0')}`,
      order: index + 1,
      title,
      section: extractSectionName(relPath),
      repoPath,
      githubUrl: `https://github.com/${repo}/blob/${commit}/${encodeRepoPath(repoPath)}`,
      readingMinutes,
      excerpt: plainText.slice(0, 180),
      searchText: plainText.slice(0, 1200),
      headings,
      markdown,
    };
  });

  const totalMinutes = chapters.reduce((sum, ch) => sum + ch.readingMinutes, 0);

  return {
    ...manifest,
    _cacheKey: cacheKey,
    chapters,
    totalMinutes,
    syncedAt: new Date().toISOString(),
  };
}

async function main() {
  const force = process.argv.includes('--force');
  await fs.mkdir(CACHE_DIR, { recursive: true });

  let previousCache = { courses: [] };
  try {
    const raw = await fs.readFile(CACHE_FILE, 'utf8');
    previousCache = JSON.parse(raw);
  } catch {
    // no existing cache
  }
  const cacheBySlug = new Map((previousCache.courses || []).map((c) => [c.slug, c]));

  const entries = await fs.readdir(COURSES_DIR);
  const manifestFiles = entries
    .filter((f) => f.endsWith('.json') && !RESERVED_FILES.has(f))
    .sort();

  const categories = JSON.parse(
    await fs.readFile(path.join(COURSES_DIR, 'categories.json'), 'utf8'),
  );

  console.log(`正在同步 ${manifestFiles.length} 门 GitHub 开源课程...`);
  const courses = [];
  for (const file of manifestFiles) {
    const manifest = JSON.parse(await fs.readFile(path.join(COURSES_DIR, file), 'utf8'));
    const synced = await syncSingleCourse(manifest, cacheBySlug.get(manifest.slug), force);
    courses.push(synced);
  }

  const payload = {
    generatedAt: new Date().toISOString(),
    categories,
    courses,
  };

  await fs.writeFile(CACHE_FILE, JSON.stringify(payload, null, 2), 'utf8');
  console.log(`✔ 同步完成：共 ${courses.length} 门课程，已写入 .cache/courses-data.json`);
}

main().catch((err) => {
  console.error('同步失败：', err);
  process.exit(1);
});
