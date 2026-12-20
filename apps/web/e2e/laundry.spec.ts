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

  // Every visible card shows state text; the in-use card also has a countdown.
  const cards = page.locator('.machine-card');
  const cardCount = await cards.count();
  expect(cardCount).toBeGreaterThan(0);
  for (let i = 0; i < cardCount; i += 1) {
    const card = cards.nth(i);
    await expect(card.locator('.machine-state')).not.toBeEmpty();
    await expect(card.locator('.machine-label')).not.toBeEmpty();
  }
  await page.screenshot({ path: path.join(screenshotsDir, 'room.png') });

  // Open the machine sheet for the in-use machine.
  await inUseCard.click();
  const sheet = page.locator('[role="dialog"].sheet');
  await expect(sheet).toBeVisible();
  await expect(page.locator('#sheet-title')).toContainText('W26');
  await expect(sheet.locator('.state-pill')).toHaveText('In use');
  await expect(page.locator('#sheet-status-line')).toContainText(/\d+:\d{2} left/);
  await expect(sheet.locator('.action-pay')).toContainText('Pay in vendor app');
  // Let the sheet slide-in animation finish before capturing.
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(screenshotsDir, 'machine-sheet.png') });

  // Screenshots are phone-sized (390x844 PNG).
  for (const name of ['home.png', 'room.png', 'machine-sheet.png']) {
    const buffer = fs.readFileSync(path.join(screenshotsDir, name));
    // PNG IHDR width/height are big-endian uint32 at offsets 16 and 20.
    expect(buffer.readUInt32BE(16)).toBe(390);
    expect(buffer.readUInt32BE(20)).toBe(844);
  }
});
