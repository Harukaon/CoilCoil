import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFile, mkdtemp, mkdir, readFile, realpath, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { inspectSshClaudeCode, startSshClaudeCode, type SshClaudeMetadata, type SshClaudeTransportDependencies } from "../src/main/claude-code-ssh.ts";
import type { ClaudeCodeHookEvent } from "../src/main/claude-code-hooks.ts";
import type { ClaudeRemoteUsage } from "../src/main/usage-claude-accounting.ts";
import { SSH_CLAUDE_HELPER_SOURCE } from "../src/main/claude-code-ssh-helper.ts";

const ID = 'aa178122-cd64-483a-bd34-e994a7edb6ab';
const NEXT = 'af517888-7af9-46b5-878e-a801601bba8b';
const THIRD = 'bb278122-cd64-483a-bd34-e994a7edb6ab';
const FINAL = 'cc378122-cd64-483a-bd34-e994a7edb6ab';
const FAKE = String.raw`#!/usr/bin/env python3
import os,sys,json,pathlib,subprocess,termios,tty,signal,time,datetime
if '--version' in sys.argv:
 print('2.1.316 (Claude Code)');sys.exit(0)
id=sys.argv[2]; cwd=os.getcwd(); root=pathlib.Path(os.environ.get('CLAUDE_CONFIG_DIR',str(pathlib.Path.home()/'.claude')))/'projects'/''.join(c if c.isascii() and (c.isalnum() or c=='-') else '-' for c in cwd)
root.mkdir(parents=True,exist_ok=True)
settings=json.loads(pathlib.Path(sys.argv[sys.argv.index('--settings')+1]).read_text())
resumed_compact=None
if '--resume' in sys.argv and (root/(id+'.jsonl')).is_file():
 for line in (root/(id+'.jsonl')).read_text().splitlines():
  try: record=json.loads(line)
  except ValueError: continue
  if record.get('isCompactSummary'): resumed_compact=record.get('message',{}).get('content')
def append(value):
 value.update(sessionId=id,cwd=cwd,timestamp='2026-11-02T00:00:00Z')
 with (root/(id+'.jsonl')).open('a') as out:out.write(json.dumps(value)+'\n')
def hook(name,extra=None):
 for item in settings['hooks'][name][0]['hooks']:
  event={'hook_event_name':name,'session_id':id};event.update(extra or {})
  subprocess.run([item['command']]+item['args'],input=json.dumps(event).encode(),check=True)
append({'type':'user','isMeta':True,'message':{'content':'startup'}})
hook('SessionStart',{'source':'resume' if '--resume' in sys.argv else 'startup'})
tty.setraw(0)
print('\r\nREMOTE_READY '+str(os.getpid())+'\r\n',end='',flush=True)
if resumed_compact: print('\r\nRESUME_COMPACT '+id+' '+resumed_compact+'\r\n',end='',flush=True)
line=''
while True:
 c=sys.stdin.read(1)
 if not c:break
 if c not in '\r\n':line+=c;continue
 command=line;line=''
 if command=='quit':break
 if command=='continue-and-exit':
  append({'type':'continued-in','continuedInSessionId':'af517888-7af9-46b5-878e-a801601bba8b'});print('\r\nCONTINUED_BEFORE_EXIT\r\n',end='',flush=True);break
 if command in ['compact-same','compact-inplace','compact-changed']:
  if command=='compact-changed': id='af517888-7af9-46b5-878e-a801601bba8b'
  transcript=root/(id+'.jsonl')
  # Exercise a real transcript replacement rather than appending a title hint.
  inplace=command=='compact-inplace'; marker='SUMMARY_INPLACE_' if inplace else 'SUMMARY_'; title='Compacted in-place ' if inplace else 'Compacted '
  records=[{'type':'system','subtype':'compact_boundary'},{'type':'user','isCompactSummary':True,'message':{'content':marker+id}},{'type':'ai-title','aiTitle':title+id}]
  for value in records:value.update(sessionId=id,cwd=cwd,timestamp='2026-11-03T00:00:00Z')
  contents=''.join(json.dumps(value)+'\n' for value in records)
  if inplace: transcript.write_text(contents)
  else:
   temporary=transcript.with_suffix('.compact.tmp');temporary.write_text(contents);temporary.replace(transcript)
  hook('SessionStart',{'source':'compact','session_id':id.upper(),'cwd':cwd,'transcript_path':str(transcript)})
  print('\r\nCOMPACTED '+id+'\r\n',end='',flush=True);continue
 if command=='spoof-compact':
  event={'hook_event_name':'SessionStart','source':'compact','session_id':'af517888-7af9-46b5-878e-a801601bba8b','cwd':cwd}
  item=settings['hooks']['SessionStart'][0]['hooks'][0]
  nested='import subprocess,sys;subprocess.run(sys.argv[1:],input='+repr(json.dumps(event).encode())+')'
  subprocess.run([sys.executable,'-c',nested,item['command']]+item['args'],check=True)
  print('\r\nSPOOF_COMPACT_DONE\r\n',end='',flush=True);continue
 if command=='usage':
  value={'type':'assistant','sessionId':id,'cwd':cwd,'timestamp':datetime.datetime.now(datetime.timezone.utc).isoformat(),'message':{'id':'owned-usage','model':'claude-sonnet','stop_reason':'end_turn','content':'PRIVATE_USAGE_CONTENT','usage':{'input_tokens':100,'output_tokens':20,'cache_read_input_tokens':40}}}
  with (root/(id+'.jsonl')).open('a') as out:out.write(json.dumps(value)+'\n')
  hook('PostToolUse',{'tool_name':'accounting-test'});print('\r\nUSAGE_WRITTEN\r\n',end='',flush=True);continue
 if command=='fork':
  id='af517888-7af9-46b5-878e-a801601bba8b';append({'type':'user','isMeta':True,'message':{'content':'fork'}});hook('SessionStart',{'source':'fork','transcript_path':str(root/(id+'.jsonl'))});print('\r\nFORKED\r\n',end='',flush=True);continue
 if command=='resume-original':
  id='aa178122-cd64-483a-bd34-e994a7edb6ab';hook('SessionStart',{'source':'resume','transcript_path':str(root/(id+'.jsonl'))});print('\r\nRESUMED\r\n',end='',flush=True);continue
 if command=='exit-with-child':
  child=subprocess.Popen([sys.executable,'-c','import time;time.sleep(120)'])
  print('\r\nINHERITED '+str(child.pid)+'\r\n',end='',flush=True);break
 if command=='detached':
  child=subprocess.Popen([sys.executable,'-c','import time;time.sleep(120)'],start_new_session=True)
  print('\r\nDETACHED '+str(child.pid)+'\r\n',end='',flush=True);continue
 hook('UserPromptSubmit',{'prompt':command})
 append({'type':'user','message':{'content':command}})
 append({'type':'ai-title','aiTitle':'Remote official title'})
 if command=='background':hook('Stop',{'background_tasks':[{'id':'monitor','status':'running'}],'session_crons':[]})
 elif command=='done':
  hook('Stop',{'background_tasks':[],'session_crons':[]});hook('Notification',{'notification_type':'idle_prompt'})
 print('\r\nGOT '+command+'\r\n',end='',flush=True)
`;
async function until(predicate: () => boolean | Promise<boolean>, label: string) {
  const deadline=Date.now()+10_000;
  while (!await predicate()) { assert.ok(Date.now()<deadline,label); await new Promise(r=>setTimeout(r,20)); }
}
async function fixture(t: TestContext) {
  const root=await mkdtemp(join(tmpdir(),'coil-ssh-test-'));
  const home=join(root,'home'); const cwd=join(home,"remote 'workspace'"); const bin=join(home,'bin');
  await mkdir(cwd,{recursive:true}); await mkdir(bin,{recursive:true}); await mkdir(join(root,'tmp'));
  await writeFile(join(bin,'claude'),FAKE,{mode:0o755});
  const shell=join(root,'login-shell');
  await writeFile(shell,'#!/bin/sh\nexec /bin/sh -c "$2"\n',{mode:0o755});
  const calls: {file:string;args:string[];env:NodeJS.ProcessEnv}[]=[];
  let child: ReturnType<typeof spawn>;
  const dependencies:SshClaudeTransportDependencies={handshakeMs:15_000,spawn:(file,args,options)=>{
    calls.push({file,args,env:options.env});
    child=spawn('/bin/sh',['-c',args.at(-1)!],{stdio:['pipe','pipe','pipe'],env:{...options.env,HOME:home,SHELL:shell,TMPDIR:join(root,'tmp'),PATH:`${bin}:${process.env.PATH}`}});
    return child;
  }};
  t.after(async()=>{child?.kill('SIGTERM');await rm(root,{recursive:true,force:true});});
  return {root,home,cwd,bin,calls,dependencies,target:{hostAlias:'my-ssh-alias',remoteCwd:cwd},child:()=>child};
}

