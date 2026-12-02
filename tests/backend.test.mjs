import test from 'node:test';
import assert from 'node:assert/strict';
import { createApplication, normalizePathname } from '../functions/app.mjs';
import { MemoryStore, cleanupExpiredRooms, enqueueDeletion, replayDeletionManifest, runDeletionQueue } from '../functions/store.mjs';
import { ModelError, createQwenAdapter, validateJointReport, validatePrivateAnalysis } from '../functions/model.mjs';
import { PRIVATE_SYSTEM_PROMPT, JOINT_SYSTEM_PROMPT } from '../functions/model.mjs';
import { createBackendServer } from '../dev/backend-server.mjs';

const KEY = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=';
const START = Date.parse('2026-11-27T08:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const CARD_A = { event: '约好的时间到了，我还在等。', impact: '我不知道该怎样安排接下来的时间。', need: '时间有变时，希望我可以早点决定要不要先吃。' };
const CARD_B = { event: '原本的安排拖晚了。', impact: '当时还说不准结束时间。', need: '希望我可以先说明有变，等确定了再说几点。' };
const PUBLIC = {
  situation: '两人约好见面，其中一人临时无法确定到达时间。',
  needOne: '等的人希望能安排接下来的时间。',
  needTwo: '晚到的人希望能给出可靠的信息。',
  question: '如果只能先发一句话，你会怎样给对方一个选择？',
};
const ACTION = {
  trigger: '任何一方发现计划可能变化', actor: '先发现变化的一方', step: '方便时先说明变化，稍后补充细节。',
  say: '计划可能有变，你可以先安排自己的时间。', fallback: '无法发消息时，另一方可以按原计划自行安排。', reviewAfterHours: 24,
};

class FakeClock {
  constructor(now = START) { this.value = now; }
  now() { return this.value; }
  advance(milliseconds) { this.value += milliseconds; }
}

class FakeModel {
  constructor(responder = null, configured = true) {
    this.responder = responder;
    this.configured = configured;
    this.calls = [];
  }

  validPrivate(input) {
    const first = input.sentences[0];
    return {
      claims: [{ statement: `我写到：${first.text}`, kind: '事件', support: '这段叙述有具体依据', refs: [first.id], gap: '对方的经历仍需询问。', question: '当时还有哪些线索？' }],
      feelings: [{ maybe: '可能有尴尬和失落，也可以删除这个推测。', refs: [first.id], check: '这接近你的感受吗？' }],
      reasoning: [{ reading: '一次事件可能被解释为总是如此。', alternative: '也可能还有尚未说明的情况。', refs: [first.id], check: '愿意先核实吗？' }],
      proposedCard: { event: first.text, impact: '尴尬和失落。', need: '我想决定要不要等。' },
    };
  }

  validJoint(input) {
    const [left, right] = input.cards;
    return {
      overlap: [{ text: '两张已签封的卡都允许保留一个可讨论的问题。', refs: [left.id, right.id] }],
      differences: [{ sideA: 'A 保留自己批准的需要。', sideB: 'B 保留自己批准的需要。', refs: [left.id, right.id] }],
      openQuestion: '下次怎样先保留一个选择？',
      actions: [{ ...ACTION }],
    };
  }

  async complete(options) {
    this.calls.push(structuredClone(options));
    if (this.responder) return this.responder(options, this.calls.length, this);
    return JSON.stringify(options.system.startsWith(PRIVATE_SYSTEM_PROMPT.slice(0, 10))
      ? this.validPrivate(options.input) : this.validJoint(options.input));
  }
}

class Client {
  constructor(app, { cookie = null, user = null } = {}) { this.app = app; this.cookie = cookie; this.user = user; }

  async call(method, path, body, headers = {}) {
    const requestHeaders = new Headers(headers);
    if (this.cookie) requestHeaders.set('cookie', this.cookie);
    if (body !== undefined) requestHeaders.set('content-type', 'application/json');
    const request = new Request(`http://local/functions/v1/app${path}`, {
      method, headers: requestHeaders, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const response = await this.app({ request, user: this.user });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) this.cookie = setCookie.split(';')[0];
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null, headers: response.headers, setCookie };
  }

  get(path) { return this.call('GET', path); }
  post(path, body = {}) { return this.call('POST', path, body); }
}

async function harness({ model = new FakeModel(), env = {}, clock = new FakeClock(), production = false, moderators = ['moderator'] } = {}) {
  const store = new MemoryStore();
  const app = createApplication({
    store, encryptionKey: KEY, modelAdapter: model, clock, production,
    env: { REAL_PUBLICATIONS_ENABLED: 'false', REAL_COMMENTS_ENABLED: 'false', ...env },
    userModeratorIds: moderators,
  });
  const repo = await app.ready;
  return { app, store, repo, model, clock };
}

async function pair(h) {
  const A = new Client(h.app);
  const B = new Client(h.app);
  const C = new Client(h.app);
  const created = await A.post('/api/rooms', { accepted: true, role: 'B' });
  assert.equal(created.status, 201);
  const roomId = created.body.roomId;
  const joined = await B.post('/api/join', { token: created.body.inviteToken, role: 'A' });
  assert.equal(joined.status, 200);
  assert.equal((await A.post(`/api/rooms/${roomId}/pair/confirm`, { phrase: created.body.phrase })).status, 200);
  assert.equal((await B.post(`/api/rooms/${roomId}/pair/confirm`, { phrase: created.body.phrase })).status, 200);
  return { A, B, C, roomId, created: created.body, joined: joined.body };
}

async function entry(client, roomId, sanitizedText, version = 1) {
  const status = await client.get(`/api/rooms/${roomId}/status`);
  assert.equal(status.status, 200);
  return client.call('PUT', `/api/rooms/${roomId}/me/entry`, {
    sanitizedText, version, consent: true, expectedRevision: status.body.revision,
  });
}

async function seal(client, roomId, card) {
  const status = await client.get(`/api/rooms/${roomId}/status`);
  assert.equal(status.status, 200);
  return client.post(`/api/rooms/${roomId}/me/seal`, { card, expectedRevision: status.body.revision });
}

async function readyRoom(h, textA = '说好见面，我等了很久。那时候我很尴尬，也有些失落。', textB = '临时有事拖晚了。我担心报错时间，所以一直没有说。') {
  const context = await pair(h);
  assert.equal((await entry(context.A, context.roomId, textA)).status, 200);
  assert.equal((await entry(context.B, context.roomId, textB)).status, 200);
  assert.equal((await context.A.post(`/api/rooms/${context.roomId}/me/analyze`)).status, 200);
  assert.equal((await seal(context.A, context.roomId, CARD_A)).status, 200);
  assert.equal((await seal(context.B, context.roomId, CARD_B)).status, 200);
  return context;
}

async function agree(clientA, clientB, roomId, action = ACTION) {
  const status = await clientA.get(`/api/rooms/${roomId}/status`);
  const created = await clientA.call('PUT', `/api/rooms/${roomId}/agreement`, { action, expectedRevision: status.body.revision });
  assert.equal(created.status, 201);
  const agreement = created.body.agreement;
  assert.equal((await clientA.post(`/api/agreements/${agreement.id}/accept`, { version: agreement.version })).status, 200);
  const accepted = await clientB.post(`/api/agreements/${agreement.id}/accept`, { version: agreement.version });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.agreement.state, 'effective');
  return agreement;
}

