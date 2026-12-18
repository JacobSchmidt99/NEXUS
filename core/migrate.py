"""Apply the idempotent SQL migration shipped with the core."""
from pathlib import Path


def migration_dir():
    here = Path(__file__).resolve().parent
    for path in (here.parent / 'migrations', here / 'migrations'):
        if (path / '0003_auth.sql').is_file():
            return path
    raise FileNotFoundError('migrations/0003_auth.sql was not found')


def migration_file():
    return migration_dir() / '0003_auth.sql'


def migration_files():
    return sorted(path for path in migration_dir().glob('*.sql') if path.is_file())


def sql_statements(script):
    """Split a SQL script on semicolons, keeping dollar-quoted blocks intact."""
    parts = []
    buf = []
    i = 0
    n = len(script)
    dollar = None
    in_single = False
    while i < n:
        ch = script[i]
        if dollar:
            if script.startswith(dollar, i):
                buf.append(dollar)
                i += len(dollar)
                dollar = None
                continue
            buf.append(ch)
            i += 1
            continue
        if in_single:
            buf.append(ch)
            if ch == "'":
                if i + 1 < n and script[i + 1] == "'":
                    buf.append("'")
                    i += 2
                    continue
                in_single = False
            i += 1
            continue
        if ch == "'":
            in_single = True
            buf.append(ch)
            i += 1
            continue
        if ch == '$':
            j = i + 1
            while j < n and (script[j].isalnum() or script[j] == '_'):
                j += 1
            if j < n and script[j] == '$':
                dollar = script[i:j + 1]
                buf.append(dollar)
                i = j + 1
                continue
        if ch == '-' and i + 1 < n and script[i + 1] == '-':
            while i < n and script[i] != '\n':
                i += 1
            continue
        if ch == ';':
            statement = ''.join(buf).strip()
            if statement:
                parts.append(statement)
            buf = []
            i += 1
            continue
        buf.append(ch)
        i += 1
    tail = ''.join(buf).strip()
    if tail:
        parts.append(tail)
    return parts


def apply_migrations(conn):
    for path in migration_files():
        for statement in sql_statements(path.read_text(encoding='utf-8')):
            conn.execute(statement)
