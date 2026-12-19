import type { Db } from '../db/db';
import type { JobsService } from '../jobs/jobs.service';
import type { StorageService } from '../storage/storage.service';
import { MissingVideoTool, run } from './hls-transcode';
import { VideoJobs } from './video-jobs.service';

jest.mock('./hls-transcode', () => {
  const real =
    jest.requireActual<typeof import('./hls-transcode')>('./hls-transcode');
  return {
    ...real,
    transcodeToHls: () =>
      Promise.reject(new real.MissingVideoTool('ffprobe could not start')),
  };
});

const KEY = 'video-imports/lessons/1/clip-abcdefgh.mp4';

describe('a host without ffmpeg', () => {
  it('reports the missing tool', async () => {
    await expect(run('no-such-tool-here', [])).rejects.toBeInstanceOf(
      MissingVideoTool,
    );
  });

  it('keeps the upload and the processing status, even on the last attempt', async () => {
    const update = jest.fn();
    const db = {
      query: {
        lessons: {
          findFirst: () =>
            Promise.resolve({
              video_status: 'processing',
              video_upload_key: KEY,
              video_hls_path: null,
            }),
        },
      },
      update,
    } as unknown as Db;
    const deletePrivate = jest.fn();
    const storage = {
      sizeOfPrivate: () => Promise.resolve(10),
      downloadPrivate: () => Promise.resolve(),
      deletePrivatePrefix: () => Promise.resolve(),
      deletePrivate,
    } as unknown as StorageService;
    const svc = new VideoJobs(db, storage, {
      handle: jest.fn(),
    } as unknown as JobsService);
    jest.spyOn(svc['logger'], 'error').mockImplementation(() => undefined);

    await expect(svc.transcode(1n, KEY, true)).rejects.toBeInstanceOf(
      MissingVideoTool,
    );
    expect(update).not.toHaveBeenCalled();
    expect(deletePrivate).not.toHaveBeenCalled();
  });
});
