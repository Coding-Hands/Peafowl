import { describe, expect, it } from "vitest";
import { stringify as toYaml } from "yaml";
import { emptyRequest } from "../lib/http";
import type { RequestDoc } from "../lib/types";
import type { ExportData } from "../interop/plan";
import type { PlanRequest } from "./convert";
import { diffSpecs, fingerprint, matchOps, mergeRequest } from "./diff";
import { inferSchema, toOpenApi } from "./export";
import { loadSpec, type RefReader } from "./load";
import { exportOpenApi, specDiff } from "./tasks";

const noRefs: RefReader = () => Promise.reject(new Error("no refs"));

const v1 = {
  openapi: "3.1.0",
  info: { title: "Orders", version: "1.0.0" },
  servers: [{ url: "https://api.test" }],
  paths: {
    "/orders/{id}": {
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" }, example: 7 }],
      get: { operationId: "getOrder", tags: ["Orders"], summary: "Get order", responses: { "200": { description: "OK" } } },
      delete: { operationId: "deleteOrder", tags: ["Orders"], summary: "Delete order", responses: { "204": { description: "Gone" } } },
    },
    "/orders": {
      post: {
        operationId: "createOrder",
        tags: ["Orders"],
        summary: "Create order",
        requestBody: { content: { "application/json": { schema: { type: "object", properties: { qty: { type: "integer" } } }, example: { qty: 1 } } } },
        responses: { "201": { description: "Created" } },
      },
    },
  },
};

// v2: getOrder moved to /v2 with a new required query parameter and a new
// response; createOrder's example changed; deleteOrder removed; listOrders added.
const v2 = {
  openapi: "3.1.0",
  info: { title: "Orders", version: "2.0.0" },
  servers: [{ url: "https://api.test" }],
  paths: {
    "/v2/orders/{id}": {
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" }, example: 7 }],
      get: {
        operationId: "getOrder",
        tags: ["Orders"],
        summary: "Get order",
        parameters: [{ name: "expand", in: "query", required: true, schema: { type: "string" }, example: "items" }],
        responses: { "200": { description: "OK" }, "404": { description: "Missing" } },
      },
    },
    "/orders": {
      post: {
        operationId: "createOrder",
        tags: ["Orders"],
        summary: "Create order",
        requestBody: { content: { "application/json": { schema: { type: "object", properties: { qty: { type: "integer" } } }, example: { qty: 5 } } } },
        responses: { "201": { description: "Created" } },
      },
      get: { operationId: "listOrders", tags: ["Orders"], summary: "List orders", responses: { "200": { description: "OK" } } },
    },
  },
};

describe("diffSpecs", () => {
  it("finds added, removed and changed operations", () => {
    const d = diffSpecs(v1, v2);
    expect(d.added.map((o) => o.operationId)).toEqual(["listOrders"]);
    expect(d.removed.map((o) => o.operationId)).toEqual(["deleteOrder"]);
    expect(d.unchanged).toBe(0);
    const get = d.changed.find((c) => c.new.operationId === "getOrder")!;
    expect(get.changes).toEqual(["Path changed: /orders/{id} → /v2/orders/{id}", "New query parameter `expand` (required)", "New response 404"]);
    const create = d.changed.find((c) => c.new.operationId === "createOrder")!;
    expect(create.changes).toEqual(["Request body (application/json): examples changed"]);
    expect(d.general).toEqual(["API version: 1.0.0 → 2.0.0"]);
  });

  it("matches by method and path when there are no operation IDs, and survives cycles", () => {
    const { pairs, onlyA, onlyB } = matchOps(
      [{ method: "get", path: "/a" }, { method: "get", path: "/b", operationId: "x" }],
      [{ method: "GET", path: "/a" }, { method: "get", path: "/c", operationId: "x" }, { method: "post", path: "/a" }],
    );
    expect(pairs.length).toBe(2);
    expect(onlyA).toEqual([]);
    expect(onlyB).toEqual([{ method: "post", path: "/a" }]);
    const node: Record<string, unknown> = { a: 1 };
    node.self = node;
    expect(fingerprint(node)).toBe('{"a":1,"self":"[circular]"}');
  });
});

