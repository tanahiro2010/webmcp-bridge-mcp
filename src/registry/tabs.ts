import type { WebMcpTab } from "../types.js";

export type TabUpsert = Partial<Omit<WebMcpTab, "tabId">> & { tabId: number };

/**
 * In-memory registry of WebMCP-capable tabs the extension has told us about,
 * kept up to date purely by push events (tab/webmcp_detected, tab/webmcp_installed,
 * tab/active_changed, tab/webmcp_removed). Cleared entirely on extension disconnect
 * since none of this state is valid without a live extension on the other end.
 */
export class TabRegistry {
  private readonly tabs = new Map<number, WebMcpTab>();
  private activeTabId: number | undefined;

  upsertTab(update: TabUpsert): WebMcpTab {
    const existing = this.tabs.get(update.tabId);
    const merged: WebMcpTab = {
      tabId: update.tabId,
      url: update.url ?? existing?.url ?? "",
      title: update.title ?? existing?.title ?? "",
      origin: update.origin ?? existing?.origin ?? "",
      active: update.active ?? existing?.active ?? false,
      installed: update.installed ?? existing?.installed ?? false,
      tools: update.tools ?? existing?.tools ?? [],
      lastSeenAt: Date.now(),
      navigationEpoch: update.navigationEpoch ?? existing?.navigationEpoch ?? 0,
      manifestHash: update.manifestHash ?? existing?.manifestHash ?? "",
    };
    this.tabs.set(update.tabId, merged);
    return merged;
  }

  removeTab(tabId: number): void {
    this.tabs.delete(tabId);
    if (this.activeTabId === tabId) {
      this.activeTabId = undefined;
    }
  }

  setActive(tabId: number): void {
    this.activeTabId = tabId;
    for (const [id, tab] of this.tabs) {
      if (tab.active !== (id === tabId)) {
        this.tabs.set(id, { ...tab, active: id === tabId });
      }
    }
  }

  list(): WebMcpTab[] {
    return Array.from(this.tabs.values());
  }

  get(tabId: number): WebMcpTab | undefined {
    return this.tabs.get(tabId);
  }

  getActive(): WebMcpTab | undefined {
    return this.activeTabId !== undefined ? this.tabs.get(this.activeTabId) : undefined;
  }

  getActiveTabId(): number | undefined {
    return this.activeTabId;
  }

  clear(): void {
    this.tabs.clear();
    this.activeTabId = undefined;
  }
}
