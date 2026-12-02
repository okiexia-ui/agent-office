import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {chromium} from 'playwright-core';
import {openAgentStudio} from '../../scripts/agent-studio.mjs';
import {startOfficeServer} from '../../scripts/dev.mjs';
import {localBucket} from '../../scripts/local-bucket.mjs';
import {callTool} from '../../worker/index.js';

test(
  'every member chooses a look in settings that the office keeps and syncs to the scene',
  {timeout: 45000},
  async t => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'member-appearance-'));
    const env = {BUCKET: await localBucket(stateDir), OFFICE_LOCAL: true, PI_OFFICE: true};
    const register = (id, name, role, model) =>
      callTool('office_register_agent', {agent_id: id, name, role, model}, env);
    await register('pi-local', 'Pi（本机）', '本机编程', 'Pi');
    await register('claude-external', 'Claude', '外部编程', 'Claude');
    let server;
    const studio = await openAgentStudio({
      dir: path.join(stateDir, 'studio'),
      localAvailable: () => true,
      startAgent: async (agent, connection) => {
        await server.setAgentEnabled(agent.id, true);
        await register(agent.id, agent.name, agent.role, connection ? 'API' : 'Pi');
        return async () => {};
      },
      updateMember: (id, profile) => server.setMemberProfile(id, profile),
      moveMember: (id, seatId) => server.setMemberSeat(id, seatId),
      styleMember: (id, appearance) => server.setMemberAppearance(id, appearance),
      markOffline: id => server.setAgentEnabled(id, false)
    });
    server = await startOfficeServer({
      stateDir,
      env: {OFFICE_PORT: '0', OFFICE_PI_LOCAL: '1'},
      studioFetch: studio.fetch
    });
    let browser;
    t.after(async () => {
      await browser?.close();
      await server.close();
      await studio.close();
      await fs.rm(stateDir, {recursive: true, force: true});
    });
    browser = await chromium.launch({
      executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
      args: ['--enable-unsafe-swiftshader']
    });
    const page = await browser.newPage({viewport: {width: 390, height: 810}});
    page.setDefaultTimeout(5000);
    const field = id => page.locator('#studio-' + id);
    const preview = field('look-preview');
    const looks = async () =>
      Object.fromEntries(
        (await (await page.request.get(server.url + '/api/sync')).json()).state.agents.map(a => [a.id, a.appearance])
      );
    const choices = () =>
      Promise.all(['headwear', 'eyewear', 'neckwear', 'face'].map(part => field('look-' + part).inputValue()));
    const saved = text =>
      page.waitForFunction(value => document.querySelector('#studio-feedback')?.textContent.includes(value), text);
    async function editMember(id) {
      await page.goto(server.url + '/?agent=' + id);
      await page.locator('#tab-settings').click();
      await field('agent-name').waitFor({state: 'visible'});
      await page.waitForFunction(() => !document.querySelector('#studio-controls')?.disabled);
    }

    // The built-in Pi: the look follows the same save button as its name and desk.
    await editMember('pi-local');
    await field('look').getByText('外观', {exact: true}).waitFor();
    assert.deepEqual(await choices(), ['antenna', 'none', 'none', 'cream']);
    assert.equal(await preview.getAttribute('data-headwear'), 'antenna');
    assert.equal(await field('color-row').isVisible(), false, 'Pi keeps the Pi color');
    await field('look-headwear').selectOption({label: '小皇冠'});
    await field('look-eyewear').selectOption('sunglasses');
    assert.equal(await preview.getAttribute('data-headwear'), 'crown');
    assert.match(await preview.getAttribute('aria-label'), /头饰小皇冠，眼镜墨镜/);
    await field('save-agent').click();
    await saved('已保存设置');
    assert.deepEqual((await looks())['pi-local'], {headwear: 'crown', eyewear: 'sunglasses'});
    await page.reload();
    await editMember('pi-local');
    assert.deepEqual(await choices(), ['crown', 'sunglasses', 'none', 'cream']);

    // An external MCP member picks its color and look together, and the preview uses that color.
    await editMember('claude-external');
    assert.ok(await field('color-row').isVisible());
    await field('color').fill('#123456');
    await field('look-neckwear').selectOption('scarf');
    await field('look-face').selectOption('cocoa');
    assert.ok((await preview.innerHTML()).includes('#123456'));
    assert.equal(await preview.getAttribute('data-face'), 'cocoa');
    await field('save-agent').click();
    await saved('已保存设置');
    await editMember('claude-external');
    assert.deepEqual(await choices(), ['antenna', 'none', 'scarf', 'cocoa']);
    assert.equal(await field('color').inputValue(), '#123456');

    // A new studio member can choose its look while it is created.
    await page.goto(server.url + '/?studio=1');
    await field('agent-name').fill('编辑');
    await field('agent-role').fill('版本文案');
    await field('look-headwear').selectOption('cap');
    await field('look-face').selectOption('peach');
    await field('save-agent').click();
    await page.getByRole('heading', {name: '编辑', exact: true}).waitFor();
    const [writer] = (await (await page.request.get(server.url + '/api/studio')).json()).agents;
    assert.deepEqual(writer.appearance, {headwear: 'cap', face: 'peach'});
    assert.deepEqual(await looks(), {
      'pi-local': {headwear: 'crown', eyewear: 'sunglasses'},
      'claude-external': {neckwear: 'scarf', face: 'cocoa'},
      [writer.id]: {headwear: 'cap', face: 'peach'}
    });
    await editMember(writer.id);
    assert.deepEqual(await choices(), ['cap', 'none', 'none', 'peach']);
    assert.ok(
      await page.locator('#member-settings').evaluate(el => el.scrollWidth <= el.clientWidth),
      'mobile settings fit the panel'
    );
    await field('reset-look').click();
    assert.deepEqual(await choices(), ['antenna', 'none', 'none', 'cream']);
    await field('save-agent').click();
    await saved('已保存设置');
    assert.equal((await looks())[writer.id], undefined);
    assert.equal((await (await page.request.get(server.url + '/api/studio')).json()).agents[0].appearance, undefined);
  }
);
