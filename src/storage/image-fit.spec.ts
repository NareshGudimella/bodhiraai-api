import sharp from 'sharp';
import { fitImage, IMAGE_MAX_SIDE } from './image-fit';
import { UploadRejected } from './upload-rules';

const make = (width: number, height: number, format: 'jpeg' | 'png' = 'jpeg') =>
  sharp({ create: { width, height, channels: 3, background: '#c33' } })
    [format]()
    .toBuffer();

describe('fitImage', () => {
  it('scales a large photo down to the longest side', async () => {
    const out = await fitImage(await make(4000, 3000), 'jpg');
    const m = await sharp(out).metadata();
    expect([m.width, m.height]).toEqual([2560, 1920]);
  });

  it('uses the size given for the use (avatar)', async () => {
    const m = await sharp(
      await fitImage(
        await make(1200, 1600, 'png'),
        'png',
        IMAGE_MAX_SIDE.avatar,
      ),
    ).metadata();
    expect([m.width, m.height, m.format]).toEqual([384, 512, 'png']);
  });

  it('keeps a small image without metadata byte for byte', async () => {
    const small = await make(800, 600, 'png');
    expect(await fitImage(small, 'png')).toBe(small);
  });

  it('turns a sideways photo upright and drops its EXIF', async () => {
    const tagged = await sharp(await make(300, 200))
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer();
    const m = await sharp(await fitImage(tagged, 'jpg')).metadata();
    expect([m.width, m.height, m.orientation, m.exif]).toEqual([
      200,
      300,
      undefined,
      undefined,
    ]);
  });

  it('refuses an image over 100 megapixels without decoding it', async () => {
    // A tiny JPEG whose header claims 12000 × 9000 (108 MP): only the header is read.
    const jpeg = Buffer.from(await make(16, 16));
    const sof = jpeg.indexOf(Buffer.from([0xff, 0xc0]));
    jpeg.writeUInt16BE(9000, sof + 5);
    jpeg.writeUInt16BE(12000, sof + 7);
    await expect(fitImage(jpeg, 'jpg')).rejects.toThrow(UploadRejected);
    await expect(fitImage(jpeg, 'jpg')).rejects.toThrow(/12000 × 9000/);
  });

  it('refuses bytes that are not a readable image', async () => {
    await expect(fitImage(Buffer.from('not an image'), 'png')).rejects.toThrow(
      'The image could not be read.',
    );
  });
});
