import { describe, expect, it } from "vitest";
import { convert, serverUrl, varName } from "./convert";
import { loadSpec, type RefReader } from "./load";
import { sampleFromSchema } from "./sample";

describe("sampleFromSchema", () => {
  it("builds request samples from schemas", () => {
    const schema = {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", format: "uuid", readOnly: true },
        email: { type: "string", format: "email" },
        qty: { type: "integer", minimum: 1 },
        tags: { type: "array", items: { type: "string", enum: ["a", "b"] } },
        note: { type: ["string", "null"] },
        kind: { oneOf: [{ type: "null" }, { type: "string", example: "pickup" }] },
      },
    };
    expect(sampleFromSchema(schema, { mode: "request" })).toEqual({
      email: "user@example.com",
      qty: 1,
      tags: ["a"],
      note: "string",
      kind: "pickup",
    });
  });

  it("merges allOf and survives circular schemas", () => {
    const node: Record<string, unknown> = { type: "object", properties: { name: { type: "string" } } };
    (node.properties as Record<string, unknown>).next = node;
    expect(sampleFromSchema(node)).toEqual({ name: "string" });
    expect(sampleFromSchema({ allOf: [{ properties: { a: { type: "integer" } } }, { properties: { b: { type: "boolean" } } }] })).toEqual({
      a: 0,
      b: true,
    });
  });
});

const ordersSpec = {
  openapi: "3.0.3",
  info: { title: "Orders API", version: "2.1.0", description: "Order management" },
  servers: [
    { url: "https://{env}.example.com/v1", description: "Production", variables: { env: { default: "api" } } },
    { url: "https://staging.example.com/v1/" },
  ],
  security: [{ bearerAuth: [] }],
  tags: [{ name: "Orders", description: "Manage orders" }, { name: "Unused" }],
  components: {
    securitySchemes: {
      bearerAuth: { type: "http", scheme: "bearer" },
      apiKey: { type: "apiKey", in: "query", name: "api_key" },
      oauth: {
        type: "oauth2",
        flows: { clientCredentials: { tokenUrl: "https://login.example.com/token", scopes: { read: "", write: "" } } },
      },
    },
  },
  paths: {
    "/api/orders": {
      post: {
        tags: ["Orders"],
        summary: "Create order",
        operationId: "createOrder",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              examples: {
                dineIn: { summary: "Dine-in order", value: { customer_id: 123, items: [{ product_id: 10, quantity: 2 }] } },
                takeaway: { summary: "Takeaway", value: { customer_id: 5, items: [] } },
              },
            },
          },
        },
        responses: { 201: { description: "Created" }, 400: { description: "Invalid" } },
      },
      get: {
        tags: ["Orders"],
        operationId: "listOrders",
        parameters: [
          { name: "status", in: "query", required: true, schema: { type: "string", enum: ["open", "closed"] } },
          { name: "page", in: "query", schema: { type: "integer" } },
          { name: "X-Trace", in: "header", required: true, example: "abc" },
          { name: "X-Debug", in: "header", schema: { type: "boolean" } },
          { name: "Accept", in: "header" },
          { name: "session", in: "cookie" },
        ],
        security: [{ apiKey: [] }],
        responses: { 200: { description: "OK" } },
      },
    },
    "/api/orders/{orderId}": {
      parameters: [{ name: "orderId", in: "path", required: true, schema: { type: "integer", example: 42 } }],
      delete: { tags: ["Orders"], summary: "Cancel order", security: [], responses: { 204: { description: "Gone" } } },
      put: {
        tags: ["Orders"],
        operationId: "replaceOrder",
        security: [{ oauth: ["write"] }],
        requestBody: { content: { "application/vnd.api+json": { schema: { type: "object", properties: { note: { type: "string" } } } } } },
        responses: { 200: { description: "OK" } },
      },
    },
    "/health": { get: { responses: { 200: { description: "OK" } } } },
  },
};

