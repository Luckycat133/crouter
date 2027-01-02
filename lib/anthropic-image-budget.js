'use strict';

// Pure RGB-size estimates for the local vision request projection. Keep at
// most one bounded decoded header; never decode image pixels or open a URI.
const DEFAULT_MAX_IMAGE_RGB_BYTES = 200 * 1024 * 1024;
const FALLBACK_IMAGE_RGB_BYTES = 4 * 1024 * 1024;
const HEADER_BYTES = 64 * 1024;
const BASE64_HEADER_LENGTH = Math.ceil(HEADER_BYTES * 4 / 3);
const OMITTED_IMAGE_TEXT = '[Earlier image omitted by crouter to stay within local vision RGB budget]';
const PNG_SIGNATURE = Buffer.from([0x89,0x50,0x4e,0x47,13,10,26,10]);

function parseMaxImageRgbBytes(raw) {
  if (raw === undefined) return DEFAULT_MAX_IMAGE_RGB_BYTES;
  if (typeof raw !== 'string' || !/^(0|[1-9][0-9]*)$/.test(raw.trim())) {
    throw new Error('MLX_MAX_IMAGE_RGB_BYTES must be a non-negative integer');
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value)) {
    throw new Error('MLX_MAX_IMAGE_RGB_BYTES must be a non-negative integer');
  }
  return value;
}

function percentByte(data,index) {
  const pair=data.slice(index+1,index+3);
  return /^[\da-f]{2}$/i.test(pair)?Number.parseInt(pair,16):null;
}
function isBase64Symbol(code) {
  return code>=65&&code<=90 || code>=97&&code<=122 || code>=48&&code<=57 ||
    code===43||code===47||code===45||code===95;
}
function base64Header(data) {
  let symbols=0,padding=0,header='';
  if(/^[A-Za-z0-9+/_-]*={0,2}(?![\s\S])/.test(data)){
    // Normal camera/tool images need no full decoded duplicate or a second
    // pass through their entire base64 payload.
    padding=data.endsWith('==')?2:data.endsWith('=')?1:0;
    symbols=data.length-padding;
    header=data.slice(0,BASE64_HEADER_LENGTH);
  }else{
    // Data URI escaping is removed before base64 interpretation, including
    // encoded padding, whitespace and alphabet characters. Count the full
    // encoded payload but retain only enough symbols for the binary header.
    for(let i=0;i<data.length;i++){
      let code=data.charCodeAt(i);
      if(code===37){
        code=percentByte(data,i);
        if(code===null)return null;
        i+=2;
      }
      const char=String.fromCharCode(code);
      if(/\s/u.test(char))continue;
      if(code===61){if(++padding>2)return null;}
      else if(isBase64Symbol(code)&&!padding)symbols++;
      else return null;
      if(header.length<BASE64_HEADER_LENGTH)header+=char;
    }
  }
  if(symbols%4===1 || padding&&(symbols+padding)%4!==0)return null;
  return {buf:Buffer.from(header,'base64').subarray(0,HEADER_BYTES),decodedLen:Math.floor(symbols*3/4)};
}

function percentHeader(data){
  const buf=Buffer.alloc(Math.min(HEADER_BYTES,data.length*3));
  let copied=0,decodedLen=0,offset=0;
  while(offset<data.length){
    const next=data.indexOf('%',offset),end=next<0?data.length:next;
    if(end>offset){
      const literal=data.slice(offset,end);
      decodedLen+=Buffer.byteLength(literal);
      if(copied<buf.length){
        const room=buf.length-copied;
        // Capture even the byte prefix of a multibyte UTF-8 glyph rather
        // than skipping it and splicing later bytes into the header.
        const bytes=Buffer.from(literal.slice(0,room+1),'utf8');
        copied+=bytes.copy(buf,copied,0,Math.min(bytes.length,room));
      }
    }
    if(next<0)break;
    const byte=percentByte(data,next);
    if(byte===null)return null;
    if(copied<buf.length)buf[copied++]=byte;
    decodedLen++; offset=next+3;
  }
  return {buf:buf.subarray(0,copied),decodedLen};
}
function dataHeader(url){
  if(typeof url!=='string'||url.slice(0,5).toLowerCase()!=='data:')return null;
  const comma=url.indexOf(',',5);
  if(comma<0)return null;
  const metadata=url.slice(5,comma).split(';'),data=url.slice(comma+1);
  // Only the standalone final encoding marker denotes base64; a regular
  // MIME parameter named base64 does not change the URL's data encoding.
  const base64=metadata.length>1&&metadata.at(-1).trim().toLowerCase()==='base64';
  return base64?base64Header(data):percentHeader(data);
}