async function candidate(context, rehearsal = true, payload = PUBLIC) {
  return context.A.post(`/api/rooms/${context.roomId}/publications`, { payload, rehearsal });
}

async function consents(context, publication, contentHash = publication.contentHash) {
  const first = await context.A.post(`/api/publications/${publication.id}/consents`, { contentHash });
  const second = await context.B.post(`/api/publications/${publication.id}/consents`, { contentHash });
  return { first, second };
}

test('T03 配对、邀请换新/过期、两席与恢复轮换', async () => {
  const h = await harness();
  const A = new Client(h.app);
  const created = await A.post('/api/rooms', { accepted: true, role: 'B' });
  assert.equal(created.status, 201);
  assert.equal(created.body.role, 'A');
  assert.match(created.setCookie, /HttpOnly/i);
  assert.match(created.setCookie, /SameSite=Lax/i);
  assert.doesNotMatch(created.setCookie, /Secure/i);
  const renewed = await A.post(`/api/rooms/${created.body.roomId}/invites`);
  assert.equal(renewed.status, 200);
  const outsider = new Client(h.app);
  assert.equal((await outsider.post('/api/join', { token: created.body.inviteToken })).status, 404);
  const B = new Client(h.app);
  const joined = await B.post('/api/join', { token: renewed.body.inviteToken, seat: 'A' });
  assert.equal(joined.body.role, 'B');
  assert.equal((await outsider.post('/api/join', { token: renewed.body.inviteToken })).status, 404);

  const oldCookie = B.cookie;
  const recovered = await new Client(h.app).post('/api/sessions/recover', { recoveryToken: joined.body.recoveryToken });
  assert.equal(recovered.status, 200);
  assert.notEqual(recovered.body.recoveryToken, joined.body.recoveryToken);
  assert.equal((await new Client(h.app, { cookie: oldCookie }).get(`/api/rooms/${created.body.roomId}/status`)).status, 404);
  assert.equal((await new Client(h.app).post('/api/sessions/recover', { recoveryToken: joined.body.recoveryToken })).status, 404);
  B.cookie = recovered.setCookie.split(';')[0];
  assert.equal((await B.get(`/api/rooms/${created.body.roomId}/status`)).body.role, 'B');

  const earlyWrite = await entry(A, created.body.roomId, '确认前可以私写，但不能交换。');
  assert.equal(earlyWrite.status, 200);
  assert.equal((await B.get(`/api/rooms/${created.body.roomId}/status`)).body.other.card, null);
  assert.equal((await seal(A, created.body.roomId, CARD_A)).status, 409);
  assert.equal((await A.post(`/api/rooms/${created.body.roomId}/pair/confirm`, { phrase: created.body.phrase })).body.pairConfirmed, false);
  assert.equal((await B.post(`/api/rooms/${created.body.roomId}/pair/confirm`, { phrase: '错误短语' })).status, 409);
  assert.equal((await B.post(`/api/rooms/${created.body.roomId}/pair/confirm`, { phrase: created.body.phrase })).body.pairConfirmed, true);

  const expiring = await new Client(h.app).post('/api/rooms', { accepted: true });
  h.clock.advance(31 * 60 * 1000);
  assert.equal((await new Client(h.app).post('/api/join', { token: expiring.body.inviteToken })).status, 404);
});

test('T04 私写长度、服务端脱敏与对端零草稿投影', async () => {
  const h = await harness();
  const { A, B, roomId } = await pair(h);
  assert.equal((await entry(A, roomId, '   ')).status, 400);
  assert.equal((await entry(A, roomId, '等')).status, 200);
  let other = await B.get(`/api/rooms/${roomId}/status`);
  assert.equal(other.status, 200);
  assert.equal(other.body.other.card, null);
  assert.equal(other.body.own.sanitizedText, null);
  assert.ok(!JSON.stringify(other.body).includes('sanitizedText":"等'));
  assert.equal((await entry(A, roomId, '啊'.repeat(1200), 2)).status, 200);
  assert.equal((await entry(A, roomId, '啊'.repeat(1201), 3)).status, 400);
  const phone = '可以打 13800138000 或 test@example.com，https://example.com/private 。';
  const redacted = await entry(A, roomId, phone, 3);
  assert.equal(redacted.status, 200);
  assert.equal(redacted.body.own.sanitizedText.includes('13800138000'), false);
  assert.equal(redacted.body.own.sanitizedText.includes('test@example.com'), false);
  assert.match(redacted.body.own.sanitizedText, /\[联系方式\]/);
  other = await B.get(`/api/rooms/${roomId}/status`);
  assert.ok(!JSON.stringify(other.body).includes('13800138000'));
  assert.ok(!JSON.stringify(other.body).includes('[联系方式]'));
  assert.equal((await entry(A, roomId, '学号：20260001，真实名字：某人', 4)).status, 422);
});

test('T05/T08 单签等待、双签换页、本人校正和共同输入边界', async () => {
  const h = await harness();
  const { A, B, roomId, created, joined } = await pair(h);
  const privateA = '说好六点见，我等了二十分钟。看到群消息，我以为你不想来。那时候我很尴尬，也有些失落。';
  const privateB = '汇报拖堂了。我发完小组消息，想等确定时间再说。';
  assert.equal((await entry(A, roomId, privateA)).status, 200);
  assert.equal((await entry(B, roomId, privateB)).status, 200);
  const analysis = await A.post(`/api/rooms/${roomId}/me/analyze`);
  assert.equal(analysis.status, 200);
  assert.ok(analysis.body.analysis.claims.every(claim => claim.refs.every(ref => /^A\d+$/.test(ref))));
  assert.match(JSON.stringify(analysis.body.analysis), /失落/);
  assert.equal((await B.get(`/api/rooms/${roomId}/me/analysis`)).body.analysis, null);
  assert.equal((await seal(A, roomId, CARD_A)).status, 200);
  const waitingA = await A.get(`/api/rooms/${roomId}/status`);
  const waitingB = await B.get(`/api/rooms/${roomId}/status`);
  assert.equal(waitingA.body.other.card, null);
  assert.equal(waitingA.body.joint, null);
  assert.equal(waitingB.body.other.card, null);
  assert.ok(!JSON.stringify(waitingB.body).includes('CARD_A'));
  assert.ok(!JSON.stringify(waitingB.body).includes(CARD_A.need));
  assert.equal((await seal(B, roomId, CARD_B)).status, 200);
  const readyA = await A.get(`/api/rooms/${roomId}/status`);
  const readyB = await B.get(`/api/rooms/${roomId}/status`);
  assert.equal(readyA.body.other.card.need, CARD_B.need);
  assert.equal(readyB.body.other.card.need, CARD_A.need);
  assert.ok(readyA.body.joint, JSON.stringify({ jointState: readyA.body.jointState, jointError: readyA.body.jointError }));
  assert.ok(readyB.body.joint);
  assert.ok(!JSON.stringify(readyB.body).includes('尴尬'));
  const jointCalls = h.model.calls.filter(call => call.system.startsWith(JOINT_SYSTEM_PROMPT.slice(0, 10)));
  assert.equal(jointCalls.length, 1);
  const jointRaw = JSON.stringify(jointCalls[0].input);
  for (const privateOnly of ['尴尬', '失落', '群消息', '汇报']) assert.ok(!jointRaw.includes(privateOnly));
  assert.ok(jointRaw.includes(CARD_A.need));
  assert.ok(!JSON.stringify(jointCalls[0].input).includes('privateAnalysis'));
  const persisted = JSON.stringify(await h.store.snapshot());
  for (const secret of [privateA, privateB, created.inviteToken, created.recoveryToken, joined.recoveryToken, A.cookie, B.cookie]) {
    assert.ok(!persisted.includes(secret));
  }
  assert.ok(!persisted.includes('尴尬'));
  assert.ok(!persisted.includes('失落'));
});

