'use strict';
// Ordinary in-memory image header fixtures; test the real local request
// projection without decoding pixels, opening a URI or contacting a service.
const test=require('node:test'),assert=require('node:assert/strict');
const {toOpenAI,resolveMlxConfig}=require('../lib/anthropic-openai-codec.js');
const MiB=1024*1024;
const OMITTED='[Earlier image omitted by crouter to stay within local vision RGB budget]';

function png(w,h){
  const b=Buffer.alloc(24);Buffer.from([0x89,0x50,0x4e,0x47,13,10,26,10]).copy(b);
  b.writeUInt32BE(13,8);b.write('IHDR',12,'ascii');b.writeUInt32BE(w,16);b.writeUInt32BE(h,20);return b;
}
function gif(w,h){
  const b=Buffer.alloc(13);b.write('GIF89a',0);b.writeUInt16LE(w,6);b.writeUInt16LE(h,8);return b;
}
function jpeg(w,h,metadata=[]){
  const frame=Buffer.from([0xff,0xc0,0,17,8,(h>>8)&255,h&255,(w>>8)&255,w&255,3,1,0x11,0,2,0x11,0,3,0x11,0]);
  const segments=metadata.map((size,i)=>{
    const b=Buffer.alloc(size+4);b[0]=0xff;b[1]=0xe1+i%3;b.writeUInt16BE(size+2,2);
    b.write('fixture photo metadata',4,'ascii');return b;
  });
  return Buffer.concat([Buffer.from([0xff,0xd8]),...segments,frame]);
}
function chunk(kind,body){
  const header=Buffer.alloc(8);header.write(kind,0,'ascii');header.writeUInt32LE(body.length,4);
  return Buffer.concat([header,body,...(body.length%2?[Buffer.alloc(1)]:[])]);
}
function riff(...chunks){
  const b=Buffer.alloc(12);b.write('RIFF',0);b.writeUInt32LE(4+chunks.reduce((n,v)=>n+v.length,0),4);
  b.write('WEBP',8);return Buffer.concat([b,...chunks]);
}
function vp8(w,h){
  const b=Buffer.alloc(10);Buffer.from([0x9d,1,0x2a]).copy(b,3);
  b.writeUInt16LE(w,6);b.writeUInt16LE(h,8);return chunk('VP8 ',b);
}
function vp8l(w,h){
  const b=Buffer.alloc(5);b[0]=0x2f;b.writeUInt32LE((w-1)+((h-1)<<14),1);return chunk('VP8L',b);
}
function vp8x(w,h){
  const b=Buffer.alloc(10);b.writeUIntLE(w-1,4,3);b.writeUIntLE(h-1,7,3);return chunk('VP8X',b);
}
const data=(mime,body,scheme='data:',marker=';base64')=>scheme+mime+marker+','+body.toString('base64');
const encoded=bytes=>[...bytes].map(n=>'%'+n.toString(16).padStart(2,'0')).join('');
const escapedBase64=body=>[...body.toString('base64')].map((c,i)=>i%3===0?'%'+c.charCodeAt(0).toString(16):c).join('');
const image=url=>({type:'image',source:{type:'url',url}});
const video=url=>({type:'video',source:{type:'url',url}});
const user=(...content)=>({role:'user',content});
const text=value=>({type:'text',text:value});
function project(messages,budget){
  return toOpenAI({model:'fixture',messages},{...resolveMlxConfig([],{}),maxImageRgbBytes:budget});
}
function retained(output){
  return output.messages.flatMap(m=>Array.isArray(m.content)?m.content.filter(p=>p.type==='image_url').map(p=>p.image_url.url):[]);
}
function exact(url,w,h){
  const bytes=w*h*3;
  const kept=project([user(image(url))],bytes);
  assert.deepEqual(retained(kept),[url]);
  const dropped=project([user(image(url))],bytes-1);
  assert.deepEqual(retained(dropped),[]);
  assert.equal(dropped.messages[0].content,OMITTED);
}
test('PNG ordinary RGB boundary is exactly width × height × 3',()=>exact(data('image/png',png(37,53)),37,53));
test('JPEG frame header ordinary RGB boundary is exact',()=>exact(data('image/jpeg',jpeg(83,59)),83,59));
test('GIF logical-screen dimensions are charged exactly once',()=>exact(data('image/gif',gif(97,43)),97,43));
test('lossy WebP keyframe dimensions drive its RGB estimate',()=>exact(data('image/webp',riff(vp8(91,73))),91,73));
test('lossless WebP frame dimensions drive its RGB estimate',()=>exact(data('image/webp',riff(vp8l(45,57))),45,57));
test('extended WebP canvas dimensions drive its RGB estimate',()=>exact(data('image/webp',riff(vp8x(301,91))),301,91));
test('a standard uppercase data URL scheme and media marker preserve image dimensions',()=>{
  exact(data('IMAGE/PNG',png(137,43),'DATA:',';BASE64'),137,43);
});
test('percent escapes inside a base64 data URL do not change the decoded image dimensions',()=>{
  exact('data:image/png;base64,'+escapedBase64(png(137,43)),137,43);
});
test('percent escapes inside folded base64 remain the same GIF',()=>{
  const encodedGif=escapedBase64(gif(127,43));
  exact('data:image/gif;base64,\r\n'+encodedGif+'\n',127,43);
});
test('unpadded base64 for an ordinary small GIF has identical dimensions',()=>{
  exact(data('image/gif',gif(71,53)).replace(/=+$/,''),71,53);
});
test('generic binary MIME does not obscure a recognizable PNG image header',()=>{
  exact(data('application/octet-stream',png(137,43)),137,43);
});
test('generic binary MIME also preserves actual recognizable JPEG/GIF/WebP dimensions',()=>{
  for(const b of [jpeg(137,43),gif(137,43),riff(vp8x(137,43))])exact(data('application/octet-stream',b),137,43);
});
test('omitted data-URL media type still uses the encoded image signature',()=>{
  exact(data('',png(137,43)),137,43);
});
test('a MIME parameter named base64 is not the base64 encoding marker',()=>{
  exact('data:image/png;base64=metadata,'+encoded(png(137,43)),137,43);
});
test('ordinary percent-encoded binary image data retains the exact dimensions',()=>{
  exact('data:image/png,'+encoded(png(137,43)),137,43);
});
test('a mixed literal-ASCII and percent-encoded image URL is one binary image',()=>{
  const bytes=png(137,43),payload=[...bytes].map(n=>n>=65&&n<=90?String.fromCharCode(n):'%'+n.toString(16).padStart(2,'0')).join('');
  exact('data:image/png,'+payload,137,43);
});
test('camera JPEG APP metadata within 64 KiB has the same dimensions in base64 and percent forms',()=>{
  const body=jpeg(137,43,[52000]);
  exact(data('image/jpeg',body),137,43);
  exact('data:image/jpeg,'+encoded(body),137,43);
});
test('a JPEG with an ordinary large profile keeps its actual decoded RGB cost',()=>{
  const body=jpeg(2200,1800,[52000]),url=data('image/jpeg',body);
  assert.deepEqual(retained(project([user(image(url))],6*MiB)),[]);
  exact(url,2200,1800);
});
test('metadata beyond the bounded image header keeps the documented fallback rather than guessed dimensions',()=>{
  const b=jpeg(2000,1800,[40000,40000]),url=data('image/jpeg',b);
  assert.deepEqual(retained(project([user(image(url))],4*MiB-1)),[]);
  assert.deepEqual(retained(project([user(image(url))],4*MiB)),[url]);
});
test('WebP dimensions remain available after an ordinary padded RIFF metadata chunk',()=>{
  const metadata=chunk('JUNK',Buffer.from('annotated'));
  exact(data('image/webp',riff(metadata,vp8(137,43))),137,43);
  exact(data('image/webp',riff(metadata,vp8l(137,43))),137,43);
});
test('WebP extended canvas remains the size estimate when later image chunks differ',()=>{
  exact(data('image/webp',riff(vp8x(211,117),vp8(90,80))),211,117);
});
test('external image URLs are never read for dimensions and retain the original fallback',()=>{
  const url='https://example.invalid/fixture.png';
  assert.deepEqual(retained(project([user(image(url))],4*MiB-1)),[]);
  assert.deepEqual(retained(project([user(image(url))],4*MiB)),[url]);
});
test('unknown inline data uses decoded-byte rather than percent-escaped character size',()=>{
  const body=Buffer.alloc(MiB+42,65);
  const b64=body.toString('base64').replace(/=+$/g,x=>x.replace(/=/g,'%3D'));
  const url='data:application/octet-stream;base64,'+b64;
  const cost=body.length*4;
  assert.deepEqual(retained(project([user(image(url))],cost)),[url]);
  assert.deepEqual(retained(project([user(image(url))],cost-1)),[]);
});
test('under-budget images retain the exact original spelling and URL payload',()=>{
  const url='DATA:image/PNG;BASE64,'+escapedBase64(png(20,40));
  const request=[user(text('inspect'),image(url))],before=JSON.stringify(request);
  const result=project(request,8*MiB);
  assert.deepEqual(retained(result),[url]);assert.equal(JSON.stringify(request),before);
});
test('the combined RGB budget counts every occurrence, even identical image dimensions',()=>{
  const first=data('image/png',png(100,100)),second=data('image/jpeg',jpeg(100,100));
  assert.deepEqual(retained(project([user(image(first)),user(image(second))],59999)),[second]);
  assert.deepEqual(retained(project([user(image(first)),user(image(second))],60000)),[first,second]);
});
test('a large newest image that cannot fit does not exclude an older smaller fitting image',()=>{
  const first=data('image/png',png(100,100)),last=data('image/jpeg',jpeg(200,200));
  assert.deepEqual(retained(project([user(image(first)),user(image(last))],30000)),[first]);
});
test('recent fitting images are kept while original text, video, and role order survive',()=>{
  const first=data('image/png',png(100,100)),later=data('image/jpeg',jpeg(100,100)),clip='fixture:clip';
  const result=project([user(text('first'),image(first)),{role:'assistant',content:'noted'},
    user(text('latest'),video(clip),image(later))],30000);
  assert.deepEqual(retained(result),[later]);
  assert.deepEqual(result.messages[0],{role:'user',content:'first\n'+OMITTED});
  assert.deepEqual(result.messages[1],{role:'assistant',content:'noted'});
  assert.deepEqual(result.messages[2].content,[
    {type:'text',text:'latest'},{type:'video_url',video_url:{url:clip}},{type:'image_url',image_url:{url:later}},
  ]);
});
test('explicit zero still disables trimming even for over-budget images',()=>{
  const url=data('image/png',png(2200,1800));
  assert.deepEqual(retained(project([user(image(url))],0)),[url]);
});
test('an invalid direct-config budget does not remove ordinary images by a NaN comparison',()=>{
  const url=data('image/png',png(100,100));
  for(const raw of [NaN,-1,0.5]){
    assert.deepEqual(retained(project([user(image(url))],raw)),[url]);
  }
});
test('a direct-config infinity is not another way to disable the documented default budget',()=>{
  const url=data('image/png',png(10000,10000));
  assert.deepEqual(retained(project([user(image(url))],Infinity)),[]);
});

