// Local dictation only opens the mic after an explicit click. No automatic Send.
// The main composer and each reply card are voice targets: {field, voiceStatus, voiceButton, voiceCancel}.
// One recording runs at a time, and its transcript can only reach the target that started it.
const mainVoice={field:byId("chat-input"),voiceStatus:byId("local-voice-status"),voiceButton:byId("local-voice-button"),voiceCancel:byId("local-voice-cancel")};
let voiceSession=null;
function voiceNote(target,message) {target.voiceStatus.textContent=message;}
function voiceBusy(target) {return voiceSession?.target===target;}
// Setup has no mic or draft, so it does not count as dictating.
function voiceDictating(target) {
  return voiceSession!==null && voiceSession.phase!=="setup" && (!target || voiceBusy(target));
}
function paintVoice(target) {
  if(!target.voiceButton)return;
  const own=voiceBusy(target), stoppable=own && ["starting","recording"].includes(voiceSession.phase);
  target.voiceButton.disabled=voiceSession!==null && !stoppable;
  target.voiceButton.textContent=stoppable ? "Stop dictation" : "Dictate";
  target.voiceCancel.hidden=!own;
}
function paintVoices() {for(const target of [mainVoice,...replyCards.values()])paintVoice(target);}
function setVoicePhase(capture,phase,message) {
  capture.phase=phase; capture.message=message;
  voiceNote(capture.target,message);
  paintVoices();
}
// Explain a refused action, then show what dictation is doing again.
function voiceRefuse(target,message) {
  const capture=voiceSession;
  capture.endRefusal?.();
  voiceNote(target,message);
  const timer=setTimeout(()=>capture.endRefusal?.(),4000);
  capture.endRefusal=()=>{
    clearTimeout(timer);
    capture.endRefusal=null;
    if(target.voiceStatus.textContent===message)voiceNote(target,target===capture.target ? capture.message : "");
  };
}
function endRecording(capture) {
  clearTimeout(capture.timer);
  capture.stream?.getTracks().forEach(track=>track.stop());
  capture.node?.disconnect();
  capture.source?.disconnect();
  capture.context?.close().catch(()=>{});
}
function voiceReset(capture,message) {
  if(voiceSession!==capture)return;
  voiceSession=null;
  capture.controller.abort();
  capture.endRefusal?.();
  endRecording(capture);
  capture.drained?.();
  capture.audio.length=0;
  voiceNote(capture.target,message);
  paintVoices();
}
// Cancel buttons, page close and Quit stop everything, including a model download.
function cancelVoice() {
  if(voiceSession)voiceReset(voiceSession,"Dictation cancelled.");
}
// Navigation ends dictation, but the one-time setup has no mic or draft to protect.
function cancelVoiceContext() {
  if(voiceDictating())cancelVoice();
}
// The mic delivers 4096-sample blocks, so wait for the one in progress when Stop was pressed.
function lastVoiceBlock(capture) {
  return new Promise(resolve=>{
    const timer=setTimeout(resolve,500);
    capture.drained=()=>{clearTimeout(timer);resolve();};
  });
}
function scopeVoice(capture) {
  if(voiceSession!==capture) {endRecording(capture);return false;}
  return true;
}
// A transcript belongs to the exact thread, composer and draft it was started from.
function voiceDraftUnchanged(capture) {
  const {target}=capture;
  if(activeThreadId!==capture.thread || chatHome.hidden || target.field.value!==capture.draft)return false;
  return target===mainVoice || target.field.isConnected;
}
// "Listening" is shown only once audio is being captured, and the time limit runs from there.
function startListening(capture) {
  if(voiceSession!==capture || capture.phase!=="starting")return;
  clearTimeout(capture.timer);
  capture.timer=setTimeout(()=>finishVoice(capture),60000);
  setVoicePhase(capture,"recording","Listening… (up to 60 seconds)");
}
async function finishVoice(capture) {
  if(voiceSession===capture && capture.phase==="starting") {voiceReset(capture,"Stopped before the microphone started.");return;}
  if (voiceSession!==capture || capture.phase!=="recording") return;
  setVoicePhase(capture,"finishing","Finishing recording…");
  if(capture.node) {
    await lastVoiceBlock(capture);
    if(voiceSession!==capture)return;
  }
  endRecording(capture);
  setVoicePhase(capture,"transcribing","Transcribing locally…");
  try {
    const audio=new Blob(capture.audio,{type:"application/octet-stream"});
    capture.audio.length=0;
    const {text}=await getJson("/api/local-voice/transcribe",{method:"POST",body:audio,signal:AbortSignal.any([capture.controller.signal,AbortSignal.timeout(125000)])});
    if(voiceSession!==capture)return;
    if (!voiceDraftUnchanged(capture)) {voiceReset(capture,"Draft changed. Dictation was not inserted."); return;}
    if (!text) {voiceReset(capture,"No speech recognized."); return;}
    const input=capture.target.field; // Read late: a redraw replaces a reply card's field.
    const separator=input.value && !/\s$/.test(input.value)?" ":"";
    if (input.value.length+separator.length+text.length>input.maxLength) {voiceReset(capture,"Dictation exceeds the draft limit.");return;}
    input.value+=separator+text;
    input.dispatchEvent(new Event("input",{bubbles:true}));
    input.focus();
    voiceReset(capture,capture.target===mainVoice ? "Dictated locally. Edit or Send." : "Dictated locally. Edit, then Use reply.");
  } catch(error) {voiceReset(capture,error.message);}
}
async function toggleVoice(target) {
  if(voiceSession){if(voiceBusy(target))await finishVoice(voiceSession);return;}
  const capture={target,thread:activeThreadId,draft:target.field.value,audio:[],controller:new AbortController()};
  voiceSession=capture;
  setVoicePhase(capture,"preparing","");
  try {
    const {available,ready}=await getJson("/api/local-voice",{signal:capture.controller.signal});
    if(!scopeVoice(capture))return;
    if (!available) {voiceReset(capture,"Local speech engine is unavailable on this computer.");return;}
    if (!ready) {
      setVoicePhase(capture,"setup","Local Parakeet model requires a one-time 740 MB download.");
      if (!window.confirm("Download the local speech model (740 MB)? No speech will leave this computer.")) {voiceReset(capture,"Setup cancelled.");return;}
      setVoicePhase(capture,"setup","Downloading local speech model…");
      await getJson("/api/local-voice/setup",{method:"POST",signal:AbortSignal.any([capture.controller.signal,AbortSignal.timeout(16*60*1000)])});
      voiceReset(capture,"Model ready. Press Dictate to record.");return;
    }
    setVoicePhase(capture,"starting","Starting microphone…");
    capture.stream=await navigator.mediaDevices.getUserMedia({audio:{channelCount:1},video:false});
    if(!scopeVoice(capture))return;
    capture.context=new AudioContext({sampleRate:16000});
    if(capture.context.sampleRate!==16000) throw Error("This browser cannot record at 16 kHz.");
    await new Promise((resolve,reject)=>{
      capture.timer=setTimeout(()=>reject(Error("The browser did not start audio recording. Try again.")),5000);
      capture.context.resume().then(resolve,reject);
    });
    if(!scopeVoice(capture))return;
    clearTimeout(capture.timer);
    capture.source=capture.context.createMediaStreamSource(capture.stream);
    capture.node=capture.context.createScriptProcessor(4096,1,1);
    let samples=0;
    capture.node.onaudioprocess=event=>{
      if(voiceSession!==capture)return;
      const data=event.inputBuffer.getChannelData(0);
      if(capture.phase==="starting") {
        capture.running=true;
        if(data.every(sample=>sample===0))return; // Filler from before the microphone delivers.
        startListening(capture); // This first real block is kept below.
      }
      const length=Math.min(data.length,960000-samples);
      if(length<=0){capture.drained?.();return;}
      const pcm=new ArrayBuffer(length*2), view=new DataView(pcm);
      for(let i=0;i<length;i++)view.setInt16(i*2,Math.round(Math.max(-1,Math.min(1,data[i]))*32767),true);
      capture.audio.push(pcm);samples+=length;
      capture.drained?.();
    };
    capture.source.connect(capture.node);
    capture.node.connect(capture.context.destination);
    capture.timer=setTimeout(()=>{
      // Some microphones send pure silence until someone speaks; blocks still prove it is running.
      if(capture.running)startListening(capture);
      else voiceReset(capture,"No audio arrived from the microphone. Check it, then try again.");
    },2000);
  } catch(error) {voiceReset(capture,error.message || "Microphone unavailable.");}
}
// Called each time a reply card is drawn. Its voice status is separate from the photo and
// reply note, and the same element moves into each redraw so its message survives.
function addReplyVoice(card,actions) {
  card.voiceButton=questionButton("Dictate",()=>toggleVoice(card));
  card.voiceCancel=questionButton("Cancel dictation",cancelVoice);
  card.voiceCancel.className="button quiet";
  actions.append(card.voiceButton,card.voiceCancel);
  if(!card.voiceStatus) {
    card.voiceStatus=document.createElement("p");
    card.voiceStatus.setAttribute("role","status");
  }
  actions.after(card.voiceStatus);
  paintVoice(card);
}
// After the transcript redraws, stop recording for a reply card that is gone.
// A model setup continues instead, under the main composer so Cancel stays reachable.
function keepVoiceTarget() {
  if(!voiceSession || voiceSession.target===mainVoice || voiceSession.target.field.isConnected)return;
  if(voiceDictating()){cancelVoice();return;}
  const message=voiceSession.target.voiceStatus.textContent;
  voiceSession.target=mainVoice;
  setVoicePhase(voiceSession,"setup",message);
}
mainVoice.voiceButton.addEventListener("click",()=>toggleVoice(mainVoice));
mainVoice.voiceCancel.addEventListener("click",cancelVoice);
window.addEventListener("pagehide",cancelVoice);
