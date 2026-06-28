import type { SiteConfig } from "../config.js";
import { newApiAdapter } from "./newapi.js";
import type { SiteAdapter } from "./types.js";

const adapters = new Map<string, SiteAdapter>([[newApiAdapter.id, newApiAdapter]]);

export function resolveSiteAdapter(site: SiteConfig): SiteAdapter {
  const adapter = adapters.get(site.adapter);
  if (!adapter) {
    throw new Error(`站点 ${site.id} 使用了未知适配器：${site.adapter}`);
  }
  return adapter;
}

export type { CheckInResult, SiteAdapter } from "./types.js";
