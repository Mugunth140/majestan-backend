jest.mock(
  'bun',
  () => ({
    S3Client: jest.fn().mockImplementation(() => ({
      presign: jest.fn(),
      write: jest.fn(),
      delete: jest.fn(),
    })),
    S3File: jest.fn(),
  }),
  { virtual: true },
);

import { StorageService, resolveLocalUploadDir } from './storage.service';

describe('StorageService.processAdImage', () => {
  const OLD_ENV = { ...process.env };
  beforeEach(() => {
    process.env.R2_PUBLIC_URL = 'https://cdn.example';
    process.env.R2_BUCKET_NAME = 'test-bucket';
    process.env.R2_ACCOUNT_ID = 'test-acct';
    process.env.R2_ACCESS_KEY_ID = 'k';
    process.env.R2_SECRET_ACCESS_KEY = 's';
    global.fetch = jest.fn() as any;
  });
  afterEach(() => {
    process.env = { ...OLD_ENV };
    jest.restoreAllMocks();
  });

  it('passes non-temp keys through untouched', async () => {
    const svc = new StorageService({ get: () => undefined } as any);
    await expect(svc.processAdImage('uploads/ads/old.webp', 'desktop')).resolves.toBe(
      'uploads/ads/old.webp',
    );
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('finalizes temp keys to uploads/ads webp WITHOUT any watermark param', async () => {
    const webp = new Blob(['fake'], { type: 'image/webp' });
    global.fetch = jest.fn().mockResolvedValue({ ok: true, blob: async () => webp } as any) as any;
    const write = jest.fn().mockResolvedValue(undefined);
    const del = jest.fn().mockResolvedValue(undefined);
    const svc = new StorageService({ get: () => undefined } as any);
    (svc as any).s3Client = { write, delete: del };
    const out = await svc.processAdImage('uploads/temp/123-a.png', 'desktop');
    expect(out).toBe('uploads/ads/123-a.webp');
    const url = (global.fetch as unknown as jest.Mock).mock.calls[0][0] as string;
    expect(url).toContain('rs:fit:1920:540:0');
    expect(url).toContain('/format:webp');
    expect(url.endsWith('@webp')).toBe(true);
    expect(url).not.toContain('wm:');
    expect(url).not.toContain('watermark');
    expect(write).toHaveBeenCalledWith('uploads/ads/123-a.webp', webp, { type: 'image/webp' });
  });

    it('reads R2-hosted image dimensions by downloading bytes and probing with sharp (no imgproxy info endpoint)', async () => {    const sharp = require('sharp');
    const png = await sharp({
      create: { width: 3200, height: 900, channels: 3, background: { r: 1, g: 2, b: 3 } },
    })
      .png()
      .toBuffer();
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      arrayBuffer: async () => png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength),
    } as any) as any;
    const svc = new StorageService({ get: () => undefined } as any);
    await expect(svc.getImageDimensions('https://cdn.example/x.png')).resolves.toEqual({
      width: 3200,
      height: 900,
    });
    const url = (global.fetch as unknown as jest.Mock).mock.calls[0][0] as string;
    // Regression: /insecure/info/... parses `info` as a format option on
    // imgproxy v4 and always 404s ("Multiple formats are specified"),
    // which the CRM proxy mapped to a 502 on ad image upload.
    expect(url).toBe('https://cdn.example/x.png');
  });
});

describe('resolveLocalUploadDir', () => {
  it('honors an absolute dir instead of nesting it under cwd', () => {
    expect(resolveLocalUploadDir('/uploads', '/app')).toBe('/uploads');
  });

  it('resolves a relative dir against cwd (the static-server default)', () => {
    expect(resolveLocalUploadDir('./uploads', '/app')).toBe('/app/uploads');
    expect(resolveLocalUploadDir(undefined, '/app')).toBe('/app/uploads');
  });
});