describe("convert", () => {
  const { plan, summary, notes } = convert(ordersSpec, { environmentsFromServers: true });
  const orders = plan.folders.find((f) => f.name === "Orders")!;
  const byName = (n: string) => orders.requests.find((r) => r.name === n)!;

  it("creates a collection with tag folders and untagged requests", () => {
    expect(plan.name).toBe("Orders API");
    expect(plan.folders.map((f) => f.name)).toEqual(["Orders"]); // empty tags are skipped
    expect(orders.description).toBe("Manage orders");
    expect(plan.requests.map((r) => r.name)).toEqual(["GET /health"]);
    expect(summary).toMatchObject({ operations: 5, servers: ["https://api.example.com/v1", "https://staging.example.com/v1"] });
  });

  it("uses servers for baseUrl and environments", () => {
    expect(plan.variables).toEqual([{ name: "baseUrl", value: "https://api.example.com/v1" }]);
    expect(plan.environments.map((e) => e.name)).toEqual(["Production", "staging.example.com"]);
  });

  it("makes the dineIn example selectable (plan §7.3)", () => {
    const create = byName("Create order");
    expect(create.method).toBe("POST");
    expect(create.url).toBe("{{baseUrl}}/api/orders");
    expect(create.examples.map((e) => e.name)).toEqual(["dineIn", "takeaway"]);
    expect(create.body.type === "json" && JSON.parse(create.body.text)).toEqual({ customer_id: 123, items: [{ product_id: 10, quantity: 2 }] });
    expect(create.openapi).toEqual({ operationId: "createOrder", method: "post", path: "/api/orders" });
    expect(create.description).toContain("`201` Created");
  });

  it("maps parameters", () => {
    const list = byName("listOrders");
    expect(list.url).toBe("{{baseUrl}}/api/orders?status=open");
    expect(list.headers).toEqual([
      { key: "X-Trace", value: "abc" },
      { key: "X-Debug", value: "", enabled: false },
    ]);
    expect(list.description).toContain("Optional query parameters: `page`");
    const cancel = byName("Cancel order");
    expect(cancel.url).toBe("{{baseUrl}}/api/orders/{{orderId}}");
    expect(cancel.variables).toEqual([{ name: "orderId", value: "42" }]);
  });

  it("maps security per operation", () => {
    expect(plan.auth).toEqual({ type: "bearer", token: "{{token}}" });
    expect(byName("Create order").auth).toEqual({ type: "inherit" });
    expect(byName("Cancel order").auth).toEqual({ type: "none" });
    expect(byName("listOrders").auth).toEqual({ type: "apiKey", key: "api_key", value: "{{apikey}}", in: "query" });
    expect(byName("replaceOrder").auth).toMatchObject({
      type: "oauth2",
      grantType: "clientCredentials",
      tokenUrl: "https://login.example.com/token",
      scope: "write",
      clientSecret: "{{client_secret}}",
    });
  });

  it("generates bodies for vendor JSON types and keeps the content type", () => {
    const put = byName("replaceOrder");
    expect(put.body).toEqual({ type: "json", text: '{\n  "note": "string"\n}' });
    expect(put.headers).toContainEqual({ key: "Content-Type", value: "application/vnd.api+json" });
  });

  it("reports what isn't imported", () => {
    expect(notes).toContain("Cookie parameters aren't imported; add a Cookie header where needed.");
  });

  it("helpers", () => {
    expect(varName("Bearer Auth")).toBe("bearer_auth");
    expect(serverUrl({ url: "/v2" }, "https://host.example/specs/api.yaml")).toBe("https://host.example/v2");
  });
});

