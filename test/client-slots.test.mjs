/**
 * 浏览器半的官方配置槽位契约测试。
 *
 * DSH 0.3.0-rc.4 的插件页把第三方配置页从 `plugins.item`（只列随附官方插件）迁到
 * `plugins.row.config`（key = `<包名>#<行 id>`）与 `plugins.bundle.config`（key = 包名）。
 * 本包只有一行 Host 插件（包名 `dsh-webdav-sync`、行 id `webdav-sync`），因此：
 *
 * 1. 注册在 `plugins.row.config`，key 固定为 `dsh-webdav-sync#webdav-sync`；
 * 2. 只在 Host 提供 `webdav-sync` 设置命名空间期间注册（`configForms.whileServed`）；
 * 3. `PluginConfigViewProps` 的 `view: 'summary'` 返回一句话，`view: 'page'` 渲染带保存/动作
 *    的完整表单（使用 controller 注入的 face，不依赖旧 `plugins.item` 的 id/label/order）；
 * 4. 旧 `plugins.item` 注册与字面量不再残留。
 *
 * 测试用 vm 加载真实 `client.js`（只替换 `react/jsx-runtime` 与 ui-primitives 两个静态模块），
 * 驱动真实 `apply(ctx)` 并调用真实组件函数。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const clientPath = path.join(testDir, '..', 'client.js');
const clientSource = readFileSync(clientPath, 'utf8');

/** 读取 client.js 并返回加载好的 factory 导出与沙箱。 */
function loadClientModule() {
  const forms = [];
  const P = {
    SettingsForm: function SettingsForm() {},
    SettingsValueField: function SettingsValueField() {},
    SettingsSecretField: function SettingsSecretField() {},
    settingsTextField: (field) => ({ field }),
    SettingsFormModel: class FakeSettingsFormModel {
      constructor(scope, fields, secrets) {
        this.scope = scope;
        this.fields = fields;
        this.secrets = secrets;
        this.disposed = false;
        forms.push(this);
      }
      bind(compute) {
        this.compute = compute;
        this.storeValue = compute();
        return {
          get: () => this.storeValue,
          set: (value) => {
            this.storeValue = value;
          },
          subscribe: () => () => {},
        };
      }
      actions() {
        return { edit: () => {}, resetField: () => {}, save: () => {}, discard: () => {} };
      }
      shell() {
        return { writable: true, saving: false, invalid: false, failed: false, dirty: false };
      }
      field() {
        return { text: '', overridden: false, invalid: false };
      }
      dispose() {
        this.disposed = true;
      }
    },
  };
  const jsxRuntime = {
    jsx: (type, props) => ({ type, props }),
    jsxs: (type, props) => ({ type, props }),
    Fragment: Symbol.for('Fragment'),
  };

  let loaded;
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(record) {
          loaded = record;
        },
      },
    },
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
    console,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(clientSource, sandbox, { filename: 'client.js' });
  assert.ok(loaded, 'client.js 必须调用 window.__ModuleLoader__.load()');
  assert.equal(loaded.id, 'dsh-webdav-sync');

  const exports = loaded.factory((specifier) => {
    if (specifier === 'react/jsx-runtime') return jsxRuntime;
    if (specifier === '@deepseek-ai/dsh-client-ui-primitives') return P;
    throw new Error(`client.js 不应 require 其它模块: ${specifier}`);
  });
  return { exports, P, forms, sandbox };
}

/** 构造驱动 `apply(ctx)` 的最小 client 上下文并返回观测记录。 */
function mountClient() {
  const loaded = loadClientModule();
  const registrations = [];
  const slotInjects = [];
  const whileServedCalls = [];
  const effectLabels = [];
  const disposers = [];
  const remoteEvents = [];
  const localeRegisters = [];
  let unsubscribed = 0;
  const scope = {
    getSnapshot: () => ({ value: {} }),
    subscribe: () => () => {
      unsubscribed += 1;
    },
  };
  const ctx = {
    locale: {
      bind: () => (key) => `T:${key}`,
      register: (ns, dictionaries) => {
        localeRegisters.push({ ns, dictionaries });
        return () => {};
      },
    },
    effect: (execute, label) => {
      effectLabels.push(label);
      const dispose = execute();
      if (typeof dispose === 'function') disposers.push(dispose);
      return dispose;
    },
    slots: {
      inject: (name, register) => {
        slotInjects.push(name);
        return register();
      },
      register: (options, component) => {
        registrations.push({ options, component });
        return () => {};
      },
    },
    configForms: {
      get: (ns) => {
        assert.equal(ns, 'webdav-sync');
        return scope;
      },
      whileServed: (namespaces, register) => {
        whileServedCalls.push([...namespaces]);
        return register();
      },
    },
    remote: {
      credentials: {
        describe: async () => ({ ok: true, value: {} }),
        set: async () => ({ ok: true }),
      },
      $on: (event, listener) => {
        remoteEvents.push({ event, listener });
        return () => {};
      },
    },
    connection: {
      rpc: {
        call: async () => ({ ok: false, error: { code: 'TEST', message: 'test' } }),
      },
    },
  };

  loaded.exports.apply(ctx);
  return {
    ...loaded,
    registrations,
    slotInjects,
    whileServedCalls,
    effectLabels,
    disposers,
    remoteEvents,
    localeRegisters,
    getUnsubscribed: () => unsubscribed,
  };
}

