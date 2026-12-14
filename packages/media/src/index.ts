import path from 'node:path';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { z } from 'zod';

export const outboundAttachmentSchema = z.object({
  storageKey: z.string().min(1).max(1000),
  mediaType: z.enum(['IMAGE', 'DOCUMENT', 'AUDIO', 'VIDEO']),
  contentType: z.string().min(1).max(255),
  fileName: z.string().min(1).max(255),
  byteSize: z
    .number()
    .int()
    .positive()
    .max(25 * 1024 * 1024),
});
export type OutboundAttachment = z.infer<typeof outboundAttachmentSchema>;
export const mediaReferenceSchema = outboundAttachmentSchema.extend({
  tenantId: z.guid(),
});
export type MediaReference = z.infer<typeof mediaReferenceSchema>;
export function localMediaPath(root: string, reference: MediaReference): string {
  const resolvedRoot = path.resolve(root);
  const tenantRoot = path.resolve(resolvedRoot, reference.tenantId);
  // The tenant segment itself must stay under the media root: a crafted
  // tenantId ('../../etc') must not relocate the tenant root, even if a
  // caller bypassed mediaReferenceSchema.
  if (!tenantRoot.startsWith(`${resolvedRoot}${path.sep}`))
    throw new Error('Invalid local media tenant');
  const target = path.resolve(tenantRoot, reference.storageKey);
  if (!target.startsWith(`${tenantRoot}${path.sep}`))
    throw new Error('Invalid local media storage key');
  return target;
}

/**
 * Content types accepted for tenant media uploads, mapped to the media
 * kind they may claim. SVG/HTML are deliberately absent: both are script
 * carriers and would be stored-XSS the moment anything serves the bytes.
 */
export const MEDIA_CONTENT_TYPES: Readonly<Record<string, OutboundAttachment['mediaType']>> = {
  'image/png': 'IMAGE',
  'image/jpeg': 'IMAGE',
  'image/gif': 'IMAGE',
  'image/webp': 'IMAGE',
  'audio/ogg': 'AUDIO',
  'audio/mpeg': 'AUDIO',
  'audio/wav': 'AUDIO',
  'audio/x-wav': 'AUDIO',
  'video/mp4': 'VIDEO',
  'application/pdf': 'DOCUMENT',
  'application/zip': 'DOCUMENT',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'DOCUMENT',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'DOCUMENT',
  'text/plain': 'DOCUMENT',
};

function startsWithBytes(bytes: Uint8Array, signature: readonly number[], offset = 0): boolean {
  return signature.every((byte, index) => bytes[offset + index] === byte);
}

function asciiAt(bytes: Uint8Array, offset: number, text: string): boolean {
  return [...text].every((char, index) => bytes[offset + index] === char.charCodeAt(0));
}

/**
 * Magic-byte verification that uploaded bytes match the claimed content
 * type. Client-asserted contentType/fileName alone never decide what was
 * stored. text/plain has no signature; it is accepted only when the bytes
 * are valid UTF-8 without NUL/control payloads and do not start with
 * markup that a browser would sniff as HTML.
 */
export function mediaBytesMatchContentType(contentType: string, bytes: Uint8Array): boolean {
  switch (contentType) {
    case 'image/png':
      return startsWithBytes(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case 'image/jpeg':
      return startsWithBytes(bytes, [0xff, 0xd8, 0xff]);
    case 'image/gif':
      return asciiAt(bytes, 0, 'GIF87a') || asciiAt(bytes, 0, 'GIF89a');
    case 'image/webp':
      return asciiAt(bytes, 0, 'RIFF') && asciiAt(bytes, 8, 'WEBP');
    case 'audio/ogg':
      return asciiAt(bytes, 0, 'OggS');
    case 'audio/mpeg':
      return asciiAt(bytes, 0, 'ID3') || (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0);
    case 'audio/wav':
    case 'audio/x-wav':
      return asciiAt(bytes, 0, 'RIFF') && asciiAt(bytes, 8, 'WAVE');
    case 'video/mp4':
      return asciiAt(bytes, 4, 'ftyp');
    case 'application/pdf':
      return asciiAt(bytes, 0, '%PDF-');
    case 'application/zip':
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
    case 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':
      return startsWithBytes(bytes, [0x50, 0x4b, 0x03, 0x04]);
    case 'text/plain': {
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        return false;
      }
      // eslint-disable-next-line no-control-regex
      if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)) return false;
      return !/^\s*</.test(text);
    }
    default:
      return false;
  }
}

/** Development storage boundary. Production can replace this with an S3-compatible adapter. */
export class LocalMediaStore {
  public constructor(private readonly root: string) {}

  public async write(reference: MediaReference, bytes: Uint8Array): Promise<void> {
    if (bytes.byteLength !== reference.byteSize)
      throw new Error('Media byte size does not match reference');
    const target = localMediaPath(this.root, reference);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, bytes, { flag: 'wx' });
  }

  public read(reference: MediaReference): Promise<Buffer> {
    return readFile(localMediaPath(this.root, reference));
  }

  public remove(reference: MediaReference): Promise<void> {
    return unlink(localMediaPath(this.root, reference));
  }
}
