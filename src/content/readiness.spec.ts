import {
  chapterMissing,
  lessonMissing,
  questionProblem,
  quizMissing,
} from './readiness';

const video = {
  type: 'video',
  title: 'A',
  content_url: null,
  content_body: null,
  thumbnail: 't.jpg',
  duration_sec: 60,
  video_status: null,
  video_hls_path: 'hls/1/',
};

describe('publish readiness', () => {
  it('accepts a complete video and flags each gap', () => {
    expect(lessonMissing(video)).toEqual([]);
    expect(
      lessonMissing({ ...video, video_status: 'processing', duration_sec: 0 }),
    ).toEqual(['Wait for the video to finish processing']);
    expect(lessonMissing({ ...video, video_status: 'failed' })).toEqual([
      'Upload the video again (processing failed)',
    ]);
    expect(
      lessonMissing({
        ...video,
        video_hls_path: null,
        thumbnail: null,
        duration_sec: 0,
      }),
    ).toEqual([
      'Upload a video or add a video link',
      'Set the video length',
      'Add a thumbnail',
    ]);
  });
  // not in legacy (2026-12-22): legacy-app files were never moved to the new app.
  it("flags a video or PDF still pointing at the old website's files", () => {
    const old = '/media/lessons/demo/lesson-demo.mp4';
    expect(
      lessonMissing({ ...video, video_hls_path: null, content_url: old }),
    ).toEqual(["Upload the video again (the old website's file wasn't moved)"]);
    expect(lessonMissing({ ...video, content_url: old })).toEqual([]);
    expect(
      lessonMissing({
        ...video,
        video_hls_path: null,
        content_url: 'https://cdn.example.test/v.mp4',
      }),
    ).toEqual([]);
    expect(
      lessonMissing({ ...video, type: 'pdf', content_url: '/cloud/a.pdf' }),
    ).toEqual(["Upload the PDF again (the old website's file wasn't moved)"]);
  });
  it('needs a file for a PDF and 50 words for text', () => {
    expect(
      lessonMissing({
        ...video,
        type: 'pdf',
        thumbnail: null,
        content_url: null,
      }),
    ).toEqual(['Upload the PDF or add a link']);
    expect(
      lessonMissing({
        ...video,
        type: 'pdf',
        thumbnail: null,
        content_url: '/files/a.pdf',
      }),
    ).toEqual([]);
    expect(
      lessonMissing({ ...video, type: 'text', content_body: 'too short' }),
    ).toHaveLength(1);
    expect(
      lessonMissing({
        ...video,
        type: 'text',
        content_body: 'word '.repeat(50),
      }),
    ).toEqual([]);
  });
  it('needs a description and a published lesson for a chapter', () => {
    expect(
      chapterMissing({ title: 'C', description: '' }, [
        { is_published: false },
      ]),
    ).toEqual(['Add a description', 'Publish at least one lesson']);
    expect(
      chapterMissing({ title: 'C', description: 'd' }, [
        { is_published: true },
      ]),
    ).toEqual([]);
  });
  it('checks quiz questions and marks', () => {
    const q = {
      body: 'Q',
      type: 'mcq',
      options: '[{"key":"A","text":"x"},{"key":"B","text":"y"}]',
      correct_answer: '["A"]',
      marks: 2,
    };
    expect(questionProblem(q)).toBeNull();
    expect(questionProblem({ ...q, correct_answer: '["C"]' })).toBe(
      'has a correct answer that is not one of its options',
    );
    expect(questionProblem({ ...q, options: '[{"key":"A","text":"x"}]' })).toBe(
      'needs at least two options',
    );
    const quiz = {
      subject_id: 1n,
      chapter_id: null,
      duration_min: 10,
      pass_marks: 1,
    };
    expect(quizMissing(quiz, [q])).toEqual([]);
    expect(quizMissing({ ...quiz, subject_id: null }, [])).toEqual([
      'Choose a subject',
      'Add at least one question',
    ]);
    expect(quizMissing({ ...quiz, pass_marks: 5 }, [q])).toEqual([
      'Lower the pass marks to 2 or less (the quiz is out of 2)',
    ]);
  });
});
