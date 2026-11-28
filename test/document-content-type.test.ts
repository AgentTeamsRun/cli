import { afterEach, describe, expect, it, jest } from '@jest/globals';
import axios from 'axios';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { executeDocumentCommand, extensionForContentType, inferContentTypeFromFile } from '../src/commands/document.js';
import { createProgram } from '../src/program/index.js';

const apiUrl = 'http://localhost:3001';
const projectId = 'project-1';
const headers = { 'X-API-Key': 'key_test', 'Content-Type': 'application/json' };
const documentsUrl = `${apiUrl}/api/projects/${projectId}/documents`;

const okEnvelope = { data: { id: 'doc-12345678', title: 'Sample', webUrl: 'https://agentteams.run/doc' } };

describe('document contentType support in CLI', () => {
  const tempRoots: string[] = [];
  const originalCwd = process.cwd();

  afterEach(() => {
    process.chdir(originalCwd);
    jest.restoreAllMocks();
    while (tempRoots.length > 0) {
      rmSync(tempRoots.pop() as string, { recursive: true, force: true });
    }
  });

  function createTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'agentteams-doc-ct-'));
    tempRoots.push(dir);
    return dir;
  }

  describe('helpers', () => {
    it('infers contentType from artifact file extensions', () => {
      expect(inferContentTypeFromFile('dashboard.html')).toBe('HTML');
      expect(inferContentTypeFromFile('PAGE.HTM')).toBe('HTML');
      expect(inferContentTypeFromFile('diagram.svg')).toBe('SVG');
      expect(inferContentTypeFromFile('flow.mmd')).toBe('MERMAID');
      expect(inferContentTypeFromFile('arch.mermaid')).toBe('MERMAID');
      expect(inferContentTypeFromFile('notes.md')).toBeUndefined();
      expect(inferContentTypeFromFile('plain.txt')).toBeUndefined();
    });

    it('maps contentType to download file extension', () => {
      expect(extensionForContentType('HTML')).toBe('.html');
      expect(extensionForContentType('SVG')).toBe('.svg');
      expect(extensionForContentType('MERMAID')).toBe('.mmd');
      expect(extensionForContentType('MARKDOWN')).toBe('.md');
      expect(extensionForContentType(undefined)).toBe('.md');
    });
  });

  describe('create', () => {
    it.each([
      ['dashboard.html', '<h1>Hi</h1>', 'HTML', 'dashboard'],
      ['icon.svg', '<svg></svg>', 'SVG', 'icon'],
      ['sequence-flow.mmd', 'graph TD; A-->B;', 'MERMAID', 'sequence flow'],
      ['system.mermaid', 'flowchart LR; A-->B;', 'MERMAID', 'system'],
    ])(
      'infers contentType and title from %s when --content-type is omitted',
      async (filename, body, expectedType, expectedTitle) => {
        const postSpy = jest.spyOn(axios, 'post').mockResolvedValue({ data: okEnvelope } as never);
        const dir = createTempDir();
        const file = join(dir, filename);
        writeFileSync(file, body, 'utf-8');

        await executeDocumentCommand(apiUrl, projectId, headers, 'create', { file });

        expect(postSpy).toHaveBeenCalledWith(
          documentsUrl,
          { title: expectedTitle, body, contentType: expectedType },
          { headers },
        );
      },
    );

    it('prefers explicit --content-type over file extension inference', async () => {
      const postSpy = jest.spyOn(axios, 'post').mockResolvedValue({ data: okEnvelope } as never);
      const dir = createTempDir();
      const file = join(dir, 'notes.txt');
      writeFileSync(file, '<svg></svg>', 'utf-8');

      await executeDocumentCommand(apiUrl, projectId, headers, 'create', {
        title: 'Custom SVG',
        file,
        contentType: 'svg',
      });

      expect(postSpy).toHaveBeenCalledWith(
        documentsUrl,
        { title: 'Custom SVG', body: '<svg></svg>', contentType: 'SVG' },
        { headers },
      );
    });

    it('allows explicit --content-type MARKDOWN on an .html file', async () => {
      const postSpy = jest.spyOn(axios, 'post').mockResolvedValue({ data: okEnvelope } as never);
      const dir = createTempDir();
      const file = join(dir, 'sample.html');
      writeFileSync(file, '<h1>Raw</h1>', 'utf-8');

      await executeDocumentCommand(apiUrl, projectId, headers, 'create', {
        title: 'Markdown Doc',
        file,
        contentType: 'MARKDOWN',
      });

      expect(postSpy).toHaveBeenCalledWith(
        documentsUrl,
        { title: 'Markdown Doc', body: '<h1>Raw</h1>', contentType: 'MARKDOWN' },
        { headers },
      );
    });

    it('rejects invalid --content-type values on create', async () => {
      const dir = createTempDir();
      const file = join(dir, 'notes.md');
      writeFileSync(file, 'hello', 'utf-8');

      await expect(
        executeDocumentCommand(apiUrl, projectId, headers, 'create', { file, contentType: 'PDF' }),
      ).rejects.toThrow('--content-type must be one of: MARKDOWN, HTML, SVG, MERMAID');
    });
  });

  describe('update', () => {
    it('allows updating contentType alone', async () => {
      const putSpy = jest.spyOn(axios, 'put').mockResolvedValue({ data: okEnvelope } as never);

      await executeDocumentCommand(apiUrl, projectId, headers, 'update', {
        id: 'doc-1',
        contentType: 'html',
      });

      expect(putSpy).toHaveBeenCalledWith(`${documentsUrl}/doc-1`, { contentType: 'HTML' }, { headers });
    });

    it('infers contentType from --file on update unless --content-type is explicit', async () => {
      const putSpy = jest.spyOn(axios, 'put').mockResolvedValue({ data: okEnvelope } as never);
      const dir = createTempDir();
      const mmdFile = join(dir, 'arch.mmd');
      writeFileSync(mmdFile, 'graph TD; A-->B;', 'utf-8');

      await executeDocumentCommand(apiUrl, projectId, headers, 'update', { id: 'doc-1', file: mmdFile });
      expect(putSpy).toHaveBeenLastCalledWith(
        `${documentsUrl}/doc-1`,
        { body: 'graph TD; A-->B;', contentType: 'MERMAID' },
        { headers },
      );

      await executeDocumentCommand(apiUrl, projectId, headers, 'update', {
        id: 'doc-1',
        file: mmdFile,
        contentType: 'MARKDOWN',
      });
      expect(putSpy).toHaveBeenLastCalledWith(
        `${documentsUrl}/doc-1`,
        { body: 'graph TD; A-->B;', contentType: 'MARKDOWN' },
        { headers },
      );
    });

    it('omits contentType when updating with an .md file and no explicit option', async () => {
      const putSpy = jest.spyOn(axios, 'put').mockResolvedValue({ data: okEnvelope } as never);
      const dir = createTempDir();
      const mdFile = join(dir, 'doc.md');
      writeFileSync(mdFile, '# Updated', 'utf-8');

      await executeDocumentCommand(apiUrl, projectId, headers, 'update', { id: 'doc-1', file: mdFile });

      expect(putSpy).toHaveBeenCalledWith(`${documentsUrl}/doc-1`, { body: '# Updated' }, { headers });
    });
  });

  describe('list', () => {
    it('forwards normalized contentType filter to listDocuments', async () => {
      const getSpy = jest.spyOn(axios, 'get').mockResolvedValue({
        data: { data: [{ id: 'doc-1', title: 'Dash', contentType: 'HTML' }] },
      } as never);

      await executeDocumentCommand(apiUrl, projectId, headers, 'list', { contentType: 'html' });

      expect(getSpy).toHaveBeenCalledWith(documentsUrl, {
        headers,
        params: { contentType: 'HTML' },
      });
    });

    it('rejects invalid --content-type on list', async () => {
      await expect(executeDocumentCommand(apiUrl, projectId, headers, 'list', { contentType: 'DOCX' })).rejects.toThrow(
        '--content-type must be one of: MARKDOWN, HTML, SVG, MERMAID',
      );
    });
  });

  describe('download', () => {
    it.each([
      ['HTML', '.html', '<h1>Dashboard</h1>'],
      ['SVG', '.svg', '<svg><circle /></svg>'],
      ['MERMAID', '.mmd', 'graph TD; A-->B;'],
      ['MARKDOWN', '.md', '# Hello'],
    ])('saves %s document with %s extension', async (contentType, ext, body) => {
      const projectRoot = createTempDir();
      mkdirSync(join(projectRoot, '.agentteams'), { recursive: true });
      writeFileSync(
        join(projectRoot, '.agentteams', 'config.json'),
        JSON.stringify({ projectId, teamId: 'team-1' }),
        'utf-8',
      );
      process.chdir(projectRoot);

      jest.spyOn(axios, 'get').mockImplementation((async (url: string) => {
        if (url.endsWith('/download')) return { data: body };
        return {
          data: {
            data: {
              id: '01234567-abcd-ef00-0000-000000000000',
              title: 'Architecture View',
              contentType,
              webUrl: 'https://agentteams.run/doc',
            },
          },
        };
      }) as never);

      const output = await executeDocumentCommand(apiUrl, projectId, headers, 'download', {
        id: '01234567-abcd-ef00-0000-000000000000',
      });

      const expectedPath = join(projectRoot, '.agentteams', 'cli', 'documents', `01234567-architecture-view${ext}`);
      expect(existsSync(expectedPath)).toBe(true);
      expect(readFileSync(expectedPath, 'utf-8')).toBe(body);
      expect(output).toContain(expectedPath);
      expect(output).toContain(`contentType: ${contentType}`);
    });
  });

  describe('program options', () => {
    it.each(['create', 'update', 'list'])('exposes --content-type on document %s', (action) => {
      const program = createProgram('0.0.0');
      const docCmd = program.commands.find((c) => c.name() === 'document');
      const leaf = docCmd?.commands.find((c) => c.name() === action);
      expect(leaf?.helpInformation()).toContain('--content-type');
    });
  });
});
