// Linux task side of the stdio bridge. No credentials or outbound network.
const http = require('node:http')
const { spawn } = require('node:child_process')
const readline = require('node:readline')
const fs = require('node:fs')
const input = readline.createInterface({input:process.stdin})
let next = 0
const clients = new Map()
const send = value => process.stdout.write(JSON.stringify(value)+'\n')
const server = http.createServer((req,res)=>{
  if (clients.size>=12) return res.writeHead(429).end()
  const parts=[]
  let n=0
  req.on('data',b=>{n+=b.length;if(n>8*1024*1024)req.destroy();else parts.push(b)})
  req.on('end',()=>{
    const id=++next
    clients.set(id,res)
    res.on('close',()=>clients.delete(id))
    send({id,path:req.url,data:Buffer.concat(parts).toString('base64')})
  })
})
input.once('line',line=>{
  const {engine,model,prompt}=JSON.parse(line)
  input.on('line',l=>{
    const {id,code,content,chunk,end}=JSON.parse(l)
    const res=clients.get(id)
    if(!res) return
    if(code) res.writeHead(code,{'content-type':content||'application/octet-stream'})
    if(chunk) res.write(Buffer.from(chunk,'base64'))
    if(end) res.end()
  })
  server.listen(8787,'127.0.0.1',()=>{
    const base='http://127.0.0.1:8787'
    const env={...process.env,CI:'true',DISABLE_AUTOUPDATER:'1',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',
      ANTHROPIC_BASE_URL:base,ANTHROPIC_AUTH_TOKEN:'task-local',ANTHROPIC_API_KEY:'',
      NPM_CONFIG_REGISTRY:base+'/npm/',NPM_CONFIG_AUDIT:'false',NPM_CONFIG_FUND:'false',
      PIP_INDEX_URL:base+'/simple/',PIP_TRUSTED_HOST:'127.0.0.1',PIP_DISABLE_PIP_VERSION_CHECK:'1',LILE_TOKEN:'task-local'}
    // The outer Docker boundary enforces the sandbox. No host credentials enter.
    const args=engine==='claude'?
      ['-p','--verbose','--bare','--output-format','stream-json','--include-partial-messages','--model',model,'--dangerously-skip-permissions','--max-turns','14']:
      ['exec','--json','--ephemeral','--skip-git-repo-check','--dangerously-bypass-approvals-and-sandbox','-m',model,
       '-c','model_provider="lile"','-c','model_providers.lile={name="lile",base_url="'+base+'/v1",env_key="LILE_TOKEN",wire_api="responses",request_max_retries=1,stream_max_retries=1}','-c','model_reasoning_effort="low"','-c','web_search="disabled"','-']
    // Native tools are exposed only for a task whose host broker was injected.
    // The shim routes requests back through the target-bound approval broker.
    if(fs.existsSync('/tmp/native-mcp.json')&&fs.existsSync('/tmp/native-mcp.cjs')){
      if(engine==='claude') args.push('--mcp-config','/tmp/native-mcp.json')
      else args.push('-c','mcp_servers.native-tools.command="node"','-c','mcp_servers.native-tools.args=["/tmp/native-mcp.cjs"]')
    }
    const child=spawn(engine,args,{env})
    child.stdin.on('error',()=>{})
    child.stdin.end(prompt)
    readline.createInterface({input:child.stdout}).on('line',line=>send({out:line}))
    let err=''
    child.stderr.on('data',b=>err=(err+b.toString()).slice(-1500))
    child.on('error',e=>{send({err:e.message});process.exitCode=1;server.close();input.close()})
    child.on('close',code=>{
      if(code!==0) send({err:err||'Agent stopped ('+code+')'})
      process.stdout.write('',()=>process.exit(code===0?0:1))
    })
  })
})
