import { createHash } from 'node:crypto';
import {
  BadRequestException,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import sharp from 'sharp';
import { vi } from 'vitest';
import type { AppConfig } from '../config.js';
import { assertDrawableImage } from '../receipts/receipt-pdf.js';
import { StorageService } from './storage.service.js';

const sha256 = (buf: Buffer) =>
  createHash('sha256').update(buf).digest('hex');

describe('StorageService image validation and EXIF stripping', () => {
  const storage = new StorageService({} as AppConfig);

  it('strips EXIF metadata and applies orientation to pixel data while staying PDF-drawable', async () => {
    const jpegWithExif = await sharp({
      create: {
        width: 24,
        height: 12,
        channels: 3,
        background: { r: 182, g: 163, b: 105 },
      },
    })
      .withMetadata({
        orientation: 6, // 90 deg CW -> sanitized dimensions become 12 x 24
        exif: {
          IFD0: {
            Make: 'TestCam',
            Model: 'SecretPhone',
            Software: 'PrivateApp',
          },
        },
      })
      .jpeg({ quality: 92 })
      .toBuffer();

    const beforeMeta = await sharp(jpegWithExif).metadata();
    expect(beforeMeta.exif).toBeDefined();
    expect(beforeMeta.orientation).toBe(6);

    const result = await storage.validateImage(jpegWithExif, {
      maxBytes: 204_800,
      allowedTypes: ['image/png', 'image/jpeg'],
      oversizedAsPayloadTooLarge: true,
      stripMetadata: true,
    });

    expect(result.contentType).toBe('image/jpeg');
    expect(result.sha256).toBe(sha256(result.buffer));
    expect(result.sizeBytes).toBe(result.buffer.length);

    const afterMeta = await sharp(result.buffer).metadata();
    expect(afterMeta.exif).toBeUndefined();
    expect(afterMeta.orientation).toBeUndefined();
    expect(afterMeta.width).toBe(12);
    expect(afterMeta.height).toBe(24);
    expect(() => assertDrawableImage(result.buffer)).not.toThrow();
  });

  it('preserves alpha transparency for PNG and WebP and stays PDF-drawable', async () => {
    const transparentPng = await sharp({
      create: {
        width: 16,
        height: 16,
        channels: 4,
        background: { r: 81, g: 70, b: 63, alpha: 0 },
      },
    })
      .png()
      .toBuffer();

    const pngResult = await storage.validateImage(transparentPng, {
      maxBytes: 204_800,
      allowedTypes: ['image/png', 'image/jpeg'],
      oversizedAsPayloadTooLarge: true,
    });
    const pngRaw = await sharp(pngResult.buffer)
      .raw()
      .toBuffer({ resolveWithObject: true });
    expect(pngRaw.info.channels).toBe(4);
    expect(pngRaw.data[3]).toBe(0);
    expect(() => assertDrawableImage(pngResult.buffer)).not.toThrow();

    const transparentWebp = await sharp({
      create: {
        width: 16,
        height: 16,
        channels: 4,
        background: { r: 81, g: 70, b: 63, alpha: 0 },
      },
    })
      .webp()
      .toBuffer();
    const webpResult = await storage.validateImage(transparentWebp);
    const webpRaw = await sharp(webpResult.buffer)
      .raw()
      .toBuffer({ resolveWithObject: true });
    expect(webpRaw.info.channels).toBe(4);
    expect(webpRaw.data[3]).toBe(0);
    const pdfPng = await storage.toPdfDrawable(
      webpResult.buffer,
      webpResult.contentType,
    );
    expect(() => assertDrawableImage(pdfPng)).not.toThrow();
  });

  it('rejects truncated JPEG/PNG, disallowed types, and oversized uploads cleanly', async () => {
    const truncatedJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]);
    await expect(storage.validateImage(truncatedJpeg)).rejects.toBeInstanceOf(
      BadRequestException,
    );

    const validPng = await sharp({
      create: { width: 4, height: 4, channels: 3, background: { r: 1, g: 2, b: 3 } },
    })
      .png()
      .toBuffer();
    await expect(
      storage.validateImage(validPng.subarray(0, 30)),
    ).rejects.toBeInstanceOf(BadRequestException);

    await expect(
      storage.validateImage(Buffer.alloc(210 * 1024, 1), {
        maxBytes: 204_800,
        oversizedAsPayloadTooLarge: true,
      }),
    ).rejects.toBeInstanceOf(PayloadTooLargeException);

    const webp = await sharp({
      create: { width: 4, height: 4, channels: 3, background: { r: 1, g: 2, b: 3 } },
    })
      .webp()
      .toBuffer();
    await expect(
      storage.validateImage(webp, { allowedTypes: ['image/png', 'image/jpeg'] }),
    ).rejects.toBeInstanceOf(UnsupportedMediaTypeException);
  });

  it('cancels response body on S3 HTTP error and skips deleteObject when object storage is disabled', async () => {
    await expect(storage.deleteObject('assets/logo/missing.png')).resolves.toBeUndefined();

    const s3Storage = new StorageService({
      objectStorageEndpoint: 'https://r2.example.com',
      objectStorageRegion: 'auto',
      objectStorageBucket: 'bnb-assets',
      objectStorageAccessKeyId: 'test-access-key',
      objectStorageSecretAccessKey: 'test-secret-key',
    } as AppConfig);
    const cancel = vi.fn().mockResolvedValue(undefined);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: false,
      status: 500,
      body: { cancel },
    } as unknown as Response);
    try {
      await expect(s3Storage.deleteObject('assets/logo/orphan.png')).rejects.toThrow(
        'Object storage DELETE failed (500)',
      );
      expect(cancel).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
