'use strict';

// 受限的 TypeScript/JavaScript 执行工作进程：由 Rust 插件以
// `--permission --disallow-code-generation-from-strings --experimental-vm-modules`
// 拉起，仅通过 stdin/stdout NDJSON 与宿主通信。所有模型代码在独立的 `node:vm` realm
// （`DONT_CONTEXTIFY`）中运行，显式移除 Atomics/SharedArrayBuffer/WebAssembly，
// 不暴露 process/require/fs/fetch 等宿主能力，跨边界只传递原始字符串与数字，
// 且宿主回调绝不向 VM 抛出宿主 realm 的 Error 对象。

const { stripTypeScriptTypes } = require('node:module');
const readline = require('node:readline');
const vm = require('node:vm');

let nextRpcId = 1;
const pendingReplies = new Map();
const activeTimers = new Map();
let nextTimerId = 1;
let finished = false;
let logBuffer = '';
let logsTruncated = false;
let maxLogChars = 32000;
let activeHelpers = null;
let activeMaxOutputChars = 64000;

function truncateHostUtf16(str, maxLen) {
  if (str.length <= maxLen) return str;
  let end = maxLen;
  if (end > 0) {
    const code = str.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return str.slice(0, end);
}

function hostSafeToString(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'symbol') {
    try {
      return Symbol.prototype.toString.call(value);
    } catch {
      return '[Symbol]';
    }
  }
  try {
    return String(value);
  } catch {
    return '[Unserializable]';
  }
}

function formatRuntimeError(err, fallbackName) {
  if (activeHelpers) {
    try {
      const parsed = JSON.parse(activeHelpers.formatError(err));
      if (parsed && typeof parsed === 'object') {
        return {
          name: truncateHostUtf16(
            typeof parsed.name === 'string' && parsed.name ? parsed.name : fallbackName,
            256
          ),
          message: truncateHostUtf16(
            typeof parsed.message === 'string' && parsed.message
              ? parsed.message
              : 'script execution failed',
            activeMaxOutputChars
          ),
          code:
            typeof parsed.code === 'string' && parsed.code
              ? truncateHostUtf16(parsed.code, 256)
              : null,
        };
      }
    } catch {}
  }
  let name = fallbackName;
  let message = '';
  try {
    if (err && typeof err === 'object') {
      if (typeof err.name === 'string' && err.name) name = err.name;
      if (typeof err.message === 'string' && err.message) message = err.message;
    }
  } catch {}
  if (!message) {
    message = hostSafeToString(err);
  }
  return {
    name: truncateHostUtf16(name, 256),
    message: truncateHostUtf16(message || 'script execution failed', activeMaxOutputChars),
    code: null,
  };
}

process.stdout.on('error', () => {});

function writeMessage(msg) {
  try {
    process.stdout.write(JSON.stringify(msg) + '\n');
  } catch {}
}

function clearAllTimers() {
  for (const handle of activeTimers.values()) {
    clearTimeout(handle);
  }
  activeTimers.clear();
}

function finish(payload) {
  if (finished) return;
  finished = true;
  clearAllTimers();
  for (const cb of pendingReplies.values()) {
    try {
      cb(JSON.stringify({ ok: false, error: 'worker terminated' }));
    } catch {}
  }
  pendingReplies.clear();
  writeMessage(Object.assign({ type: 'done', logs: logBuffer, logsTruncated }, payload));
  const fallbackExit = setTimeout(() => process.exit(0), 200);
  fallbackExit.unref();
  try {
    process.stdout.end(() => process.exit(0));
  } catch {
    process.exit(0);
  }
}

function appendLog(level, text) {
  if (logsTruncated) return;
  const line = level === 'log' || level === 'info' ? text : `[${level}] ${text}`;
  const entry = logBuffer.length > 0 ? '\n' + line : line;
  if (logBuffer.length + entry.length > maxLogChars) {
    const remaining = Math.max(0, maxLogChars - logBuffer.length);
    if (remaining > 0) {
      logBuffer += entry.slice(0, remaining);
    }
    logsTruncated = true;
    return;
  }
  logBuffer += entry;
}

