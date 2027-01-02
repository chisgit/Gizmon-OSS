// Isolate the same transcribe-cpp native recognizer Orca uses from Gizmon's server.
import { TranscribeModel } from "transcribe-cpp";
let model, modelPath;
process.on("disconnect",()=>process.exit(0));
process.on("message",async ({path,audio})=>{
  try {
    if (path!==modelPath) {
      model?.dispose();
      model=await TranscribeModel.load(path);
      modelPath=path;
    }
    const pcm=new Float32Array(audio.length/2);
    for(let i=0;i<pcm.length;i++) pcm[i]=audio.readInt16LE(i*2)/32768;
    const result=await model.transcribe(pcm);
    process.send({text:result.text.trim()});
  } catch {
    process.send({error:true});
  }
});
