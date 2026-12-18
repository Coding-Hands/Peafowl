import { describe, expect, it } from "vitest";
import { emptyRequest } from "../lib/http";
import { assertionToTest, exportBruno, importBruno, parseBru, serializeBru } from "./bruno";
import type { ExportData, PlanFolder, PlanRequest } from "./plan";

const getUser = `meta {
  name: Get user
  type: http
  seq: 2
}

get {
  url: {{baseUrl}}/users/:id?expand=roles
  body: none
  auth: bearer
}

params:query {
  expand: roles
  ~debug: 1
}

params:path {
  id: 7
}

headers {
  Accept: application/json
  ~X-Off: 1
}

auth:bearer {
  token: {{token}}
}

vars:pre-request {
  tenant: acme
}

vars:post-response {
  userName: res.body.name
}

assert {
  res.status: eq 200
  res.body.roles: isArray
  res.body.name: startsWith "A"
  ~res.body.age: gt 18
  res.body.x: weirdOp 1
}

script:pre-request {
  req.setHeader("X-Trace", "1");
}

script:post-response {
  bru.setVar("id", res.body.id);
}

tests {
  test("has id", function () {
    expect(res.body.id).to.exist;
  });
}

docs {
  Gets a user.

  Second paragraph.
}
`;

const createUser = `meta {
  name: Create user
  type: http
  seq: 1
}

post {
  url: {{baseUrl}}/users
  body: json
  auth: inherit
}

body:json {
  {
    "name": "Ann"
  }
}
`;

const upload = `meta {
  name: Upload
  seq: 1
}

put {
  url: {{baseUrl}}/files
  body: multipartForm
  auth: digest
}

body:multipart-form {
  file: @file(/tmp/a.png)
  note: hello
  ~skip: x
}
`;

const files = [
  { path: "bruno.json", text: '{ "version": "1", "name": "Users API", "type": "collection" }' },
  {
    path: "collection.bru",
    text: "headers {\n  X-Team: core\n}\n\nauth {\n  mode: basic\n}\n\nauth:basic {\n  username: admin\n  password: {{pw}}\n}\n\nvars:pre-request {\n  baseUrl: https://users.test\n}\n\nscript:pre-request {\n  console.log('c');\n}\n",
  },
  { path: "environments/Local.bru", text: "vars {\n  baseUrl: http://localhost:3000\n  ~old: x\n}\nvars:secret [\n  token,\n  pw\n]\n" },
  { path: "users/folder.bru", text: "meta {\n  name: User endpoints\n  seq: 1\n}\n\nauth {\n  mode: inherit\n}\n" },
  { path: "users/Get user.bru", text: getUser },
  { path: "users/Create user.bru", text: createUser },
  { path: "Upload.bru", text: upload },
];

describe(".bru syntax", () => {
  it("parses dict, text and list blocks", () => {
    const blocks = parseBru(getUser);
    expect(blocks.map((b) => b.name)).toEqual([
      "meta",
      "get",
      "params:query",
      "params:path",
      "headers",
      "auth:bearer",
      "vars:pre-request",
      "vars:post-response",
      "assert",
      "script:pre-request",
      "script:post-response",
      "tests",
      "docs",
    ]);
    expect(blocks[2]).toEqual({ name: "params:query", kind: "dict", pairs: [{ key: "expand", value: "roles", enabled: true }, { key: "debug", value: "1", enabled: false }] });
    expect(blocks[11]).toMatchObject({ kind: "text", text: 'test("has id", function () {\n  expect(res.body.id).to.exist;\n});' });
    expect(parseBru("vars:secret [\n  a,\n  b\n]\n")).toEqual([{ name: "vars:secret", kind: "list", items: ["a", "b"] }]);
  });

  it("round-trips through serialization, including multi-line values", () => {
    const blocks = parseBru(getUser);
    expect(parseBru(serializeBru(blocks))).toEqual(blocks);
    const multi = serializeBru([{ name: "vars", kind: "dict", pairs: [{ key: "a", value: "line 1\nline 2", enabled: true }, { key: "b:c", value: "x", enabled: true }] }]);
    expect(parseBru(multi)).toEqual([
      {
        name: "vars",
        kind: "dict",
        pairs: [
          { key: "a", value: "line 1\nline 2", enabled: true },
          { key: "b:c", value: "x", enabled: true },
        ],
      },
    ]);
  });

  it("converts assertions", () => {
    expect(assertionToTest("res.status", "eq 200")).toBe('test("res.status eq 200", () => {\n  expect(res.status).to.eql(200);\n});');
    expect(assertionToTest("res.body.tags", "in a, b")).toContain('expect(res.getBody().tags).to.be.oneOf(["a", "b"])');
    expect(assertionToTest("res.body.n", "between 1, 5")).toContain("to.be.within(1, 5)");
    expect(assertionToTest("res.status", "bogus 1")).toBeNull();
  });
});