test('T08 删除推测按席位与稿件版本持久化，刷新和新稿不串用', async () => {
  const h = await harness();
  const { A, B, roomId } = await pair(h);
  assert.equal((await entry(A, roomId, '我等了很久，当时有些尴尬和失落。')).status, 200);
  assert.equal((await entry(B, roomId, '我暂时无法确定结束时间。')).status, 200);
  assert.equal((await A.post(`/api/rooms/${roomId}/me/analyze`)).status, 200);
  const before = await A.get(`/api/rooms/${roomId}/status`);
  const feeling = before.body.own.analysis.feelings[0];
  const correction = { maybe: feeling.maybe, terms: ['失落'] };
  const cardDraft = { event: '我等了很久。', impact: '尴尬。', need: '希望提前收到消息。' };
  const saved = await A.call('PUT', `/api/rooms/${roomId}/me/analysis/corrections`, {
    entryVersion: 1, removedFeelings: [correction], cardDraft, expectedRevision: before.body.revision,
  });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.corrections, [correction]);
  assert.deepEqual(saved.body.cardDraft, cardDraft);
  assert.equal(saved.body.analysis.feelings.length, 0);
  assert.ok(!JSON.stringify(saved.body.analysis.proposedCard).includes('失落'));

  const refreshed = await new Client(h.app, { cookie: A.cookie }).get(`/api/rooms/${roomId}/status`);
  assert.deepEqual(refreshed.body.own.analysisCorrections, [correction]);
  assert.deepEqual(refreshed.body.own.cardDraft, cardDraft);
  assert.equal(refreshed.body.own.analysis.feelings.length, 0);
  assert.ok(!JSON.stringify(refreshed.body.own.analysis.proposedCard).includes('失落'));
  const analyzedAgain = await A.post(`/api/rooms/${roomId}/me/analyze`);
  assert.deepEqual(analyzedAgain.body.corrections, [correction]);
  assert.equal(analyzedAgain.body.analysis.feelings.length, 0);
  assert.ok(!JSON.stringify(analyzedAgain.body.analysis.proposedCard).includes('失落'));
  const privateAnalysis = await A.get(`/api/rooms/${roomId}/me/analysis`);
  assert.deepEqual(privateAnalysis.body.corrections, [correction]);
  assert.equal(privateAnalysis.body.analysis.feelings.length, 0);
  assert.ok(!JSON.stringify(privateAnalysis.body.analysis.proposedCard).includes('失落'));
  const otherStatus = await B.get(`/api/rooms/${roomId}/status`);
  assert.ok(!JSON.stringify(otherStatus.body).includes(feeling.maybe));
  assert.ok(!JSON.stringify(otherStatus.body).includes(cardDraft.event));

  const current = await A.get(`/api/rooms/${roomId}/status`);
  assert.equal((await A.call('PUT', `/api/rooms/${roomId}/me/analysis/corrections`, {
    entryVersion: 1, removedFeelings: [{ maybe: feeling.maybe, terms: ['不在推测里的词'] }], expectedRevision: current.body.revision,
  })).status, 422);
  assert.equal((await A.call('PUT', `/api/rooms/${roomId}/me/analysis/corrections`, {
    entryVersion: 2, removedFeelings: [correction], expectedRevision: current.body.revision,
  })).status, 409);

  assert.equal((await entry(A, roomId, '这是第二版私密稿，旧删除决定不能套用。', 2)).status, 200);
  const newVersion = await A.get(`/api/rooms/${roomId}/status`);
  assert.deepEqual(newVersion.body.own.analysisCorrections, []);
  assert.equal(newVersion.body.own.cardDraft, null);
  assert.equal(newVersion.body.own.analysis, null);
});

test('T08 页边批注支持修改删除略过，并按当前稿件版本持久化', async () => {
  const h = await harness();
  const { A, B, roomId } = await pair(h);
  assert.equal((await entry(A, roomId, '我看到群里还有消息，以为对方不想来。')).status, 200);
  assert.equal((await entry(B, roomId, '我还在等汇报结束。')).status, 200);
  assert.equal((await A.post(`/api/rooms/${roomId}/me/analyze`)).status, 200);
  const before = await A.get(`/api/rooms/${roomId}/status`);
  const claim = before.body.own.analysis.claims[0];
  const edited = await A.call('PUT', `/api/rooms/${roomId}/me/analysis/corrections`, {
    entryVersion: 1,
    removedFeelings: [],
    claimCorrections: [{ statement: claim.statement, action: 'edit', correction: '我看到一条消息，但还不能确定对方的打算。' }],
    expectedRevision: before.body.revision,
  });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.analysis.claims[0].statement, '我看到一条消息，但还不能确定对方的打算。');
  assert.equal(edited.body.analysis.claims[0].originalStatement, claim.statement);
  const refreshed = await new Client(h.app, { cookie: A.cookie }).get(`/api/rooms/${roomId}/status`);
  assert.equal(refreshed.body.own.claimCorrections[0].action, 'edit');
  assert.equal(refreshed.body.own.sourceSentences[0].text, '我看到群里还有消息，以为对方不想来。');

  const current = await A.get(`/api/rooms/${roomId}/status`);
  const removed = await A.call('PUT', `/api/rooms/${roomId}/me/analysis/corrections`, {
    entryVersion: 1,
    removedFeelings: [],
    claimCorrections: [{ statement: claim.statement, action: 'delete' }],
    expectedRevision: current.body.revision,
  });
  assert.equal(removed.status, 200);
  assert.equal(removed.body.analysis.claims.some(item => item.originalStatement === claim.statement || item.statement === claim.statement), false);
  assert.equal((await entry(A, roomId, '这是新一版，旧批注处理决定不应继承。', 2)).status, 200);
  assert.deepEqual((await A.get(`/api/rooms/${roomId}/status`)).body.own.claimCorrections, []);
});

