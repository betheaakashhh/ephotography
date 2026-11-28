// Library folder layout (all relative paths in the DB are relative to `root`).
//
//   <root>/originals/ab/<sha256>.jpg     content-addressed originals (deduplicated)
//   <root>/photos/<photoId>/             work.jpg, cutout.png, mask.png, thumb.jpg, final.jpg
//   <root>/sheets/<sheetId>/             sheet.jpg (or sheet_pN.jpg), sheet.pdf
//   <root>/exports/                      user exports
//   <root>/tmp/                          scratch (print HTML, imports)
import fs from 'node:fs';
import path from 'node:path';

export class LibraryPaths {
  constructor(root) {
    this.setRoot(root);
  }

  setRoot(root) {
    this.root = path.resolve(root);
    for (const d of ['originals', 'photos', 'sheets', 'exports', 'tmp']) fs.mkdirSync(path.join(this.root, d), { recursive: true });
  }

  abs(rel) {
    if (!rel) return null;
    return path.isAbsolute(rel) ? rel : path.join(this.root, rel);
  }

  rel(abs) {
    return path.relative(this.root, abs).split(path.sep).join('/');
  }

  original(hash, ext) {
    return path.join(this.root, 'originals', hash.slice(0, 2), `${hash}${ext}`);
  }

  photoDir(id) {
    return path.join(this.root, 'photos', id);
  }

  photoFile(id, name) {
    return path.join(this.root, 'photos', id, name);
  }

  sheetDir(id) {
    return path.join(this.root, 'sheets', id);
  }

  tmp(name) {
    return path.join(this.root, 'tmp', name);
  }

  // Guard for the ephoto:// protocol: only files inside the library (or models) are served
  isInside(p) {
    const rel = path.relative(this.root, path.resolve(p));
    return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
  }
}
