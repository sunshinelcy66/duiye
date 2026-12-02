import assert from 'node:assert/strict';

const base = `${process.env.SMOKE_BASE_URL || 'http://127.0.0.1:4174'}/functions/v1/app`;
const moderator = process.env.MODERATOR_USER_IDS?.split(',')[0];
assert.ok(moderator, 'Set MODERATOR_USER_IDS to the first configured rehearsal moderator ID.');

async function call(path, { method = 'GET', body, cookie, user } = {}) {
  const headers = new Headers({ 'content-type': 'application/json' });
  if (cookie) headers.set('cookie', cookie);
  if (user) headers.set('x-dev-user-id', user);
  const response = await fetch(base + path, {
    method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const setCookie = response.headers.get('set-cookie');
  return { status: response.status, data: await response.json(), cookie: setCookie?.split(';')[0] || cookie };
}

const started = performance.now();
const A = {}, B = {};
let result = await call('/api/rooms', { method: 'POST', body: { accepted: true } });
assert.equal(result.status, 201);
A.cookie = result.cookie;
const roomId = result.data.roomId;
const phrase = result.data.phrase;
result = await call('/api/join', { method: 'POST', body: { token: result.data.inviteToken } });
assert.equal(result.status, 200);
B.cookie = result.cookie;
assert.equal((await call(`/api/rooms/${roomId}/status`)).status, 404);
for (const client of [A, B]) {
  assert.equal((await call(`/api/rooms/${roomId}/pair/confirm`, { method: 'POST', body: { phrase }, cookie: client.cookie })).status, 200);
}

const cardA = { event: '等待时我不确定接下来的安排。', impact: '担心浪费自己的时间。', need: '计划有变时给我一个可以选择的提示。' };
const cardB = { event: '我暂时无法确定结束时间。', impact: '怕给出做不到的承诺。', need: '允许我说明不确定，再补充可靠信息。' };
for (const [client, text, card] of [[A, '我在等待，原稿只给我自己看。', cardA], [B, '我还在处理事情，这也是私密稿。', cardB]]) {
  let status = await call(`/api/rooms/${roomId}/status`, { cookie: client.cookie });
  result = await call(`/api/rooms/${roomId}/me/entry`, {
    method: 'PUT', cookie: client.cookie,
    body: { sanitizedText: text, version: 1, consent: false, expectedRevision: status.data.revision },
  });
  assert.equal(result.status, 200);
  assert.equal(result.data.own.aiConsent, false);
  assert.equal((await call(`/api/rooms/${roomId}/me/analyze`, { method: 'POST', body: {}, cookie: client.cookie })).status, 403);
  status = await call(`/api/rooms/${roomId}/status`, { cookie: client.cookie });
  assert.equal((await call(`/api/rooms/${roomId}/me/seal`, {
    method: 'POST', cookie: client.cookie, body: { card, expectedRevision: status.data.revision },
  })).status, 200);
}

const statusA = await call(`/api/rooms/${roomId}/status`, { cookie: A.cookie });
const statusB = await call(`/api/rooms/${roomId}/status`, { cookie: B.cookie });
assert.equal(statusA.data.other.card.need, cardB.need);
assert.equal(statusB.data.other.card.need, cardA.need);
assert.ok(!JSON.stringify(statusB.data).includes('原稿只给我自己看'));
assert.ok(!JSON.stringify(statusA.data).includes('这也是私密稿'));
result = await call(`/api/rooms/${roomId}/reflections`, {
  method: 'POST', cookie: A.cookie,
  body: { text: '你在意的是不确定时也能说明情况，对吗？', sourceRevision: statusA.data.revision },
});
assert.equal(result.status, 201);
const reflection = result.data.reflection;
assert.equal(reflection.author, 'A');
result = await call(`/api/reflections/${reflection.id}`, {
  method: 'PATCH', cookie: B.cookie,
  body: { decision: '我想换个说法', correction: '我在意的是不用急着承诺。', revision: reflection.revision },
});
assert.equal(result.status, 200);
assert.equal(result.data.reflection.status, 'corrected');

const action = {
  trigger: '计划可能变化时', actor: '先发现变化的人', step: '发一条说明，并给对方选择。',
  say: '时间还没定，你可以先安排。', fallback: '无法联系时按原计划自行安排。', reviewAfterHours: 24,
};
const latestB = await call(`/api/rooms/${roomId}/status`, { cookie: B.cookie });
result = await call(`/api/rooms/${roomId}/agreement`, {
  method: 'PUT', cookie: A.cookie, body: { action, expectedRevision: latestB.data.revision },
});
assert.equal(result.status, 201);
const agreement = result.data.agreement;
assert.deepEqual(agreement.accepts, {});
await call(`/api/agreements/${agreement.id}/accept`, { method: 'POST', cookie: A.cookie, body: { version: agreement.version } });
result = await call(`/api/agreements/${agreement.id}/accept`, { method: 'POST', cookie: B.cookie, body: { version: agreement.version } });
assert.equal(result.data.agreement.state, 'effective');

const payload = {
  situation: '约定时间发生变化。', needOne: '一方想安排自己的时间。',
  needTwo: '另一方想说明不确定。', question: '第一句话怎样给出选择？',
};
result = await call(`/api/rooms/${roomId}/publications`, {
  method: 'POST', cookie: A.cookie, body: { payload, rehearsal: true },
});
assert.equal(result.status, 201);
const publication = result.data.publication;
for (const client of [A, B]) {
  assert.equal((await call(`/api/publications/${publication.id}/consents`, {
    method: 'POST', cookie: client.cookie, body: { contentHash: publication.contentHash },
  })).status, 200);
}
assert.equal((await call('/api/moderation', { cookie: A.cookie })).status, 404);
result = await call('/api/moderation', { user: moderator });
assert.equal(result.status, 200);
assert.ok(result.data.items.some(item => item.id === publication.id));
assert.equal((await call(`/api/moderation/${publication.id}/decision`, {
  method: 'POST', user: moderator, body: { decision: 'approve' },
})).status, 200);
result = await call('/api/exercises?rehearsal=true', { cookie: A.cookie });
assert.ok(result.data.exercises.some(item => item.id === publication.id));
assert.equal(result.data.commentsEnabled, false);
assert.equal((await call(`/api/rooms/${roomId}/revoke`, {
  method: 'POST', cookie: A.cookie, body: { scope: 'card' },
})).status, 200);
result = await call('/api/exercises?rehearsal=true', { cookie: A.cookie });
assert.ok(!result.data.exercises.some(item => item.id === publication.id));

console.log(JSON.stringify({
  result: 'PASS', elapsedMs: Math.round(performance.now() - started),
  checks: ['cookie-isolation', 'manual-without-ai', 'dual-seal', 'recipient-correction',
    'same-version-agreement', 'moderator-only', 'rehearsal-publication', 'revocation-hides-public'],
}));
