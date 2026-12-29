import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
test('real offscreen code renews tab capture with exact geometry without reconnecting WebRTC', async () => {
  const saved = Object.getOwnPropertyDescriptor(globalThis,'navigator');
  const globals = {chrome:globalThis.chrome,WebSocket:globalThis.WebSocket,RTCPeerConnection:globalThis.RTCPeerConnection,
    RTCRtpSender:globalThis.RTCRtpSender,
    document:globalThis.document,createImageBitmap:globalThis.createImageBitmap,fetch:globalThis.fetch,
    MediaStreamTrackGenerator:globalThis.MediaStreamTrackGenerator,MediaStream:globalThis.MediaStream,VideoFrame:globalThis.VideoFrame};
  let listener,socket,lastPc,encoding,preferredCodecs,ids=0,replacements=0,connections=0,requestedFrames=0,canvasDraws=0;
  const notifications=[],messages=[],sent=[],opened=[],tracks=[],channels=[],clipboardPosts=[],canvases=[];
  const id='a'.repeat(32);
  const rpc=(command,extra={})=>new Promise(resolve=>listener({target:'offscreen',sessionId:'session',command,...extra},{id,url:`chrome-extension://${id}/worker.js`},resolve));
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:{
    mediaDevices:{getUserMedia:async c=>{
      opened.push(c); const m=c.video.mandatory;
      const track={readyState:'live',contentHint:'',onended:null,stop(){this.readyState='ended';},getSettings:()=>({width:m.maxWidth,height:m.maxHeight})};
      tracks.push(track); return {getTracks:()=>[track],getVideoTracks:()=>[track]};
    }},
  }});
  globalThis.createImageBitmap=async()=>({width:1,height:1,close(){}});
  globalThis.document={createElement:tag=>tag==='canvas'?(() => {
    const canvas = {
      width:0,height:0,
      getContext:()=>({drawImage(){canvasDraws++;},getImageData:()=>({data:new Uint8ClampedArray([255,0,0,255])})}),
      captureStream:rate=> {
        assert.equal(rate,0);
        const track={readyState:'live',contentHint:'',onended:null,requestFrame(){requestedFrames++;},stop(){this.readyState='ended';}};
        tracks.push(track);
        return {getTracks:()=>[track],getVideoTracks:()=>[track]};
      },
    };
    canvases.push(canvas); return canvas;
  })():{}};
  globalThis.fetch=async(url,options)=>{clipboardPosts.push({url,options});return {ok:true,status:204};};
  globalThis.chrome={runtime:{id,getURL:p=>`chrome-extension://${id}/${p}`,onMessage:{addListener:f=>{listener=f;}},sendMessage:async m=>{
    notifications.push(m);
    if(m.command==='capture-id')return {ok:true,value:`renewed-${++ids}`};
    if(m.command==='approved')await rpc('gate',{gate:{type:'gate',enabled:true,generation:1}});
    return {ok:true,value:{alive:true}};
  }}};
  globalThis.WebSocket=class {
    static OPEN=1;
    constructor(){socket=this;this.readyState=1;queueMicrotask(()=>this.onopen());}
    send(raw){const m=JSON.parse(raw);messages.push(m);if(m.type==='join')queueMicrotask(()=>this.onmessage({data:JSON.stringify({type:'joined'})}));}
    close(){this.readyState=3;}
  };
  globalThis.RTCRtpSender = {
    getCapabilities: kind => kind === 'video' ? { codecs: [
      { mimeType: 'video/VP8' }, { mimeType: 'video/H264' }, { mimeType: 'video/VP9', sdpFmtpLine: 'profile-id=0' }, { mimeType: 'video/rtx' },
    ] } : { codecs: [] },
  };
  globalThis.RTCPeerConnection=class {
    constructor(){connections++;lastPc=this;this.transceivers=[];}
    addTrack(){
      const sender={getParameters:()=>({encodings:[{}]}),setParameters:async p=>{encoding=p;},replaceTrack:async track=>{assert.equal(track.readyState,'live');replacements++;}};
      this.transceivers.push({sender,setCodecPreferences:codecs=>{preferredCodecs=codecs;}});
      return sender;
    }
    getTransceivers(){return this.transceivers;}
    createDataChannel(label){
      const channel={label,readyState:'connecting',bufferedAmount:0,
        send:data=>{if(label==='control'&&typeof data==='string')sent.push(JSON.parse(data));},
        close(){this.readyState='closed';}};
      channels.push(channel);return channel;
    }
    async createOffer(){return {type:'offer',sdp:'v=0'};}
    async setLocalDescription(sdp){this.localDescription={toJSON:()=>sdp};}
    close(){}
  };
  try {
    await import('../extension/offscreen.js');
    assert.equal((await rpc('capture',{streamId:'initial-tab',width:960,height:1100,degradationPreference:'maintain-framerate'})).ok,true);
    assert.equal(opened[0].video.mandatory.maxWidth,960);
    assert.equal((await rpc('connect',{server:'http://192.168.1.20:18787',room:{room:'a'.repeat(64),hostToken:'b'.repeat(64),expiresAt:0}})).ok,true);
    socket.onmessage({data:JSON.stringify({type:'pending'})});await delay(5);assert.ok(messages.some(m=>m.type==='approve'));
    socket.onmessage({data:JSON.stringify({type:'approved'})});await delay(5);
    const firstControl=channels.find(c=>c.label==='control'), firstClipboard=channels.find(c=>c.label==='clipboard');
    firstControl.readyState='open';firstControl.onopen();firstClipboard.readyState='open';assert.equal(sent[0].enabled,true);
    const payload={type:'viewport',width:1600,height:900,dpr:1,pixelWidth:1600,pixelHeight:900};
    assert.equal((await rpc('resize',{payload})).ok,true);
    assert.equal(ids,1);assert.equal(replacements,1);assert.equal(connections,1);
    assert.equal(tracks[0].readyState,'ended');assert.equal(tracks[0].onended,null);
    assert.equal(opened[1].video.mandatory.minWidth,1600);assert.equal(opened[1].video.mandatory.minHeight,900);
    assert.ok(sent.some(m=>m.type==='viewport'&&m.captureWidth===1600&&m.captureHeight===900));
    await rpc('resize',{payload});assert.equal(ids,1,'unchanged navigation geometry must not recapture');
    await rpc('resize',{payload:{...payload,repair:true}});assert.equal(ids,2,'repair must renew an unchanged tab capture');
    await Promise.all([rpc('resize',{payload:{...payload,pixelWidth:800,pixelHeight:1200}}),rpc('resize',{payload:{...payload,pixelWidth:2880,pixelHeight:1800}})]);
    assert.equal(ids,4);assert.equal(replacements,4);assert.equal(connections,1);
    assert.equal(tracks.at(-1).getSettings().width,2880);assert.equal(tracks.at(-1).readyState,'live');
    assert.equal(tracks.at(-1).contentHint,'motion');
    assert.equal(encoding.degradationPreference,'maintain-framerate');
    assert.equal(encoding.encodings[0].maxFramerate,60);
    assert.equal(encoding.encodings[0].maxBitrate,14_000_000);
    assert.equal(preferredCodecs[0].mimeType,'video/H264');
    firstControl.onmessage({data:'{"input":"sample"}'});await delay(5);assert.ok(notifications.some(m=>m.command==='input'));
    firstClipboard.onmessage({data:JSON.stringify({type:'clipboard-start',id:'clip-1',mime:'image/png',size:3})});
    firstClipboard.onmessage({data:new Uint8Array([1,2,3]).buffer});
    firstClipboard.onmessage({data:JSON.stringify({type:'clipboard-end',id:'clip-1'})});await delay(5);
    assert.equal(clipboardPosts.length,0,'images must stay in the host browser');
    const intent=notifications.find(m=>m.command==='clipboard-paste');
    assert.ok(intent); assert.match(intent.jobId,/^[a-f0-9-]{36}$/); assert.equal(intent.generation,1);
    socket.onmessage({data:JSON.stringify({type:'pending'})});await delay(5);
    assert.equal(firstControl.readyState,'closed');assert.equal(firstClipboard.readyState,'closed');
    socket.onmessage({data:JSON.stringify({type:'approved'})});await delay(5);
    assert.equal(connections,2,'rejoining viewer creates a fresh peer without ending the share session');
    await rpc('stop');assert.ok(tracks.every(t=>t.readyState==='ended'));
    assert.equal((await rpc('capture',{source:'debugger',width:640,height:480,degradationPreference:'balanced'})).ok,true);
    assert.equal(canvases.at(-1).width,640);
    assert.equal((await rpc('connect',{server:'http://192.168.1.20:18787',room:{room:'d'.repeat(64),hostToken:'e'.repeat(64),expiresAt:0}})).ok,true);
    socket.onmessage({data:JSON.stringify({type:'pending'})}); await delay(5);
    socket.onmessage({data:JSON.stringify({type:'approved'})}); await delay(5);
    const managedControl = channels.filter(c=>c.label==='control').at(-1);
    managedControl.readyState='open'; managedControl.onopen();
    const managedViewport = {type:'viewport',width:1280,height:720,dpr:1,pixelWidth:1280,pixelHeight:720};
    await rpc('resize',{payload:managedViewport});
    assert.ok(sent.some(m=>m.type==='viewport'&&m.captureWidth===1280&&m.captureHeight===720),
      'debugger captures must acknowledge the negotiated physical size');
    assert.equal((await rpc('frame',{data:'aGVsbG8='})).ok,true);
    assert.equal(requestedFrames,1);
    assert.equal(canvases.at(-1).width,1);
    assert.equal(canvases.at(-1).height,1);
    assert.equal(tracks.at(-1).contentHint,'detail');
    assert.equal(encoding.degradationPreference,'balanced');
    assert.equal(encoding.encodings[0].maxFramerate,30);
    assert.equal(encoding.encodings[0].maxBitrate,4_000_000);
    assert.equal(preferredCodecs[0].mimeType,'video/VP9');
    assert.ok(notifications.some(m=>m.command==='capture-size'&&m.width===1&&m.height===1));
    // Reconnecting/connecting on a static page must dirty the canvas and push a cached frame
    const drawsBeforeConnect = canvasDraws, framesBeforeConnect = requestedFrames;
    lastPc.connectionState = 'connected';
    lastPc.onconnectionstatechange();
    assert.equal(canvasDraws, drawsBeforeConnect + 1, 'keepalive must dirty canvas before requestFrame');
    assert.equal(requestedFrames, framesBeforeConnect + 1, 'connected peer must immediately receive cached canvas frame');
    assert.equal(encoding.encodings[0].active, true);
    // Hiding the viewer pauses WebRTC video encoding and suppresses keepalive ticks
    assert.equal((await rpc('visibility', { hidden: true })).ok, true);
    assert.equal(encoding.encodings[0].active, false);
    const framesWhileHidden = requestedFrames;
    await delay(450);
    assert.equal(requestedFrames, framesWhileHidden, 'hidden viewer must not receive keepalive frames');
    // Returning to foreground immediately re-enables encoding and pushes the cached canvas frame
    const drawsBeforeResume = canvasDraws, framesBeforeResume = requestedFrames;
    assert.equal((await rpc('visibility', { hidden: false })).ok, true);
    assert.equal(encoding.encodings[0].active, true);
    assert.equal(canvasDraws, drawsBeforeResume + 1);
    assert.equal(requestedFrames, framesBeforeResume + 1);
    // Adaptive keepalive backs off from 350ms to 2000ms once the page stays static for >5s
    const realNow = performance.now.bind(performance);
    let clockShift = 6000;
    const origNow = performance.now;
    performance.now = () => realNow() + clockShift;
    try {
      const framesAtIdleStart = requestedFrames;
      await delay(450);
      assert.equal(requestedFrames, framesAtIdleStart + 1, 'first tick after >5s idle triggers one keepalive');
      // Next tick 450ms later is <2000ms since lastFrameAt, so keepalive stays quiet
      const framesAfterOneIdleTick = requestedFrames;
      await delay(450);
      assert.equal(requestedFrames, framesAfterOneIdleTick, 'static keepalive must back off to 2000ms interval');
    } finally {
      performance.now = origNow;
    }
    await rpc('stop');
    let written=0,closed=0,aborted=0;
    globalThis.MediaStreamTrackGenerator=class {
      constructor() {
        this.readyState='live';
        this.writable={getWriter:()=>({
          write:async frame=>{assert.ok(frame.timestamp>=0);written++;},
          abort:async()=>{aborted++;},
        })};
        tracks.push(this);
      }
      stop(){this.readyState='ended';}
    };
    globalThis.MediaStream=class {
      constructor(tracks){this.tracks=tracks;}
      getTracks(){return this.tracks;}
      getVideoTracks(){return this.tracks;}
    };
    globalThis.VideoFrame=class {
      constructor(bitmap,{timestamp}){this.timestamp=timestamp;assert.equal(bitmap.width,1);}
      close(){closed++;}
    };
    assert.equal((await rpc('capture',{source:'debugger',width:640,height:480,degradationPreference:'balanced'})).ok,true);
    await rpc('frame',{data:'aGVsbG8='});
    await rpc('frame',{data:'aGVsbG8='});
    assert.equal(written,2,'generated video publishes each frame without a canvas paint');
    assert.equal(closed,2,'video frames release their native storage');
    assert.equal((await rpc('replace-capture',{source:'debugger',width:800,height:600,degradationPreference:'balanced',captureMode:'canvas'})).ok,true);
    assert.equal(canvases.at(-1).width,800);
    assert.equal(canvases.at(-1).height,600);
    const framesBeforeReplace = requestedFrames;
    await rpc('frame',{data:'aGVsbG8='});
    assert.equal(requestedFrames, framesBeforeReplace + 1, 'replacing a detached managed capture keeps the media session alive');
    await rpc('stop');
    assert.equal(aborted,1,'stopping unblocks pending frame writes');
  } finally {
    await rpc('stop'); if(saved)Object.defineProperty(globalThis,'navigator',saved);else delete globalThis.navigator;
    Object.assign(globalThis,globals);
  }
});
