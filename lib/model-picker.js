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
    if(/^[\p{Mark}\p{Cf}]+$/u.test(part))return total;
    // Text-default hearts, stars and symbols should not consume two cells
    // merely because they have an emoji variant. Honor explicit emoji and
    // combined glyphs, while standalone formatting/combining marks are zero.
    if(/\p{Regional_Indicator}|\u20e3/u.test(part)||
       (part.includes('\ufe0f')&&/\p{Emoji}/u.test(part))||
       (part.includes('\u200d')&&/\p{Extended_Pictographic}/u.test(part))||
       (!part.includes('\ufe0e')&&/\p{Emoji_Presentation}/u.test(part)))return total+2;
    const cp=Array.from(part).find(ch=>!/[\p{Mark}\p{Cf}]/u.test(ch)).codePointAt(0);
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
function formatQuery(query,width){
  const prefix='Filter: ',room=width-cellWidth(prefix),value=clean(query);
  if(room<=0)return fit(prefix,width);
  if(cellWidth(value)<=room)return prefix+value;
  let used=0,tail='';
  for(const part of graphemes(value).reverse()){
    const next=cellWidth(part);
    if(used+next>room-1)break;
    tail=part+tail;used+=next;
  }
  return prefix+'…'+tail;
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
  if(width<=1)return width===1?(selected?'>':fit(id,1)):'';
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
function appendText(current,value,limit){
  let room=limit-Array.from(current).length,result=current;
  if(room<=0)return current;
  // The input limit is measured in code points, but never take a partial
  // grapheme from a batched input event. Stop at the first nonfitting glyph.
  for(const {segment} of segmenter.segment(clean(value))){
    const length=Array.from(segment).length;
    if(length>room)break;
    result+=segment;room-=length;
    if(!room)break;
  }
  return result;
}
const normalizeSearch=value=>clean(value).normalize('NFKC').toLowerCase();
function searchIndex(model){
  const aliases=Array.isArray(model.aliases)?model.aliases:[];
  return normalizeSearch([model.id,model.name,model.label,model.provider,...aliases]
    .filter(field=>typeof field==='string').join(' '));
}

// One view owns the ordered visible rows, exact selected identity and scroll
// origin. Re-filter/re-sort lazily so a burst of typing doesn't rescan the
// entire catalog before the next render or navigation action.
function createPickerView(models,{selectedId,initialQuery='',initialFreeOnly=false,plain=false,order}={}){
  const entries=models.map(model=>({model,search:searchIndex(model),free:undefined}));
  let query=appendText('',initialQuery,QUERY_LIMIT),freeOnly=!plain&&initialFreeOnly;
  let anchor=selectedId,cursor=0,top=0,cached;
  const clamp=(n,lo,hi)=>Math.max(lo,Math.min(n,hi));
  function rows(){
    if(cached)return cached;
    const terms=normalizeSearch(query).trim().split(/\s+/u).filter(Boolean);
    cached=entries.filter(entry=>terms.every(term=>entry.search.includes(term))&&
      (!freeOnly||(entry.free??=isFree(entry.model)))).map(entry=>entry.model);
    if(order)cached.sort(order);
    const retained=cached.findIndex(model=>model.id===anchor);
    cursor=retained<0?0:retained;
    if(cached[cursor])anchor=cached[cursor].id;
    return cached;
  }
  function current(){return rows()[cursor];}
  function changeQuery(value){
    if(value!==query){query=value;cached=undefined;}
  }
  function append(value){changeQuery(appendText(query,value,QUERY_LIMIT));}
  function backspace(){changeQuery(graphemes(query).slice(0,-1).join(''));}
  function toggleFree(){if(!plain){freeOnly=!freeOnly;cached=undefined;}}
  function reorder(){cached=undefined;}
  function move(delta){
    const list=rows();
    cursor=clamp(cursor+delta,0,Math.max(0,list.length-1));
    if(list[cursor])anchor=list[cursor].id;
  }
  function window(height){
    const list=rows(),lastTop=Math.max(0,list.length-height);
    // Keep a stable viewport while the cursor is already inside it. At the
    // ends and after a resize avoid needless blank rows.
    top=clamp(top,0,lastTop);
    if(cursor<top)top=cursor;
    else if(cursor>=top+height)top=cursor-height+1;
    return {rows:list.slice(top,top+height),top,cursor};
  }
  function page(direction,height){
    const list=rows();
    window(height);
    const pageTop=clamp(top+direction*height,0,Math.max(0,list.length-height));
    move(direction*height);
    top=pageTop;
    window(height);
  }
  function snapshot(){return {query,freeOnly,selectedId:current()?.id};}
  return {rows,current,append,backspace,toggleFree,reorder,move,window,page,snapshot,
    get query(){return query;},get freeOnly(){return freeOnly;}};
}

// A source choice only changes the scope. Search and free filtering are the
// user's existing view, even if the new source has no model matching it.
function resumeSourceFilter(scope,snapshot,choice){
  return {scope:choice?choice.id:scope,query:snapshot.query,selectedId:snapshot.selectedId??'',freeOnly:snapshot.freeOnly};
}
function picker(models,provider,selectedId,status,
  {input=process.stdin,output=process.stdout,allowSave=false,chooseSource=false,plain=false,
   favorite,order,initialQuery='',initialFreeOnly=false,signal}={}) {
  return new Promise((resolve,reject)=>{
    const view=createPickerView(models,{selectedId,initialQuery,initialFreeOnly,plain,order});
    let notice='';
    let finished=false,screen=false,rawTouched=false,queued=false,waitingDrain=false,redraw=false;
    let paste=null,pasteTimer;
    const priorRaw=Boolean(input.isRaw);
    const signals=['SIGINT','SIGTERM','SIGHUP'];
    function layout(){
      const list=view.rows(),{width,rows}=terminalSize(output);
      const actions=['↑↓ 选择',!plain&&(view.freeOnly?'Tab 全部价格':'Tab 免费筛选'),
        allowSave?'Enter 启动  Ctrl-S 保存为默认':'Enter 确认',
        favorite&&'Ctrl-F 收藏',chooseSource&&'Ctrl-R 选择来源','Esc 返回  Ctrl-C 取消'];
      let heading=[fit((view.freeOnly?'免费 · ':'')+clean(provider)+(plain?'':' Model Picker')+' · '+list.length+
          ' · '+clean(status),width),formatQuery(view.query,width)];
      // Keep action feedback visible on a short terminal before optional
      // help/column headings; reserve at least one row for the actual choice.
      if(notice)heading.push(fit(notice,width));
      heading.push(...actionLines(actions,width));
      if(!plain&&width>=42)heading.push(fit('Model ID | Context | Catalog $/1M tokens',width));
      heading=heading.slice(0,Math.max(0,rows-1));
      return {width,heading,height:Math.max(1,rows-heading.length)};
    }
    function frame(){
      const {width,heading,height}=layout(),visible=view.window(height);
      const lines=visible.rows.map((model,i)=>formatRow(model,visible.top+i===visible.cursor,width,{plain,favorite}));
      if(!lines.length)lines.push(fit(plain?'没有匹配项。':'没有匹配模型。',width));
      // Do not advance past the bottom line: that scrolls a full terminal.
      return '\x1b[2J\x1b[H'+[...heading,...lines].join('\n');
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
            view.append(value);notice='';schedule();
          }else if(text){
            // A pasted newline, tab, Ctrl-S, Ctrl-F or escape sequence is
            // not a physical keypress. Discard controls; keep text only.
            if(/[\r\n\t]/.test(text))paste=appendText(paste,' ',QUERY_LIMIT);
            else if(!key.ctrl&&!key.meta)paste=appendText(paste,text,QUERY_LIMIT);
          }
          return;
        }
        if(key.name==='paste-end')return;
        if(key.name==='escape'||(key.ctrl&&['c','d'].includes(key.name))){if(queued)render();return cancel();}
        if(key.name==='return'||key.name==='enter'){
          const model=view.current();if(model)finish(model);return;
        }
        if(allowSave&&key.ctrl&&key.name==='s'){
          const model=view.current();if(model)finish({...model,saveDefault:true});return;
        }
        if(chooseSource&&key.ctrl&&key.name==='r'){
          if(queued)render();finish({chooseSource:true,...view.snapshot()});return;
        }
        const pageHeight=key.name==='pageup'||key.name==='pagedown'?layout().height:null;
        notice='';
        if(favorite&&key.ctrl&&key.name==='f'){
          const model=view.current();
          if(model){
            try{notice=favorite.toggle(model)?'已收藏':'已取消收藏';}
            catch(error){notice=error.message;}
            finally{view.reorder();}
          }
        }else if(key.name==='up'||key.name==='down'){
          view.move(key.name==='up'?-1:1);
        }else if(key.name==='pageup'||key.name==='pagedown'){
          view.page(key.name==='pageup'?-1:1,pageHeight);
        }else if(!plain&&key.name==='tab'){view.toggleFree();}
        else if(key.name==='backspace'){view.backspace();}
        else if(!key.ctrl&&!key.meta&&text&&!/[\x00-\x1f\x7f-\x9f]/u.test(text)){view.append(text);}
        schedule();
      }catch(error){fail(error);}
    }
    try{
      view.rows();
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
      const next=appendText(text,value,128),addition=next.slice(text.length);
      text=next;if(addition)output.write(addition);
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
            if(/[\r\n\t]/.test(value))paste=appendText(paste,' ',QUERY_LIMIT);
            else if(!key.ctrl&&!key.meta)paste=appendText(paste,value,QUERY_LIMIT);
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
module.exports={picker,menuLine,clean,cellWidth,fit,formatRow,QUERY_LIMIT,resumeSourceFilter,createPickerView};