describe("Bruno import", () => {
  const { plan, notes } = importBruno(files, "users-api");

  it("maps the collection, folders (by seq) and environments", () => {
    expect(plan.name).toBe("Users API");
    expect(plan.headers).toEqual([{ key: "X-Team", value: "core" }]);
    expect(plan.auth).toEqual({ type: "basic", username: "admin", password: "{{pw}}" });
    expect(plan.variables).toEqual([{ name: "baseUrl", value: "https://users.test" }]);
    expect(plan.source).toEqual({ format: "bruno", scripts: { preRequest: "console.log('c');" } });
    // Upload (seq 1) and the folder (seq 1) tie: sorted by name.
    expect(plan.items.map((i) => i.name)).toEqual(["Upload", "User endpoints"]);
    const folder = plan.items[1] as PlanFolder;
    expect(folder.auth).toEqual({ type: "inherit" });
    expect(folder.items.map((i) => i.name)).toEqual(["Create user", "Get user"]);
    expect(plan.environments).toEqual([
      {
        name: "Local",
        variables: [
          { name: "baseUrl", value: "http://localhost:3000", secret: false, enabled: true },
          { name: "old", value: "x", secret: false, enabled: false },
          { name: "token", value: "", secret: true, enabled: true },
          { name: "pw", value: "", secret: true, enabled: true },
        ],
      },
    ]);
  });

  it("maps requests, converting assertions and post-response variables to code", () => {
    const folder = plan.items[1] as PlanFolder;
    const [create, get] = folder.items as PlanRequest[];
    expect(create.body).toEqual({ type: "json", text: '{\n  "name": "Ann"\n}' });
    expect(create.auth).toEqual({ type: "inherit" });
    expect(get.method).toBe("GET");
    expect(get.url).toBe("{{baseUrl}}/users/{{id}}?expand=roles");
    expect(get.disabledParams).toEqual([{ key: "debug", value: "1", index: 1 }]);
    expect(create.disabledParams).toBeUndefined();
    expect(get.variables).toEqual([{ name: "id", value: "7" }, { name: "tenant", value: "acme" }]);
    expect(get.headers).toEqual([{ key: "Accept", value: "application/json" }, { key: "X-Off", value: "1", enabled: false }]);
    expect(get.auth).toEqual({ type: "bearer", token: "{{token}}" });
    expect(get.description).toBe("Gets a user.\n\nSecond paragraph.");
    expect(get.scripts.preRequest).toBe('req.setHeader("X-Trace", "1");');
    const post = get.scripts.postResponse;
    expect(post).toContain('bru.setVar("id", res.getBody().id);');
    expect(post).toContain('vars.set("userName", res.getBody().name);');
    expect(post).toContain("expect(res.status).to.eql(200)");
    expect(post).toContain('expect(String(res.getBody().name).startsWith("A")).to.be.true');
    expect(post).toContain("// test(\"res.body.age gt 18\"");
    expect(post).toContain("// res.body.x: weirdOp 1");
    expect(post).toContain("expect(res.getBody().id).to.exist");

    const up = plan.items[0] as PlanRequest;
    expect(up.body).toEqual({ type: "multipart", fields: [{ key: "file", value: "/tmp/a.png", type: "file" }, { key: "note", value: "hello" }, { key: "skip", value: "x", enabled: false }] });
    expect(up.auth).toEqual({ type: "none" });
  });

  it("reports what isn't supported", () => {
    const all = notes.join("\n");
    expect(all).toMatch(/digest authentication/);
    expect(all).not.toMatch(/Disabled query parameters/);
    expect(all).toMatch(/weirdOp/);
    expect(all).toMatch(/secret variables were created without values/);
    expect(all).toMatch(/Collection-level scripts/);
  });
});