async function seedNativeSession(f: Awaited<ReturnType<typeof fixture>>, id: string, entries: Record<string, unknown>[] = [], options: { meaningful?: boolean; cwd?: string } = {}) {
 const cwd=options.cwd??await realpath(f.cwd),project=join(await realpath(f.home),'.claude','projects',(await realpath(f.cwd)).replace(/[^a-zA-Z0-9-]/g,'-'));
 await mkdir(project,{recursive:true});const path=join(project,id+'.jsonl');
 const rows:Record<string,unknown>[]=[{type:'user',isMeta:options.meaningful===false,message:{content:options.meaningful===false?'startup':'original history'}}];
 rows.push(...entries);
 await writeFile(path,rows.map(row=>JSON.stringify({sessionId:id,cwd,timestamp:'2026-11-02T00:00:00Z',...row})+'\n').join(''));
 return path;
}
const continuation=(id:string)=>({type:'continued-in',continuedInSessionId:id});
const compactContext=(id:string)=>({type:'user',isCompactSummary:true,message:{content:'SUMMARY_'+id}});
function patchRemoteHelper(f: Awaited<ReturnType<typeof fixture>>, transform: (source: string) => string) {
 const original=Buffer.from(SSH_CLAUDE_HELPER_SOURCE).toString('base64'),patched=Buffer.from(transform(SSH_CLAUDE_HELPER_SOURCE)).toString('base64'),launch=f.dependencies.spawn!;
 assert.notEqual(original,patched,'fixture helper patch did not change the source');
 f.dependencies.spawn=(file,args,options)=>launch(file,args.map(arg=>arg.replace(original,patched)),options);
}

test('OpenSSH preserves aliases, strict host policy and remote login discovery without local model credentials',async t=>{
 const f=await fixture(t);
 const inspected=await inspectSshClaudeCode(f.target,f.dependencies);
 assert.equal(inspected.available,true,inspected.reason);
 assert.equal(inspected.remoteCwd,await import('node:fs/promises').then(fs=>fs.realpath(f.cwd)));
 assert.equal(inspected.configDirectory,join(await import('node:fs/promises').then(fs=>fs.realpath(f.home)),'.claude'));
 assert.equal(inspected.version,'2.1.316');
 const args=f.calls[0]!.args;
 assert.equal(args.at(-2),'my-ssh-alias');
 assert.ok(args.includes('BatchMode=yes'));assert.ok(args.includes('-T'));
 assert.ok(!args.some(arg=>arg.includes('StrictHostKeyChecking')));
 assert.equal(Object.keys(f.calls[0]!.env).some(key=>/^(ANTHROPIC_|OPENAI_|CLAUDE_)/.test(key)),false);
});

test('real SSH supervisor sends accounting-only usage from its owned run',async t=>{
 const f=await fixture(t);const usage:ClaudeRemoteUsage[]=[];
 const pty=await startSshClaudeCode({target:f.target,id:ID,resume:false,onHook(){},onMetadata(){},onUsage:row=>usage.push(row)},f.dependencies);
 t.after(()=>pty.close().catch(()=>undefined));
 let output='';pty.onData(data=>output+=data);
 await until(()=>output.includes('REMOTE_READY'),'remote startup missing');
 pty.write('usage\r');
 await until(()=>usage.length>0,'owned usage frame missing');
 assert.equal(usage[0]!.messageId,'owned-usage');assert.equal(usage[0]!.usage.total,160);
 assert.equal(JSON.stringify(usage).includes('PRIVATE_USAGE_CONTENT'),false);
 await pty.close();
});

test('SSH attachment uploads use acknowledged private files and keep them readable after terminal exit',async t=>{
 const f=await fixture(t);
 const legacy=join(f.home,'.cache','coilcoil','claude-ssh-runs','legacy','attachments','old.png');
 await mkdir(join(legacy,'..'),{recursive:true});await writeFile(legacy,'old image');
 const pty=await startSshClaudeCode({target:f.target,id:ID,resume:false,onHook(){},onMetadata(){}},f.dependencies);
 t.after(()=>pty.close().catch(()=>undefined));
 let output='';pty.onData(data=>output+=data);await until(()=>output.includes('REMOTE_READY'),'remote startup missing');
 const data=Buffer.alloc(180_000);for(let i=0;i<data.length;i++)data[i]=i%251;
 async function* chunks(){for(let offset=0;offset<data.length;offset+=48*1024)yield data.subarray(offset,offset+48*1024);}
 const path=await pty.uploadAttachment("screen 'shot.png",data.length,chunks());
 assert.ok(pty.attachmentRoot?.startsWith(join(await realpath(join(f.root,'tmp')),'coilcoil-claude-attachments-')));
 assert.equal(path.startsWith(`${pty.attachmentRoot}/`),true);assert.deepEqual(await readFile(path),data);
 assert.equal(path.includes('/claude-ssh-runs/'),false);
 if(process.platform!=='win32'){
  assert.equal((await import('node:fs/promises').then(fs=>fs.stat(path))).mode&0o777,0o600);
  assert.equal((await import('node:fs/promises').then(fs=>fs.stat(pty.attachmentRoot!))).mode&0o777,0o700);
 }
 assert.equal(output.includes('GOT '),false,'uploading a file must not type or submit input');
 const unicode=await pty.uploadAttachment('截图'.repeat(25)+'.png',0,(async function*(){})());
 assert.equal((await readFile(unicode)).length,0);
 await pty.close();assert.deepEqual(await readFile(path),data,'resume may still reference this artifact');
 assert.equal(await readFile(legacy,'utf8'),'old image','existing persistent attachments must not be migrated or removed');
});

