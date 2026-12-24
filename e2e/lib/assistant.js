// An outside assistant, as plain HTTP against /mcp: what a client sends, in either of the two
// protocol versions the clients speak, and nothing the app would not get from one.
export const PROTOCOLS = ['2026-07-28', '2025-06-18']

const CLIENT = { name: 'claude-code', version: '0.0.0-e2e' }

/** The request one JSON-RPC call makes: headers and body. */
function request(protocol, token, method, params) {
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-protocol-version': protocol,
    ...(token && { authorization: `Bearer ${token}` }),
  }
  if (protocol === '2026-07-28') {
    // Stateless: each request says who it is from, and repeats its method in a header.
    headers['mcp-method'] = method
    if (params.name) headers['mcp-name'] = params.name
    params = {
      ...params,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': protocol,
        'io.modelcontextprotocol/clientInfo': CLIENT,
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    }
  } else {
    headers['user-agent'] = `${CLIENT.name}/${CLIENT.version}`
  }
  return { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }
}

/** One call: the HTTP status and the parsed body, whatever they are. */
export async function send(url, { token, method = 'tools/list', params = {}, protocol = PROTOCOLS[0], headers = {} }) {
  const made = request(protocol, token, method, params)
  const res = await fetch(`${url}/mcp`, { ...made, headers: { ...made.headers, ...headers } })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}

/** An assistant that holds `token`. A refusal by a tool is returned, any other failure throws. */
export function assistant(url, token, protocol = PROTOCOLS[0]) {
  async function rpc(method, params) {
    const { status, body } = await send(url, { token, method, params, protocol })
    if (status !== 200 || body.error) throw new Error(`${method} -> ${status}: ${JSON.stringify(body)}`)
    return body.result
  }
  async function call(name, args = {}) {
    const result = await rpc('tools/call', { name, arguments: args })
    if (result.isError) return { refused: result.content[0].text }
    return result.structuredContent
  }
  return {
    call,
    tools: async () => (await rpc('tools/list', {})).tools,
    /** What `get_change` says became of a change this assistant asked for. */
    outcome: async (changeId) => (await call('get_change', { id: changeId })).facts.status,
  }
}
