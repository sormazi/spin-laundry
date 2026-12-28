import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');
const screenshotsDir = path.join(repoRoot, 'docs', 'screenshots');

const DEVICE_ID = '11111111-1111-4111-8111-111111111111';
const ROOM_ID = '400-broome-laundry';
const BUILDING_NAME = '400 Broome Street';
const ROOM_NAME = 'Laundry Room';
const FORCED_MACHINE_ID = '400-broome-laundry-w26';
const FLOW_MACHINE_ID = '400-broome-laundry-w27';

function iso(offsetMs: number): string {
  return new Date(Date.now() + offsetMs).toISOString();
}

/**
 * Deterministic room status used only for the all-states QA screenshots: one
 * machine per state (free, in_use, finishing, done_awaiting_pickup, broken,
 * unknown) with labels, shapes, borders, trust badges, countdowns and
 * "updated Ns ago". The live server data path is exercised by the other tests;
 * this fixture only makes the screenshot review reproducible.
 */
function stateShowcase(): unknown {
  const updatedAt = iso(-42_000);
  const machine = (
    id: string,
    label: string,
    type: 'washer' | 'dryer',
    x: number,
    y: number,
    state: 'free' | 'in_use' | 'finishing' | 'done_awaiting_pickup' | 'broken' | 'unknown',
    estimatedEndAt: string | null,
    autoFreeAt: string | null = null,
  ) => ({
    id,
    label,
    type,
    positionX: x,
    positionY: y,
    cycleMinutes: type === 'washer' ? 60 : 54,
    state,
    estimatedEndAt,
    autoFreeAt,
    basis:
      state === 'unknown'
        ? 'none'
        : state === 'in_use' || state === 'finishing' || state === 'done_awaiting_pickup'
          ? 'timer'
          : 'report',
    source: state === 'unknown' ? 'simulated' : 'report',
    lastUpdated: updatedAt,
    confidence: state === 'unknown' ? 0.8 : 0.9,
  });
  const washers = [
    machine('400-broome-laundry-w26', 'W26', 'washer', 0, 0, 'free', null),
    machine('400-broome-laundry-w27', 'W27', 'washer', 1, 0, 'in_use', iso(25 * 60_000)),
    machine('400-broome-laundry-w28', 'W28', 'washer', 2, 0, 'finishing', iso(3 * 60_000)),
    machine('400-broome-laundry-w29', 'W29', 'washer', 3, 0, 'broken', null),
    machine('400-broome-laundry-w30', 'W30', 'washer', 4, 0, 'unknown', null),
    machine(
      '400-broome-laundry-w31',
      'W31',
      'washer',
      5,
      0,
      'done_awaiting_pickup',
      iso(-2 * 60_000),
      iso(8 * 60_000),
    ),
  ];
  const dryers = [
    machine('400-broome-laundry-d26', 'D26', 'dryer', 0, 0, 'free', null),
    machine('400-broome-laundry-d27', 'D27', 'dryer', 1, 0, 'in_use', iso(40 * 60_000)),
    machine('400-broome-laundry-d28', 'D28', 'dryer', 2, 0, 'finishing', iso(4 * 60_000)),
    machine('400-broome-laundry-d29', 'D29', 'dryer', 3, 0, 'broken', null),
    machine('400-broome-laundry-d30', 'D30', 'dryer', 4, 0, 'unknown', null),
  ];
  const counts = (list: typeof washers) => ({
    free: list.filter((m) => m.state === 'free').length,
    inUse: list.filter((m) => m.state === 'in_use').length,
    finishing: list.filter((m) => m.state === 'finishing').length,
    doneAwaitingPickup: list.filter((m) => m.state === 'done_awaiting_pickup').length,
    broken: list.filter((m) => m.state === 'broken').length,
    unknown: list.filter((m) => m.state === 'unknown').length,
    total: list.length,
  });
  return {
    room: {
      id: ROOM_ID,
      buildingId: '400-broome-street',
      buildingName: BUILDING_NAME,
      name: ROOM_NAME,
      floor: 'B1',
    },
    serverTime: new Date().toISOString(),
    machines: [...washers, ...dryers],
    counts: { washer: counts(washers), dryer: counts(dryers) },
  };
}