function dimensions(width,height){
  return width>0&&height>0?{width,height}:null;
}
function pngDimensions(buf){
  if(buf.length<24||!buf.subarray(0,8).equals(PNG_SIGNATURE)||
     buf.readUInt32BE(8)!==13||buf.toString('ascii',12,16)!=='IHDR')return null;
  return dimensions(buf.readUInt32BE(16),buf.readUInt32BE(20));
}
function gifDimensions(buf){
  if(buf.length<10||!['GIF87a','GIF89a'].includes(buf.toString('ascii',0,6)))return null;
  return dimensions(buf.readUInt16LE(6),buf.readUInt16LE(8));
}
function jpegDimensions(buf) {
  if(buf.length<4||buf[0]!==0xff||buf[1]!==0xd8)return null;
  let offset=2;
  while(offset+1<buf.length){
    if(buf[offset]!==0xff){offset++;continue;}
    const marker=buf[++offset];
    if(marker===0xff)continue;
    offset++;
    if(marker===0xda||marker===0xd9)break;
    if(marker===0xd8||marker===0x01||(marker>=0xd0&&marker<=0xd7))continue;
    if(offset+2>buf.length)break;
    const length=buf.readUInt16BE(offset);
    if(length<2)break;
    const frame=(marker>=0xc0&&marker<=0xc3)||(marker>=0xc5&&marker<=0xc7)||
      (marker>=0xc9&&marker<=0xcb)||(marker>=0xcd&&marker<=0xcf);
    if(frame&&length>=8&&offset+7<=buf.length){
      return dimensions(buf.readUInt16BE(offset+5),buf.readUInt16BE(offset+3));
    }
    if(offset+length>buf.length)break;
    offset+=length;
  }
  return null;
}
function webpDimensions(buf){
  if(buf.length<12||buf.toString('ascii',0,4)!=='RIFF'||buf.toString('ascii',8,12)!=='WEBP')return null;
  const end=Math.min(buf.length,buf.readUInt32LE(4)+8);
  for(let offset=12;offset+8<=end;){
    const kind=buf.toString('ascii',offset,offset+4),length=buf.readUInt32LE(offset+4),start=offset+8;
    const available=Math.min(length,end-start);
    if(kind==='VP8X'&&available>=10){
      return dimensions(1+buf.readUIntLE(start+4,3),1+buf.readUIntLE(start+7,3));
    }
    if(kind==='VP8 '&&available>=10&&!(buf[start]&1)&&buf[start+3]===0x9d&&
        buf[start+4]===1&&buf[start+5]===0x2a){
      return dimensions(buf.readUInt16LE(start+6)&0x3fff,buf.readUInt16LE(start+8)&0x3fff);
    }
    if(kind==='VP8L'&&available>=5&&buf[start]===0x2f){
      const bits=buf.readUInt32LE(start+1);
      return dimensions(1+(bits&0x3fff),1+((bits>>>14)&0x3fff));
    }
    // RIFF chunks are padded to an even byte boundary. Skip ordinary
    // ancillary chunks without interpreting them as pixel dimensions.
    offset=start+length+(length&1);
  }
  return null;
}

function estimateImageRgbBytes(url){
  const parsed=dataHeader(url);
  if(!parsed)return FALLBACK_IMAGE_RGB_BYTES;
  const {buf,decodedLen}=parsed;
  // The header, not the MIME label, establishes the dimensions to estimate.
  // Neither the original data URL nor its MIME label is rewritten.
  const dims=pngDimensions(buf)||jpegDimensions(buf)||gifDimensions(buf)||webpDimensions(buf);
  if(!dims)return Math.max(decodedLen*4,FALLBACK_IMAGE_RGB_BYTES);
  // Compare exact integers inside the supported budget range. A cost beyond
  // any representable configured budget never accidentally fits by rounding.
  const bytes=BigInt(dims.width)*BigInt(dims.height)*3n;
  return bytes>BigInt(Number.MAX_SAFE_INTEGER)?Number.MAX_SAFE_INTEGER+1:Number(bytes);
}

function trimMessagesImageRgbBudget(messages,maxImageRgbBytes){
  if(!Array.isArray(messages)||!messages.length)return messages;
  const budget=Number.isSafeInteger(maxImageRgbBytes)&&maxImageRgbBytes>=0
    ?maxImageRgbBytes:DEFAULT_MAX_IMAGE_RGB_BYTES;
  if(budget===0)return messages;
  const entries=[];
  let needsTrim=false,remaining=budget;
  for(let mIdx=0;mIdx<messages.length;mIdx++){
    const message=messages[mIdx];
    if(!message||!Array.isArray(message.content))continue;
    for(let cIdx=0;cIdx<message.content.length;cIdx++){
      const item=message.content[cIdx];
      if(item?.type!=='image_url'||typeof item.image_url?.url!=='string')continue;
      const bytes=estimateImageRgbBytes(item.image_url.url);
      entries.push({mIdx,cIdx,bytes});
      if(bytes>remaining)needsTrim=true;
      else remaining-=bytes;
    }
  }
  if(!needsTrim)return messages;

  remaining=budget;
  const dropped=new Map();
  // Prefer the newest fitting occurrences, without changing the original
  // conversation order, and subtract costs instead of accumulating a sum.
  for(let i=entries.length-1;i>=0;i--){
    const {mIdx,cIdx,bytes}=entries[i];
    if(bytes<=remaining){remaining-=bytes;continue;}
    if(!dropped.has(mIdx))dropped.set(mIdx,new Set());
    dropped.get(mIdx).add(cIdx);
  }
  return messages.map((message,mIdx)=>{
    const indices=dropped.get(mIdx);
    if(!indices)return message;
    const parts=message.content.map((item,cIdx)=>indices.has(cIdx)?{type:'text',text:OMITTED_IMAGE_TEXT}:item);
    const allText=parts.every(part=>part?.type==='text'&&typeof part.text==='string');
    return {...message,content:allText?parts.map(part=>part.text).join('\n'):parts};
  });
}

module.exports={parseMaxImageRgbBytes,trimMessagesImageRgbBudget};
