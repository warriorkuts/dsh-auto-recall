// [2026-12-22 容量护栏测试] 只在临时 DSH_HOME 里跑，绝不读写真实记忆库。
// 口径：硬上限 5000 字符（<=5000 允许；>5000 的 append/replace 写前拒绝且不落盘）；预警线 4800（>=4800 告警，仍允许写入）；
// 4000/4500 不是预警线；remove 等缩容/非写入路径不拦；字节只记录、不设阈值。
import { strict as assert } from 'node:assert';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { __test } from '../lib/index.js';

const tool = __test.toolDefs.find((d) => d.name === 'memory_autorecall');
assert.ok(tool, '找不到 memory_autorecall 工具定义');
const statsTool = __test.toolDefs.find((d) => d.name === 'memory_stats');
assert.ok(statsTool, '找不到 memory_stats 工具定义');

const home = mkdtempSync(join(tmpdir(), 'dsh-autorecall-guard-'));
const memoryDir = join(home, 'memory');
mkdirSync(memoryDir, { recursive: true });
const coreFile = join(memoryDir, 'MEMORY.md');
const logFile = join(home, 'maintenance', 'core-capacity.log');
const prevHome = process.env.DSH_HOME;
process.env.DSH_HOME = home;
assert.ok(home.startsWith(tmpdir()), 'DSH_HOME 必须是临时目录');

let pass = 0;
const t = async (name, fn) => { await fn(); pass++; console.log('ok', name); };