function expectPhoneScreenshot(name: string): void {
  const buffer = fs.readFileSync(path.join(screenshotsDir, name));
  // PNG IHDR width/height are big-endian uint32 at offsets 16 and 20.
  expect(buffer.readUInt32BE(16)).toBe(390);
  expect(buffer.readUInt32BE(20)).toBe(844);
}

test('onboarding, Start this machine countdown, and It’s free correction clears it', async ({
  page,
  request,
}) => {
  fs.mkdirSync(screenshotsDir, { recursive: true });

  // Give the live room a deterministic in-use machine for the room screenshot.
  const reportResponse = await request.post(`/api/machines/${FORCED_MACHINE_ID}/reports`, {
    headers: { 'X-Device-Id': DEVICE_ID },
    data: { kind: 'started' },
  });
  expect(reportResponse.status()).toBe(201);
  const reportBody = (await reportResponse.json()) as { applied: boolean };
  expect(reportBody.applied).toBe(true);

  // First visit at "/" shows the one-time onboarding room picker.
  await page.goto('/');
  await expect(page.getByRole('heading', { name: /Know before/ })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Pick your laundry room' })).toBeVisible();
  const buildingTab = page.locator('button.building-tab', { hasText: BUILDING_NAME });
  await expect(buildingTab).toBeVisible();
  const roomOption = page.locator('button.room-option', { hasText: ROOM_NAME });
  await expect(roomOption).toBeVisible();
  await expect(roomOption).toContainText('6 washers');
  await page.screenshot({ path: path.join(screenshotsDir, 'home.png') });

  // Picking the room remembers building + room and lands on the room grid.
  await roomOption.click();
  await expect(page).toHaveURL(new RegExp(`/r/${ROOM_ID}$`));
  await expect(page.locator('.room-heading h1')).toHaveText(ROOM_NAME);

  // Launching "/" again lands on the remembered room grid.
  await page.goto('/');
  await expect(page).toHaveURL(new RegExp(`/r/${ROOM_ID}$`));
  await expect(page.locator('.room-heading h1')).toHaveText(ROOM_NAME);

  // Every visible card shows state text, a shape symbol, a trust badge
  // (timer / reported Nm ago / no recent data), and "updated Ns ago".
  const cards = page.locator('.machine-card');
  await expect(cards.first()).toBeVisible();
  const cardCount = await cards.count();
  expect(cardCount).toBeGreaterThan(0);
  const seenSymbols = new Set<string>();
  for (let i = 0; i < cardCount; i += 1) {
    const card = cards.nth(i);
    await expect(card.locator('.machine-state')).not.toBeEmpty();
    await expect(card.locator('.machine-label')).not.toBeEmpty();
    const symbol = (await card.locator('.machine-mark').innerText()).trim();
    expect(symbol.length).toBeGreaterThan(0);
    seenSymbols.add(symbol);
    const basis = card.locator('.machine-basis');
    await expect(basis).toBeVisible();
    await expect(basis).toContainText(/timer|reported|no recent data/);
    const updated = card.locator('.machine-updated');
    await expect(updated).toHaveText(/^updated (just now|\d+[smhd] ago)$/);
  }
  expect(seenSymbols.size).toBeGreaterThanOrEqual(2);
  await page.screenshot({ path: path.join(screenshotsDir, 'room.png') });

  // Tap W27 -> machine sheet with Start this machine + one-tap corrections.
  const flowCard = page
    .locator('.machine-card')
    .filter({ has: page.locator('.machine-label', { hasText: /^W27$/ }) });
  await expect(flowCard).toBeVisible();
  await flowCard.click();
  const sheet = page.locator('[role="dialog"].sheet');
  await expect(sheet).toBeVisible();
  await expect(page.locator('#sheet-title')).toContainText('W27');
  await expect(sheet.locator('.action-start')).toBeVisible();
  await expect(sheet.locator('.action-start')).toContainText('Start this machine');
  await expect(sheet.locator('.preset-chip')).toHaveCount(3);
  for (const label of ['30 min', '45 min', '60 min']) {
    await expect(sheet.locator('.preset-chip', { hasText: label })).toBeVisible();
  }
  for (const correction of ["It's free", 'In use (~60m)', 'Broken', 'Collected']) {
    await expect(sheet.locator('.correction-btn', { hasText: correction })).toBeVisible();
  }
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(screenshotsDir, 'machine-sheet.png') });

  // One tap on Start this machine creates the started report and countdown.
  await sheet.locator('.action-start').click();
  await expect(sheet.locator('.sheet-message')).toContainText(/Started — 60-minute countdown/);
  await sheet.locator('.sheet-close').click();
  await expect(sheet).toBeHidden();

  const startedCard = page
    .locator('.machine-card')
    .filter({ has: page.locator('.machine-label', { hasText: /^W27$/ }) });
  await expect(startedCard.locator('.machine-state')).toHaveText('In use');
  const countdown = startedCard.locator('.machine-detail');
  await expect(countdown).toHaveText(/^\d+:\d{2} left$/);
  await expect(startedCard.locator('.machine-basis')).toContainText('timer');
  const firstCountdown = await countdown.innerText();
  await page.waitForTimeout(1100);
  const secondCountdown = await countdown.innerText();
  expect(secondCountdown).not.toBe(firstCountdown);
  expect(secondCountdown).toMatch(/^\d+:\d{2} left$/);

  // One-tap "It's free" correction clears the countdown immediately.
  await startedCard.click();
  await expect(sheet).toBeVisible();
  await sheet.locator('.correction-btn', { hasText: "It's free" }).click();
  await expect(sheet.locator('.sheet-message')).toContainText(/marked free/);
  await sheet.locator('.sheet-close').click();
  await expect(sheet).toBeHidden();

  const clearedCard = page
    .locator('.machine-card')
    .filter({ has: page.locator('.machine-label', { hasText: /^W27$/ }) });
  await expect(clearedCard.locator('.machine-state')).toHaveText('Free');
  await expect(clearedCard.locator('.machine-detail')).toHaveText('Ready to use');
  await expect(clearedCard.locator('.machine-detail')).not.toHaveText(/left$/);
  await expect(clearedCard.locator('.machine-basis')).toContainText(
    /reported (just now|\d+[smhd] ago)/,
  );
  await expect(clearedCard.locator('.machine-basis')).not.toContainText('timer');
});

