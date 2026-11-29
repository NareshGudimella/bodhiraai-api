import { Controller, Get, Inject } from '@nestjs/common';
import { asc, isNull } from 'drizzle-orm';
import { Roles } from '../common/decorators/auth.decorators';
import { ok } from '../common/http/api-response';
import { Role } from '../common/roles';
import { DB, type Db } from '../db/db';
import { blog_posts, pages } from '../db/schema';

/** Search engines cut titles and descriptions near these lengths. */
export const SEO_TITLE_MAX = 60;
export const SEO_DESCRIPTION_MAX = 160;

/**
 * not in legacy (2026-11-28, docs/roles-contract.md): the SEO overview. Read only:
 * pages and posts with a missing or too long meta title or description, a missing
 * OG image, noindex (pages) or a meta title another page or post also uses.
 */
@Controller('cms/seo')
@Roles(Role.SuperAdmin, Role.CmsManager, Role.Seo)
export class CmsSeoController {
  constructor(@Inject(DB) private readonly db: Db) {}

  @Get('overview')
  async overview() {
    const [pageRows, postRows] = await Promise.all([
      this.db.query.pages.findMany({
        where: isNull(pages.deleted_at),
        orderBy: [asc(pages.name), asc(pages.id)],
        columns: {
          id: true,
          slug: true,
          name: true,
          status: true,
          meta_title: true,
          meta_description: true,
          og_image: true,
          noindex: true,
        },
      }),
      this.db.query.blog_posts.findMany({
        where: isNull(blog_posts.deleted_at),
        orderBy: [asc(blog_posts.title), asc(blog_posts.id)],
        columns: {
          id: true,
          slug: true,
          title: true,
          status: true,
          meta_title: true,
          meta_description: true,
          og_image: true,
        },
      }),
    ]);
    const rows = [
      ...pageRows.map((p) => ({
        type: 'page' as const,
        id: p.id,
        slug: p.slug,
        title: p.name,
        status: p.status,
        meta_title: p.meta_title,
        meta_description: p.meta_description,
        og_image: p.og_image,
        noindex: p.noindex,
      })),
      ...postRows.map((p) => ({
        type: 'post' as const,
        id: p.id,
        slug: p.slug,
        title: p.title,
        status: p.status,
        meta_title: p.meta_title,
        meta_description: p.meta_description,
        og_image: p.og_image,
        noindex: false,
      })),
    ];
    const key = (t: string | null) => (t ?? '').trim().toLowerCase();
    const titleUses = new Map<string, number>();
    for (const r of rows)
      if (key(r.meta_title))
        titleUses.set(
          key(r.meta_title),
          (titleUses.get(key(r.meta_title)) ?? 0) + 1,
        );

    const byIssue: Record<string, number> = {};
    const items = rows.flatMap((r) => {
      const issues: string[] = [];
      const title = (r.meta_title ?? '').trim();
      const desc = (r.meta_description ?? '').trim();
      if (!title) issues.push('missing_meta_title');
      else if ([...title].length > SEO_TITLE_MAX)
        issues.push('meta_title_too_long');
      if (!desc) issues.push('missing_meta_description');
      else if ([...desc].length > SEO_DESCRIPTION_MAX)
        issues.push('meta_description_too_long');
      if (!(r.og_image ?? '').trim()) issues.push('missing_og_image');
      if (r.noindex) issues.push('noindex');
      if (title && (titleUses.get(key(title)) ?? 0) > 1)
        issues.push('duplicate_meta_title');
      for (const i of issues) byIssue[i] = (byIssue[i] ?? 0) + 1;
      if (!issues.length) return [];
      return [
        {
          type: r.type,
          id: r.id,
          slug: r.slug,
          title: r.title,
          status: r.status,
          meta_title: r.meta_title,
          issues,
        },
      ];
    });
    return ok({
      counts: {
        pages: pageRows.length,
        posts: postRows.length,
        with_issues: items.length,
        by_issue: byIssue,
      },
      limits: { title: SEO_TITLE_MAX, description: SEO_DESCRIPTION_MAX },
      items,
    });
  }
}
