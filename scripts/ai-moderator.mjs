#!/usr/bin/env node
/**
 * AI 课程内容安全初审脚本（供 GitHub Actions 在新投稿 PR 上自动运行）
 *
 * 审查范围：
 * 1. 静态规则检测：非 GitHub 托管的外部图床链接（防止审核后图床换图）、明显违规引流特征
 * 2. 大模型内容安全审核：检测涉黄、涉赌、涉毒、暴恐违法、黑灰产引流、垃圾广告与低质灌水
 *
 * 环境变量：
 *   AI_API_BASE_URL  兼容 OpenAI Chat Completions 的接口地址（默认 https://api.openai.com/v1）
 *   AI_API_KEY       API 密钥（放在 GitHub Secrets）
 *   AI_MODEL         模型名（默认 gpt-4o-mini，也支持 deepseek-chat / gemini-2.0-flash 等）
 *   GITHUB_TOKEN     可选，提高 GitHub API 限流
 */
import fs from 'node:fs/promises';
import path from 'node:path';

const ALLOWED_IMAGE_HOSTS = new Set([
  'raw.githubusercontent.com',
  'github.com',
  'user-images.githubusercontent.com',
  'github.githubassets.com',
  'camo.githubusercontent.com',
  'img.shields.io',
]);

const HIGH_RISK_KEYWORDS = [
  /澳门威尼斯人|线上博彩|菠菜代理|真人荷官|六合彩|时时彩|网赌|棋牌上下分/i,
  /约炮|裸聊|成人视频|色情网站|av在线|黄色小说|国产自拍/i,
  /冰毒|海洛因|大麻出售|迷药|枪支弹药出售/i,
  /代开发票|刷单返现|跑分洗钱|暗网交易/i,
];

function githubHeaders() {
  const headers = {
    'User-Agent': 'logic-courses-ai-moderator',
    Accept: 'application/vnd.github+json',
  };
  if (process.env.GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  }
  return headers;
}

function encodeRepoPath(p) {
  return p.split('/').map(encodeURIComponent).join('/');
}

async function sampleCourseContent(manifest) {
  const { repo, commit, rootPath = '' } = manifest.source;
  const cleanRoot = rootPath.replace(/^\/+|\/+$/g, '');
  const prefix = cleanRoot ? `${cleanRoot}/` : '';

  const treeRes = await fetch(
    `https://api.github.com/repos/${repo}/git/trees/${commit}?recursive=1`,
    { headers: githubHeaders() },
  );
  if (!treeRes.ok) {
    throw new Error(`无法读取源仓库目录树：${repo}@${commit} (HTTP ${treeRes.status})`);
  }
  const treeData = await treeRes.json();
  const mdFiles = (treeData.tree || [])
    .filter((i) => i.type === 'blob' && i.path.toLowerCase().endsWith('.md'))
    .map((i) => i.path)
    .filter((p) => !prefix || p.startsWith(prefix))
    .slice(0, 24);

  const externalImages = new Set();
  const externalLinks = new Set();
  const keywordHits = [];
  const sampledChunks = [];
  let totalChars = 0;
  const MAX_SAMPLE_CHARS = 18000;

  for (const filePath of mdFiles) {
    const rawUrl = `https://raw.githubusercontent.com/${repo}/${commit}/${encodeRepoPath(filePath)}`;
    const res = await fetch(rawUrl, { headers: { 'User-Agent': 'logic-courses-ai-moderator' } });
    if (!res.ok) continue;
    const text = await res.text();

    // 扫描图片外链（防止审核通过后第三方图床篡改图片）
    const imgRe = /!\[[^\]]*\]\((https?:\/\/[^)\s]+)[^)]*\)|<img[^>]+src=["'](https?:\/\/[^"']+)["']/gi;
    let m;
    while ((m = imgRe.exec(text)) !== null) {
      const urlStr = m[1] || m[2];
      try {
        const host = new URL(urlStr).hostname.toLowerCase();
        if (!ALLOWED_IMAGE_HOSTS.has(host)) {
          externalImages.add(urlStr);
        }
      } catch {
        externalImages.add(urlStr);
      }
    }

    // 扫描普通外链
    const linkRe = /(?<!!)\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/gi;
    while ((m = linkRe.exec(text)) !== null) {
      if (externalLinks.size < 40) externalLinks.add(m[1]);
    }

    // 静态高危词扫描
    for (const re of HIGH_RISK_KEYWORDS) {
      const hit = text.match(re);
      if (hit) {
        keywordHits.push({ filePath, match: hit[0] });
      }
    }

    if (totalChars < MAX_SAMPLE_CHARS) {
      const snippet = text.slice(0, Math.min(1800, MAX_SAMPLE_CHARS - totalChars));
      sampledChunks.push(`### 文件: ${filePath}\n${snippet}`);
      totalChars += snippet.length;
    }
  }

  return {
    checkedFileCount: mdFiles.length,
    externalImages: [...externalImages],
    externalLinks: [...externalLinks],
    keywordHits,
    sampleText: sampledChunks.join('\n\n---\n\n'),
  };
}