test('failed and invalid SSH attachments do not kill the CLI or expose an incomplete path',async t=>{
 const f=await fixture(t);
 const pty=await startSshClaudeCode({target:f.target,id:ID,resume:false,onHook(){},onMetadata(){}},f.dependencies);
 t.after(()=>pty.close().catch(()=>undefined));
 async function* changed(){yield Buffer.from('too long');}
 await assert.rejects(pty.uploadAttachment('bad.bin',2,changed()),/变化/);
 await assert.rejects(pty.uploadAttachment('bad\nname',0,(async function*(){})()),/名称/);
 assert.equal(pty.connected,true);
 if(process.platform!=='win32'){
  const directory=pty.attachmentRoot!,victim=join(f.root,'replacement');await mkdir(victim);
  await rm(directory,{recursive:true});await symlink(victim,directory);
  await assert.rejects(pty.uploadAttachment('unsafe.txt',2,(async function*(){yield Buffer.from('ok');})()),/Unsafe attachment/);
  await unlink(directory);await mkdir(directory,{mode:0o700});
 }
 const path=await pty.uploadAttachment('okay.txt',2,(async function*(){yield Buffer.from('ok');})());
 assert.equal(await readFile(path,'utf8'),'ok');await pty.close();
});

test('real remote supervisor transports PTY input, neutral hooks, exact-ID metadata, fork and confirmed cleanup',async t=>{
 const f=await fixture(t);const hooks:ClaudeCodeHookEvent[]=[];const updates:SshClaudeMetadata[]=[];
 const pty=await startSshClaudeCode({target:f.target,id:ID,resume:false,onHook:e=>hooks.push(e),onMetadata:m=>updates.push(m)},f.dependencies);
 t.after(()=>pty.close().catch(()=>undefined));
 let output='';pty.onData(data=>output+=data);
 await until(()=>output.includes('REMOTE_READY'),'ready output missing');
 assert.notEqual(pty.pid,pty.remotePid);assert.equal(pty.metadata.id,ID);
 pty.write('work\r');await until(()=>hooks.some(e=>e.hook_event_name==='UserPromptSubmit'),'submit hook missing');
 await until(()=>updates.some(m=>m.title==='Remote official title'),'official title missing');
 assert.equal(hooks.every(e=>e.host_pid===pty.remotePid),true);
 assert.equal(updates.every(m=>m.id===ID),true);
 pty.resize(110,42);pty.write('background\r');await until(()=>hooks.some(e=>e.background_tasks?.length===1),'background hook missing');
 pty.write('fork\r');await until(()=>hooks.some(e=>e.session_id===NEXT),'fork hook missing');
 await until(()=>updates.some(m=>m.id===NEXT),'fork metadata missing');
 let exit:unknown;pty.onExit(event=>exit=event);
 await pty.close();assert.equal(pty.connected,false);assert.equal((exit as {remoteConfirmed:boolean}).remoteConfirmed,true);
 assert.equal((exit as {cleanup:{verified:boolean}}).cleanup.verified,true);
});

test('same-ID compact rereads replaced transcripts and resumes the same UUID with compacted context',async t=>{
 const f=await fixture(t),hooks:ClaudeCodeHookEvent[]=[],updates:SshClaudeMetadata[]=[];
 const options={target:f.target,id:ID,resume:false,onHook:(event:ClaudeCodeHookEvent)=>hooks.push(event),onMetadata:(value:SshClaudeMetadata)=>updates.push(value)};
 const pty=await startSshClaudeCode(options,f.dependencies);t.after(()=>pty.close().catch(()=>undefined));
 let output='';pty.onData(data=>output+=data);await until(()=>output.includes('REMOTE_READY'),'initial CLI missing');
 pty.write('work\r');await until(()=>updates.some(value=>value.title==='Remote official title'),'pre-compaction transcript not observed');
 pty.write('compact-same\r');await until(()=>updates.some(value=>value.id===ID&&value.title==='Compacted '+ID),'same-ID compact metadata did not refresh');
 assert.ok(hooks.some(event=>event.hook_event_name==='SessionStart'&&event.source==='compact'&&event.session_id===ID));
 assert.equal(pty.metadata.id,ID);assert.equal(pty.metadata.messageCount,1);assert.equal(pty.metadata.hasTranscript,true);
 assert.ok(pty.metadata.path?.endsWith('/'+ID+'.jsonl'));
 const inode=(await stat(pty.metadata.path!)).ino;
 pty.write('compact-inplace\r');await until(()=>updates.some(value=>value.id===ID&&value.title==='Compacted in-place '+ID),'same-inode compact metadata stayed stale');
 assert.equal((await stat(pty.metadata.path!)).ino,inode);assert.equal(pty.metadata.messageCount,1);
 await pty.close();
 const resumed=await startSshClaudeCode({...options,resume:true},f.dependencies);t.after(()=>resumed.close().catch(()=>undefined));
 let resumedOutput='';resumed.onData(data=>resumedOutput+=data);
 await until(()=>resumedOutput.includes('RESUME_COMPACT '+ID+' SUMMARY_INPLACE_'+ID),'resume did not read compacted context from the original UUID');
 assert.equal(resumed.metadata.id,ID);assert.equal(resumed.metadata.hasTranscript,true);await resumed.close();
});

