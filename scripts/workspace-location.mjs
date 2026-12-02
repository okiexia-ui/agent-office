import {randomUUID} from 'node:crypto';
import {mkdir, readFile, realpath, rename, rm, stat, writeFile} from 'node:fs/promises';
import {homedir, userInfo} from 'node:os';
import path from 'node:path';
import {resolveWorkspaceScope} from './workspace-sandbox.mjs';

// HOME can redirect preferences (e.g. in a temporary installation). On macOS the
// protected Documents directory must always belong to the actual logged-in account.
export const accountHome = () => (process.platform === 'darwin' ? userInfo().homedir : homedir());

function inside(root, child) {
  const relative = path.relative(root, child);
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

async function prepareWorkspace(requested, documents, cloudDocuments) {
  if (typeof requested !== 'string' || !requested.trim()) throw Error('--workspace 需要指定文稿中的专属子目录。');
  const location = path.resolve(requested);
  const roots = [documents, ...(process.platform === 'darwin' ? [cloudDocuments] : [])];
  const root = roots.find(dir => inside(dir, location));
  if (!root) throw Error('请选择文稿（Documents）中的专属子目录。');
  try {
    await stat(location);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (root === documents) await mkdir(documents, {recursive: true, mode: 0o700});
    const parent = await realpath(path.dirname(location));
    const realDocuments = await realpath(documents);
    if (parent !== realDocuments && !inside(realDocuments, parent)) throw Error('工作区的上级目录必须位于文稿中。');
    await mkdir(path.join(parent, path.basename(location)), {mode: 0o700}).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
  }
  return resolveWorkspaceScope({documents, workspace: location, cloudDocuments});
}

async function identity(scope) {
  const {dev, ino} = await stat(scope.workspace, {bigint: true});
  return {workspaceRoot: scope.workspace, device: String(dev), inode: String(ino)};
}

export async function selectWorkspace({requested, choose, userHome = accountHome(), configHome = homedir()} = {}) {
  const documents = path.join(userHome, 'Documents');
  const cloudDocuments = path.join(userHome, 'Library', 'Mobile Documents', 'com~apple~CloudDocs', 'Documents');
  const settings = path.join(configHome, '.agent-office', 'workspace-location.json');
  let reason = '';
  if (requested === undefined) {
    let saved;
    try {
      saved = JSON.parse(await readFile(settings, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
      if (error instanceof SyntaxError) reason = '工作区设置无法读取，请重新授权。';
    }
    if (saved) {
      try {
        if (typeof saved.workspaceRoot !== 'string' || !path.isAbsolute(saved.workspaceRoot))
          throw Error('工作区设置无效。');
        const scope = await resolveWorkspaceScope({documents, cloudDocuments, workspace: saved.workspaceRoot});
        const {device, inode} = await identity(scope);
        if (saved.workspaceRoot === scope.workspace && saved.device === device && saved.inode === inode) return scope;
      } catch (error) {
        if (error.code === 'EPERM' || error.code === 'EACCES') throw error;
      }
      reason = '上次授权的文件夹已变更，请重新确认工作区。';
    }
    if (!choose) throw Error(reason + '请通过 --workspace 明确选择文稿中的专属子目录。');
    requested = await choose({suggested: path.join(documents, 'Agent Office'), reason});
    if (!requested) throw Error('已取消工作区授权。');
  }
  const scope = await prepareWorkspace(requested, documents, cloudDocuments);
  const record = await identity(scope);
  await mkdir(path.dirname(settings), {recursive: true, mode: 0o700});
  const temporary = settings + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, JSON.stringify(record) + '\n', {mode: 0o600, flag: 'wx'});
    await rename(temporary, settings);
  } finally {
    await rm(temporary, {force: true});
  }
  return scope;
}
