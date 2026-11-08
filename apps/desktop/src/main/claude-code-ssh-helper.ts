// Embedded Python standard-library supervisor; no remote package installation is required.
export const SSH_CLAUDE_HELPER_SOURCE = String.raw`import base64, ctypes, datetime, errno, fcntl, hashlib, json, os, pathlib, pwd, re, select, shlex, shutil, signal, socket, struct, subprocess, sys, tempfile, termios, time

PREFIX = b'COIL_SSH_V1 '
UUID = re.compile(r'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$')
HOOKS = ['SessionStart','UserPromptSubmit','PreToolUse','PostToolUse','PostToolUseFailure','PermissionRequest','Notification','Stop','StopFailure']


def frame(value):
    return PREFIX + json.dumps(value, ensure_ascii=True, separators=(',', ':')).encode() + b'\n'


def capture(argv, env=None, cwd=None, timeout=5, limit=1048576, include_pid=False):
    child = subprocess.Popen(argv, env=env, cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
    streams = {child.stdout.fileno(): bytearray(), child.stderr.fileno(): bytearray()}
    pending = set(streams)
    deadline = time.monotonic() + timeout
    try:
        while pending:
            if time.monotonic() >= deadline:
                raise RuntimeError('Remote command timed out')
            ready, _, _ = select.select(list(pending), [], [], min(.1, max(0, deadline-time.monotonic())))
            for fd in ready:
                chunk = os.read(fd, 65536)
                if not chunk:
                    pending.remove(fd)
                else:
                    streams[fd].extend(chunk)
                    if sum(map(len, streams.values())) > limit:
                        raise RuntimeError('Remote command output exceeds limit')
        code = child.wait(timeout=max(.1, deadline-time.monotonic()))
        result=(code, bytes(streams[child.stdout.fileno()]), bytes(streams[child.stderr.fileno()]))
        return result+(child.pid,) if include_pid else result
    finally:
        if child.poll() is None:
            os.killpg(child.pid, signal.SIGKILL)
            child.wait()
        child.stdout.close(); child.stderr.close()


def discover(request):
    home = os.path.expanduser('~')
    shell = os.environ.get('SHELL') or pwd.getpwuid(os.getuid()).pw_shell or '/bin/sh'
    if not os.path.isabs(shell):
        raise RuntimeError('Remote login shell must be an absolute path')
    marker = 'COIL_SSH_ENV_8ff9c0:'
    script = 'import os,json;print(' + repr(marker) + '+json.dumps(dict(os.environ)))'
    command = 'exec ' + shlex.quote(sys.executable) + ' -c ' + shlex.quote(script)
    code, output, _ = capture([shell, '-ilc', command], cwd=home, timeout=5)
    position = output.rfind(marker.encode())
    if code or position < 0:
        raise RuntimeError('Cannot read remote login-shell environment')
    env = json.loads(output[position+len(marker):].splitlines()[0])
    cwd_input = request.get('target', {}).get('remoteCwd', '~')
    if not isinstance(cwd_input, str) or '\0' in cwd_input or len(cwd_input) > 32768:
        raise RuntimeError('Invalid remote workspace path')
    if cwd_input == '~': cwd_input = home
    elif cwd_input.startswith('~/'): cwd_input = os.path.join(home, cwd_input[2:])
    cwd = os.path.realpath(cwd_input if os.path.isabs(cwd_input) else os.path.join(home, cwd_input))
    if not os.path.isdir(cwd): raise RuntimeError('Remote workspace directory does not exist: ' + cwd)
    executable = shutil.which('claude', path=env.get('PATH', ''))
    if not executable:
        for candidate in [os.path.join(home,'.local','bin','claude'),os.path.join(home,'.claude','local','claude'),'/opt/homebrew/bin/claude','/usr/local/bin/claude']:
            if os.path.isfile(candidate) and os.access(candidate, os.X_OK): executable=candidate; break
    if not executable: raise RuntimeError('Claude Code was not found in the remote login environment')
    code, output, _ = capture([executable, '--version'], env=env, cwd=home, timeout=10, limit=8192)
    match = re.fullmatch(r'(\d+\.\d+\.\d+)\s+\(Claude Code\)', output.decode(errors='replace').strip())
    if code or not match: raise RuntimeError('Cannot verify the remote Claude Code version')
    minimum=request.get('minimumVersion')
    if not isinstance(minimum,str) or not re.fullmatch(r'\d+\.\d+\.\d+',minimum): raise RuntimeError('Missing supported Claude Code lifecycle version')
    current=tuple(map(int,match[1].split('.')))
    if current<tuple(map(int,minimum.split('.'))): raise RuntimeError('Claude Code '+match[1]+' does not support the required session lifecycle hooks; update to '+minimum+' or newer')
    configured = env.get('CLAUDE_CONFIG_DIR')
    config = os.path.realpath(os.path.join(home, configured or '.claude'))
    # Never inject the default: that changes Claude's global config and account namespace.
    if configured: env['CLAUDE_CONFIG_DIR'] = config
    else: env.pop('CLAUDE_CONFIG_DIR', None)
    return {'available':True,'version':match[1],'executable':executable,'remoteCwd':cwd,'configDirectory':config}, env


def hook_main():
    try:
        raw = sys.stdin.buffer.read(2097153)
        if len(raw)>2097152: return
        original=json.loads(raw)
        event={'host_pid':os.getppid()}
        for key in ['hook_event_name','session_id','source','notification_type','tool_name','agent_id','error','error_details','session_title']:
            if isinstance(original.get(key),str): event[key]=original[key][:2048]
        for key in ['cwd','transcript_path']:
            if isinstance(original.get(key),str) and len(original[key])<32768: event[key]=original[key]
        if isinstance(original.get('prompt'),str): event['prompt']=original['prompt'][:256]
        for key in ['background_tasks','session_crons']:
            if isinstance(original.get(key),list): event[key]=[{k:item.get(k) for k in ['id','type','status']} for item in original[key][:256] if isinstance(item,dict)]
        event['token']=os.environ['COIL_SSH_HOOK_TOKEN']
        client=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM); client.settimeout(1)
        client.connect(os.environ['COIL_SSH_HOOK_SOCKET']); client.sendall(json.dumps(event).encode()); client.shutdown(socket.SHUT_WR)
        client.recv(32); client.close()
    except Exception:
        pass


def process_snapshot():
    result={}
    if os.path.isdir('/proc'):
        for name in os.listdir('/proc'):
            if not name.isdigit(): continue
            try:
                path='/proc/'+name
                if os.stat(path).st_uid != os.getuid(): continue
                raw=pathlib.Path(path+'/stat').read_text(); fields=raw[raw.rfind(')')+2:].split()
                if fields[0]!='Z': result[int(name)]=(int(fields[1]),fields[19],int(fields[2]))
            except (OSError,ValueError,IndexError): pass
    else:
        code, output, _, probe_pid=capture(['/bin/ps','-axo','pid=,ppid=,pgid=,stat=,lstart='],timeout=2,limit=4194304,include_pid=True)
        if code: raise RuntimeError('Cannot verify remote process identities')
        for line in output.decode().splitlines():
            fields=line.strip().split(None,4)
            if len(fields)==5 and int(fields[0])!=probe_pid and not fields[3].startswith('Z'): result[int(fields[0])]=(int(fields[1]),fields[4],int(fields[2]))
    return result


def descendants(snapshot, root):
    found=set(); frontier={root}
    while frontier:
        children={pid for pid,details in snapshot.items() if details[0] in frontier and pid not in found and pid!=root}
        found.update(children); frontier=children
    return found


def collect_owned(snapshot, tracked, root=None, group=None):
    roots={pid for pid,birth in tracked.items() if snapshot.get(pid,(None,None))[1]==birth}
    if root is not None: roots.add(root)
    # Claude starts a private session/process group. Descendants may outlive its leader
    # while retaining that PTY; record their individual birth tokens before signaling.
    if group and (group['pid'] not in snapshot or snapshot[group['pid']][1]==group['birth']):
        for pid,details in snapshot.items():
            if details[2]==group['pid']: tracked[pid]=details[1]; roots.add(pid)
    for parent in roots:
        for pid in descendants(snapshot,parent): tracked[pid]=snapshot[pid][1]


def clean_processes(child, tracked, group=None):
    errors=[]; remaining=[]
    if group is None and child is not None and child.pid in tracked: group={'pid':child.pid,'birth':tracked[child.pid]}
    for sig, duration in [(signal.SIGTERM,.7),(signal.SIGKILL,1.5)]:
        snapshot=process_snapshot(); collect_owned(snapshot,tracked,os.getpid() if child else None,group)
        deadline=time.monotonic()+duration
        while True:
            for pid,started in list(tracked.items()):
                if pid==os.getpid() or snapshot.get(pid,(None,None))[1]!=started: continue
                try: os.kill(pid,sig)
                except ProcessLookupError: pass
                except OSError as error: errors.append(str(error))
            if child is not None:
                child.poll()
                if child.returncode is not None:
                    while True:
                        try:
                            pid,_=os.waitpid(-1,os.WNOHANG)
                            if not pid: break
                        except ChildProcessError: break
            snapshot=process_snapshot(); collect_owned(snapshot,tracked,os.getpid() if child else None,group)
            remaining=[pid for pid,started in tracked.items() if snapshot.get(pid,(None,None))[1]==started]
            if not remaining: return {'verified':True,'residualPids':[],'errors':errors}
            if time.monotonic()>=deadline: break
            time.sleep(.04)
    return {'verified':False,'residualPids':remaining,'errors':errors}


def run_directory(token, create=False):
    if not isinstance(token,str) or not re.fullmatch(r'[0-9a-f]{48}',token): raise RuntimeError('Invalid remote run identity')
    base=os.path.join(os.path.expanduser('~'),'.cache','coilcoil','claude-ssh-runs')
    if create: os.makedirs(base,mode=0o700,exist_ok=True)
    path=os.path.join(base,token)
    if create: os.mkdir(path,0o700)
    if os.path.lexists(path):
        stat=os.lstat(path)
        if os.path.islink(path) or stat.st_uid!=os.getuid() or stat.st_mode & 0o077: raise RuntimeError('Unsafe remote run directory')
    return path


def save_state(directory,state):
    temporary=os.path.join(directory,'state.'+str(os.getpid())+'.tmp')
    fd=os.open(temporary,os.O_WRONLY|os.O_CREAT|os.O_TRUNC,0o600)
    with os.fdopen(fd,'w') as target: json.dump(state,target)
    os.replace(temporary,os.path.join(directory,'state.json'))


def load_state(directory):
    path=os.path.join(directory,'state.json')
    if not os.path.exists(path): return None
    stat=os.lstat(path)
    if os.path.islink(path) or stat.st_uid!=os.getuid() or stat.st_mode & 0o077 or stat.st_size>2097152: raise RuntimeError('Unsafe remote run manifest')
    with open(path) as source: return json.load(source)


def recover(request):
    identity=request.get('runIdentity')
    if not isinstance(identity,dict): raise RuntimeError('Missing remote run identity')
    directory=run_directory(identity.get('token')); state=load_state(directory)
    for key in ['root','supervisor']:
        value=identity.get(key)
        if not isinstance(value,dict) or not isinstance(value.get('pid'),int) or value['pid']<2 or not isinstance(value.get('birth'),str): raise RuntimeError('Invalid remote process identity')
    if state is None:
        snapshot=process_snapshot()
        if any(snapshot.get(identity[key]['pid'],(None,None))[1]==identity[key]['birth'] for key in ['root','supervisor']): raise RuntimeError('Remote ownership manifest is missing while its process is alive')
        return {'type':'cleanup','exitCode':0,'cleanup':{'verified':True,'residualPids':[],'errors':[]}}
    if state.get('identity')!=identity: raise RuntimeError('Remote ownership identity changed')
    if state.get('status')=='stopped' and state.get('cleanup',{}).get('verified'):
        return {'type':'cleanup','exitCode':state.get('exitCode',0),'cleanup':state['cleanup']}
    supervisor=identity['supervisor']; snapshot=process_snapshot()
    if snapshot.get(supervisor['pid'],(None,None))[1]==supervisor['birth']:
        os.kill(supervisor['pid'],signal.SIGTERM)
        deadline=time.monotonic()+3
        while time.monotonic()<deadline:
            latest=load_state(directory)
            if latest and latest.get('identity')==identity:
                state=latest
                if state.get('status')=='stopped' and state.get('cleanup',{}).get('verified'):
                    return {'type':'cleanup','exitCode':state.get('exitCode',0),'cleanup':state['cleanup']}
            snapshot=process_snapshot()
            if snapshot.get(supervisor['pid'],(None,None))[1]!=supervisor['birth']: break
            time.sleep(.05)
        # A wedged supervisor must stop writing its manifest before independent cleanup.
        snapshot=process_snapshot()
        if snapshot.get(supervisor['pid'],(None,None))[1]==supervisor['birth']: os.kill(supervisor['pid'],signal.SIGKILL)
    tracked={int(pid):birth for pid,birth in state.get('processes',{}).items() if str(pid).isdigit() and isinstance(birth,str)}
    tracked[identity['root']['pid']]=identity['root']['birth']
    cleanup=clean_processes(None,tracked,identity['root'])
    state.update(status='stopped' if cleanup['verified'] else 'cleanup-failed',cleanup=cleanup,exitCode=state.get('exitCode',-15))
    save_state(directory,state)
    return {'type':'cleanup','exitCode':state['exitCode'],'cleanup':cleanup}


def acquire_session_lease(info,session_id,identity=None):
    base=os.path.join(os.path.expanduser('~'),'.cache','coilcoil','claude-ssh-sessions'); os.makedirs(base,mode=0o700,exist_ok=True)
    key=hashlib.sha256((info['configDirectory']+'\0'+session_id.lower()).encode()).hexdigest()
    path=os.path.join(base,key+'.lock')
    fd=os.open(path,os.O_RDWR|os.O_CREAT|getattr(os,'O_NOFOLLOW',0),0o600)
    stream=os.fdopen(fd,'r+')
    try:
        stat=os.fstat(fd)
        if stat.st_uid!=os.getuid() or stat.st_mode & 0o077: raise RuntimeError('Unsafe remote session lease')
        try: fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError: raise RuntimeError('This remote Claude session is already running; wait for its previous connection to close before resuming')
        raw=stream.read(4097)
        if raw:
            if len(raw)>4096: raise RuntimeError('Invalid remote session lease')
            previous=json.loads(raw)
            if previous!=identity:
                result=recover({'runIdentity':previous})
                if not result['cleanup']['verified']: raise RuntimeError('Previous remote session cleanup is incomplete')
        if identity:
            stream.seek(0); stream.truncate(); json.dump(identity,stream); stream.flush(); os.fsync(fd)
        return stream
    except Exception:
        stream.close(); raise


def write_session_lease(stream,identity):
    stream.seek(0); stream.truncate(); json.dump(identity,stream); stream.flush(); os.fsync(stream.fileno())


class Usage:
    def __init__(self):
        self.requests={}; self.totals=dict.fromkeys(['input','output','cacheRead','cacheWrite','total'],0)
    def accept(self,record):
        message=record.get('message')
        if record.get('type')!='assistant' or not isinstance(message,dict) or message.get('model')=='<synthetic>': return
        key=message.get('id'); raw=message.get('usage')
        if not isinstance(key,str) or not key or not isinstance(raw,dict): return
        def count(value): return value if type(value) is int and 0<=value<=9007199254740991 else 0
        cache=raw.get('cache_creation'); cache=cache if isinstance(cache,dict) else {}
        write=count(raw.get('cache_creation_input_tokens')) if 'cache_creation_input_tokens' in raw else count(cache.get('ephemeral_5m_input_tokens'))+count(cache.get('ephemeral_1h_input_tokens'))
        usage={'input':count(raw.get('input_tokens')),'output':count(raw.get('output_tokens')),'cacheRead':count(raw.get('cache_read_input_tokens')),'cacheWrite':write}
        usage['total']=sum(usage.values())
        if not 0<usage['total']<=9007199254740991: return
        complete=isinstance(message.get('stop_reason'),str) and bool(message['stop_reason']); previous=self.requests.get(key)
        if previous and ((previous[1] and not complete) or (previous[1]==complete and usage['output']<=previous[0]['output'])): return
        totals={field:self.totals[field]+usage[field]-(previous[0][field] if previous else 0) for field in self.totals}
        if any(value>9007199254740991 for value in totals.values()): return
        self.totals=totals
        self.requests[key]=(usage,complete)
    def summary(self):
        return {'tokenUsage':dict(self.totals),'requestCount':len(self.requests)}


class ContinuationResolver:
    """Read exact proven files only; never enumerate the user's other histories."""
    def __init__(self, info):
        self.info=info; self.files={}
    def stamp(self,path):
        canonical=os.path.realpath(path)
        try:
            info=os.stat(path)
            return (canonical,info.st_dev,info.st_ino,info.st_size,info.st_mtime_ns,info.st_ctime_ns)
        except FileNotFoundError: return (canonical,None)
    def stable(self,decision):
        try: return all(self.stamp(path)==stamp for path,stamp in decision.get('files',[]))
        except OSError: return False
    def apply(self,state,record):
        if not isinstance(record,dict): state['metadataOnly']=False; return
        # An abandoned native history-picker selection can create a destination
        # with identity/title metadata but no conversation. It is safe to ignore
        # only this exact, positively identified terminal shell.
        metadata=record.get('type') in ['ai-title','agent-name','session-owner','cost-state'] and isinstance(record.get('sessionId'),str) and record['sessionId'].lower()==state['id'] and not any(key in record for key in ['message','summary','continuedInSessionId'])
        if 'cwd' in record:
            metadata=metadata and isinstance(record['cwd'],str) and os.path.isabs(record['cwd'])
            if metadata:
                candidate=os.path.realpath(record['cwd'])
                metadata=state['metadataCwd'] is None or state['metadataCwd']==candidate
                if metadata: state['metadataCwd']=candidate
        state['metadataOnly']=state['metadataOnly'] and metadata
        if record.get('isSidechain') is True: state['invalid']=True
        sid=record.get('sessionId')
        if isinstance(sid,str) and sid.lower()!=state['id']: state['invalid']=True
        if isinstance(sid,str) and sid.lower()==state['id']: state['sessionProof']=True
        cwd=record.get('cwd')
        if state['cwd'] is None and isinstance(cwd,str): state['cwd']=os.path.realpath(cwd) if os.path.isabs(cwd) else ''
        message=record.get('message'); content=message.get('content') if isinstance(message,dict) else None
        text=content if isinstance(content,str) else '\n'.join(block.get('text','') for block in content if isinstance(block,dict) and block.get('type')=='text' and isinstance(block.get('text'),str)) if isinstance(content,list) else ''
        nonempty=bool(text.strip()) or isinstance(content,list) and any(isinstance(block,dict) and block.get('type') in ['tool_use','thinking'] for block in content)
        summary=record.get('isCompactSummary') is True
        conversation=record.get('type') in ['user','assistant'] and nonempty and (summary or record.get('isMeta') is not True and not re.match(r'^\s*<(?:local-command|command-name|command-message|task-notification)',text))
        if conversation:
            state['recoverable']=True
            if isinstance(sid,str) and sid.lower()==state['id']: state['proven']=True
            # Older continuation markers are obsolete once this exact file
            # resumes substantive conversation. Local-command shells do not count.
            state['pointers']=[]
        elif record.get('type')=='continued-in':
            target=record.get('continuedInSessionId')
            if isinstance(target,str) and UUID.fullmatch(target):
                target=target.lower()
                state['pointers'].append((target,record.get('timestamp')))
    def scan(self,path,session_id,cwd):
        stat=os.stat(path); identity=(stat.st_dev,stat.st_ino); old=self.files.get(path)
        stamp=(stat.st_size,stat.st_mtime_ns,stat.st_ctime_ns,identity)
        if old and old['stamp']==stamp:
            value=dict(old['value']); value['scopeValid']=not value['invalid'] and value['sessionProof'] and value['cwd']==os.path.realpath(cwd)
            value['valid']=value['scopeValid'] and value['recoverable'] and value['proven']
            return value
        with open(path,'rb') as source:
            head=source.read(min(4096,stat.st_size))
            append=old and old['identity']==identity and stat.st_size>old['offset'] and head.startswith(old['head'])
            if append:
                source.seek(max(0,old['offset']-128)); append=source.read(min(128,old['offset']))==old['edge']
            if append:
                state=dict(old['state']); state['pointers']=list(state['pointers']); pending=old['pending']; dropping=old['dropping']; start=old['offset']
            else:
                state={'id':session_id,'cwd':None,'invalid':False,'recoverable':False,'proven':False,'sessionProof':False,'pointers':[],'metadataOnly':True,'metadataCwd':None}; pending=b''; dropping=False; start=0
            source.seek(start)
            while source.tell()<stat.st_size:
                chunk=source.read(min(65536,stat.st_size-source.tell()))
                if not chunk: break
                for part in chunk.splitlines(keepends=True):
                    if not dropping:
                        if len(pending)+len(part)>2097152: pending=b''; dropping=True; state['invalid']=True
                        else: pending+=part
                    if not part.endswith(b'\n'): continue
                    if not dropping:
                        try:
                            if pending.strip(): self.apply(state,json.loads(pending))
                        except (ValueError,UnicodeError): state['metadataOnly']=False
                    pending=b''; dropping=False
            offset=source.tell(); source.seek(max(0,offset-128)); edge=source.read(min(128,offset))
        value=dict(state); value['pointers']=list(state['pointers'])
        if pending and not dropping:
            try:
                if pending.strip(): self.apply(value,json.loads(pending))
            except (ValueError,UnicodeError): value['metadataOnly']=False
        value['scopeValid']=not value['invalid'] and value['sessionProof'] and value['cwd']==os.path.realpath(cwd)
        value['valid']=value['scopeValid'] and value['recoverable'] and value['proven']
        self.files[path]={'stamp':stamp,'identity':identity,'offset':offset,'head':head,'edge':edge,'state':state,'pending':pending,'dropping':dropping,'value':value}
        while len(self.files)>64: self.files.pop(next(iter(self.files)))
        return value
    def resolve(self,session_id,path,cwd,after=None):
        origin=session_id.lower(); directory=os.path.dirname(os.path.realpath(path)); visited=set(); memo={}; fatal=[]; observed={}; empty_destinations=set()
        anchor=None
        if after is not None:
            try:
                anchor=datetime.datetime.fromisoformat(after.replace('Z','+00:00'))
                if anchor.tzinfo is None: raise ValueError('Missing timezone')
            except (ValueError,AttributeError): return {'error':'Invalid continuation selection boundary'}
        def exact(identifier):
            candidate=os.path.join(directory,identifier+'.jsonl')
            observed[candidate]=self.stamp(candidate)
            target=os.path.realpath(candidate)
            if os.path.dirname(target)!=directory or os.path.basename(target).lower()!=identifier+'.jsonl': raise ValueError('Continuation target escapes its original project')
            return target
        def walk(identifier,chain):
            if identifier in chain: fatal.append('Continuation cycle detected'); return [],fatal[-1:]
            if len(chain)>16: fatal.append('Continuation exceeds 16 hops'); return [],fatal[-1:]
            if identifier in memo: return memo[identifier]
            if identifier not in visited and len(visited)>=128: fatal.append('Too many continuation branches'); return [],fatal[-1:]
            visited.add(identifier)
            try:
                target=exact(identifier); value=self.scan(target,identifier,cwd)
            except (OSError,ValueError): return [],['Continuation transcript is missing or outside its project']
            if chain and not value['invalid'] and value['sessionProof'] and value['metadataOnly'] and value['metadataCwd'] in [None,os.path.realpath(cwd)]:
                empty_destinations.add(identifier); return [],[]
            pointers=[]
            for child,stamp in value['pointers']:
                if anchor is not None:
                    try:
                        instant=datetime.datetime.fromisoformat(stamp.replace('Z','+00:00'))
                        if instant.tzinfo is None: raise ValueError('Missing timezone')
                    except (ValueError,AttributeError): fatal.append('Continuation timestamp is missing or invalid after an explicit selection'); return [],fatal[-1:]
                    if instant<=anchor: continue
                if child not in pointers: pointers.append(child)
            if not value['valid'] and not (not chain and value['scopeValid'] and not pointers): return [],['Continuation transcript '+identifier+' is not a complete recoverable session']
            if not pointers: return [([identifier],target)],[]
            finals=[];issues=[]
            for child in pointers:
                found,errors=walk(child,chain+[identifier]);issues.extend(errors)
                finals.extend([([identifier]+route,target_path) for route,target_path in found])
            unique={route[-1] for route,_ in finals}
            if len(unique)>1: fatal.append('Continuation has multiple recoverable destinations'); return [],fatal[-1:]
            if not finals and value['valid'] and all(child in empty_destinations for child in pointers):
                return [([identifier],target)],[]
            if not finals: return [],issues or ['Continuation has no recoverable destination']
            result=([finals[0]],issues);memo[identifier]=result;return result
        finals,issues=walk(origin,[])
        if fatal: return {'error':'; '.join(dict.fromkeys(fatal))[:2048]}
        if not finals: return {'error':'; '.join(dict.fromkeys(issues))[:2048]}
        chain,target=finals[0]
        if len(chain)>17: return {'error':'Continuation exceeds 16 hops'}
        decision={'id':chain[-1],'path':target,'chain':chain,'files':list(observed.items()),'issues':list(dict.fromkeys(issues))}
        if not self.stable(decision): return {'error':'Continuation transcripts changed while being verified; retry required'}
        return decision


class History:
    def __init__(self, info, session_id):
        self.info=info; self.id=session_id; self.cwd=info['remoteCwd']; self.path=None; self.offset=0; self.pending=b''; self.identity=None; self.prefix=b''; self.last=None
        self.values={'messageCount':0}; self.invalid=False; self.usage=Usage()
        self.accounting_since=time.time(); self.accounting_seen={}; self.accounting_pending=[]; self.accounting_children={}; self.accounting_main=None
        self.resolver=ContinuationResolver(info); self.continuation=None; self.continuation_error=None; self.continuation_after=None
    def begin_accounting(self):
        self.accounting_since=time.time(); self.accounting_main=None
        path=self.locate()
        if path:
            info=os.stat(path)
            self.accounting_main={'path':path,'identity':(info.st_dev,info.st_ino),'offset':info.st_size,'pending':b'','usage':Usage()}
    def set_session(self, session_id, cwd=None, path=None):
        if session_id!=self.id or (cwd and cwd!=self.cwd):
            self.id=session_id; self.cwd=os.path.realpath(cwd or self.cwd); self.path=None; self.offset=0; self.pending=b''; self.identity=None; self.prefix=b''; self.values={'messageCount':0}; self.invalid=False; self.last=None; self.usage=Usage()
            self.accounting_children={}; self.accounting_main=None
            self.continuation=None; self.continuation_error=None
        if path: self.path=path
        self.begin_accounting()
    def account(self,record,store,subagent=False):
        message=record.get('message')
        if not isinstance(message,dict): return
        key=message.get('id'); value=store.requests.get(key)
        if not value: return
        stamp=record.get('timestamp')
        try: instant=datetime.datetime.fromisoformat(stamp.replace('Z','+00:00')).timestamp() if isinstance(stamp,str) else 0
        except (ValueError,TypeError,OverflowError): return
        if instant<self.accounting_since: return
        signature=json.dumps(value,sort_keys=True); identity=(self.id,key)
        if self.accounting_seen.get(identity)==signature: return
        self.accounting_seen[identity]=signature
        self.accounting_pending.append({'sessionId':self.id,'messageId':key,'timestamp':stamp,'model':message.get('model') if isinstance(message.get('model'),str) else 'unknown',
            'project':self.cwd,'usage':dict(value[0]),'complete':value[1],'subagent':subagent})
    def take_accounting(self):
        values=self.accounting_pending; self.accounting_pending=[]; return values
    def drain_accounting(self):
        path=self.locate()
        if not path: return
        while self.accounting_main and self.accounting_main['offset']<os.stat(path).st_size: self.read_main_accounting(path)
        self.read_children(path)
        while any(value['offset']<os.path.getsize(child) for child,value in self.accounting_children.items() if os.path.isfile(child)): self.read_children(path)
    def read_main_accounting(self,path):
        info=os.stat(path); identity=(info.st_dev,info.st_ino); cached=self.accounting_main
        if not cached or cached['path']!=path or cached['identity']!=identity or info.st_size<cached['offset']:
            cached={'path':path,'identity':identity,'offset':0,'pending':b'','usage':Usage()}; self.accounting_main=cached
        with open(path,'rb') as source:
            source.seek(cached['offset']); chunk=source.read(4194304); cached['offset']+=len(chunk)
        for part in chunk.splitlines(keepends=True):
            cached['pending']+=part
            if len(cached['pending'])>2097152: cached['pending']=b''; continue
            if not cached['pending'].endswith(b'\n'): continue
            line=cached['pending']; cached['pending']=b''
            try: record=json.loads(line)
            except (ValueError,UnicodeError): continue
            if isinstance(record,dict): cached['usage'].accept(record); self.account(record,cached['usage'])
    def read_children(self,path):
        root=path[:-6]+'/subagents'
        if not os.path.isdir(root): return
        for directory,dirs,files in os.walk(root,followlinks=False):
            dirs[:]=[d for d in dirs if not os.path.islink(os.path.join(directory,d))]
            if len(os.path.relpath(directory,root).split(os.sep))>4: dirs[:]=[]; continue
            for name in files:
                if not name.endswith('.jsonl'): continue
                child=os.path.join(directory,name)
                if os.path.islink(child): continue
                try:
                    stat=os.stat(child); identity=(stat.st_dev,stat.st_ino)
                    cached=self.accounting_children.get(child)
                    if not cached or cached['identity']!=identity or stat.st_size<cached['offset']:
                        cached={'identity':identity,'offset':stat.st_size if stat.st_mtime<self.accounting_since else 0,'pending':b'','usage':Usage()}; self.accounting_children[child]=cached
                    with open(child,'rb') as source:
                        source.seek(cached['offset']); chunk=source.read(4194304); cached['offset']+=len(chunk)
                    for part in chunk.splitlines(keepends=True):
                        cached['pending']+=part
                        if len(cached['pending'])>2097152: cached['pending']=b''; continue
                        if not cached['pending'].endswith(b'\n'): continue
                        line=cached['pending']; cached['pending']=b''
                        try: record=json.loads(line)
                        except (ValueError,UnicodeError): continue
                        if isinstance(record,dict): cached['usage'].accept(record); self.account(record,cached['usage'],True)
                except OSError: continue
    def locate(self):
        root=os.path.realpath(os.path.join(self.info['configDirectory'],'projects'))
        derived=os.path.join(root,re.sub(r'[^a-zA-Z0-9-]','-',self.cwd),self.id+'.jsonl')
        for candidate in [self.path,derived]:
            if not candidate: continue
            path=os.path.realpath(candidate)
            relative=os.path.relpath(path,root).split(os.sep)
            if len(relative)!=2 or relative[0] in ['..','.'] or relative[1].lower()!=self.id.lower()+'.jsonl': continue
            if os.path.isfile(path): return path
        return None
    def resolve_continuation(self):
        path=self.locate()
        if not path: return {'error':'Registered remote Claude transcript is missing; resume was not replaced with a new session'}
        return self.resolver.resolve(self.id,path,self.cwd,self.continuation_after)
    def read(self):
        path=self.locate(); now=datetime.datetime.now(datetime.timezone.utc).isoformat().replace('+00:00','Z')
        if path:
            stat=os.stat(path); identity=(stat.st_dev,stat.st_ino)
            with open(path,'rb') as source:
                prefix=source.read(min(4096,stat.st_size))
                if identity!=self.identity or stat.st_size<self.offset or not prefix.startswith(self.prefix):
                    self.offset=0; self.pending=b''; self.values={'messageCount':0}; self.invalid=False; self.usage=Usage()
                self.identity=identity; self.prefix=prefix; source.seek(self.offset)
                # Incremental bounded reads; large histories converge without blocking PTY I/O.
                chunk=source.read(4194304); self.offset+=len(chunk)
                for part in chunk.splitlines(keepends=True):
                    self.pending+=part
                    if len(self.pending)>2097152: self.pending=b''; self.invalid=True; break
                    if not self.pending.endswith(b'\n'): continue
                    line=self.pending; self.pending=b''
                    try: record=json.loads(line)
                    except (ValueError,UnicodeError): continue
                    if not isinstance(record,dict): continue
                    if record.get('isSidechain') is True or (isinstance(record.get('sessionId'),str) and record['sessionId'].lower()!=self.id.lower()): self.invalid=True; continue
                    # A single native conversation can cd into worktrees. Its
                    # first cwd anchors project scope; later cwd values do not fork it.
                    if isinstance(record.get('cwd'),str) and 'initialCwd' not in self.values:
                        self.values['initialCwd']=os.path.realpath(record['cwd'])
                        if self.values['initialCwd']!=self.cwd: self.invalid=True; continue
                    kind=record.get('type')
                    self.usage.accept(record)
                    if kind=='custom-title' and isinstance(record.get('customTitle'),str): self.values['customTitle']=record['customTitle']
                    if kind=='ai-title' and isinstance(record.get('aiTitle'),str): self.values['aiTitle']=record['aiTitle']
                    if kind in ['user','assistant']:
                        self.values['messageCount']+=1
                        stamp=record.get('timestamp')
                        if isinstance(stamp,str):
                            try: datetime.datetime.fromisoformat(stamp.replace('Z','+00:00'))
                            except ValueError: stamp=None
                        if isinstance(stamp,str):
                            self.values['createdAt']=min(stamp,self.values.get('createdAt',stamp)); self.values['updatedAt']=max(stamp,self.values.get('updatedAt',stamp))
                        if kind=='user' and not record.get('isMeta') and record.get('isCompactSummary') is not True and not self.values.get('firstPrompt'):
                            content=record.get('message',{}).get('content') if isinstance(record.get('message'),dict) else None
                            if isinstance(content,list): content=' '.join(b.get('text','') for b in content if isinstance(b,dict) and b.get('type')=='text' and isinstance(b.get('text'),str))
                            if isinstance(content,str) and not re.match(r'^\s*<(local-command|command-name|command-message|task-notification)',content): self.values['firstPrompt']=content
            if self.invalid: path=None
            if path: self.read_main_accounting(path); self.read_children(path)
        title=self.values.get('customTitle') or self.values.get('aiTitle') or self.values.get('firstPrompt') or 'Claude Code 新会话'
        value={'id':self.id,'cwd':self.cwd,'configDirectory':self.info['configDirectory'],'title':' '.join(title.split())[:160],'messageCount':self.values['messageCount'],'createdAt':self.values.get('createdAt',now),'updatedAt':self.values.get('updatedAt',now),'hasTranscript':bool(path)}
        if path: value['path']=path
        if path: value.update(self.usage.summary())
        if self.continuation: value['continuation']=self.continuation
        if self.continuation_error: value['continuationError']=self.continuation_error
        if self.continuation_after: value['continuationAfter']=self.continuation_after
        # Empty placeholder timestamps remain stable across refreshes.
        if self.last:
            if 'createdAt' not in self.values: value['createdAt']=self.last['createdAt']
            if 'updatedAt' not in self.values: value['updatedAt']=self.last['updatedAt']
        changed=value!=self.last; self.last=value
        return value,changed


class AttachmentReceiver:
    def __init__(self,run_token):
        self.directory=os.path.realpath(tempfile.mkdtemp(prefix='coilcoil-claude-attachments-'+str(os.getuid())+'-'+run_token[:12]+'-'))
        os.chmod(self.directory,0o700)
        self.active=None; self.saved_bytes=0
    def cancel(self):
        if self.active:
            try: self.active['file'].close()
            except OSError: pass
            try: os.unlink(self.active['temporary'])
            except OSError: pass
            self.active=None
    def accept(self,command,session_id):
        identifier=command.get('id'); phase=command.get('phase')
        if not isinstance(identifier,str) or not UUID.fullmatch(identifier): raise ValueError('Invalid attachment identity')
        if command.get('sessionId')!=session_id: raise ValueError('Claude session changed during attachment transfer')
        if phase=='cancel':
            if self.active and self.active['id']==identifier: self.cancel()
            return None
        if phase=='begin':
            if self.active: raise ValueError('An attachment transfer is already active')
            name=command.get('name'); size=command.get('size')
            if not isinstance(name,str) or not name or len(name.encode('utf8'))>180 or any(ord(c)<32 or ord(c)==127 or c in '/\\' for c in name): raise ValueError('Invalid attachment filename')
            if type(size) is not int or size<0 or size>20*1024*1024: raise ValueError('Attachment exceeds 20 MiB')
            if self.saved_bytes+size>512*1024*1024: raise ValueError('This terminal attachment cache is full')
            os.makedirs(self.directory,mode=0o700,exist_ok=True)
            info=os.lstat(self.directory)
            if os.path.islink(self.directory) or info.st_uid!=os.getuid() or info.st_mode & 0o077: raise ValueError('Unsafe attachment cache')
            final=os.path.join(self.directory,identifier+'-'+name); temporary=final+'.part'
            descriptor=os.open(temporary,os.O_WRONLY|os.O_CREAT|os.O_EXCL|getattr(os,'O_NOFOLLOW',0),0o600)
            self.active={'id':identifier,'size':size,'received':0,'digest':hashlib.sha256(),'temporary':temporary,'path':final,'file':os.fdopen(descriptor,'wb')}
            return None
        current=self.active
        if not current or current['id']!=identifier: raise ValueError('Attachment transfer is not active')
        if phase=='chunk':
            data=command.get('data')
            if not isinstance(data,str) or len(data)>65536: raise ValueError('Attachment chunk exceeds limit')
            content=base64.b64decode(data,validate=True)
            if type(command.get('offset')) is not int or command['offset']!=current['received'] or current['received']+len(content)>current['size']: raise ValueError('Attachment offset or size mismatch')
            current['file'].write(content); current['digest'].update(content); current['received']+=len(content)
            return None
        if phase=='end':
            if current['received']!=current['size'] or command.get('sha256')!=current['digest'].hexdigest(): raise ValueError('Attachment checksum or size mismatch')
            current['file'].flush(); os.fsync(current['file'].fileno()); current['file'].close()
            os.replace(current['temporary'],current['path']); self.saved_bytes+=current['size']; self.active=None
            return current['path']
        raise ValueError('Unsupported attachment command')


def supervise(request, info, env):
    session_id=request.get('id')
    if not isinstance(session_id,str) or not UUID.fullmatch(session_id): raise RuntimeError('Invalid Claude session ID')
    session_id=session_id.lower()
    if sys.platform.startswith('linux'):
        libc=ctypes.CDLL(None,use_errno=True)
        if libc.prctl(36,1,0,0,0)!=0: raise RuntimeError('Cannot establish remote descendant ownership')
    history=History(info,session_id)
    history.continuation_after=request.get('continuationAfter')
    leases={session_id.lower():acquire_session_lease(info,session_id)}
    if request.get('resume') and not history.locate(): raise RuntimeError('Registered remote Claude transcript is missing; resume was not replaced with a new session')
    if not request.get('resume') and history.locate(): raise RuntimeError('Remote session ID already exists; use resume')
    if request.get('resume'):
        decision=history.resolve_continuation()
        if decision.get('error'): raise RuntimeError(decision['error'])
        if decision['id']!=history.id:
            origin=history.id
            for identifier in decision['chain'][1:]:
                if identifier not in leases: leases[identifier]=acquire_session_lease(info,identifier)
            if not history.resolver.stable(decision): raise RuntimeError('Continuation transcripts changed before resume; retry required')
            history.set_session(decision['id'],path=decision['path'])
            history.continuation={'from':origin,'chain':decision['chain']}
            session_id=history.id
    directory=run_directory(request.get('runToken'),True)
    attachments=AttachmentReceiver(request['runToken'])
    server=None; master=None; child=None; tracked={}; queue=bytearray(); exit_sent=False; state=None; endpoint=None
    def emit(value):
        queue.extend(frame(value))
        if len(queue)>2097152: raise RuntimeError('Remote transport output exceeded bounded queue')
    try:
        os.chmod(directory,0o700)
        helper=os.path.join(directory,'helper.py'); pathlib.Path(helper).write_bytes(globals()['_SOURCE']); os.chmod(helper,0o600)
        endpoint=os.path.join('/tmp','coil-ssh-'+str(os.getuid())+'-'+request['runToken'][:24]+'.sock'); token=os.urandom(24).hex()
        server=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM); server.bind(endpoint); os.chmod(endpoint,0o600); server.listen(16); server.setblocking(False)
        settings={'hooks':{name:[{'hooks':[{'type':'command','command':sys.executable,'args':[helper,'hook'],'timeout':3}]}] for name in HOOKS}}
        settings_path=os.path.join(directory,'settings.json'); pathlib.Path(settings_path).write_text(json.dumps(settings)); os.chmod(settings_path,0o600)
        env=dict(env)
        for name in ['NO_COLOR','FORCE_COLOR','CLAUDECODE']: env.pop(name,None)
        env.update({'TERM':'xterm-256color','COLORTERM':'truecolor','COIL_SSH_HOOK_SOCKET':endpoint,'COIL_SSH_HOOK_TOKEN':token})
        master,slave=os.openpty(); cols=max(20,min(1000,int(request.get('cols',100)))); rows=max(4,min(500,int(request.get('rows',30))))
        fcntl.ioctl(slave,termios.TIOCSWINSZ,struct.pack('HHHH',rows,cols,0,0))
        def initialize_pty():
            os.setsid(); fcntl.ioctl(0,termios.TIOCSCTTY,0)
        argv=[info['executable'],'--resume' if request.get('resume') else '--session-id',session_id,'--settings',settings_path]
        history.begin_accounting()
        if request.get('resume') and not history.resolver.stable(decision): raise RuntimeError('Continuation transcripts changed before resume; retry required')
        child=subprocess.Popen(argv,stdin=slave,stdout=slave,stderr=slave,cwd=info['remoteCwd'],env=env,preexec_fn=initialize_pty,close_fds=True); os.close(slave)
        os.set_blocking(master,False); os.set_blocking(0,False); os.set_blocking(1,False)
        snapshot=process_snapshot()
        if child.pid not in snapshot or os.getpid() not in snapshot: raise RuntimeError('Cannot establish remote process birth identity')
        tracked[child.pid]=snapshot[child.pid][1]
        identity={'token':request['runToken'],'root':{'pid':child.pid,'birth':snapshot[child.pid][1]},'supervisor':{'pid':os.getpid(),'birth':snapshot[os.getpid()][1]}}
        state={'identity':identity,'status':'running','processes':dict(tracked)}; save_state(directory,state)
        for lease in leases.values(): write_session_lease(lease,identity)
        def follow_continuation():
            if not history.locate(): return
            decision=history.resolve_continuation()
            if decision.get('error'):
                history.continuation_error=decision['error']; return
            history.continuation_error=None
            if decision['id']==history.id: return
            try:
                for identifier in decision['chain'][1:]:
                    if identifier not in leases: leases[identifier]=acquire_session_lease(info,identifier,identity)
            except (OSError,RuntimeError,ValueError) as error:
                history.continuation_error='Continuation lease could not be confirmed: '+str(error)[:1024]; return
            try: history.drain_accounting()
            except OSError as error:
                history.continuation_error='Continuation source could not be finalized: '+str(error)[:1024]; return
            if not history.resolver.stable(decision):
                history.continuation_error='Continuation transcripts changed before rebinding; retry required'; return
            for usage in history.take_accounting(): emit({'type':'usage','usage':usage})
            origin=history.id; history.set_session(decision['id'],path=decision['path'])
            history.continuation={'from':origin,'chain':decision['chain']}
        metadata,_=history.read()
        emit({'type':'ready','remotePid':child.pid,'installation':info,'metadata':metadata,'runIdentity':identity,'attachmentRoot':attachments.directory})
        for usage in history.take_accounting(): emit({'type':'usage','usage':usage})
        command_buffer=bytearray(); input_queue=bytearray(); last_heartbeat=time.monotonic(); next_history=0; next_scan=0; closing=False; root_exit_at=None; session_started=False
        def interrupted(_signal,_frame):
            nonlocal closing
            closing=True
        for sig in [signal.SIGTERM,signal.SIGHUP,signal.SIGINT]: signal.signal(sig,interrupted)
        while not closing:
            now=time.monotonic()
            if now-last_heartbeat>45: raise RuntimeError('SSH owner lease expired')
            if now>=next_scan:
                snapshot=process_snapshot()
                collect_owned(snapshot,tracked,os.getpid(),identity['root'])
                if state['processes']!=tracked:
                    state['processes']=dict(tracked); save_state(directory,state)
                next_scan=now+.5
            if now>=next_history:
                follow_continuation()
                metadata,changed=history.read()
                for usage in history.take_accounting(): emit({'type':'usage','usage':usage})
                if changed: emit({'type':'metadata','metadata':metadata})
                next_history=now+2
            code=child.poll()
            if code is not None and root_exit_at is None: root_exit_at=now
            reads=[0,server]
            if len(queue)<524288 and master is not None: reads.append(master)
            writes=([1] if queue else [])+([master] if input_queue and master is not None else [])
            ready,writable,_=select.select(reads,writes,[],.1)
            if 1 in writable:
                try: del queue[:os.write(1,queue)]
                except BrokenPipeError: closing=True
            if master in writable:
                try: del input_queue[:os.write(master,input_queue)]
                except OSError: input_queue.clear()
            if 0 in ready:
                chunk=os.read(0,65536)
                if not chunk: closing=True
                else:
                    command_buffer.extend(chunk)
                    if len(command_buffer)>2097152: raise RuntimeError('Remote command frame exceeded limit')
                    while b'\n' in command_buffer:
                        line,_,rest=command_buffer.partition(b'\n'); command_buffer=bytearray(rest); command=json.loads(line)
                        kind=command.get('type')
                        if kind=='heartbeat': last_heartbeat=now
                        elif kind=='close': closing=True
                        elif kind=='input':
                            input_queue.extend(base64.b64decode(command.get('data',''),validate=True))
                            if len(input_queue)>1048576: raise RuntimeError('Remote terminal input exceeded limit')
                        elif kind=='resize':
                            cols=max(20,min(1000,int(command['cols']))); rows=max(4,min(500,int(command['rows'])))
                            if master is not None: fcntl.ioctl(master,termios.TIOCSWINSZ,struct.pack('HHHH',rows,cols,0,0))
                        elif kind=='attachment':
                            try:
                                path=attachments.accept(command,history.id)
                                emit({'type':'attachment','id':command.get('id'),'phase':command.get('phase'),'ok':True,**({'path':path} if path else {})})
                            except Exception as error:
                                attachments.cancel()
                                emit({'type':'attachment','id':command.get('id'),'phase':command.get('phase'),'ok':False,'error':str(error)[:4096]})
                        else: raise RuntimeError('Unsupported remote command')
            if server in ready:
                connection,_=server.accept(); connection.settimeout(.5)
                try:
                    data=bytearray()
                    while len(data)<=131072:
                        part=connection.recv(65536)
                        if not part: break
                        data.extend(part)
                    if len(data)>131072: raise ValueError('hook too large')
                    event=json.loads(data)
                    if event.pop('token',None)!=token or event.get('host_pid')!=child.pid or event.get('hook_event_name') not in HOOKS: raise ValueError('Unowned hook')
                    # Selection boundaries are supervisor evidence, never native socket input.
                    event.pop('continuation_after',None); event.pop('continuationAfter',None)
                    identifier=event.get('session_id')
                    if not isinstance(identifier,str) or not UUID.fullmatch(identifier): raise ValueError('Invalid session')
                    identifier=identifier.lower(); event['session_id']=identifier
                    selection=event['hook_event_name']=='SessionStart' and event.get('source')=='resume' and (identifier!=history.id or session_started)
                    if identifier!=history.id:
                        if event['hook_event_name']!='SessionStart' or event.get('source') not in ['clear','fork','resume','compact']: raise ValueError('Wrong session')
                        if identifier.lower() not in leases: leases[identifier.lower()]=acquire_session_lease(info,identifier,identity)
                        history.set_session(identifier,event.get('cwd'),event.get('transcript_path'))
                    elif event.get('transcript_path'): history.path=event['transcript_path']
                    if selection:
                        history.continuation_after=datetime.datetime.now(datetime.timezone.utc).isoformat().replace('+00:00','Z')
                        history.continuation=None; history.continuation_error=None
                        event['continuation_after']=history.continuation_after
                    if event['hook_event_name']=='SessionStart': session_started=True
                    emit({'type':'hook','event':event}); next_history=0
                    connection.sendall(b'{}')
                except (ValueError,OSError,TypeError): pass
                finally: connection.close()
            if master is not None and master in ready:
                try: chunk=os.read(master,65536)
                except OSError as error:
                    if error.errno!=errno.EIO: raise
                    chunk=b''
                if chunk: emit({'type':'data','data':base64.b64encode(chunk).decode()})
                else: os.close(master); master=None
            if code is not None and (master is None or time.monotonic()-root_exit_at>=.25): closing=True
        # Closing the PTY after the bounded drain releases kernel TTY waits before
        # signaling/reaping the process tree (notably Node CLI teardown on Darwin).
        collect_owned(process_snapshot(),tracked,os.getpid(),identity['root'])
        if master is not None: os.close(master); master=None
        cleanup=clean_processes(child,tracked)
        state.update(status='stopped' if cleanup['verified'] else 'cleanup-failed',processes=dict(tracked),cleanup=cleanup,exitCode=child.returncode if child.returncode is not None else -1); save_state(directory,state)
        follow_continuation()
        metadata,changed=history.read()
        history.drain_accounting()
        for usage in history.take_accounting(): emit({'type':'usage','usage':usage})
        if changed: emit({'type':'metadata','metadata':metadata})
        snapshot=process_snapshot(); root_exited=snapshot.get(identity['root']['pid'],(None,None))[1]!=identity['root']['birth']
        emit({'type':'exit','exitCode':child.returncode if child.returncode is not None else -1,'rootExited':root_exited,'cleanup':cleanup})
        exit_sent=True
    finally:
        attachments.cancel()
        if child is not None and not exit_sent:
            collect_owned(process_snapshot(),tracked,os.getpid(),state['identity']['root'] if state else None)
            if master is not None: os.close(master); master=None
            cleanup=clean_processes(child,tracked)
            if state is not None:
                state.update(status='stopped' if cleanup['verified'] else 'cleanup-failed',processes=dict(tracked),cleanup=cleanup,exitCode=child.returncode if child.returncode is not None else -1); save_state(directory,state)
        if master is not None: os.close(master)
        if server: server.close()
        for lease in leases.values(): lease.close()
        for path in [endpoint,os.path.join(directory,'helper.py'),os.path.join(directory,'settings.json')]:
            if path:
                try: os.unlink(path)
                except FileNotFoundError: pass
        # Bounded flush even when the SSH peer has stopped reading.
        deadline=time.monotonic()+2
        while queue and time.monotonic()<deadline:
            _,writable,_=select.select([], [1], [], .1)
            if writable:
                try: del queue[:os.write(1,queue)]
                except OSError: break


def main():
    request=json.loads(base64.b64decode(sys.argv[1]))
    if request.get('mode')=='cleanup':
        os.write(1,frame(recover(request))); return
    info,env=discover(request)
    if request.get('mode')=='inspect':
        os.write(1,frame({'type':'inspection','installation':info})); return
    supervise(request,info,env)

if __name__=='__main__':
    if len(sys.argv)>1 and sys.argv[1]=='hook': hook_main()
    else:
        try: main()
        except Exception as error:
            try: os.write(1,frame({'type':'error','message':str(error)}))
            except OSError: pass
            sys.exit(1)
`;
