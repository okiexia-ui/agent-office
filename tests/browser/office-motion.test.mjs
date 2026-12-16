import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {launchOfficeBrowser} from './office-browser.mjs';

// Exercise the production embed and Three.js with local fixtures only. Exporting the
// instance here lets the test advance time deterministically without a production hook.
test('embedded office walks, turns around, seats, selects and respects reduced motion', {timeout: 45000}, async t => {
  const browser = await launchOfficeBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({viewport: {width: 920, height: 630}, reducedMotion: 'no-preference'});
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  page.on('console', msg => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  const publicRoot = new URL('../../public/', import.meta.url);
  await page.route('**/*', async route => {
    const {host, pathname} = new URL(route.request().url());
    if (host !== 'office.test' || !/^\/(vendor\/)?[\w.-]+$/.test(pathname)) return route.abort();
    const file = new URL('.' + pathname, publicRoot);
    if (pathname === '/embed.js') {
      const body = await readFile(file, 'utf8');
      return route.fulfill({contentType: 'text/javascript', body: body + '\nwindow.testScene=scene;'});
    }
    return route.fulfill({
      body: await readFile(file),
      contentType: pathname.endsWith('.js')
        ? 'text/javascript'
        : pathname.endsWith('.css')
          ? 'text/css'
          : pathname.endsWith('.svg')
            ? 'image/svg+xml'
            : 'text/html'
    });
  });
  await page.goto('http://office.test/embed.html');
  await page.waitForFunction(() => window.testScene);
  const fixture = await page.evaluate(() => {
    const s = window.testScene;
    const members = Array.from({length: 9}, (_, i) => ({
      id: 'a' + i,
      name: '成员' + (i + 1),
      role: '示例',
      model: 'Pi',
      status: 'resting',
      lastSeen: Date.now(),
      seatId: 'desk-' + String(i + 1).padStart(2, '0')
    }));
    members[6].managedDisabled = true;
    members[7].lastSeen = null;
    members[8].officeActivity = {title: '进行中', step: 1, detail: '整理'};
    s.updateAgents(members);
    window.members = members;
    window.advance = (t, seconds) => {
      s.dispatch(t);
      for (let i = 0; i < seconds * 30; i++) {
        for (const obj of s.characters.values()) s.animateCharacter(obj, t + i / 30, 1 / 30, !s.reducedMotion);
        s.animatePingPong(1 / 30, !s.reducedMotion);
      }
    };
    const sorted = () => [...s.characters.values()].map(o => o.spot.key);
    const initial = sorted();
    window.advance(100, 2);
    const walker = s.characters.get('a0');
    const walking = !!walker.trip;
    s.select('a0');
    s.drawWalkGuide();
    s.drawFootShadows();
    const guide = s.guide.visible && s.guide.count > 0 && s.footShadows.count >= 3;
    s.select('a8');
    s.drawWalkGuide();
    const hidesGuide = !s.guide.visible;
    const before = walker.pos.clone();
    members[0].status = 'working';
    members[0].appearance = {headwear: 'beanie', eyewear: 'round'};
    s.updateAgents(members);
    const continuity = before.distanceTo(walker.pos);
    const headingBack = walker.trip?.goal.key;
    window.advance(101, 15);
    const settled = sorted();
    members[0].status = 'resting';
    s.updateAgents(members);
    window.advance(140, 17);
    const playing = s.players.every(Boolean);
    const grips = s.players.map((p, i) => {
      const hand = p.rightArm.localToWorld(p.pos.clone().set(0, -0.366, 0.098));
      hand.y += 0.17;
      return hand.distanceTo(s.paddles[i].position);
    });
    s.updateLinks([{from: 'a1', to: 'a2', kind: 'review'}]);
    const linked = [s.characters.get('a1').spot.key, s.characters.get('a2').spot.key];
    window.advance(180, 18);
    s.setNight(true);
    document.body.classList.add('night');
    s.onSelect = id => {
      window.selectedMember = id;
    };
    return {
      initial,
      walking,
      guide,
      hidesGuide,
      continuity,
      headingBack,
      settled,
      playing,
      grips,
      linked,
      night: s.pools.visible,
      chairs: s.chairs.count
    };
  });
  assert.ok(fixture.initial.every(key => key.startsWith('desk-')));
  assert.ok(fixture.walking);
  assert.ok(fixture.guide && fixture.hidesGuide);
  assert.equal(fixture.continuity, 0);
  assert.equal(fixture.headingBack, 'desk-01');
  assert.equal(fixture.settled[0], 'desk-01');
  assert.ok(fixture.settled.slice(1, 6).every(key => !key.startsWith('desk-')));
  assert.deepEqual(fixture.settled.slice(6), ['desk-07', 'desk-08', 'desk-09']);
  assert.equal(fixture.playing, true);
  assert.ok(fixture.grips.every(d => d < 1e-6));
  assert.deepEqual(fixture.linked, ['desk-02', 'desk-03']);
  assert.equal(fixture.chairs, 16);
  assert.equal(fixture.night, true);
  await page.waitForFunction(() => document.querySelector('.flow-tip.review')?.getAttribute('d')?.startsWith('M'));
  await page.locator('[data-agent-id="a0"]').click();
  assert.equal(await page.evaluate(() => window.selectedMember), 'a0');
  await page.emulateMedia({reducedMotion: 'reduce'});
  await page.waitForFunction(() => window.testScene.reducedMotion);
  const returned = await page.evaluate(() => {
    const s = window.testScene;
    s.updateLinks([]);
    s.updateAgents(window.members.map(a => ({...a, status: 'working'})));
    s.playActivity('cat');
    s.playActivity('celebrate');
    s.drawWalkGuide();
    s.setNight(false);
    document.body.classList.remove('night');
    return (
      !s.bursts.length &&
      !s.confetti.visible &&
      !s.guide.visible &&
      [...s.characters.values()].every(o => !o.trip && o.spot.key === o.destination.key && o.pose.sit === 1)
    );
  });
  assert.ok(returned);
  await page.getByRole('button', {name: '俯瞰', exact: true}).click();
  await page.waitForFunction(() => !window.testScene.cameraAnimation);
  const picks = await page.evaluate(() => {
    const s = window.testScene;
    function pick(pos) {
      const p = pos.clone().project(s.camera);
      const box = s.container.getBoundingClientRect();
      return s.raycastHit({
        clientX: box.left + ((p.x + 1) * box.width) / 2,
        clientY: box.top + ((1 - p.y) * box.height) / 2
      });
    }
    const station = s.workstations.get('desk-16');
    return [
      pick(station.group.position.clone().setY(1.18)),
      pick(s.characters.get('a0').group.position.clone().setY(1.6)),
      ...s.spaceTargets.map(({group}) => pick(group.position.clone().setY(1.65)))
    ];
  });
  assert.equal(picks[0]?.deskId, 'desk-16');
  assert.equal(picks[1]?.agentId, 'a0');
  assert.deepEqual(
    picks
      .slice(2)
      .map(hit => hit?.spaceAction)
      .sort(),
    ['open-results', 'open-workflows']
  );
  await page.setViewportSize({width: 358, height: 190});
  await page.waitForFunction(
    () =>
      document.body.classList.contains('tiny-stage') && !document.querySelector('.flow-tip.review').getAttribute('d')
  );
  assert.ok(
    await page.evaluate(() => {
      const dock = document.getElementById('camera-dock').getBoundingClientRect();
      return [...document.querySelectorAll('[data-agent-id]')].every(label => {
        const b = label.getBoundingClientRect();
        return getComputedStyle(label).visibility === 'hidden' || b.right <= dock.left || b.bottom <= dock.top;
      });
    })
  );
  assert.deepEqual(errors, []);
});
