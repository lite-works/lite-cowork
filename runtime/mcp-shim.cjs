// Task-scoped native MCP bridge. The host owns tool selection, validation and
// approval. This shim only translates MCP stdio frames to the task relay.
const http = require('node:http')
const readline = require('node:readline')

const input = readline.createInterface({input: process.stdin})
const send = value => process.stdout.write(JSON.stringify(value) + '\n')
const bridge = {host: '127.0.0.1', port: 8787}

const forward = (path, data) => new Promise(resolve => {
  const body = JSON.stringify(data || {})
  const request = http.request({
    host: bridge.host,
    port: bridge.port,
    path,
    method: 'POST',
    headers: {'content-type': 'application/json', 'content-length': Buffer.byteLength(body)},
  }, response => {
    const chunks = []
    response.on('data', chunk => chunks.push(chunk))
    response.on('end', () => resolve({code: response.statusCode, text: Buffer.concat(chunks).toString('utf8')}))
  })
  request.on('error', () => resolve({code: 502, text: JSON.stringify({error: 'native task bridge unavailable'})}))
  request.end(body)
})

input.on('line', async line => {
  let request
  try { request = JSON.parse(line) }
  catch { send({jsonrpc: '2.0', id: null, error: {code: -32700, message: 'parse error'}}); return }
  const id = request.id
  if (id === undefined) return
  if (request.method === 'initialize') {
    send({jsonrpc: '2.0', id, result: {protocolVersion: '2025-06-18', capabilities: {tools: {}}, serverInfo: {name: 'native-tools', version: '1'}}})
    return
  }
  if (request.method === 'ping') { send({jsonrpc: '2.0', id, result: {}}); return }
  if (request.method === 'tools/list') {
    const answer = await forward('/native-tools/list', {})
    let result = {}
    try { result = JSON.parse(answer.text) } catch { result = {tools: []} }
    send({jsonrpc: '2.0', id, result: answer.code < 400 ? result : {tools: []}})
    return
  }
  if (request.method === 'tools/call') {
    const answer = await forward('/native-tools/call', {name: request.params?.name || '', arguments: request.params?.arguments || {}})
    send({jsonrpc: '2.0', id, result: {content: [{type: 'text', text: answer.text || ''}], isError: answer.code >= 400}})
    return
  }
  send({jsonrpc: '2.0', id, error: {code: -32601, message: 'unsupported method'}})
})
