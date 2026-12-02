import {realpath, stat} from 'node:fs/promises';
import {realpathSync} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const profile = fileURLToPath(new URL('./workspace-sandbox.sb', import.meta.url));

function childOf(parent, folder) {
  const relative = path.relative(parent, folder);
  return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

// The picker or CLI creates the folder when requested. Merely resolving a
// saved permission must never silently create or broaden it after a move.
export async function resolveWorkspaceScope({
  documents = path.join(homedir(), 'Documents'),
  workspace,
  cloudDocuments = path.join(homedir(), 'Library', 'Mobile Documents', 'com~apple~CloudDocs', 'Documents')
}) {
  if (typeof workspace !== 'string' || !path.isAbsolute(workspace)) throw new Error('请选择文稿内一个已存在的文件夹。');
  const [docs, work] = await Promise.all([realpath(documents), realpath(workspace)]);
  if (!childOf(docs, work) || !(await stat(work)).isDirectory()) throw new Error('工作区必须是文稿内的子文件夹。');

  // The iCloud and local Documents paths can be aliases for the same directory.
  // When they refer to different directories, protect the entire iCloud tree.
  let cloud = path.resolve(cloudDocuments);
  let cloudWorkspace = work;
  try {
    cloud = await realpath(cloud);
    const [localInfo, cloudInfo] = await Promise.all([stat(docs, {bigint: true}), stat(cloud, {bigint: true})]);
    if (localInfo.dev === cloudInfo.dev && localInfo.ino === cloudInfo.ino)
      cloudWorkspace = path.join(cloud, path.relative(docs, work));
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) throw error;
  }
  return {documents: docs, workspace: work, cloudDocuments: cloud, cloudWorkspace};
}

// When a preference directory hasn't been created yet, still resolve its
// existing parents (e.g. /var -> /private/var on macOS).
function physicalPath(value) {
  try {
    return realpathSync.native(value);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return path.join(physicalPath(path.dirname(value)), path.basename(value));
  }
}

export function buildWorkspaceSandboxArgs(
  scope,
  command,
  args = [],
  profilePath = profile,
  {home = homedir(), code = path.resolve(path.dirname(profile), '..'), entry = process.argv[1] || code} = {}
) {
  // Keep a CLI symlink itself read-only as well as the package it points to.
  const entryPath = path.resolve(entry);
  return [
    '-D',
    'DOCS=' + scope.documents,
    '-D',
    'WORK=' + scope.workspace,
    '-D',
    'DOCS_ALIAS=' + scope.cloudDocuments,
    '-D',
    'WORK_ALIAS=' + scope.cloudWorkspace,
    '-D',
    'PREFS=' + physicalPath(path.join(home, '.agent-office')),
    '-D',
    'SUPPORT=' + physicalPath(path.join(home, 'Library', 'Application Support', 'Agent Office')),
    '-D',
    'CODE=' + physicalPath(code),
    '-D',
    'ENTRY=' + path.join(physicalPath(path.dirname(entryPath)), path.basename(entryPath)),
    '-f',
    profilePath,
    command,
    ...args
  ];
}
