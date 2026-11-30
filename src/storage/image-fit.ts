import sharp from 'sharp';
import { UploadRejected } from './upload-rules';

/**
 * not in legacy (2026-11-30): image resolution limits. Legacy only capped the file size, so a
 * small file could still be a huge image (a "decompression bomb") and phone photos were stored
 * at full camera resolution with their EXIF (GPS) data.
 */

/** Largest image accepted, in pixels (10,000 × 10,000); bigger ones are refused before decoding. */
export const MAX_IMAGE_PIXELS = 100_000_000;

/** Longest side kept for each use; larger images are scaled down. */
export const IMAGE_MAX_SIDE = {
  default: 2560,
  logo: 1024,
  avatar: 512,
} as const;

/**
 * Checks an already type-checked image and returns the bytes to store: scaled to fit `maxSide`,
 * turned upright, and without EXIF metadata. Small upright images without metadata are kept as
 * they are; GIFs only get the pixel check (re-encoding would drop their animation).
 */
export async function fitImage(
  buffer: Buffer,
  ext: string,
  maxSide: number = IMAGE_MAX_SIDE.default,
): Promise<Buffer> {
  let meta: sharp.Metadata;
  try {
    // Header only (no pixels decoded), so the size check below can say what was wrong.
    meta = await sharp(buffer, { limitInputPixels: false }).metadata();
  } catch {
    throw new UploadRejected('The image could not be read.');
  }
  const width = meta.width ?? 0;
  const height = meta.pageHeight ?? meta.height ?? 0;
  if (!width || !height)
    throw new UploadRejected('The image could not be read.');
  if (width * height > MAX_IMAGE_PIXELS) {
    throw new UploadRejected(
      `The image is too large (${width} × ${height} pixels). The maximum is 100 megapixels.`,
    );
  }
  if (ext === 'gif') return buffer;
  const upright = (meta.orientation ?? 1) === 1;
  if (Math.max(width, height) <= maxSide && upright && !meta.exif)
    return buffer;

  const img = sharp(buffer, { limitInputPixels: MAX_IMAGE_PIXELS })
    .rotate() // apply the EXIF orientation; metadata is not copied to the output
    .resize({
      width: maxSide,
      height: maxSide,
      fit: 'inside',
      withoutEnlargement: true,
    });
  if (meta.format === 'png') return img.png().toBuffer();
  if (meta.format === 'webp') return img.webp({ quality: 85 }).toBuffer();
  return img.jpeg({ quality: 85, mozjpeg: true }).toBuffer();
}
