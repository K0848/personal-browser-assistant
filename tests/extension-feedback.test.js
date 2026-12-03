import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const tabId = 34;
const tab = { id: tabId, url: 'https://forms.example.test/demo?job=1#form' };
const event = { addListener() {} };

function storage(initial = {}) {
  const state = { ...initial };
  return {
    async get(keys) {
      if (keys === null) return { ...state };
      const names = Array.isArray(keys) ? keys : [keys];
      return Object.fromEntries(names.filter((key) => key in state).map((key) => [key, state[key]]));
    },
    async set(patch) { Object.assign(state, patch); },
  };
}

test('service worker reports write evidence and checks tab ownership through its bridge listener', async () => {
  const actions = [];
  const replies = new Map();
  let listener;
  let locateError;
  let readTargetDisabled = false;
  let expectedEffect = false;
  let validation = [];
  let observeUnavailable = false;
  let sequence = 0;

  globalThis.chrome = {
    storage: { local: storage({ markDisabled: true }), session: storage() },
    alarms: { create() {}, onAlarm: event },
    action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
    offscreen: { async hasDocument() { return true; } },
    runtime: {
      onStartup: event,
      onMessage: { addListener(fn) { listener = fn; } },
      async sendMessage(message) {
        if (message.__pcBridge === 'status') return { connected: true };
        const response = replies.get(message.msg?.id);
        if (response) response(message.msg);
        return { sent: true };
      },
    },
    scripting: {
      async executeScript({ files }) {
        return files ? [] : [{ frameId: 0, result: { url: tab.url } }, { frameId: 6, result: { url: tab.url + '/frame' } }];
      },
    },
    tabs: {
      onCreated: event,
      onRemoved: event,
      onUpdated: event,
      async get() { return tab; },
      async query() { return [tab]; },
      async reload() { assert.fail('Observation attempted to reload the tab'); },
      async sendMessage(_id, message, { frameId }) {
        actions.push([message.__pc, frameId, message.ref]);
        switch (message.__pc) {
          case 'ping': return { pong: !observeUnavailable };
          case 'ready': return { data: { ready: true } };
          case 'locate':
            return locateError ? { error: locateError } : { data: { baseline: {}, prefer: 'L1' } };
          case 'click':
            return { data: { note: 'clicked' } };
          case 'effect':
            return { data: { changed: false, parts: [] } };
          case 'expect':
            return { data: { ok: expectedEffect, text: 'fixture expectation' } };
          case 'inspect':
            if (message.expect) {
              return { data: { ok: !readTargetDisabled, comparison: { enabled: !readTargetDisabled },
                enabled: !readTargetDisabled, visible: true, ready: !readTargetDisabled } };
            }
            return { data: { visible: true, enabled: true, blocked: true, inView: true, ready: false, validation } };
          case 'read':
            return { data: { text: 'read from frame ' + frameId } };
          case 'snapshot':
            return { data: { snapshotId: frameId ? 's5' : 's1', text: 'fixture page',
              recoveredRef: message.recovery?.previousRef === 'e4' ? 'e8' : undefined } };
          default: throw new Error('Unexpected content command ' + message.__pc);
        }
      },
    },
  };
  await import('../extension/background.js');

  const call = (cmd, params = {}, context = {}) => new Promise((resolve) => {
    const id = ++sequence;
    replies.set(id, (message) => { replies.delete(id); resolve(message); });
    listener({ __pcBridge: 'in', msg: { type: 'cmd', id, cmd, tabId, params, ...context } });
  });

  locateError = { code: 'NOT_INTERACTABLE', message: 'the button is covered' };
  const blocked = await call('click', { selector: '#submit' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.code, 'NOT_INTERACTABLE');
  assert.equal(blocked.error.mayHaveExecuted, false);
  assert.equal(blocked.error.observation.blocked, true);
  assert.deepEqual(blocked.error.next, { tool: 'snapshot', args: { tabId }, reason: 'NOT_INTERACTABLE' });
  assert.equal(actions.filter(([cmd]) => cmd === 'click').length, 0);

  assert.equal((await call(blocked.error.next.tool, blocked.error.next.args)).ok, true);
  locateError = null;
  const noEffect = await call('click', { selector: '#submit' });
  assert.equal(noEffect.ok, true);
  assert.equal(noEffect.data.mayHaveExecuted, true);
  assert.equal(noEffect.data.next.reason, 'NO_OBSERVED_EFFECT');
  assert.equal(actions.filter(([cmd]) => cmd === 'click').length, 1);

  readTargetDisabled = true;
  const act = await call('act', {
    steps: [{ do: 'read', ref: 'e7@f6' }],
    verify: [{ ref: 'e7@f6', expect: { enabled: true } }],
  });
  assert.equal(act.ok, true);
  assert.equal(act.data.completed, false);
  assert.equal(act.data.doneCount, 1);
  assert.equal(act.data.verification.passed, false);
  assert.equal(act.data.verification.checks[0].status, 'mismatch');
  assert.equal(act.data.next.reason, 'VERIFY_UNMET');
  assert.ok(actions.some(([cmd, frame, ref]) => cmd === 'read' && frame === 6 && ref === 'e7'));
  assert.ok(actions.some(([cmd, frame, ref]) => cmd === 'inspect' && frame === 6 && ref === 'e7'));

  const malformed = await call('act', {
    steps: [{ do: 'click', selector: '#submit' }],
    verify: [{ selector: '#submit', expect: { enabled: 'yes' } }],
  });
  assert.equal(malformed.ok, false);
  assert.equal(actions.filter(([cmd]) => cmd === 'click').length, 1);

  locateError = { code: 'STALE_SNAPSHOT', message: 'target was redrawn',
    fingerprint: { role: 'button', name: 'Next step', previousRef: 'e4' } };
  validation = [{ state: { ariaInvalid: 'true' }, reasons: ['valueMissing'], message: 'Select a date' }];
  const replaced = await call('click', { ref: 'e4@f6', snapshotId: 's1' });
  assert.deepEqual(replaced.error.observation.candidate, { ref: 'e8@f6', snapshotId: 's1' });
  assert.equal(replaced.error.observation.validation[0].message, 'Select a date');
  assert.equal(actions.filter(([cmd]) => cmd === 'click').length, 1);

  locateError = null;
  expectedEffect = true;
  const effect = await call('click', { selector: '#submit', expect: { appears: '#confirmation' } });
  assert.deepEqual(effect.data.postcondition, { status: 'met' });
  assert.equal(actions.filter(([cmd]) => cmd === 'click').length, 2);
  assert.equal(effect.data.next, undefined);
  expectedEffect = false;

  locateError = { code: 'DIALOG_BLOCKING', message: 'page did not respond' };
  const dialog = await call('click', { selector: '#submit' });
  assert.deepEqual(dialog.error.next, { tool: 'tabs', args: { action: 'list' }, reason: 'DIALOG_BLOCKING' });
  assert.equal((await call(dialog.error.next.tool, dialog.error.next.args)).ok, true);

  locateError = { code: 'NOT_INTERACTABLE', message: 'button disabled' };
  const stopped = await call('act', {
    steps: [{ do: 'click', selector: '#submit' }, { do: 'click', selector: '#later' }],
    verify: [{ selector: '#submit', expect: { enabled: true } }],
  });
  assert.equal(stopped.data.completed, false);
  assert.equal(stopped.data.doneCount, 0);
  assert.equal(stopped.data.verification.passed, false);
  assert.equal(stopped.data.next.reason, 'NOT_INTERACTABLE');
  assert.equal(actions.filter(([cmd]) => cmd === 'click').length, 2);

  observeUnavailable = true;
  const unavailable = await call('snapshot');
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.error.code, 'NOT_INTERACTABLE');

  const live = ['admin', 'jobfill'];
  const select = { action: 'select', tabId, requireUnowned: true, expectedUrl: tab.url };
  const [first, second] = await Promise.all([
    call('tabs', select, { sid: 'admin', live }),
    call('tabs', select, { sid: 'jobfill', live }),
  ]);
  assert.equal(first.ok, true);
  assert.equal(first.data.tabId, tabId);
  assert.equal(first.data.ownershipVerified, true);
  assert.equal(second.ok, false);
  assert.equal(second.error.code, 'TAB_OCCUPIED');
  const listed = await call('tabs', { action: 'list' }, { sid: 'jobfill', live });
  assert.deepEqual(listed.data.tabs, [{ tabId, url: tab.url, occupiedByAnotherSession: true }]);

  const jobfillOnly = { sid: 'jobfill', live: ['jobfill'] };
  const wrongFragment = await call('tabs', { ...select, expectedUrl: tab.url.replace('#form', '#elsewhere') }, jobfillOnly);
  assert.equal(wrongFragment.error.code, 'TARGET_CLOSED');
  const wrongQuery = await call('tabs', { ...select, expectedUrl: tab.url.replace('job=1', 'job=2') }, jobfillOnly);
  assert.equal(wrongQuery.error.code, 'TARGET_CLOSED');
  tab.pendingUrl = tab.url.replace('job=1', 'job=2');
  const pending = await call('tabs', select, jobfillOnly);
  assert.equal(pending.error.code, 'TARGET_CLOSED');
  delete tab.pendingUrl;
  const released = await call('tabs', select, jobfillOnly);
  assert.equal(released.data.ownershipVerified, true);
});

