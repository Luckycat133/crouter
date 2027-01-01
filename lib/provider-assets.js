#!/usr/bin/env node
// Render provider-owned MCP profiles into a new, caller-owned temporary file.
// Secrets arrive only through the process environment and are never printed.

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {safeUrl,validCredential}=require('./catalog-scope.js');

function fail(message) {
  process.stderr.write('provider-assets: ' + message + '\n');
  process.exit(2);
}

const [command, profile, outputPath] = process.argv.slice(2);
if (command !== 'render' || !profile || !outputPath) {
  fail('usage: provider-assets.js render <profile> <output-file>');
}

const planToken = process.env.CR_PLAN_TOKEN || '';
const apiToken = process.env.CR_API_TOKEN || '';
const activeToken = planToken || apiToken;
const mcpServers = {};
function requireToken(token) {
  if(!validCredential(token))fail('invalid provider MCP credential');
  return token;
}

if (profile === 'minimax') {
  if (planToken) {
    mcpServers['crouter-minimax-token-plan'] = {
      command: 'uvx',
      args: ['minimax-coding-plan-mcp==0.0.5', '-y'],
      env: {
        MINIMAX_API_KEY: requireToken(planToken),
        MINIMAX_API_HOST: 'https://api.minimax.cn',
      },
    };
  }
} else if (profile === 'zai') {
  if (activeToken) {
    const bearerHeaders = {Authorization: 'Bearer ' + requireToken(activeToken)};
    mcpServers['crouter-zai-vision'] = {
      type: 'stdio',
      command: 'npx',
      args: ['-y', '@z_ai/mcp-server@0.1.4'],
      env: {Z_AI_API_KEY: activeToken, Z_AI_MODE: 'ZAI'},
    };
    mcpServers['crouter-zai-web-search'] = {
      type: 'http',
      url: 'https://api.z.ai/api/mcp/web_search_prime/mcp',
      headers: bearerHeaders,
    };
    mcpServers['crouter-zai-web-reader'] = {
      type: 'http',
      url: 'https://api.z.ai/api/mcp/web_reader/mcp',
      headers: bearerHeaders,
    };
    mcpServers['crouter-zai-zread'] = {
      type: 'http',
      url: 'https://api.z.ai/api/mcp/zread/mcp',
      headers: bearerHeaders,
    };
  }
} else if (profile === 'dashscope') {
  if (apiToken) {
    mcpServers['crouter-dashscope-web-search'] = {
      type: 'http',
      url: 'https://dashscope.aliyuncs.com/api/v1/mcps/WebSearch/mcp',
      headers: {Authorization: 'Bearer ' + requireToken(apiToken)},
    };
  }
} else if (profile === 'dashscope-coding') {
  if (planToken) {
    mcpServers['crouter-dashscope-web-search'] = {
      type: 'http',
      url: 'https://dashscope.aliyuncs.com/api/v1/mcps/WebSearch/mcp',
      headers: {Authorization: 'Bearer ' + requireToken(planToken)},
    };
  }
} else if (profile === 'stepfun') {
  if (planToken) {
    mcpServers['crouter-stepfun-web-search'] = {
      type: 'http',
      url: 'https://api.stepfun.com/step_plan/v1/mcp/web_search/mcp',
      headers: {Authorization: 'Bearer ' + requireToken(planToken)},
    };
  }
} else if (profile === 'aihubmix') {
  if (apiToken) {
    mcpServers['crouter-aihubmix-api'] = {
      type: 'http',
      url: 'https://aihubmix.com/mcp/',
      headers: {Authorization: 'Bearer ' + requireToken(apiToken)},
    };
  }
} else if (profile === 'ppio') {
  mcpServers['crouter-ppio-cloud'] = {
    type: 'http',
    url: 'https://mcp.ppio.com/mcp',
  };
} else if (profile === 'tencent' || profile === 'tencent-coding') {
  const endpoint = process.env.CR_TENCENT_MCP_URL || '';
  if (endpoint) {
    let parsed;
    try {
      parsed = safeUrl(endpoint);
    } catch (error) {
      fail('TENCENT_MCP_URL is not a valid URL');
    }
    if (
      endpoint.length>8192 || parsed.protocol !== 'https:' ||
      parsed.hostname !== 'mcp-api.tencent-cloud.com' ||
      parsed.port ||
      parsed.username ||
      parsed.password
    ) {
      fail('TENCENT_MCP_URL must use https://mcp-api.tencent-cloud.com');
    }
    mcpServers['crouter-tencent-web-search'] = {type: 'sse', url: endpoint};
  }
} else if (profile === 'qiniu') {
  const declared=process.env.CR_QINIU_MCP_URLS||'';
  if(declared.length>65536)fail('QINIU_MCP_URLS exceeds its limit');
  const endpoints=[...new Set(declared.split(/\s+/).filter(Boolean))];
  if(endpoints.length>64)fail('QINIU_MCP_URLS exceeds its endpoint limit');
  endpoints.forEach((endpoint, index) => {
    let parsed;
    try {
      parsed = safeUrl(endpoint);
    } catch (error) {
      fail('QINIU_MCP_URLS contains an invalid URL');
    }
    if (
      parsed.protocol !== 'https:' ||
      parsed.hostname !== 'api.qnaigc.com' ||
      parsed.port ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash ||
      !/^\/v1\/mcp\/http-streamable\/[^/]+\/?$/.test(parsed.pathname)
    ) {
      fail('QINIU_MCP_URLS must contain only official https://api.qnaigc.com/v1/mcp/http-streamable/<id> URLs');
    }
    let serviceId;
    try{serviceId=decodeURIComponent(parsed.pathname.replace(/\/$/,'').split('/').at(-1));}catch(_){fail('QINIU_MCP_URLS contains an invalid service id');}
    if(!serviceId||serviceId.length>512||serviceId==='.'||serviceId==='..'||/[\s\x00-\x1f\x7f-\x9f/\\?#%]/u.test(serviceId))fail('QINIU_MCP_URLS contains an invalid service id');
    if (!activeToken) fail('Qiniu MCP requires an active Qiniu credential');
    mcpServers['crouter-qiniu-managed-' + (index + 1)] = {
      type: 'http',
      url: endpoint,
      headers: {Authorization: 'Bearer ' + requireToken(activeToken)},
    };
  });
} else if (profile === 'empty') {
  // An intentionally empty managed profile still lets --strict-mcp-config
  // suppress stale MCPs from another provider session.
} else {
  fail('unknown provider MCP profile');
}

// Explicit, exclusive publication. Mode in writeFile's options does not
// repair an existing public file; never follow a link or truncate another
// file in the name of rendering a session profile.
const bytes=Buffer.from(JSON.stringify({mcpServers},null,2)+'\n');
if(bytes.length>1024*1024)fail('MCP profile exceeds its output limit');
let fd=-1,owned=null;
try {
  const dir=fs.lstatSync(path.dirname(outputPath),{bigint:true});
  if(!dir.isDirectory())throw new Error('invalid MCP output directory');
  const expectedDir=process.env.CR_ASSET_DIR_ID||'';
  if(expectedDir&&(expectedDir!==`${dir.dev}:${dir.ino}`||(dir.mode&0o777n)!==0o700n||
    (typeof process.getuid==='function'&&dir.uid!==BigInt(process.getuid()))))throw new Error('private MCP directory identity mismatch');
  fd=fs.openSync(outputPath,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);
  owned=fs.fstatSync(fd,{bigint:true});
  if(!owned.isFile()||owned.nlink!==1n)throw new Error('invalid MCP output file');
  fs.fchmodSync(fd,0o600);fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);
  const stat=fs.fstatSync(fd,{bigint:true}),current=fs.lstatSync(outputPath,{bigint:true});
  const currentDir=fs.lstatSync(path.dirname(outputPath),{bigint:true});
  if(!current.isFile()||stat.dev!==current.dev||stat.ino!==current.ino||stat.nlink!==1n||
     stat.size!==BigInt(bytes.length)||(stat.mode&0o777n)!==0o600n||dir.dev!==currentDir.dev||dir.ino!==currentDir.ino||
     (expectedDir&&(currentDir.mode&0o777n)!==0o700n))
    throw new Error('MCP output identity changed');
  fs.closeSync(fd);fd=-1;
} catch (_) {
  if(fd!==-1)try{fs.closeSync(fd);}catch(_){}
  if(owned)try{const current=fs.lstatSync(outputPath,{bigint:true});if(current.isFile()&&current.dev===owned.dev&&current.ino===owned.ino&&current.nlink===1n)fs.unlinkSync(outputPath);}catch(_){}
  fail('could not publish provider MCP profile output');
}
