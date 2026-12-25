export const SITE = {
  name: '逻辑帧开源教材',
  shortName: 'LogicCourses',
  tagline: '面向开发者的开源交互式数字教材库',
  description:
    '界面风格仿照逻辑帧（logamee.com），内容全部源自 GitHub 开源仓库并锁定安全快照，支持全站章节搜索、沉浸式护眼阅读与社区开放投稿。',
  // 部署到你自己的仓库后，修改为你的 owner/repo
  githubRepo: import.meta.env.PUBLIC_GITHUB_REPO || 'sunshu/logic-courses',
  // 致敬与仿照来源
  inspiredByName: '逻辑帧（Logic Frame）',
  inspiredByUrl: 'https://www.logamee.com/',
  // 留空时默认不启用 Turnstile 前端组件（本地开发友好），上线填入 Cloudflare Turnstile Site Key
  turnstileSiteKey: import.meta.env.PUBLIC_TURNSTILE_SITE_KEY || '',
} as const;
