import { describe, expect, it } from 'vitest';
import { canSubmitAgentMessage, isImeConfirmation } from './chatInput.js';

describe('聊天输入 IME 保护', () => {
  it('识别正在组词的 Enter', () => {
    expect(isImeConfirmation({ isComposing: true, keyCode: 13 })).toBe(true);
  });

  it('兼容 Safari 组词结束时的 229 键码', () => {
    expect(isImeConfirmation({ isComposing: false, keyCode: 229 })).toBe(true);
  });

  it('普通 Enter 可以提交', () => {
    expect(isImeConfirmation({ isComposing: false, keyCode: 13 })).toBe(false);
  });
});

describe('分析中的提交限制', () => {
  it('分析中禁止提交，避免消息进入未执行的等待状态', () => {
    expect(canSubmitAgentMessage(false, true)).toBe(false);
  });

  it('分析完成且没有其他运行任务时允许提交', () => {
    expect(canSubmitAgentMessage(false, false)).toBe(true);
  });

  it('Agent 正在执行时仍禁止提交', () => {
    expect(canSubmitAgentMessage(true, false)).toBe(false);
  });
});
