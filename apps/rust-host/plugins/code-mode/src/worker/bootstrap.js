// 模型代码运行之前执行一次：装好脚本能用的全局函数，返回宿主一侧收结果用的几个函数。
// 宿主传进来的 hostSend 等只收发字符串与数字；内建函数先存一份，脚本之后改原型影响不到这里。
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
  // 高精度计时器，脚本用不着
  try { delete globalThis.performance; } catch {}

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
  const _stringToWellFormed = _bindCall(String.prototype.toWellFormed);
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

  // 截到 maxLen 个 UTF-16 单元。孤立的代理码元写不进 JSON 与 UTF-8，先换成替换字符
  function truncateUtf16(raw, maxLen) {
    const str = _stringToWellFormed(raw);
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
      const header = safeToString(safeReadProp(part, 'name') || 'Error') + ': ' + safeToString(safeReadProp(part, 'message') || '');
      const stack = safeReadProp(part, 'stack');
      // QuickJS 的 stack 只有调用位置，不带错误名与说明
      return typeof stack === 'string' && stack.length > 0 ? header + '\n' + stack : header;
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
    hostLog(level, _stringToWellFormed(typeof line === 'string' ? line : safeToString(line)));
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

  // 从字符串造代码的入口全部换成抛 EvalError。引擎里没有别的 realm 可逃，这层只是不留多余的能力。
  // 模型代码由宿主一侧直接编译，不走这些入口
  (function blockCodeGeneration() {
    const _EvalError = EvalError;
    const blocked = function () {
      throw new _EvalError('Code generation from strings disallowed for this context');
    };
    const lock = function (sample) {
      const prototype = Object.getPrototypeOf(sample);
      const constructor = function () { return blocked(); };
      _objectDefineProperty(constructor, 'prototype', { value: prototype });
      _objectDefineProperty(prototype, 'constructor', { value: constructor, writable: false, configurable: false });
      return constructor;
    };
    lock(async function () {});
    lock(function* () {});
    lock(async function* () {});
    _objectDefineProperty(globalThis, 'Function', { value: lock(function () {}), writable: false, configurable: false });
    _objectDefineProperty(globalThis, 'eval', { value: blocked, writable: false, configurable: false });
  })();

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
      out.text = _arrayJoin(emittedTexts, '\n');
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
