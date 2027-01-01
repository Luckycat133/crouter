// Conservative runtime guard against consecutive identical tool-call loops.
// A repeated text fragment is not itself evidence that an executable tool
// repeated: both sides of each adjacent, single-call/result pair must bind.
import protocol from './local-message-protocol.js';
const {isObject,isIdentifier,isRepresentableNumber}=protocol;

// Compare JSON values irrespective of object key order. Unusually deep or
// non-JSON values are uncertain evidence, not a reason to break execution.
function canonicalJson(value,depth=0) {
  if(depth>128) throw Error('tool loop value too deep');
  if(value===null||typeof value==='string'||typeof value==='boolean')return JSON.stringify(value);
  if(typeof value==='number'&&isRepresentableNumber(value))return JSON.stringify(value);
  if(Array.isArray(value))return '['+value.map(item=>canonicalJson(item,depth+1)).join(',')+']';
  if(!isObject(value))throw Error('not a JSON value');
  return '{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonicalJson(value[key],depth+1)).join(',')+'}';
}
function inputFingerprint(value) {
  try {
    const input=typeof value==='string'?JSON.parse(value||'{}'):value??{};
    return isObject(input)?canonicalJson(input):null;
  } catch (_) {return null;}
}

function singleCall(message) {
  if(!isObject(message)||message.role!=='assistant')return null;
  if(Array.isArray(message.tool_calls)) {
    if(message.tool_calls.length!==1||message.content!=null&&typeof message.content!=='string')return null;
    const tool=message.tool_calls[0];
    if(!isObject(tool)||tool.type!=null&&tool.type!=='function'||!isObject(tool.function))return null;
    const args=inputFingerprint(tool.function.arguments);
    return isIdentifier(tool.id)&&isIdentifier(tool.function.name)&&args!==null
      ? {id:tool.id,name:tool.function.name,args,kind:'openai'}:null;
  }
  if(!Array.isArray(message.content))return null;
  let call;
  for(const block of message.content) {
    if(isObject(block)&&block.type==='tool_use') {
      if(call||!isObject(block.input))return null;
      const args=inputFingerprint(block.input);
      if(!isIdentifier(block.id)||!isIdentifier(block.name)||args===null)return null;
      call={id:block.id,name:block.name,args,kind:'anthropic'};
    } else if(typeof block!=='string'&&(!isObject(block)||!['text','thinking','redacted_thinking'].includes(block.type))) {
      return null;
    }
  }
  return call??null;
}

function resultFingerprint(content,isError=false) {
  if(typeof content!=='string'&&(!Array.isArray(content)||!content.every(block=>
      typeof block==='string'||isObject(block)&&block.type==='text'&&typeof block.text==='string')))return null;
  try {return canonicalJson({is_error:isError,content});}catch (_) {return null;}
}
function matchingTurn(messages,msgIndex) {
  const message=messages[msgIndex],call=singleCall(messages[msgIndex-1]);
  if(!isObject(message)||!call)return null;
  if(call.kind==='openai'&&message.role==='tool'&&call.id===message.tool_call_id&&typeof message.content==='string') {
    const result=resultFingerprint(message.content);
    return result===null?null:{...call,result,msgIndex};
  }
  if(call.kind!=='anthropic'||message.role!=='user'||!Array.isArray(message.content)||message.content.length!==1)return null;
  const block=message.content[0];
  if(!isObject(block)||block.type!=='tool_result'||block.tool_use_id!==call.id||
      block.is_error!==undefined&&typeof block.is_error!=='boolean')return null;
  const result=resultFingerprint(block.content,block.is_error===true);
  return result===null?null:{...call,result,msgIndex,blockIndex:0};
}

export function analyzeTrailingToolLoop(messages) {
  const list=Array.isArray(messages)?messages:[];
  const last=matchingTurn(list,list.length-1);
  if(!last)return {repeatCount:0,toolName:null,lastTurn:null};
  let repeatCount=1;
  for(let end=list.length-3;end>=1;end-=2) {
    const previous=matchingTurn(list,end);
    if(!previous||previous.kind!==last.kind||previous.name!==last.name||
        previous.args!==last.args||previous.result!==last.result)break;
    repeatCount++;
  }
  return {repeatCount,toolName:last.name,lastTurn:last};
}

export function applyToolLoopGuard(payload,options={}) {
  const enabled=options.enabled??(process.env.CROUTER_TOOL_LOOP_GUARD!=='0');
  const nudgeThreshold=options.nudgeThreshold??3;
  const breakThreshold=options.breakThreshold??5;
  const bumpTemperature=options.bumpTemperature??0.8;

  const {repeatCount,toolName,lastTurn}=analyzeTrailingToolLoop(payload?.messages);
  if(!lastTurn||!enabled||repeatCount<nudgeThreshold)return {action:'pass',repeatCount,toolName,payload};
  if(repeatCount>=breakThreshold) {
    return {action:'break',repeatCount,toolName,
      message:`Loop guard stopped execution: identical tool call "${toolName}" repeated ${repeatCount} consecutive times with unchanged output.`};
  }

  // Copy only the path that is changed. Keep the original result blocks,
  // cache metadata and unrelated (potentially large) media/history intact.
  const note=`\n[crouter-loop-guard] You have already executed this exact tool call ${repeatCount} consecutive times with identical output. Do NOT call it again; try a different command/approach or report the result to the user.`;
  const messages=payload.messages.slice(),old=messages[lastTurn.msgIndex];
  if(lastTurn.kind==='openai')messages[lastTurn.msgIndex]={...old,content:old.content+note};
  else {
    const content=old.content.slice(),block=content[lastTurn.blockIndex];
    const result=typeof block.content==='string'?block.content+note:[...block.content,{type:'text',text:note.slice(1)}];
    content[lastTurn.blockIndex]={...block,content:result};
    messages[lastTurn.msgIndex]={...old,content};
  }
  const currentTemp=Number.isFinite(payload.temperature)?payload.temperature:0;
  const cloned={...payload,messages,temperature:Math.max(currentTemp,bumpTemperature)};
  return {action:'nudge',repeatCount,toolName,payload:cloned};
}
