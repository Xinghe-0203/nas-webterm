import { defineConfig, type Plugin } from 'vite';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pageTemplate } from './scripts/page';

/**
 * 清理上一轮的构建产物。
 *
 * 不能用 emptyOutDir：app/ui/config 是飞牛桌面入口配置，必须保留。
 */
function cleanOldAssets(): Plugin {
  const generated = /^(?:index-[\w-]+\.(?:js|css)|addon-webgl-[\w-]+\.js|nerd-[\w-]+\.woff2)$/;
  let uiDir: string;
  return {
    name: 'nas-webterm-clean-assets',
    apply: 'build',
    configResolved(config) {
      uiDir = resolve(config.root, config.build.outDir);
    },
    // 新产物写入成功后才清理。使用本轮实际输出目录，避免 --outDir 误删别的变体。
    writeBundle(_options, bundle) {
      for (const prefix of ['', 'assets/']) {
        const dir = join(uiDir, prefix);
        if (!existsSync(dir)) continue;
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (!entry.isFile() || !generated.test(entry.name) || bundle[prefix + entry.name]) continue;
          rmSync(join(dir, entry.name), { force: true });
        }
      }
    },
  };
}

export default defineConfig(({ command, mode }) => {
  const srcDir = fileURLToPath(new URL('./src', import.meta.url));
  const store = process.env.VITE_PACKAGE_PROFILE === 'store';
  const stripped = existsSync(join(srcDir, 'bridge-null.ts'));
  if (stripped && mode === 'ai') throw new Error('普通版源码不包含 AI 实现');
  const gateway = command === 'build' && (mode === 'ai' || mode === 'plain');
  const plain = stripped || mode === 'plain' || (mode !== 'ai' && process.env.WITH_AI === '0');

  return {
    base: './',
    resolve: {
      // 直接替换构建图的入口，不写回源码；普通版不引用任何外部 AI 模块。
      alias: [
        ...(plain && !stripped ? [{ find: './variant-bridge', replacement: join(srcDir, 'ai/bridge-null.ts') }] : []),
        ...(store ? [{ find: './bundled-font.css', replacement: join(srcDir, 'system-font.css') }] : []),
      ],
    },
    plugins: [cleanOldAssets(), pageTemplate(plain, gateway), ...(store ? [{
      name: 'nas-webterm-store-profile',
      transformIndexHtml: () => [{ tag: 'meta', attrs: { name: 'nas-webterm-profile', content: 'store' } }],
    }] : [])],
    build: {
      outDir: '../app/ui',
      emptyOutDir: false,
      assetsDir: 'assets',
      // Keep ES2021 logical assignment intact. Downleveling xterm 6's prebuilt
      // ESM before esbuild minification can break DECRQM and stall all PTY output.
      // https://github.com/xtermjs/xterm.js/issues/5800
      target: 'es2021',
      sourcemap: false,
      chunkSizeWarningLimit: 1500,
    },
    server: {
      port: 5173,
      strictPort: false,
    },
  };
});
