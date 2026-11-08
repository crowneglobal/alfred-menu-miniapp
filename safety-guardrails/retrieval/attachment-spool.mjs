import { mkdtemp, chmod, open, rm, statfs } from 'node:fs/promises';
import { createReadStream, createWriteStream, constants } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
export const MAX_ATTACHMENT_BYTES = 2 * 1024 * 1024 * 1024;
const trusted = new WeakSet();
let active = 0;
export const isAttachmentSpool = value => value && trusted.has(value);
export async function createAttachmentSpool() {
  if (active >= 2) throw Error('SOURCE_DOWNLOAD_BUSY');
  active++;
  let directory, cleaned = false;
  const cleanup = async () => { if (cleaned) return; cleaned = true; try { if (directory) await rm(directory, { recursive: true, force: true }); } finally { active--; } };
  try {
    const disk = await statfs(tmpdir());
    if (disk.bavail * disk.bsize < MAX_ATTACHMENT_BYTES + 256 * 1024 * 1024) throw Error('SOURCE_DOWNLOAD_DISK_SPACE');
    directory = await mkdtemp(join(tmpdir(), 'alfred-source-'));
    await chmod(directory, 0o700);
    const path = join(directory, 'attachment');
    const spool = { path, cleanup,
      async inspect(expected, signal) {
        const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const st = await handle.stat();
          if (!st.isFile() || st.size !== expected || st.size < 1 || st.size > MAX_ATTACHMENT_BYTES || (st.mode & 0o077)) throw Error('ATTACHMENT_SIZE_CHANGED');
          const hash = createHash('sha256');
          const buffer = Buffer.alloc(256 * 1024);
          let position = 0;
          while (position < st.size) {
            signal?.throwIfAborted();
            const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, st.size - position), position);
            if (!bytesRead) throw Error('ATTACHMENT_SIZE_CHANGED');
            hash.update(buffer.subarray(0, bytesRead));position += bytesRead;
          }
          return { size: st.size, sha256: hash.digest('hex') };
        } finally { await handle.close(); }
      },
      async copyTo(destination, signal) {
        const target = await open(destination, 'wx', 0o600);
        try { await pipeline(createReadStream(path, { flags: constants.O_RDONLY | constants.O_NOFOLLOW }), target.createWriteStream({ autoClose: true }), { signal }); }
        catch (error) { await rm(destination, { force: true }); throw error; }
        finally { await target.close(); }
      }
    };
    trusted.add(spool);
    return spool;
  } catch (error) { await cleanup(); throw error; }
}