// 在 VM realm 内部初始化全部用户可见 API；所有宿主桥接函数仅作为私有闭包参数传入，
// 并在执行任何模型代码之前捕获 VM 原生内置方法，防止模型代码篡改原型链破坏序列化或触发跨 realm 异常。
const VM_BOOTSTRAP = `
(function __ftaiBootstrap(
  hostSend,
  hostLog,
  hostSetTimeout,
  hostClearTimeout,
  rawArgsJson,
  rawToolsJson,
  defaultMaxParallel,
  maxOutputChars
) {
  'use strict';

  // 对齐 Codex V8 沙箱：移除共享内存、原子操作与 WebAssembly，消除侧信道与非受控执行面。
  try { delete globalThis.Atomics; } catch {}
  try { delete globalThis.SharedArrayBuffer; } catch {}
  try { delete globalThis.WebAssembly; } catch {}

  const _jsonStringify = JSON.stringify;
  const _jsonParse = JSON.parse;
  const _objectCreate = Object.create;
  const _objectDefineProperty = Object.defineProperty;
  const _objectFreeze = Object.freeze;
  const _objectFromEntries = Object.fromEntries;
  const _Array = Array;
  const _arrayFrom = Array.from;
  const _arrayIsArray = Array.isArray;
  const _bindCall = Function.prototype.call.bind(Function.prototype.bind, Function.prototype.call);
  const _objectHasOwn = Object.hasOwn || _bindCall(Object.prototype.hasOwnProperty);
  const _arrayJoin = _bindCall(Array.prototype.join);
  const _arrayPush = _bindCall(Array.prototype.push);
  const _arrayPop = _bindCall(Array.prototype.pop);
  const _stringTrim = _bindCall(String.prototype.trim);
  const _stringSlice = _bindCall(String.prototype.slice);
  const _stringCharCodeAt = _bindCall(String.prototype.charCodeAt);
  const _mathMax = Math.max;
  const _mathMin = Math.min;
  const _mathFloor = Math.floor;
  const _numberIsFinite = Number.isFinite;
  const _Number = Number;
  const _String = String;
  const _Symbol = Symbol;
  const _Promise = Promise;
  const _PromiseAll = Promise.all.bind(Promise);
  const _PromiseResolve = Promise.resolve.bind(Promise);
  const _PromiseReject = Promise.reject.bind(Promise);
  const _Error = Error;
  const _TypeError = TypeError;
  const _Map = Map;
  const _Set = Set;
  const _Proxy = Proxy;
  const _setHas = _bindCall(Set.prototype.has);
  const _setAdd = _bindCall(Set.prototype.add);
  const _mapGet = _bindCall(Map.prototype.get);
  const _mapSet = _bindCall(Map.prototype.set);
  const _mapEntries = _bindCall(Map.prototype.entries);
  const _setValues = _bindCall(Set.prototype.values);
  const _symbolToString = _bindCall(Symbol.prototype.toString);

  const MAX_EMITTED_IMAGES = 16;
  const EXIT_SENTINEL = _Symbol('ftai.exec.exit');

  const emittedTexts = [];
  let emittedTextChars = 0;
  let emittedTextsTruncated = false;
  const emittedImages = [];
  const emittedImageSet = new _Set();

  function isVmError(value) {
    try {
      return value instanceof _Error;
    } catch {
      return false;
    }
  }

  function safeReadProp(obj, prop) {
    try {
      return obj[prop];
    } catch {
      return undefined;
    }
  }

  function safeToString(value) {
    if (typeof value === 'string') return value;
    if (typeof value === 'symbol') return _symbolToString(value);
    try {
      return _String(value);
    } catch {
      return '[Unserializable]';
    }
  }

  function truncateUtf16(str, maxLen) {
    if (str.length <= maxLen) return { text: str, truncated: false };
    let end = maxLen;
    if (end > 0) {
      const code = _stringCharCodeAt(str, end - 1);
      // 避免把 UTF-16 代理对从中间截断产生非法孤立代理码元
      if (code >= 0xd800 && code <= 0xdbff) {
        end -= 1;
      }
    }
    return { text: _stringSlice(str, 0, end), truncated: true };
  }

  function safeStringify(value, space) {
    const ancestors = [];
    const origAncestors = [];
    return _jsonStringify(
      value,
      function (_key, val) {
        if (typeof val === 'bigint') return safeToString(val);
        if (typeof val === 'object' && val !== null) {
          while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) {
            _arrayPop(ancestors);
            _arrayPop(origAncestors);
          }
          for (let i = 0; i < origAncestors.length; i++) {
            if (origAncestors[i] === val) return '[Circular]';
          }
          let out = val;
          if (isVmError(val)) {
            out = _objectCreate(null);
            out.name = safeReadProp(val, 'name');
            out.message = safeReadProp(val, 'message');
            out.stack = safeReadProp(val, 'stack');
          } else if (val instanceof _Map) {
            out = _objectFromEntries(_mapEntries(val));
          } else if (val instanceof _Set) {
            out = _arrayFrom(_setValues(val));
          }
          _arrayPush(ancestors, out);
          _arrayPush(origAncestors, val);
          return out;
        }
        return val;
      },
      space
    );
  }

  function formatPart(part) {
    if (typeof part === 'string') return part;
    if (part === undefined) return 'undefined';
    if (part === null) return 'null';
    if (typeof part === 'bigint') return safeToString(part);
    if (typeof part === 'symbol') return _symbolToString(part);
    if (isVmError(part)) {
      const stack = safeReadProp(part, 'stack');
      if (typeof stack === 'string' && stack.length > 0) return stack;
      const name = safeReadProp(part, 'name');
      const message = safeReadProp(part, 'message');
      return safeToString(name || 'Error') + ': ' + safeToString(message || '');
    }
    try {
      const json = safeStringify(part, 0);
      return typeof json === 'string' ? json : safeToString(part);
    } catch {
      return safeToString(part);
    }
  }

  function formatDisplayValue(value) {
    if (typeof value === 'string') return value;
    if (value === undefined) return 'undefined';
    if (value === null) return 'null';
    try {
      const json = safeStringify(value, 2);
      return typeof json === 'string' ? json : safeToString(value);
    } catch {
      return safeToString(value);
    }
  }

  function emitLog(level, items) {
    const parts = [];
    for (let i = 0; i < items.length; i++) {
      _arrayPush(parts, formatPart(items[i]));
    }
    const line = _arrayJoin(parts, ' ');
    hostLog(level, typeof line === 'string' ? line : safeToString(line));
  }

  // 对齐 Codex text(value)：追加输出文本块，可多次调用，非字符串自动 JSON 序列化。
  function text(value) {
    if (emittedTextsTruncated) return;
    const raw = formatDisplayValue(value);
    const sepLen = emittedTexts.length > 0 ? 1 : 0;
    const remaining = maxOutputChars - emittedTextChars - sepLen;
    if (remaining <= 0) {
      emittedTextsTruncated = true;
      return;
    }
    const bounded = truncateUtf16(raw, remaining);
    if (bounded.text.length > 0 || emittedTexts.length === 0) {
      _arrayPush(emittedTexts, bounded.text);
      emittedTextChars += sepLen + bounded.text.length;
    }
    if (bounded.truncated) {
      emittedTextsTruncated = true;
    }
  }

  function recordImageId(id) {
    if (typeof id !== 'string') return false;
    const trimmed = _stringTrim(id);
    if (trimmed.length === 0) return false;
    if (_setHas(emittedImageSet, trimmed)) return true;
    if (emittedImages.length >= MAX_EMITTED_IMAGES) {
      throw new _Error('Maximum forwarded image limit (' + MAX_EMITTED_IMAGES + ') exceeded');
    }
    _setAdd(emittedImageSet, trimmed);
    _arrayPush(emittedImages, trimmed);
    return true;
  }

  // 对齐 Codex image(...)：把子工具返回的附件图片块透传给外层多模态模型。
  // 支持传入单个 content 块（image(res.content[0])）、整个子工具结果（image(res)）或 { attachmentId }。
  function image(input) {
    if (!input || typeof input !== 'object') {
      throw new _TypeError('image() expects a tool image block, tool result with content, or { attachmentId }');
    }
    const directId = safeReadProp(input, 'attachmentId');
    if (typeof directId === 'string' && recordImageId(directId)) {
      return;
    }
    const attachment = safeReadProp(input, 'attachment');
    if (attachment && typeof attachment === 'object') {
      const nestedId = safeReadProp(attachment, 'attachmentId');
      if (typeof nestedId === 'string' && recordImageId(nestedId)) {
        return;
      }
    }
    const content = safeReadProp(input, 'content');
    if (_arrayIsArray(content)) {
      let found = 0;
      for (let i = 0; i < content.length; i++) {
        const block = content[i];
        if (!block || typeof block !== 'object') continue;
        if (safeReadProp(block, 'type') !== 'image') continue;
        const blockAttachment = safeReadProp(block, 'attachment');
        const id = blockAttachment && typeof blockAttachment === 'object'
          ? safeReadProp(blockAttachment, 'attachmentId')
          : safeReadProp(block, 'attachmentId');
        if (typeof id === 'string' && recordImageId(id)) {
          found += 1;
        }
      }
      if (found > 0) return;
    }
    throw new _TypeError('image() could not find an image attachmentId in the provided value');
  }

  // 对齐 Codex exit()：立即以成功态结束当前脚本执行；可选附带一个返回值。
  function exit(value) {
    const signal = _objectCreate(null);
    signal[EXIT_SENTINEL] = true;
    signal.hasValue = arguments.length > 0 && value !== undefined;
    signal.value = value;
    throw signal;
  }

  function rpc(request) {
    const reqJson = _jsonStringify(request);
    return new _Promise(function (resolve, reject) {
      hostSend(reqJson, function (replyJson) {
        let parsed;
        try {
          parsed = _jsonParse(replyJson);
        } catch (err) {
          reject(new _Error('Invalid host RPC reply: ' + safeToString(err)));
          return;
        }
        const ok = parsed && typeof parsed === 'object' && _objectHasOwn(parsed, 'ok') && Boolean(parsed.ok);
        if (ok) {
          resolve(_objectHasOwn(parsed, 'result') ? parsed.result : undefined);
        } else {
          const rawError =
            parsed && typeof parsed === 'object' && _objectHasOwn(parsed, 'error')
              ? parsed.error
              : null;
          const message = rawError ? safeToString(rawError) : 'Host RPC failed';
          const err = new _Error(message);
          if (parsed && typeof parsed === 'object' && _objectHasOwn(parsed, 'code') && parsed.code) {
            _objectDefineProperty(err, 'code', {
              value: safeToString(parsed.code),
              writable: true,
              enumerable: true,
              configurable: true,
            });
          }
          reject(err);
        }
      });
    });
  }

  // 解析预载的工具目录（ALL_TOOLS）并建立归一化标识符 -> 原始工具名映射（例如 my_tool -> my-tool）。
  const rawTools = _jsonParse(rawToolsJson);
  const identToRealName = new _Map();
  const allToolsList = [];
  if (_arrayIsArray(rawTools)) {
    for (let i = 0; i < rawTools.length; i++) {
      const entry = rawTools[i];
      if (!entry || typeof entry !== 'object') continue;
      const ident = typeof entry.name === 'string' ? entry.name : '';
      const realName = typeof entry.toolName === 'string' && entry.toolName ? entry.toolName : ident;
      if (ident && realName && !_mapGet(identToRealName, ident)) {
        _mapSet(identToRealName, ident, realName);
      }
      const frozen = _objectCreate(null);
      frozen.name = ident;
      frozen.toolName = realName;
      frozen.description = typeof entry.description === 'string' ? entry.description : '';
      frozen.signature = typeof entry.signature === 'string' ? entry.signature : '';
      _objectFreeze(frozen);
      _arrayPush(allToolsList, frozen);
    }
  }
  const ALL_TOOLS = _objectFreeze(allToolsList);

  function resolveToolName(name) {
    const mapped = _mapGet(identToRealName, name);
    return typeof mapped === 'string' && mapped.length > 0 ? mapped : name;
  }

  function callTool(name, input) {
    if (typeof name !== 'string' || _stringTrim(name).length === 0) {
      return _PromiseReject(new _TypeError('Tool name must be a non-empty string'));
    }
    if (input !== undefined && (typeof input !== 'object' || input === null || _arrayIsArray(input))) {
      return _PromiseReject(new _TypeError('Tool arguments for "' + name + '" must be a JSON object'));
    }
    let serializedArgs;
    try {
      serializedArgs = _jsonStringify(input === undefined ? {} : input);
    } catch (err) {
      return _PromiseReject(new _TypeError('Tool arguments for "' + name + '" must be JSON-serializable: ' + safeToString(err)));
    }
    if (typeof serializedArgs !== 'string') {
      return _PromiseReject(new _TypeError('Tool arguments for "' + name + '" must be JSON-serializable'));
    }
    const req = _objectCreate(null);
    req.op = 'tool_call';
    req.name = resolveToolName(name);
    req.arguments = serializedArgs;
    return rpc(req);
  }

  function listTools() {
    const req = _objectCreate(null);
    req.op = 'list_tools';
    return rpc(req);
  }

  function stateGet(key) {
    if (typeof key !== 'string' || _stringTrim(key).length === 0) {
      return _PromiseReject(new _TypeError('State key must be a non-empty string'));
    }
    const req = _objectCreate(null);
    req.op = 'state_op';
    req.action = 'get';
    req.key = key;
    return rpc(req).then(function (res) {
      if (res && typeof res === 'object' && _objectHasOwn(res, 'found') && res.found) {
        return _objectHasOwn(res, 'value') ? res.value : undefined;
      }
      return undefined;
    });
  }

  function stateSet(key, value) {
    if (typeof key !== 'string' || _stringTrim(key).length === 0) {
      return _PromiseReject(new _TypeError('State key must be a non-empty string'));
    }
    if (value === undefined) {
      return _PromiseReject(new _TypeError('State value for "' + key + '" cannot be undefined; use state.delete(key) instead'));
    }
    let serialized;
    try {
      serialized = _jsonStringify(value);
    } catch (err) {
      return _PromiseReject(new _TypeError('State value for "' + key + '" must be JSON-serializable: ' + safeToString(err)));
    }
    if (typeof serialized !== 'string') {
      return _PromiseReject(new _TypeError('State value for "' + key + '" must be JSON-serializable'));
    }
    const req = _objectCreate(null);
    req.op = 'state_op';
    req.action = 'set';
    req.key = key;
    req.value_json = serialized;
    return rpc(req);
  }

  function stateDelete(key) {
    if (typeof key !== 'string' || _stringTrim(key).length === 0) {
      return _PromiseReject(new _TypeError('State key must be a non-empty string'));
    }
    const req = _objectCreate(null);
    req.op = 'state_op';
    req.action = 'delete';
    req.key = key;
    return rpc(req);
  }

  function stateKeys() {
    const req = _objectCreate(null);
    req.op = 'state_op';
    req.action = 'keys';
    return rpc(req);
  }

  function stateClear() {
    const req = _objectCreate(null);
    req.op = 'state_op';
    req.action = 'clear';
    return rpc(req);
  }

  // 对齐 Codex store(key, value) / load(key) 顶层状态原语；传入 undefined 时删除该键。
  function store(key, value) {
    if (value === undefined) {
      return stateDelete(key);
    }
    return stateSet(key, value);
  }

  function load(key) {
    return stateGet(key);
  }

  const stateApi = _objectCreate(null);
  stateApi.get = stateGet;
  stateApi.set = stateSet;
  stateApi.delete = stateDelete;
  stateApi.keys = stateKeys;
  stateApi.clear = stateClear;
  _objectFreeze(stateApi);

  async function parallel(tasks, options) {
    const list = _arrayFrom(tasks || []);
    if (list.length === 0) return [];
    const requested = options && typeof options.concurrency === 'number' && _numberIsFinite(options.concurrency)
      ? _mathFloor(options.concurrency)
      : defaultMaxParallel;
    const limit = _mathMax(1, _mathMin(defaultMaxParallel, requested));
    const results = new _Array(list.length);
    let cursor = 0;
    let failed = false;

    async function worker() {
      while (!failed) {
        const index = cursor++;
        if (index >= list.length) return;
        const item = list[index];
        try {
          const value = typeof item === 'function' ? await item() : await item;
          results[index] = value;
        } catch (err) {
          failed = true;
          throw err;
        }
      }
    }

    const workers = [];
    const count = _mathMin(limit, list.length);
    for (let i = 0; i < count; i++) {
      _arrayPush(workers, worker());
    }
    await _PromiseAll(workers);
    return results;
  }

  // 对齐 Codex settled.js：按完成顺序流式产出 Promise 结算结果。
  function as_settled(promises) {
    let ready = [];
    let pending = 0;
    let wake;
    let closed = false;

    function settle(result) {
      pending--;
      if (closed) return;
      _arrayPush(ready, result);
      if (wake) {
        const resolve = wake;
        wake = undefined;
        resolve();
      }
    }

    const keyed = promises instanceof _Map;
    let position = 0;
    try {
      for (const entry of promises) {
        const pair = keyed ? entry : [position++, entry];
        const index = pair[0];
        const promise = pair[1];
        pending++;
        _PromiseResolve(promise).then(
          function (value) { settle({ index: index, status: 'fulfilled', value: value }); },
          function (reason) { settle({ index: index, status: 'rejected', reason: reason }); }
        );
      }
    } catch (error) {
      closed = true;
      throw error;
    }

    return (async function* () {
      try {
        while (pending > 0 || ready.length > 0) {
          if (ready.length === 0) {
            await new _Promise(function (resolve) {
              wake = resolve;
            });
          }
          const batch = ready;
          ready = [];
          yield* batch;
        }
      } finally {
        closed = true;
        ready = [];
      }
    })();
  }

  async function stream_settled(promises, emit) {
    if (typeof emit !== 'function') {
      throw new _TypeError('stream_settled requires a callback');
    }
    for await (const result of as_settled(promises)) {
      await emit(result);
    }
  }

  // 忽略 Symbol、Promise 协议与原型元数据属性，避免 Proxy 被 JS 当作 thenable 死锁或误触发工具调用。
  const IGNORED_PROPS = new _Set([
    'then',
    'catch',
    'finally',
    'toJSON',
    'valueOf',
    'toString',
    'inspect',
    'constructor',
    'prototype',
    '__proto__',
    'hasOwnProperty',
  ]);
  const tools = new _Proxy(_objectCreate(null), {
    get(_target, prop) {
      if (typeof prop === 'symbol' || _setHas(IGNORED_PROPS, prop)) {
        return undefined;
      }
      return function (input) {
        return callTool(safeToString(prop), input);
      };
    },
  });

  const consoleApi = _objectFreeze({
    log: function () { emitLog('log', arguments); },
    info: function () { emitLog('info', arguments); },
    warn: function () { emitLog('warn', arguments); },
    error: function () { emitLog('error', arguments); },
    debug: function () { emitLog('debug', arguments); },
  });

  globalThis.tools = tools;
  globalThis.ALL_TOOLS = ALL_TOOLS;
  globalThis.text = text;
  globalThis.image = image;
  globalThis.store = store;
  globalThis.load = load;
  globalThis.exit = exit;
  globalThis.asSettled = as_settled;
  globalThis.streamSettled = stream_settled;
  globalThis.as_settled = as_settled;
  globalThis.stream_settled = stream_settled;
  globalThis.callTool = callTool;
  globalThis.parallel = parallel;
  globalThis.listTools = listTools;
  globalThis.state = stateApi;
  globalThis.console = consoleApi;
  globalThis.args = _jsonParse(rawArgsJson);
  globalThis.setTimeout = function (fn, ms) {
    if (typeof fn !== 'function') throw new _TypeError('setTimeout callback must be a function');
    const delay = typeof ms === 'number' && _numberIsFinite(ms) ? ms : 0;
    return hostSetTimeout(fn, delay);
  };
  globalThis.clearTimeout = function (id) {
    let numeric;
    try {
      numeric = _Number(id);
    } catch {
      return;
    }
    if (_numberIsFinite(numeric)) {
      hostClearTimeout(numeric);
    }
  };

  return _objectFreeze({
    makeError: function (message) {
      return new _Error(typeof message === 'string' ? message : 'Error');
    },
    isExitSignal: function (err) {
      return Boolean(err && typeof err === 'object' && err[EXIT_SENTINEL] === true);
    },
    exitValue: function (err) {
      return err && typeof err === 'object' && err.hasValue ? err.value : undefined;
    },
    collectEmitted: function () {
      const out = _objectCreate(null);
      out.text = _arrayJoin(emittedTexts, '\\n');
      out.textTruncated = emittedTextsTruncated;
      out.images = emittedImages;
      return _jsonStringify(out);
    },
    formatResult: function (value) {
      const out = _objectCreate(null);
      if (value === undefined) {
        out.hasValue = false;
        out.valueText = '';
        out.valueTruncated = false;
        return _jsonStringify(out);
      }
      let rawText;
      if (typeof value === 'string') {
        rawText = value;
      } else {
        try {
          const rendered = safeStringify(value, 2);
          rawText = typeof rendered === 'string' ? rendered : safeToString(value);
        } catch {
          rawText = safeToString(value);
        }
      }
      const bounded = truncateUtf16(rawText, maxOutputChars);
      out.hasValue = true;
      out.valueText = bounded.text;
      out.valueTruncated = bounded.truncated;
      return _jsonStringify(out);
    },
    formatError: function (err) {
      const out = _objectCreate(null);
      if (isVmError(err)) {
        const rawName = safeReadProp(err, 'name');
        const rawMessage = safeReadProp(err, 'message');
        const rawCode = safeReadProp(err, 'code');
        const msgSource = rawMessage !== undefined && rawMessage !== '' ? rawMessage : err;
        out.name = truncateUtf16(safeToString(rawName || 'Error'), 256).text;
        out.message = truncateUtf16(safeToString(msgSource), maxOutputChars).text;
        out.code = typeof rawCode === 'string' ? truncateUtf16(rawCode, 256).text : null;
        return _jsonStringify(out);
      }
      out.name = 'Error';
      out.message = truncateUtf16(formatPart(err), maxOutputChars).text;
      out.code = null;
      return _jsonStringify(out);
    },
  });
})
`;

