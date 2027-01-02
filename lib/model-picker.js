'use strict';
// Shared model/source picker. A terminal event changes a query, never a
// launch or save, until an explicit key outside a bracketed paste confirms it.
const readline=require('node:readline');
const {isFree,priceDisplay}=require('./catalog-models.js');
const QUERY_LIMIT=1024, PASTE_TIMEOUT_MS=10000;
const segmenter=new Intl.Segmenter(undefined,{granularity:'grapheme'});
const graphemes=text=>Array.from(segmenter.segment(String(text)),part=>part.segment);
const clean=text=>String(text).replace(/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu,'');
// Display cells rather than UTF-16 code units: never bisect a wide/combined
// character when a terminal resizes. The usual CJK/full-width/emoji ranges
// occupy two columns. Combining marks and formatting joiners occupy none.
function cellWidth(text){
  return graphemes(text).reduce((total,part)=>{
    if(/^\p{Mark}+$/u.test(part))return total;
    if(/\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u.test(part))return total+2;
    const cp=part.codePointAt(0);
    return total+((cp>=0x1100&&(cp<=0x115f||cp===0x2329||cp===0x232a||
      (cp>=0x2e80&&cp<=0xa4cf&&cp!==0x303f)||(cp>=0xac00&&cp<=0xd7a3)||
      (cp>=0xf900&&cp<=0xfaff)||(cp>=0xfe10&&cp<=0xfe19)||(cp>=0xfe30&&cp<=0xfe6f)||
      (cp>=0xff01&&cp<=0xff60)||(cp>=0xffe0&&cp<=0xffe6)||(cp>=0x1b000&&cp<=0x1b2ff)||
      (cp>=0x20000&&cp<=0x3fffd)))?2:1);
  },0);
}
function fit(text,width){
  const value=clean(text);
  if(width<=0)return '';
  if(cellWidth(value)<=width)return value;
  let result='',used=0;
  for(const part of graphemes(value)){
    const next=cellWidth(part);
    if(used+next>width-1)break;
    result+=part;used+=next;
  }
  return result+'…';
}
function actionLines(actions,width){
  const lines=[];let line='';
  for(const action of actions.filter(Boolean)){
    const next=line?line+'  '+action:action;
    if(line&&cellWidth(next)>width){lines.push(line);line=fit(action,width);}
    else line=fit(next,width);
  }
  if(line)lines.push(line);
  return lines;
}
function formatRow(model,selected,width,{plain=false,favorite}={}){
  const lead=selected?'> ':'  ';
  const id=clean(plain?model.label:(favorite?.has(model)?'★ ':'')+model.id);
  if(plain)return fit(lead+id,width);
  const context=model.context_length?String(model.context_length):'?';
  const price=priceDisplay(model);
  const quoted=' | '+price.full, base=' | '+context+quoted, compact=' | '+price.compact;
  const stale=model.verification==='stale-catalog'?' · 过期缓存':'';
  const detail=model.detail?' · '+clean(model.detail):'';
  // A long tier quote must not make an apparently free/uncharged model.
  // When space is limited, keep the truthful price class and stale marker
  // before optional context and source detail.
  const choices=[base+stale+detail,base+stale,quoted+stale,compact+stale,base,quoted,compact];
  const suffix=choices.find(value=>cellWidth(lead+value)+6<=width)||'';
  return fit(lead+fit(id,width-cellWidth(lead+suffix))+suffix,width);
}
function terminalSize(output) {
  const dimension=(value,fallback,max)=>Number.isInteger(value)&&value>0?Math.min(value,max):fallback;
  return {width:dimension(output.columns,80,500),rows:dimension(output.rows,24,200)};
}
function appendQuery(query,text){
  const room=QUERY_LIMIT-Array.from(query).length;
  return room>0?query+Array.from(clean(text)).slice(0,room).join(''):query;
}
function picker(models,provider,selectedId,status,
  {input=process.stdin,output=process.stdout,allowSave=false,chooseSource=false,plain=false,
   favorite,order,initialQuery='',initialFreeOnly=false,signal}={}) {
  return new Promise((resolve,reject)=>{
    let query=appendQuery('',initialQuery),freeOnly=initialFreeOnly,notice='',cursor=0,cached=null;
    let finished=false,screen=false,rawTouched=false,queued=false,waitingDrain=false,redraw=false;
    let paste=null,pasteTimer;
    const priorRaw=Boolean(input.isRaw);
    const signals=['SIGINT','SIGTERM','SIGHUP'];
    function invalidate(){cached=null;}
    function filtered(){
      if(cached)return cached;
      const search=query.toLowerCase();
      const rows=models.filter(m=>(!freeOnly||isFree(m))&&
        (String(m.id)+' '+String(m.name||'')+' '+String(m.label||'')).toLowerCase().includes(search));
      cached=order?rows.sort(order):rows;
      return cached;
    }
    function clamp(list){cursor=Math.max(0,Math.min(cursor,list.length-1));}
    function frame(){
      const list=filtered();clamp(list);
      const {width,rows}=terminalSize(output);
      const actions=['↑↓ 选择',!plain&&'Tab 免费筛选',allowSave?'Enter 启动  Ctrl-S 保存为默认':'Enter 确认',
        favorite&&'Ctrl-F 收藏',chooseSource&&'Ctrl-R 选择来源','Esc 返回  Ctrl-C 取消'];
      let heading=[fit(clean(provider)+(plain?'':' Model Picker')+' · '+list.length+' · '+clean(status),width),
        fit('Filter: '+query,width),...actionLines(actions,width)];
      if(!plain&&width>=42)heading.push(fit('Model ID | Context | Catalog $/1M tokens',width));
      if(notice)heading.push(fit(notice,width));
      // Keep a selectable row visible on short/narrow terminals even when
      // the full help text cannot fit. There is no fixed 20-column minimum.
      heading=heading.slice(0,Math.max(0,rows-1));
      const height=Math.max(1,rows-heading.length),top=Math.max(0,cursor-height+1);
      const lines=list.slice(top,top+height).map((model,i)=>formatRow(model,top+i===cursor,width,{plain,favorite}));
      if(!lines.length)lines.push(fit(plain?'没有匹配项。':'没有匹配模型。',width));
      return '\x1b[2J\x1b[H'+[...heading,...lines].join('\n')+'\n';
    }
    function render(){
      if(finished)return;
      if(waitingDrain){redraw=true;return;}
      try{
        if(output.write(frame())===false){waitingDrain=true;output.once('drain',onDrain);}
      }catch(error){finish(null,error);}
    }
    function onDrain(){waitingDrain=false;if(redraw){redraw=false;schedule();}}
    function schedule(){
      if(queued||finished)return;
      queued=true;queueMicrotask(()=>{queued=false;render();});
    }
    function clearPaste(){clearTimeout(pasteTimer);pasteTimer=undefined;paste=null;}
    function finish(result,error){
      if(finished)return;
      finished=true;clearPaste();
      input.removeListener('keypress',onKey);
      input.removeListener('end',cancel);
      input.removeListener('close',cancel);
      input.removeListener('error',fail);
      output.removeListener('error',fail);
      output.removeListener('drain',onDrain);
      for(const sig of signals)process.removeListener(sig,cancel);
      process.removeListener('SIGWINCH',schedule);
      signal?.removeEventListener('abort',cancel);
      // Each restoration is independent: a disconnected TTY must not
      // prevent raw/flow recovery or leave a pending promise/listener.
      try{if(rawTouched)input.setRawMode(priorRaw);}catch(e){error=error||e;}
      try{input.pause();}catch(e){error=error||e;}
      try{if(screen&&!output.destroyed&&!output.writableEnded)output.write('\x1b[?2004l\x1b[?25h\x1b[?1049l');}
      catch(e){error=error||e;}
      if(error)reject(error);else resolve(result);
    }
    function fail(error){finish(null,error);}
    function cancel(){finish(null);}
    function onKey(text,key={}){
      if(finished)return;
      try{
        if(key.name==='paste-start'){
          clearPaste();paste='';
          pasteTimer=setTimeout(()=>{clearPaste();notice='粘贴未完成，已取消';schedule();},PASTE_TIMEOUT_MS);
          pasteTimer.unref?.();return;
        }
        if(paste!==null){
          if(key.name==='paste-end'){
            const value=paste.trim();clearPaste();
            query=appendQuery(query,value);notice='';cursor=0;invalidate();schedule();
          }else if(text){
            // A pasted newline, tab, Ctrl-S, Ctrl-F or escape sequence is
            // not a physical keypress. Discard controls; keep text only.
            if(/[\r\n\t]/.test(text))paste=appendQuery(paste,' ');
            else if(!key.ctrl&&!key.meta)paste=appendQuery(paste,text);
          }
          return;
        }
        if(key.name==='paste-end')return;
        if(key.name==='escape'||(key.ctrl&&['c','d'].includes(key.name))){if(queued)render();return cancel();}
        if(key.name==='return'||key.name==='enter'){
          const list=filtered();clamp(list);if(list[cursor])finish(list[cursor]);return;
        }
        if(allowSave&&key.ctrl&&key.name==='s'){
          const list=filtered();clamp(list);if(list[cursor])finish({...list[cursor],saveDefault:true});return;
        }
        if(chooseSource&&key.ctrl&&key.name==='r'){
          const list=filtered();clamp(list);if(queued)render();finish({chooseSource:true,query,freeOnly,selectedId:list[cursor]?.id});return;
        }
        notice='';
        if(favorite&&key.ctrl&&key.name==='f'){
          const list=filtered();clamp(list);const model=list[cursor];
          if(model){
            try{notice=favorite.toggle(model)?'已收藏':'已取消收藏';invalidate();cursor=filtered().findIndex(m=>m.id===model.id);}
            catch(error){notice=error.message;invalidate();}
          }
        }else if(['up','down','pageup','pagedown'].includes(key.name)){
          cursor+=({up:-1,down:1,pageup:-10,pagedown:10})[key.name];clamp(filtered());
        }else if(!plain&&key.name==='tab'){freeOnly=!freeOnly;cursor=0;invalidate();}
        else if(key.name==='backspace'){query=graphemes(query).slice(0,-1).join('');cursor=0;invalidate();}
        else if(!key.ctrl&&!key.meta&&text&&!/[\x00-\x1f\x7f-\x9f]/u.test(text)){
          const next=appendQuery(query,text);
          if(next!==query){query=next;cursor=0;invalidate();}
        }
        schedule();
      }catch(error){fail(error);}
    }
    try{
      cursor=Math.max(0,filtered().findIndex(m=>m.id===selectedId));
      if(input.readableEnded||input.destroyed||signal?.aborted)return cancel();
      readline.emitKeypressEvents(input);
      input.on('keypress',onKey);
      input.once('end',cancel);input.once('close',cancel);input.once('error',fail);
      output.once('error',fail);
      for(const sig of signals)process.once(sig,cancel);
      signal?.addEventListener('abort',cancel,{once:true});
      process.on('SIGWINCH',schedule);
      screen=true;output.write('\x1b[?1049h\x1b[?25l\x1b[?2004h');
      if(input.isTTY){rawTouched=true;input.setRawMode(true);}
      input.resume();render();
      if(input.readableEnded||input.destroyed||signal?.aborted)cancel();
    }catch(error){fail(error);}
  });
}
// The home uses an explicit line confirmation too. A pasted line is text,
// not a menu action, and EOF is distinct from the user pressing Enter.
function menuLine(prompt,{input=process.stdin,output=process.stdout,signal}={}){
  return new Promise((resolve,reject)=>{
    let text='',paste=null,pasteTimer,finished=false,rawTouched=false,echoStarted=false;
    const priorRaw=Boolean(input.isRaw),signals=['SIGINT','SIGTERM','SIGHUP'];
    function clearPaste(){clearTimeout(pasteTimer);pasteTimer=undefined;paste=null;}
    function finish(value,error){
      if(finished)return;finished=true;clearPaste();
      input.removeListener('keypress',onKey);
      input.removeListener('end',cancel);input.removeListener('close',cancel);
      input.removeListener('error',fail);output.removeListener('error',fail);
      signal?.removeEventListener('abort',cancel);
      for(const sig of signals)process.removeListener(sig,cancel);
      try{if(rawTouched)input.setRawMode(priorRaw);}catch(e){error=error||e;}
      try{input.pause();}catch(e){error=error||e;}
      try{if(echoStarted&&!output.destroyed&&!output.writableEnded)output.write('\x1b[?2004l\n');}
      catch(e){error=error||e;}
      if(error)reject(error);else resolve(value);
    }
    function cancel(){finish(null);}
    function fail(error){finish(null,error);}
    function append(value){
      const room=128-Array.from(text).length;
      if(room<=0)return;
      const addition=Array.from(clean(value)).slice(0,room).join('');
      text+=addition;if(addition)output.write(addition);
    }
    function onKey(value,key={}){
      if(finished)return;
      try{
        if(key.name==='paste-start'){
          clearPaste();paste='';
          pasteTimer=setTimeout(clearPaste,PASTE_TIMEOUT_MS);pasteTimer.unref?.();return;
        }
        if(paste!==null){
          if(key.name==='paste-end'){const data=paste.trim();clearPaste();append(data);}
          else if(value){
            if(/[\r\n\t]/.test(value))paste=appendQuery(paste,' ');
            else if(!key.ctrl&&!key.meta)paste=appendQuery(paste,value);
          }
          return;
        }
        if(key.name==='paste-end')return;
        if(key.name==='escape'||(key.ctrl&&['c','d'].includes(key.name)))return cancel();
        if(key.name==='return'||key.name==='enter')return finish(text.trim());
        if(key.name==='backspace'){
          const parts=graphemes(text),last=parts.pop();text=parts.join('');
          if(last)output.write('\b \b'.repeat(cellWidth(last)));
        }else if(!key.ctrl&&!key.meta&&value&&!/[\x00-\x1f\x7f-\x9f]/u.test(value))append(value);
      }catch(error){fail(error);}
    }
    try{
      if(input.readableEnded||input.destroyed||signal?.aborted)return cancel();
      readline.emitKeypressEvents(input);
      input.on('keypress',onKey);input.once('end',cancel);input.once('close',cancel);input.once('error',fail);
      output.once('error',fail);
      for(const sig of signals)process.once(sig,cancel);
      signal?.addEventListener('abort',cancel,{once:true});
      if(input.isTTY){rawTouched=true;input.setRawMode(true);}
      echoStarted=true;output.write('\x1b[?2004h'+clean(prompt));
      input.resume();
      if(input.readableEnded||input.destroyed||signal?.aborted)cancel();
    }catch(error){fail(error);}
  });
}
module.exports={picker,menuLine,clean,cellWidth,fit,formatRow,QUERY_LIMIT};
