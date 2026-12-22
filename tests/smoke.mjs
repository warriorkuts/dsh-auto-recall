// 最小冒烟测试：不起 DSH、不写真实记忆库，只验证纯函数与关键常量。
import { strict as assert } from 'node:assert';
import { rankNotes, assessMatchConfidence } from '../lib/search.js';
import { parseCandidates } from '../lib/ingest.js';
import { __test } from '../lib/index.js';
import { __test as qqTest } from '../lib/qq-bridge.js';

const MAX_CORE_CHARS = __test.MAX_CORE_CHARS;
const now = Date.parse('2026-12-01');

let pass = 0;
const t = (name, fn) => { fn(); pass++; console.log('ok', name); };

const notes = [
  { id: 'n1', title: 'QQ 代理地址', tags: ['网络'], created: '2026-11-01', importance: 4 },
  { id: 'n2', title: 'B 站单写手', tags: ['B站'], created: '2026-11-10', importance: 4 },
  { id: 'n3', title: '安全日文档', tags: ['文档'], created: '2026-11-20', importance: 3 },
];
const bodies = new Map([
  ['n1', '代理是 127.0.0.1:7890 走系统代理'],
  ['n2', 'B 站只由 SurfCore 写，别开第二个写手'],
  ['n3', '安全日 xlsx 按月复制，命名带年月'],
]);

t('Auto recall 常驻记忆上限 5000', () => assert.equal(MAX_CORE_CHARS, 5000));
t('__test 导出存在', () => assert.equal(typeof __test.rankNotes, 'function'));

t('相关查询能命中', () => {
  const hits = rankNotes(notes, bodies, 'QQ 代理 地址', 8, { now });
  assert.ok(hits.length > 0, 'hits 为空');
  assert.equal(hits[0].note.id, 'n1', JSON.stringify(hits.map((h) => h.note.id)));
});

t('真实查询不判 weak', () => {
  const q = 'QQ 代理 地址';
  const hits = rankNotes(notes, bodies, q, 8, { now });
  const v = assessMatchConfidence(hits, { query: q });
  assert.equal(v.weak, false, JSON.stringify(v));
});

t('噪声查询判 weak', () => {
  const q = '完全无关的乱码词';
  const hits = rankNotes(notes, bodies, q, 8, { now });
  const v = assessMatchConfidence(hits, { query: q });
  assert.equal(v.weak, true, JSON.stringify(v) + ' hits=' + hits.length);
});

t('parseCandidates 容错', () => {
  const ok = parseCandidates('```json\n[{"text":"用户偏好深色主题","type":"preference","importance":4,"confidence":0.9}]\n```');
  assert.equal(ok.length, 1);
  assert.equal(ok[0].type, 'preference');
  assert.deepEqual(parseCandidates('不是 JSON'), []);
  assert.deepEqual(parseCandidates('[]'), []);
});

t('QQ 侧仅 owner 私聊记忆可进入客户端检索', () => {
  assert.equal(qqTest.OWNER_PRIVATE_KEY, 'private:464659947');
  assert.equal(qqTest.isOwnerPrivateRecord({ conversationKey: 'private:464659947', source: 'manual' }), true);
  assert.equal(qqTest.isOwnerPrivateRecord({ conversationKey: '', source: 'qq-owner' }), true);
  assert.equal(qqTest.isOwnerPrivateRecord({ conversationKey: 'private:3757291934' }), false);
  assert.equal(qqTest.isOwnerPrivateRecord({ conversationKey: 'group:123456' }), false);
  assert.equal(qqTest.isOwnerPrivateRecord({ conversationKey: '', source: 'manual' }), false);
});


// [2026-12-22 · 容量治理] 写入前分级判定纯函数：正常/软预算/强提醒/到硬上限/超限拒写/remove 永远允许
t('容量守卫阈值：软预算 4000 / 强提醒 4500 / 硬上限 5000', () => {
  assert.equal(__test.CORE_SOFT_CHARS, 4000);
  assert.equal(__test.CORE_STRONG_CHARS, 4500);
  assert.equal(MAX_CORE_CHARS, 5000);
});

t('容量守卫分级：正常/软/强/到顶/越界', () => {
  const g = __test.coreWriteGuard;
  assert.deepEqual([g(3999, 'append').ok, g(3999, 'append').level], [true, 'ok']);
  assert.equal(g(3999, 'append').message, '');
  assert.deepEqual([g(4000, 'append').ok, g(4000, 'append').level], [true, 'soft']);
  assert.deepEqual([g(4499, 'replace').ok, g(4499, 'replace').level], [true, 'soft']);
  assert.deepEqual([g(4500, 'append').ok, g(4500, 'append').level], [true, 'strong']);
  assert.deepEqual([g(4999, 'append').ok, g(4999, 'append').level], [true, 'strong']);
  assert.deepEqual([g(5000, 'append').ok, g(5000, 'append').level], [true, 'over']);
  assert.deepEqual([g(5001, 'append').ok, g(5001, 'append').level], [false, 'reject']);
  assert.deepEqual([g(5001, 'replace').ok, g(5001, 'replace').level], [false, 'reject']);
  assert.ok(g(5001, 'append').message.includes('写入被拒绝'));
  assert.ok(g(4000, 'append').message.includes('软预算'));
  assert.ok(g(4500, 'append').message.includes('强提醒'));
});

t('容量守卫：remove 永远允许（即使当前已超硬上限）', () => {
  const g = __test.coreWriteGuard;
  assert.equal(g(5001, 'remove').ok, true);
  assert.equal(g(9000, 'remove').ok, true);
  assert.equal(g(5000, 'remove').level, 'over');
  assert.equal(g(1000, 'remove').level, 'ok');
});

console.log('\n全部通过：' + pass + ' 项');
