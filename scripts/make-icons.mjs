// The canonical SVG supplies the Mac, browser and maskable icons. Run on macOS
// with sips and pngquant when the artwork changes. Builds use the committed PNGs.
import {execFileSync} from 'node:child_process';
import path from 'node:path';
import {readFileSync, writeFileSync} from 'node:fs';

const icons = path.resolve(import.meta.dirname, '../public/icons');
const artwork = readFileSync(path.join(icons, 'icon.svg'), 'utf8');
const fullBleed = artwork
  .replace(' rx="30"', '')
  .replace('<g id="office">', '<g id="office" transform="translate(10.24 10.24) scale(.84)">');
if (artwork === fullBleed || !fullBleed.includes('scale(.84)'))
  throw Error('Check the icon background and maskable safe area.');
writeFileSync(path.join(icons, 'icon-maskable.svg'), fullBleed);
const renders = [
  ['icon.svg', 'icon-192.png', 192],
  ['icon.svg', 'icon-512.png', 512],
  ['icon-maskable.svg', 'icon-maskable-512.png', 512],
  // iOS rounds the corners itself, so the home-screen icon uses the full-bleed artwork.
  ['icon-maskable.svg', 'apple-touch-icon.png', 180]
];
for (const [source, target, size] of renders) {
  execFileSync(
    'sips',
    [
      '-s',
      'format',
      'png',
      '-z',
      String(size),
      String(size),
      path.join(icons, source),
      '--out',
      path.join(icons, target)
    ],
    {stdio: ['ignore', 'ignore', 'inherit']}
  );
  const file = path.join(icons, target);
  execFileSync('pngquant', ['--force', '--strip', '--speed', '1', '--nofs', '96', '--output', file, '--', file]);
}
console.log(renders.map(([, target, size]) => `${target} ${size}px`).join('\n'));
