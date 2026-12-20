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

function iso(offsetMs: number): string {
  return new Date(Date.now() + offsetMs).toISOString();
}

/**
 * Deterministic room status used only for the all-states QA screenshot: one
 * machine per state (free, in_use, finishing, broken, unknown) plus their
 * labels, shapes and countdowns. The live server data path is exercised by the
 * first test; this fixture only makes the screenshot review reproducible.
 */
function stateShowcase(): unknown {
  const updatedAt = iso(-42_000);
  const base = {
    cycleMinutes: 60,
    source: 'simulated',
    lastUpdated: updatedAt,
    confidence: 0.9,
  };
  const machine = (
    id: string,
    label: string,
    type: 'washer' | 'dryer',
    x: number,
    y: number,
    state: 'free' | 'in_use' | 'finishing' | 'broken' | 'unknown',
    estimatedEndAt: string | null,
  ) => ({ ...base, id, label, type, positionX: x, positionY: y, state, estimatedEndAt });
  const washers = [
    machine('400-broome-laundry-w26', 'W26', 'washer', 0, 0, 'free', null),
    machine('400-broome-laundry-w27', 'W27', 'washer', 1, 0, 'in_use', iso(25 * 60_000)),
    machine('400-broome-laundry-w28', 'W28', 'washer', 2, 0, 'finishing', iso(3 * 60_000)),
    machine('400-broome-laundry-w29', 'W29', 'washer', 3, 0, 'broken', null),
    machine('400-broome-laundry-w30', 'W30', 'washer', 4, 0, 'unknown', null),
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

test('Home -> room -> machine sheet shows state text and countdown', async ({ page, request }) => {
  fs.mkdirSync(screenshotsDir, { recursive: true });

  // Make the production-simulated data deterministic: report W1 as just
  // started so the room card has an in-use state and a live countdown.
  const reportResponse = await request.post(`/api/machines/${FORCED_MACHINE_ID}/reports`, {
    headers: { 'X-Device-Id': DEVICE_ID },
    data: { kind: 'started' },
  });
  expect(reportResponse.status()).toBe(201);
  const reportBody = (await reportResponse.json()) as { applied: boolean };
  expect(reportBody.applied).toBe(true);

  // Home: building tabs and rooms.
  await page.goto('/');
  await expect(page.getByRole('heading', { name: /Know before/ })).toBeVisible();
  const buildingTab = page.locator('button.building-tab', { hasText: BUILDING_NAME });
  await expect(buildingTab).toBeVisible();
  await buildingTab.click();
  const roomOption = page.locator('button.room-option', { hasText: ROOM_NAME });
  await expect(roomOption).toBeVisible();
  await roomOption.click();
  await expect(page.locator('#summary-room-name')).toHaveText(ROOM_NAME);
  await page.screenshot({ path: path.join(screenshotsDir, 'home.png') });

  // Open the room view.
  await page.locator('a.summary-cta', { hasText: 'Open room' }).click();
  await expect(page).toHaveURL(new RegExp(`#/room/${ROOM_ID}`));
  await expect(page.locator('.room-heading h1')).toHaveText(ROOM_NAME);

  // Wait for the deterministic in-use card and its countdown.
  const inUseCard = page.locator('.machine-card.state-in_use').first();
  await expect(inUseCard).toBeVisible();
  await expect(inUseCard.locator('.machine-state')).toHaveText('In use');
  const countdown = inUseCard.locator('.machine-detail');
  await expect(countdown).toHaveText(/^\d+:\d{2} left$/);

  // Every visible card shows state text and a shape symbol (not color alone)
  // plus an "updated Ns/m ago" line; the in-use card also has a countdown.
  const cards = page.locator('.machine-card');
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
    const updated = card.locator('.machine-updated');
    await expect(updated).toHaveText(/^updated (just now|\d+[smhd] ago)$/);
  }
  // Different states use different shapes, not color alone.
  const stateSymbols = await page.evaluate(() => {
    const map: Record<string, string> = {};
    document.querySelectorAll('.machine-card').forEach((card) => {
      const state = Array.from(card.classList).find((c) => c.startsWith('state-')) ?? '';
      const mark = card.querySelector('.machine-mark')?.textContent?.trim() ?? '';
      if (state && mark && !(state in map)) map[state] = mark;
    });
    return map;
  });
  expect(Object.keys(stateSymbols).length).toBeGreaterThanOrEqual(2);
  expect(new Set(Object.values(stateSymbols)).size).toBe(Object.keys(stateSymbols).length);
  // Countdown ticks down (no need to wait a full second: just confirm the
  // server/clock formatting changes between two samples a second apart).
  const firstCountdown = await countdown.innerText();
  await page.waitForTimeout(1100);
  const secondCountdown = await countdown.innerText();
  expect(secondCountdown).not.toBe(firstCountdown);
  expect(secondCountdown).toMatch(/^\d+:\d{2} left$/);
  await page.screenshot({ path: path.join(screenshotsDir, 'room.png') });

  // Open the machine sheet for the in-use machine.
  await inUseCard.click();
  const sheet = page.locator('[role="dialog"].sheet');
  await expect(sheet).toBeVisible();
  await expect(page.locator('#sheet-title')).toContainText('W26');
  await expect(sheet.locator('.state-pill')).toContainText('In use');
  await expect(page.locator('#sheet-status-line')).toContainText(/\d+:\d{2} left/);
  await expect(sheet.locator('.action-pay')).toContainText('Pay in vendor app');
  // Let the sheet slide-in animation finish before capturing.
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(screenshotsDir, 'machine-sheet.png') });

  // Deterministic all-states screenshot: intercept only the status endpoint
  // so every state (free, in use, finishing, broken, unknown) appears with its
  // text, shape, countdown and "updated Ns ago" line.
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
  await page.goto(`/#/room/${ROOM_ID}`);
  await page.reload();
  await expect(page.locator('.room-heading h1')).toHaveText(ROOM_NAME);
  for (const state of ['free', 'in_use', 'finishing', 'broken', 'unknown']) {
    const card = page.locator(`.machine-card.state-${state}`).first();
    await expect(card).toBeVisible();
    await expect(card.locator('.machine-state')).not.toBeEmpty();
    await expect(card.locator('.machine-mark')).not.toBeEmpty();
  }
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

  // Screenshots are phone-sized (390x844 PNG).
  for (const name of [
    'home.png',
    'room.png',
    'machine-sheet.png',
    'room-all-states.png',
  ]) {
    const buffer = fs.readFileSync(path.join(screenshotsDir, name));
    // PNG IHDR width/height are big-endian uint32 at offsets 16 and 20.
    expect(buffer.readUInt32BE(16)).toBe(390);
    expect(buffer.readUInt32BE(20)).toBe(844);
  }
});