test('deep links /r/:id and /m/:id?action=start resolve in the built PWA', async ({ page }) => {
  await page.goto(`/r/${ROOM_ID}`);
  await expect(page).toHaveURL(new RegExp(`/r/${ROOM_ID}$`));
  await expect(page.locator('.room-heading h1')).toHaveText(ROOM_NAME);

  // Machine deep link opens the sheet with the start action focused.
  await page.goto('/m/400-broome-laundry-w28?action=start');
  const sheet = page.locator('[role="dialog"].sheet');
  await expect(sheet).toBeVisible();
  await expect(page.locator('#sheet-title')).toContainText('W28');
  const startButton = sheet.locator('.action-start');
  await expect(startButton).toBeVisible();
  await expect(startButton).toContainText('Start this machine');
  await expect(startButton).toBeFocused();
  await expect(page.locator('.room-heading h1')).toHaveText(ROOM_NAME);

  // Adoption kit: invite button is present on the room page.
  await page.goto(`/r/${ROOM_ID}`);
  await expect(page.getByRole('button', { name: /Invite your floor/ })).toBeVisible();

  // Printable poster + per-machine QR sheet page.
  await page.goto('/admin/posters');
  await expect(page.getByRole('heading', { name: /Posters & QR codes/ })).toBeVisible();
  await expect(page.locator('.poster-warning')).toContainText('Only post with building permission.');
  await expect(page.locator('.print-page .poster-note').first()).toContainText(
    'Only post with building permission.',
  );
  await expect(page.locator('.qr-card')).toHaveCount(12);
  await expect(page.locator('.qr-card .qr-image').first()).toBeVisible();
});