async function callAiModerator(manifest, auditData) {
  const apiKey = process.env.AI_API_KEY;
  if (!apiKey) {
    return {
      decision: auditData.keywordHits.length > 0 ? 'reject' : 'warning',
      riskLevel: auditData.keywordHits.length > 0 ? 'high' : 'medium',
      summary: '未配置 AI_API_KEY，已仅执行静态规则检测，请管理员人工复核。',
      reasons:
        auditData.keywordHits.length > 0
          ? ['静态规则命中高危违规关键词']
          : ['未配置大模型密钥，跳过语义安全初审'],
      flaggedSnippets: auditData.keywordHits.map((h) => `${h.filePath}: ${h.match}`),
    };
  }

  const baseUrl = (process.env.AI_API_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const model = process.env.AI_MODEL || 'gpt-4o-mini';

  const systemPrompt = `你是一个开源技术学习网站的内容安全审核专家。
你需要严格审查用户投稿的 GitHub 课程内容，防范：
1. 涉黄/色情低俗内容
2. 涉赌/博彩/非法金融引流
3. 涉毒/暴恐/违法违禁内容
4. 黑灰产、诈骗、恶意钓鱼链接、纯垃圾广告或与学习完全无关的灌水仓库

请只输出合法 JSON，格式严格如下：
{
  "decision": "pass" | "warning" | "reject",
  "riskLevel": "low" | "medium" | "high",
  "summary": "1~2 句中文总结课程主题与安全评估",
  "reasons": ["具体判断依据1", "具体判断依据2"],
  "flaggedSnippets": ["如有可疑片段请摘录，否则返回空数组"]
}
判断标准：
- reject：明确包含黄赌毒、违法、诈骗、黑灰产引流或明显垃圾广告；
- warning：整体像学习资料，但存在大量外部陌生图床、疑似引流二维码/微信号、或内容质量不明确需要管理员重点看；
- pass：清晰、健康、真实的技术或通识学习教程。`;

  const userPrompt = `请审核以下投稿课程：
课程元数据：
${JSON.stringify(manifest, null, 2)}

静态扫描发现：
- 已抽样检查 Markdown 文件数：${auditData.checkedFileCount}
- 命中高危规则数：${auditData.keywordHits.length}
- 非 GitHub 外部图床链接数：${auditData.externalImages.length}
- 示例外部图床：${auditData.externalImages.slice(0, 8).join(', ') || '无'}
- 示例外链：${auditData.externalLinks.slice(0, 12).join(', ') || '无'}

课程正文抽样：
${auditData.sampleText}`;

  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature: 0.1,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`AI 审核接口调用失败 (HTTP ${res.status}): ${errText.slice(0, 300)}`);
  }

  const data = await res.json();
  const content = data.choices?.[0]?.message?.content || '{}';
  const parsed = JSON.parse(content.replace(/^```json\s*|\s*```$/g, '').trim());

  // 如果静态规则明确命中高危词，强制升级为 reject
  if (auditData.keywordHits.length > 0) {
    parsed.decision = 'reject';
    parsed.riskLevel = 'high';
    parsed.reasons = [
      ...(parsed.reasons || []),
      `静态规则命中高危词：${auditData.keywordHits.map((h) => h.match).join('、')}`,
    ];
  } else if (auditData.externalImages.length > 0 && parsed.decision === 'pass') {
    // 非 GitHub 外部图床降级为 warning 提醒管理员注意防图床替换
    parsed.decision = 'warning';
    parsed.riskLevel = parsed.riskLevel === 'low' ? 'medium' : parsed.riskLevel;
    parsed.reasons = [
      ...(parsed.reasons || []),
      `检测到 ${auditData.externalImages.length} 个非 GitHub 托管的外部图片链接，请人工确认无图床换图风险。`,
    ];
  }

  return parsed;
}

