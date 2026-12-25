import { createHash, createHmac, randomUUID } from 'node:crypto';
import {
  BadRequestException,
  Injectable,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import sharp from 'sharp';
import { AppConfig } from '../config.js';

export type SupportedImageMime = 'image/png' | 'image/jpeg' | 'image/webp';

export interface ValidateImageOptions {
  maxBytes?: number;
  allowedTypes?: readonly SupportedImageMime[];
  oversizedAsPayloadTooLarge?: boolean;
  stripMetadata?: boolean;
}

const DEFAULT_MAX_BYTES = 500 * 1024; // 500 KB
const DEFAULT_ALLOWED_TYPES: readonly SupportedImageMime[] = [
  'image/png',
  'image/jpeg',
  'image/webp',
];
const MAX_SIDE = 2000;

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function detectMagic(data: Buffer): SupportedImageMime | undefined {
  if (data.length > 24 && data.subarray(0, 8).equals(PNG_SIG)) {
    return 'image/png';
  }
  if (data.length > 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    data.length > 12 &&
    data.subarray(0, 4).toString('ascii') === 'RIFF' &&
    data.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return undefined;
}

/** Bounds-safe JPEG SOF dimension check to reject decompression bombs before libvips decoding. */
function readJpegSofSize(data: Buffer): [number, number] | undefined {
  let i = 2;
  while (i + 4 <= data.length && data[i] === 0xff) {
    const marker = data[i + 1];
    if (marker === 0xff) {
      i += 1;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return undefined;
    if (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc
    ) {
      if (i + 9 > data.length) return undefined;
      return [data.readUInt16BE(i + 7), data.readUInt16BE(i + 5)];
    }
    const segLen = data.readUInt16BE(i + 2);
    if (segLen < 2 || i + 2 + segLen > data.length) return undefined;
    i += 2 + segLen;
  }
  return undefined;
}

const sha256Hex = (data: Buffer | string) =>
  createHash('sha256').update(data).digest('hex');

const hmac = (key: Buffer | string, data: string) =>
  createHmac('sha256', key).update(data).digest();

/**
 * Validates uploaded images strictly by bytes and dimensions (PNG, JPEG, WebP),
 * stores them in S3-compatible object storage when configured, or falls back to
 * binary BYTEA storage in PostgreSQL (never ephemeral local disk, never base64).
 */
@Injectable()
export class StorageService {
  constructor(private readonly config: AppConfig) {}

  get usesObjectStorage(): boolean {
    return !!(
      this.config.objectStorageEndpoint &&
      this.config.objectStorageBucket &&
      this.config.objectStorageAccessKeyId &&
      this.config.objectStorageSecretAccessKey
    );
  }

  async validateImage(
    data: Buffer,
    options?: ValidateImageOptions,
  ): Promise<{
    contentType: SupportedImageMime;
    sha256: string;
    sizeBytes: number;
    buffer: Buffer;
  }> {
    const maxBytes = options?.maxBytes ?? DEFAULT_MAX_BYTES;
    const allowedTypes = options?.allowedTypes ?? DEFAULT_ALLOWED_TYPES;
    const oversizedAsPayloadTooLarge =
      options?.oversizedAsPayloadTooLarge ?? false;
    const stripMetadata = options?.stripMetadata ?? true;
    const kb = Math.round(maxBytes / 1024);
    const typeLabel = allowedTypes
      .map((t) =>
        t === 'image/png'
          ? 'PNG'
          : t === 'image/jpeg'
            ? 'JPG, JPEG'
            : 'WebP',
      )
      .join(', ');

    if (!Buffer.isBuffer(data) || data.length === 0) {
      throw new UnsupportedMediaTypeException(
        `Upload a ${typeLabel} image (up to ${kb} KB)`,
      );
    }
    if (data.length > maxBytes) {
      if (oversizedAsPayloadTooLarge) {
        throw new PayloadTooLargeException(
          `Image must be ${kb} KB or smaller`,
        );
      }
      throw new UnsupportedMediaTypeException(
        `Image must be ${kb} KB or smaller`,
      );
    }
    const magic = detectMagic(data);
    if (!magic || !allowedTypes.includes(magic)) {
      throw new UnsupportedMediaTypeException(
        `Only ${typeLabel} images are supported`,
      );
    }
    if (magic === 'image/jpeg') {
      const sof = readJpegSofSize(data);
      if (sof && (sof[0] === 0 || sof[1] === 0 || sof[0] > MAX_SIDE || sof[1] > MAX_SIDE)) {
        throw new UnsupportedMediaTypeException(
          `Image dimensions must be valid and at most ${MAX_SIDE} x ${MAX_SIDE} pixels`,
        );
      }
    }
    let meta: Awaited<ReturnType<ReturnType<typeof sharp>['metadata']>>;
    try {
      meta = await sharp(data).metadata();
    } catch {
      throw new BadRequestException('The uploaded image file is invalid');
    }
    const expectedFormat =
      magic === 'image/png' ? 'png' : magic === 'image/jpeg' ? 'jpeg' : 'webp';
    if (
      meta.format !== expectedFormat ||
      !meta.width ||
      !meta.height ||
      meta.width > MAX_SIDE ||
      meta.height > MAX_SIDE
    ) {
      throw new UnsupportedMediaTypeException(
        `Image dimensions must be valid and at most ${MAX_SIDE} x ${MAX_SIDE} pixels`,
      );
    }

    let output = data;
    if (stripMetadata) {
      try {
        output = await this.encodeSanitized(data, magic, maxBytes);
      } catch (err) {
        if (
          err instanceof PayloadTooLargeException ||
          err instanceof UnsupportedMediaTypeException
        ) {
          throw err;
        }
        throw new BadRequestException('The uploaded image file is invalid');
      }
      if (output.length > maxBytes) {
        if (oversizedAsPayloadTooLarge) {
          throw new PayloadTooLargeException(
            `Image must be ${kb} KB or smaller`,
          );
        }
        throw new UnsupportedMediaTypeException(
          `Image must be ${kb} KB or smaller`,
        );
      }
    }

    return {
      contentType: magic,
      sha256: sha256Hex(output),
      sizeBytes: output.length,
      buffer: output,
    };
  }

  /**
   * Re-encodes image pixels without calling `.withMetadata()` so EXIF/XMP/IPTC/GPS
   * metadata are stripped while EXIF orientation is baked into pixel order and
   * PNG/WebP transparency is preserved.
   */
  private async encodeSanitized(
    data: Buffer,
    contentType: SupportedImageMime,
    maxBytes: number,
  ): Promise<Buffer> {
    if (contentType === 'image/png') {
      return sharp(data, { failOn: 'error' })
        .rotate()
        .png({ compressionLevel: 9 })
        .toBuffer();
    }
    if (contentType === 'image/jpeg') {
      const q90 = await sharp(data, { failOn: 'error' })
        .rotate()
        .jpeg({ quality: 90, mozjpeg: false })
        .toBuffer();
      if (q90.length <= maxBytes) return q90;
      return sharp(data, { failOn: 'error' })
        .rotate()
        .jpeg({ quality: 82, mozjpeg: false })
        .toBuffer();
    }
    const q90 = await sharp(data, { failOn: 'error' })
      .rotate()
      .webp({ quality: 90 })
      .toBuffer();
    if (q90.length <= maxBytes) return q90;
    return sharp(data, { failOn: 'error' })
      .rotate()
      .webp({ quality: 82 })
      .toBuffer();
  }

  /** Converts WebP bytes to PNG for pdfkit, leaving PNG/JPEG untouched. */
  async toPdfDrawable(data: Buffer, contentType: string): Promise<Buffer> {
    if (contentType === 'image/webp') {
      return sharp(data, { failOn: 'error' }).png().toBuffer();
    }
    return data;
  }

  async putObject(
    kind: string,
    sha256: string,
    contentType: SupportedImageMime,
    data: Buffer,
  ): Promise<{
    storageProvider: 's3' | 'postgres';
    storageKey: string;
    publicUrl: string | null;
    data: Uint8Array<ArrayBuffer> | null;
  }> {
    const ext =
      contentType === 'image/png'
        ? 'png'
        : contentType === 'image/jpeg'
          ? 'jpg'
          : 'webp';
    const storageKey = `assets/${kind.toLowerCase()}/${sha256}-${randomUUID()}.${ext}`;

    if (!this.usesObjectStorage) {
      return {
        storageProvider: 'postgres',
        storageKey,
        publicUrl: null,
        data: new Uint8Array(data),
      };
    }

    await this.s3Request('PUT', storageKey, data, contentType);
    const publicUrl = this.config.objectStoragePublicUrl
      ? `${this.config.objectStoragePublicUrl}/${storageKey}`
      : null;
    return {
      storageProvider: 's3',
      storageKey,
      publicUrl,
      data: null,
    };
  }

  async getObject(storageKey: string): Promise<Buffer> {
    const res = await this.s3Request('GET', storageKey);
    return Buffer.from(await res.arrayBuffer());
  }

  /** Best-effort removal of an orphaned object after a failed upload transaction. */
  async deleteObject(storageKey: string): Promise<void> {
    if (!this.usesObjectStorage) return;
    await this.s3Request('DELETE', storageKey);
  }

  private async s3Request(
    method: 'PUT' | 'GET' | 'DELETE',
    key: string,
    body?: Buffer,
    contentType?: string,
  ): Promise<Response> {
    const endpoint = this.config.objectStorageEndpoint!;
    const bucket = this.config.objectStorageBucket!;
    const region = this.config.objectStorageRegion;
    const accessKey = this.config.objectStorageAccessKeyId!;
    const secretKey = this.config.objectStorageSecretAccessKey!;

    const url = new URL(`${endpoint}/${bucket}/${key}`);
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const payloadHash = sha256Hex(body ?? Buffer.alloc(0));

    const headers: Record<string, string> = {
      host: url.host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      ...(contentType ? { 'content-type': contentType } : {}),
    };
    const signedHeaders = Object.keys(headers).sort().join(';');
    const canonicalHeaders = Object.keys(headers)
      .sort()
      .map((k) => `${k}:${headers[k]}\n`)
      .join('');
    const canonicalRequest = [
      method,
      url.pathname,
      '',
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n');
    const scope = `${dateStamp}/${region}/s3/aws4_request`;
    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      scope,
      sha256Hex(canonicalRequest),
    ].join('\n');
    const kDate = hmac(`AWS4${secretKey}`, dateStamp);
    const kRegion = hmac(kDate, region);
    const kService = hmac(kRegion, 's3');
    const kSigning = hmac(kService, 'aws4_request');
    const signature = createHmac('sha256', kSigning)
      .update(stringToSign)
      .digest('hex');

    headers.authorization =
      `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const res = await fetch(url, {
      method,
      headers,
      ...(method === 'PUT' && body ? { body: new Uint8Array(body) } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`Object storage ${method} failed (${res.status})`);
    }
    return res;
  }
}
