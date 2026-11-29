import { and, asc, eq } from 'drizzle-orm';
import type { Db } from '../db/db';
import { chapters, lessons } from '../db/schema';
import { chapterMissing, lessonMissing } from './readiness';

/**
 * not in legacy (2026-11-29): "publish when ready". A lesson or chapter whose editor
 * asked to publish it before it was complete waits as a draft with
 * `publish_when_ready`; these publish it the moment nothing is missing (after a
 * save, or when the video worker finishes). Both are idempotent.
 */
export async function publishLessonIfReady(
  db: Pick<Db, 'query' | 'update'>,
  lessonId: bigint,
) {
  const l = await db.query.lessons.findFirst({
    where: eq(lessons.id, lessonId),
  });
  if (!l || !l.publish_when_ready || l.is_published || lessonMissing(l).length)
    return false;
  await db
    .update(lessons)
    .set({
      is_published: true,
      publish_when_ready: false,
      updated_at: new Date(),
    })
    .where(and(eq(lessons.id, l.id), eq(lessons.publish_when_ready, true)));
  await publishChapterIfReady(db, l.chapter_id);
  return true;
}

export async function publishChapterIfReady(
  db: Pick<Db, 'query' | 'update'>,
  chapterId: bigint,
) {
  const c = await db.query.chapters.findFirst({
    where: eq(chapters.id, chapterId),
  });
  if (!c || !c.publish_when_ready || c.is_published) return false;
  const rows = await db.query.lessons.findMany({
    where: eq(lessons.chapter_id, c.id),
    columns: { is_published: true },
    orderBy: [asc(lessons.id)],
  });
  if (chapterMissing(c, rows).length) return false;
  await db
    .update(chapters)
    .set({
      is_published: true,
      publish_when_ready: false,
      updated_at: new Date(),
    })
    .where(and(eq(chapters.id, c.id), eq(chapters.publish_when_ready, true)));
  return true;
}
