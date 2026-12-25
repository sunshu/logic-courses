# LogicCourses · 开源数字教材平台

> **声明与致谢**：本项目的界面风格与阅读体验仿照并致敬 **[逻辑帧（Logic Frame）](https://www.logamee.com/)**，仅用于开源学习交流，与逻辑帧官方无任何隶属关系。  
> **逻辑帧官方网站**：https://www.logamee.com/
>
> 本站采用零数据库、纯 GitOps 架构：所有教材内容均源自公开的 GitHub 开源仓库并锁定 Commit 安全快照，版权归原仓库作者所有；部署于 Cloudflare Pages，支持全站章节检索、桌面/手机沉浸式护眼阅读，以及「AI 初审 → 管理员人工终审」社区开放投稿闭环。

## 核心特性

- **零数据库存储**：所有课程索引以「一课一 JSON」存放在 `courses/` 目录中，构建时按锁定 `commit` 快照静态编译，访问纯走 Cloudflare CDN。
- **逻辑帧沉浸阅读体验**：学术深蓝 `#264783` 视觉体系 + 白天纸张 / 柔和深灰 / 暖调炭黑 / 护眼暗绿 4 套主题 + 阅读宽度与字号调节 + 本地进度记忆。
- **全站即时搜索（`⌘K` / `/`）**：构建期生成静态全文索引 `/search-index.json`，支持检索课程名、标签、章节标题与正文片段。
- **防黄赌毒双层审核闭环**：
  1. 社区用户在 `/submit/` 提交仓库（Cloudflare Turnstile 防刷）→ Cloudflare Pages Function 自动锁定最新 Commit SHA 并发起 PR。
  2. GitHub Actions（`.github/workflows/ai-review.yml`）自动扫描正文、外链与非 GitHub 图床，调用 AI 大模型完成初审并评论打标，高危内容自动拦截关闭。
  3. 管理员通过 Cloudflare Pages Preview 预览实际页面，在 GitHub 网页或手机 App 一键 **Merge** 即自动上线。

---

## 本地运行

```bash
npm install
npm run dev
```

首次运行会自动执行 `scripts/sync-courses.mjs` 从 GitHub 拉取锁定快照并缓存在 `.cache/courses-data.json`（不入 Git）。

---

## Cloudflare Pages 部署指南（无需向任何人透露账号或密钥）

1. **推送到你的 GitHub 仓库**（建议先在 `src/site.config.ts` 中把 `githubRepo` 改为你的 `owner/repo`）。
2. **连接 Cloudflare Pages**：
   - 登录 Cloudflare 控制台 → **Workers & Pages** → **Create** → **Pages** → **Connect to Git**，选择你的仓库。
   - **Build command**：`npm run build`
   - **Build output directory**：`dist`
   - **Node version**：在环境变量里添加 `NODE_VERSION = 22`
3. **绑定你的域名**：
   - 在该 Pages 项目的 **Custom domains** 中填入你托管在 Cloudflare 的域名（如 `learn.yourdomain.com`），Cloudflare 会自动配置 DNS 与 HTTPS。
4. **配置在线投稿所需的 4 个环境变量**（Pages 项目 → **Settings → Environment variables**）：
   - `GITHUB_REPO`（普通变量）：你的 `owner/repo`
   - `GH_SUBMIT_TOKEN`（Secret 加密）：在 GitHub 生成仅限本仓库 `Contents: Read & Write` + `Pull requests: Read & Write` 的 Fine-grained PAT
   - `PUBLIC_TURNSTILE_SITE_KEY`（普通变量，可选）：Cloudflare Turnstile 免费验证码 Site Key
   - `TURNSTILE_SECRET_KEY`（Secret 加密，可选）：对应 Turnstile Secret Key
   - （可选）`GITHUB_TOKEN`（Secret 加密）：提高构建期拉取源仓库时的 GitHub API 限流上限
5. **配置 AI 初审密钥**（GitHub 仓库 → **Settings → Secrets and variables → Actions**）：
   - `AI_API_KEY`：你的大模型 API Key（兼容 OpenAI Chat Completions，如 OpenAI / DeepSeek / Gemini OpenAI 兼容端点）
   - `AI_API_BASE_URL`（可选，默认 `https://api.openai.com/v1`）
   - `AI_MODEL`（可选，默认 `gpt-4o-mini`）