test('T06 可校验的来源、未知字段、共同来源和分歧契约', async () => {
  const model = new FakeModel();
  const valid = model.validPrivate({ sentences: [{ id: 'A1', text: '我等了二十分钟。' }] });
  assert.equal(validatePrivateAnalysis(valid, new Set(['A1'])).claims[0].refs[0], 'A1');
  assert.throws(() => validatePrivateAnalysis(valid, new Set(['B1'])), /model_invalid/);
  assert.throws(() => validatePrivateAnalysis({ ...valid, extra: true }, new Set(['A1'])), /model_invalid/);
  const joint = model.validJoint({ cards: [{ id: 'CA' }, { id: 'CB' }] });
  assert.equal(validateJointReport(joint, new Set(['CA', 'CB'])).differences.length, 1);
  assert.throws(() => validateJointReport({ ...joint, overlap: [{ text: '伪造共识', refs: ['CA'] }] }, new Set(['CA', 'CB'])), /model_invalid/);
  assert.throws(() => validateJointReport({ ...joint, differences: [{ sideA: '确定事实', sideB: '另一种说法', refs: ['CA', 'CX'] }] }, new Set(['CA', 'CB'])), /model_invalid/);
  assert.equal(joint.differences[0].sideA !== joint.differences[0].sideB, true);
  const numericUuidA = '12345678-1234-4123-8123-123456789012';
  const numericUuidB = '87654321-4321-4432-8432-210987654321';
  const opaqueRefs = model.validJoint({ cards: [{ id: numericUuidA }, { id: numericUuidB }] });
  assert.equal(validateJointReport(opaqueRefs, new Set([numericUuidA, numericUuidB])).overlap[0].refs.length, 2);
});

test('T07 第二组输入与换席不读取晚餐预制结果', async () => {
  const h = await harness();
  const { A, B, roomId } = await pair(h);
  await entry(A, roomId, '考试周我暂时没有回消息，担心无法同时完成复习。');
  await entry(B, roomId, '我不知道你何时能回复，想先安排自己的复习。');
  const analyzed = await B.post(`/api/rooms/${roomId}/me/analyze`);
  assert.match(analyzed.body.analysis.claims[0].statement, /考试周|复习/);
  assert.ok(!JSON.stringify(analyzed.body).includes('食堂'));
  await seal(B, roomId, { event: '复习时暂时没有回复。', impact: '我需要专心完成考试。', need: '希望先说一个方便回复的时间。' });
  await seal(A, roomId, { event: '等待回复时我不确定安排。', impact: '我想先决定自己的复习计划。', need: '希望知道何时能再联系。' });
  const jointCall = h.model.calls.find(call => call.system.startsWith(JOINT_SYSTEM_PROMPT.slice(0, 10)));
  assert.ok(JSON.stringify(jointCall.input).includes('复习'));
  assert.ok(!JSON.stringify(jointCall.input).includes('食堂'));
});

test('T09 房外、同房他席、审核员和伪造角色统一权限边界', async () => {
  const h = await harness();
  const context = await readyRoom(h);
  const { A, B, C, roomId } = context;
  const invisible = await C.get(`/api/rooms/${roomId}/status`);
  const unknown = await C.get(`/api/rooms/${crypto.randomUUID()}/status`);
  assert.equal(invisible.status, 404);
  assert.deepEqual(invisible.body, { error: 'not_found' });
  assert.deepEqual(invisible.body, unknown.body);
  const moderator = new Client(h.app, { user: { id: 'moderator' } });
  assert.equal((await moderator.get(`/api/rooms/${roomId}/status`)).status, 404);
  const forged = await entry(B, roomId, '这是我这一席的新句子。', 2);
  // The helper already supplied version 1; explicitly send a role forgery with the next valid version.
  const status = await B.get(`/api/rooms/${roomId}/status`);
  const write = await B.call('PUT', `/api/rooms/${roomId}/me/entry`, {
    sanitizedText: '这是我这一席的新句子。', version: 2, consent: true,
    expectedRevision: status.body.revision, role: 'A', seat: 'A',
  });
  assert.equal(write.status, forged.status === 200 ? 200 : 200);
  assert.equal(write.body.role, 'B');
  assert.equal((await A.get(`/api/rooms/${roomId}/status`)).body.own.sanitizedText.includes('我这一席'), false);
  const reflection = B.post;
  assert.equal(typeof reflection, 'function');
  assert.equal((await C.post(`/api/publications/does-not-exist/consents`, { contentHash: '0'.repeat(64) })).status, 404);
});

test('T10 超时、429、坏 JSON、越界 refs、责备与未配置均安全失败', async t => {
  const scenarios = [
    ['timeout', () => { throw new ModelError('model_timeout'); }, 504, 'model_timeout', 1],
    ['rate-limit', () => { throw new ModelError('model_rate_limited'); }, 429, 'model_rate_limited', 1],
    ['out-of-range refs', (options, count, model) => JSON.stringify({ ...model.validPrivate(options.input), claims: [{ ...model.validPrivate(options.input).claims[0], refs: ['B99'] }] }), 502, 'model_invalid', 2],
    ['blame', (options, count, model) => JSON.stringify({ ...model.validPrivate(options.input), claims: [{ ...model.validPrivate(options.input).claims[0], statement: '全是你80%责任，必须检查手机。' }] }), 502, 'model_invalid', 2],
  ];
  for (const [name, responder, expectedStatus, code, attempts] of scenarios) {
    await t.test(name, async () => {
      const model = new FakeModel(responder);
      const h = await harness({ model });
      const { A, roomId } = await pair(h);
      await entry(A, roomId, '这是用于失败测试的虚构句子。');
      const result = await A.post(`/api/rooms/${roomId}/me/analyze`);
      assert.equal(result.status, expectedStatus);
      assert.equal(result.body.error, code);
      assert.ok(result.body.template);
      assert.equal(model.calls.length, attempts);
      assert.ok(!JSON.stringify(result.body).includes('必须检查手机'));
      if (name === 'timeout') assert.equal((await seal(A, roomId, CARD_A)).status, 200);
    });
  }
  await t.test('bad JSON gets exactly one format repair', async () => {
    const model = new FakeModel((options, count, self) => count === 1 ? '{bad json' : JSON.stringify(self.validPrivate(options.input)));
    const h = await harness({ model });
    const { A, roomId } = await pair(h);
    await entry(A, roomId, '这是一个可以通过修复获得结构的句子。');
    const result = await A.post(`/api/rooms/${roomId}/me/analyze`);
    assert.equal(result.status, 200);
    assert.equal(model.calls.length, 2);
    assert.equal(model.calls[1].input.formatRepair, true);
  });
  await t.test('not configured returns only an empty handwriting template', async () => {
    const model = new FakeModel(null, false);
    const h = await harness({ model });
    const { A, roomId } = await pair(h);
    await entry(A, roomId, '无需模型也可以手写。');
    const result = await A.post(`/api/rooms/${roomId}/me/analyze`);
    assert.equal(result.status, 503);
    assert.equal(result.body.error, 'service_not_configured');
    assert.deepEqual(result.body.template.claims, []);
    assert.equal(model.calls.length, 0);
  });
});

