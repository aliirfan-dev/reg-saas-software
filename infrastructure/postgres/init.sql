-- Local-only bootstrap. Production uses separately managed least-privilege roles.
CREATE ROLE rag_migrator LOGIN PASSWORD 'change-me';
GRANT ALL PRIVILEGES ON DATABASE rag_platform TO rag_migrator;
CREATE ROLE rag_runtime LOGIN PASSWORD 'change-me' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
GRANT CONNECT ON DATABASE rag_platform TO rag_runtime;