test('client.js 注册到官方 plugins.row.config 槽位，不残留 plugins.item', (tCtx) => {
  assert.equal(clientSource.includes('plugins.item'), false, 'client.js 不得残留旧 plugins.item 槽位');
  assert.equal(clientSource.includes('order: 42'), false, '旧 order: 42 应随 plugins.item 注册移除');

  const mounted = mountClient();
  tCtx.after(() => {
    for (const dispose of mounted.disposers.splice(0).reverse()) dispose();
  });
  const { exports, registrations, slotInjects, whileServedCalls, remoteEvents, localeRegisters } = mounted;
  assert.equal(registrations.length, 1);
  const [{ options }] = registrations;
  assert.equal(options.name, 'plugins.row.config');
  assert.equal(options.key, 'dsh-webdav-sync#webdav-sync');
  assert.equal(options.key, exports.ROW_CONFIG_KEY);
  assert.equal(options.locale, 'settings.webdavSync');
  assert.equal('id' in options, false, 'row.config 是 keyed 槽位，不应带旧 id');
  assert.equal('order' in options, false, 'row.config 不使用 order');
  assert.equal('label' in options, false, 'row 标题由插件页自己解析');
  assert.deepEqual(slotInjects, ['plugins.row.config']);
  assert.deepEqual(whileServedCalls, [['webdav-sync']], '仍在 Host 提供 SETTINGS_NS 期间注册');
  assert.equal(exports.SETTINGS_NS, 'webdav-sync');
  assert.deepEqual([...exports.inject], ['slots', 'locale', 'remote', 'remote.credentials', 'configForms', 'connection']);
  assert.equal(localeRegisters.length, 1);
  assert.equal(localeRegisters[0].ns, 'settings.webdavSync');
  assert.deepEqual(remoteEvents.map((item) => item.event), ['credentials/reference-updated']);
  assert.ok(mounted.sandbox.__DSH_PLUGIN_ITEM_ARTWORK__?.['webdav-sync']?.startsWith('data:image/svg+xml;base64,'), '兼容插画登记仍保留');

  // 注释/文档明确记录了新键与槽位含义。
  assert.ok(clientSource.includes('dsh-webdav-sync#webdav-sync'));

  // 释放 effect，避免 controller 的状态轮询 timer 让测试进程保持存活。
  for (const dispose of mounted.disposers.splice(0).reverse()) dispose();
});

test('summary 视图返回一句描述，page 视图渲染完整 SettingsForm 并保留注入动作', async (tCtx) => {
  const mounted = mountClient();
  tCtx.after(() => {
    for (const dispose of mounted.disposers.splice(0).reverse()) dispose();
  });
  const [{ options, component }] = mounted.registrations;
  const face = options.inject();
  for (const key of ['save', 'test', 'upload', 'download', 'edit', 'resetField', 'discard']) {
    assert.equal(typeof face[key], 'function', `注入面缺少 ${key}`);
  }
  assert.equal(typeof face.hooks?.webdavSync?.set, 'function');

  const selected = [];
  const useWebdavSync = (selector) => {
    selected.push(true);
    return selector(state);
  };
  const t = (key) => `T:${key}`;
  const state = {
    writable: true,
    saving: false,
    action: null,
    message: null,
    status: null,
    statusError: '',
    providerPreset: { text: 'custom', overridden: false, invalid: false },
    baseUrl: { text: '', overridden: false, invalid: false },
    username: { text: '', overridden: false, invalid: false },
    remoteRoot: { text: 'dsh-sync', overridden: false, invalid: false },
    syncProfile: { text: 'default', overridden: false, invalid: false },
    autoSync: { text: 'true', overridden: false, invalid: false },
    syncCredentials: { text: 'true', overridden: false, invalid: false },
    password: { text: '', overridden: false, invalid: false },
    passwordConfigured: false,
    passwordWritable: true,
  };

  const summary = component({ view: 'summary', t, useWebdavSync });
  assert.equal(summary, 'T:description');

  const page = component({ view: 'page', t, useWebdavSync, ...face });
  assert.equal(page.type, mounted.P.SettingsForm);
  assert.equal(page.props.state, state);
  assert.equal(typeof page.props.onSave, 'function');
  assert.equal(typeof page.props.onDiscard, 'function');
  assert.equal(selected.length, 2, 'summary 与 page 都通过注入 store 取快照');
  const panel = page.props.children;
  assert.equal(panel.type, 'div');
  assert.ok(Array.isArray(panel.props.children));

  // 释放所有 effect：轮询 timer、订阅与表单控制器都清理。
  for (const dispose of mounted.disposers.splice(0).reverse()) dispose();
  await Promise.resolve();
  assert.equal(mounted.getUnsubscribed(), 1, 'unsubscribe 应被调用');
  assert.equal(mounted.forms[0].disposed, true, 'controller.dispose() 应释放设置表单模型');
});