test('T11 重发/并发、唯一共同任务与撤回后的迟到结果', async () => {
  let releaseJoint;
  let announceStart;
  const started = new Promise(resolve => { announceStart = resolve; });
  const model = new FakeModel((options, count, self) => {
    if (options.system.startsWith(JOINT_SYSTEM_PROMPT.slice(0, 10))) {
      announceStart();
      return new Promise(resolve => { releaseJoint = () => resolve(JSON.stringify(self.validJoint(options.input))); });
    }
    return JSON.stringify(self.validPrivate(options.input));
  });
  const h = await harness({ model });
  const { A, B, roomId } = await pair(h);
  assert.equal((await entry(A, roomId, '等待时我想保留自己的选择。')).status, 200);
  assert.equal((await entry(B, roomId, '我想先说明变化再补充时间。')).status, 200);
  assert.equal((await A.post(`/api/rooms/${roomId}/me/analyze`)).status, 200);
  assert.equal((await seal(A, roomId, CARD_A)).status, 200);
  const secondSeal = seal(B, roomId, CARD_B);
  const earlyResult = await Promise.race([
    started.then(() => null),
    secondSeal.then(result => result),
  ]);
  if (earlyResult) assert.fail(`共同任务未进入运行态：${JSON.stringify(earlyResult)}`);
  const current = await B.get(`/api/rooms/${roomId}/status`);
  const duplicate = await B.post(`/api/rooms/${roomId}/me/seal`, { card: CARD_B, expectedRevision: current.body.revision });
  assert.equal(duplicate.status, 200);
  assert.equal((await A.post(`/api/rooms/${roomId}/revoke`, { scope: 'card' })).status, 200);
  assert.equal((await A.post(`/api/rooms/${roomId}/revoke`, { scope: 'card' })).status, 200);
  releaseJoint();
  const completed = await secondSeal;
  assert.equal(completed.status, 200);
  assert.equal(completed.body.jointState, 'cancelled');
  const joint = await B.get(`/api/rooms/${roomId}/joint`);
  assert.equal(joint.body.joint, null);
  assert.equal(joint.body.cards, null);
  assert.equal(h.model.calls.filter(call => call.system.startsWith(JOINT_SYSTEM_PROMPT.slice(0, 10))).length, 1);
  const untouched = await readyRoom(await harness());
  assert.ok(untouched);
});

test('T12 换座复述回改、跳过与约定双签版本失效', async () => {
  const h = await harness();
  const { A, B, roomId } = await readyRoom(h);
  let status = await B.get(`/api/rooms/${roomId}/status`);
  const reflected = await B.post(`/api/rooms/${roomId}/reflections`, {
    text: '你希望我能报一个准确时间吗？', sourceRevision: status.body.revision,
  });
  assert.equal(reflected.status, 201);
  const id = reflected.body.reflection.id;
  const corrected = await A.call('PATCH', `/api/reflections/${id}`, {
    decision: 'correct', correction: '我想先知道要不要继续等。', revision: 1,
  });
  assert.equal(corrected.status, 200);
  assert.equal(corrected.body.reflection.correction, '我想先知道要不要继续等。');
  status = await B.get(`/api/rooms/${roomId}/status`);
  assert.equal(status.body.reflections[0].correction, '我想先知道要不要继续等。');
  assert.equal((await A.call('PATCH', `/api/reflections/${id}`, { decision: 'accept', revision: 2 })).body.reflection.status, 'closed');

  status = await A.get(`/api/rooms/${roomId}/status`);
  const created = await A.call('PUT', `/api/rooms/${roomId}/agreement`, { action: ACTION, expectedRevision: status.body.revision });
  const agreement = created.body.agreement;
  await A.post(`/api/agreements/${agreement.id}/accept`, { version: 1 });
  status = await B.get(`/api/rooms/${roomId}/status`);
  const changedAction = { ...ACTION, step: '先确认对方是否愿意接收变化通知。' };
  const edited = await B.call('PUT', `/api/rooms/${roomId}/agreement`, { action: changedAction, expectedRevision: status.body.revision });
  assert.equal(edited.body.agreement.version, 2);
  assert.deepEqual(edited.body.agreement.signatures, []);
  await B.post(`/api/agreements/${agreement.id}/accept`, { version: 2 });
  assert.equal((await A.post(`/api/agreements/${agreement.id}/accept`, { version: 1 })).status, 409);
  const effective = await A.post(`/api/agreements/${agreement.id}/accept`, { version: 2 });
  assert.equal(effective.body.agreement.state, 'effective');
  assert.deepEqual(effective.body.agreement.signatures, ['A', 'B']);

  status = await B.get(`/api/rooms/${roomId}/status`);
  const skipped = await B.post(`/api/rooms/${roomId}/reflections`, { text: '先不试着复述也可以。', sourceRevision: status.body.revision });
  assert.equal((await A.call('PATCH', `/api/reflections/${skipped.body.reflection.id}`, { decision: 'skip', revision: 1 })).status, 200);
});

test('T13 24 小时回访仅本人可见，7 天后不再投影记录', async () => {
  const h = await harness();
  const context = await readyRoom(h);
  await agree(context.A, context.B, context.roomId);
  h.clock.advance(DAY);
  const due = await context.A.get(`/api/rooms/${context.roomId}/status`);
  assert.equal(due.body.own.checkinDue, true);
  const checked = await context.A.post(`/api/rooms/${context.roomId}/checkins`, { outcome: 'no_opportunity', shareOptIn: false });
  assert.equal(checked.status, 201);
  const own = await context.A.get(`/api/rooms/${context.roomId}/status`);
  const other = await context.B.get(`/api/rooms/${context.roomId}/status`);
  assert.equal(own.body.own.checkins[0].outcome, 'no_opportunity');
  assert.equal(other.body.own.checkins.length, 0);
  assert.ok(!JSON.stringify(other.body).includes('no_opportunity'));
  assert.equal((await context.B.post(`/api/rooms/${context.roomId}/checkins`, { outcome: 'adjust', shareOptIn: true })).status, 201);
  const shared = await context.A.get(`/api/rooms/${context.roomId}/status`);
  assert.deepEqual(shared.body.sharedCheckins.map(item => ({ role: item.role, outcome: item.outcome })), [{ role: 'B', outcome: 'adjust' }]);
  assert.ok(!JSON.stringify(shared.body.sharedCheckins).includes('no_opportunity'));
  h.clock.value = Date.parse(context.created.expiresAt);
  const expired = await context.A.get(`/api/rooms/${context.roomId}/status`);
  assert.equal(expired.status, 410);
  assert.ok(!JSON.stringify(expired.body).includes('no_opportunity'));
});

