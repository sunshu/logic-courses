import fs from 'node:fs';
import path from 'node:path';

export interface CourseHeading {
  depth: number;
  text: string;
}

export interface CourseChapter {
  id: string;
  order: number;
  title: string;
  section: string;
  repoPath: string;
  githubUrl: string;
  readingMinutes: number;
  excerpt: string;
  searchText: string;
  headings: CourseHeading[];
  markdown: string;
}

export interface CourseSource {
  repo: string;
  branch?: string;
  commit: string;
  rootPath?: string;
  entryFile?: string;
  maxChapters?: number;
}

export interface CourseItem {
  slug: string;
  title: string;
  subtitle?: string;
  description: string;
  category: string;
  level?: '入门' | '进阶' | '实战';
  tags?: string[];
  license?: string;
  author?: string;
  coverTone?:
    | 'blue'
    | 'crimson'
    | 'ochre'
    | 'taupe'
    | 'teal'
    | 'charcoal'
    | 'navy'
    | 'indigo'
    | 'slate'
    | 'amber';
  source: CourseSource;
  submittedBy?: string;
  submittedAt: string;
  chapters: CourseChapter[];
  totalMinutes: number;
  syncedAt: string;
}

export interface CategoryItem {
  id: string;
  label: string;
}

export interface SyncedCatalog {
  generatedAt: string;
  categories: CategoryItem[];
  courses: CourseItem[];
}

let memoizedCatalog: SyncedCatalog | null = null;

export function loadCatalog(): SyncedCatalog {
  if (memoizedCatalog) return memoizedCatalog;

  const cachePath = path.resolve(process.cwd(), '.cache/courses-data.json');
  if (!fs.existsSync(cachePath)) {
    throw new Error(
      '未找到 .cache/courses-data.json，请先运行 `npm run sync` 从 GitHub 同步课程数据。',
    );
  }

  const raw = fs.readFileSync(cachePath, 'utf8');
  memoizedCatalog = JSON.parse(raw) as SyncedCatalog;
  return memoizedCatalog;
}

export function getCourseBySlug(slug: string): CourseItem | undefined {
  return loadCatalog().courses.find((c) => c.slug === slug);
}

export function getCategoryLabel(categoryId: string): string {
  const found = loadCatalog().categories.find((c) => c.id === categoryId);
  return found ? found.label : categoryId;
}

export interface SectionGroup {
  name: string;
  chapters: CourseChapter[];
}

export function groupChaptersBySection(chapters: CourseChapter[]): SectionGroup[] {
  const groups: SectionGroup[] = [];
  for (const ch of chapters) {
    const last = groups[groups.length - 1];
    if (last && last.name === ch.section) {
      last.chapters.push(ch);
    } else {
      groups.push({ name: ch.section, chapters: [ch] });
    }
  }
  return groups;
}
