'use strict';

// Convert an Anthropic conversation as a sequence, not isolated blocks.
// Tool results must close their actual pending assistant batch before any
// following user instruction or media message can enter the OpenAI history.
const {isObject, isIdentifier, hasRepresentableNumbers} = require('./local-message-protocol.js');

function invalid(detail) {
  throw new Error(detail);
}

function mediaReference(block) {
  const source = block.source;
  let url;
  if (typeof source === 'string') url = source;
  else if (isObject(source)) {
    if (source.type === 'base64') {
      const mime = source.media_type ?? (block.type === 'video' ? 'video/mp4' : 'image/png');
      if (typeof source.data !== 'string' || !source.data.length ||
          typeof mime !== 'string' || !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(mime)) {
        invalid('Invalid media source');
      }
      url = `data:${mime};base64,${source.data}`;
    } else if (source.type === 'url' || source.type === undefined) {
      url = source.url;
    }
  }
  if (typeof url !== 'string' || !url.trim()) invalid('Invalid media source');
  return url;
}

function contentBlock(block, allowMedia) {
  if (typeof block === 'string') return {type:'text',text:block};
  if (!isObject(block)) invalid('Invalid content block');
  if (block.type === 'text') {
    if (typeof block.text !== 'string') invalid('Invalid text content block');
    return {type:'text',text:block.text};
  }
  if (allowMedia && (block.type === 'image' || block.type === 'video')) {
    const type = block.type === 'image' ? 'image_url' : 'video_url';
    return {type, [type]:{url:mediaReference(block)}};
  }
  // Never omit an unsupported instruction, document, or tool result and
  // silently ask the model a different question.
  invalid('Unsupported content block for the local OpenAI adapter');
}

function contentParts(content, {allowMedia = false, optional = false} = {}) {
  if (typeof content === 'string') return [{type:'text',text:content}];
  if (optional && content == null) return [];
  if (!Array.isArray(content)) invalid('Expected text or a content block array');
  return content.map(block=>contentBlock(block,allowMedia));
}

function textFromParts(parts) {
  return parts.filter(part=>part.type==='text' && part.text).map(part=>part.text).join('\n');
}

function conversation(messages, declaredSystem) {
  if (!Array.isArray(messages)) invalid('messages must be an array');
  const converted = [];
  const system = [textFromParts(contentParts(declaredSystem,{optional:true}))];
  const pending = new Set();
  // Media embedded in tool results is represented as a following user
  // message for current local OpenAI-compatible vision backends. Defer it
  // until every result in the parallel batch has been associated.
  let deferredParts = [];
  function requireNoPending() {
    if (pending.size) invalid('Unresolved assistant tool call batch');
  }
  function appendUserParts(parts) {
    const nonempty = parts.filter(part=>part.type!=='text'||part.text);
    if (!nonempty.length) return;
    converted.push({role:'user', content:nonempty.every(part=>part.type==='text')
      ? nonempty.map(part=>part.text).join('\n') : nonempty});
  }

  for (const message of messages) {
    if (!isObject(message)) invalid('Invalid message');
    if (message.role === 'system') {
      requireNoPending();
      system.push(textFromParts(contentParts(message.content)));
      continue;
    }
    if (!['user','assistant'].includes(message.role)) invalid('Unsupported message role');
    if (message.role === 'assistant') {
      requireNoPending();
      if (message.tool_calls !== undefined || message.function_call !== undefined) {
        invalid('Expected Anthropic tool_use content blocks');
      }
      if (typeof message.content === 'string') {
        converted.push({role:'assistant',content:message.content});
        continue;
      }
      if (!Array.isArray(message.content)) invalid('Expected assistant content array');
      const text = [], reasoning = [], calls = [];
      for (const block of message.content) {
        if (isObject(block) && block.type === 'tool_use') {
          if (!isIdentifier(block.id) || !isIdentifier(block.name) || !isObject(block.input) || !hasRepresentableNumbers(block.input)) {
            invalid('Invalid tool_use identity or input');
          }
          if (pending.has(block.id)) invalid('Duplicate tool_use identity in assistant batch');
          pending.add(block.id);
          calls.push({id:block.id,type:'function',function:{name:block.name,arguments:JSON.stringify(block.input)}});
        } else if (isObject(block) && block.type === 'thinking') {
          if (typeof block.thinking !== 'string') invalid('Invalid thinking content block');
          reasoning.push(block.thinking);
        } else if (isObject(block) && block.type === 'redacted_thinking') {
          // Provider-specific opaque signed state has no OpenAI text
          // equivalent. It must never be treated as a plaintext instruction.
          continue;
        } else {
          text.push(contentBlock(block,false).text);
        }
      }
      const output = {role:'assistant',content:text.join('')||null};
      if (reasoning.length && reasoning.join('')) output.reasoning_content = reasoning.join('');
      if (calls.length) output.tool_calls=calls;
      converted.push(output);
      continue;
    }

    if (typeof message.content === 'string') {
      requireNoPending();
      converted.push({role:'user',content:message.content});
      continue;
    }
    if (!Array.isArray(message.content)) invalid('Expected user content array');
    let sawOrdinaryContent = false;
    const parts = deferredParts;
    for (const block of message.content) {
      if (isObject(block) && block.type === 'tool_result') {
        if (sawOrdinaryContent || !isIdentifier(block.tool_use_id) || !pending.has(block.tool_use_id)) {
          invalid('Tool result does not match a pending assistant call');
        }
        if (block.is_error !== undefined && typeof block.is_error !== 'boolean') invalid('Invalid tool result status');
        pending.delete(block.tool_use_id);
        const resultParts=contentParts(block.content,{allowMedia:true,optional:true});
        const textResult=textFromParts(resultParts);
        const text=block.is_error
          ? '[Tool execution failed]' + (textResult ? '\n'+textResult : '') : textResult;
        converted.push({role:'tool',tool_call_id:block.tool_use_id,content:text});
        for (const part of resultParts) if (part.type!=='text') parts.push(part);
      } else {
        requireNoPending();
        sawOrdinaryContent=true;
        parts.push(contentBlock(block,true));
      }
    }
    if (pending.size) deferredParts=parts;
    else {
      appendUserParts(parts);
      deferredParts=[];
    }
  }
  requireNoPending();
  const systemText=system.filter(Boolean).join('\n\n');
  if (systemText) converted.unshift({role:'system',content:systemText});
  return converted;
}

