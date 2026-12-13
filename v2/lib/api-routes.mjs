/**
 * 只读 API 路由表与站点源库打开原语。
 *
 * 独立于 server.mjs，使工作线程（api-worker.mjs）无需加载 HTTP 服务依赖即可复用路由与开库逻辑。
 */

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { ensureAggIndexes, LOGS_SCHEMA } from '../store/site-logs.mjs';

// 物化表查询热路径仅需几十至数百 KB，256 MB mmap 兼顾未对齐切片与 /api/rows 明细分页
const MMAP_BYTES = 256 * 1024 * 1024;

/**
 * 打开只读源库。库文件不存在时先按采集器的表结构建一个空库并初始化物化表，
 * 让面板以「暂无数据」启动。
 */
export function openSourceDb(file) {
  const resolved = path.resolve(file);
  if (!fs.existsSync(resolved)) {
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    const created = new DatabaseSync(resolved);
    created.exec(LOGS_SCHEMA);
    ensureAggIndexes(created);
    created.close();
    console.warn(`[v2] 源库不存在，已创建空库：${resolved}（等待采集器写入）`);
  }
  const db = new DatabaseSync(resolved, { readOnly: true });
  db.exec('PRAGMA busy_timeout = 10000');
  db.exec(`PRAGMA mmap_size = ${MMAP_BYTES}`);
  return db;
}

export const API_ROUTES = {
  '/api/meta': (api) => api.meta(),
  '/api/view': (api, url) => api.view(url.searchParams),
  '/api/overview': (api, url) => api.overview(url.searchParams),
  '/api/trend': (api, url) => api.trend(url.searchParams),
  '/api/profit': (api, url) => api.profit(url.searchParams),
  '/api/channels': (api, url) => api.channels(url.searchParams),
  '/api/groups': (api, url) => api.groups(url.searchParams),
  '/api/users': (api, url) => api.users(url.searchParams),
  '/api/models': (api, url) => api.models(url.searchParams),
  '/api/capital': (api, url) => api.capital(url.searchParams),
  '/api/upstreams': (api, url) => api.upstreams(url.searchParams),
  '/api/quality': (api) => api.quality(),
  '/api/errors': (api, url) => api.errors(url.searchParams),
  '/api/status': (api, url) => api.status(url.searchParams),
  '/api/routes': (api) => api.routeGraph(),
  '/api/rows': (api, url) => api.rows(url.searchParams),
  '/api/healthz': () => ({ ok: true }),
};
