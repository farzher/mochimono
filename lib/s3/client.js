import { S3Client, GetObjectCommand, HeadObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export function connect({ endpoint, region, bucket, prefix, accessKeyId, secretAccessKey }) {
  const client = new S3Client({ endpoint, region, credentials:{accessKeyId, secretAccessKey},
    forcePathStyle:true, maxAttempts:3, requestChecksumCalculation:'WHEN_REQUIRED',
    requestHandler:{connectionTimeout:5000, socketTimeout:60000} });
  const object = key => ({Bucket:bucket, Key:`${prefix}/${key}`});
  async function read({key, size, etag}, start=0, end=size-1) {
    const range = start !== 0 || end !== size-1;
    const res = await client.send(new GetObjectCommand({...object(key), IfMatch:etag,
      Range:range ? `bytes=${start}-${end}` : undefined}));
    if (res.ContentLength !== end-start+1 || res.ETag !== etag ||
        (range && res.ContentRange !== `bytes ${start}-${end}/${size}`)) {
      res.Body.destroy();
      throw Error('Unexpected S3 response');
    }
    return res.Body;
  }
  async function upload(path, key, size, expected) {
    const digest = createHash('sha256');
    const body = new Transform({transform(chunk, enc, cb) { digest.update(chunk); cb(null,chunk); }});
    const transfer = new Upload({ client, queueSize:2, partSize:Math.max(8*1024*1024,Math.ceil(size/9999)),
      params:{...object(key), Body:body, ContentLength:size} });
    // Uncommitted pack tails are never part of the immutable object.
    const pumping = pipeline(createReadStream(path,{highWaterMark:256*1024,end:size ? size-1 : undefined}), body);
    let result;
    try { [result] = await Promise.all([transfer.done(), pumping]); }
    catch (error) { body.destroy(); await transfer.abort(); throw error; }
    const etag = result.ETag;
    const hash = digest.digest('hex');
    if (!etag || (expected && hash !== expected)) throw Error('Invalid S3 upload or local digest');
    // ETags are opaque, particularly for multipart objects. Verify actual bytes.
    const remote = createHash('sha256');
    for await (const chunk of await read({key,size,etag})) remote.update(chunk);
    if (remote.digest('hex') !== hash) throw Error('S3 read-back digest mismatch');
    return {etag,hash};
  }
  return {upload, read,
    async confirm({key,etag,size}) {
      const res = await client.send(new HeadObjectCommand({...object(key),IfMatch:etag}));
      if (res.ContentLength !== size || res.ETag !== etag) throw Error('S3 object changed');
    },
    remove:key=>client.send(new DeleteObjectCommand(object(key)))
  };
}
