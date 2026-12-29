import { describe, expect, it, vi } from 'vitest';
import type { AuditService } from '../audit/audit.module.js';
import type { PrismaService } from '../database/prisma.service.js';
import type { StorageService } from '../storage/storage.service.js';
import { type ReceiptDetail, ReceiptsService } from './receipts.service.js';

function makeService(overrides: {
  logoFind?: ReturnType<typeof vi.fn>;
  assetFind?: ReturnType<typeof vi.fn>;
  getObject?: ReturnType<typeof vi.fn>;
  toPdfDrawable?: ReturnType<typeof vi.fn>;
}) {
  const prisma = {
    withRetry: (fn: () => Promise<unknown>) => fn(),
    logo: { findUnique: overrides.logoFind ?? vi.fn() },
    mediaAsset: { findUnique: overrides.assetFind ?? vi.fn() },
  } as unknown as PrismaService;
  const storage = {
    getObject: overrides.getObject ?? vi.fn(),
    toPdfDrawable:
      overrides.toPdfDrawable ?? vi.fn((buf: Buffer) => Promise.resolve(buf)),
  } as unknown as StorageService;
  const audit = {} as AuditService;
  return new ReceiptsService(prisma, storage, audit);
}

function makeReceipt(issuer: Record<string, unknown>): ReceiptDetail {
  return { issuer } as unknown as ReceiptDetail;
}

describe('ReceiptsService immutable PDF image cache', () => {
  it('caches logos by SHA-256 and media assets by UUID without cross-asset collisions', async () => {
    const logoFind = vi.fn().mockResolvedValue({ data: new Uint8Array([1, 2, 3]) });
    const assetFind = vi
      .fn()
      .mockImplementation(({ where: { id } }: { where: { id: string } }) =>
        Promise.resolve({
          id,
          storageProvider: 'postgres',
          storageKey: `k/${id}`,
          contentType: 'image/webp',
          data: new Uint8Array(id === 'asset-1' ? [10] : [20]),
        }),
      );
    const toPdfDrawable = vi.fn((buf: Buffer) =>
      Promise.resolve(Buffer.concat([Buffer.from('PNG:'), buf])),
    );
    const service = makeService({ logoFind, assetFind, toPdfDrawable });

    // Legacy logo cached by sha256.
    const rLogo = makeReceipt({ logoSha256: 'abc123', showLogo: true });
    expect((await service.receiptImages(rLogo)).logo).toEqual(Buffer.from([1, 2, 3]));
    expect((await service.receiptImages(rLogo)).logo).toEqual(Buffer.from([1, 2, 3]));
    expect(logoFind).toHaveBeenCalledTimes(1);

    // Media asset cached by UUID + converted WebP buffer cached once.
    const rAsset1 = makeReceipt({ logoAssetId: 'asset-1', showLogo: true });
    expect((await service.receiptImages(rAsset1)).logo).toEqual(Buffer.from('PNG:\x0a'));
    expect((await service.receiptImages(rAsset1)).logo).toEqual(Buffer.from('PNG:\x0a'));
    expect(assetFind).toHaveBeenCalledTimes(1);
    expect(toPdfDrawable).toHaveBeenCalledTimes(1);

    // Replacing logo creates a new UUID -> cache miss returns new bytes (never stale asset-1).
    const rAsset2 = makeReceipt({ logoAssetId: 'asset-2', showLogo: true });
    expect((await service.receiptImages(rAsset2)).logo).toEqual(Buffer.from('PNG:\x14'));
    expect(assetFind).toHaveBeenCalledTimes(2);
  });

  it('enforces max entry LRU eviction (16) and skips buffers exceeding 8 MB', async () => {
    const logoFind = vi
      .fn()
      .mockImplementation(({ where: { sha256 } }: { where: { sha256: string } }) =>
        Promise.resolve({ data: new Uint8Array([sha256.length]) }),
      );
    const service = makeService({ logoFind });

    // Fill cache with 16 unique logos.
    for (let i = 0; i < 16; i++) {
      await service.logo(makeReceipt({ logoSha256: `sha-${i}` }));
    }
    expect(logoFind).toHaveBeenCalledTimes(16);

    // Promote sha-0 via cache hit so sha-1 becomes LRU.
    await service.logo(makeReceipt({ logoSha256: 'sha-0' }));
    expect(logoFind).toHaveBeenCalledTimes(16);

    // Adding sha-16 evicts sha-1, keeping sha-0 cached.
    await service.logo(makeReceipt({ logoSha256: 'sha-16' }));
    expect(logoFind).toHaveBeenCalledTimes(17);
    await service.logo(makeReceipt({ logoSha256: 'sha-0' }));
    expect(logoFind).toHaveBeenCalledTimes(17);
    await service.logo(makeReceipt({ logoSha256: 'sha-1' }));
    expect(logoFind).toHaveBeenCalledTimes(18);

    // Oversized buffer (> 8 MB) is returned directly without caching.
    const bigBuf = new Uint8Array(8 * 1024 * 1024 + 1);
    const bigFind = vi.fn().mockResolvedValue({ data: bigBuf });
    const bigService = makeService({ logoFind: bigFind });
    await bigService.logo(makeReceipt({ logoSha256: 'huge' }));
    await bigService.logo(makeReceipt({ logoSha256: 'huge' }));
    expect(bigFind).toHaveBeenCalledTimes(2);
  });

  it('enforces 8 MB total byte-cap eviction across entries', async () => {
    const fiveMb = new Uint8Array(5 * 1024 * 1024);
    const logoFind = vi.fn().mockResolvedValue({ data: fiveMb });
    const service = makeService({ logoFind });

    await service.logo(makeReceipt({ logoSha256: 'big-a' }));
    await service.logo(makeReceipt({ logoSha256: 'big-b' })); // evicts big-a (5 + 5 > 8 MB)
    expect(logoFind).toHaveBeenCalledTimes(2);

    // big-b stays cached; big-a was evicted and must refetch.
    await service.logo(makeReceipt({ logoSha256: 'big-b' }));
    expect(logoFind).toHaveBeenCalledTimes(2);
    await service.logo(makeReceipt({ logoSha256: 'big-a' }));
    expect(logoFind).toHaveBeenCalledTimes(3);
  });
});
