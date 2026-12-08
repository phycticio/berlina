#!/usr/bin/env node
// Copies Berlina's Docker volumes for a backup or an update, while everything keeps running. Run by bin/berlina
// inside Berlina's own image, with each volume mounted at /src/<volume> and the output folder at /out:
//   docker run --rm --user 0 -v berlina_app_data:/src/app_data … -v DIR:/out --entrypoint node IMAGE /work/scripts/snapshot.mjs
// Every SQLite database (found by its header, whatever its name) is copied with SQLite's own backup API, so the
// copy is consistent even while the app or Authelia write to it; its -wal, -shm and -journal files are left out
// (the backup has their content). Every other file is copied as it is, with its owner and mode.
import { backup, DatabaseSync } from 'node:sqlite';
import { chownSync, closeSync, copyFileSync, lstatSync, mkdirSync, openSync, readdirSync, readlinkSync, readSync, symlinkSync, utimesSync } from 'node:fs';
import { join } from 'node:path';

const SRC = '/src';
const OUT = '/out';
const HEADER = Buffer.from('SQLite format 3\0');

function isSqlite(file) {
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(16);
    return readSync(fd, buf, 0, 16, 0) === 16 && buf.equals(HEADER);
  } finally {
    closeSync(fd);
  }
}

let files = 0;
let databases = 0;

async function copy(from, to) {
  const st = lstatSync(from);
  if (st.isDirectory()) {
    mkdirSync(to, { recursive: true, mode: st.mode & 0o7777 });
    for (const name of readdirSync(from)) {
      if (/-(wal|shm|journal)$/.test(name)) continue;
      await copy(join(from, name), join(to, name));
    }
  } else if (st.isSymbolicLink()) {
    symlinkSync(readlinkSync(from), to);
  } else if (st.isFile()) {
    if (st.size >= 16 && isSqlite(from)) {
      const db = new DatabaseSync(from);
      try {
        await backup(db, to);
      } finally {
        db.close();
      }
      databases++;
    } else {
      copyFileSync(from, to);
    }
    files++;
  } else {
    return; // sockets, fifos: nothing to keep
  }
  chownSync(to, st.uid, st.gid);
  if (!st.isSymbolicLink()) utimesSync(to, st.atime, st.mtime);
}

for (const volume of readdirSync(SRC)) await copy(join(SRC, volume), join(OUT, volume));
console.log(`[snapshot] ${files} files, ${databases} SQLite databases`);