function convertMessages(messages) {
  return conversation(messages);
}

function convertToolChoice(choice) {
  if (choice == null) return 'auto';
  if (!isObject(choice) ||
      (choice.disable_parallel_tool_use !== undefined && typeof choice.disable_parallel_tool_use !== 'boolean')) {
    invalid('Invalid tool_choice');
  }
  if (choice.type === 'auto') return 'auto';
  if (choice.type === 'any') return 'required';
  if (choice.type === 'none') return 'none';
  if (choice.type === 'tool' && isIdentifier(choice.name)) return {type:'function',function:{name:choice.name}};
  invalid('Unsupported tool_choice');
}

function convertTools(request) {
  const tools = request.tools ?? [];
  if (!Array.isArray(tools)) invalid('tools must be an array');
  const names=new Set();
  const converted=tools.map(tool=>{
    if (!isObject(tool) || !isIdentifier(tool.name) ||
        (tool.type != null && tool.type !== 'custom') ||
        (tool.description !== undefined && typeof tool.description !== 'string') ||
        (tool.input_schema !== undefined && (!isObject(tool.input_schema)||!hasRepresentableNumbers(tool.input_schema))) ||
        (tool.strict !== undefined && typeof tool.strict !== 'boolean')) {
      invalid('Invalid or unsupported tool declaration');
    }
    if (names.has(tool.name)) invalid('Duplicate tool declaration');
    names.add(tool.name);
    return {type:'function',function:{
      name:tool.name,description:tool.description||'',parameters:tool.input_schema||{type:'object',properties:{}},
      ...(tool.strict===undefined?{}:{strict:tool.strict}),
    }};
  });
  const choice=convertToolChoice(request.tool_choice);
  if (choice==='required' && !names.size || isObject(choice) && !names.has(choice.function.name)) {
    invalid('tool_choice requires a declared tool');
  }
  return converted.length ? {
    tools:converted,tool_choice:choice,
    ...(request.tool_choice?.disable_parallel_tool_use === true ? {parallel_tool_calls:false}:{}),
  } : {};
}

function validateRequest(request) {
  if (!isObject(request)) invalid('Expected a Messages request object');
  if (request.stream !== undefined && typeof request.stream !== 'boolean') invalid('stream must be a boolean');
  if (request.max_tokens != null && (!Number.isSafeInteger(request.max_tokens)||request.max_tokens<1)) {
    invalid('max_tokens must be a positive integer');
  }
  if (request.stop_sequences != null && (!Array.isArray(request.stop_sequences) ||
      request.stop_sequences.some(value=>typeof value!=='string'||!value.length))) {
    invalid('stop_sequences must contain nonempty strings');
  }
}

module.exports = {conversation, convertMessages, convertToolChoice, convertTools, validateRequest};
