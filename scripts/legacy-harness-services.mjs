import {execFile} from 'node:child_process';
import {lstat} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';

const labels = ['local.agent-office.harness', 'local.agent-office.harness.monitor'];
const exec = promisify(execFile);
const launchctl = args => exec('/bin/launchctl', args, {timeout: 1500, encoding: 'utf8'});

export async function detectLegacyHarnessServices({
  platform = process.platform,
  launchAgentsDir = path.join(homedir(), 'Library', 'LaunchAgents'),
  uid = process.getuid?.(),
  query = launchctl
} = {}) {
  if (platform !== 'darwin') return [];
  const domain = 'gui/' + uid;
  const [overrides, ...services] = await Promise.all([
    query(['print-disabled', domain]).then(
      result => result.stdout,
      () => ''
    ),
    ...labels.map(async label => {
      const [plist, loaded] = await Promise.all([
        lstat(path.join(launchAgentsDir, label + '.plist')).then(
          stat => stat.isFile() || stat.isSymbolicLink(),
          () => false
        ),
        query(['print', domain + '/' + label]).then(
          () => true,
          () => false
        )
      ]);
      return {label, plist, loaded};
    })
  ]);
  // Both old disable scripts leave their plist in place. A loaded job still matters even with a disabled override.
  const disabled = new Set(
    [...overrides.matchAll(/^\s*"([^"]+)"\s*=>\s*(?:disabled|true)\s*$/gm)].map(match => match[1])
  );
  return services.filter(service => service.loaded || (service.plist && !disabled.has(service.label)));
}
