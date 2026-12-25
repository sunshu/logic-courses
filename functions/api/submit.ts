/**
 * Cloudflare Pages Function: POST /api/submit
 * 无状态零数据库投稿接口：
 * 1. 校验 Cloudflare Turnstile 验证码（防刷）
 * 2. 解析并校验源 GitHub 仓库及最新 Commit SHA（锁定快照防篡改）
 * 3. 在目标仓库自动建分支、写入 courses/<slug>.json 并创建 Pull Request
 *    -> 自动触发 GitHub Actions AI 初审 -> 管理员在 GitHub 人工终审 Merge 上线
 */

interface Env {
  GITHUB_REPO?: string;
  GH_SUBMIT_TOKEN?: string;
  TURNSTILE_SECRET_KEY?: string;
}

interface SubmitPayload {
  repoUrl?: string;
  branch?: string;
  rootPath?: string;
  title?: string;
  description?: string;
  category?: string;
  level?: string;
  tags?: string[] | string;
  submittedBy?: string;
  turnstileToken?: string;
}

const VALID_CATEGORIES = new Set(['ai', 'frontend', 'backend', 'systems', 'tools', 'general']);
const VALID_LEVELS = new Set(['入门', '进阶', '实战']);

function jsonResponse(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function parseGithubRepo(input: string): string | null {
  const trimmed = input.trim().replace(/\.git$/, '').replace(/\/+$/, '');
  const urlMatch = trimmed.match(/^https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:\/.*)?$/i);
  if (urlMatch) return urlMatch[1];
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(trimmed)) return trimmed;
  return null;
}

function toSlug(repoFullName: string): string {
  const repoName = repoFullName.split('/')[1] || repoFullName;
  const cleaned = repoName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned.length >= 2 ? cleaned : `course-${Date.now().toString(36)}`;
}

function toBase64Utf8(str: string): string {
  const bytes = new TextEncoder().encode(str);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

async function verifyTurnstile(secret: string, token: string, ip: string | null): Promise<boolean> {
  const formData = new FormData();
  formData.append('secret', secret);
  formData.append('response', token);
  if (ip) formData.append('remoteip', ip);

  const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    body: formData,
  });
  if (!res.ok) return false;
  const data = (await res.json()) as { success?: boolean };
  return Boolean(data.success);
}

