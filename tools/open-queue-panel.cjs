'use strict';

// Wait for the task stream before opening the live composer's contextual + menu.
module.exports = async function openQueuePanel(page, id) {
  await page.locator('.th-composer [data-cmp="add"]').waitFor();
  await page.waitForFunction(id => window.MH?.model?.task(id)?.status === 'queued', id);
  if (await page.locator('[data-cmp="queue-hide"]').isVisible()) return;
  await page.locator('.th-composer [data-cmp="add"]').click();
  await page.locator('.cmp-add-sheet:not(.is-leaving) [data-add-id="queue"], .menu:not(.is-leaving) .menu-item:has-text("管理待处理消息")').first().click();
  await page.locator('[data-cmp="queue-hide"]').waitFor();
};
