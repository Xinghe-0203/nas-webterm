import './bundled-font.css';
import './style.css';
import { App } from './app';

interface FnConfig {
  base?: string;
  baseRaw?: string;
  version?: string;
  appName?: string;
  displayName?: string;
}

declare global {
  interface Window {
    __FN__?: FnConfig;
  }
}

// 服务端只注入 HTML 数据，不拼接可执行脚本。保持原有网关配置接口。
const { fnBase, fnVersion, fnAppName, fnDisplayName } = document.documentElement.dataset;
const fn: FnConfig = window.__FN__ ??= {
  base: fnBase,
  baseRaw: fnBase,
  version: fnVersion,
  appName: fnAppName,
  displayName: fnDisplayName,
};

/** 网关前缀由服务端注入；本地开发时退回相对路径。 */
function resolveBase(): string {
  const raw = fn.baseRaw || fn.base || '';
  if (!raw || raw.includes('__FN_')) return './';
  return raw.endsWith('/') ? raw : `${raw}/`;
}

// 配置与会话列表由 App 并行读取，首屏不再串行请求两份相同的配置。
new App({ base: resolveBase(), fontSize: 14 }).start();
