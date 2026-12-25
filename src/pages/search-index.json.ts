import type { APIRoute } from 'astro';
import { getCategoryLabel, loadCatalog } from '../lib/courses';

export const prerender = true;

export const GET: APIRoute = () => {
  const catalog = loadCatalog();

  const courses = catalog.courses.map((course) => ({
    type: 'course',
    slug: course.slug,
    title: course.title,
    description: course.description,
    category: course.category,
    categoryLabel: getCategoryLabel(course.category),
    level: course.level || '入门',
    tags: course.tags || [],
    author: course.author || course.source.repo.split('/')[0],
    chapterCount: course.chapters.length,
    totalMinutes: course.totalMinutes,
    url: `/course/${course.slug}/`,
  }));

  const chapters = catalog.courses.flatMap((course) =>
    course.chapters.map((ch) => ({
      type: 'chapter',
      courseSlug: course.slug,
      courseTitle: course.title,
      category: course.category,
      categoryLabel: getCategoryLabel(course.category),
      chapterId: ch.id,
      order: ch.order,
      section: ch.section,
      title: ch.title,
      headings: ch.headings.map((h) => h.text).join(' '),
      excerpt: ch.excerpt,
      searchText: ch.searchText,
      readingMinutes: ch.readingMinutes,
      url: `/course/${course.slug}/${ch.id}/`,
    })),
  );

  return new Response(JSON.stringify({ courses, chapters }), {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
    },
  });
};
