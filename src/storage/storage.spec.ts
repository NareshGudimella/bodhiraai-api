import { isConfigured, type StorageConfig } from '../integrations/integrations';
import {
  createS3Client,
  privateBucketFor,
  StorageService,
  STORAGE_NOT_CONFIGURED,
  VIDEO_IMPORTS_PREFIX,
} from './storage.service';
import { strSlug } from './laravel-str';
import { checkUpload, sniff, UploadRejected } from './upload-rules';

describe('Str::slug port (expected values from Laravel)', () => {
  it.each([
    ['Priya Patel', 'priya-patel'],
    ['José Ñúñez', 'jose-nunez'],
    ['a_b@c.d', 'a-b-at-cd'],
    ["  Mr.  O'Brien--Jr ", 'mr-obrien-jr'],
    ['Rahul (2nd)', 'rahul-2nd'],
  ])('%s → %s', (title, slug) => expect(strSlug(title)).toBe(slug));
});

const file = (name: string, bytes: Buffer | string, size?: number) => {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  return { originalname: name, buffer, size: size ?? buffer.length };
};
const PDF = '%PDF-1.4\n%%EOF';
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

describe('upload rules (FileUploadService::validate)', () => {
  it('sniffs content, not the client-supplied type', () => {
    expect(sniff(Buffer.from(PDF))).toBe('pdf');
    expect(sniff(PNG)).toBe('png');
    expect(sniff(Buffer.from('PK\x03\x04rest'))).toBe('zip');
    expect(sniff(Buffer.from([0, 1, 2, 3]))).toBe('unknown');
  });

  it('accepts allowed extension + matching content', () => {
    expect(checkUpload(file('Work.PDF', PDF), 'doc')).toEqual({
      ext: 'pdf',
      contentType: 'application/pdf',
    });
    expect(checkUpload(file('me.png', PNG), 'image').contentType).toBe(
      'image/png',
    );
  });

  it('rejects like legacy: extension, content type, size', () => {
    expect(() => checkUpload(file('x.exe', PDF), 'doc')).toThrow(
      'Extension .exe not allowed for doc.',
    );
    expect(() =>
      checkUpload(file('x.pdf', Buffer.from([0, 1, 2])), 'doc'),
    ).toThrow(
      'MIME type application/octet-stream does not match a permitted doc type.',
    );
    expect(() => checkUpload(file('x.png', PDF), 'image')).toThrow(
      UploadRejected,
    );
    expect(() =>
      checkUpload(file('big.pdf', PDF, 51 * 1024 * 1024), 'doc'),
    ).toThrow('File exceeds 50MB limit.');
  });

  it('accepts a text file named .pdf for documents, as legacy does (txt is allowed)', () => {
    expect(
      checkUpload(file('notes.pdf', 'plain words'), 'doc').contentType,
    ).toBe('text/plain; charset=utf-8');
  });
});

describe('privateBucketFor (not in legacy)', () => {
  const cfg = {
    account_id: 'a',
    region: null,
    endpoint: null,
    access_key_id: 'k',
    secret_access_key: 's',
    bucket: 'pub',
    public_url: 'https://cdn.test',
    private_bucket: 'priv',
    video_bucket: 'vids',
  };

  it('sends video uploads to the video bucket, everything else private', () => {
    expect(
      privateBucketFor(cfg, `${VIDEO_IMPORTS_PREFIX}lessons/7/a.mp4`),
    ).toBe('vids');
    expect(privateBucketFor(cfg, 'invoices/INV-1.pdf')).toBe('priv');
    expect(privateBucketFor(cfg, 'submissions/3/work.pdf')).toBe('priv');
  });

  it('uses the private bucket for videos when no video bucket is set; never the public one', () => {
    expect(
      privateBucketFor(
        { ...cfg, video_bucket: null },
        `${VIDEO_IMPORTS_PREFIX}x.mp4`,
      ),
    ).toBe('priv');
    expect(() =>
      privateBucketFor({ ...cfg, private_bucket: null }, 'invoices/x.pdf'),
    ).toThrow(/private bucket/);
  });
});

describe('R2 or S3 (not in legacy, 2026-11-30)', () => {
  const base: StorageConfig = {
    account_id: null,
    region: null,
    endpoint: null,
    access_key_id: 'k',
    secret_access_key: 's',
    bucket: 'pub',
    public_url: 'https://cdn.test',
    private_bucket: 'priv',
    video_bucket: null,
  };
  const target = async (cfg: typeof base) => {
    const c = createS3Client(cfg);
    const ep = await c.config.endpoint?.();
    return {
      region: await c.config.region(),
      host: ep?.hostname ?? null,
      path: c.config.forcePathStyle,
    };
  };
  const saved = process.env.R2_ENDPOINT;
  beforeAll(() => delete process.env.R2_ENDPOINT);
  afterAll(() => {
    if (saved !== undefined) process.env.R2_ENDPOINT = saved;
  });

  it('R2 from an account id, S3 from a region, any server from an endpoint', async () => {
    expect(await target({ ...base, account_id: 'acc1' })).toEqual({
      region: 'auto',
      host: 'acc1.r2.cloudflarestorage.com',
      path: true,
    });
    expect(await target({ ...base, region: 'ap-south-1' })).toEqual({
      region: 'ap-south-1',
      host: null,
      path: false,
    });
    expect(
      await target({ ...base, endpoint: 'http://localhost:9000' }),
    ).toEqual({ region: 'us-east-1', host: 'localhost', path: true });
  });

  it('counts as configured with any of the three', () => {
    expect(isConfigured('storage', base)).toBe(false);
    for (const k of ['account_id', 'region', 'endpoint'] as const)
      expect(isConfigured('storage', { ...base, [k]: 'x' })).toBe(true);
    expect(
      isConfigured('storage', { ...base, region: 'x', private_bucket: null }),
    ).toBe(false);
  });

  it('answers 503 for uploads and reads while storage is not configured', async () => {
    const storage = new StorageService({
      get: () => Promise.resolve(base),
    } as never);
    const err = { status: 503, message: STORAGE_NOT_CONFIGURED };
    await expect(
      storage.putBytes('a/b.txt', Buffer.from('x'), 'text/plain'),
    ).rejects.toMatchObject(err);
    await expect(storage.getPrivate('a/b.pdf')).rejects.toMatchObject(err);
    // Deletes are best-effort: nothing stored, nothing to delete.
    await expect(storage.delete('https://cdn.test/a.png')).resolves.toBe(
      undefined,
    );
  });
});