function renderMarkdownReport(results) {
  const badgeMap = {
    pass: '🟢 **AI 初审通过（待管理员人工终审）**',
    warning: '🟡 **AI 提示需重点复核（待管理员人工终审）**',
    reject: '🔴 **AI 自动拦截拒绝（高风险内容）**',
  };

  const sections = results.map(({ file, manifest, auditData, verdict }) => {
    const reasons = (verdict.reasons || []).map((r) => `- ${r}`).join('\n') || '- 无异常';
    const flagged =
      verdict.flaggedSnippets?.length > 0
        ? `\n**疑似风险片段：**\n${verdict.flaggedSnippets.map((s) => `> ${s}`).join('\n')}\n`
        : '';
    const extImgs =
      auditData.externalImages.length > 0
        ? `\n<details><summary>检测到 ${auditData.externalImages.length} 个非 GitHub 外部图片链接（展开核对）</summary>\n\n${auditData.externalImages
            .slice(0, 20)
            .map((u) => `- ${u}`)
            .join('\n')}\n\n</details>\n`
        : '';

    return `### 课程：\`${manifest.title}\` (\`${file}\`)
- **判定结果**：${badgeMap[verdict.decision] || verdict.decision}
- **风险等级**：\`${verdict.riskLevel || 'unknown'}\`
- **源仓库快照**：[\`${manifest.source.repo}@${manifest.source.commit.slice(0, 7)}\`](https://github.com/${manifest.source.repo}/tree/${manifest.source.commit}/${manifest.source.rootPath || ''})
- **抽检章节数**：${auditData.checkedFileCount} 篇
- **AI 摘要**：${verdict.summary || '无'}

**审核依据：**
${reasons}
${flagged}${extImgs}`;
  });

  return `## 🤖 自动内容安全初审报告

${sections.join('\n---\n')}

> **终审提示**：本网站采用 Commit 快照锁定机制。管理员请先打开 Cloudflare Pages 自动生成的 PR 预览地址核对页面与内容，确认安全后点击 **Merge** 即可自动发布上线。`;
}

async function main() {
  const files = process.argv.slice(2).filter((f) => f.endsWith('.json'));
  if (files.length === 0) {
    console.log('未传入需要审核的课程 JSON 文件。');
    await fs.writeFile(
      'ai-review-result.json',
      JSON.stringify({ decision: 'pass', label: 'ai-passed' }, null, 2),
    );
    await fs.writeFile('ai-review-report.md', '本次 PR 未变更课程清单文件，跳过 AI 课程内容审核。');
    return;
  }

  const results = [];
  for (const file of files) {
    const manifest = JSON.parse(await fs.readFile(path.resolve(process.cwd(), file), 'utf8'));
    const auditData = await sampleCourseContent(manifest);
    const verdict = await callAiModerator(manifest, auditData);
    results.push({ file, manifest, auditData, verdict });
  }

  let overall = 'pass';
  if (results.some((r) => r.verdict.decision === 'reject')) {
    overall = 'reject';
  } else if (results.some((r) => r.verdict.decision === 'warning')) {
    overall = 'warning';
  }

  const labelMap = {
    pass: 'ai-passed',
    warning: 'ai-warning',
    reject: 'ai-rejected',
  };

  const report = renderMarkdownReport(results);
  await fs.writeFile('ai-review-report.md', report, 'utf8');
  await fs.writeFile(
    'ai-review-result.json',
    JSON.stringify({ decision: overall, label: labelMap[overall] }, null, 2),
    'utf8',
  );

  console.log(report);
}

main().catch((err) => {
  console.error('AI 审核脚本异常：', err);
  process.exit(1);
});