// 进程启动时即预编译引导脚本，供预热待命的 worker 在收到 run 帧后零编译开销直接进入执行。
const BOOTSTRAP_SCRIPT = new vm.Script(VM_BOOTSTRAP, { filename: 'ftai-bootstrap.js' });

async function runCode(msg) {
  if (typeof stripTypeScriptTypes !== 'function') {
    finish({
      ok: false,
      error: {
        kind: 'runtime',
        name: 'RuntimeError',
        message: 'Node runtime does not support stripTypeScriptTypes (requires Node >= 22.13)',
      },
    });
    return;
  }

  maxLogChars = typeof msg.maxLogChars === 'number' && msg.maxLogChars > 0 ? msg.maxLogChars : 32000;
  const maxOutputChars =
    typeof msg.maxOutputChars === 'number' && msg.maxOutputChars > 0 ? msg.maxOutputChars : 64000;
  activeMaxOutputChars = maxOutputChars;
  const maxParallel = typeof msg.maxParallel === 'number' && msg.maxParallel > 0 ? msg.maxParallel : 10;
  const argsJson = JSON.stringify(msg.args && typeof msg.args === 'object' ? msg.args : {});
  const toolsJson = JSON.stringify(Array.isArray(msg.tools) ? msg.tools : []);

  const wrappedSource = `(async function __ftaiExec() { 'use strict';\n${msg.code}\n})()`;
  let compiledJs;
  try {
    // 优先使用 mode: 'strip'（Node 24 与 Node 26+ 均支持）；遇到 enum 等非可擦除语法时，
    // 若当前运行时（如 Electron 内置 Node 24）支持 mode: 'transform' 则自动回退转换。
    try {
      compiledJs = stripTypeScriptTypes(wrappedSource, { mode: 'strip' });
    } catch (stripErr) {
      try {
        compiledJs = stripTypeScriptTypes(wrappedSource, { mode: 'transform' });
      } catch (transformErr) {
        if (transformErr && transformErr.code === 'ERR_INVALID_ARG_VALUE') {
          throw stripErr;
        }
        throw transformErr;
      }
    }
  } catch (err) {
    finish({
      ok: false,
      error: {
        kind: 'syntax',
        name: truncateHostUtf16((err && typeof err.name === 'string' && err.name) || 'SyntaxError', 256),
        message: truncateHostUtf16(
          (err && typeof err.message === 'string' && err.message) || hostSafeToString(err),
          maxOutputChars
        ),
      },
    });
    return;
  }

  // 所有宿主桥接回调严格校验原始类型并吞掉宿主异常，绝不把宿主 realm 的 Error 或 Object 泄漏进 VM。
  const hostLog = (level, text) => {
    try {
      if (typeof level !== 'string' || typeof text !== 'string') return;
      appendLog(level, text);
    } catch {}
  };

  const hostSend = (reqJson, onReply) => {
    try {
      if (typeof onReply !== 'function') return;
      if (finished) {
        try {
          onReply(JSON.stringify({ ok: false, error: 'worker already finished' }));
        } catch {}
        return;
      }
      if (typeof reqJson !== 'string') {
        try {
          onReply(JSON.stringify({ ok: false, error: 'invalid request JSON' }));
        } catch {}
        return;
      }
      let req;
      try {
        req = JSON.parse(reqJson);
      } catch (err) {
        try {
          onReply(JSON.stringify({ ok: false, error: 'invalid request JSON: ' + String(err) }));
        } catch {}
        return;
      }
      const id = nextRpcId++;
      pendingReplies.set(id, onReply);
      if (req && req.op === 'list_tools') {
        writeMessage({ type: 'list_tools', id });
      } else if (req && req.op === 'tool_call') {
        writeMessage({
          type: 'tool_call',
          id,
          name: typeof req.name === 'string' ? req.name : '',
          arguments: typeof req.arguments === 'string' ? req.arguments : '{}',
        });
      } else if (req && req.op === 'state_op') {
        const action = typeof req.action === 'string' ? req.action : '';
        if (action === 'get' || action === 'delete') {
          writeMessage({
            type: 'state_op',
            id,
            action,
            key: typeof req.key === 'string' ? req.key : '',
          });
        } else if (action === 'set') {
          writeMessage({
            type: 'state_op',
            id,
            action,
            key: typeof req.key === 'string' ? req.key : '',
            value_json: typeof req.value_json === 'string' ? req.value_json : 'null',
          });
        } else if (action === 'keys' || action === 'clear') {
          writeMessage({
            type: 'state_op',
            id,
            action,
          });
        } else {
          pendingReplies.delete(id);
          try {
            onReply(JSON.stringify({ ok: false, error: 'unknown state action' }));
          } catch {}
        }
      } else {
        pendingReplies.delete(id);
        try {
          onReply(JSON.stringify({ ok: false, error: 'unknown RPC op' }));
        } catch {}
      }
    } catch {}
  };

  const hostSetTimeout = (cb, ms) => {
    try {
      if (typeof cb !== 'function') return 0;
      const clamped =
        typeof ms === 'number' && Number.isFinite(ms)
          ? Math.max(0, Math.min(60000, Math.floor(ms)))
          : 0;
      const id = nextTimerId++;
      const handle = setTimeout(() => {
        activeTimers.delete(id);
        try {
          cb();
        } catch {}
      }, clamped);
      activeTimers.set(id, handle);
      return id;
    } catch {
      return 0;
    }
  };

  const hostClearTimeout = (id) => {
    try {
      if (typeof id !== 'number' || !Number.isFinite(id)) return;
      const handle = activeTimers.get(id);
      if (handle !== undefined) {
        clearTimeout(handle);
        activeTimers.delete(id);
      }
    } catch {}
  };

  // 使用 DONT_CONTEXTIFY 构造纯净 VM 全局对象，彻底切断 globalThis.constructor 指向宿主 Object 的通道。
  const sandboxTarget =
    vm.constants && vm.constants.DONT_CONTEXTIFY !== undefined
      ? vm.constants.DONT_CONTEXTIFY
      : Object.create(null);
  const context = vm.createContext(sandboxTarget, {
    name: 'ftai-exec',
    codeGeneration: { strings: false, wasm: false },
  });

  const initBootstrap = BOOTSTRAP_SCRIPT.runInContext(context);
  const helpers = initBootstrap(
    hostSend,
    hostLog,
    hostSetTimeout,
    hostClearTimeout,
    argsJson,
    toolsJson,
    maxParallel,
    maxOutputChars
  );
  activeHelpers = helpers;

  let script;
  try {
    script = new vm.Script(compiledJs, {
      filename: 'exec.ts',
      lineOffset: -1,
      importModuleDynamically: () => {
        throw helpers.makeError(
          'Dynamic import() is disabled inside exec; use tools.* instead.'
        );
      },
    });
  } catch (err) {
    finish({
      ok: false,
      error: {
        kind: 'syntax',
        name: truncateHostUtf16((err && typeof err.name === 'string' && err.name) || 'SyntaxError', 256),
        message: truncateHostUtf16(
          (err && typeof err.message === 'string' && err.message) || hostSafeToString(err),
          maxOutputChars
        ),
      },
    });
    return;
  }

  function finishWithSuccess(resultValue) {
    const formatted = JSON.parse(helpers.formatResult(resultValue));
    const emitted = JSON.parse(helpers.collectEmitted());
    const rawValueText =
      formatted && typeof formatted === 'object' && typeof formatted.valueText === 'string'
        ? formatted.valueText
        : '';
    const clampedValueText = truncateHostUtf16(rawValueText, maxOutputChars);
    const rawEmittedText =
      emitted && typeof emitted === 'object' && typeof emitted.text === 'string' ? emitted.text : '';
    const clampedEmittedText = truncateHostUtf16(rawEmittedText, maxOutputChars);
    const images =
      emitted && typeof emitted === 'object' && Array.isArray(emitted.images)
        ? emitted.images.filter((id) => typeof id === 'string' && id.length > 0)
        : [];
    finish({
      ok: true,
      hasValue: Boolean(formatted && typeof formatted === 'object' && formatted.hasValue),
      valueText: clampedValueText,
      valueTruncated: Boolean(
        (formatted && typeof formatted === 'object' && formatted.valueTruncated) ||
          clampedValueText.length < rawValueText.length
      ),
      emittedText: clampedEmittedText,
      emittedTextTruncated: Boolean(
        (emitted && typeof emitted === 'object' && emitted.textTruncated) ||
          clampedEmittedText.length < rawEmittedText.length
      ),
      images,
    });
  }

  try {
    const result = await script.runInContext(context);
    finishWithSuccess(result);
  } catch (err) {
    if (helpers.isExitSignal(err)) {
      finishWithSuccess(helpers.exitValue(err));
      return;
    }
    const formatted = formatRuntimeError(err, 'Error');
    finish({
      ok: false,
      error: {
        kind: 'runtime',
        name: formatted.name,
        message: formatted.message,
        code: formatted.code,
      },
    });
  }
}

process.on('uncaughtException', (err) => {
  const formatted = formatRuntimeError(err, 'Error');
  finish({
    ok: false,
    error: {
      kind: 'runtime',
      name: formatted.name,
      message: formatted.message,
      code: formatted.code,
    },
  });
});

process.on('unhandledRejection', (reason) => {
  const formatted = formatRuntimeError(reason, 'UnhandledRejection');
  finish({
    ok: false,
    error: {
      kind: 'runtime',
      name: formatted.name,
      message: formatted.message,
      code: formatted.code,
    },
  });
});

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let started = false;

rl.on('line', (line) => {
  if (!line) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (!started && msg.type === 'run') {
    started = true;
    void runCode(msg);
  } else if (msg.type === 'reply') {
    const cb = pendingReplies.get(msg.id);
    if (cb) {
      pendingReplies.delete(msg.id);
      try {
        cb(JSON.stringify(msg));
      } catch {}
    }
  }
});

rl.on('close', () => {
  if (!finished) {
    clearAllTimers();
    process.exit(0);
  }
});