test('authenticated changed-ID compact follows the new UUID and its lease, then resumes exact new and old histories independently',async t=>{
 const f=await fixture(t),hooks:ClaudeCodeHookEvent[]=[],updates:SshClaudeMetadata[]=[];
 const options={target:f.target,id:ID,resume:false,onHook:(event:ClaudeCodeHookEvent)=>hooks.push(event),onMetadata:(value:SshClaudeMetadata)=>updates.push(value)};
 const pty=await startSshClaudeCode(options,f.dependencies);t.after(()=>pty.close().catch(()=>undefined));
 let output='';pty.onData(data=>output+=data);await until(()=>output.includes('REMOTE_READY'),'initial CLI missing');
 pty.write('compact-changed\r');await until(()=>updates.some(value=>value.id===NEXT&&value.title==='Compacted '+NEXT),'changed-ID compact kept the old transcript identity');
 assert.ok(hooks.some(event=>event.source==='compact'&&event.session_id===NEXT));
 assert.equal(pty.metadata.id,NEXT);assert.equal(pty.metadata.hasTranscript,true);assert.ok(pty.metadata.path?.endsWith('/'+NEXT+'.jsonl'));
 await assert.rejects(startSshClaudeCode({...options,id:NEXT,resume:true},f.dependencies),/already running/);
 await pty.close();
 const resumed=await startSshClaudeCode({...options,id:NEXT,resume:true},f.dependencies);t.after(()=>resumed.close().catch(()=>undefined));
 let resumedOutput='';resumed.onData(data=>resumedOutput+=data);
 await until(()=>resumedOutput.includes('RESUME_COMPACT '+NEXT+' SUMMARY_'+NEXT),'resumed old UUID instead of the changed compact UUID');
 assert.equal(resumed.metadata.id,NEXT);await resumed.close();
 const original=await startSshClaudeCode({...options,resume:true},f.dependencies);t.after(()=>original.close().catch(()=>undefined));
 let originalOutput='';original.onData(data=>originalOutput+=data);await until(()=>originalOutput.includes('REMOTE_READY'),'original UUID did not remain independently resumable');
 assert.equal(original.metadata.id,ID);assert.equal(originalOutput.includes('RESUME_COMPACT '+NEXT),false);await original.close();
});

test('an inherited child cannot use a compact hook to re-key its parent SSH terminal',async t=>{
 const f=await fixture(t),hooks:ClaudeCodeHookEvent[]=[];
 const pty=await startSshClaudeCode({target:f.target,id:ID,resume:false,onHook:event=>hooks.push(event),onMetadata(){}},f.dependencies);t.after(()=>pty.close().catch(()=>undefined));
 let output='';pty.onData(data=>output+=data);await until(()=>output.includes('REMOTE_READY'),'CLI missing');
 pty.write('spoof-compact\r');await until(()=>output.includes('SPOOF_COMPACT_DONE'),'spoof command did not finish');
 pty.write('work\r');await until(()=>hooks.some(event=>event.hook_event_name==='UserPromptSubmit'),'original CLI was no longer usable');
 assert.equal(hooks.some(event=>event.source==='compact'),false);assert.equal(pty.metadata.id,ID);await pty.close();
});

test('resume follows the unique complete continuation before launching Claude and ignores a later empty shell',async t=>{
 const f=await fixture(t),hooks:ClaudeCodeHookEvent[]=[];
 await seedNativeSession(f,ID,[continuation(NEXT),{type:'user',isMeta:true,message:{content:'<local-command-stdout>resume UI</local-command-stdout>'}},continuation(THIRD)]);
 await seedNativeSession(f,NEXT,[compactContext(NEXT),{type:'assistant',cwd:join(await realpath(f.cwd),'.worktree'),message:{content:[{type:'text',text:'later worktree context'}]}}]);
 await seedNativeSession(f,THIRD,[{type:'custom-title',customTitle:'empty shell'}],{meaningful:false});
 const pty=await startSshClaudeCode({target:f.target,id:ID,resume:true,onHook:event=>hooks.push(event),onMetadata(){}},f.dependencies);t.after(()=>pty.close().catch(()=>undefined));
 let output='';pty.onData(data=>output+=data);await until(()=>output.includes('RESUME_COMPACT '+NEXT+' SUMMARY_'+NEXT),'CLI actually resumed the stale source rather than the verified continuation');
 assert.equal(pty.metadata.id,NEXT);assert.equal(pty.metadata.hasTranscript,true);
 assert.deepEqual(pty.metadata.continuation,{from:ID,chain:[ID,NEXT]});
 assert.equal(hooks.some(event=>event.source==='continuation'),false,'supervisor proof must not forge a native lifecycle hook');
 await pty.close();assert.deepEqual(pty.metadata.continuation,{from:ID,chain:[ID,NEXT]},'exit must retain startup proof');
});

test('an abandoned native history-picker metadata destination keeps the original recoverable SSH session',async t=>{
 const f=await fixture(t),source=await seedNativeSession(f,ID,[continuation(NEXT)]);
 const target=join(source,'..',NEXT+'.jsonl');
 const metadata=['ai-title','agent-name','session-owner','cost-state'].map(type=>({type,sessionId:NEXT}));
 await writeFile(target,metadata.map(row=>JSON.stringify(row)+'\n').join(''));
 const before=await readFile(target,'utf8'),options={target:f.target,id:ID,resume:true,onHook(){},onMetadata(){}};
 const original=await startSshClaudeCode(options,f.dependencies);t.after(()=>original.close().catch(()=>undefined));
 assert.equal(original.initialMetadata.id,ID);assert.equal(original.initialMetadata.continuation,undefined);
 let output='';original.onData(data=>output+=data);await until(()=>output.includes('REMOTE_READY'),'original session did not launch');
 assert.equal(await readFile(target,'utf8'),before,'an abandoned destination must remain untouched');await original.close();
 // Once the target actually contains recoverable context it must be followed.
 await seedNativeSession(f,ID,[continuation(NEXT)]);await seedNativeSession(f,NEXT,[compactContext(NEXT)]);
 const continued=await startSshClaudeCode(options,f.dependencies);t.after(()=>continued.close().catch(()=>undefined));
 assert.equal(continued.initialMetadata.id,NEXT);assert.deepEqual(continued.initialMetadata.continuation,{from:ID,chain:[ID,NEXT]});await continued.close();
});

test('metadata-only handoffs preserve the deepest real SSH context and do not hide missing branches',async t=>{
 const f=await fixture(t),source=await seedNativeSession(f,ID,[continuation(NEXT)]);
 await seedNativeSession(f,NEXT,[compactContext(NEXT),continuation(THIRD)]);
 const empty=join(source,'..',THIRD+'.jsonl');await writeFile(empty,JSON.stringify({type:'ai-title',sessionId:THIRD})+'\n');
 const options={target:f.target,id:ID,resume:true,onHook(){},onMetadata(){}};
 const pty=await startSshClaudeCode(options,f.dependencies);t.after(()=>pty.close().catch(()=>undefined));
 assert.equal(pty.initialMetadata.id,NEXT);assert.deepEqual(pty.initialMetadata.continuation,{from:ID,chain:[ID,NEXT]});await pty.close();
 await seedNativeSession(f,ID,[continuation(THIRD),continuation(FINAL)]);
 await assert.rejects(startSshClaudeCode(options,f.dependencies),/missing|recoverable/);
});

