export const SITE = {
  name: '开源课程库',
  shortName: 'OpenCourses',
  tagline: '精选 GitHub 开源数字教材',
  description:
    '精选 GitHub 优质开源技术教程，零数据库静态托管，提供纯净沉浸阅读、护眼暗色主题与全站章节检索。',
  githubRepo: import.meta.env.PUBLIC_GITHUB_REPO || 'sunshu/logic-courses',
  // 页面设计灵感与致敬来源（仅在页脚与 README 注明，不挂名品牌）
  inspiredByName: '逻辑帧（Logic Frame）',
  inspiredByUrl: 'https://www.logamee.com/',
  // 投稿功能预留配置（当前版本专注于课程库，暂不展示入口）
  turnstileSiteKey: import.meta.env.PUBLIC_TURNSTILE_SITE_KEY || '',
} as const;
