import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { app } from "electron";
import { browserPartitions, browserSession } from "./browser-import/cookie-store";
import { directoryBytes } from "./directory-size";

/** 所有工作区的网页缓存合计超过这个数，就在启动后自动清一次。 */
export const BROWSER_CACHE_LIMIT_BYTES = 1024 ** 3;
const CACHE_DIRECTORIES = ["Cache", "Code Cache"] as const;

type CacheLogger = (event: string, data: Record<string, unknown>) => void;

function partitionDirectory(partition: string): string {
  return join(app.getPath("userData"), "Partitions", partition.replace(/^persist:/, ""));
}

async function cacheBytes(partition: string): Promise<number> {
  const root = partitionDirectory(partition);
  const sizes = await Promise.all(CACHE_DIRECTORIES.map((name) => directoryBytes(join(root, name), { readdir, stat })));
  return sizes.reduce((total, size) => total + size, 0);
}

export async function browserCacheBytes(): Promise<number> {
  const sizes = await Promise.all(browserPartitions().map(cacheBytes));
  return sizes.reduce((total, size) => total + size, 0);
}

let clearing: Promise<number> | undefined;

/**
 * 只清能重新下载的网页缓存，返回清理后还剩多少字节。
 * Cookie、本地存储和已保存的密码都不碰，所以不会退出任何网站。
 */
export function clearBrowserCaches(log?: CacheLogger): Promise<number> {
  clearing ??= (async () => {
    const before = await browserCacheBytes();
    for (const partition of browserPartitions()) {
      if (await cacheBytes(partition) === 0) continue;
      try {
        const store = browserSession(partition);
        await store.clearCache();
        await store.clearCodeCaches({});
      } catch (error) {
        log?.("browser_cache_clear_failed", { partition, reason: error instanceof Error ? error.message : String(error) });
      }
    }
    const after = await browserCacheBytes();
    log?.("browser_cache_cleared", { beforeBytes: before, afterBytes: after });
    return after;
  })().finally(() => { clearing = undefined; });
  return clearing;
}

export async function trimBrowserCaches(log?: CacheLogger): Promise<void> {
  if (await browserCacheBytes() > BROWSER_CACHE_LIMIT_BYTES) await clearBrowserCaches(log);
}