describe('StorageService local driver', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');

  const OLD_ENV = { ...process.env };
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storage-local-'));
    process.env.STORAGE_DRIVER = 'local';
    process.env.LOCAL_UPLOAD_DIR = tmpDir;
    process.env.LOCAL_UPLOAD_BASE_URL = 'http://localhost:5000';
    delete process.env.R2_PUBLIC_URL;
  });
  afterEach(() => {
    process.env = { ...OLD_ENV };
    fs.rmSync(tmpDir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  const makeSvc = () => new StorageService({ get: () => undefined } as any);

  it('finalizes a local owner photo to webp while retaining its staging file for retries', async () => {
    const sharp = require('sharp');
    const key = 'local/temp/123-owner-11-12345678-1234-1234-1234-123456789abc-photo.png';
    const input = await sharp({ create: { width: 160, height: 90, channels: 3, background: 'white' } }).png().toBuffer();
    const svc = makeSvc();
    async function* bytes() { yield input; }
    await svc.writeLocalTempFile(key, bytes());
    const result = await svc.processAndUploadImage(key);
    expect(result).toBe('local/properties/123-owner-11-12345678-1234-1234-1234-123456789abc-photo.webp');
    expect((await sharp(path.join(tmpDir, result)).metadata()).format).toBe('webp');
    expect(fs.existsSync(path.join(tmpDir, key))).toBe(true);
  });

  it('generatePresignedUrl returns a same-origin PUT url without touching S3', async () => {
    const svc = makeSvc();
    const presign = jest.fn();
    (svc as any).s3Client = { presign, write: jest.fn(), delete: jest.fn() };
    const out = await svc.generatePresignedUrl('banner.png', 'image/png');
    expect(out.key).toMatch(/^local\/temp\//);
    expect(out.url.startsWith('http://localhost:5000/api/v1/admin/media/upload-temp?key=')).toBe(true);
    expect(presign).not.toHaveBeenCalled();
  });

  it('generateReadUrl returns base+key for local keys', () => {
    const svc = makeSvc();
    expect(svc.generateReadUrl('local/ads/x.webp')).toBe(
      'http://localhost:5000/local/ads/x.webp',
    );
  });

  it('generateReadUrl keeps R2-hosted keys on R2 even in local mode', () => {
    const svc = makeSvc();
    (svc as any).s3Client = {
      presign: jest.fn(() => 'https://r2.test/presigned'),
      write: jest.fn(),
      delete: jest.fn(),
    };
    expect(svc.generateReadUrl('uploads/properties/x.webp')).toBe('https://r2.test/presigned');
  });

  it('deleteFile removes the file from disk', async () => {
    const svc = makeSvc();
    const key = 'local/temp/gone.png';
    fs.mkdirSync(path.join(tmpDir, 'local/temp'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, key), 'data');
    await svc.deleteFile(key);
    expect(fs.existsSync(path.join(tmpDir, key))).toBe(false);
  });

  it('processAdImage resizes to slot bounds as webp via sharp', async () => {
    const sharp = require('sharp');
    const svc = makeSvc();
    fs.mkdirSync(path.join(tmpDir, 'local/temp'), { recursive: true });
    await sharp({
      create: { width: 3200, height: 900, channels: 3, background: { r: 1, g: 2, b: 3 } },
    })
      .png()
      .toFile(path.join(tmpDir, 'local/temp/t.png'));
    const out = await svc.processAdImage('local/temp/t.png', 'desktop');
    expect(out).toBe('local/ads/t.webp');
    const meta = await sharp(path.join(tmpDir, out)).metadata();
    expect(meta.format).toBe('webp');
    expect(meta.width).toBeLessThanOrEqual(1920);
    expect(meta.height).toBeLessThanOrEqual(540);
    expect(fs.existsSync(path.join(tmpDir, 'local/temp/t.png'))).toBe(false);
  });

  it('getImageDimensions reads local file dimensions', async () => {
    const sharp = require('sharp');
    const svc = makeSvc();
    fs.mkdirSync(path.join(tmpDir, 'local/temp'), { recursive: true });
    await sharp({
      create: { width: 800, height: 1000, channels: 3, background: { r: 4, g: 5, b: 6 } },
    })
      .png()
      .toFile(path.join(tmpDir, 'local/temp/m.png'));
    await expect(
      svc.getImageDimensions('http://localhost:5000/local/temp/m.png'),
    ).resolves.toEqual({ width: 800, height: 1000 });
  });
});

describe('StorageService.processCoverImage', () => {
  const OLD_ENV = { ...process.env };
  beforeEach(() => {
    process.env.R2_PUBLIC_URL = 'https://cdn.example';
    process.env.R2_BUCKET_NAME = 'test-bucket';
    process.env.R2_ACCOUNT_ID = 'test-acct';
    process.env.R2_ACCESS_KEY_ID = 'k';
    process.env.R2_SECRET_ACCESS_KEY = 's';
    delete process.env.STORAGE_DRIVER;
    global.fetch = jest.fn() as any;
  });
  afterEach(() => {
    process.env = { ...OLD_ENV };
    jest.restoreAllMocks();
  });

  const mockFetchOk = () => {
    const webp = new Blob(['fake'], { type: 'image/webp' });
    global.fetch = jest.fn().mockResolvedValue({ ok: true, blob: async () => webp } as any) as any;
  };

  const mockSvc = () => {
    const svc = new StorageService({ get: () => undefined } as any);
    (svc as any).s3Client = { write: jest.fn().mockResolvedValue(undefined), delete: jest.fn().mockResolvedValue(undefined) };
    return svc;
  };

  it('passes non-temp keys through untouched', async () => {
    const svc = mockSvc();
    await expect(svc.processCoverImage('uploads/properties/old.webp', 'desktop')).resolves.toBe(
      'uploads/properties/old.webp',
    );
    await expect(svc.processCoverImage('uploads/properties/old.webp', 'mobile')).resolves.toBe(
      'uploads/properties/old.webp',
    );
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('crops desktop covers to exactly 16:9 webp WITHOUT any watermark param', async () => {
    mockFetchOk();
    const svc = mockSvc();
    const out = await svc.processCoverImage('uploads/temp/123-cover.png', 'desktop');
    expect(out).toBe('uploads/properties/123-cover.webp');
    const url = (global.fetch as unknown as jest.Mock).mock.calls[0][0] as string;
    expect(url).toContain('rs:fill:1920:1080:0');
    expect(url).toContain('/format:webp');
    expect(url.endsWith('@webp')).toBe(true);
    expect(url).not.toContain('wm:');
    expect(url).not.toContain('watermark');
  });

  it('crops mobile covers to exactly 4:5 webp WITHOUT any watermark param', async () => {
    mockFetchOk();
    const svc = mockSvc();
    const out = await svc.processCoverImage('uploads/temp/123-mobile.png', 'mobile');
    expect(out).toBe('uploads/properties/123-mobile.webp');
    const url = (global.fetch as unknown as jest.Mock).mock.calls[0][0] as string;
    expect(url).toContain('rs:fill:1080:1350:0');
    expect(url).toContain('/format:webp');
    expect(url.endsWith('@webp')).toBe(true);
    expect(url).not.toContain('wm:');
    expect(url).not.toContain('watermark');
  });

  it('falls back to the temp key when imgproxy is unreachable, never throwing', async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error('ENOTFOUND imgproxy')) as any;
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const svc = mockSvc();
    await expect(
      svc.processCoverImage('uploads/temp/123-cover.png', 'desktop'),
    ).resolves.toBe('uploads/temp/123-cover.png');
    await expect(
      svc.processCoverImage('uploads/temp/123-mobile.png', 'mobile'),
    ).resolves.toBe('uploads/temp/123-mobile.png');
    await expect(
      svc.processAdImage('uploads/temp/123-ad.png', 'desktop'),
    ).resolves.toBe('uploads/temp/123-ad.png');
    expect(consoleSpy).toHaveBeenCalled();
    consoleSpy.mockRestore();
  });
});

describe('StorageService.processAndUploadImage', () => {
  const OLD_ENV = { ...process.env };
  afterEach(() => {
    process.env = { ...OLD_ENV };
    jest.restoreAllMocks();
  });

  it.each([
    [true, 'uploads/properties/1-plan.webp'],
    [false, 'uploads/temp/1-plan.jpg'],
  ])('when the temp file is gone and a converted copy exists=%s, returns %s', async (exists, expected) => {
    process.env.R2_PUBLIC_URL = 'https://cdn.example';
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 404, statusText: 'Not Found' }) as any;
    const svc = new StorageService({ get: () => undefined } as any);
    const existsFn = jest.fn().mockResolvedValue(exists);
    (svc as any).s3Client = { exists: existsFn };
    await expect(svc.processAndUploadImage('uploads/temp/1-plan.jpg')).resolves.toBe(expected);
    expect(existsFn).toHaveBeenCalledWith('uploads/properties/1-plan.webp');
  });
});