describe("Bruno export", () => {
  const data: ExportData = {
    kind: "collection",
    problems: [],
    environments: [{ name: "Dev", variables: [{ name: "baseUrl", value: "http://localhost", secret: false, enabled: true }, { name: "token", value: "", secret: true, enabled: true }] }],
    root: {
      path: "collections/Users",
      name: "Users: API",
      description: "All users",
      headers: [{ key: "X-Team", value: "core" }],
      auth: { type: "apiKey", key: "X-Key", value: "{{key}}", in: "header" },
      variables: [{ name: "baseUrl", value: "https://users.test" }],
      items: [
        {
          kind: "folder",
          path: "collections/Users/Admin",
          name: "Admin",
          description: "",
          headers: [],
          auth: { type: "none" },
          variables: [],
          items: [
            {
              kind: "request",
              path: "x",
              doc: {
                ...emptyRequest(),
                name: "Get user",
                url: "{{baseUrl}}/users/{{id}}?expand=roles",
                disabledParams: [{ key: "debug", value: "1", index: 0 }],
                variables: [{ name: "id", value: "7" }, { name: "tenant", value: "acme" }],
                headers: [{ key: "Accept", value: "application/json" }],
                auth: { type: "bearer", token: "{{token}}" },
                scripts: { preRequest: 'vars.set("t", "1");', postResponse: 'test("ok", () => expect(res.status).to.equal(200));' },
                description: "Docs here",
              },
            },
            { kind: "request", path: "y", doc: { ...emptyRequest(), name: "Get user", method: "POST", url: "/x", body: { type: "json", text: '{\n  "a": 1\n}' } } },
          ],
        },
      ],
    },
  };
  const out = exportBruno(data);
  const file = (p: string) => out.files.find((f) => f.path === p)?.text ?? "";

  it("writes the collection layout", () => {
    expect(out.folderName).toBe("Users- API");
    expect(out.files.map((f) => f.path)).toEqual([
      "bruno.json",
      "collection.bru",
      "Admin/folder.bru",
      "Admin/Get user.bru",
      "Admin/Get user 2.bru",
      "environments/Dev.bru",
    ]);
    expect(JSON.parse(file("bruno.json"))).toMatchObject({ version: "1", name: "Users: API", type: "collection" });
    expect(file("collection.bru")).toContain("auth {\n  mode: apikey\n}");
    expect(file("environments/Dev.bru")).toBe("vars {\n  baseUrl: http://localhost\n}\n\nvars:secret [\n  token\n]\n");
    expect(out.notes.join("\n")).toMatch(/Secret values aren't exported/);
  });

  it("writes requests that import back the same", () => {
    const req = file("Admin/Get user.bru");
    expect(req).toContain("get {\n  url: {{baseUrl}}/users/:id?expand=roles\n  body: none\n  auth: bearer\n}");
    expect(req).toContain("params:query {\n  ~debug: 1\n  expand: roles\n}");
    expect(req).toContain("params:path {\n  id: 7\n}");
    expect(req).toContain('script:pre-request {\n  bru.setVar("t", "1");\n}');

    const back = importBruno(out.files, "x");
    expect(back.plan.name).toBe("Users: API");
    expect(back.plan.auth).toEqual({ type: "apiKey", key: "X-Key", value: "{{key}}", in: "header" });
    expect(back.plan.headers).toEqual([{ key: "X-Team", value: "core" }]);
    const admin = back.plan.items[0] as PlanFolder;
    expect(admin.auth).toEqual({ type: "none" });
    const [get, post] = admin.items as PlanRequest[];
    expect(get.url).toBe("{{baseUrl}}/users/{{id}}?expand=roles");
    expect(get.variables).toEqual([{ name: "id", value: "7" }, { name: "tenant", value: "acme" }]);
    expect(get.disabledParams).toEqual([{ key: "debug", value: "1", index: 0 }]);
    expect(get.scripts.postResponse).toBe('test("ok", () => expect(res.status).to.equal(200));');
    expect(get.description).toBe("Docs here");
    expect(post.body).toEqual({ type: "json", text: '{\n  "a": 1\n}' });
    expect(back.plan.environments[0].variables.map((v) => [v.name, v.secret])).toEqual([["baseUrl", false], ["token", true]]);
  });
});

describe("Bruno examples", () => {
  // Laid out the way Bruno writes examples: two-space levels, `key: {`
  // sections, and response content between ''' lines.
  const createOrder = `meta {
  name: Create order
  type: http
  seq: 1
}

post {
  url: {{baseUrl}}/orders/:shop
  body: json
  auth: none
}

params:path {
  shop: main
}

body:json {
  {
    "qty": 1
  }
}

example {
  name: Created
  description: A new order

  request: {
    url: {{baseUrl}}/orders/:shop
    method: post
    mode: json
    headers: {
      X-Mode: test
      ~X-Off: 1
    }

    body:json: {
      {
        "qty": 2
      }
    }
  }

  response: {
    headers: {
      content-type: application/json
    }

    status: {
      code: 201
      text: Created
    }

    body: {
      type: json
      content: '''
        {
          "id": 9
        }
      '''
    }
  }
}

example {
  name: Created

  request: {
    url: {{baseUrl}}/orders/:shop
    method: post
    mode: none
  }

  response: {
    status: {
      code: 409
    }
  }
}
`;
  const files = [
    { path: "bruno.json", text: JSON.stringify({ version: "1", name: "Shop", type: "collection" }) },
    { path: "Create order.bru", text: createOrder },
  ];
  const created = (plan: { items: unknown[] }) => plan.items[0] as PlanRequest;

  it("imports examples with their request and response", () => {
    const { plan } = importBruno(files, "shop");
    expect(created(plan).examples).toEqual([
      {
        name: "Created",
        summary: "A new order",
        method: "POST",
        url: "{{baseUrl}}/orders/{{shop}}",
        headers: [{ key: "X-Mode", value: "test" }, { key: "X-Off", value: "1", enabled: false }],
        body: { type: "json", text: '{\n  "qty": 2\n}' },
        response: {
          status: 201,
          statusText: "Created",
          headers: [{ key: "content-type", value: "application/json" }],
          body: { type: "json", text: '{\n  "id": 9\n}' },
        },
      },
      {
        name: "Created 2",
        summary: "",
        method: "POST",
        url: "{{baseUrl}}/orders/{{shop}}",
        headers: [],
        body: { type: "none" },
        response: { status: 409, statusText: "", headers: [], body: { type: "none" } },
      },
    ]);
  });

  it("exports examples in Bruno's layout and imports them back the same", () => {
    const { plan } = importBruno(files, "shop");
    const r = created(plan);
    const doc = { ...emptyRequest(), name: r.name, method: r.method, url: r.url, body: r.body, variables: r.variables, examples: r.examples ?? [] };
    const out = exportBruno({
      kind: "collection",
      problems: [],
      environments: [],
      root: { path: "collections/Shop", name: "Shop", description: "", headers: [], auth: { type: "none" }, variables: [], items: [{ kind: "request", path: "x", doc }] },
    });
    const text = out.files.find((f) => f.path === "Create order.bru")!.text;
    expect(text).toContain(
      [
        "example {",
        "  name: Created",
        "  description: A new order",
        "",
        "  request: {",
        "    url: {{baseUrl}}/orders/:shop",
        "    method: post",
        "    mode: json",
        "    headers: {",
        "      X-Mode: test",
        "      ~X-Off: 1",
        "    }",
        "    body:json: {",
        "      {",
        '        "qty": 2',
        "      }",
        "    }",
        "  }",
        "",
        "  response: {",
        "    headers: {",
        "      content-type: application/json",
        "    }",
        "",
        "    status: {",
        "      code: 201",
        "      text: Created",
        "    }",
        "",
        "    body: {",
        "      type: json",
        "      content: '''",
        "        {",
        '          "id": 9',
        "        }",
        "      '''",
        "    }",
        "  }",
        "}",
      ].join("\n"),
    );
    expect(out.notes.join("\n")).not.toMatch(/example/i);
    const back = importBruno(out.files, "shop");
    expect(created(back.plan).examples).toEqual(r.examples);
  });
});