test('only exact valid metadata terminals can be ignored during SSH recovery',async t=>{
 const f=await fixture(t),source=await seedNativeSession(f,ID,[continuation(NEXT)]),target=join(source,'..',NEXT+'.jsonl');
 const options={target:f.target,id:ID,resume:true,onHook(){},onMetadata(){}};
 await seedNativeSession(f,THIRD,[compactContext(THIRD)]);
 const metadata={type:'ai-title',sessionId:NEXT};
 const cases:unknown[][]=[[],[{...metadata,sessionId:THIRD}],[{...metadata,isSidechain:true}],[{...metadata,cwd:'/different-project'}],
  [{...metadata,cwd:f.cwd},{...metadata,cwd:'/different-project'}],[{...metadata,cwd:42}],[{...metadata,type:'unknown'}],
  [{...metadata,message:{content:'hidden context'}}],[{...metadata,summary:'hidden summary'}],[{...metadata,continuedInSessionId:THIRD}],
  [metadata,{type:'continued-in',sessionId:NEXT,continuedInSessionId:THIRD}],[metadata,null],[metadata,42]];
 for(const records of cases){
  await writeFile(target,records.map(row=>JSON.stringify(row)+'\n').join(''));
  await assert.rejects(startSshClaudeCode(options,f.dependencies),/recoverable|missing/);
 }
 await writeFile(target,JSON.stringify(metadata)+'\n{"incomplete":');
 await assert.rejects(startSshClaudeCode(options,f.dependencies),/recoverable/);
 await seedNativeSession(f,ID,[continuation(NEXT)],{meaningful:false});await writeFile(target,JSON.stringify(metadata)+'\n');
 await assert.rejects(startSshClaudeCode(options,f.dependencies),/recoverable/,'an empty original cannot become a new session');
});

test('an ignored metadata destination is rechecked before the actual SSH resume',async t=>{
 const f=await fixture(t),source=await seedNativeSession(f,ID,[continuation(NEXT)]),target=join(source,'..',NEXT+'.jsonl');
 await writeFile(target,JSON.stringify({type:'ai-title',sessionId:NEXT})+'\n');
 patchRemoteHelper(f,source=>source.replace('    directory=run_directory(request.get(\'runToken\'),True)',`    with open(${JSON.stringify(target)},'a') as changed: changed.write(json.dumps({'type':'user','sessionId':'${NEXT}','cwd':${JSON.stringify(f.cwd)},'message':{'content':'new real context'}})+'\\n')\n    directory=run_directory(request.get('runToken'),True)`));
 await assert.rejects(startSshClaudeCode({target:f.target,id:ID,resume:true,onHook(){},onMetadata(){}},f.dependencies),/changed before resume/);
});

test('an explicit native resume respects historical selection and only follows later markers, including after reopen',async t=>{
 const f=await fixture(t),hooks:ClaudeCodeHookEvent[]=[];
 const source=await seedNativeSession(f,ID,[continuation(NEXT)]);await seedNativeSession(f,NEXT,[compactContext(NEXT)]);await seedNativeSession(f,THIRD,[compactContext(THIRD)]);
 const options={target:f.target,id:ID,resume:true,onHook:(event:ClaudeCodeHookEvent)=>hooks.push(event),onMetadata(){}};
 const pty=await startSshClaudeCode(options,f.dependencies);t.after(()=>pty.close().catch(()=>undefined));
 let output='';pty.onData(data=>output+=data);await until(()=>output.includes('REMOTE_READY'),'continued CLI missing');
 assert.equal(pty.initialMetadata.id,NEXT);assert.equal(pty.metadata.continuationAfter,undefined,'first same-ID resume must preserve cold-start history following');
 pty.write('resume-original\r');await until(()=>hooks.some(event=>event.session_id===ID&&event.continuation_after),'explicit selection did not receive a supervisor boundary');
 const anchor=hooks.find(event=>event.session_id===ID&&event.continuation_after)!.continuation_after!;
 await until(()=>pty.metadata.id===ID&&pty.metadata.continuationAfter===anchor,'selected original UUID was not applied');
 await new Promise(resolve=>setTimeout(resolve,2_200));assert.equal(pty.metadata.id,ID,'old A→B pointer overrode the user selection');
 await pty.close();assert.equal(pty.metadata.id,ID);
 const reopened=await startSshClaudeCode({...options,continuationAfter:anchor},f.dependencies);t.after(()=>reopened.close().catch(()=>undefined));
 let reopenedOutput='';reopened.onData(data=>reopenedOutput+=data);await until(()=>reopenedOutput.includes('REMOTE_READY'),'selected UUID did not reopen');
 assert.equal(reopened.initialMetadata.id,ID);assert.equal(reopened.metadata.continuationAfter,anchor,'first same-ID hook must not advance a persisted boundary');
 await appendFile(source,JSON.stringify({type:'continued-in',sessionId:ID,continuedInSessionId:THIRD,timestamp:new Date(Date.parse(anchor)+1_000).toISOString()})+'\n');
 await until(()=>reopened.metadata.id===THIRD,'new A→C pointer after selection was ignored');
 assert.deepEqual(reopened.metadata.continuation,{from:ID,chain:[ID,THIRD]});assert.equal(reopened.metadata.continuationAfter,anchor);
 await reopened.close();
});

test('selection timestamps filter every continuation node and malformed active timestamps fail closed',async t=>{
 const f=await fixture(t),after='2026-11-03T00:00:00Z';
 await seedNativeSession(f,ID,[{...continuation(NEXT),timestamp:'2026-11-04T00:00:00Z'}]);
 await seedNativeSession(f,NEXT,[continuation(THIRD)]);await seedNativeSession(f,THIRD,[compactContext(THIRD)]);
 const options={target:f.target,id:ID,resume:true,continuationAfter:after,onHook(){},onMetadata(){}};
 const pty=await startSshClaudeCode(options,f.dependencies);t.after(()=>pty.close().catch(()=>undefined));
 assert.equal(pty.initialMetadata.id,NEXT,'old B→C must be filtered even below a new A→B marker');assert.equal(pty.metadata.continuationAfter,after);await pty.close();
 await seedNativeSession(f,ID,[{...continuation(NEXT),timestamp:null}]);
 await assert.rejects(startSshClaudeCode(options,f.dependencies),/timestamp is missing or invalid/);
 await assert.rejects(startSshClaudeCode({...options,continuationAfter:'not-a-date'},f.dependencies),/恢复选择时间/);
});

test('ready metadata remains available when continuation metadata frames arrive in the same transport read',async t=>{
 const f=await fixture(t),updates:SshClaudeMetadata[]=[];
 patchRemoteHelper(f,source=>source.replace("        for usage in history.take_accounting(): emit({'type':'usage','usage':usage})\n        command_buffer=",`        for identifier in ['${NEXT}','${THIRD}']:
            newer=dict(metadata); newer.update(id=identifier,hasTranscript=True,path=os.path.join(info['configDirectory'],'projects',re.sub(r'[^a-zA-Z0-9-]','-',history.cwd),identifier+'.jsonl'),continuation={'from':metadata['id'],'chain':[metadata['id'],identifier]})
            emit({'type':'metadata','metadata':newer})
        for usage in history.take_accounting(): emit({'type':'usage','usage':usage})
        command_buffer=`));
 const pty=await startSshClaudeCode({target:f.target,id:ID,resume:false,onHook(){},onMetadata:value=>updates.push(value)},f.dependencies);t.after(()=>pty.close().catch(()=>undefined));
 await until(()=>updates.length>=2,'queued continuation frames missing');
 assert.equal(pty.initialMetadata.id,ID);assert.deepEqual(updates.slice(0,2).map(value=>value.id),[NEXT,THIRD]);
 assert.notEqual(pty.initialMetadata,updates[0]);assert.notEqual(pty.initialMetadata,updates[1]);
 assert.equal(pty.initialMetadata.continuation,undefined);await pty.close();assert.equal(pty.initialMetadata.id,ID);
});

