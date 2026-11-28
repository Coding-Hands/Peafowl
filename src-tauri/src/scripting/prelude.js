// Script API, evaluated before each user script (plan §6.5).
// Input arrives as the JSON string `__inputJson`; `__finish()` returns the
// output as JSON. The sandbox has no filesystem, process or network access.
"use strict";
(function () {
  const input = JSON.parse(globalThis.__inputJson);
  delete globalThis.__inputJson;
  const out = { tests: [], logs: [], vars: {}, request: null };
  const MAX_LOGS = 500;
  const MAX_LOG_CHARS = 10000;

  const fmt = (v) => {
    if (typeof v === "string") return v;
    if (v === undefined) return "undefined";
    if (typeof v === "function") return "[function]";
    try {
      const s = JSON.stringify(v);
      return s === undefined ? String(v) : s;
    } catch (e) {
      return String(v);
    }
  };

  // --- console ------------------------------------------------------------------
  const log = (level) => (...args) => {
    if (out.logs.length >= MAX_LOGS) return;
    out.logs.push({ level, text: args.map(fmt).join(" ").slice(0, MAX_LOG_CHARS) });
  };
  globalThis.console = { log: log("log"), info: log("info"), warn: log("warn"), error: log("error"), debug: log("debug") };

  // --- variables --------------------------------------------------------------------
  // Reads see every scope (the request's resolved view). Writes go to the
  // runtime scope, which has the highest precedence and lives in memory.
  const values = Object.assign({}, input.variables);
  const vars = {
    get: (name) => values[String(name)],
    has: (name) => Object.prototype.hasOwnProperty.call(values, String(name)),
    set: (name, value) => {
      const key = String(name);
      if (!key || /[{}]/.test(key)) throw new Error(`Invalid variable name: "${key}"`);
      const v = value === undefined || value === null ? "" : typeof value === "string" ? value : fmt(value);
      values[key] = v;
      out.vars[key] = v;
    },
    unset: (name) => {
      const key = String(name);
      delete values[key];
      out.vars[key] = null;
    },
    all: () => Object.assign({}, values),
    /** Substitutes {{variables}} in a string, as the app does when sending. */
    replace: (text) =>
      String(text).replace(/\{\{([^{}]*)\}\}/g, (whole, raw) => {
        const k = raw.trim();
        return Object.prototype.hasOwnProperty.call(values, k) ? values[k] : whole;
      }),
  };
  globalThis.vars = vars;

  // --- request ------------------------------------------------------------------------
  const request = input.request;
  const findHeader = (name) => request.headers.findIndex((h) => h.enabled !== false && h.key.toLowerCase() === String(name).toLowerCase());
  globalThis.req = {
    get method() {
      return request.method;
    },
    set method(v) {
      request.method = String(v).toUpperCase();
    },
    get url() {
      return request.url;
    },
    set url(v) {
      request.url = String(v);
    },
    get headers() {
      const h = {};
      for (const x of request.headers) if (x.enabled !== false) h[x.key.toLowerCase()] = x.value;
      return h;
    },
    getHeader: (name) => {
      const i = findHeader(name);
      return i === -1 ? undefined : request.headers[i].value;
    },
    setHeader: (name, value) => {
      const i = findHeader(name);
      if (i === -1) request.headers.push({ key: String(name), value: String(value) });
      else request.headers[i].value = String(value);
    },
    removeHeader: (name) => {
      request.headers = request.headers.filter((h) => h.key.toLowerCase() !== String(name).toLowerCase());
    },
    get body() {
      return request.body;
    },
    set body(v) {
      if (request.body === null) throw new Error("Only JSON, XML and text bodies can be changed from a script.");
      request.body = typeof v === "string" ? v : JSON.stringify(v, null, 2);
    },
    get name() {
      return input.info.requestName;
    },
    // Bruno-style accessors.
    getMethod: () => request.method,
    getUrl: () => request.url,
    setUrl: (u) => {
      request.url = String(u);
    },
    getBody: () => request.body,
    setMethod: (m) => {
      request.method = String(m).toUpperCase();
    },
    getHeaders: () => globalThis.req.headers,
    setBody: (v) => {
      globalThis.req.body = v;
    },
  };

  // --- response ------------------------------------------------------------------------
  let res;
  if (input.response) {
    const r = input.response;
    const headers = {};
    for (const h of r.headers) {
      const k = h.name.toLowerCase();
      headers[k] = headers[k] === undefined ? h.value : `${headers[k]}, ${h.value}`;
    }
    const json = () => {
      if (r.body === null) throw new Error("The response body isn't text.");
      return JSON.parse(r.body);
    };
    res = {
      status: r.status,
      statusText: r.statusText,
      headers,
      body: r.body,
      time: r.timeMs,
      size: r.size,
      json,
      text: () => r.body,
      getHeader: (name) => headers[String(name).toLowerCase()],
      getStatus: () => r.status,
      getHeaders: () => Object.assign({}, headers),
      getResponseTime: () => r.timeMs,
      // Parsed JSON when possible, else the text (Bruno-style).
      getBody: () => {
        try {
          return json();
        } catch (e) {
          return r.body;
        }
      },
    };
  }
  globalThis.res = res;

  // --- assertions (chai-style subset) ----------------------------------------------------
  class AssertionError extends Error {
    constructor(message) {
      super(message);
      this.name = "AssertionError";
    }
  }

  const typeName = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);

  function deepEqual(a, b) {
    if (Object.is(a, b)) return true;
    if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
  }

  const show = (v) => (typeof v === "string" ? JSON.stringify(v) : fmt(v));

  class Assertion {
    constructor(value, negate, deep) {
      this.value = value;
      this.negate = !!negate;
      this.isDeep = !!deep;
    }
    check(ok, message, negatedMessage) {
      if (this.negate ? ok : !ok) throw new AssertionError(this.negate ? negatedMessage : message);
      return this;
    }
    // Language chains.
    get to() { return this; }
    get be() { return this; }
    get been() { return this; }
    get is() { return this; }
    get that() { return this; }
    get which() { return this; }
    get and() { return this; }
    get has() { return this; }
    get have() { return this; }
    get with() { return this; }
    get at() { return this; }
    get of() { return this; }
    get does() { return this; }
    get not() { return new Assertion(this.value, !this.negate, this.isDeep); }
    get deep() { return new Assertion(this.value, this.negate, true); }

    equal(expected) {
      const ok = this.isDeep ? deepEqual(this.value, expected) : Object.is(this.value, expected);
      return this.check(ok, `expected ${show(this.value)} to equal ${show(expected)}`, `expected ${show(this.value)} not to equal ${show(expected)}`);
    }
    equals(e) { return this.equal(e); }
    eq(e) { return this.equal(e); }
    eql(expected) {
      return this.check(deepEqual(this.value, expected), `expected ${show(this.value)} to deeply equal ${show(expected)}`, `expected ${show(this.value)} not to deeply equal ${show(expected)}`);
    }

    get ok() { return this.check(!!this.value, `expected ${show(this.value)} to be truthy`, `expected ${show(this.value)} to be falsy`); }
    get true() { return this.check(this.value === true, `expected ${show(this.value)} to be true`, "expected value not to be true"); }
    get false() { return this.check(this.value === false, `expected ${show(this.value)} to be false`, "expected value not to be false"); }
    get null() { return this.check(this.value === null, `expected ${show(this.value)} to be null`, "expected value not to be null"); }
    get undefined() { return this.check(this.value === undefined, `expected ${show(this.value)} to be undefined`, "expected value not to be undefined"); }
    get exist() { return this.check(this.value !== null && this.value !== undefined, "expected value to exist", `expected ${show(this.value)} not to exist`); }
    get empty() {
      const v = this.value;
      const isEmpty = typeof v === "string" || Array.isArray(v) ? v.length === 0 : v && typeof v === "object" ? Object.keys(v).length === 0 : false;
      return this.check(isEmpty, `expected ${show(v)} to be empty`, `expected ${show(v)} not to be empty`);
    }

    a(type) {
      const t = String(type).toLowerCase();
      return this.check(typeName(this.value) === t, `expected ${show(this.value)} to be a ${t}`, `expected ${show(this.value)} not to be a ${t}`);
    }
    an(type) { return this.a(type); }

    include(item) {
      const v = this.value;
      let ok = false;
      if (typeof v === "string") ok = v.includes(item);
      else if (Array.isArray(v)) ok = v.some((x) => deepEqual(x, item));
      else if (v && typeof v === "object" && item && typeof item === "object") ok = Object.keys(item).every((k) => deepEqual(v[k], item[k]));
      return this.check(ok, `expected ${show(v)} to include ${show(item)}`, `expected ${show(v)} not to include ${show(item)}`);
    }
    includes(i) { return this.include(i); }
    contain(i) { return this.include(i); }
    contains(i) { return this.include(i); }

    property(name, ...rest) {
      const v = this.value;
      const has = v !== null && v !== undefined && Object.prototype.hasOwnProperty.call(Object(v), name);
      if (rest.length === 0) return this.check(has, `expected ${show(v)} to have property "${name}"`, `expected ${show(v)} not to have property "${name}"`);
      const ok = has && deepEqual(v[name], rest[0]);
      return this.check(ok, `expected property "${name}" to be ${show(rest[0])} but got ${show(has ? v[name] : undefined)}`, `expected property "${name}" not to be ${show(rest[0])}`);
    }
    keys(...names) {
      const list = names.length === 1 && Array.isArray(names[0]) ? names[0] : names;
      const v = this.value || {};
      return this.check(list.every((k) => Object.prototype.hasOwnProperty.call(v, k)), `expected ${show(v)} to have keys ${show(list)}`, `expected ${show(v)} not to have keys ${show(list)}`);
    }
    lengthOf(n) {
      const len = this.value == null ? undefined : this.value.length;
      return this.check(len === n, `expected length ${n} but got ${len}`, `expected length not to be ${n}`);
    }
    length(n) { return this.lengthOf(n); }

    above(n) { return this.check(this.value > n, `expected ${show(this.value)} to be above ${n}`, `expected ${show(this.value)} to be at most ${n}`); }
    gt(n) { return this.above(n); }
    greaterThan(n) { return this.above(n); }
    below(n) { return this.check(this.value < n, `expected ${show(this.value)} to be below ${n}`, `expected ${show(this.value)} to be at least ${n}`); }
    lt(n) { return this.below(n); }
    lessThan(n) { return this.below(n); }
    least(n) { return this.check(this.value >= n, `expected ${show(this.value)} to be at least ${n}`, `expected ${show(this.value)} to be below ${n}`); }
    gte(n) { return this.least(n); }
    most(n) { return this.check(this.value <= n, `expected ${show(this.value)} to be at most ${n}`, `expected ${show(this.value)} to be above ${n}`); }
    lte(n) { return this.most(n); }
    within(lo, hi) { return this.check(this.value >= lo && this.value <= hi, `expected ${show(this.value)} to be within ${lo}..${hi}`, `expected ${show(this.value)} not to be within ${lo}..${hi}`); }

    match(re) { return this.check(re.test(String(this.value)), `expected ${show(this.value)} to match ${re}`, `expected ${show(this.value)} not to match ${re}`); }
    matches(re) { return this.match(re); }
    string(s) { return this.check(String(this.value).includes(s), `expected ${show(this.value)} to contain ${show(s)}`, `expected ${show(this.value)} not to contain ${show(s)}`); }
    oneOf(list) { return this.check(list.some((x) => deepEqual(x, this.value)), `expected ${show(this.value)} to be one of ${show(list)}`, `expected ${show(this.value)} not to be one of ${show(list)}`); }

    // Response helpers: expect(res).to.have.status(200), .header("content-type").
    status(code) {
      const v = this.value;
      const actual = v && typeof v === "object" ? (typeof v.status === "number" ? v.status : v.code) : v;
      return this.check(actual === code, `expected status ${code} but got ${actual}`, `expected status not to be ${code}`);
    }
    header(name, value) {
      const v = this.value || {};
      const get = typeof v.getHeader === "function" ? (n) => v.getHeader(n) : v.headers && typeof v.headers.get === "function" ? (n) => v.headers.get(n) : (n) => (v.headers || {})[String(n).toLowerCase()];
      const actual = get(name);
      if (value === undefined) return this.check(actual !== undefined, `expected header "${name}"`, `expected no header "${name}"`);
      return this.check(actual === value, `expected header "${name}" to be ${show(value)} but got ${show(actual)}`, `expected header "${name}" not to be ${show(value)}`);
    }
  }

  const expect = (value) => new Assertion(value, false, false);
  expect.fail = (message) => {
    throw new AssertionError(message || "expect.fail()");
  };
  globalThis.expect = expect;
  globalThis.assert = (cond, message) => {
    if (!cond) throw new AssertionError(message || "assertion failed");
  };

  // --- tests ------------------------------------------------------------------------------
  globalThis.test = (name, fn) => {
    const entry = { name: String(name), passed: true, error: null };
    try {
      const result = typeof fn === "function" ? fn() : undefined;
      if (result && typeof result.then === "function") throw new Error("Async test functions aren't supported; scripts run synchronously.");
    } catch (e) {
      entry.passed = false;
      entry.error = e && e.message ? String(e.message) : String(e);
    }
    out.tests.push(entry);
  };

  // --- utilities ----------------------------------------------------------------------------
  const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const utf8 = (s) => unescape(encodeURIComponent(s));
  globalThis.btoa = (s) => {
    const str = String(s);
    let outStr = "";
    for (let i = 0; i < str.length; i += 3) {
      const a = str.charCodeAt(i), b = str.charCodeAt(i + 1), c = str.charCodeAt(i + 2);
      if (a > 255 || b > 255 || c > 255) throw new Error("btoa: characters outside Latin-1");
      const n = (a << 16) | ((b || 0) << 8) | (c || 0);
      outStr += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + (isNaN(b) ? "=" : B64[(n >> 6) & 63]) + (isNaN(c) ? "=" : B64[n & 63]);
    }
    return outStr;
  };
  globalThis.atob = (s) => {
    const str = String(s).replace(/=+$/, "");
    let outStr = "";
    for (let i = 0; i < str.length; i += 4) {
      const n = (B64.indexOf(str[i]) << 18) | (B64.indexOf(str[i + 1]) << 12) | ((B64.indexOf(str[i + 2]) & 63) << 6) | (B64.indexOf(str[i + 3]) & 63);
      outStr += String.fromCharCode((n >> 16) & 255);
      if (str[i + 2] !== undefined) outStr += String.fromCharCode((n >> 8) & 255);
      if (str[i + 3] !== undefined) outStr += String.fromCharCode(n & 255);
    }
    return outStr;
  };
  const hex = (n) => Math.floor(Math.random() * n).toString(16);
  globalThis.utils = {
    /** Random v4-style UUID (for test data; not cryptographically secure). */
    uuid: () => "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => (c === "x" ? hex(16) : (8 + Math.floor(Math.random() * 4)).toString(16))),
    randomInt: (min, max) => Math.floor(Math.random() * (max - min + 1)) + min,
    timestamp: () => Math.floor(Date.now() / 1000),
    base64: (s) => btoa(utf8(String(s))),
  };

  globalThis.info = Object.freeze({
    /** Version of this script API (docs/scripting.md). */
    apiVersion: 1,
    requestName: input.info.requestName,
    /** 1-based; always 1 outside the collection runner. */
    iteration: input.info.iteration,
    /** The runner's current data row (empty outside the runner). */
    data: Object.freeze(Object.assign({}, input.data || {})),
    phase: input.kind === "pre" ? "pre-request" : "post-response",
  });

  // --- Postman compatibility (common subset) -------------------------------------------
  const scope = { get: vars.get, set: vars.set, has: vars.has, unset: vars.unset, replaceIn: vars.replace, toObject: vars.all };
  const unsupported = (what) => () => {
    throw new Error(`${what} isn't supported here.`);
  };
  const pmResponse = res && {
    code: res.status,
    status: res.statusText,
    responseTime: res.time,
    responseSize: res.size,
    headers: { get: (n) => res.getHeader(n), has: (n) => res.getHeader(n) !== undefined, toObject: () => Object.assign({}, res.headers) },
    json: res.json,
    text: res.text,
  };
  if (pmResponse) {
    pmResponse.to = {
      have: {
        status: (c) => expect(pmResponse).to.have.status(c),
        header: (n, v) => expect(pmResponse).to.have.header(n, v),
      },
      be: {
        get ok() {
          return expect(pmResponse.code >= 200 && pmResponse.code < 300).to.be.true;
        },
        get success() {
          return expect(pmResponse.code >= 200 && pmResponse.code < 300).to.be.true;
        },
      },
    };
  }
  globalThis.pm = {
    test: globalThis.test,
    expect,
    variables: scope,
    // These write to runtime variables (in memory) rather than files.
    environment: scope,
    collectionVariables: scope,
    globals: scope,
    iterationData: { get: (n) => (input.data || {})[n], has: (n) => Object.prototype.hasOwnProperty.call(input.data || {}, n), toObject: () => Object.assign({}, input.data || {}) },
    response: pmResponse,
    request: {
      get url() {
        return { toString: () => request.url };
      },
      get method() {
        return request.method;
      },
      headers: {
        add: (h) => globalThis.req.setHeader(h.key, h.value),
        upsert: (h) => globalThis.req.setHeader(h.key, h.value),
        remove: (k) => globalThis.req.removeHeader(k),
        get: (k) => globalThis.req.getHeader(k),
      },
    },
    // Postman counts iterations from 0.
    info: { requestName: input.info.requestName, iteration: input.info.iteration - 1, eventName: input.kind === "pre" ? "prerequest" : "test" },
    sendRequest: unsupported("pm.sendRequest (scripts have no network access)"),
    cookies: { get: unsupported("pm.cookies"), has: unsupported("pm.cookies") },
    visualizer: { set: unsupported("pm.visualizer") },
    execution: { setNextRequest: unsupported("pm.execution.setNextRequest") },
  };
  globalThis.postman = { setNextRequest: unsupported("postman.setNextRequest") };

  // --- Bruno compatibility (common subset) ---------------------------------------------
  // Variables of every kind read all scopes and write runtime variables.
  globalThis.bru = {
    getVar: vars.get,
    setVar: vars.set,
    hasVar: vars.has,
    deleteVar: vars.unset,
    getEnvVar: vars.get,
    setEnvVar: vars.set,
    getCollectionVar: vars.get,
    getFolderVar: vars.get,
    getRequestVar: vars.get,
    getGlobalEnvVar: vars.get,
    setGlobalEnvVar: vars.set,
    interpolate: vars.replace,
    getProcessEnv: unsupported("bru.getProcessEnv (scripts have no access to the system)"),
    setNextRequest: unsupported("bru.setNextRequest"),
    sendRequest: unsupported("bru.sendRequest (scripts have no network access)"),
    sleep: unsupported("bru.sleep"),
    runner: { skipRequest: unsupported("bru.runner.skipRequest"), stopExecution: unsupported("bru.runner.stopExecution") },
  };

  globalThis.__finish = () => {
    if (input.kind === "pre") out.request = request;
    return JSON.stringify(out);
  };
})();
