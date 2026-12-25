import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import remarkRehype from 'remark-rehype';
import rehypeSlug from 'rehype-slug';
import rehypeKatex from 'rehype-katex';
import rehypeShiki from '@shikijs/rehype';
import rehypeStringify from 'rehype-stringify';

export interface RenderedMarkdown {
  html: string;
  toc: Array<{ depth: number; id: string; text: string }>;
}

function rehypeCollectToc(toc: Array<{ depth: number; id: string; text: string }>) {
  return () => {
    const extractText = (node: any): string => {
      if (!node) return '';
      if (node.type === 'text') return node.value || '';
      if (Array.isArray(node.children)) return node.children.map(extractText).join('');
      return '';
    };

    const walk = (node: any) => {
      if (!node) return;
      if (node.type === 'element' && (node.tagName === 'h2' || node.tagName === 'h3')) {
        const id = node.properties?.id;
        const text = extractText(node).trim();
        if (id && text) {
          toc.push({
            depth: node.tagName === 'h2' ? 2 : 3,
            id: String(id),
            text,
          });
        }
      }
      if (node.type === 'element' && node.tagName === 'a') {
        const href = String(node.properties?.href || '');
        if (/^https?:\/\//i.test(href)) {
          node.properties.target = '_blank';
          node.properties.rel = 'noopener noreferrer nofollow';
        }
      }
      if (node.type === 'element' && node.tagName === 'img') {
        node.properties.loading = 'lazy';
        node.properties.decoding = 'async';
      }
      if (Array.isArray(node.children)) {
        for (const child of node.children) walk(child);
      }
    };

    return (tree: any) => walk(tree);
  };
}

let cachedProcessorFactory:
  | ((toc: Array<{ depth: number; id: string; text: string }>) => any)
  | null = null;

function createProcessor(toc: Array<{ depth: number; id: string; text: string }>) {
  return unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkMath)
    // 安全关键：allowDangerousHtml 默认关闭，彻底防止 UGC Markdown 中的原生 HTML/XSS 注入
    .use(remarkRehype, { allowDangerousHtml: false })
    .use(rehypeSlug)
    .use(rehypeKatex, { strict: false, throwOnError: false })
    .use(rehypeShiki, {
      themes: {
        light: 'github-light',
        dark: 'github-dark-dimmed',
      },
      fallbackLanguage: 'text',
    })
    .use(rehypeCollectToc(toc))
    .use(rehypeStringify);
}

export async function renderSafeMarkdown(markdown: string): Promise<RenderedMarkdown> {
  const toc: Array<{ depth: number; id: string; text: string }> = [];
  const processor = (cachedProcessorFactory || createProcessor)(toc);
  const file = await processor.process(markdown);
  return {
    html: String(file),
    toc,
  };
}
