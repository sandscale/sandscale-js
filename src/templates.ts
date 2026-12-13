// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

/**
 * The built-in sandbox templates every Sandscale organization can start (https://sandscale.dev/docs/concepts/sandboxes),
 * for `sandboxes.create({ template })`. `base` is the default: Python 3 with pip, Node.js with
 * npm, git, curl, a C compiler, jq and unzip. `python` and `node` are that same image; `go` adds
 * the Go toolchain; `goPostgres` is `go` plus PostgreSQL 17 running on 127.0.0.1:5432 at boot
 * (`TEST_DATABASE_URL` set; a test database, not durable); `docker` is `base` plus Docker Engine and
 * Compose, the daemon running in the box from boot; `minimal` is bare Alpine (a shell and busybox).
 */
export const BUILTIN_TEMPLATES = {
  base: 'builtin:base',
  python: 'builtin:python',
  node: 'builtin:node',
  go: 'builtin:go',
  goPostgres: 'builtin:go-postgres',
  docker: 'builtin:docker',
  java: 'builtin:java',
  rust: 'builtin:rust',
  ruby: 'builtin:ruby',
  php: 'builtin:php',
  dotnet: 'builtin:dotnet',
  datascience: 'builtin:datascience',
  postgres: 'builtin:postgres',
  redis: 'builtin:redis',
  mysql: 'builtin:mysql',
  minimal: 'builtin:minimal',
} as const;

export type BuiltinTemplate = (typeof BUILTIN_TEMPLATES)[keyof typeof BUILTIN_TEMPLATES];