test('content inspector compares the live property and observes readiness without writing', async () => {
  let listener;
  let hit;
  const target = {
    value: '10',
    checked: true,
    disabled: false,
    isConnected: true,
    innerText: 'Draft ready',
    getAttribute: () => null,
    getBoundingClientRect: () => ({ left: 20, top: 20, width: 20, height: 20 }),
    contains: () => false,
  };
  hit = target;
  const sandbox = {
    window: { addEventListener() {} },
    history: { pushState() {}, replaceState() {} },
    document: { querySelector: (selector) => selector === '#sample' ? target : null, elementFromPoint: () => hit },
    innerWidth: 300,
    innerHeight: 300,
    getComputedStyle: () => ({ visibility: 'visible', opacity: '1' }),
    chrome: { runtime: { onMessage: { addListener(fn) { listener = fn; } } } },
  };
  const source = await readFile(new URL('../extension/content.js', import.meta.url), 'utf8');
  vm.runInNewContext(source, sandbox);
  const inspect = (expect) => new Promise((resolve) => {
    listener({ __pc: 'inspect', selector: '#sample', expect }, null, resolve);
  });

  const mismatch = await inspect({ value: '1', checked: true, text: 'ready', enabled: true, ready: true });
  assert.equal(mismatch.data.ok, false);
  assert.equal(mismatch.data.comparison.value, false);
  assert.equal(mismatch.data.comparison.checked, true);
  assert.equal(mismatch.data.comparison.text, true);
  assert.equal(mismatch.data.comparison.ready, true);

  hit = { contains: () => false };
  const blocked = await inspect({ enabled: true, ready: false });
  assert.equal(blocked.data.ok, true);
  assert.equal(blocked.data.blocked, true);

  target.disabled = true;
  const disabled = await inspect({ enabled: false, value: '10' });
  assert.equal(disabled.data.ok, true);
  assert.equal(Object.hasOwn(disabled.data, 'value'), false);
  assert.equal(target.value, '10');

  target.matches = () => true;
  target.validity = { valid: false, valueMissing: true };
  target.validationMessage = 'Choose a date to continue';
  target.getRootNode = () => ({ getElementById() {} });
  target.getAttribute = (name) => name === 'aria-invalid' ? 'true' : null;
  const evidence = await inspect();
  assert.equal(evidence.data.validationScope, 'target');
  assert.equal(evidence.data.validation[0].state.nativeInvalid, true);
  assert.equal(evidence.data.validation[0].message, 'Choose a date to continue');
  target.type = 'password';
  const secret = await inspect();
  assert.equal(secret.data.validation[0].message, undefined);
});


