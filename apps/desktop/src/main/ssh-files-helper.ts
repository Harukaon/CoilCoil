// Embedded Python standard-library file service; nothing is installed on the remote host.
//
// Every control frame is one line on stdout starting with PREFIX. Uploads and
// downloads interleave those lines with raw file bytes: a `file` frame announces
// exactly `size` bytes, the bytes follow, then a `filedone` frame says whether
// they are the real content (a file that shrank mid-read is padded and marked
// not ok, so the stream stays in step and the receiver discards it).
export const SSH_FILES_HELPER_SOURCE = String.raw`import base64, errno, json, os, stat, sys

PREFIX = b'COIL_FILES_V1 '
CHUNK = 1048576
# Buffered objects of our own: under python -u, sys.stdout.buffer is a raw FileIO
# whose write() may return early, which would silently drop file bytes.
OUT = open(sys.stdout.fileno(), 'wb', buffering=CHUNK, closefd=False)
IN = open(sys.stdin.fileno(), 'rb', buffering=CHUNK, closefd=False)
LIST_LIMIT = 5000
PART = '.coilcoil-part'
CLEANUP_LIMIT = 512
ZEROS = b'\0' * CHUNK


def emit(value):
    OUT.write(PREFIX + json.dumps(value, ensure_ascii=True, separators=(',', ':')).encode() + b'\n')
    OUT.flush()


def describe(error):
    if isinstance(error, OSError):
        message = error.strerror or str(error)
        if error.filename:
            message += ': ' + str(error.filename)
        return message[:4096]
    return (str(error) or error.__class__.__name__)[:4096]


def code_of(error):
    number = getattr(error, 'errno', None)
    return errno.errorcode.get(number) if isinstance(number, int) else None


def resolve(value):
    if not isinstance(value, str) or not value or '\0' in value or len(value) > 32768:
        raise ValueError('Invalid remote path')
    home = os.path.expanduser('~')
    if value == '~':
        value = home
    elif value.startswith('~/'):
        value = os.path.join(home, value[2:])
    elif not os.path.isabs(value):
        value = os.path.join(home, value)
    return os.path.normpath(value)


def relative(value):
    if not isinstance(value, str) or '\0' in value or len(value) > 32768:
        raise ValueError('Invalid transfer path')
    parts = value.split('/')
    if value.startswith('/') or any(part in ('', '.', '..') for part in parts):
        raise ValueError('Invalid transfer path')
    return os.path.join(*parts)


def kind_of(mode):
    if stat.S_ISDIR(mode):
        return 'directory'
    if stat.S_ISREG(mode):
        return 'file'
    return 'other'


def describe_entry(directory, name):
    full = os.path.join(directory, name)
    try:
        info = os.lstat(full)
    except OSError:
        return {'name': name, 'kind': 'other', 'size': 0, 'mtime': 0, 'link': False, 'broken': True}
    link = stat.S_ISLNK(info.st_mode)
    if link:
        try:
            info = os.stat(full)
        except OSError:
            return {'name': name, 'kind': 'other', 'size': 0, 'mtime': 0, 'link': True, 'broken': True}
    regular = stat.S_ISREG(info.st_mode)
    return {'name': name, 'kind': kind_of(info.st_mode), 'size': info.st_size if regular else 0,
            'mtime': int(info.st_mtime * 1000), 'mode': stat.S_IMODE(info.st_mode), 'link': link, 'broken': False}


def list_directory(command):
    path = resolve(command.get('path'))
    limit = command.get('limit')
    if type(limit) is not int or limit < 1:
        limit = LIST_LIMIT
    names = []
    with os.scandir(path) as iterator:
        for item in iterator:
            try:
                folder = item.is_dir()
            except OSError:
                folder = False
            names.append((0 if folder else 1, item.name.lower(), item.name))
    names.sort()
    entries = [describe_entry(path, name) for _, _, name in names[:limit]]
    return {'path': path, 'entries': entries, 'total': len(names), 'truncated': len(names) > limit}


def existing(command):
    directory = resolve(command.get('path'))
    names = command.get('names')
    if not isinstance(names, list):
        raise ValueError('Invalid names')
    found = []
    for name in names:
        if not isinstance(name, str) or not name or '/' in name or '\0' in name or name in ('.', '..'):
            raise ValueError('Invalid name')
        full = os.path.join(directory, name)
        if os.path.lexists(full):
            found.append({'name': name, 'kind': 'directory' if os.path.isdir(full) else 'file'})
    return {'path': directory, 'existing': found}


def token_of(value):
    if not isinstance(value, str) or not 8 <= len(value) <= 32 or any(c not in '0123456789abcdef' for c in value):
        raise ValueError('Invalid transfer token')
    return value


def part_path(target, token):
    # Named after the transfer, so the desktop can sweep it away even when this
    # process is killed outright (some SSH servers SIGKILL on disconnect).
    return os.path.join(os.path.dirname(target), '.' + os.path.basename(target)[:40] + '.' + token + PART)


def cleanup(command):
    suffix = '.' + token_of(command.get('token')) + PART
    directories = command.get('dirs')
    if not isinstance(directories, list):
        raise ValueError('Invalid directories')
    removed = 0
    for value in directories[:CLEANUP_LIMIT]:
        directory = resolve(value)
        try:
            with os.scandir(directory) as found:
                names = [entry.name for entry in found if entry.name.startswith('.') and entry.name.endswith(suffix)]
        except OSError:
            continue
        for name in names:
            try:
                os.unlink(os.path.join(directory, name))
                removed += 1
            except OSError:
                pass
    return {'removed': removed}


def read_command():
    line = IN.readline()
    if not line:
        raise EOFError('Transfer interrupted')
    value = json.loads(line.decode('utf-8'))
    if not isinstance(value, dict):
        raise ValueError('Invalid transfer stream')
    return value


def service():
    emit({'type': 'ready', 'home': os.path.expanduser('~')})
    while True:
        line = IN.readline()
        if not line:
            return
        command = json.loads(line.decode('utf-8'))
        identifier = command.get('id') if isinstance(command, dict) else None
        try:
            if not isinstance(command, dict):
                raise ValueError('Invalid request')
            operation = command.get('op')
            if operation == 'list':
                result = list_directory(command)
            elif operation == 'exists':
                result = existing(command)
            elif operation == 'cleanup':
                result = cleanup(command)
            elif operation == 'ping':
                result = {}
            else:
                raise ValueError('Unsupported operation')
            emit({'type': 'result', 'id': identifier, 'ok': True, 'result': result})
        except Exception as error:
            emit({'type': 'result', 'id': identifier, 'ok': False, 'error': describe(error), 'code': code_of(error)})


def upload(request):
    root = resolve(request.get('path'))
    overwrite = request.get('overwrite') is True
    token = token_of(request.get('token'))
    if not os.path.isdir(root):
        if not os.path.lexists(root):
            raise FileNotFoundError(errno.ENOENT, 'No such directory', root)
        raise NotADirectoryError(errno.ENOTDIR, 'Not a directory', root)
    mask = os.umask(0)
    os.umask(mask)
    emit({'type': 'ready'})
    stored = 0
    pending = None
    try:
        while True:
            command = read_command()
            item = command.get('type')
            if item == 'end':
                break
            name = relative(command.get('path'))
            target = os.path.join(root, name)
            if not overwrite and os.path.lexists(target):
                raise FileExistsError(errno.EEXIST, 'Already exists', target)
            if item == 'dir':
                if os.path.lexists(target) and not os.path.isdir(target):
                    raise FileExistsError(errno.EEXIST, 'A file with this name already exists', target)
                os.makedirs(target, exist_ok=True)
                continue
            if item != 'file':
                raise ValueError('Invalid transfer stream')
            size = command.get('size')
            if type(size) is not int or size < 0:
                raise ValueError('Invalid file size')
            if os.path.isdir(target):
                raise IsADirectoryError(errno.EISDIR, 'A folder with this name already exists', target)
            parent = os.path.dirname(target)
            os.makedirs(parent, exist_ok=True)
            previous = None
            try:
                previous = stat.S_IMODE(os.stat(target).st_mode)
            except OSError:
                pass
            part = part_path(target, token)
            try:
                os.unlink(part)
            except OSError:
                pass
            handle = os.open(part, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_CLOEXEC', 0), 0o600)
            pending = part
            with os.fdopen(handle, 'wb') as stream:
                remaining = size
                while remaining:
                    chunk = IN.read(min(remaining, CHUNK))
                    if not chunk:
                        raise EOFError('Transfer interrupted')
                    stream.write(chunk)
                    remaining -= len(chunk)
            trailer = read_command()
            if trailer.get('type') != 'filedone':
                raise ValueError('Invalid transfer stream')
            if trailer.get('ok') is not True:
                os.unlink(pending)
                pending = None
                continue
            mode = previous if previous is not None else ((0o777 if command.get('executable') is True else 0o666) & ~mask)
            try:
                os.chmod(pending, mode)
            except OSError:
                pass
            os.replace(pending, target)
            pending = None
            stored += 1
    finally:
        if pending:
            try:
                os.unlink(pending)
            except OSError:
                pass
    emit({'type': 'done', 'files': stored})


def plan_download(path, skipped):
    plan = []
    total = 0

    def failed(error):
        skipped.append(os.path.relpath(error.filename, path) if getattr(error, 'filename', None) else describe(error))

    for directory, folders, names in os.walk(path, onerror=failed):
        base = os.path.relpath(directory, path)
        base = '' if base == '.' else base + '/'
        kept = []
        for folder in sorted(folders):
            full = os.path.join(directory, folder)
            if os.path.islink(full):
                skipped.append(base + folder)
                continue
            kept.append(folder)
            plan.append(('dir', base + folder, full))
        folders[:] = kept
        for name in sorted(names):
            full = os.path.join(directory, name)
            try:
                info = os.stat(full)
            except OSError:
                skipped.append(base + name)
                continue
            if not stat.S_ISREG(info.st_mode):
                skipped.append(base + name)
                continue
            plan.append(('file', base + name, full))
            total += info.st_size
    return plan, total


def send_file(stream, relative_path):
    info = os.fstat(stream.fileno())
    if not stat.S_ISREG(info.st_mode):
        return False
    size = info.st_size
    emit({'type': 'file', 'path': relative_path, 'size': size, 'executable': bool(info.st_mode & 0o111)})
    remaining = size
    complete = True
    while remaining:
        try:
            chunk = stream.read(min(remaining, CHUNK))
        except OSError:
            chunk = b''
        if not chunk:
            complete = False
            while remaining:
                count = min(remaining, CHUNK)
                OUT.write(ZEROS[:count])
                remaining -= count
            break
        OUT.write(chunk)
        remaining -= len(chunk)
    OUT.flush()
    emit({'type': 'filedone', 'ok': complete})
    return complete


def download(request):
    path = resolve(request.get('path'))
    emit({'type': 'ready'})
    info = os.stat(path)
    skipped = []
    if stat.S_ISREG(info.st_mode):
        with open(path, 'rb') as stream:
            emit({'type': 'begin', 'kind': 'file', 'total': os.fstat(stream.fileno()).st_size, 'files': 1})
            if not send_file(stream, ''):
                raise OSError(errno.EIO, 'The file changed while it was being read', path)
        emit({'type': 'end', 'skipped': [], 'skippedCount': 0})
        return
    if not stat.S_ISDIR(info.st_mode):
        raise ValueError('Only files and folders can be downloaded')
    plan, total = plan_download(path, skipped)
    emit({'type': 'begin', 'kind': 'directory', 'total': total, 'files': sum(1 for item in plan if item[0] == 'file')})
    for item, relative_path, full in plan:
        if item == 'dir':
            emit({'type': 'dir', 'path': relative_path})
            continue
        try:
            stream = open(full, 'rb')
        except OSError:
            skipped.append(relative_path)
            continue
        with stream:
            if not send_file(stream, relative_path):
                skipped.append(relative_path)
    emit({'type': 'end', 'skipped': skipped[:200], 'skippedCount': len(skipped)})


def main():
    request = json.loads(base64.b64decode(sys.argv[1]).decode('utf-8'))
    mode = request.get('mode')
    try:
        if mode == 'service':
            service()
        elif mode == 'upload':
            upload(request)
        elif mode == 'download':
            download(request)
        else:
            raise ValueError('Unsupported mode')
    except BrokenPipeError:
        os._exit(1)
    except Exception as error:
        try:
            emit({'type': 'error', 'message': describe(error), 'code': code_of(error)})
        except Exception:
            pass
        os._exit(1)
    try:
        OUT.flush()
    except Exception:
        os._exit(1)


main()
`;
