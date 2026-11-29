import { Controller, Get, Inject } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { Roles } from '../common/decorators/auth.decorators';
import { ok } from '../common/http/api-response';
import { iso8601 } from '../common/http/laravel';
import { RoleGroups } from '../common/roles';
import { DB, type Db } from '../db/db';
import { heavySlots, JobsService, logSafe } from '../jobs/jobs.service';
import { VIDEO_LIMITS } from '../video/hls-transcode';

/** The job's lesson id (the job data stores it as a string). */
const lessonOfJob = (data: Record<string, unknown>) =>
  typeof data.lesson === 'string' ? data.lesson : '';
const at = (ms: number | null) => (ms ? new Date(ms).toISOString() : null);

/**
 * not in legacy (2026-11-29): the panel's Video processing page. Lesson videos waiting,
 * transcoding, failed and done, from the job queue (when REDIS_URL is set) and from the
 * lessons themselves (always). Super admins and content managers (who upload them).
 */
@Controller('super/video-processing')
@Roles(...RoleGroups.content)
export class VideoProcessingController {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly jobs: JobsService,
  ) {}

  @Get()
  async show() {
    const concurrency = Number(process.env.WORKER_CONCURRENCY) || 5;
    let queueError: string | null = null;
    const jobList = await this.jobs
      .jobsNamed('video-transcode')
      .catch((e: unknown) => {
        queueError = logSafe(e);
        return null;
      });
    const workers = await this.jobs.workerCount();

    const { rows } = await this.db.execute<{
      id: string;
      title: string;
      status: string;
      chapter: string | null;
      subject: string | null;
      updated_at: Date | null;
    }>(sql`
      select l.id::text, l.title, l.video_status as status, c.title as chapter, s.name as subject, l.updated_at
        from lessons l
        left join chapters c on c.id = l.chapter_id
        left join subjects s on s.id = c.subject_id
       where l.video_status in ('processing', 'failed')
       order by l.updated_at desc nulls last, l.id desc
       limit 200`);
    const lessonIds = new Set(rows.map((r) => r.id));
    // Titles for jobs whose lesson has moved on (done, replaced) too.
    const jobLessonIds = [
      ...new Set(
        (jobList ?? [])
          .map((j) => lessonOfJob(j.data))
          .filter((id) => /^\d+$/.test(id) && !lessonIds.has(id)),
      ),
    ];
    const extra = jobLessonIds.length
      ? (
          await this.db.execute<{
            id: string;
            title: string;
            chapter: string | null;
            subject: string | null;
          }>(sql`
            select l.id::text, l.title, c.title as chapter, s.name as subject
              from lessons l
              left join chapters c on c.id = l.chapter_id
              left join subjects s on s.id = c.subject_id
             where l.id in (${sql.join(
               jobLessonIds.map((id) => sql`${BigInt(id)}`),
               sql`, `,
             )})`)
        ).rows
      : [];
    const lessonOf = new Map(
      [...rows, ...extra].map((l) => [
        l.id,
        {
          id: Number(l.id),
          title: l.title,
          chapter: l.chapter,
          subject: l.subject,
        },
      ]),
    );

    const jobs = (jobList ?? []).map((j) => {
      const lessonId = lessonOfJob(j.data);
      return {
        id: j.id,
        // delayed: its half of the worker's slots was busy (or it is waiting to retry).
        state: j.state,
        lesson:
          lessonOf.get(lessonId) ??
          (lessonId
            ? {
                id: Number(lessonId),
                title: null,
                chapter: null,
                subject: null,
              }
            : null),
        attempts_made: j.attempts_made,
        attempts: j.attempts,
        added_at: at(j.added_at),
        started_at: at(j.started_at),
        finished_at: at(j.finished_at),
        run_ms:
          j.started_at && j.finished_at ? j.finished_at - j.started_at : null,
        error: j.error,
      };
    });
    const count = (state: string) =>
      jobs.filter((j) => j.state === state).length;
    const done = jobs.filter((j) => j.state === 'completed' && j.run_ms);
    const dayAgo = Date.now() - 86_400_000;

    return ok({
      mode: process.env.REDIS_URL ? 'queue' : 'inline',
      queue_error: queueError,
      workers,
      slots: { concurrency, video: heavySlots(concurrency) },
      limits: {
        max_minutes: VIDEO_LIMITS.maxSeconds / 60,
        max_resolution: `${VIDEO_LIMITS.maxLongSide}×${VIDEO_LIMITS.maxShortSide}`,
      },
      summary: {
        lessons_processing: rows.filter((r) => r.status === 'processing')
          .length,
        lessons_failed: rows.filter((r) => r.status === 'failed').length,
        active: count('active'),
        waiting: count('waiting') + count('prioritized'),
        delayed: count('delayed'),
        failed: count('failed'),
        completed_24h: jobs.filter(
          (j) =>
            j.state === 'completed' &&
            j.finished_at &&
            Date.parse(j.finished_at) > dayAgo,
        ).length,
        avg_run_minutes: done.length
          ? Math.round(
              done.reduce((n, j) => n + (j.run_ms ?? 0), 0) /
                done.length /
                60_000,
            )
          : null,
      },
      jobs,
      lessons: rows.map((r) => ({
        ...lessonOf.get(r.id),
        status: r.status,
        updated_at: iso8601(r.updated_at ? new Date(r.updated_at) : null),
      })),
    });
  }
}