test('continuation verification rejects a transcript changed during resolution before launching the CLI',async t=>{
 for(const mode of ['source-append','target-rewrite'])await t.test(mode,async childTest=>{
  const f=await fixture(childTest),source=await seedNativeSession(f,ID,[continuation(NEXT)]),target=await seedNativeSession(f,NEXT,[compactContext(NEXT)]);
  const changed=mode==='source-append'?source:target;
  patchRemoteHelper(f,helper=>helper.replace("        while len(self.files)>64:",`        if session_id=='${NEXT}':
            with open(${JSON.stringify(changed)},'${mode==='source-append'?'a':'w'}') as changed: changed.write('\\n')
        while len(self.files)>64:`));
  await assert.rejects(startSshClaudeCode({target:f.target,id:ID,resume:true,onHook(){},onMetadata(){}},f.dependencies),/changed while being verified/);
 });
});

test('live rebinding revalidates transcript stamps after draining accounting and retries without adopting stale proof',async t=>{
 const f=await fixture(t),updates:SshClaudeMetadata[]=[],source=await seedNativeSession(f,ID);await seedNativeSession(f,NEXT,[compactContext(NEXT)]);
 patchRemoteHelper(f,helper=>helper.replace("            if not history.resolver.stable(decision):\n                history.continuation_error=",`            if not os.path.exists(os.path.join(directory,'test-race')):
                pathlib.Path(os.path.join(directory,'test-race')).touch()
                with open(decision['files'][0][0],'a') as changed: changed.write(json.dumps({'type':'assistant','sessionId':history.id,'cwd':history.cwd,'timestamp':'2026-11-04T00:00:00Z','message':{'content':'new source conversation'}})+'\\n')
            if not history.resolver.stable(decision):
                history.continuation_error=`));
 const pty=await startSshClaudeCode({target:f.target,id:ID,resume:true,onHook(){},onMetadata:value=>updates.push(value)},f.dependencies);t.after(()=>pty.close().catch(()=>undefined));
 let output='';pty.onData(data=>output+=data);await until(()=>output.includes('REMOTE_READY'),'source CLI missing');
 await appendFile(source,JSON.stringify({type:'continued-in',sessionId:ID,continuedInSessionId:NEXT,timestamp:'2026-11-04T00:00:00Z'})+'\n');
 await until(()=>updates.some(value=>value.continuationError?.includes('changed before rebinding')),'stale source proof was not rejected after draining');
 assert.equal(pty.metadata.id,ID);assert.equal(pty.connected,true);
 await appendFile(source,JSON.stringify({type:'continued-in',sessionId:ID,continuedInSessionId:NEXT,timestamp:'2026-11-04T00:00:01Z'})+'\n');
 await until(()=>pty.metadata.id===NEXT,'stable newly appended continuation was not retried');
 assert.deepEqual(pty.metadata.continuation,{from:ID,chain:[ID,NEXT]});await pty.close();
});

test('multiple explicit branches may resolve only when their verified chains converge on the same final UUID',async t=>{
 const f=await fixture(t);await seedNativeSession(f,ID,[continuation(NEXT),continuation(THIRD)]);
 await seedNativeSession(f,NEXT,[continuation(FINAL)]);await seedNativeSession(f,THIRD,[continuation(FINAL)]);await seedNativeSession(f,FINAL,[compactContext(FINAL)]);
 const pty=await startSshClaudeCode({target:f.target,id:ID,resume:true,onHook(){},onMetadata(){}},f.dependencies);t.after(()=>pty.close().catch(()=>undefined));
 assert.equal(pty.metadata.id,FINAL);assert.deepEqual(pty.metadata.continuation,{from:ID,chain:[ID,NEXT,FINAL]});await pty.close();
});

test('continuation resolution permits 16 hops but rejects deeper paths without silently resuming the source',async t=>{
 const f=await fixture(t),ids=Array.from({length:18},(_,index)=>`${(index+1).toString(16).padStart(8,'0')}-1111-4111-8111-111111111111`);
 for(let index=0;index<17;index++)await seedNativeSession(f,ids[index]!,index<16?[continuation(ids[index+1]!)]:[compactContext(ids[index]!)]);
 const options={target:f.target,id:ids[0]!,resume:true,onHook(){},onMetadata(){}};
 const pty=await startSshClaudeCode(options,f.dependencies);t.after(()=>pty.close().catch(()=>undefined));
 assert.equal(pty.metadata.id,ids[16]);assert.equal(pty.metadata.continuation?.chain.length,17);await pty.close();
 await seedNativeSession(f,ids[16]!,[continuation(ids[17]!)]);await seedNativeSession(f,ids[17]!,[compactContext(ids[17]!)]);
 await assert.rejects(startSshClaudeCode(options,f.dependencies),/16 hops/);
});

test('ambiguous, cyclic, missing-only and cross-project continuation targets fail without launching or mutating histories',async t=>{
 const f=await fixture(t),options={target:f.target,id:ID,resume:true,onHook(){},onMetadata(){}};
 const source=await seedNativeSession(f,ID,[continuation(NEXT),continuation(THIRD)]);
 await seedNativeSession(f,NEXT,[compactContext(NEXT)]);await seedNativeSession(f,THIRD,[compactContext(THIRD)]);
 const before=await readFile(source,'utf8');
 await assert.rejects(startSshClaudeCode(options,f.dependencies),/multiple recoverable destinations/);assert.equal(await readFile(source,'utf8'),before);
 await seedNativeSession(f,NEXT,[continuation(ID)]);
 await assert.rejects(startSshClaudeCode(options,f.dependencies),/cycle/,'a good sibling cannot hide an unresolved cyclic branch');
 await seedNativeSession(f,ID,[continuation(FINAL)]);
 await assert.rejects(startSshClaudeCode(options,f.dependencies),/missing|recoverable/);
 const target=await seedNativeSession(f,FINAL,[compactContext(FINAL)],{cwd:'/different-project'});
 await assert.rejects(startSshClaudeCode(options,f.dependencies),/recoverable/);
 await seedNativeSession(f,FINAL,[{type:'assistant',isSidechain:true,message:{content:'subagent data'}}]);
 await assert.rejects(startSshClaudeCode(options,f.dependencies),/recoverable/);
 await seedNativeSession(f,FINAL,[{type:'assistant',sessionId:THIRD,message:{content:'different UUID'}}]);
 await assert.rejects(startSshClaudeCode(options,f.dependencies),/recoverable/);
 await seedNativeSession(f,FINAL,[continuation(NEXT)],{meaningful:false});await seedNativeSession(f,NEXT,[compactContext(NEXT)]);
 await assert.rejects(startSshClaudeCode(options,f.dependencies),/recoverable/,'an empty intermediate shell cannot grant ownership of its next file');
 if(process.platform!=='win32'){
  const outside=join(f.root,FINAL+'.jsonl');await writeFile(outside,await readFile(target));await rm(target);await symlink(outside,target);
  await assert.rejects(startSshClaudeCode(options,f.dependencies),/outside its project/);
 }
});