test('an ordinary trailing line break does not alter the decoded-byte fallback calculation',()=>{
  const bytes=Buffer.alloc(MiB+42,65);
  const url=data('application/octet-stream',bytes)+'\n',cost=bytes.length*4;
  assert.deepEqual(retained(project([user(image(url))],cost)),[url]);
  assert.deepEqual(retained(project([user(image(url))],cost-1)),[]);
});
test('inline UTF-8 unknown-format fallback counts decoded bytes, not visual characters',()=>{
  const payload='中'.repeat(350000),size=Buffer.byteLength(payload);
  const url='data:image/other,'+payload;
  assert.deepEqual(retained(project([user(image(url))],size*4)),[url]);
  assert.deepEqual(retained(project([user(image(url))],size*4-1)),[]);
});
test('equivalent encoded presentations of ordinary image headers share the same RGB cutoffs',()=>{
  let seed=36;
  const random=n=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed%n;};
  for(let i=0;i<40;i++){
    const w=1+random(3000),h=1+random(3000);
    for(const [mime,body] of [['image/png',png(w,h)],['image/gif',gif(w,h)],['image/jpeg',jpeg(w,h)],
      ['image/webp',riff(vp8(w,h))],['image/webp',riff(vp8l(w,h))],['image/webp',riff(vp8x(w,h))]]){
      exact(data(mime,body),w,h);
      exact('DATA:'+mime+';BASE64,'+escapedBase64(body),w,h);
      exact('data:'+mime+','+encoded(body),w,h);
    }
  }
});
