import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AgentScriptToolService } from './agent-script-tool.service.js';

describe('AgentScriptToolService 停止', () => {
  it('清理 run 时结束仍在等待的动态脚本', async () => {
    const outputRoot = fs.mkdtempSync(path.join(process.cwd(), '.agent-script-stop-'));
    try {
      const service = new AgentScriptToolService(outputRoot);
      const registration = service.register({
        name: 'dynamic_wait',
        displayName: '等待',
        description: '永不完成的测试脚本',
        parameters: {},
        source: 'async function main() { return new Promise(() => {}); }',
      }, 'run-stop');
      expect(registration.success).toBe(true);
      const execution = service.execute('dynamic_wait', {}, 'run-stop');

      service.cleanupRun('run-stop');

      const result = await Promise.race([
        execution,
        new Promise<'still-running'>((resolve) => { setTimeout(() => resolve('still-running'), 50); }),
      ]);
      expect(result).toMatchObject({ success: false, error: '已取消' });
    } finally {
      fs.rmSync(outputRoot, { recursive: true, force: true });
    }
  });
});