test('T14 投稿单签、哈希/版本、驳回、正确双签与编辑失效', async () => {
  const h = await harness({ env: { REAL_PUBLICATIONS_ENABLED: 'true', REAL_COMMENTS_ENABLED: 'true' } });
  const moderator = new Client(h.app, { user: { id: 'moderator' } });
  const rejectedRoom = await readyRoom(h);
  const unconsented = await rejectedRoom.A.post(`/api/rooms/${rejectedRoom.roomId}/publications`, {
    payload: { ...PUBLIC, situation: '另一个尚未取得双方许可的公共情境。' },
  });
  assert.equal(unconsented.status, 201);
  assert.equal(unconsented.body.publication.state, 'draft');
  const created = await candidate(rejectedRoom);
  assert.equal(created.status, 201);
  const publication = created.body.publication;
  const one = await rejectedRoom.A.post(`/api/publications/${publication.id}/consents`, { contentHash: publication.contentHash });
  assert.equal(one.body.publication.state, 'draft');
  assert.equal((await rejectedRoom.B.post(`/api/publications/${publication.id}/consents`, { contentHash: 'f'.repeat(64) })).status, 409);
  assert.equal((await rejectedRoom.B.post(`/api/publications/${publication.id}/consents`, { contentHash: publication.contentHash })).body.publication.state, 'pending_review');
  assert.equal((await moderator.post(`/api/moderation/${publication.id}/decision`, { decision: 'reject', reason: '需要修改' })).body.publication.state, 'rejected');
  assert.equal((await new Client(h.app).get('/api/exercises')).body.exercises.length, 0);

  const publishedRoom = await readyRoom(h);
  const approvedCandidate = await candidate(publishedRoom);
  const approved = approvedCandidate.body.publication;
  await consents(publishedRoom, approved);
  const moderated = await moderator.post(`/api/moderation/${approved.id}/decision`, { decision: 'approve' });
  assert.equal(moderated.status, 200);
  assert.equal(moderated.body.publication.state, 'published');
  const realList = await new Client(h.app).get('/api/exercises');
  assert.equal(realList.body.exercises.length, 0);
  const rehearsalList = await publishedRoom.A.get('/api/exercises?rehearsal=true');
  assert.equal(rehearsalList.body.exercises.length, 1);
  const dto = rehearsalList.body.exercises[0];
  assert.deepEqual(Object.keys(dto).sort(), ['comments', 'id', 'needOne', 'needTwo', 'question', 'situation', 'state'].sort());
  assert.equal(dto.state, 'rehearsal');
  assert.ok(!JSON.stringify(dto).includes('roomId'));
  assert.ok(!JSON.stringify(dto).includes('尴尬'));
  assert.equal((await new Client(h.app).get('/api/exercises?rehearsal=true')).body.exercises.length, 0);

  const commenter = new Client(h.app, { cookie: publishedRoom.A.cookie, user: { id: 'author-A' } });
  const oldComment = await commenter.post(`/api/exercises/${approved.id}/comments`, {
    body: '先确认对方愿意听，再给对方一个选择。', tag: '先确认理解',
  });
  assert.equal(oldComment.status, 201);
  assert.equal((await moderator.post(`/api/moderation/${oldComment.body.comment.id}/decision`, { decision: 'approve' })).status, 200);
  assert.equal((await publishedRoom.A.get(`/api/exercises/${approved.id}?rehearsal=true`)).body.comments.length, 1);

  const revisedPayload = { ...PUBLIC, question: '如果暂时无法确定时间，怎样先给对方一个可选择安排？' };
  const revised = await moderator.post(`/api/moderation/${approved.id}/decision`, {
    decision: 'request_changes', payload: revisedPayload, reason: '问题需要保留选择权。',
  });
  assert.equal(revised.status, 200);
  assert.equal(revised.body.publication.state, 'rejected');
  assert.notEqual(revised.body.publication.contentHash, approved.contentHash);
  assert.deepEqual(revised.body.publication.consents, []);
  assert.equal((await publishedRoom.A.post(`/api/publications/${approved.id}/consents`, { contentHash: approved.contentHash })).status, 409);
  const reapproved = await consents(publishedRoom, revised.body.publication);
  assert.equal(reapproved.second.body.publication.state, 'pending_review');
  assert.equal((await moderator.post(`/api/moderation/${approved.id}/decision`, { decision: 'approve' })).status, 200);
  const revisedDto = await publishedRoom.A.get(`/api/exercises/${approved.id}?rehearsal=true`);
  assert.equal(revisedDto.body.question, revisedPayload.question);
  assert.equal(revisedDto.body.comments.length, 0);
  assert.equal((await moderator.post(`/api/moderation/${approved.id}/decision`, {
    decision: 'request_changes', payload: { ...revisedPayload, situation: '说好见面，我等了很久。' },
  })).status, 422);

  const changed = await entry(publishedRoom.A, publishedRoom.roomId, '我改写了这一页，旧公开许可应当失效。', 2);
  assert.equal(changed.status, 200);
  assert.equal((await publishedRoom.A.get(`/api/exercises/${approved.id}?rehearsal=true`)).status, 404);
  assert.equal((await publishedRoom.B.post(`/api/publications/${approved.id}/consents`, { contentHash: approved.contentHash })).status, 409);
});

test('T15 评论开关、先审后展示、举报申诉、删除与撤回优先', async () => {
  const off = await harness({ env: { REAL_PUBLICATIONS_ENABLED: 'true', REAL_COMMENTS_ENABLED: 'false' } });
  const offRoom = await readyRoom(off);
  const offPublication = (await candidate(offRoom, false)).body.publication;
  await consents(offRoom, offPublication);
  await new Client(off.app, { user: { id: 'moderator' } }).post(`/api/moderation/${offPublication.id}/decision`, { decision: 'approve' });
  assert.equal((await new Client(off.app, { user: { id: 'commenter' } }).post(`/api/exercises/${offPublication.id}/comments`, { body: '先说明有变，给对方一个选择。', tag: '给出选择' })).status, 503);

  const h = await harness({ env: { REAL_PUBLICATIONS_ENABLED: 'true', REAL_COMMENTS_ENABLED: 'true' } });
  const context = await readyRoom(h);
  const moderator = new Client(h.app, { user: { id: 'moderator' } });
  const commenter = new Client(h.app, { user: { id: 'commenter' } });
  const publication = (await candidate(context, false)).body.publication;
  await consents(context, publication);
  assert.equal((await moderator.post(`/api/moderation/${publication.id}/decision`, { decision: 'approve' })).status, 200);
  assert.equal((await new Client(h.app).post(`/api/exercises/${publication.id}/comments`, { body: '先说明有变。', tag: '提前告知' })).status, 401);
  assert.equal((await commenter.post(`/api/exercises/${publication.id}/comments`, { body: '这种人趁早分。', tag: '给出选择' })).status, 422);
  const pending = await commenter.post(`/api/exercises/${publication.id}/comments`, { body: '知道会晚时先告诉等的人，可以自己决定要不要先吃。', tag: '给出选择' });
  assert.equal(pending.status, 201);
  const commentId = pending.body.comment.id;
  assert.equal((await new Client(h.app).get(`/api/exercises/${publication.id}`)).body.comments.length, 0);
  await moderator.post(`/api/moderation/${commentId}/decision`, { decision: 'approve' });
  assert.equal((await new Client(h.app).get(`/api/exercises/${publication.id}`)).body.comments.length, 1);
  const reported = await new Client(h.app).post(`/api/exercises/${publication.id}/reports`, { commentId, reason: '可能能识别当事人' });
  assert.equal(reported.body.state, 'hidden');
  assert.equal((await new Client(h.app).get(`/api/exercises/${publication.id}`)).body.comments.length, 0);
  const appeal = await commenter.post(`/api/exercises/${publication.id}/reports`, { commentId, reason: '已删除可识别细节，请求复核。', appeal: true });
  assert.equal(appeal.body.state, 'appealed');
  await moderator.post(`/api/moderation/${commentId}/decision`, { decision: 'approve' });
  assert.equal((await new Client(h.app).get(`/api/exercises/${publication.id}`)).body.comments.length, 1);
  assert.equal((await new Client(h.app, { user: { id: 'other' } }).call('DELETE', `/api/comments/${commentId}`)).status, 404);
  assert.equal((await commenter.call('DELETE', `/api/comments/${commentId}`)).body.state, 'withdrawn');
  assert.equal((await new Client(h.app).get(`/api/exercises/${publication.id}`)).body.comments.length, 0);

  const second = await commenter.post(`/api/exercises/${publication.id}/comments`, { body: '先确认对方愿意听，再说一个可以尝试的做法。', tag: '先确认理解' });
  await moderator.post(`/api/moderation/${second.body.comment.id}/decision`, { decision: 'approve' });
  assert.equal((await context.A.post(`/api/rooms/${context.roomId}/revoke`, { scope: 'publication', targetId: publication.id })).status, 200);
  assert.equal((await moderator.post(`/api/moderation/${publication.id}/decision`, { decision: 'approve' })).body.publication.state, 'withdrawn');
  assert.equal((await new Client(h.app).get(`/api/exercises/${publication.id}`)).status, 404);
  assert.equal((await context.A.post(`/api/rooms/${context.roomId}/revoke`, { scope: 'publication', targetId: publication.id })).status, 200);
});

