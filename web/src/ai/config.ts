/** 服务端返回的 AI 配置视图（密钥只给掩码，系统提示词不下发）。 */
/** 服务端按「模型上下文窗口」自动推导出来的预算（只读）。 */
export interface AiDerivedBudget {
  /** 终端上下文长度（字符） */
  contextChars: number;
  /** 单条命令输出回灌长度（字符） */
  observeChars: number;
  /** 长期记忆容量（字符） */
  memoryMaxChars: number;
  /** 保留的对话轮数 */
  historyTurns: number;
  /** 单次任务步数上限 */
  maxSteps: number;
}

export type ApiProtocol = 'openai' | 'anthropic';

export interface AiPublicConfig {
  executionProfile?: 'store'|'manual';
  aiPolicy?: 'readOnly'|'configurable';
  /** Missing in configs saved before native Anthropic support. */
  protocol?: ApiProtocol;
  enabled: boolean;
  /** Enforced by the backend. Absent in older servers; never imply enforcement there. */
  readOnly?: boolean;
  baseUrl: string;
  model: string;
  temperature: number;
  maxTokens: number;
  includeContext: boolean;
  stream: boolean;
  hasKey: boolean;
  keyMask: string;
  /** 模型的上下文窗口（tokens）。其它预算全部按它换算 */
  contextWindow: number;
  /** 是否启用长期记忆 */
  memoryEnabled: boolean;
  /** '' 使用模型默认值；DeepSeek 支持 disabled / low / high / max */
  reasoningEffort: string;
  /** 服务端推导出的预算，界面只读展示 */
  derived?: AiDerivedBudget;
}

// 与 rust/src/ai/provider.rs 同步。仅识别明确支持该协议的模型，避免向
// 通用兼容接口或本地蒸馏模型发送 DeepSeek 专有的 thinking 字段。
const deepSeekModels = new Set([
  'deepseek-flash', 'deepseek-v4-pro', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp',
]);

const deepSeekChoices = [
  ['', '默认（高 · high）'],
  ['disabled', '关闭思考'],
  ['low', '低 · low'],
  ['high', '高 · high'],
  ['max', '最高 · max'],
] as const;

const compatibleChoices = [
  ['', '默认（不指定）'],
  ['minimal', '最小 · minimal'],
  ['low', '低 · low'],
  ['medium', '中 · medium'],
  ['high', '高 · high'],
] as const;

export function reasoningOptions(model: string, effort: string) {
  const deepSeek = deepSeekModels.has(model.trim().toLowerCase());
  const choices = deepSeek ? deepSeekChoices : compatibleChoices;
  // 恢复旧设置、切换模型时保持与服务端相同的映射。切回通用接口时清掉专属选项。
  let value = effort.trim().toLowerCase();
  if (deepSeek) {
    if (value === 'minimal') value = 'low';
    if (value === 'medium' || value === 'xhigh') value = 'high';
    if (value === 'ultra') value = 'max';
    if (value === 'none') value = 'disabled';
  }
  if (!choices.some(([id]) => id === value)) value = '';
  return { choices, value, ignoreTemperature: deepSeek && value !== 'disabled' };
}