describe("mergeRequest", () => {
  const gen = (over: Partial<PlanRequest>): PlanRequest => ({
    name: "Get order",
    description: "Old docs",
    method: "GET",
    url: "{{baseUrl}}/orders/{{id}}",
    headers: [{ key: "X-Version", value: "1" }],
    body: { type: "none" },
    auth: { type: "inherit" },
    variables: [{ name: "id", value: "7" }],
    examples: [],
    openapi: { operationId: "getOrder", method: "get", path: "/orders/{id}" },
    ...over,
  });
  const oldGen = gen({});
  const newGen = gen({
    url: "{{baseUrl}}/v2/orders/{{id}}?expand=items",
    description: "New docs",
    headers: [{ key: "X-Version", value: "2" }, { key: "X-New", value: "n" }],
    variables: [{ name: "id", value: "7" }, { name: "tenant", value: "acme" }],
  });

  it("takes spec changes for fields the user didn't edit", () => {
    const current: RequestDoc = { ...emptyRequest(), ...oldGen, id: "r", scripts: { preRequest: "", postResponse: "test('x', () => {});" }, settings: { timeoutMs: 5 } };
    const r = mergeRequest(current, oldGen, newGen);
    expect(r.changed).toBe(true);
    expect(r.conflicts).toEqual([]);
    expect(r.doc.url).toBe(newGen.url);
    expect(r.doc.description).toBe("New docs");
    expect(r.doc.headers).toEqual(newGen.headers);
    expect(r.doc.variables).toEqual(newGen.variables);
    // Never touched.
    expect(r.doc.scripts).toEqual(current.scripts);
    expect(r.doc.settings).toEqual({ timeoutMs: 5 });
    expect(r.doc.name).toBe("Get order");
  });

  it("keeps user edits and reports them", () => {
    const current: RequestDoc = {
      ...emptyRequest(),
      ...oldGen,
      url: "{{baseUrl}}/orders/{{id}}?debug=1",
      description: "My notes",
      headers: [{ key: "X-Version", value: "custom" }, { key: "X-Mine", value: "m" }],
    };
    const r = mergeRequest(current, oldGen, newGen);
    expect(r.doc.url).toBe(current.url);
    expect(r.doc.description).toBe("My notes");
    expect(r.doc.headers).toEqual([{ key: "X-Version", value: "custom" }, { key: "X-Mine", value: "m" }, { key: "X-New", value: "n" }]);
    expect(r.conflicts).toEqual(["URL: kept your edits (the spec changed it too)", "Description: kept your edits (the spec changed it too)", "Header `X-Version`: kept your edited value"]);
  });

  it("merges examples one by one, keeping ones the user added", () => {
    const ex = (name: string, status: number, text: string) => ({
      name,
      summary: "",
      body: { type: "none" as const },
      response: { status, statusText: "", headers: [], body: { type: "json" as const, text } },
    });
    const before = gen({ examples: [ex("ok", 200, "1"), ex("gone", 404, "2")] });
    const after = gen({ examples: [ex("ok", 200, "10"), ex("new", 201, "3")] });
    // As read from a file: absent fields are null.
    const stored = (e: ReturnType<typeof ex>) => ({ ...e, method: null, url: null, headers: null });
    const current: RequestDoc = { ...emptyRequest(), ...oldGen, examples: [stored(ex("ok", 200, "1")), stored(ex("gone", 404, "2")), stored(ex("mine", 500, "4"))] };
    const r = mergeRequest(current, before, after);
    expect(r.conflicts).toEqual([]);
    expect(r.doc.examples.map((e) => [e.name, e.response?.body])).toEqual([
      ["ok", { type: "json", text: "10" }],
      ["mine", { type: "json", text: "4" }],
      ["new", { type: "json", text: "3" }],
    ]);
    expect(mergeRequest(current, before, before).changed).toBe(false);
  });

  it("is a no-op when the spec didn't change the request", () => {
    const current: RequestDoc = { ...emptyRequest(), ...oldGen, description: "edited" };
    expect(mergeRequest(current, oldGen, oldGen)).toMatchObject({ changed: false, conflicts: [] });
  });
});

