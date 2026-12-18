/**
 * 变体入口：决定用哪个 AI 桥接实现。
 *
 * 默认使用真实实现；普通版由 Vite 在构建图中把本入口替换为
 * bridge-null.ts（空实现，AI 代码不进 bundle），不改写工作树。
 *
 * 这样 app.ts（终端主体）完全不需要知道当前是哪个变体，
 * 也不用写任何 `if (isAi)` 分支。
 */

export { AI_BRIDGE, createAiBridge } from './ai/bridge-ai';
