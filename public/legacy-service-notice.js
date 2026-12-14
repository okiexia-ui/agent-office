export function showLegacyServiceNotice(services) {
  if (!services?.length) return;
  const notice = document.querySelector('#legacy-services-notice');
  for (const item of notice.querySelectorAll('[data-service]')) {
    const service = services.find(entry => entry.label === item.dataset.service);
    if (!service) continue;
    item.querySelector('span').textContent = service.loaded ? '已加载' : '已安装';
    if (service.loaded && !service.plist) {
      const target = 'gui/$(id -u)/' + service.label;
      const help = document.createElement('details');
      const summary = document.createElement('summary');
      summary.textContent = '原 plist 缺失时，手动停用';
      const steps = document.createElement('p');
      steps.textContent = `先运行 launchctl print ${target} 核对程序路径。确认属于旧安装后，依次运行 launchctl disable ${target} 和 launchctl bootout ${target}。`;
      help.append(summary, steps);
      item.append(help);
    }
    item.hidden = false;
    notice.hidden = false;
  }
}
