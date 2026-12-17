"""PostgreSQL connection for the core app and local MCP process."""
import os
import psycopg
from psycopg.rows import dict_row


def db(read_only=False, statement_timeout=0, lock_timeout=0):
    options = []
    if read_only:
        options.append('-c default_transaction_read_only=on')
    if statement_timeout:
        options.append(f'-c statement_timeout={int(statement_timeout)}')
    if lock_timeout:
        options.append(f'-c lock_timeout={int(lock_timeout)}')
    kwargs = {}
    if options:
        kwargs['options'] = ' '.join(options)
    return psycopg.connect(
        host=os.environ.get('NEXUS_DB_HOST', 'db'),
        port=os.environ.get('NEXUS_DB_PORT', '5432'),
        dbname=os.environ.get('NEXUS_DB_NAME', 'nexus'),
        user=os.environ.get('NEXUS_DB_USER', 'nexus'),
        password=os.environ['DB_PASSWORD'],
        row_factory=dict_row,
        connect_timeout=5,
        **kwargs,
    )
