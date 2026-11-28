# GraphQL, WebSocket and server-sent events

## GraphQL

Choose **GraphQL** as a request's body type to edit a query and its
variables (JSON) separately. The request is sent as a JSON body,
`{ "query": …, "variables": … }`, with `Content-Type: application/json`
unless you set another. `{{variables}}` work in both the query and the
variables. Variables that aren't valid JSON are reported before sending.

On disk the body is stored as
`{ "type": "graphql", "query": "…", "variables": { … } }`. Postman and Bruno
GraphQL requests import and export as GraphQL bodies; OpenAPI export
describes them as JSON request bodies.

Not yet: schema introspection, query autocompletion and subscriptions over
WebSocket.

## WebSocket

Switch a request from **HTTP** to **WebSocket** in the request bar
(stored as `"protocol": "websocket"` in the request file; the tree shows
**WS**). A WebSocket request has a URL (`ws://` or `wss://`), headers,
auth, variables and a saved **message**.

- **Connect** (or `Mod+Enter`) opens the connection. The URL, headers and
  auth resolve exactly as for HTTP requests: variables from every scope,
  inherited collection and folder headers, and Basic/Bearer/API key/OAuth 2.0
  headers or query parameters. A `Sec-WebSocket-Protocol` header requests a
  subprotocol.
- Once connected, **Send message** (or `Mod+Enter`) sends the Message tab's
  text or JSON, with `{{variables}}` substituted.
- The response area shows the connection status and a log of sent and
  received messages with timestamps (JSON is pretty-printed; binary messages
  show their size). The log keeps the last 2,000 entries.
- The request's Settings tab applies: the timeout limits the handshake, and
  certificate checks can be turned off for local servers.
- Closing the tab or the workspace closes its connection.

Not yet: sending binary messages, proxies for WebSocket connections, and
scripts (pre-request and post-response scripts don't run for WebSocket
requests). The collection runner skips WebSocket requests.

## Server-sent events

A response with `Content-Type: text/event-stream` is shown as it arrives:
the response area lists events while they stream in, and **Stop** ends the
stream while keeping what was received. The request's timeout applies only
until the stream starts. Finished or stopped streams have an **Events** tab
(event name, id, retry and data, with JSON pretty-printed) next to the raw
body.

In the collection runner, event streams are read to the end (or until the
timeout), like any other response.

## Other protocols

gRPC and MQTT aren't supported. The plan (§6.8) lists them as candidates if
there's demand.
