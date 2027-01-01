'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {createRequestScope} = require('../lib/proxy-common.js');

function scopeFixture(socket=new EventEmitter()) {
  const req=Object.assign(new EventEmitter(),{socket,complete:false,destroyed:false});
  const res=Object.assign(new EventEmitter(),{socket,destroyed:false,writableEnded:false,writableFinished:false});
  const scope=createRequestScope(req,res);
  return {req,res,scope,socket};
}
function upstream() {
  const stream=new EventEmitter();
  stream.destroys=0;
  stream.destroy=()=>{stream.destroys++;stream.emit('close');};
  return stream;
}

for(const flag of ['aborted request','destroyed incomplete request','destroyed response','destroyed socket','ended socket']){
  test(`observable terminal flags settle upstream scopes before deferred events: ${flag}`,()=>{
    const {scope,req,res,socket}=scopeFixture();
    const outgoing=upstream(),response=upstream();
    scope.trackRequest(outgoing);scope.trackResponse(response);
    let aborts=0;scope.signal.addEventListener('abort',()=>aborts++);
    switch(flag){
      case 'aborted request': req.aborted=true;break;
      case 'destroyed incomplete request': req.destroyed=true;break;
      case 'destroyed response': res.destroyed=true;break;
      case 'destroyed socket': socket.destroyed=true;break;
      case 'ended socket': socket.writableEnded=true;break;
    }
    // No req/res or socket event has been emitted yet.
    assert.equal(scope.stopped(),true);
    assert.equal(scope.cancelled(),true);
    assert.equal(aborts,1);
    assert.equal(outgoing.destroys,1);
    assert.equal(response.destroys,1);
    assert.equal(scope.upstreamRequests.size,0);
    assert.equal(scope.upstreamResponses.size,0);
    scope.cancel();req.emit('aborted');res.emit('close');socket.emit('close');
    assert.equal(aborts,1);
    assert.equal(outgoing.destroys,1);
    const late=upstream();assert.equal(scope.trackResponse(late),false);assert.equal(late.destroys,1);
  });
}
test('a completed upload is not request cancellation, including normal readable destruction',()=>{
  const {scope,req,res,socket}=scopeFixture();
  const response=upstream();scope.trackResponse(response);
  req.complete=true;req.destroyed=true;req.readableEnded=true;req.emit('close');
  assert.equal(scope.stopped(),false);assert.equal(scope.cancelled(),false);
  assert.equal(response.destroys,0);
  res.writableFinished=true;res.writableEnded=true;
  assert.equal(scope.stopped(),true);assert.equal(scope.cancelled(),false);
  assert.equal(response.destroys,1);
  assert.equal(socket.listenerCount('close'),0);assert.equal(socket.listenerCount('end'),0);
});
test('pipelined scopes share one physical socket observer; finishing one never cancels its siblings',()=>{
  const socket=new EventEmitter();
  const peers=Array.from({length:24},()=>scopeFixture(socket));
  const streams=peers.map(p=>{const stream=upstream();p.scope.trackRequest(stream);return stream;});
  assert.equal(socket.listenerCount('close'),1);
  assert.equal(socket.listenerCount('end'),1);
  for(const peer of peers.slice(0,12)){
    peer.res.writableFinished=true;peer.res.emit('finish');
    assert.equal(peer.scope.cancelled(),false);
  }
  assert.equal(socket.listenerCount('close'),1);
  assert.ok(peers.slice(12).every(p=>!p.scope.stopped()));
  socket.destroyed=true;socket.emit('close');
  assert.ok(peers.slice(12).every(p=>p.scope.cancelled()));
  assert.ok(streams.every(s=>s.destroys===1));
  assert.equal(socket.listenerCount('close'),0);
  assert.equal(socket.listenerCount('end'),0);
});
test('socket FIN only cancels when the server ended the writable half',()=>{
  const {scope,socket}=scopeFixture();
  socket.readableEnded=true;socket.emit('end');
  assert.equal(scope.stopped(),false,'an explicitly half-open HTTP server can still respond');
  socket.writableEnded=true;socket.emit('close');
  assert.equal(scope.cancelled(),true);
});
