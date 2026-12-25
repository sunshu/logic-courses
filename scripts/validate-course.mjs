#!/usr/bin/env node
/**
 * 校验 courses/*.json 课程清单的格式与安全性。
 * 用法：
 *   node scripts/validate-course.mjs                     # 校验全部课程
 *   node scripts/validate-course.mjs courses/foo.json    # 校验指定文件
 *   node scripts/validate-course.mjs --remote            # 额外联网检查 GitHub 仓库与 Commit 是否存在
 */
import fs from 'node:fs/promises';
import path from 'node:path';

const ROOT = process.cwd();
const COURSES_DIR = path.join(ROOT, 'courses');
const RESERVED_FILES = new Set(['_schema.json', 'categories.json']);

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const VALID_LEVELS = new Set(['入门', '进阶', '实战']);
const VALID_TONES = new Set([
  'blue',
  'crimson',
  'ochre',
  'taupe',
  'teal',
  'charcoal',
  'navy',
  'indigo',
  'slate',
  'amber',
]);

function githubHeaders() {
  const headers = {
    'User-Agent': 'logic-courses-validator',
    Accept: 'application/vnd.github+json',
  };
  if (process.env.GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  }
  return headers;
}

function assertCleanPath(p, fieldName, errors) {
  if (!p) return;
  if (p.includes('..') || p.startsWith('/') || p.includes('\\')) {
    errors.push(`${fieldName} 不能包含 ".."、反斜杠或以 "/" 开头`);
  }
}

async function loadCategories() {
  const raw = await fs.readFile(path.join(COURSES_DIR, 'categories.json'), 'utf8');
  const list = JSON.parse(raw);
  return new Set(list.map((c) => c.id).filter((id) => id !== 'all'));
}

async function validateManifestFile(filePath, validCategories, checkRemote) {
  const errors = [];
  const baseName = path.basename(filePath);

  let data;
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    data = JSON.parse(raw);
  } catch (err) {
    return [`JSON 解析失败：${err.message}`];
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return ['顶层必须为 JSON 对象'];
  }

  if (typeof data.slug !== 'string' || !SLUG_RE.test(data.slug)) {
    errors.push('slug 必须为小写字母、数字和短横线组合（例如 happy-llm）');
  } else if (`${data.slug}.json` !== baseName) {
    errors.push(`文件名 (${baseName}) 必须与 slug (${data.slug}.json) 一致`);
  }

  if (typeof data.title !== 'string' || data.title.trim().length < 2 || data.title.length > 80) {
    errors.push('title 长度需在 2~80 字符之间');
  }

  if (
    typeof data.description !== 'string' ||
    data.description.trim().length < 8 ||
    data.description.length > 300
  ) {
    errors.push('description 长度需在 8~300 字符之间');
  }

  if (typeof data.category !== 'string' || !validCategories.has(data.category)) {
    errors.push(`category 无效，可选值：${[...validCategories].join(', ')}`);
  }

  if (data.level !== undefined && !VALID_LEVELS.has(data.level)) {
    errors.push('level 可选值为：入门 / 进阶 / 实战');
  }

  if (data.coverTone !== undefined && !VALID_TONES.has(data.coverTone)) {
    errors.push('coverTone 可选值为：blue / teal / slate / indigo / amber');
  }

  if (data.tags !== undefined) {
    if (!Array.isArray(data.tags) || data.tags.length > 6) {
      errors.push('tags 必须为数组且最多 6 个标签');
    } else if (data.tags.some((t) => typeof t !== 'string' || !t.trim() || t.length > 24)) {
      errors.push('tags 中的每个标签需为 1~24 字符字符串');
    }
  }

  if (typeof data.submittedAt !== 'string' || !DATE_RE.test(data.submittedAt)) {
    errors.push('submittedAt 必须为 YYYY-MM-DD 格式');
  }

  const src = data.source;
  if (!src || typeof src !== 'object') {
    errors.push('缺少 source 对象');
  } else {
    if (typeof src.repo !== 'string' || !REPO_RE.test(src.repo)) {
      errors.push('source.repo 必须为 owner/repo 格式');
    }
    if (typeof src.commit !== 'string' || !SHA_RE.test(src.commit)) {
      errors.push('source.commit 必须为 40 位小写十六进制 Git Commit SHA（用于锁定安全快照）');
    }
    assertCleanPath(src.rootPath, 'source.rootPath', errors);
    assertCleanPath(src.entryFile, 'source.entryFile', errors);
    if (
      src.maxChapters !== undefined &&
      (!Number.isInteger(src.maxChapters) || src.maxChapters < 1 || src.maxChapters > 120)
    ) {
      errors.push('source.maxChapters 必须为 1~120 的整数');
    }
  }

  if (checkRemote && errors.length === 0) {
    const repoRes = await fetch(`https://api.github.com/repos/${src.repo}`, {
      headers: githubHeaders(),
    });
    if (!repoRes.ok) {
      errors.push(`源 GitHub 仓库不可访问 (${src.repo}, HTTP ${repoRes.status})`);
    } else {
      const repoInfo = await repoRes.json();
      if (repoInfo.private) {
        errors.push(`源仓库 ${src.repo} 为私有仓库，无法公开同步`);
      }
      const commitRes = await fetch(
        `https://api.github.com/repos/${src.repo}/commits/${src.commit}`,
        { headers: githubHeaders() },
      );
      if (!commitRes.ok) {
        errors.push(`锁定的 commit (${src.commit}) 在 ${src.repo} 中不存在 (HTTP ${commitRes.status})`);
      }
    }
  }

  return errors;
}

async function main() {
  const args = process.argv.slice(2);
  const checkRemote = args.includes('--remote');
  const explicitFiles = args.filter((a) => !a.startsWith('--'));

  const validCategories = await loadCategories();

  let files = explicitFiles.map((f) => path.resolve(ROOT, f));
  if (files.length === 0) {
    const entries = await fs.readdir(COURSES_DIR);
    files = entries
      .filter((f) => f.endsWith('.json') && !RESERVED_FILES.has(f))
      .sort()
      .map((f) => path.join(COURSES_DIR, f));
  }

  if (files.length === 0) {
    console.log('未发现课程清单文件。');
    return;
  }

  let hasError = false;
  const seenSlugs = new Set();

  for (const filePath of files) {
    const rel = path.relative(ROOT, filePath);
    const errors = await validateManifestFile(filePath, validCategories, checkRemote);
    const slug = path.basename(filePath, '.json');
    if (seenSlugs.has(slug)) {
      errors.push(`重复的课程 slug: ${slug}`);
    }
    seenSlugs.add(slug);

    if (errors.length > 0) {
      hasError = true;
      console.error(`✖ ${rel}`);
      for (const e of errors) console.error(`  - ${e}`);
    } else {
      console.log(`✔ ${rel}`);
    }
  }

  if (hasError) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