test('live continued-in metadata follows the proven UUID without changing or adopting the owned PTY PID',async t=>{
 const f=await fixture(t),hooks:ClaudeCodeHookEvent[]=[],updates:SshClaudeMetadata[]=[];
 const source=await seedNativeSession(f,ID);await seedNativeSession(f,NEXT,[compactContext(NEXT)]);
 const pty=await startSshClaudeCode({target:f.target,id:ID,resume:true,onHook:event=>hooks.push(event),onMetadata:metadata=>updates.push(metadata)},f.dependencies);t.after(()=>pty.close().catch(()=>undefined));
 const pid=pty.remotePid;let output='';pty.onData(data=>output+=data);await until(()=>output.includes('REMOTE_READY'),'source CLI missing');
 await import('node:fs/promises').then(fs=>fs.appendFile(source,JSON.stringify({type:'continued-in',sessionId:ID,continuedInSessionId:NEXT,timestamp:'2026-11-04T00:00:00Z'})+'\n'));
 await until(()=>pty.metadata.id===NEXT,'live exact-source continuation was not followed');
 assert.equal(pty.remotePid,pid);assert.equal(pty.connected,true);assert.deepEqual(pty.metadata.continuation,{from:ID,chain:[ID,NEXT]});
 assert.equal(hooks.some(event=>event.session_id===NEXT),false,'metadata proof does not impersonate a new worker hook');
 await pty.close();assert.equal(pty.metadata.id,NEXT);assert.ok(updates.some(value=>value.continuation?.from===ID));
});

test('a continuation written immediately before exit is emitted as final metadata with its original proof',async t=>{
 const f=await fixture(t),updates:SshClaudeMetadata[]=[];await seedNativeSession(f,ID);await seedNativeSession(f,NEXT,[compactContext(NEXT)]);
 const pty=await startSshClaudeCode({target:f.target,id:ID,resume:true,onHook(){},onMetadata:value=>updates.push(value)},f.dependencies);t.after(()=>pty.close().catch(()=>undefined));
 let output='';pty.onData(data=>output+=data);await until(()=>output.includes('REMOTE_READY'),'source CLI missing');
 pty.write('continue-and-exit\r');await until(()=>!pty.connected,'CLI did not finish');
 assert.equal(pty.metadata.id,NEXT);assert.equal(pty.metadata.hasTranscript,true);assert.deepEqual(pty.metadata.continuation,{from:ID,chain:[ID,NEXT]});
 assert.ok(updates.some(value=>value.id===NEXT&&value.continuation?.from===ID));await pty.close();
});

test('live unresolved pointers remain visible without killing the PTY, and later source conversation invalidates old markers',async t=>{
 const f=await fixture(t),source=await seedNativeSession(f,ID);
 const pty=await startSshClaudeCode({target:f.target,id:ID,resume:true,onHook(){},onMetadata(){}},f.dependencies);t.after(()=>pty.close().catch(()=>undefined));
 let output='';pty.onData(data=>output+=data);await until(()=>output.includes('REMOTE_READY'),'source CLI missing');
 await import('node:fs/promises').then(fs=>fs.appendFile(source,JSON.stringify({type:'continued-in',sessionId:ID,continuedInSessionId:NEXT,timestamp:'2026-11-04T00:00:00Z'})+'\n'));
 await until(()=>Boolean(pty.metadata.continuationError),'unresolved continuation did not surface metadata error');
 assert.equal(pty.connected,true);assert.equal(pty.metadata.id,ID);
 pty.write('work\r');await until(()=>output.includes('GOT work'),'PTY was killed by a metadata failure');
 await until(()=>!pty.metadata.continuationError,'new real source content did not supersede its old tail pointer');await pty.close();
});

test('missing remote transcript is an explicit resume error, never a fresh session',async t=>{
 const f=await fixture(t);
 await assert.rejects(startSshClaudeCode({target:f.target,id:ID,resume:true,onHook(){},onMetadata(){}},f.dependencies),/transcript is missing/);
});

test('cleanup verifies and terminates a detached child as well as the CLI',async t=>{
 const f=await fixture(t);
 const pty=await startSshClaudeCode({target:f.target,id:ID,resume:false,onHook(){},onMetadata(){}},f.dependencies);
 t.after(()=>pty.close().catch(()=>undefined));
 let output='';pty.onData(data=>output+=data);await until(()=>output.includes('REMOTE_READY'),'ready missing');
 pty.write('detached\r');await until(()=>/DETACHED \d+/.test(output),'detached child missing');
 const child=Number(output.match(/DETACHED (\d+)/)![1]);
 process.kill(child,0);
 await pty.close();
 assert.throws(()=>process.kill(child,0),{code:'ESRCH'});
});

test('a broken SSH channel reports disconnect without claiming remote process exit',async t=>{
 const f=await fixture(t);let disconnected='';let exits=0;
 const pty=await startSshClaudeCode({target:f.target,id:ID,resume:false,onHook(){},onMetadata(){},onDisconnect:reason=>disconnected=reason},f.dependencies);
 pty.onExit(()=>exits++);
 // Terminating the local transport abruptly removes its exit frame, even though remote cleanup is attempted.
 f.child().stdout!.destroy();f.child().kill('SIGKILL');
 await until(()=>!pty.connected,'channel did not end');
 assert.equal(exits,0);assert.ok(disconnected);
 await pty.close();
 assert.equal(exits,1);assert.equal(pty.error,undefined);
 assert.throws(()=>process.kill(pty.remotePid,0),{code:'ESRCH'});
});

test('a remote session lease blocks duplicate launches and permits exact UUID resume after cleanup',async t=>{
 const f=await fixture(t);
 const options={target:f.target,id:ID,resume:false,onHook(){},onMetadata(){}};
 const first=await startSshClaudeCode(options,f.dependencies);
 t.after(()=>first.close().catch(()=>undefined));
 let output='';first.onData(data=>output+=data);await until(()=>output.includes('REMOTE_READY'),'initial CLI did not start');
 await assert.rejects(startSshClaudeCode({...options,resume:true},f.dependencies),/already running/);
 process.kill(first.remotePid,0);
 await first.close();
 const resumed=await startSshClaudeCode({...options,resume:true},f.dependencies);
 t.after(()=>resumed.close().catch(()=>undefined));
 assert.equal(resumed.metadata.id,ID);assert.equal(resumed.metadata.hasTranscript,true);
 assert.notEqual(resumed.remotePid,first.remotePid);
 await resumed.close();
});