async function ghRequest(
  path: string,
  token: string,
  options: RequestInit = {},
): Promise<Response> {
  return fetch(`https://api.github.com${path}`, {
    ...options,
    headers: {
      'User-Agent': 'logic-courses-submit-worker',
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
}

export const onRequestPost = async (context: { request: Request; env: Env }) => {
  const { request, env } = context;

  let body: SubmitPayload;
  try {
    body = (await request.json()) as SubmitPayload;
  } catch {
    return jsonResponse({ ok: false, error: '请求格式错误，需提交 JSON。' }, 400);
  }

  // 1. 校验 Cloudflare Turnstile 验证码
  if (env.TURNSTILE_SECRET_KEY) {
    if (!body.turnstileToken) {
      return jsonResponse({ ok: false, error: '请先完成人机验证后再提交。' }, 400);
    }
    const clientIp = request.headers.get('CF-Connecting-IP');
    const passed = await verifyTurnstile(env.TURNSTILE_SECRET_KEY, body.turnstileToken, clientIp);
    if (!passed) {
      return jsonResponse({ ok: false, error: '人机验证未通过，请刷新后重试。' }, 403);
    }
  }

  // 2. 校验基础表单字段
  const sourceRepo = parseGithubRepo(body.repoUrl || '');
  if (!sourceRepo) {
    return jsonResponse({ ok: false, error: '请输入有效的 GitHub 仓库地址（如 https://github.com/owner/repo）。' }, 400);
  }

  const title = (body.title || '').trim();
  const description = (body.description || '').trim();
  const category = (body.category || 'ai').trim();
  const level = VALID_LEVELS.has(body.level || '') ? (body.level as string) : '入门';
  const rootPath = (body.rootPath || '').trim().replace(/^\/+|\/+$/g, '');
  const submittedBy = (body.submittedBy || '社区学习者').trim().slice(0, 40) || '社区学习者';

  if (title.length < 2 || title.length > 80) {
    return jsonResponse({ ok: false, error: '课程标题长度需在 2~80 字之间。' }, 400);
  }
  if (description.length < 8 || description.length > 300) {
    return jsonResponse({ ok: false, error: '课程简介长度需在 8~300 字之间。' }, 400);
  }
  if (!VALID_CATEGORIES.has(category)) {
    return jsonResponse({ ok: false, error: '无效的课程分类。' }, 400);
  }
  if (rootPath.includes('..') || rootPath.includes('\\')) {
    return jsonResponse({ ok: false, error: '文档目录路径不合法。' }, 400);
  }

  const rawTags = Array.isArray(body.tags)
    ? body.tags
    : typeof body.tags === 'string'
      ? body.tags.split(/[,，\s]+/)
      : [];
  const tags = [...new Set(rawTags.map((t) => t.trim()).filter(Boolean))].slice(0, 6);

  if (!env.GH_SUBMIT_TOKEN || !env.GITHUB_REPO) {
    return jsonResponse(
      {
        ok: false,
        error: '站点尚未在 Cloudflare Pages 后台配置 GH_SUBMIT_TOKEN 或 GITHUB_REPO，请先按 README 完成部署配置，或直接前往 GitHub 提交 PR。',
      },
      503,
    );
  }

  // 3. 校验源 GitHub 仓库公开可访问，并获取最新 Commit SHA 锁定快照
  const sourceInfoRes = await ghRequest(`/repos/${sourceRepo}`, env.GH_SUBMIT_TOKEN);
  if (!sourceInfoRes.ok) {
    return jsonResponse({ ok: false, error: `无法访问源仓库 ${sourceRepo}，请确认它是公开仓库。` }, 400);
  }
  const sourceInfo = (await sourceInfoRes.json()) as {
    private?: boolean;
    default_branch?: string;
    license?: { spdx_id?: string } | null;
    owner?: { login?: string };
  };
  if (sourceInfo.private) {
    return jsonResponse({ ok: false, error: '仅支持提交公开的 GitHub 仓库。' }, 400);
  }

  const targetBranch = (body.branch || sourceInfo.default_branch || 'main').trim();
  const commitRes = await ghRequest(
    `/repos/${sourceRepo}/commits/${encodeURIComponent(targetBranch)}`,
    env.GH_SUBMIT_TOKEN,
  );
  if (!commitRes.ok) {
    return jsonResponse(
      { ok: false, error: `无法读取源仓库分支 ${targetBranch} 的最新 Commit。` },
      400,
    );
  }
  const commitData = (await commitRes.json()) as { sha?: string };
  const commitSha = commitData.sha;
  if (!commitSha || !/^[0-9a-f]{40}$/.test(commitSha)) {
    return jsonResponse({ ok: false, error: '解析源仓库 Commit SHA 失败。' }, 500);
  }

  // 4. 组装课程清单并在本仓库创建分支 + 提交文件 + 发起 Pull Request
  const slug = toSlug(sourceRepo);
  const manifestPath = `courses/${slug}.json`;
  const targetRepo = env.GITHUB_REPO;

  // 检查是否已存在同名课程
  const existsRes = await ghRequest(`/repos/${targetRepo}/contents/${manifestPath}`, env.GH_SUBMIT_TOKEN);
  if (existsRes.ok) {
    return jsonResponse({ ok: false, error: `课程标识 "${slug}" 已存在，请勿重复提交。` }, 409);
  }

  const targetRepoRes = await ghRequest(`/repos/${targetRepo}`, env.GH_SUBMIT_TOKEN);
  if (!targetRepoRes.ok) {
    return jsonResponse({ ok: false, error: '服务端目标仓库配置异常，请联系管理员。' }, 500);
  }
  const targetRepoInfo = (await targetRepoRes.json()) as { default_branch?: string };
  const baseBranch = targetRepoInfo.default_branch || 'main';

  const baseRefRes = await ghRequest(
    `/repos/${targetRepo}/git/ref/heads/${encodeURIComponent(baseBranch)}`,
    env.GH_SUBMIT_TOKEN,
  );
  if (!baseRefRes.ok) {
    return jsonResponse({ ok: false, error: '无法读取主分支引用。' }, 500);
  }
  const baseRef = (await baseRefRes.json()) as { object: { sha: string } };

  const prBranch = `submit/${slug}-${Date.now().toString(36)}`;
  const createRefRes = await ghRequest(`/repos/${targetRepo}/git/refs`, env.GH_SUBMIT_TOKEN, {
    method: 'POST',
    body: JSON.stringify({
      ref: `refs/heads/${prBranch}`,
      sha: baseRef.object.sha,
    }),
  });
  if (!createRefRes.ok) {
    return jsonResponse({ ok: false, error: '创建投稿分支失败，请检查 Token 权限。' }, 500);
  }

  const today = new Date().toISOString().slice(0, 10);
  const manifest = {
    slug,
    title,
    description,
    category,
    level,
    tags,
    license: sourceInfo.license?.spdx_id && sourceInfo.license.spdx_id !== 'NOASSERTION'
      ? sourceInfo.license.spdx_id
      : 'Open Source',
    author: sourceInfo.owner?.login || sourceRepo.split('/')[0],
    coverTone: category === 'ai' ? 'blue' : category === 'frontend' ? 'teal' : 'slate',
    source: {
      repo: sourceRepo,
      branch: targetBranch,
      commit: commitSha,
      rootPath,
      maxChapters: 36,
    },
    submittedBy,
    submittedAt: today,
  };

  const putFileRes = await ghRequest(`/repos/${targetRepo}/contents/${manifestPath}`, env.GH_SUBMIT_TOKEN, {
    method: 'PUT',
    body: JSON.stringify({
      message: `feat(course): submit ${title} (${slug})`,
      content: toBase64Utf8(`${JSON.stringify(manifest, null, 2)}\n`),
      branch: prBranch,
    }),
  });
  if (!putFileRes.ok) {
    return jsonResponse({ ok: false, error: '写入课程清单文件失败。' }, 500);
  }

  const prBody = `## 社区在线课程投稿

- **课程标题**：${title}
- **源仓库**：https://github.com/${sourceRepo}
- **锁定快照**：\`${commitSha}\`（分支：\`${targetBranch}\`，目录：\`${rootPath || '/'}\`）
- **分类 / 难度**：\`${category}\` / ${level}
- **投稿人**：${submittedBy}

> 已自动提交至 **AI 内容安全初审**，初审通过后将进入管理员人工终审队列。`;

  const prRes = await ghRequest(`/repos/${targetRepo}/pulls`, env.GH_SUBMIT_TOKEN, {
    method: 'POST',
    body: JSON.stringify({
      title: `[课程投稿] ${title}`,
      head: prBranch,
      base: baseBranch,
      body: prBody,
    }),
  });
  if (!prRes.ok) {
    return jsonResponse({ ok: false, error: '创建审核 Pull Request 失败。' }, 500);
  }
  const prData = (await prRes.json()) as { html_url: string; number: number };

  return jsonResponse({
    ok: true,
    slug,
    commit: commitSha,
    prNumber: prData.number,
    prUrl: prData.html_url,
    message: '投稿已进入 AI 安全初审队列，初审通过后由管理员终审上架！',
  });
};
