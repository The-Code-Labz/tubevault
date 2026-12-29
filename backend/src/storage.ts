import { config } from './config.js'
import type { StorageBackend } from './types.js'

export interface StorageProvider {
  upload(key: string, filePath: string, contentType: string): Promise<void>
  delete(key: string): Promise<void>
  /**
   * Returns a URL the client can use to stream/download the object.
   * MUST be called fresh per authenticated request — implementations may return
   * a short-lived signed URL and callers must not cache or persist the result.
   */
  getStreamUrl(key: string): Promise<string>
}


const TUS_CHUNK = 6 * 1024 * 1024
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * Minimal TUS resumable upload for Supabase Storage (6 MB chunks, per-chunk retry with
 * offset resync). Hand-rolled because self-hosted storage returns a Location header without
 * the /storage/v1 prefix (and with the internal port), which breaks stock tus clients — so the
 * upload URL is rebuilt from the upload id instead of trusting Location.
 */
async function tusUpload(key: string, filePath: string, contentType: string): Promise<void> {
  const fs = await import('node:fs')
  const base = `${config.supabaseUrl.replace(/\/$/, '')}/storage/v1/upload/resumable`
  const auth = {
    authorization: `Bearer ${config.supabaseServiceKey}`,
    apikey: config.supabaseServiceKey,
    'Tus-Resumable': '1.0.0',
  }
  const b64 = (v: string) => Buffer.from(v).toString('base64')
  const { size } = await fs.promises.stat(filePath)

  const create = await fetch(base, {
    method: 'POST',
    headers: {
      ...auth,
      'Upload-Length': String(size),
      'x-upsert': 'true',
      'Upload-Metadata': [
        `bucketName ${b64(config.supabaseBucket)}`,
        `objectName ${b64(key)}`,
        `contentType ${b64(contentType)}`,
        `cacheControl ${b64('3600')}`,
      ].join(','),
    },
  })
  if (create.status !== 201) {
    throw new Error(`Supabase TUS create failed: HTTP ${create.status} ${(await create.text()).slice(0, 200)}`)
  }
  const loc = create.headers.get('location') || ''
  const id = loc.split('/').filter(Boolean).pop()
  if (!id) throw new Error('Supabase TUS create returned no upload id')
  const uploadUrl = `${base}/${id}`

  const fh = await fs.promises.open(filePath, 'r')
  try {
    let offset = 0
    let failures = 0
    while (offset < size) {
      const len = Math.min(TUS_CHUNK, size - offset)
      const buf = Buffer.alloc(len)
      await fh.read(buf, 0, len, offset)
      try {
        const res = await fetch(uploadUrl, {
          method: 'PATCH',
          headers: {
            ...auth,
            'Content-Type': 'application/offset+octet-stream',
            'Upload-Offset': String(offset),
          },
          body: buf,
          signal: AbortSignal.timeout(120_000),
        })
        if (res.status !== 204) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`)
        offset = Number(res.headers.get('upload-offset') ?? offset + len)
        failures = 0
      } catch (err) {
        if (++failures > 6) throw new Error(`Supabase TUS upload failed at ${offset}/${size}: ${(err as Error).message}`)
        await sleep(Math.min(1000 * 2 ** failures, 20_000))
        // Resync with the server's view of the offset before retrying.
        const head = await fetch(uploadUrl, { method: 'HEAD', headers: auth }).catch(() => null)
        const srv = head?.headers.get('upload-offset')
        if (srv !== null && srv !== undefined) offset = Number(srv)
      }
    }
  } finally {
    await fh.close()
  }
}

// Supabase Storage provider
async function createSupabaseProvider(): Promise<StorageProvider> {
  const { createClient } = await import('@supabase/supabase-js')
  const supabase = createClient(config.supabaseUrl, config.supabaseServiceKey)

  const { data: bucket, error } = await supabase.storage.getBucket(config.supabaseBucket)
  if (error && error.message?.includes('not found')) {
    const { error: createError } = await supabase.storage.createBucket(config.supabaseBucket, {
      public: false,
    })
    if (createError) throw createError
  } else if (error) {
    throw error
  } else if (bucket?.public) {
    // Bucket pre-existed (e.g. deployed before this fix) as public. Flip it private.
    // Note: this stops NEW unsigned access immediately, but any public URL that was
    // already handed out/cached/crawled before the flip may keep working briefly at
    // any CDN/proxy edge caching layer in front of Supabase Storage until its cache
    // entry expires — flipping `public` is not a retroactive revoke of prior URLs.
    // Rotating storage keys (re-upload under new paths) is the only hard guarantee
    // for objects that were already exposed under a public URL.
    const { error: updateError } = await supabase.storage.updateBucket(config.supabaseBucket, {
      public: false,
    })
    if (updateError) throw updateError
    console.warn(
      `[storage] Supabase bucket "${config.supabaseBucket}" was public and has been switched to private. ` +
        `If any object keys in this bucket were previously shared/leaked as public URLs, rotate those objects.`
    )
  }

  return {
    async upload(key, filePath, contentType) {
      await tusUpload(key, filePath, contentType)
    },
    async delete(key) {
      const { error } = await supabase.storage.from(config.supabaseBucket).remove([key])
      if (error) throw error
    },
    async getStreamUrl(key) {
      const { data, error: signError } = await supabase.storage
        .from(config.supabaseBucket)
        .createSignedUrl(key, config.supabaseSignedUrlTtlSeconds)
      if (signError) throw signError
      return data.signedUrl
    },
  }
}

// Cloudflare R2 (S3-compatible) provider
async function createR2Provider(): Promise<StorageProvider> {
  const { S3Client, PutObjectCommand, DeleteObjectCommand, HeadBucketCommand } = await import('@aws-sdk/client-s3')

  const client = new S3Client({
    endpoint: config.r2Endpoint,
    region: 'auto',
    credentials: {
      accessKeyId: config.r2AccessKeyId,
      secretAccessKey: config.r2SecretAccessKey,
    },
  })

  try {
    await client.send(new HeadBucketCommand({ Bucket: config.r2Bucket }))
  } catch (err: any) {
    throw new Error(`R2 bucket ${config.r2Bucket} is not accessible: ${err.message}`)
  }

  return {
    async upload(key, filePath, contentType) {
      const fs = await import('node:fs')
      const { createReadStream } = fs
      await client.send(
        new PutObjectCommand({
          Bucket: config.r2Bucket,
          Key: key,
          Body: createReadStream(filePath),
          ContentType: contentType,
        })
      )
    },
    async delete(key) {
      await client.send(
        new DeleteObjectCommand({
          Bucket: config.r2Bucket,
          Key: key,
        })
      )
    },
    // R2 backend intentionally still returns a plain (unsigned) URL, matching how
    // R2 is normally fronted: either a public bucket dev URL or a custom CDN domain
    // via R2_PUBLIC_URL. That's a different threat model than the Supabase bucket
    // (this repo doesn't manage R2 bucket ACLs), so it's out of scope for this fix.
    // Wrapped in a resolved Promise only to satisfy the shared StorageProvider interface.
    async getStreamUrl(key) {
      if (config.r2PublicUrl) {
        return `${config.r2PublicUrl.replace(/\/$/, '')}/${key}`
      }
      return `${config.r2Endpoint.replace(/\/$/, '')}/${config.r2Bucket}/${key}`
    },
  }
}

export async function createStorageProvider(backend: StorageBackend): Promise<StorageProvider> {
  if (backend === 'r2') return createR2Provider()
  return createSupabaseProvider()
}