test('a redrawn control receives a candidate only with one exact match in a fresh snapshot', async () => {
  let listener;
  const button = (name) => ({
    tagName: 'BUTTON',
    innerText: name,
    isConnected: true,
    getAttribute: () => null,
    closest: () => null,
    querySelector: () => null,
    getBoundingClientRect: () => ({ width: 100, height: 32, top: 20, bottom: 52 }),
  });
  const original = button('Save draft');
  let buttons = [original];
  const source = await readFile(new URL('../extension/content.js', import.meta.url), 'utf8');
  vm.runInNewContext(source, {
    window: { innerHeight: 600, addEventListener() {} },
    location: { href: tab.url },
    history: { pushState() {}, replaceState() {} },
    document: {
      title: 'Recovery fixture',
      body: { children: [], cloneNode: () => ({ querySelectorAll: () => [] }) },
      querySelectorAll: (selector) => selector === '*' ? buttons : [],
      querySelector: () => null,
      getElementById: () => null,
    },
    getComputedStyle: () => ({ visibility: 'visible', opacity: '1' }),
    chrome: { runtime: { onMessage: { addListener(fn) { listener = fn; } } } },
  });
  const call = (command, params = {}) => new Promise((resolve) => {
    listener({ __pc: command, ...params }, null, resolve);
  });
  const first = await call('snapshot');
  original.isConnected = false;
  buttons = [button('Save draft')];
  const stale = await call('locate', { ref: 'e1', snapshotId: first.data.snapshotId });
  assert.equal(stale.error.code, 'REF_NOT_FOUND');
  assert.equal(stale.error.fingerprint.name, 'Save draft');
  const replacement = await call('snapshot', { recovery: stale.error.fingerprint });
  assert.equal(replacement.data.recoveredRef, 'e1');
  assert.notEqual(replacement.data.snapshotId, first.data.snapshotId);

  buttons = [button('Save draft'), button('Save draft')];
  const duplicates = await call('snapshot', { recovery: stale.error.fingerprint });
  assert.equal(duplicates.data.recoveredRef, undefined);
  buttons = [button('Save draft and submit')];
  const differentAction = await call('snapshot', { recovery: stale.error.fingerprint });
  assert.equal(differentAction.data.recoveredRef, undefined);
});
