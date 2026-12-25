/** 单向收敛：规格见 docs/pool-v2.md 的「单向收敛流程」。 */
import { describe, expect, it } from 'vitest';
import { backupMatcher, preserveAncestorMatcher, preserveMatcher, type BackupPolicy } from '../src/cleanup-policy';
import { presentPreserved, PreservedCollision } from '../src/cleanup';
import { SvnStatusXmlStream } from '../shared/svn-status';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const policy: BackupPolicy = {
  directories: ['AppCore/Source', 'Project/Assets/Editor'],
  patterns: ['*.lua', '*.cs'],
  preserveDirectories: ['LocalNotes', 'SchemaRepo'],
};

describe('backup matching', () => {
  it('backs up only the intersection of directory and filename pattern', () => {
    const m = backupMatcher(policy);
    expect(m.matches('AppCore/Source/nested/A.LUA')).toBe(true);
    expect(m.matches('Project/Assets/Editor/x.cs')).toBe(true);
    expect(m.matches('AppCore/Source/data.json')).toBe(false);
    expect(m.matches('AppCore2/x.cs')).toBe(false);
    expect(m.matches('LocalNotes/x.cs')).toBe(false);
    expect(m.mayContain('AppCore/Source/nested')).toBe(true);
    expect(preserveMatcher(policy)('LocalNotes/a.cs')).toBe(true);
    expect(preserveMatcher(policy)('AppCore/SchemaRepo/a.cs')).toBe(false);
  });

  it('preserved collision is an explicit failure', () => {
    expect(new PreservedCollision('x')).toBeInstanceOf(Error);
  });

  it('supports nested preserveDirectories such as Project/Library and protects ancestors', () => {
    const nestedPolicy: BackupPolicy = {
      directories: [],
      patterns: [],
      preserveDirectories: ['LocalNotes', 'SchemaRepo', 'Project/Library'],
    };
    const isPreserved = preserveMatcher(nestedPolicy);
    const isAncestor = preserveAncestorMatcher(nestedPolicy);

    expect(isPreserved('Project/Library')).toBe(true);
    expect(isPreserved('Project/Library/ArtifactDB')).toBe(true);
    expect(isPreserved('project\\library\\Artifacts\\a')).toBe(true);
    expect(isPreserved('Project/LibraryBackup')).toBe(false);
    expect(isPreserved('Project/Assets')).toBe(false);
    expect(isAncestor('Project')).toBe(true);
    expect(isAncestor('Project/Library')).toBe(false);
    expect(isAncestor('LocalNotes')).toBe(false);

    const tmp = mkdtempSync(path.join(os.tmpdir(), 'fi-preserve-nested-'));
    try {
      mkdirSync(path.join(tmp, 'LocalNotes'), { recursive: true });
      mkdirSync(path.join(tmp, 'Project', 'Library'), { recursive: true });
      expect(presentPreserved(tmp, nestedPolicy)).toEqual(['LocalNotes', 'Project/Library']);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('SvnStatusXmlStream', () => {
  it('parses multi-line entries and split tags across chunks without buffering full XML', () => {
    const stream = new SvnStatusXmlStream();
    const xmlChunks = [
      '<?xml version="1.0"?>\n<status>\n<target path="D:\\demo">\n<ent',
      'ry path="D:\\demo\\src\\a.cpp">\n<wc-status item="modified" props="none" wc-locked="true">\n</wc-status>\n</en',
      'try>\n<entry path="D:\\demo\\tmp\\b.txt"><wc-status item="unversioned" props="none"/></entry><entry path="D:\\demo\\c.txt">\n',
      '<wc-status item="missing" props="none"/>\n</entry>\n</target>\n</status>\n',
    ];
    for (const chunk of xmlChunks) stream.push(chunk);
    const items = stream.finish();
    expect(items).toHaveLength(3);
    expect(items[0]).toMatchObject({ path: 'D:/demo/src/a.cpp', item: 'modified', wcLocked: true });
    expect(items[1]).toMatchObject({ path: 'D:/demo/tmp/b.txt', item: 'unversioned' });
    expect(items[2]).toMatchObject({ path: 'D:/demo/c.txt', item: 'missing' });
  });
});
