// Background service worker: short-lived, never does long work (MV3 kills it after ~30s idle).
// Jobs: open the side panel on toolbar-icon click; the "Ask about selection" context menu.
import { captureSelection, MENU_ID, PENDING_KEY, type PendingSelection } from '@/lib/selection';

export default defineBackground(() => {
  browser.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch((err: unknown) => console.error('setPanelBehavior failed', err));

  // onInstalled also fires on extension updates/reloads; removeAll avoids a duplicate-id error.
  browser.runtime.onInstalled.addListener(() => {
    void browser.contextMenus
      .removeAll()
      .then(() =>
        browser.contextMenus.create({ id: MENU_ID, title: 'Ask AskThePage about “%s”', contexts: ['selection'] }),
      )
      .catch((err: unknown) => console.error('context menu setup failed', err));
  });

  browser.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId !== MENU_ID || tab?.id === undefined || tab.id < 0) return;
    const tabId = tab.id;
    // sidePanel.open() is only allowed during the user gesture: call it before any await.
    browser.sidePanel.open({ tabId }).catch((err: unknown) => console.error('sidePanel.open failed', err));
    void captureSelection(tabId, info.selectionText ?? '').then((sel) => {
      if (!sel) return;
      const pending: PendingSelection = {
        tabId,
        url: tab.url ?? info.pageUrl ?? '',
        title: tab.title ?? '',
        text: sel.text,
        truncated: sel.truncated,
        at: Date.now(),
      };
      return browser.storage.session.set({ [PENDING_KEY]: pending });
    });
  });
});