describe("loadSpec", () => {
  const files: Record<string, string> = {
    "schemas/order.yaml": "type: object\nproperties:\n  item:\n    $ref: './item.yaml'\n",
    "schemas/item.yaml": "type: object\nproperties:\n  sku:\n    type: string\n    example: ABC-1\n",
  };
  const read: RefReader = async (ref) => {
    if (ref.kind === "file" && files[ref.path] !== undefined) return files[ref.path];
    if (ref.kind === "url" && ref.url === "https://shared.example.com/common.yaml") {
      return "components:\n  schemas:\n    Money:\n      type: number\n      example: 9.5\n";
    }
    throw new Error(`not found: ${JSON.stringify(ref)}`);
  };
  const yamlSpec = `openapi: 3.1.0
info: { title: Shop, version: "1.0" }
servers: [{ url: https://shop.example.com }]
paths:
  /orders:
    post:
      requestBody:
        content:
          application/json:
            schema:
              $ref: './schemas/order.yaml'
      responses:
        '200': { description: OK }
`;
  const base = { source: { kind: "file" as const, fileName: "shop.yaml" }, allowedHosts: [], options: { environmentsFromServers: false } };

  it("resolves external file references through the reader", async () => {
    const out = await loadSpec({ ...base, text: yamlSpec }, read);
    expect(out.status).toBe("ok");
    if (out.status !== "ok") return;
    expect(out.specVersion).toBe("3.1.0");
    const req = out.result.plan.requests[0];
    expect(req.body.type === "json" && JSON.parse(req.body.text)).toEqual({ item: { sku: "ABC-1" } });
    expect(out.result.plan.openapi).toMatchObject({ specVersion: "3.1.0", source: { file: "shop.yaml" } });
    expect(String(out.result.plan.openapi.sha256)).toMatch(/^[0-9a-f]{64}$/);
    expect(out.result.plan.specCopy?.[0]).toBe("shop.yaml");
  });

  it("asks before fetching remote references", async () => {
    const spec = yamlSpec.replace("'./schemas/order.yaml'", "'https://shared.example.com/common.yaml#/components/schemas/Money'");
    const first = await loadSpec({ ...base, text: spec }, read);
    expect(first).toEqual({ status: "needsHosts", hosts: ["shared.example.com"] });
    const second = await loadSpec({ ...base, text: spec, allowedHosts: ["shared.example.com"] }, read);
    expect(second.status).toBe("ok");
    if (second.status === "ok") expect(second.result.plan.requests[0].body).toEqual({ type: "json", text: "9.5" });
  });

  it("trusts references on the spec's own host", async () => {
    const reads: string[] = [];
    const urlRead: RefReader = async (ref) => {
      reads.push(ref.kind === "url" ? ref.url : ref.path);
      return "type: string\nexample: same-host\n";
    };
    const spec = yamlSpec.replace("'./schemas/order.yaml'", "'./schemas/thing.yaml'");
    const out = await loadSpec(
      { ...base, text: spec, source: { kind: "url", url: "https://apis.example.com/v1/shop.yaml" } },
      urlRead,
    );
    expect(out.status).toBe("ok");
    expect(reads).toEqual(["https://apis.example.com/v1/schemas/thing.yaml"]);
  });

  it("converts Swagger 2.0", async () => {
    const swagger = JSON.stringify({
      swagger: "2.0",
      info: { title: "Old", version: "1" },
      host: "old.example.com",
      basePath: "/api",
      schemes: ["https"],
      paths: { "/ping": { get: { operationId: "ping", responses: { 200: { description: "pong" } } } } },
    });
    const out = await loadSpec({ ...base, text: swagger }, read);
    expect(out.status).toBe("ok");
    if (out.status !== "ok") return;
    expect(out.upgradedFrom).toBe("2.0");
    expect(out.result.plan.variables[0].value).toBe("https://old.example.com/api");
    expect(out.result.notes[0]).toContain("Converted from Swagger 2.0");
  });

  it("rejects non-OpenAPI and unsupported versions", async () => {
    expect((await loadSpec({ ...base, text: "not: [valid" }, read)).status).toBe("error");
    expect(await loadSpec({ ...base, text: "hello: world" }, read)).toMatchObject({ status: "error", message: expect.stringContaining("no `openapi`") });
    expect(await loadSpec({ ...base, text: "openapi: 4.0.0\ninfo: {}\npaths: {}" }, read)).toMatchObject({
      status: "error",
      message: expect.stringContaining('"4.0.0" isn\'t supported'),
    });
  });
});

describe("response examples", () => {
  const spec = {
    openapi: "3.1.0",
    info: { title: "Shop", version: "1" },
    paths: {
      "/orders": {
        post: {
          operationId: "createOrder",
          requestBody: {
            content: {
              "application/json": {
                examples: {
                  small: { summary: "One item", value: { qty: 1 } },
                  big: { value: { qty: 99 } },
                  draft: { value: { qty: 0 } },
                },
              },
            },
          },
          responses: {
            "201": {
              description: "The new order",
              content: { "application/json": { examples: { small: { value: { id: 1 } }, big: { summary: "Bulk", value: { id: 2 } } } } },
            },
            "400": { description: "Invalid", content: { "application/json": { example: { error: "qty" } } } },
            "404": { description: "No content, so no example" },
            default: { description: "Error", content: { "application/json": { example: { error: "x" } } } },
          },
        },
      },
    },
  };
  const { plan, notes } = convert(spec, { environmentsFromServers: false });
  const create = plan.requests[0];

  it("pairs request and response examples by name and keeps the rest", () => {
    expect(create.examples.map((e) => [e.name, e.response?.status ?? null])).toEqual([
      ["draft", null],
      ["small", 201],
      ["big", 201],
      ["400 Bad Request", 400],
    ]);
    const [, small, big, bad] = create.examples;
    expect(small).toMatchObject({
      summary: "One item",
      body: { type: "json", text: '{\n  "qty": 1\n}' },
      response: {
        statusText: "Created",
        headers: [{ key: "Content-Type", value: "application/json" }],
        body: { type: "json", text: '{\n  "id": 1\n}' },
      },
    });
    expect(big.summary).toBe("Bulk");
    // An unpaired response example sends the request's own body.
    expect(bad).toMatchObject({ summary: "Invalid", body: create.body, response: { body: { type: "json", text: '{\n  "error": "qty"\n}' } } });
    expect(notes.join("\n")).toMatch(/"default" responses aren't imported/);
  });
});
