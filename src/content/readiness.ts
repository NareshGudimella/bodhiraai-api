/**
 * not in legacy (2026-11-29): what a lesson, chapter or quiz needs before it can be
 * published. Each function returns the missing items as sentences an editor can act
 * on; an empty list means ready. Shared by every write path (content API, video
 * worker) and shown on the web as a checklist.
 */

export const TEXT_MIN_WORDS = 50;

type LessonLike = {
  type: string;
  title?: string | null;
  content_url: string | null;
  content_body: string | null;
  thumbnail: string | null;
  duration_sec: number;
  video_status?: string | null;
  video_hls_path?: string | null;
};

const filled = (v: string | null | undefined) => !!v && v.trim() !== '';
/** not in legacy (2026-12-22): a file of the legacy app (/media/…, /cloud/…), never moved to the new one. */
const legacyFile = (v: string | null | undefined) =>
  !!v && /^\/(media|cloud)\//.test(v.trim());
export const wordCount = (s: string | null | undefined) =>
  s ? s.trim().split(/\s+/).filter(Boolean).length : 0;

export function lessonMissing(l: LessonLike): string[] {
  const out: string[] = [];
  if (!filled(l.title ?? 'x')) out.push('Add a title');
  if (l.type === 'video') {
    if (l.video_status === 'processing')
      out.push('Wait for the video to finish processing');
    else if (l.video_status === 'failed')
      out.push('Upload the video again (processing failed)');
    else if (!filled(l.video_hls_path) && !filled(l.content_url))
      out.push('Upload a video or add a video link');
    else if (!filled(l.video_hls_path) && legacyFile(l.content_url))
      out.push("Upload the video again (the old website's file wasn't moved)");
    if (l.video_status !== 'processing' && !(l.duration_sec > 0))
      out.push('Set the video length');
    if (!filled(l.thumbnail)) out.push('Add a thumbnail');
  } else if (l.type === 'pdf') {
    if (!filled(l.content_url)) out.push('Upload the PDF or add a link');
    else if (legacyFile(l.content_url))
      out.push("Upload the PDF again (the old website's file wasn't moved)");
  } else if (wordCount(l.content_body) < TEXT_MIN_WORDS) {
    out.push(`Write at least ${TEXT_MIN_WORDS} words of lesson text`);
  }
  return out;
}

export function chapterMissing(
  c: { title: string; description: string | null },
  lessons: { is_published: boolean }[],
): string[] {
  const out: string[] = [];
  if (!filled(c.title)) out.push('Add a title');
  if (!filled(c.description)) out.push('Add a description');
  if (!lessons.some((l) => l.is_published))
    out.push('Publish at least one lesson');
  return out;
}

type QuestionLike = {
  body: string;
  type: string;
  options: unknown;
  correct_answer: unknown;
  marks: number;
};

const list = (v: unknown): unknown[] => {
  if (Array.isArray(v)) return v;
  if (typeof v === 'string' && v.trim()) {
    try {
      const p = JSON.parse(v) as unknown;
      return Array.isArray(p) ? p : [p];
    } catch {
      return [v];
    }
  }
  return [];
};

/** Problems with one question, or null when it is complete. */
export function questionProblem(q: QuestionLike): string | null {
  if (!filled(q.body)) return 'has no text';
  if (!(q.marks > 0)) return 'has no marks';
  const correct = list(q.correct_answer)
    .map((x) => String(x).trim())
    .filter(Boolean);
  if (!correct.length) return 'has no correct answer';
  if (q.type === 'mcq') {
    const keys = list(q.options).map((o) =>
      o && typeof o === 'object'
        ? String((o as { key?: string | number }).key ?? '')
        : String(o as string | number),
    );
    if (keys.length < 2) return 'needs at least two options';
    if (!correct.every((c) => keys.includes(c)))
      return 'has a correct answer that is not one of its options';
  }
  return null;
}

export function quizMissing(
  q: {
    subject_id: bigint | number | null;
    chapter_id: bigint | number | null;
    duration_min: number;
    pass_marks: number | null;
  },
  questions: QuestionLike[],
  chapterSubjectId?: bigint | number | null,
): string[] {
  const out: string[] = [];
  if (q.subject_id === null) out.push('Choose a subject');
  if (
    q.chapter_id !== null &&
    chapterSubjectId !== undefined &&
    chapterSubjectId !== null &&
    String(chapterSubjectId) !== String(q.subject_id)
  )
    out.push('Choose a chapter of the quiz’s subject');
  if (!(q.duration_min > 0)) out.push('Set a time limit');
  if (!questions.length) out.push('Add at least one question');
  questions.forEach((x, i) => {
    const p = questionProblem(x);
    if (p) out.push(`Question ${i + 1} ${p}`);
  });
  const total = questions.reduce((n, x) => n + (x.marks > 0 ? x.marks : 0), 0);
  if (questions.length && (q.pass_marks ?? 0) > total)
    out.push(
      `Lower the pass marks to ${total} or less (the quiz is out of ${total})`,
    );
  return out;
}