test('all-states fixture shows every state including done_awaiting_pickup with trust badges', async ({
  page,
}) => {
  await page.route('**/api/rooms/*/status', async (route) => {
    if (route.request().method() !== 'GET') {
      await route.continue();
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(stateShowcase()),
    });
  });

  await page.goto(`/r/${ROOM_ID}`);
  await expect(page.locator('.room-heading h1')).toHaveText(ROOM_NAME);

  const states = ['free', 'in_use', 'finishing', 'done_awaiting_pickup', 'broken', 'unknown'];
  for (const state of states) {
    const card = page.locator(`.machine-card.state-${state}`).first();
    await expect(card).toBeVisible();
    await expect(card.locator('.machine-state')).not.toBeEmpty();
    await expect(card.locator('.machine-mark')).not.toBeEmpty();
    await expect(card.locator('.machine-basis')).toBeVisible();
  }

  // States are distinguishable by shape, not color alone (6 unique symbols).
  const stateSymbols = await page.evaluate(() => {
    const map: Record<string, string> = {};
    document.querySelectorAll('.machine-card').forEach((card) => {
      const state = Array.from(card.classList).find((c) => c.startsWith('state-')) ?? '';
      const mark = card.querySelector('.machine-mark')?.textContent?.trim() ?? '';
      if (state && mark && !(state in map)) map[state] = mark;
    });
    return map;
  });
  expect(Object.keys(stateSymbols).length).toBe(states.length);
  expect(new Set(Object.values(stateSymbols)).size).toBe(states.length);

  // Trust badges: timer, reported Nm ago, no recent data.
  await expect(
    page.locator('.machine-card.state-in_use .machine-basis').first(),
  ).toContainText('timer');
  await expect(
    page.locator('.machine-card.state-done_awaiting_pickup .machine-basis').first(),
  ).toContainText('timer');
  await expect(
    page.locator('.machine-card.state-free .machine-basis').first(),
  ).toContainText(/reported (just now|\d+[smhd] ago)/);
  await expect(
    page.locator('.machine-card.state-unknown .machine-basis').first(),
  ).toContainText('no recent data');

  const doneCard = page.locator('.machine-card.state-done_awaiting_pickup').first();
  await expect(doneCard.locator('.machine-state')).toHaveText('Awaiting pickup');
  await expect(doneCard.locator('.machine-detail')).toHaveText(/^free in \d+:\d{2}$/);
  await expect(doneCard).toHaveCSS('border-top-width', '2px');

  await expect(page.locator('.machine-card.state-broken .machine-label').first()).toHaveCSS(
    'text-decoration-line',
    'line-through',
  );
  await expect(page.locator('.machine-card.state-unknown').first()).toHaveCSS(
    'border-top-style',
    'dashed',
  );
  await expect(page.locator('.machine-updated').first()).toHaveText(/^updated \d+s ago$/);
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(screenshotsDir, 'room-all-states.png') });

  await doneCard.scrollIntoViewIfNeeded();
  await page.waitForTimeout(200);
  await page.screenshot({ path: path.join(screenshotsDir, 'done-awaiting-pickup.png') });

  for (const name of [
    'home.png',
    'room.png',
    'machine-sheet.png',
    'room-all-states.png',
    'done-awaiting-pickup.png',
  ]) {
    expectPhoneScreenshot(name);
  }
});