test('failed disconnected cleanup retains resource occupancy and can be retried successfully',async t=>{
 const f=await fixture(t);let exits=0;
 const spawnRemote=f.dependencies.spawn!;let rejectRecovery=false;
 f.dependencies.spawn=(...args)=>{if(rejectRecovery)throw new Error('SSH fixture unavailable');return spawnRemote(...args);};
 const pty=await startSshClaudeCode({target:f.target,id:ID,resume:false,onHook(){},onMetadata(){}},f.dependencies);
 t.after(()=>pty.close().catch(()=>undefined));
 let output='';pty.onData(data=>output+=data);await until(()=>output.includes('REMOTE_READY'),'CLI missing');
 pty.onExit(()=>exits++);
 f.child().stdout!.destroy();f.child().kill('SIGKILL');
 await until(()=>!pty.connected,'disconnect missing');
 rejectRecovery=true;await assert.rejects(pty.close(),/SSH fixture unavailable/);
 assert.equal(exits,0);
 rejectRecovery=false;await pty.close();assert.equal(exits,1);
 await pty.close();assert.equal(exits,1);
});

test('a fresh application launch cleans an orphaned owned run before resuming its UUID',async t=>{
 const f=await fixture(t);
 const options={target:f.target,id:ID,resume:false,onHook(){},onMetadata(){}};
 const first=await startSshClaudeCode(options,f.dependencies);
 let output='';first.onData(data=>output+=data);await until(()=>output.includes('REMOTE_READY'),'initial CLI missing');
 f.child().stdout!.destroy();f.child().kill('SIGKILL');await until(()=>!first.connected,'disconnect missing');
 // No call through the old transport handle: startup must recover from the persisted lease itself.
 const resumed=await startSshClaudeCode({...options,resume:true},f.dependencies);
 t.after(()=>resumed.close().catch(()=>undefined));
 assert.notEqual(resumed.remotePid,first.remotePid);
 assert.throws(()=>process.kill(first.remotePid,0),{code:'ESRCH'});
 await resumed.close();await first.close();
});

test('remote detection and startup reject Claude versions without required lifecycle hooks',async t=>{
 const f=await fixture(t);
 await writeFile(join(f.bin,'claude'),FAKE.replace('2.1.316 (Claude Code)','2.1.144 (Claude Code)'),{mode:0o755});
 const inspection=await inspectSshClaudeCode(f.target,f.dependencies);
 assert.equal(inspection.available,false);assert.match(inspection.reason!,/2\.1\.145.*newer/);
 await assert.rejects(startSshClaudeCode({target:f.target,id:ID,resume:false,onHook(){},onMetadata(){}},f.dependencies),/required session lifecycle hooks/);
 await assert.rejects(readFile(join(f.home,'.claude','projects')),{code:'ENOENT'});
});

test('forking A to B then resuming A reuses this supervisor\'s existing UUID lease',async t=>{
 const f=await fixture(t);const hooks:ClaudeCodeHookEvent[]=[];
 const pty=await startSshClaudeCode({target:f.target,id:ID,resume:false,onHook:e=>hooks.push(e),onMetadata(){}},f.dependencies);
 t.after(()=>pty.close().catch(()=>undefined));
 let output='';pty.onData(data=>output+=data);await until(()=>output.includes('REMOTE_READY'),'CLI missing');
 pty.write('fork\r');await until(()=>hooks.some(e=>e.session_id===NEXT),'fork missing');
 pty.write('resume-original\r');await until(()=>hooks.some(e=>e.session_id===ID&&e.source==='resume'),'resume of original UUID missing');
 assert.equal(pty.connected,true);process.kill(pty.remotePid,0);
 pty.write('work\r');await until(()=>output.includes('GOT work'),'resumed CLI no longer accepts input');
 await pty.close();
});

test('CLI root exit drains output briefly and reaps a child retaining the PTY descriptors',async t=>{
 const f=await fixture(t);let exit:unknown;
 const pty=await startSshClaudeCode({target:f.target,id:ID,resume:false,onHook(){},onMetadata(){}},f.dependencies);
 t.after(()=>pty.close().catch(()=>undefined));
 let output='';pty.onData(data=>output+=data);pty.onExit(event=>exit=event);
 await until(()=>output.includes('REMOTE_READY'),'CLI missing');
 pty.write('exit-with-child\r');await until(()=>/INHERITED \d+/.test(output),'inherited PTY child missing');
 const pid=Number(output.match(/INHERITED (\d+)/)![1]);
 await until(()=>Boolean(exit),'root exit was blocked by inherited child PTY');
 assert.equal((exit as {cleanup:{verified:boolean}}).cleanup.verified,true);
 assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
 await pty.close();
});

test('a Node CLI closes on its idle hook without requiring recovery',async t=>{
 const f=await fixture(t);const quote=(value:string)=>`'${value.replaceAll("'","'\\''")}'`;
 const fixturePath=new URL('../../../scripts/e2e/fixtures/claude-code.cjs',import.meta.url).pathname;
 await writeFile(join(f.bin,'claude'),`#!/bin/sh\nexport CLAUDE_CONFIG_DIR=${quote(join(f.home,'.claude'))}\nexec ${quote(process.execPath)} ${quote(fixturePath)} "$@"\n`,{mode:0o755});
 const frames:unknown[]=[];const spawnRemote=f.dependencies.spawn!;
 f.dependencies.spawn=(...args)=>{const child=spawnRemote(...args);let pending='';child.stdout.on('data',data=>{pending+=String(data);while(pending.includes('\n')){const index=pending.indexOf('\n');const line=pending.slice(0,index);pending=pending.slice(index+1);if(line.startsWith('COIL_SSH_V1 ')){const frame=JSON.parse(line.slice(12));if(['ready','exit','cleanup'].includes(frame.type))frames.push(frame);}}});return child;};
 let closing:Promise<void>|undefined;let exit:unknown;
 const pty=await startSshClaudeCode({target:f.target,id:ID,resume:false,onHook(event){
  if(event.hook_event_name==='Notification'&&event.notification_type==='idle_prompt')closing=pty.close();
 },onMetadata(){}},f.dependencies);
 t.after(()=>pty.close().catch(()=>undefined));
 let output='';pty.onData(data=>output+=data);pty.onExit(event=>exit=event);
 await until(()=>output.includes('CLAUDE_FIXTURE_READY'),'Node CLI missing');
 pty.write('done\r');await until(()=>Boolean(closing),'Node idle hook missing');await closing;
 assert.equal((exit as {cleanup:{verified:boolean}}).cleanup.verified,true);
 assert.equal(f.calls.length,1,`Normal idle cleanup opened an independent recovery connection: ${JSON.stringify(frames)}`);
});
