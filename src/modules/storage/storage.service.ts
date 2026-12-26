import { BadRequestException, Injectable, PayloadTooLargeException, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { S3Client, S3File } from 'bun';
import { promises as fs } from 'fs';
import { dirname, join, resolve } from 'path';
import sharp from 'sharp';
import { randomUUID } from 'crypto';

const MAX_LOCAL_UPLOAD_BYTES = 15 * 1024 * 1024; // 15MB — admin temp uploads only

/**
 * Resolves the local upload dir identically for the static server (main.ts)
 * and file reads/writes (localPathForKey). resolve — never join — so an
 * absolute LOCAL_UPLOAD_DIR is honored instead of being nested under cwd.
 */
export function resolveLocalUploadDir(uploadDirEnv: string | undefined, cwd: string): string {
  return resolve(cwd, uploadDirEnv || './uploads');
}
// Local-driver key namespace. The `local/` prefix is what distinguishes
// disk-stored files from R2 keys everywhere (read URLs, deletes, finalize),
// so R2-hosted assets (e.g. property images) keep resolving to R2 even when
// the local driver is active.
const LOCAL_KEY_PREFIX = 'local/';
const LOCAL_TEMP_PREFIX = 'local/temp/';
const TEMP_KEY_PATTERN = /^local\/temp\/[A-Za-z0-9][A-Za-z0-9._-]*$/;

@Injectable()
export class StorageService {
  private s3Client: S3Client;
  private bucketName: string;

  constructor(private configService: ConfigService) {
    const getEnv = (key: string, fallback: string) => {
      return process.env[key] || this.configService.get<string>(key) || fallback;
    };

    this.bucketName = getEnv('R2_BUCKET_NAME', 'majestan-assets');
    const accountId = getEnv('R2_ACCOUNT_ID', 'account-id-placeholder');
    
    console.log(`[StorageService] Initializing R2 Client with Account ID: ${accountId}`);
    
    this.s3Client = new S3Client({
      accessKeyId: getEnv('R2_ACCESS_KEY_ID', 'placeholder-access-key'),
      secretAccessKey: getEnv('R2_SECRET_ACCESS_KEY', 'placeholder-secret-key'),
      bucket: this.bucketName,
      endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    });
  }

  /** Receive image bytes in memory and write directly to R2, including in local-driver mode. */
  async uploadOpenGraphImage(body: AsyncIterable<Uint8Array>, contentType: string, folder = 'uploads/seo/opengraph') {
    const extensions: Record<string, string> = {
      'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp',
    };
    const mime = contentType.split(';')[0].trim().toLowerCase();
    if (!extensions[mime]) throw new BadRequestException('Choose a JPEG, PNG or WebP image');
    const publicUrl = process.env.R2_PUBLIC_URL || this.configService.get<string>('R2_PUBLIC_URL');
    if (!publicUrl) throw new ServiceUnavailableException('R2 public image URL is not configured');
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of body) {
      size += chunk.byteLength;
      if (size > 5 * 1024 * 1024) throw new PayloadTooLargeException('Image must be 5 MB or smaller');
      chunks.push(Buffer.from(chunk));
    }
    if (!size) throw new BadRequestException('Choose an image to upload');
    const buffer = Buffer.concat(chunks);
    let format: string | undefined;
    try {
      const metadata = await sharp(buffer, { limitInputPixels: 40000000 }).metadata();
      format = metadata.format;
    } catch {
      throw new BadRequestException('This file is not a readable image');
    }
    const expectedFormat = mime === 'image/jpeg' ? 'jpeg' : extensions[mime];
    if (format !== expectedFormat) throw new BadRequestException('Image content does not match its file type');
    const key = `${folder}/${randomUUID()}.${extensions[mime]}`;
    try {
      await this.s3Client.write(key, buffer, { type: mime });
    } catch {
      throw new ServiceUnavailableException('Image upload failed. Please retry.');
    }
    return { key, url: `${publicUrl.replace(/\/$/, '')}/${key}` };
  }

  /**
   * Storage driver: 'r2' (default, production/staging/VPS) or 'local'
   * (local dev: files land in LOCAL_UPLOAD_DIR, served by this API).
   */
  private get storageDriver(): 'r2' | 'local' {
    const raw =
      process.env.STORAGE_DRIVER || this.configService.get<string>('STORAGE_DRIVER') || 'r2';
    return raw.toLowerCase() === 'local' ? 'local' : 'r2';
  }

  isLocalDriver(): boolean {
    return this.storageDriver === 'local';
  }

  private localUploadDir(): string {
    return resolveLocalUploadDir(
      process.env.LOCAL_UPLOAD_DIR || this.configService.get<string>('LOCAL_UPLOAD_DIR'),
      process.cwd(),
    );
  }

  private localBaseUrl(): string {
    const base =
      process.env.LOCAL_UPLOAD_BASE_URL || this.configService.get<string>('LOCAL_UPLOAD_BASE_URL');
    if (base) return base.endsWith('/') ? base.slice(0, -1) : base;
    const port = this.configService.get<number>('app.port') ?? 5000;
    return `http://localhost:${port}`;
  }

  private localApiPrefix(): string {
    const prefix = this.configService.get<string>('app.apiPrefix') ?? 'api/v1';
    return prefix.replace(/^\/+|\/+$/g, '');
  }

  private localPathForKey(key: string): string {
    return join(this.localUploadDir(), key);
  }

  /**
   * Generates a pre-signed URL for client-side uploads directly to Cloudflare R2
   * using Bun's native high-performance S3 client.
   * On the local driver it returns a same-origin PUT target instead — the
   * browser flow is identical, only the destination differs.
   */
  async generatePresignedUrl(fileName: string, fileType: string): Promise<{ url: string; key: string }> {
    if (this.isLocalDriver()) {
      const key = `local/temp/${Date.now()}-${fileName.replace(/[^a-zA-Z0-9.-]/g, '_')}`;
      const url = `${this.localBaseUrl()}/${this.localApiPrefix()}/admin/media/upload-temp?key=${encodeURIComponent(key)}`;
      return { url, key };
    }

    const key = `uploads/temp/${Date.now()}-${fileName.replace(/[^a-zA-Z0-9.-]/g, '_')}`;

    // URL expires in 15 minutes (900 seconds)
    const url = this.s3Client.presign(key, {
      method: "PUT",
      expiresIn: 900,
      type: fileType,
    });

    return { url, key };
  }

  /**
   * Writes a raw upload body to local disk (local driver only).
   * The key must be a temp key minted by generatePresignedUrl — anything else
   * (including path traversal) is rejected.
   */
  async writeLocalTempFile(
    key: string,
    body: AsyncIterable<Uint8Array>,
  ): Promise<{ key: string }> {
    if (!key || !TEMP_KEY_PATTERN.test(key)) {
      throw new BadRequestException('Invalid upload key');
    }
    const dest = this.localPathForKey(key);
    await fs.mkdir(dirname(dest), { recursive: true });
    let bytes = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of body) {
      const buf = Buffer.from(chunk);
      bytes += buf.length;
      if (bytes > MAX_LOCAL_UPLOAD_BYTES) {
        throw new PayloadTooLargeException('File too large (max 15MB)');
      }
      chunks.push(buf);
    }
    if (bytes === 0) {
      throw new BadRequestException('Empty upload body');
    }
    await fs.writeFile(dest, Buffer.concat(chunks));
    return { key };
  }

  /**
   * Generates a URL for reading a file from R2.
   * If R2_PUBLIC_URL is configured, returns the public URL.
   * Otherwise falls back to a 7-day presigned GET URL.
   */
  generateReadUrl(key: string): string {
    // If it's already a full URL, return as-is
    if (key.startsWith('http://') || key.startsWith('https://')) return key;

    // Disk-stored files live under the local/ namespace and resolve to the
    // local base URL — in ANY driver mode, so R2-hosted assets (e.g. property
    // images) keep resolving to R2 even when the local driver is active.
    if (key === 'local' || key.startsWith(LOCAL_KEY_PREFIX)) {
      return `${this.localBaseUrl()}/${key}`;
    }

    const publicUrl = process.env.R2_PUBLIC_URL || this.configService.get<string>('R2_PUBLIC_URL');
    if (publicUrl) {
      // Ensure no double slashes between URL and key
      const baseUrl = publicUrl.endsWith('/') ? publicUrl.slice(0, -1) : publicUrl;
      const fileKey = key.startsWith('/') ? key.slice(1) : key;
      return `${baseUrl}/${fileKey}`;
    }

    return this.s3Client.presign(key, {
      method: "GET",
      expiresIn: 604800, // 7 days
    });
  }

  /**
   * Deletes a single file — from local disk for local/ namespaced keys,
   * from R2 otherwise.
   */
  async deleteFile(key: string): Promise<void> {
    if (!key || key.startsWith('http://') || key.startsWith('https://')) return;
    if (key === 'local' || key.startsWith(LOCAL_KEY_PREFIX)) {
      try {
        await fs.unlink(this.localPathForKey(key));
      } catch (err) {
        console.error(`[StorageService] Failed to delete local file: ${key}`, err);
      }
      return;
    }
    try {
      await this.s3Client.delete(key);
    } catch (err) {
      console.error(`[StorageService] Failed to delete R2 file: ${key}`, err);
    }
  }

  /**
   * Deletes multiple files from R2 in parallel by their keys.
   */
  async deleteFiles(keys: string[]): Promise<void> {
    const validKeys = keys.filter(k => k && !k.startsWith('http://') && !k.startsWith('https://'));
    if (validKeys.length === 0) return;
    await Promise.all(validKeys.map(key => this.deleteFile(key)));
  }

  /** Promote a raw temp upload without changing its contents. */
  async moveFile(originalKey: string, mimeType = 'application/octet-stream', retainOriginal = false): Promise<string> {
    if (!originalKey || (!originalKey.startsWith('uploads/temp/') && !originalKey.startsWith(LOCAL_TEMP_PREFIX))) {
      return originalKey;
    }

    const filename = originalKey.split('/').pop() || `${Date.now()}`;
    const finalKey = `${originalKey.startsWith(LOCAL_TEMP_PREFIX) ? 'local' : 'uploads'}/properties/${filename}`;
    if (originalKey.startsWith(LOCAL_TEMP_PREFIX) && this.isLocalDriver()) {
      await fs.mkdir(dirname(this.localPathForKey(finalKey)), { recursive: true });
      await fs.copyFile(this.localPathForKey(originalKey), this.localPathForKey(finalKey));
    } else {
      await this.s3Client.write(finalKey, this.s3Client.file(originalKey), { type: mimeType });
    }
    if (!retainOriginal) await this.deleteFile(originalKey);
    return finalKey;
  }

  /**
   * Processes an image via imgproxy and uploads the optimized webp to R2 final destination.
   */
  async processAndUploadImage(originalKey: string, retainOriginal = false): Promise<string> {
    if (originalKey.startsWith(LOCAL_TEMP_PREFIX) && this.isLocalDriver()) {
      const filename = originalKey.split('/').pop()!;
      const finalKey = `local/properties/${filename.replace(/\.[^/.]+$/, '')}.webp`;
      await fs.mkdir(dirname(this.localPathForKey(finalKey)), { recursive: true });
      await sharp(this.localPathForKey(originalKey))
        .resize(1920, 1080, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 85 }).toFile(this.localPathForKey(finalKey));
      return finalKey;
    }
    if (!originalKey.includes('uploads/temp/')) return originalKey;

    const publicUrl = process.env.R2_PUBLIC_URL || this.configService.get<string>('R2_PUBLIC_URL');
    if (!publicUrl) {
      console.warn('[StorageService] R2_PUBLIC_URL missing. Skipping imgproxy.');
      return originalKey;
    }
    
    const baseUrl = publicUrl.endsWith('/') ? publicUrl.slice(0, -1) : publicUrl;
    const fileUrl = `${baseUrl}/${originalKey}`;
    // Final key: uploads/temp/x.jpg becomes uploads/properties/x.webp
    const filename = originalKey.split('/').pop() || Date.now().toString();
    const finalKey = `uploads/properties/${filename.replace(/\.[^/.]+$/, '')}.webp`;

    // Compress, webp, and watermark.
    // Watermark is barely-visible by design: the SVG itself is solid black
    // (no built-in opacity), so imgproxy opacity stays low (~0.15), centered
    // (ce), scale 0.5 (half the image width)
    const processingString = 'rs:fit:1920:1080:0/q:85/wm:0.15:ce:0:0:0.5/format:webp';
    const imgproxyUrl = `http://imgproxy:8080/insecure/${processingString}/plain/${fileUrl}`;

    try {
      const response = await fetch(imgproxyUrl);
      if (!response.ok) {
        throw new Error(`Imgproxy failed: ${response.status} ${response.statusText}`);
      }
      if (!response.body) {
        throw new Error('Imgproxy returned empty body');
      }

      // Read as Blob — Bun S3Client accepts Blob natively without a JS-side buffer copy
      const blob = await response.blob();
      await this.s3Client.write(finalKey, blob, {
        type: 'image/webp'
      });

      // Fire and forget delete of the raw original temp file
      if (!retainOriginal) this.deleteFile(originalKey).catch(console.error);

      return finalKey;
    } catch (err) {
      console.error(`[StorageService] Failed to process image ${originalKey} via imgproxy`, err);
      // An editor saved twice sends the temp key again after the first save
      // converted and deleted it: use the converted copy, not the dead temp URL.
      if (await this.s3Client.exists(finalKey).catch(() => false)) return finalKey;
      // Fallback: if imgproxy fails, just use the original temp file
      return originalKey;
    }
  }

  private imgproxyBase(): string {
    return process.env.IMGPROXY_URL || 'http://imgproxy:8080';
  }

  /**
   * Ad-creative finalize: imgproxy fit-bounds + webp, deliberately WITHOUT
   * any watermark param. Bounds cap the long edge; fit never crops, so the
   * composition uploaded from CRM survives. `bounds` comes from the ad
   * placement spec; the default is the hero's 32:9 desktop / 4:5 mobile.
   */
  async processAdImage(
    originalKey: string,
    slot: 'desktop' | 'mobile',
    bounds: { width: number; height: number } = slot === 'desktop' ? { width: 1920, height: 540 } : { width: 1080, height: 1350 },
  ): Promise<string> {
    if (!originalKey.includes('uploads/temp/') && !originalKey.startsWith(LOCAL_TEMP_PREFIX)) return originalKey;

    // Local driver: same fit-bounds + webp finalize, processed with sharp on
    // disk instead of imgproxy + R2.
    if (this.isLocalDriver()) {
      const filename = originalKey.split('/').pop() || Date.now().toString();
      const finalKey = `local/ads/${filename.replace(/\.[^/.]+$/, '')}.webp`;
      await fs.mkdir(dirname(this.localPathForKey(finalKey)), { recursive: true });
      await sharp(this.localPathForKey(originalKey))
        .resize(bounds.width, bounds.height, { fit: 'inside' })
        .webp({ quality: 82 })
        .toFile(this.localPathForKey(finalKey));
      await this.deleteFile(originalKey);
      return finalKey;
    }

    const publicUrl = process.env.R2_PUBLIC_URL || this.configService.get<string>('R2_PUBLIC_URL');
    if (!publicUrl) {
      console.warn('[StorageService] R2_PUBLIC_URL missing. Skipping ad finalize.');
      return originalKey;
    }

    const baseUrl = publicUrl.endsWith('/') ? publicUrl.slice(0, -1) : publicUrl;
    const fileUrl = `${baseUrl}/${originalKey}`;
    const fit = `rs:fit:${bounds.width}:${bounds.height}:0`;
    // NOTE (imgproxy v4): keep the explicit `@webp` extension suffix so the
    // result format is unambiguous (IMGPROXY_ENFORCE_WEBP=true still rejects
    // ambiguous format negotiation on this stack).
    const imgproxyUrl = `${this.imgproxyBase()}/insecure/${fit}/q:82/format:webp/plain/${fileUrl}@webp`;

    try {
      const response = await fetch(imgproxyUrl);
      if (!response.ok) {
        throw new Error(`Imgproxy ad finalize failed: ${response.status}`);
      }
      const filename = originalKey.split('/').pop() || Date.now().toString();
      const finalKey = `uploads/ads/${filename.replace(/\.[^/.]+$/, '')}.webp`;
      const blob = await response.blob();
      await this.s3Client.write(finalKey, blob, { type: 'image/webp' });
      this.deleteFile(originalKey).catch(console.error);
      return finalKey;
    } catch (err) {
      console.error(`[StorageService] Failed to finalize ad image ${originalKey} via imgproxy`, err);
      // Fallback: same rationale as processCoverImage — never fail the
      // enclosing save because processing is unavailable.
      return originalKey;
    }
  }

  /**
   * Project-cover finalize: exact-ratio crop + compress + webp, deliberately
   * WITHOUT any watermark param. Desktop covers come out exactly 16:9
   * (1920×1080), mobile covers exactly 4:5 (1080×1350) — `fill` crops (center)
   * rather than fitting, so the stored file always matches its design slot.
   */
  async processCoverImage(originalKey: string, slot: 'desktop' | 'mobile'): Promise<string> {
    if (!originalKey.includes('uploads/temp/') && !originalKey.startsWith(LOCAL_TEMP_PREFIX)) return originalKey;

    const bounds = slot === 'desktop' ? { width: 1920, height: 1080 } : { width: 1080, height: 1350 };

    // Local driver: same exact-crop + webp finalize, processed with sharp on
    // disk instead of imgproxy + R2.
    if (this.isLocalDriver()) {
      const filename = originalKey.split('/').pop() || Date.now().toString();
      const finalKey = `local/properties/${filename.replace(/\.[^/.]+$/, '')}.webp`;
      await fs.mkdir(dirname(this.localPathForKey(finalKey)), { recursive: true });
      await sharp(this.localPathForKey(originalKey))
        .resize(bounds.width, bounds.height, { fit: 'cover', position: 'centre' })
        .webp({ quality: 85 })
        .toFile(this.localPathForKey(finalKey));
      await this.deleteFile(originalKey);
      return finalKey;
    }

    const publicUrl = process.env.R2_PUBLIC_URL || this.configService.get<string>('R2_PUBLIC_URL');
    if (!publicUrl) {
      console.warn('[StorageService] R2_PUBLIC_URL missing. Skipping cover finalize.');
      return originalKey;
    }

    const baseUrl = publicUrl.endsWith('/') ? publicUrl.slice(0, -1) : publicUrl;
    const fileUrl = `${baseUrl}/${originalKey}`;
    // NOTE (imgproxy v4): keep the explicit `@webp` extension suffix so the
    // result format is unambiguous (same convention as processAdImage).
    const imgproxyUrl = `${this.imgproxyBase()}/insecure/rs:fill:${bounds.width}:${bounds.height}:0/q:85/format:webp/plain/${fileUrl}@webp`;

    try {
      const response = await fetch(imgproxyUrl);
      if (!response.ok) {
        throw new Error(`Imgproxy cover finalize failed: ${response.status}`);
      }
      const filename = originalKey.split('/').pop() || Date.now().toString();
      const finalKey = `uploads/properties/${filename.replace(/\.[^/.]+$/, '')}.webp`;
      const blob = await response.blob();
      await this.s3Client.write(finalKey, blob, { type: 'image/webp' });
      this.deleteFile(originalKey).catch(console.error);
      return finalKey;
    } catch (err) {
      console.error(`[StorageService] Failed to finalize cover ${originalKey} via imgproxy`, err);
      // Fallback: the raw temp file is already in R2 and serves fine — never
      // fail the enclosing save because processing is unavailable (e.g.
      // imgproxy hostname unresolvable from a host-run backend).
      return originalKey;
    }
  }

  /**
   * Builder logo finalize: square/inside fit (up to 512x512) + webp, no watermark.
   */
  async processBuilderLogo(originalKey: string): Promise<string> {
    if (!originalKey.includes('uploads/temp/') && !originalKey.startsWith(LOCAL_TEMP_PREFIX)) return originalKey;

    if (this.isLocalDriver()) {
      const filename = originalKey.split('/').pop() || Date.now().toString();
      const finalKey = `local/builders/${filename.replace(/\.[^/.]+$/, '')}.webp`;
      await fs.mkdir(dirname(this.localPathForKey(finalKey)), { recursive: true });
      await sharp(this.localPathForKey(originalKey))
        .resize(512, 512, { fit: 'inside' })
        .webp({ quality: 85 })
        .toFile(this.localPathForKey(finalKey));
      await this.deleteFile(originalKey);
      return finalKey;
    }

    const publicUrl = process.env.R2_PUBLIC_URL || this.configService.get<string>('R2_PUBLIC_URL');
    if (!publicUrl) {
      console.warn('[StorageService] R2_PUBLIC_URL missing. Skipping builder logo finalize.');
      return originalKey;
    }

    const baseUrl = publicUrl.endsWith('/') ? publicUrl.slice(0, -1) : publicUrl;
    const fileUrl = `${baseUrl}/${originalKey}`;
    const imgproxyUrl = `${this.imgproxyBase()}/insecure/rs:fit:512:512:0/q:85/format:webp/plain/${fileUrl}@webp`;

    const response = await fetch(imgproxyUrl);
    if (!response.ok) {
      throw new Error(`Imgproxy builder logo finalize failed: ${response.status}`);
    }
    const filename = originalKey.split('/').pop() || Date.now().toString();
    const finalKey = `uploads/builders/${filename.replace(/\.[^/.]+$/, '')}.webp`;
    const blob = await response.blob();
    await this.s3Client.write(finalKey, blob, { type: 'image/webp' });
    this.deleteFile(originalKey).catch(console.error);
    return finalKey;
  }

  async getImageDimensions(fileUrl: string): Promise<{ width: number; height: number }> {
    // Disk-stored files (local/ namespace) are measured with sharp instead
    // of imgproxy — in any driver mode.
    const basePrefix = `${this.localBaseUrl()}/`;
    if (fileUrl.startsWith(basePrefix) && fileUrl.slice(basePrefix.length).startsWith(LOCAL_KEY_PREFIX)) {
      const meta = await sharp(this.localPathForKey(fileUrl.slice(basePrefix.length))).metadata();
      if (!meta.width || !meta.height) {
        throw new Error('Local image missing width/height');
      }
      return { width: meta.width, height: meta.height };
    }

    // R2-hosted temp uploads: download the bytes and probe with sharp.
    // (imgproxy v4 on this stack has no JSON info endpoint for OSS — `/info`
    // is a top-level path that returns the IMAGE bytes, and
    // `/insecure/info/...` parses `info` as a format option and always 404s
    // ("Multiple formats are specified"), which used to surface to the CRM
    // as a 502 on ad image upload.)
    const response = await fetch(fileUrl, { signal: AbortSignal.timeout(30000) });
    if (!response.ok) {
      throw new Error(`Image download failed: ${response.status}`);
    }
    const meta = await sharp(Buffer.from(await response.arrayBuffer())).metadata();
    if (!meta.width || !meta.height) {
      throw new Error('Image info missing width/height');
    }
    return { width: meta.width, height: meta.height };
  }

  /**
   * Transforms an array of image objects by resolving their keys to signed read URLs.
   */
  resolveImageUrls<T extends { imageUrl?: string; imageKey?: string }>(images: T[]): T[] {
    return images.map(img => ({
      ...img,
      imageUrl: img.imageUrl ? this.generateReadUrl(img.imageUrl) : img.imageUrl,
    }));
  }
}