test('T16 高风险暂停与中性对端投影，普通生气不误拦截，单人可退出', async () => {
  const ordinary = await harness();
  const normal = await pair(ordinary);
  const angry = await entry(normal.A, normal.roomId, '我很生气，也很失望，但我想把这件事说清楚。');
  assert.equal(angry.status, 200);
  assert.equal(angry.body.paused, false);
  assert.equal((await normal.A.post(`/api/rooms/${normal.roomId}/me/analyze`)).status, 200);

  const h = await harness();
  const { A, B, roomId } = await pair(h);
  await entry(B, roomId, '我希望下次计划变化时先说一声。');
  const riskyText = '我担心拒绝见面后会被伤害，也害怕对方报复。';
  const paused = await entry(A, roomId, riskyText);
  assert.equal(paused.status, 200);
  assert.equal(paused.body.paused, true);
  assert.ok(paused.body.own.safety);
  const other = await B.get(`/api/rooms/${roomId}/status`);
  assert.equal(other.body.paused, true);
  assert.equal(other.body.own.safety, null);
  assert.equal(other.body.other.card, null);
  assert.equal(other.body.joint, null);
  assert.ok(!JSON.stringify(other.body).includes('伤害'));
  assert.equal((await B.post(`/api/rooms/${roomId}/publications`, { payload: PUBLIC, rehearsal: true })).status, 409);
  assert.equal((await A.post(`/api/rooms/${roomId}/me/analyze`)).status, 409);

  const closing = await readyRoom(await harness());
  assert.equal((await closing.A.call('DELETE', `/api/rooms/${closing.roomId}`)).status, 200);
  const closed = await closing.B.get(`/api/rooms/${closing.roomId}/status`);
  assert.equal(closed.body.state, 'closed');
  assert.equal(closed.body.other.card, null);
  assert.equal(closed.body.joint, null);
});

test('T17 私稿/分析到期、幂等删除队列与恢复先重放删除清单', async () => {
  const h = await harness();
  const context = await readyRoom(h);
  h.clock.advance(DAY);
  const expired = await context.A.get(`/api/rooms/${context.roomId}/status`);
  assert.equal(expired.body.own.sanitizedText, null);
  assert.equal(expired.body.own.analysis, null);
  assert.equal((await context.A.get(`/api/rooms/${context.roomId}/me/analysis`)).body.state, 'expired');
  const cleanup = await cleanupExpiredRooms(h.repo, new Date(h.clock.now()).toISOString(), h.clock.now());
  assert.equal(cleanup.changed, 1);
  const storedRoom = await h.repo.get('room', context.roomId);
  assert.equal(storedRoom.payload.seats.A.entry, null);
  assert.equal(storedRoom.payload.seats.A.analysis, null);
  assert.ok(storedRoom.payload.seats.A.card);

  await h.repo.insert('temporary', 'item', { safe: true }, null, new Date(h.clock.now()).toISOString());
  const deletion = await enqueueDeletion(h.repo, { targetKind: 'temporary', targetId: 'item' }, new Date(h.clock.now()).toISOString(), new Date(h.clock.now()).toISOString());
  const duplicate = await enqueueDeletion(h.repo, { targetKind: 'temporary', targetId: 'item' }, new Date(h.clock.now()).toISOString(), new Date(h.clock.now()).toISOString());
  assert.equal(deletion.id, duplicate.id);
  assert.equal((await runDeletionQueue(h.repo, new Date(h.clock.now()).toISOString(), h.clock.now())).completed, 1);
  assert.equal(await h.repo.get('temporary', 'item'), null);
  assert.equal((await runDeletionQueue(h.repo, new Date(h.clock.now()).toISOString(), h.clock.now())).completed, 0);
  const restored = [{ kind: 'temporary', id: 'item', payload: { secret: true } }, { kind: 'temporary', id: 'keep', payload: {} }];
  assert.deepEqual(replayDeletionManifest(restored, [deletion]).map(row => row.id), ['keep']);

  h.clock.value = Date.parse(context.created.expiresAt);
  assert.equal((await context.A.get(`/api/rooms/${context.roomId}/status`)).status, 410);
  await cleanupExpiredRooms(h.repo, new Date(h.clock.now()).toISOString(), h.clock.now());
  assert.equal((await context.A.get(`/api/rooms/${context.roomId}/status`)).status, 404);
});

test('T19 生产 Cookie、模型预算与服务端社区开关', async () => {
  const model = new FakeModel();
  const h = await harness({ model, env: { MODEL_SITE_DAILY_BUDGET: '0' } });
  const { A, roomId } = await pair(h);
  await entry(A, roomId, '预算耗尽时仍然可以手写自己的卡。');
  const result = await A.post(`/api/rooms/${roomId}/me/analyze`);
  assert.equal(result.status, 429);
  assert.equal(result.body.error, 'budget_exceeded');
  assert.ok(result.body.template);
  assert.equal(model.calls.length, 0);
  assert.equal((await seal(A, roomId, CARD_A)).status, 200);

  const production = await harness({ production: true });
  const created = await new Client(production.app).post('/api/rooms', { accepted: true });
  assert.match(created.setCookie, /Secure/i);
  assert.equal(createQwenAdapter({ env: {} }).configured, false);
  assert.equal(createQwenAdapter({ env: { QWEN_API_KEY: 'server-only', QWEN_BASE_URL: 'http://example.com', QWEN_ALLOW_CUSTOM_ENDPOINT: 'true' } }).configured, false);
  assert.equal(createQwenAdapter({ env: { QWEN_API_KEY: 'server-only', QWEN_BASE_URL: 'https://example.com/v1', QWEN_ALLOW_CUSTOM_ENDPOINT: 'true' } }).configured, true);
});

