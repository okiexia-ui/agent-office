import {chromium} from 'playwright-core';

export function launchOfficeBrowser() {
  // Headless Shell defaults to software WebGL. Use the Mac GPU for the live 3D scene on a real Mac;
  // CI runners have no GPU, and forcing it there breaks script-driven frames.
  const args = ['--enable-unsafe-swiftshader'];
  if (process.platform === 'darwin' && !process.env.CI) args.push('--enable-gpu');
  return chromium.launch({executablePath: process.env.CHROMIUM_EXECUTABLE_PATH, args});
}
