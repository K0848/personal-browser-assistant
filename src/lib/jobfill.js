import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const JOBFILL_NOT_INSTALLED = '未检测到 Jobfill。请安装 https://github.com/K0848/jobfill-skill 到同级 jobfill 目录，或设置 JOBFILL_SKILL_ROOT。';
const sibling = fileURLToPath(new URL('../../../jobfill/', import.meta.url));

export function resolveJobfill() {
  const root = process.env.JOBFILL_SKILL_ROOT || sibling;
  const entry = path.resolve(root, 'tools/jobfill-batch-cli.js');
  const adapter = path.resolve(root, 'tools/browser-bridge.js');
  return fs.existsSync(entry) && fs.existsSync(adapter) ? { entry, adapter } : null;
}