const BASE = '# DSH Auto recall\n\n## 用户\n- 用户偏好\n\n## 环境\n- env\n\n## 项目\n- proj\n';
const baseRenderedLen = __test.renderCore(__test.parseCoreSections(BASE)).length;
const reset = () => { writeFileSync(coreFile, BASE, 'utf8'); try { rmSync(logFile, { force: true }); } catch { /* 忽略 */ } };
const logEntries = () => (existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
// 与 acceptance 的 WARN_RE 同口径：成功且未到预警线时，返回里不得出现任何预警字样（含静态文案里的「预警线 4800」）。
const WARN_WORD = /预警|警告|⚠|warn/i;
const reportLen = (msg) => {
  const m = /当前 Auto recall (\d+) 字符 \/ (\d+) 字节/.exec(msg);
  assert.ok(m, '返回里没有长度信息：' + msg);
  return { chars: Number(m[1]), bytes: Number(m[2]) };
};

reset();
// 探针：量出 append / replace 在 renderCore 里的固定增量（换行/空节处理），后面用它精确命中 4799/4800/5000/5001。
const probeAppend = await tool.execute({ action: 'append', section: '用户', text: 'x'.repeat(10) });
const appendDelta = reportLen(probeAppend).chars - baseRenderedLen - 10;
const probeReplace = await tool.execute({ action: 'replace', section: '用户', text: 'y'.repeat(10) });
const replaceDelta = reportLen(probeReplace).chars - baseRenderedLen - 10;

async function appendMsg(target) {
  const k = target - baseRenderedLen - appendDelta;
  assert.ok(k >= 0, '目标长度太小：' + target);
  const msg = await tool.execute({ action: 'append', section: '用户', text: 'x'.repeat(k) });
  return msg;
}
async function replaceMsg(target, fill = 'x') {
  const k = target - baseRenderedLen - replaceDelta;
  assert.ok(k >= 0, '目标长度太小：' + target);
  const msg = await tool.execute({ action: 'replace', section: '用户', text: fill.repeat(k) });
  return msg;
}
async function appendTo(target) { reset(); return appendMsg(target); }
async function replaceTo(target, fill = 'x') { reset(); return replaceMsg(target, fill); }

await t('常量：硬上限 5000 / 预警线 4800 / 无 CORE_WARN_RATIO 导出', () => {
  assert.equal(__test.MAX_CORE_CHARS, 5000);
  assert.equal(__test.CORE_WARN_CHARS, 4800);
  assert.equal(__test.coreWriteGuard('append', 'x'.repeat(5000)), null);
  assert.match(__test.coreWriteGuard('append', 'x'.repeat(5001)), /写入被拒绝/);
});

await t('4000 不预警、允许写入、不写日志', async () => {
  const msg = await appendTo(4000);
  assert.equal(reportLen(msg).chars, 4000);
  assert.equal(readFileSync(coreFile, 'utf8').length, 4000);
  assert.ok(!WARN_WORD.test(msg), msg);
  assert.ok(!msg.includes('4800'), msg);
  assert.match(msg, /已追加/);
  assert.equal(logEntries().length, 0);
});

await t('4500 不预警（旧档位已取消）、允许写入、不写日志', async () => {
  const msg = await appendTo(4500);
  assert.equal(reportLen(msg).chars, 4500);
  assert.equal(readFileSync(coreFile, 'utf8').length, 4500);
  assert.ok(!WARN_WORD.test(msg), msg);
  assert.equal(logEntries().length, 0);
});

await t('4799 不预警、允许写入、不写日志', async () => {
  const msg = await appendTo(4799);
  assert.equal(reportLen(msg).chars, 4799);
  assert.equal(readFileSync(coreFile, 'utf8').length, 4799);
  assert.ok(!WARN_WORD.test(msg), msg);
  assert.ok(!msg.includes('4800'), msg);
  assert.match(msg, /已追加/);
  assert.equal(logEntries().length, 0);
});

await t('4800 允许写入 + 可读预警 + 写日志（chars/bytes/warnAt/over 正确）', async () => {
  const msg = await appendTo(4800);
  assert.equal(reportLen(msg).chars, 4800);
  assert.equal(readFileSync(coreFile, 'utf8').length, 4800);
  assert.match(msg, /（预警：/);
  assert.match(msg, /4800/);
  const logs = logEntries();
  assert.equal(logs.length, 1, JSON.stringify(logs));
  assert.equal(logs[0].warn, 'core-capacity');
  assert.equal(logs[0].chars, 4800);
  assert.equal(logs[0].bytes, Buffer.byteLength(readFileSync(coreFile, 'utf8'), 'utf8'));
  assert.equal(logs[0].limit, 5000);
  assert.equal(logs[0].warnAt, 4800);
  assert.equal(logs[0].over, false);
});

await t('5000 允许写入（带预警）；不是拒绝点', async () => {
  const msg = await appendTo(5000);
  assert.equal(reportLen(msg).chars, 5000);
  assert.equal(readFileSync(coreFile, 'utf8').length, 5000);
  assert.match(msg, /（预警：/);
  assert.ok(!msg.includes('写入被拒绝'), msg);
  const logs = logEntries();
  assert.equal(logs.length, 1);
  assert.equal(logs[0].chars, 5000);
  assert.equal(logs[0].over, false);
});

await t('5001 append 明确拒绝、文件内容与 mtime 不变、不落盘、不写预警日志', async () => {
  reset();
  const before = readFileSync(coreFile, 'utf8');
  const beforeStat = statSync(coreFile);
  const msg = await appendMsg(5001);
  const after = readFileSync(coreFile, 'utf8');
  const afterStat = statSync(coreFile);
  // appendTo 的返回来自目标 5001 的拒绝；拒绝不应改文件
  assert.match(msg, /写入被拒绝/);
  assert.match(msg, /5001/);
  assert.match(msg, /超过硬上限 5000 字符 1 字符/);
  assert.match(msg, /未改动、未落盘/);
  assert.ok(!msg.includes('已追加'), msg);
  assert.equal(after, before);
  assert.equal(after.length, before.length);
  assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
  assert.equal(logEntries().length, 0);
  assert.equal(readdirSync(memoryDir).filter((n) => n.includes('.tmp-')).length, 0, '不应留下临时文件');
});

await t('5001 replace 明确拒绝、文件不变、不写日志', async () => {
  reset();
  const before = readFileSync(coreFile, 'utf8');
  const beforeStat = statSync(coreFile);
  const msg = await replaceMsg(5001);
  assert.match(msg, /写入被拒绝/);
  assert.match(msg, /5001/);
  assert.ok(!msg.includes('已替换'), msg);
  assert.equal(readFileSync(coreFile, 'utf8'), before);
  assert.equal(statSync(coreFile).mtimeMs, beforeStat.mtimeMs);
  assert.equal(logEntries().length, 0);
});

await t('5000 replace 允许（带预警）', async () => {
  const msg = await replaceTo(5000);
  assert.equal(reportLen(msg).chars, 5000);
  assert.match(msg, /已替换/);
  assert.match(msg, /（预警：/);
  assert.equal(readFileSync(coreFile, 'utf8').length, 5000);
});

await t('4799 replace 允许且不预警', async () => {
  const msg = await replaceTo(4799);
  assert.equal(reportLen(msg).chars, 4799);
  assert.ok(!WARN_WORD.test(msg), msg);
  assert.equal(readFileSync(coreFile, 'utf8').length, 4799);
});

await t('字节不设阈值：4800 个中文字符（约 14KB 字节）允许写入并记录字节数', async () => {
  const msg = await replaceTo(4800, '中');
  const len = reportLen(msg);
  assert.equal(len.chars, 4800);
  assert.ok(len.bytes > 14000, '中文字节数应显著大于字符数：' + len.bytes);
  assert.match(msg, /（预警：/);
  assert.ok(!msg.includes('写入被拒绝'), msg);
  const logs = logEntries();
  assert.equal(logs.length, 1);
  assert.equal(logs[0].chars, 4800);
  assert.equal(logs[0].bytes, len.bytes);
  assert.equal(logs[0].bytes, Buffer.byteLength(readFileSync(coreFile, 'utf8'), 'utf8'));
});

await t('remove 是缩容豁免：结果仍 >5000 也放行并提示', async () => {
  reset();
  // 4 个分节各 ~1700 字符，总长 >6500；删掉「用户」后仍 >5000
  const big = (name, n) => '## ' + name + '\n' + '- ' + 'z'.repeat(n) + '\n\n';
  const raw = '# DSH Auto recall\n\n' + big('用户', 1700) + big('环境', 1700) + big('项目', 1700) + big('其他', 1700);
  writeFileSync(coreFile, raw, 'utf8');
  assert.ok(raw.length > 6500, '前置文件应 >6500：' + raw.length);
  const msg = await tool.execute({ action: 'remove', section: '用户' });
  assert.match(msg, /已删除/);
  assert.ok(!msg.includes('写入被拒绝'), msg);
  const after = readFileSync(coreFile, 'utf8');
  assert.ok(after.length > 5000, '删除后的结果仍应 >5000：' + after.length);
  assert.ok(!after.includes('## 用户'));
  assert.match(msg, /仍超过硬上限/);
  // 结果 >5000 时 remove 仍会写预警日志（记录事实，不阻止写入）
  const logs = logEntries();
  assert.equal(logs.length, 1);
  assert.equal(logs[0].over, true);
  assert.equal(logs[0].chars, after.length);
});

await t('warnCoreCapacity 入口：4799 不写日志、4800 写日志；空 maintenance 目录能自建', () => {
  reset();
  __test.warnCoreCapacity('x'.repeat(4799));
  assert.equal(logEntries().length, 0);
  __test.warnCoreCapacity('x'.repeat(4800));
  const logs = logEntries();
  assert.equal(logs.length, 1);
  assert.equal(logs[0].chars, 4800);
  assert.equal(logs[0].bytes, 4800);
});

await t('非写入路径不被拦：memory_stats 在超限文件上只读、报告超限与字节', async () => {
  reset();
  const raw = '# DSH Auto recall\n\n## 用户\n- ' + 'q'.repeat(5200) + '\n';
  writeFileSync(coreFile, raw, 'utf8');
  const before = readFileSync(coreFile, 'utf8');
  const out = await statsTool.execute({});
  assert.equal(readFileSync(coreFile, 'utf8'), before, 'memory_stats 不应改文件');
  assert.match(out, /超过硬上限/);
  assert.match(out, new RegExp('' + raw.trim().length));
  assert.match(out, /预警线 4800/);
  assert.match(out, new RegExp(Buffer.byteLength(raw.trim(), 'utf8') + ' 字节'));
});

await t('读取回退不是静默截断：fitCoreText 超限时带显式说明，不写文件', () => {
  reset();
  const raw = '# DSH Auto recall\n\n## 用户\n- ' + 'q'.repeat(5200) + '\n';
  writeFileSync(coreFile, raw, 'utf8');
  const fitted = __test.fitCoreText(raw.trim(), __test.MAX_CORE_CHARS);
  assert.ok(fitted.note.includes('超出 5000 字符预算'), fitted.note);
  assert.ok(fitted.note.includes('完整内容见'), fitted.note);
  assert.ok(fitted.text.length <= 5000);
  assert.equal(readFileSync(coreFile, 'utf8'), raw);
});

process.env.DSH_HOME = prevHome;
rmSync(home, { recursive: true, force: true });
console.log('\n全部通过：' + pass + ' 项（容量护栏）');