describe("specDiff (worker task)", () => {
  it("compares the saved copy with a new version and plans both", async () => {
    const out = await specDiff(
      { oldText: toYaml(v1), oldFileName: "orders.yaml", next: { text: JSON.stringify(v2), source: { kind: "file", fileName: "orders.json" }, allowedHosts: [], options: { environmentsFromServers: false } } },
      noRefs,
    );
    if (out.status !== "ok") throw new Error(JSON.stringify(out));
    expect(out.diff.changed.length).toBe(2);
    const find = (plan: typeof out.oldPlan, id: string) => [...plan.requests, ...plan.folders.flatMap((f) => f.requests)].find((r) => r.openapi.operationId === id)!;
    expect(find(out.oldPlan, "getOrder").url).toBe("{{baseUrl}}/orders/{{id}}");
    expect(find(out.newPlan, "getOrder").url).toBe("{{baseUrl}}/v2/orders/{{id}}?expand=items");
    expect(out.newPlan.openapi).toMatchObject({ version: "2.0.0" });
    expect(out.newPlan.specCopy?.[0]).toBe("orders.json");
    expect(out.errors).toEqual([]);
  });
});

describe("OpenAPI export", () => {
  const doc = (over: Partial<RequestDoc>): RequestDoc => ({ ...emptyRequest(), ...over });
  const data: ExportData = {
    kind: "collection",
    problems: [],
    environments: [{ name: "Staging", variables: [{ name: "baseUrl", value: "https://staging.test", secret: false, enabled: true }] }],
    root: {
      path: "collections/Shop",
      name: "Shop",
      description: "The shop API",
      headers: [{ key: "X-Team", value: "core" }],
      auth: { type: "bearer", token: "{{token}}" },
      variables: [{ name: "baseUrl", value: "https://shop.test" }],
      items: [
        {
          kind: "folder",
          path: "collections/Shop/Orders",
          name: "Orders",
          description: "Order operations",
          headers: [],
          auth: { type: "inherit" },
          variables: [],
          items: [
            {
              kind: "request",
              path: "a",
              doc: doc({
                name: "Get order",
                url: "{{baseUrl}}/orders/{{id}}?expand=items",
                disabledParams: [
                  { key: "expand", value: "all", index: 0 },
                  { key: "sort%20by", value: "a%2Bb", index: 2 },
                  { key: "sort%20by", value: "c", index: 3 },
                ],
                variables: [{ name: "id", value: "7" }],
                description: "Fetch one",
                scripts: { preRequest: "", postResponse: "test('x', () => {})" },
              }),
            },
            {
              kind: "request",
              path: "b",
              doc: doc({
                name: "Create order",
                method: "POST",
                url: "{{baseUrl}}/orders",
                body: { type: "json", text: '{"qty":1,"note":"x","at":"2026-01-01T00:00:00Z"}' },
                examples: [
                  { name: "small", summary: "Small", body: { type: "json", text: '{"qty":1}' } },
                  { name: "big", summary: "", body: { type: "json", text: '{"qty":99}' } },
                ],
                auth: { type: "none" },
              }),
            },
          ],
        },
        {
          kind: "request",
          path: "c",
          doc: doc({ name: "Upload", method: "PUT", url: "{{baseUrl}}/files", body: { type: "multipart", fields: [{ key: "file", value: "/a", type: "file" }, { key: "note", value: "hi" }] }, auth: { type: "apiKey", key: "X-Key", value: "{{k}}", in: "header" } }),
        },
      ],
    },
  };

  it("builds paths, parameters, bodies, security, tags and servers", () => {
    const { doc: out, notes } = toOpenApi(data, null);
    expect(out.servers).toEqual([{ url: "https://shop.test", description: "Shop" }, { url: "https://staging.test", description: "Staging" }]);
    expect(out.tags).toEqual([{ name: "Orders", description: "Order operations" }]);
    expect(out.security).toEqual([{ bearerAuth: [] }]);
    const paths = out.paths as Record<string, Record<string, Record<string, unknown>>>;
    const get = paths["/orders/{id}"].get;
    expect(get.operationId).toBe("getOrder");
    expect(get.parameters).toEqual([
      { name: "id", in: "path", required: true, schema: { type: "string" }, example: "7" },
      { name: "expand", in: "query", schema: { type: "string" }, example: "items" },
      // Disabled parameters are listed once per name, unless also sent.
      { name: "sort by", in: "query", schema: { type: "string" }, example: "a+b" },
      { name: "X-Team", in: "header", required: true, schema: { type: "string" }, example: "core" },
    ]);
    const post = paths["/orders"].post;
    expect(post.security).toEqual([]);
    const media = (post.requestBody as { content: Record<string, Record<string, unknown>> }).content["application/json"];
    expect(media.schema).toEqual(inferSchema({ qty: 1, note: "x", at: "2026-01-01T00:00:00Z" }));
    expect((media.schema as { properties: Record<string, unknown> }).properties.at).toEqual({ type: "string", format: "date-time" });
    expect(Object.keys(media.examples as object)).toEqual(["small", "big"]);
    const put = paths["/files"].put;
    expect(put.security).toEqual([{ "apiKey_X-Key": [] }]);
    expect((put.requestBody as { content: Record<string, unknown> }).content["multipart/form-data"]).toMatchObject({
      schema: { properties: { file: { type: "string", format: "binary" } } },
    });
    expect(notes.join("\n")).toMatch(/Scripts can't be represented/);
    expect(notes.join("\n")).toMatch(/placeholder default response/);
  });

  it("validates and round-trips through import", async () => {
    const out = await exportOpenApi({ data, format: "yaml" });
    if (out.status !== "ok") throw new Error(out.message);
    expect(out.errors).toEqual([]);
    expect(out.fileName).toBe("Shop.openapi.yaml");
    const back = await loadSpec({ text: out.text, source: { kind: "file", fileName: out.fileName }, allowedHosts: [], options: { environmentsFromServers: true } }, noRefs);
    if (back.status !== "ok") throw new Error(JSON.stringify(back));
    const plan = back.result.plan;
    expect(plan.name).toBe("Shop");
    expect(plan.auth).toEqual({ type: "bearer", token: "{{token}}" });
    expect(plan.environments.map((e) => e.name)).toEqual(["Shop", "Staging"]);
    const orders = plan.folders.find((f) => f.name === "Orders")!;
    const get = orders.requests.find((r) => r.name === "Get order")!;
    expect(get.url).toBe("{{baseUrl}}/orders/{{id}}");
    expect(get.variables).toEqual([{ name: "id", value: "7" }]);
    const create = orders.requests.find((r) => r.name === "Create order")!;
    expect(create.auth).toEqual({ type: "none" });
    expect(create.examples.map((e) => e.name)).toEqual(["small", "big"]);
  });

  it("exports response examples and imports them back", async () => {
    const withExamples: ExportData = {
      ...data,
      root: {
        ...data.root,
        items: [
          {
            kind: "request",
            path: "a",
            doc: doc({
              name: "Create order",
              method: "POST",
              url: "{{baseUrl}}/orders",
              body: { type: "json", text: '{"qty":1}' },
              examples: [
                {
                  name: "201 Created",
                  summary: "",
                  body: { type: "json", text: '{"qty":1}' },
                  response: { status: 201, statusText: "Created", headers: [{ key: "Content-Type", value: "application/json" }], body: { type: "json", text: '{"id":1}' } },
                },
                {
                  name: "too big",
                  summary: "Over the limit",
                  body: { type: "json", text: '{"qty":1}' },
                  response: { status: 422, statusText: "Unprocessable Content", headers: [{ key: "X-Limit", value: "10" }], body: { type: "json", text: '{"error":"qty"}' } },
                },
                {
                  name: "plain",
                  summary: "",
                  body: { type: "json", text: '{"qty":1}' },
                  response: { status: 422, statusText: "", headers: [], body: { type: "text", text: "nope" } },
                },
              ],
            }),
          },
        ],
      },
    };
    const { doc: out, notes } = toOpenApi(withExamples, null);
    const post = (out.paths as Record<string, Record<string, Record<string, unknown>>>)["/orders"].post;
    const responses = post.responses as Record<string, Record<string, unknown>>;
    expect(responses["201"]).toEqual({
      description: "Created",
      content: { "application/json": { example: { id: 1 }, schema: { type: "object", properties: { id: { type: "integer" } } } } },
    });
    expect(responses["422"].content).toMatchObject({
      "application/json": { examples: { too_big: { summary: "Over the limit", value: { error: "qty" } } } },
      "text/plain": { examples: { plain: { value: "nope" } } },
    });
    // These examples only repeat the request's body, so there are no request body examples.
    const media = (post.requestBody as { content: Record<string, Record<string, unknown>> }).content["application/json"];
    expect(media.examples).toBeUndefined();
    expect(notes.join("\n")).toMatch(/Example response headers/);

    const result = await exportOpenApi({ data: withExamples, format: "json" });
    if (result.status !== "ok") throw new Error(result.message);
    expect(result.errors).toEqual([]);
    const back = await loadSpec({ text: result.text, source: { kind: "file", fileName: result.fileName }, allowedHosts: [], options: { environmentsFromServers: false } }, noRefs);
    if (back.status !== "ok") throw new Error(JSON.stringify(back));
    const create = back.result.plan.requests[0];
    expect(create.examples.map((e) => [e.name, e.response?.status, e.response?.body.type])).toEqual([
      ["201 Created", 201, "json"],
      ["too_big", 422, "json"],
    ]);
  });


  it("carries over responses, components and extensions from the source spec", () => {
    const source = {
      openapi: "3.1.0",
      info: { title: "Orders", version: "4.2.0", contact: { name: "Team" } },
      "x-owner": "core",
      paths: { "/orders/{id}": { get: { operationId: "getOrder", "x-rate-limit": 10, responses: { "200": { description: "The order", content: { "application/json": { schema: { $ref: "#/components/schemas/Order" } } } } } } } },
      components: { schemas: { Order: { type: "object" } } },
    };
    const withMeta: ExportData = {
      ...data,
      root: {
        ...data.root,
        items: [{ kind: "request", path: "a", doc: doc({ name: "Get order", url: "{{baseUrl}}/orders/{{id}}", variables: [{ name: "id", value: "7" }] }), openapi: { operationId: "getOrder", method: "get", path: "/orders/{id}" } }],
      },
    };
    const { doc: out } = toOpenApi(withMeta, source);
    expect(out.info).toMatchObject({ title: "Shop", version: "4.2.0", contact: { name: "Team" } });
    expect(out["x-owner"]).toBe("core");
    expect((out.components as Record<string, unknown>).schemas).toEqual({ Order: { type: "object" } });
    const get = (out.paths as Record<string, Record<string, Record<string, unknown>>>)["/orders/{id}"].get;
    expect(get["x-rate-limit"]).toBe(10);
    expect((get.responses as Record<string, { description: string }>)["200"].description).toBe("The order");
  });
});
