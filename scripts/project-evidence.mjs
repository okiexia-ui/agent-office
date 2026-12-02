import {createHash, randomUUID} from 'node:crypto';
import {lstat, mkdir, readdir, realpath, readFile, rename, writeFile} from 'node:fs/promises';
import path from 'node:path';

// Metadata snapshot includes source, installed dependencies and untracked files. ctimeNs is
// assigned by the filesystem even if a writer restores a file's former size and mtime.
// The Office database and Git administrative metadata are not project inputs.
export async function projectFingerprint(root, officeDir) {
  const hash = createHash('sha256'),
    started = Date.now();
  let count = 0;
  async function scan(file) {
    if (++count > 50000 || Date.now() - started > 5000) throw Error('项目过大。');
    const s = await lstat(file, {bigint: true});
    const rel = path.relative(root, file);
    hash.update(JSON.stringify([rel, String(s.dev), String(s.ino), String(s.mode)]) + '\n');
    if (s.isDirectory()) {
      const names = (await readdir(file)).sort();
      for (const name of names) {
        const child = path.join(file, name);
        if (name !== '.git' && child !== officeDir) await scan(child);
      }
    } else {
      if (s.isSymbolicLink()) {
        const dest = await realpath(file);
        if (
          !dest.startsWith(root + path.sep) ||
          dest.split(path.sep).includes('.git') ||
          (officeDir && (dest === officeDir || dest.startsWith(officeDir + path.sep)))
        )
          throw Error('外部符号链接无法验证。');
        hash.update(dest + '\n');
      } else if (!s.isFile()) throw Error('包含无法验证的设备文件。');
      hash.update(JSON.stringify([String(s.size), String(s.mtimeNs), String(s.ctimeNs)]) + '\n');
    }
  }
  try {
    if ((await realpath(root)) !== root) return null;
    await scan(root);
    return hash.digest('hex');
  } catch {
    return null;
  }
}

export function projectEvidenceStore(dir) {
  return {
    async read(id) {
      try {
        return JSON.parse(await readFile(path.join(dir, id + '.json'), 'utf8'));
      } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
      }
    },
    async save(id, receipt) {
      await mkdir(dir, {recursive: true, mode: 0o700});
      const file = path.join(dir, id + '.json'),
        temp = file + '.' + randomUUID() + '.tmp';
      await writeFile(temp, JSON.stringify(receipt), {mode: 0o600, flag: 'wx'});
      await rename(temp, file);
    }
  };
}
