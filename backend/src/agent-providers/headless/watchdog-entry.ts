/**
 * Generic Node watchdog script that outlives a crashed Backend, owns only the
 * child process it spawned, enforces output/file size & deadline bounds, and
 * removes matching temporary files (such as screen-recording frames) after the
 * child exits.
 */
export const headlessWatchdogScript = String.raw`
const {spawn}=require('node:child_process');
const fs=require('node:fs');
const path=require('node:path');
const [binary,encodedArgs,directory,deadlineText,maxBytesText,outputFile,encodedGlobs]=process.argv.slice(1);
const args=JSON.parse(encodedArgs);
const deadline=Number(deadlineText);
const maxBytes=Number(maxBytesText)||1048576;
const globs=JSON.parse(encodedGlobs||'[]');
const patterns=globs.map(g=>new RegExp(g));
const child=spawn(binary,args,{cwd:directory,stdio:['pipe','pipe','pipe'],detached:process.platform!=='win32'});
let stopped=false,force,timer,monitor,bytes=0;
function signalChild(signal){if(!child.pid||child.exitCode!==null)return;try{process.kill(-child.pid,signal);}catch{child.kill(signal);}}
function stop(){
 if(stopped)return;stopped=true;
 signalChild('SIGTERM');force=setTimeout(()=>signalChild('SIGKILL'),3000);
}
process.on('disconnect',stop);process.on('SIGTERM',stop);process.on('SIGINT',stop);
process.stdin.pipe(child.stdin);child.stdin.on('error',()=>{});
for(const [stream,target]of [[child.stdout,process.stdout],[child.stderr,process.stderr]]){
 stream.on('data',b=>{bytes+=b.length;if(bytes>maxBytes)stop();else target.write(b);});
}
timer=setTimeout(stop,Math.max(1,deadline-Date.now()));
if(outputFile){
 monitor=setInterval(()=>{try{if(fs.statSync(outputFile).size>maxBytes)stop();}catch{}},100);
}
const cleanup=code=>{
 process.stdin.unpipe(child.stdin);process.stdin.destroy();
 clearTimeout(timer);clearTimeout(force);clearInterval(monitor);
 try{
  for(const name of fs.readdirSync(directory)){
   if(patterns.some(re=>re.test(name)))fs.unlinkSync(path.join(directory,name));
  }
 }catch{}
 process.exitCode=code;
 if(process.connected)process.disconnect();
};
child.once('error',()=>cleanup(1));
child.once('close',code=>cleanup(stopped?124:code??1));
`;
