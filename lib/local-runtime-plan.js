'use strict';
// Canonical selected local runtime plan; shared by acquisition and lease handoff.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {digest,without}=require('./local-runtime-registry.js');
const pos=(n,max=2147483647)=>{if(!/^\d+$/.test(String(n))||!Number.isSafeInteger(Number(n))||Number(n)<1||Number(n)>max)throw Error('invalid local runtime number');
 return Number(n);};
const real=p=>fs.realpathSync(p);
function executable(value){if(typeof value!=='string'||!value||/[\0\r\n]/.test(value))throw Error('invalid local executable');
 const candidates=path.isAbsolute(value)?[value]:value.includes('/')?[]:(process.env.PATH||'').split(path.delimiter).map(p=>path.join(p,value));
 for(const p of candidates)try{fs.accessSync(p,fs.constants.X_OK);
 if(fs.statSync(p).isFile())return real(p);}catch{}throw Error('local executable is not installed: '+value);}
function plan(value){
 if(!value||value.schema!==1||!['mlx-vlm','llama-cpp','splash','bonsai'].includes(value.provider)||!['mlx-vlm','llama-cpp','splash'].includes(value.backend)||value.provider!=='bonsai'&&value.provider!==value.backend||value.provider==='bonsai'&&value.backend==='splash')throw Error('invalid local backend binding');
 if(typeof value.id!=='string'||!value.id||value.id.length>512||!/^[A-Za-z0-9._:/@\[\]-]+$/.test(value.id)||!path.isAbsolute(value.source)||!/^[a-f0-9]{64}$/.test(value.profileSha256))throw Error('invalid local model binding');
 if(value.backend==='splash'&&value.id.split('/').some(part=>!part||part==='.'||part==='..'))throw Error('Splash public model ID cannot contain empty or relative path segments');
 for(const field of ['draft','mmproj'])if(value[field]&&!path.isAbsolute(value[field]))throw Error('local sources must be absolute');
 const p={...value,source:real(value.source),draft:value.draft?real(value.draft):null,mmproj:value.mmproj?real(value.mmproj):null};
 p.nativePort=pos(p.nativePort,65535);
 p.adapterPort=pos(p.adapterPort,65535);
 if(p.nativePort===p.adapterPort)throw Error('local ports must be distinct');
 if(p.backend==='llama-cpp'?!fs.statSync(p.source).isFile()||path.extname(p.source).toLowerCase()!=='.gguf':p.backend==='mlx-vlm'?!fs.statSync(p.source).isDirectory():!fs.statSync(p.source).isDirectory()&&!fs.statSync(p.source).isFile())throw Error('invalid local model source');
 for(const k of ['contextTokens','maxOutputTokens'])if(p[k]!=null)p[k]=pos(p[k],100000000);
 if(!Array.isArray(p.extraArgs)||p.extraArgs.some(x=>typeof x!=='string'||/[\0\r\n]/.test(x)))throw Error('invalid local tuning arguments');
 const reserved=new Set(['--host','--port','--alias','--model','-m','--model-dir','--draft-model','--model-draft','--spec-draft-model','--mmproj','--api-key','--served-model-name','--announce-served-name','--log-file','--logdir','--log-file-prefix','--api-key-file','--models-dir','--models-preset','--model-url','-mu','-hf','--download','--url','--ssl-key-file','--ssl-cert-file']);
 if(p.extraArgs.some(x=>reserved.has(x.split('=')[0])||x.startsWith('--hf-')||x==='-p'))throw Error('tuning cannot override managed source or listener');
 if(p.draft&&(p.backend==='llama-cpp'?!fs.statSync(p.draft).isFile():!fs.statSync(p.draft).isDirectory()))throw Error('invalid local draft source');
 if(p.mmproj&&(p.backend==='mlx-vlm'||!fs.statSync(p.mmproj).isFile()))throw Error('GGUF projector is not supported by this backend');
 if(p.draft&&p.backend==='llama-cpp'&&!p.extraArgs.some(x=>x==='--spec-type'||x.startsWith('--spec-type=')))throw Error('llama.cpp draft requires explicit per-model --spec-type tuning');
 p.binary=executable(p.backend==='mlx-vlm'?(p.python||'python3'):(p.binary||(p.backend==='splash'?'splash':'llama-server')));
 p.binding=digest(without(p,'binding'));
 return p;
}
// The public API label may use crouter's broader canonical ID syntax.
// Splash's engine ID remains a valid owner/repo[:variant] independently.
function engineId(id){
 const candidate=id.includes('/')?id:'splash/'+id;
 const [repo,variant,...rest]=candidate.split(':');
 const valid=/^[A-Za-z0-9_](?:[A-Za-z0-9._-]*[A-Za-z0-9_])?\/[A-Za-z0-9_](?:[A-Za-z0-9._-]{0,94}[A-Za-z0-9_])?$/.test(repo)&&!repo.includes('--')&&!repo.includes('..')&&!repo.endsWith('.git')&&rest.length===0&&(variant===undefined||/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(variant)&&!variant.includes('..'));
 return valid?candidate:'splash/local-'+crypto.createHash('sha256').update(id).digest('hex').slice(0,24);
}
function nativeArgs(p){let a;
 if(p.backend==='splash'){const native=engineId(p.id);a=['serve',...p.extraArgs,'--model',native,'--model-dir',p.source,'--host','127.0.0.1','--port',String(p.nativePort)];
 if(native!==p.id)a.push('--served-model-name',p.id,'--announce-served-name');}
 else if(p.backend==='mlx-vlm')a=['-m','mlx_vlm.server',...p.extraArgs,'--model',p.source,'--host','127.0.0.1','--port',String(p.nativePort)];
 else a=[...p.extraArgs,'--model',p.source,'--alias',p.id,'--host','127.0.0.1','--port',String(p.nativePort),'--offline'];
 if(p.draft)a.push(p.backend==='llama-cpp'?'--spec-draft-model':'--draft-model',p.draft);
 if(p.mmproj)a.push('--mmproj',p.mmproj);
 return a;
}
module.exports={pos,plan,engineId,nativeArgs};
