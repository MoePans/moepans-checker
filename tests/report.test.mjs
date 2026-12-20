import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const source = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const origin = 'https://site.example';
const task = { slug: 'test', pan_type: 'quark', share_link: 'https://pan.quark.cn/s/abcdef123456',
  share_code: 'code', lease_token: 'old', expires_in: 30 };
const renewed = { ...task, lease_token: 'new' };
const report = { slug: task.slug, lease_token: task.lease_token, result: 'ok', file_tree: [{ name: 'sample' }] };
const fail = reason => ({ accepted: false, reason });
const saved = { accepted: true, slug: 'test', file_tree: report.file_tree };

function background(replies, relay) {
  const calls = [];
  const chrome = { runtime: { onMessage: { addListener() {} } }, tabs: { sendMessage: relay } };
  async function fetch(url, options) {
    calls.push({ url, body: JSON.parse(options.body), redirect: options.redirect });
    const next = replies.shift();
    if (next instanceof Error) throw next;
    return Response.json(next);
  }
  const context = { chrome, fetch, URL, AbortController, setTimeout, clearTimeout };
  runInNewContext(source('background.js'), context);
  return { calls, ...context };
}

test('expired active preview renews once and resubmits the original sample', async () => {
  const ctx = background([fail('lease_expired'), { tasks: [renewed] }, saved]);
  const out = await ctx.reportActive(origin, 1, task, report, 31000);
  assert.equal(out.accepted, true);
  assert.equal(out.retryReason, 'lease_expired');
  assert.deepEqual(ctx.calls.map(c => c.url.split('/').pop()), ['report', 'claim', 'report']);
  assert.deepEqual(ctx.calls[2].body, { ...report, lease_token: 'new' });
  assert.ok(ctx.calls.every(c => c.redirect === 'error'));
});

test('renewal cannot attach a sample to a changed link, password, provider or slug', async () => {
  for (const key of ['share_link','share_code','pan_type','slug']) {
    const ctx = background([fail('invalid_or_expired_lease'), { tasks: [{ ...renewed, [key]: 'changed' }] }]);
    const out = await ctx.reportActive(origin, 1, task, report, 31000);
    assert.equal(out.reason, 'share_url_changed');
    assert.equal(ctx.calls.length, 2);
  }
});

test('a lost response retries the same token, never reclaims or duplicates votes', async () => {
  const ctx = background([new Error('offline'), fail('invalid_or_expired_lease')]);
  const out = await ctx.reportActive(origin, 1, task, report, 40000);
  assert.equal(out.accepted, false);
  assert.deepEqual(ctx.calls.map(c => c.body.lease_token), ['old','old']);
  for (const result of ['dead','uncertain']) {
    const c = background([fail('lease_expired')]);
    await c.reportActive(origin, 1, task, { ...report, result }, 40000);
    assert.equal(c.calls.length, 1);
  }
});

test('IP mismatch retries only through the original tab and frame', async () => {
  let relay;
  const ctx = background([fail('lease_ip_changed')], async (id, msg, options) => {
    relay = [id, msg.origin, msg.report.lease_token, options.frameId];
    return saved;
  });
  const out = await ctx.reportActive(origin, 42, task, report, 800);
  assert.deepEqual(relay, [42, origin, 'old', 0]);
  assert.equal(out.accepted, true);
  assert.equal(ctx.calls.length, 1);
});

test('preview is read-only and omitted on policy or resource rejection', () => {
  const ctx = background([]);
  const check = { result: 'ok', fileTree: [{ name: 'sample', node_id: 'provider' }] };
  const out = ctx.activeUpdate(task, check, fail('lease_ip_changed'));
  assert.equal(out.accepted, false);
  assert.equal(out.local_preview.file_tree[0].name, 'sample');
  assert.doesNotMatch(JSON.stringify(out), /provider|lease_token|share_code/);
  for (const response of [fail('share_url_changed'), fail('resource_not_found'),
      { ...fail('lease_expired'), compliance_rejected: true }]) {
    assert.equal(ctx.activeUpdate(task, check, response).local_preview, undefined);
  }
});

test('content script refuses cross-origin relay and keeps retries off the window bridge', async () => {
  let listener, requests = 0;
  const ctx = { window: { location: { origin }, addEventListener() {} }, document: { querySelector: () => true },
    chrome: { runtime: { onMessage: { addListener(fn) { listener = fn; } } } }, setTimeout, clearTimeout, AbortController,
    fetch: async url => { requests++; assert.equal(url, origin + '/api/client/check/report'); return Response.json(saved); } };
  runInNewContext(source('content_moepans.js'), ctx);
  const msg = { action: 'MOEPANS_RETRY_REPORT', report };
  assert.equal(listener({ ...msg, origin: 'https://other.example' }), false);
  assert.equal(requests, 0);
  const reply = await new Promise(resolve => listener({ ...msg, origin }, {}, resolve));
  assert.equal(requests, 1);
  assert.equal(reply.accepted, true);
});
