import { describe, expect, it } from "vitest";
import { emptyRequest, paramRows } from "../lib/http";
import type { RequestDoc } from "../lib/types";
import type { ExportData, PlanFolder, PlanRequest } from "./plan";
import { scriptNotes } from "./plan";
import { exportPostman, importPostman, postmanUrl } from "./postman";

const collection = {
  info: { _postman_id: "pc-1", name: "Shop API", description: "The shop", schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json" },
  auth: { type: "bearer", bearer: [{ key: "token", value: "{{token}}", type: "string" }] },
  variable: [{ key: "baseUrl", value: "https://shop.test" }, { key: "off", value: "1", disabled: true }],
  event: [{ listen: "prerequest", script: { exec: ["console.log('collection');"] } }],
  item: [
    {
      name: "Orders",
      id: "f-1",
      auth: { type: "noauth" },
      item: [
        {
          name: "Get order",
          id: "r-1",
          request: {
            method: "GET",
            header: [{ key: "Accept", value: "application/json" }, { key: "X-Off", value: "1", disabled: true }],
            url: {
              raw: "{{baseUrl}}/orders/:orderId?expand=items&debug=1",
              host: ["{{baseUrl}}"],
              path: ["orders", ":orderId"],
              query: [{ key: "expand", value: "items" }, { key: "trace", value: "1", disabled: true }],
              variable: [{ key: "orderId", value: "42" }],
            },
          },
          event: [
            { listen: "test", script: { exec: ["pm.test('ok', () => pm.response.to.have.status(200));", "pm.environment.set('id', pm.response.json().id);"] } },
          ],
          response: [
            {
              name: "Found",
              originalRequest: {
                method: "GET",
                header: [{ key: "Accept", value: "application/json" }],
                url: { raw: "{{baseUrl}}/orders/:orderId", variable: [{ key: "orderId", value: "7" }] },
              },
              status: "OK",
              code: 200,
              _postman_previewlanguage: "json",
              header: [{ key: "Content-Type", value: "application/json" }],
              body: '{"id":7}',
            },
            { name: "Found", code: 404, status: "Not Found", body: "nope" },
          ],
        },
        {
          name: "Create order",
          request: {
            method: "POST",
            url: "{{baseUrl}}/orders",
            body: { mode: "raw", raw: '{"qty":1}', options: { raw: { language: "json" } } },
            auth: { type: "basic", basic: [{ key: "username", value: "ann" }, { key: "password", value: "{{pw}}" }] },
          },
          response: [{ name: "Big", originalRequest: { body: { mode: "raw", raw: '{"qty":99}', options: { raw: { language: "json" } } } } }],
          protocolProfileBehavior: { followRedirects: false, strictSSL: false },
        },
      ],
    },
    {
      name: "Upload",
      request: {
        method: "POST",
        url: "{{baseUrl}}/upload?id={{$guid}}",
        body: {
          mode: "formdata",
          formdata: [
            { key: "file", type: "file", src: "/tmp/a.png" },
            { key: "note", type: "text", value: "hi", disabled: true },
          ],
        },
        auth: { type: "digest", digest: [] },
      },
      event: [{ listen: "prerequest", script: { exec: "pm.sendRequest('https://x', () => {});" } }],
    },
    { name: "Login form", request: { method: "POST", url: "{{baseUrl}}/login", body: { mode: "urlencoded", urlencoded: [{ key: "u", value: "a" }] } } },
    { name: "GraphQL", request: { method: "POST", url: "{{baseUrl}}/gql", body: { mode: "graphql", graphql: { query: "{ me { id } }", variables: '{"a":1}' } } } },
    { name: "Key", request: { method: "GET", url: "{{baseUrl}}/k", auth: { type: "apikey", apikey: [{ key: "key", value: "X-Key" }, { key: "value", value: "{{k}}" }, { key: "in", value: "query" }] } } },
  ],
};

describe("Postman import", () => {
  const result = importPostman(collection);
  if (result.kind !== "collection") throw new Error("expected a collection");
  const { plan, notes } = result;
  const orders = plan.items[0] as PlanFolder;
  const get = orders.items[0] as PlanRequest;
  const create = orders.items[1] as PlanRequest;

  it("maps the collection", () => {
    expect(plan.name).toBe("Shop API");
    expect(plan.auth).toEqual({ type: "bearer", token: "{{token}}" });
    expect(plan.variables).toEqual([{ name: "baseUrl", value: "https://shop.test" }, { name: "off", value: "1", enabled: false }]);
    expect(plan.source).toEqual({ format: "postman", id: "pc-1", scripts: { prerequest: "console.log('collection');" } });
    expect(plan.items.map((i) => i.name)).toEqual(["Orders", "Upload", "Login form", "GraphQL", "Key"]);
    expect(orders.auth).toEqual({ type: "none" });
  });

  it("maps requests: path variables, headers, scripts, settings, examples", () => {
    expect(get.url).toBe("{{baseUrl}}/orders/{{orderId}}?expand=items&debug=1");
    // A disabled parameter keeps its place among the sent ones.
    expect(get.disabledParams).toEqual([{ key: "trace", value: "1", index: 1 }]);
    expect(paramRows(get.url, get.disabledParams!).map((p) => [p.key, p.enabled !== false])).toEqual([
      ["expand", true],
      ["trace", false],
      ["debug", true],
    ]);
    expect(create.disabledParams).toBeUndefined();
    expect(get.variables).toEqual([{ name: "orderId", value: "42" }]);
    expect(get.headers).toEqual([{ key: "Accept", value: "application/json" }, { key: "X-Off", value: "1", enabled: false }]);
    expect(get.auth).toEqual({ type: "inherit" });
    expect(get.scripts.postResponse).toContain("pm.environment.set");
    expect(get.source).toEqual({ format: "postman", id: "r-1" });
    expect(create.body).toEqual({ type: "json", text: '{"qty":1}' });
    expect(create.auth).toEqual({ type: "basic", username: "ann", password: "{{pw}}" });
    expect(create.settings).toEqual({ followRedirects: false, verifyTls: false });
    expect(create.examples).toEqual([
      {
        name: "Big",
        summary: "",
        body: { type: "json", text: '{"qty":99}' },
        response: { status: 200, statusText: "", headers: [], body: { type: "none" } },
      },
    ]);
  });

  it("imports saved responses as examples with the request they were saved from", () => {
    expect(get.examples).toEqual([
      {
        name: "Found",
        summary: "",
        method: "GET",
        url: "{{baseUrl}}/orders/7",
        headers: [{ key: "Accept", value: "application/json" }],
        body: { type: "none" },
        response: {
          status: 200,
          statusText: "OK",
          headers: [{ key: "Content-Type", value: "application/json" }],
          body: { type: "json", text: '{"id":7}' },
        },
      },
      {
        // Names are made unique; what isn't saved follows the request.
        name: "Found 2",
        summary: "",
        body: { type: "none" },
        response: { status: 404, statusText: "Not Found", headers: [], body: { type: "text", text: "nope" } },
      },
    ]);
  });

  it("maps other bodies and auth", () => {
    const [, upload, login, gql, key] = plan.items as PlanRequest[];
    expect(upload.body).toEqual({ type: "multipart", fields: [{ key: "file", value: "/tmp/a.png", type: "file" }, { key: "note", value: "hi", enabled: false }] });
    expect(upload.auth).toEqual({ type: "none" });
    expect(login.body).toEqual({ type: "formUrlEncoded", fields: [{ key: "u", value: "a" }] });
    expect(gql.body).toEqual({ type: "graphql", query: "{ me { id } }", variables: '{"a":1}' });
    expect(key.auth).toEqual({ type: "apiKey", key: "X-Key", value: "{{k}}", in: "query" });
  });

  it("reports what isn't supported", () => {
    const all = [...notes, ...scriptNotes(plan)].join("\n");
    expect(all).not.toMatch(/Disabled query parameters/);
    expect(all).toMatch(/digest authentication isn't supported/);
    expect(all).toMatch(/\{\{\$guid\}\}/);
    expect(all).toMatch(/Collection-level scripts/);
    expect(all).toMatch(/Upload: script uses pm.sendRequest/);
  });

  it("imports environments and rejects other files", () => {
    const env = importPostman({
      id: "e",
      name: "Prod",
      values: [{ key: "baseUrl", value: "https://p", enabled: true }, { key: "token", value: "s3", type: "secret", enabled: true }, { key: "old", value: "", enabled: false }],
      _postman_variable_scope: "environment",
    });
    expect(env).toEqual({
      kind: "environment",
      environments: [
        {
          name: "Prod",
          variables: [
            { name: "baseUrl", value: "https://p", secret: false, enabled: true },
            { name: "token", value: "s3", secret: true, enabled: true },
            { name: "old", value: "", secret: false, enabled: false },
          ],
        },
      ],
      notes: [],
    });
    expect(() => importPostman({ requests: [], folders: [] })).toThrow(/v1/);
    expect(() => importPostman([1])).toThrow();
    expect(() => importPostman({ hello: 1 })).toThrow(/isn't a Postman/);
  });
});

describe("Postman export", () => {
  const doc = (over: Partial<RequestDoc>): RequestDoc => ({ ...emptyRequest(), ...over });
  const data: ExportData = {
    kind: "collection",
    environments: [{ name: "Dev", variables: [{ name: "baseUrl", value: "http://localhost", secret: false, enabled: true }, { name: "token", value: "", secret: true, enabled: true }] }],
    problems: [],
    root: {
      path: "collections/Shop",
      name: "Shop",
      description: "",
      headers: [{ key: "X-Team", value: "core" }],
      auth: { type: "bearer", token: "{{token}}" },
      variables: [{ name: "baseUrl", value: "https://shop.test" }],
      items: [
        {
          kind: "folder",
          path: "collections/Shop/Orders",
          name: "Orders",
          description: "",
          headers: [],
          auth: { type: "inherit" },
          variables: [],
          items: [
            {
              kind: "request",
              path: "collections/Shop/Orders/Get.request.json",
              doc: doc({
                name: "Get order",
                url: "{{baseUrl}}/orders/{{orderId}}?expand=items",
                disabledParams: [{ key: "status[]", value: "4", index: 0 }, { key: "status[]", value: "5", index: 2 }],
                headers: [{ key: "x-team", value: "mine" }],
                variables: [{ name: "orderId", value: "42" }, { name: "other", value: "1" }],
                scripts: { preRequest: "", postResponse: 'vars.set("id", res.json().id);\ntest("ok", () => expect(res.status).to.equal(200));' },
                settings: { followRedirects: false },
              }),
            },
          ],
        },
        {
          kind: "request",
          path: "collections/Shop/Create.request.json",
          doc: doc({
            name: "Create",
            method: "POST",
            url: "{{baseUrl}}/orders",
            body: { type: "json", text: '{"qty":1}' },
            auth: { type: "none" },
            examples: [
              {
                name: "Created",
                summary: "",
                method: "POST",
                url: "{{baseUrl}}/orders?dry=1",
                headers: [{ key: "X-Mode", value: "test" }],
                body: { type: "json", text: '{"qty":2}' },
                response: {
                  status: 201,
                  statusText: "Created",
                  headers: [{ key: "Content-Type", value: "application/json" }],
                  body: { type: "json", text: '{"id":9}' },
                },
              },
              { name: "Body only", summary: "", body: { type: "text", text: "hi" } },
            ],
          }),
        },
      ],
    },
  };
  const { files, notes } = exportPostman(data);
  const out = JSON.parse(files[0].text);

  it("writes a v2.1 collection", () => {
    expect(files.map((f) => f.path)).toEqual(["Shop.postman_collection.json", "Dev.postman_environment.json"]);
    expect(out.info.schema).toContain("v2.1.0");
    expect(out.auth).toEqual({ type: "bearer", bearer: [{ key: "token", value: "{{token}}", type: "string" }] });
    expect(out.variable).toEqual([{ key: "baseUrl", value: "https://shop.test" }]);
    const get = out.item[0].item[0];
    expect(get.request.url.raw).toBe("{{baseUrl}}/orders/:orderId?expand=items");
    expect(get.request.url.query).toEqual([
      { key: "status[]", value: "4", disabled: true },
      { key: "expand", value: "items" },
      { key: "status[]", value: "5", disabled: true },
    ]);
    expect(get.request.url.path).toEqual(["orders", ":orderId"]);
    expect(get.request.url.variable).toEqual([{ key: "orderId", value: "42" }]);
    // Collection headers are copied in unless the request overrides them.
    expect(get.request.header).toEqual([{ key: "x-team", value: "mine" }]);
    expect(out.item[1].request.header).toEqual([{ key: "X-Team", value: "core" }]);
    expect(get.event[0].script.exec[0]).toBe('pm.variables.set("id", res.json().id);');
    expect(get.protocolProfileBehavior).toEqual({ followRedirects: false });
    expect(out.item[1].request.body).toEqual({ mode: "raw", raw: '{"qty":1}', options: { raw: { language: "json" } } });
    expect(out.item[1].request.auth).toEqual({ type: "noauth" });
  });

  it("writes examples as saved responses", () => {
    const [created, bodyOnly] = out.item[1].response;
    expect(created).toEqual({
      name: "Created",
      originalRequest: {
        method: "POST",
        header: [{ key: "X-Team", value: "core" }, { key: "X-Mode", value: "test" }],
        url: expect.objectContaining({ raw: "{{baseUrl}}/orders?dry=1" }),
        body: { mode: "raw", raw: '{"qty":2}', options: { raw: { language: "json" } } },
      },
      status: "Created",
      code: 201,
      _postman_previewlanguage: "json",
      header: [{ key: "Content-Type", value: "application/json" }],
      cookie: [],
      body: '{"id":9}',
    });
    // An example without a response is the request as it would be sent.
    expect(bodyOnly.originalRequest.url.raw).toBe("{{baseUrl}}/orders");
    expect(bodyOnly.code).toBeUndefined();
  });

  it("exports environments without secret values and reports losses", () => {
    const env = JSON.parse(files[1].text);
    expect(env.values).toEqual([
      { key: "baseUrl", value: "http://localhost", type: "default", enabled: true },
      { key: "token", value: "", type: "secret", enabled: true },
    ]);
    const all = notes.join("\n");
    expect(all).toMatch(/Collection headers/);
    expect(all).toMatch(/Request variables/);
    expect(all).toMatch(/this app's script API/);
    expect(all).toMatch(/Secret values aren't exported/);
  });

  it("round-trips through import", () => {
    const back = importPostman(out);
    if (back.kind !== "collection") throw new Error();
    const get = (back.plan.items[0] as PlanFolder).items[0] as PlanRequest;
    expect(get.url).toBe("{{baseUrl}}/orders/{{orderId}}?expand=items");
    expect(get.variables).toEqual([{ name: "orderId", value: "42" }]);
    expect(get.disabledParams).toEqual([{ key: "status[]", value: "4", index: 0 }, { key: "status[]", value: "5", index: 2 }]);
    expect(get.settings).toEqual({ followRedirects: false });
    expect(back.plan.auth).toEqual({ type: "bearer", token: "{{token}}" });
    const create = back.plan.items[1] as PlanRequest;
    expect(create.body).toEqual({ type: "json", text: '{"qty":1}' });
    expect(create.auth).toEqual({ type: "none" });
    expect(create.examples?.[0]).toMatchObject({
      name: "Created",
      url: "{{baseUrl}}/orders?dry=1",
      body: { type: "json", text: '{"qty":2}' },
      response: { status: 201, statusText: "Created", body: { type: "json", text: '{"id":9}' } },
    });
  });

  it("splits URLs like Postman", () => {
    expect(postmanUrl("https://api.example.com:8443/v1/x?a=1&b#top", [])).toEqual({
      raw: "https://api.example.com:8443/v1/x?a=1&b#top",
      protocol: "https",
      host: ["api", "example", "com"],
      port: "8443",
      path: ["v1", "x"],
      query: [{ key: "a", value: "1" }, { key: "b", value: null }],
      hash: "top",
    });
    expect(postmanUrl("{{base}}/x", [])).toMatchObject({ host: ["{{base}}"], path: ["x"] });
  });
});
