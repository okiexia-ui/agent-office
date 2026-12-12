import {chromium} from 'playwright-core';

export function launchOfficeBrowser() {
  // Headless Shell defaults to software WebGL. Use the Mac GPU for the live 3D scene when available.
  const args = ['--enable-unsafe-swiftshader'];
  if (process.platform === 'darwin') args.push('--enable-gpu');
  return chromium.launch({executablePath: process.env.CHROMIUM_EXECUTABLE_PATH, args});
}
