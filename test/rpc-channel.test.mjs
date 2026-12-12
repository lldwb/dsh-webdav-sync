/**
 * dsh-webdav-sync —— RPC 通道的路由级契约（接线级）。
 *
 * 锁住两件在 DSH 0.3.0-rc.1 上会**静默失效**的事：
 *
 * 1. 路由必须显式声明 `auth: 'required'`。rc.1 的 `WebRoute` 有 `auth`、缺省就是
 *    `'required'`，且 `authorize()` 在 handler 之前执行；显式写出来是为了让「这条通道
 *    必须有凭据」成为契约，而不是依赖缺省值。
 * 2. handler **不得**再调 `connection.admit(req)`。rc.1 的 `admit()` 会去读调用方上下文的
 *    `connection.authentication`，未 inject 时 Cordis 抛
 *    `cannot get property "connection.authentication" without inject`，表现是已通过前置
 *    认证的同源请求被回 500。夹具把 `admit` 做成**一调就抛**，正常请求必须仍然 200。
 *
 * 真机证据（沙箱 web）：修复前 `POST /dsh-webdav-sync/status` 返回
 * `500 admission failed: Error: cannot get property "connection.authentication" without inject`。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { installRpcChannel, RPC_CHANNEL } from '../index.js';

/**
 * 挂载 RPC 通道到一个最小假上下文，返回抓到的路由与 admit 调用计数。
 *
 * @returns {{ route: any, admitCalls: { count: number }, names: string[] }} 夹具。
 */
function mountFake() {
  const captured = {};
  const admitCalls = { count: 0 };
  const names = [];
  const ctx = {
    logger: { debug() {}, warn() {}, info() {} },
    inject(services, callback) {
      names.push(...services);
      callback({
        connection: {
          admit() {
            admitCalls.count += 1;
            throw new Error('cannot get property "connection.authentication" without inject');
          },
          rpc: {
            handle() {
              throw new Error('不该走到 rpc.handle 回退');
            },
          },
        },
        webServer: {
          register(route) {
            captured.route = route;
            return () => {};
          },
        },
        effect(factory) {
          return factory();
        },
      });
    },
  };
  installRpcChannel(ctx, {}, { busy: false });
  return { route: captured.route, admitCalls, names };
}

/**
 * 模拟一次 RPC POST，返回状态码与解析后的响应体。
 *
 * @param {any} handler - 路由 handler。
 * @param {Record<string, unknown>} payload - 请求信封。
 * @returns {Promise<{ status: number, body: any }>} 响应。
 */
async function post(handler, payload) {
  const body = JSON.stringify({ type: 'client-request', rpcId: 'r1', ...payload });
  const req = {
    method: 'POST',
    url: `${RPC_CHANNEL}/unknown`,
    on() {},
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(body, 'utf8');
    },
  };
  let status = 0;
  let text = '';
  const res = {
    writeHead(value) {
      status = value;
    },
    end(value) {
      if (value !== undefined) text += value;
    },
  };
  await handler(req, res);
  return { status, body: text === '' ? undefined : JSON.parse(text) };
}

test('RPC 通道注册为 prefix 路由，并显式声明 auth: required', () => {
  const { route, names } = mountFake();
  assert.ok(route, '路由必须被注册（否则浏览器半拿到 405）');
  assert.equal(route.kind, 'prefix');
  assert.equal(route.path, RPC_CHANNEL);
  // 删掉这行不会有行为测试变红（缺省仍是 required），所以这条断言是「契约写出来了」的唯一证据。
  assert.equal(route.auth, 'required');
  assert.ok(names.includes('webServer'), '必须 inject webServer 才能注册路由');
});

test('RPC：handler 不再自己调 connection.admit（rc.1 会抛 cannot get property）', async () => {
  const { route, admitCalls } = mountFake();
  const response = await post(route.handler, { method: 'not-an-endpoint', payload: {} });
  assert.equal(response.status, 200, '已准入的请求必须正常应答，不能因 handler 内 admit 抛错而 500');
  assert.equal(response.body?.type, 'server-response');
  assert.equal(response.body?.result?.ok, false);
  assert.equal(response.body?.result?.error?.code, 'UNKNOWN_ENDPOINT');
  assert.equal(admitCalls.count, 0, 'RPC handler 不得再调 connection.admit');
});

test('RPC：未准入的请求到不了 handler —— 由路由级 auth 在 handler 之前拦下', () => {
  // 这条用例锁住「我们依赖 webServer 的前置认证」这件事：handler 自己的第一条判断是
  // HTTP 方法，而不是任何凭据检查。若有人把 admit 加回 handler，上一条用例立刻变红。
  const { route } = mountFake();
  assert.equal(typeof route.handler, 'function');
  assert.equal(route.auth, 'required', '没有凭据的请求由 webServer 直接 401/403/503');
});