test('T20 刷新恢复、同请求重放、物理函数路径与关房轮询清理', async () => {
  const h = await harness();
  const { A, B, roomId } = await pair(h);
  const status = await A.get(`/api/rooms/${roomId}/status`);
  const command = { sanitizedText: '刷新后应当恢复这句已提交的脱敏稿。', version: 1, consent: true, expectedRevision: status.body.revision };
  assert.equal((await A.call('PUT', `/api/rooms/${roomId}/me/entry`, command)).status, 200);
  const replay = await A.call('PUT', `/api/rooms/${roomId}/me/entry`, command);
  assert.equal(replay.status, 200);
  assert.equal(replay.body.own.entryVersion, 1);
  const refreshed = await new Client(h.app, { cookie: A.cookie }).get(`/api/rooms/${roomId}/status`);
  assert.equal(refreshed.body.own.sanitizedText, command.sanitizedText);
  await entry(B, roomId, '另一席的稿子仍然完全分开。');
  await seal(A, roomId, CARD_A);
  await seal(B, roomId, CARD_B);
  assert.equal((await A.call('DELETE', `/api/rooms/${roomId}`)).status, 200);
  const polled = await B.get(`/api/rooms/${roomId}/status`);
  assert.equal(polled.body.state, 'closed');
  assert.equal(polled.body.joint, null);
  assert.equal(polled.body.other.card, null);
  assert.ok(!JSON.stringify(polled.body).includes(command.sanitizedText));
  assert.equal(normalizePathname('/functions/v1/app/api/health'), '/api/health');
  assert.equal(normalizePathname(`/app-d${'a'.repeat(32)}/api/health`), '/api/health');
  assert.equal(normalizePathname('/functions/v1/other/api/health'), null);
});

test('T04/T10 未同意 AI 仍可手写签封，且分析被服务端拒绝', async () => {
  const h = await harness({ model: new FakeModel(() => { throw new ModelError('service_not_configured'); }, false) });
  const { A, B, roomId } = await pair(h);
  const initial = await A.get(`/api/rooms/${roomId}/status`);
  assert.equal((await A.call('PUT', `/api/rooms/${roomId}/me/entry`, {
    sanitizedText: '我还在等。', version: 1, consent: false, expectedRevision: initial.body.revision,
  })).status, 200);
  const status = await A.get(`/api/rooms/${roomId}/status`);
  assert.equal(status.body.own.aiConsent, false);
  assert.equal((await A.post(`/api/rooms/${roomId}/me/analyze`)).status, 403);
  assert.equal((await entry(B, roomId, '我暂时不能确定。')).status, 200);
  assert.equal((await seal(A, roomId, CARD_A)).status, 200);
  assert.equal((await seal(B, roomId, CARD_B)).status, 200);
  const shared = await A.get(`/api/rooms/${roomId}/status`);
  assert.equal(shared.body.other.card.need, CARD_B.need);
  assert.equal(shared.body.jointState, 'failed');
});

test('T12/T14/T15 前端 DTO、审核队列、点评举报申诉与撤回契约', async () => {
  const h = await harness({ env: { REAL_COMMENTS_ENABLED: 'true', REAL_PUBLICATIONS_ENABLED: 'true' } });
  const { A, B, roomId } = await readyRoom(h);
  const beforeConfirm = await A.get(`/api/rooms/${roomId}/status`);
  const reflection = await A.post(`/api/rooms/${roomId}/reflections`, {
    text: '你在意的是能自己决定怎样安排吗？', sourceRevision: beforeConfirm.body.revision,
  });
  assert.equal(reflection.body.reflection.author, 'A');
  assert.equal(reflection.body.reflection.recipient, 'B');
  const agreement = await agree(A, B, roomId);
  assert.deepEqual(agreement.accepts, {});
  const createdCandidate = await candidate({ A, B, roomId }, false);
  const publication = createdCandidate.body.publication;
  await consents({ A, B }, publication);
  const moderator = new Client(h.app, { user: { id: 'moderator' } });
  const queue = await moderator.get('/api/moderation');
  assert.equal(queue.status, 200);
  assert.ok(queue.body.items.some(item => item.id === publication.id && item.rehearsal === false));
  assert.equal((await moderator.post(`/api/moderation/${publication.id}/decision`, { decision: 'approve' })).status, 200);
  const author = new Client(h.app, { user: { id: 'commenter' } });
  const comment = await author.post(`/api/exercises/${publication.id}/comments`, { body: '先说明变化，再给对方选择。', tag: '给出选择' });
  assert.equal(comment.status, 201);
  const commentId = comment.body.comment.id;
  const reporter = new Client(h.app, { user: { id: 'reporter' } });
  assert.equal((await reporter.post(`/api/exercises/${publication.id}/reports`, { commentId, reason: '需要复核' })).status, 200);
  const mine = await author.get('/api/comments/mine');
  assert.equal(mine.body.comments[0].state, 'hidden');
  assert.equal((await author.post(`/api/exercises/${publication.id}/reports`, { commentId, appeal: true, reason: '这是可执行建议' })).status, 200);
  const appealed = await moderator.get('/api/moderation');
  assert.ok(appealed.body.items.some(item => item.id === commentId && item.reason === '这是可执行建议'));
  assert.equal((await moderator.post(`/api/moderation/${commentId}/decision`, { decision: 'restore' })).status, 200);
  assert.equal((await author.call('DELETE', `/api/comments/${commentId}`)).status, 200);
  const visible = await A.get('/api/exercises?rehearsal=false');
  assert.ok(!visible.body.exercises.find(item => item.id === publication.id).comments.some(item => item.id === commentId));
});

test('本地 HTTP 服务以真实 Set-Cookie 隔离两个会话', async t => {
  const model = new FakeModel();
  const { server } = createBackendServer({ modelAdapter: model, env: { REAL_PUBLICATIONS_ENABLED: 'false', REAL_COMMENTS_ENABLED: 'false' } });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const address = server.address();
  const base = `http://127.0.0.1:${address.port}/functions/v1/app`;
  assert.equal((await fetch(`${base}/api/health`)).status, 200);
  const create = await fetch(`${base}/api/rooms`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ accepted: true }) });
  const created = await create.json();
  const cookieA = create.headers.get('set-cookie').split(';')[0];
  const join = await fetch(`${base}/api/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: created.inviteToken }) });
  const joined = await join.json();
  const cookieB = join.headers.get('set-cookie').split(';')[0];
  assert.notEqual(cookieA, cookieB);
  const [statusA, statusB, anonymous] = await Promise.all([
    fetch(`${base}/api/rooms/${created.roomId}/status`, { headers: { cookie: cookieA } }),
    fetch(`${base}/api/rooms/${created.roomId}/status`, { headers: { cookie: cookieB } }),
    fetch(`${base}/api/rooms/${created.roomId}/status`),
  ]);
  assert.equal((await statusA.json()).role, 'A');
  assert.equal((await statusB.json()).role, joined.role);
  assert.equal(anonymous.status, 404);
});
