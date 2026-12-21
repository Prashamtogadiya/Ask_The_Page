// Background service worker: short-lived, never does long work (MV3 kills it after ~30s idle).
// Its only jobs: open the side panel on toolbar-icon click; later, context menus.
export default defineBackground(() => {
  browser.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch((err: unknown) => console.error('setPanelBehavior failed', err));
});
