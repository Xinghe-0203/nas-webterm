import type { Plugin } from 'vite';

/** 使用显式边界，而不是用非贪婪正则猜测嵌套 div 的结束位置。 */
function stripAi(html: string): string {
  const result = html.replace(/<!-- AI-ONLY-BEGIN -->[\s\S]*?<!-- AI-ONLY-END -->/g, '');
  if (/<!-- AI-ONLY-|data-ai-only|id="ai-/.test(result)) {
    throw new Error('普通版首页仍有 AI 元素，请检查 AI-ONLY 边界');
  }
  return result;
}

/** 只改写网关构建的资源属性，保留独立 vite preview 的相对路径。 */
export function pageTemplate(plain: boolean, gateway: boolean): Plugin {
  return {
    name: 'nas-webterm-template',
    transformIndexHtml: {
      order: 'post',
      handler(html) {
        if (plain) html = stripAi(html);
        if (!gateway) return html;
        const result = html.replace(/(\b(?:src|href)=["'])\.\/(assets|images)\//g, '$1__FN_BASE_RAW__$2/');
        if (!result.includes('__FN_BASE_RAW__assets/')) {
          throw new Error('未找到网关资源路径，请检查 Vite 输出');
        }
        return result;
      },
    },
  };
}
