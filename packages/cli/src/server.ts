import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { watch, type FSWatcher } from 'node:fs';
import { join, extname } from 'node:path';
import { readFile, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { WebSocketServer, type WebSocket } from 'ws';
import { z } from 'zod';
import type {
  Session,
  Comment,
  ReviewEndReason,
  ReviewResult,
  ReviewServer,
  ServerMessage,
} from './types.js';
import {
  collectChanges,
  getFileDiff,
  getBaseContent,
  readTextFile,
  OutputTooLargeError,
  DEFAULT_LIMITS,
  type DiffLimits,
} from './git.js';
import { saveSession } from './session.js';
import { buildSuggestion } from './suggestion.js';

const AddCommentSchema = z.object({
  type: z.literal('add_comment'),
  data: z.object({
    filePath: z.string(),
    line: z.number().int(),
    endLine: z.number().int().optional(),
    side: z.enum(['old', 'new']),
    body: z.string(),
    kind: z.enum(['comment', 'suggestion']).optional(),
    replacement: z.string().optional(),
  }),
});

const EditCommentSchema = z.object({
  type: z.literal('edit_comment'),
  data: z.object({ id: z.string(), body: z.string(), replacement: z.string().optional() }),
});

const DeleteCommentSchema = z.object({
  type: z.literal('delete_comment'),
  data: z.object({ id: z.string() }),
});

const SubmitReviewSchema = z.object({
  type: z.literal('submit_review'),
  data: z.object({
    summary: z.string().optional(),
  }).optional(),
});

const RequestFileContentSchema = z.object({
  type: z.literal('request_file_content'),
  data: z.object({ filePath: z.string() }),
});

const RequestFileDiffSchema = z.object({
  type: z.literal('request_file_diff'),
  data: z.object({ filePath: z.string() }),
});

const SetPrMessageSchema = z.object({
  type: z.literal('set_pr_message'),
  data: z.object({ text: z.string() }),
});

const ClientMessageSchema = z.discriminatedUnion('type', [
  AddCommentSchema,
  EditCommentSchema,
  DeleteCommentSchema,
  SubmitReviewSchema,
  RequestFileContentSchema,
  RequestFileDiffSchema,
  SetPrMessageSchema,
]);

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

function readFresh(filePath: string): Promise<Buffer | null> {
  return stat(filePath)
    .then((s) => (s.isFile() ? readFile(filePath) : null))
    .catch(() => null);
}

/**
 * Files under assets/ are fingerprinted, so a given path never changes: read
 * each one once. index.html is read on every request, so that a server that
 * outlives a rebuild (a long-running MCP server) links to assets that exist.
 * Misses are not cached: a rebuild can add assets.
 */
const assetCache = new Map<string, Promise<Buffer | null>>();

function readStatic(filePath: string, url: string): Promise<Buffer | null> {
  if (!url.startsWith('/assets/')) return readFresh(filePath);
  let entry = assetCache.get(filePath);
  if (!entry) {
    entry = readFresh(filePath).then((content) => {
      if (!content) assetCache.delete(filePath);
      return content;
    });
    assetCache.set(filePath, entry);
  }
  return entry;
}

async function serveStatic(
  webDistPath: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const pathname = (req.url ?? '/').split('?')[0];
  const url = pathname === '/' ? '/index.html' : pathname;
  const filePath = join(webDistPath, url);

  // Prevent directory traversal
  if (!filePath.startsWith(webDistPath)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  const content = await readStatic(filePath, url);
  if (content) {
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[extname(filePath)] || 'application/octet-stream',
      // Vite fingerprints everything under assets/: the browser may keep it forever
      'Cache-Control': url.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    });
    res.end(content);
    return;
  }

  // A missing file (an asset, or anything with an extension) is a 404. Serving
  // index.html instead would make the browser reject a missing script with a
  // confusing MIME type error.
  if (url.startsWith('/assets/') || extname(url) !== '') {
    res.writeHead(404, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-cache' });
    res.end('Not found');
    return;
  }

  // SPA fallback: serve index.html for unknown routes (the session URL)
  const indexContent = await readStatic(join(webDistPath, 'index.html'), '/index.html');
  if (indexContent) {
    res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-cache' });
    res.end(indexContent);
  } else {
    res.writeHead(404);
    res.end('Not found');
  }
}

function send(ws: WebSocket, msg: ServerMessage): void {
  ws.send(JSON.stringify(msg));
}

function broadcast(wss: WebSocketServer, msg: ServerMessage): void {
  const data = JSON.stringify(msg);
  for (const client of wss.clients) {
    if (client.readyState === client.OPEN) {
      client.send(data);
    }
  }
}

interface ServerOptions {
  session: Session;
  webDistPath: string;
  port?: number;
  timeout?: number;
  limits?: DiffLimits;
  /** Fingerprint of the change set the session was created from */
  fingerprint?: string;
}

function errorMessage(err: unknown): string {
  if (err instanceof OutputTooLargeError) return `Too large to display (over ${Math.round(err.limit / (1024 * 1024))} MB)`;
  return err instanceof Error ? err.message : String(err);
}

const DEFAULT_TIMEOUT = 30 * 60 * 1000; // 30 minutes
// Grace period after all browser tabs close before auto-submitting the review
const DISCONNECT_GRACE = 5_000;

export async function startReviewServer(options: ServerOptions): Promise<ReviewServer> {
  const { session, webDistPath, port = 0, timeout = DEFAULT_TIMEOUT, limits = DEFAULT_LIMITS } = options;
  let fingerprint = options.fingerprint;

  /** Only files that are part of the review may be read by the browser. */
  function findReviewedFile(filePath: string) {
    return session.files.find((f) => f.path === filePath || f.oldPath === filePath);
  }

  return new Promise<ReviewServer>((resolveServer) => {
    let resolveResult: (result: ReviewResult) => void;
    const resultPromise = new Promise<ReviewResult>((r) => {
      resolveResult = r;
    });

    let submitted = false;
    let disconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    let fileWatcher: FSWatcher | null = null;
    let watchDebounce: ReturnType<typeof setTimeout> | null = null;

    const httpServer = createServer(async (req, res) => {
      await serveStatic(webDistPath, req, res);
    });

    const wss = new WebSocketServer({ server: httpServer });

    let reviewSummary: string | undefined;

    async function doSubmit(reason: ReviewEndReason): Promise<void> {
      if (submitted) return;
      submitted = true;

      // Only an explicit submit can approve: a timeout or a closed tab is not a sign-off
      const pendingComments = session.comments.filter((c) => !c.resolved);
      const status = pendingComments.length > 0 ? 'changes_requested' : reason === 'submitted' ? 'approved' : 'pending';
      session.status = status;
      await saveSession(session);

      broadcast(wss, { type: 'review_complete' });

      const result: ReviewResult = {
        sessionId: session.id,
        status,
        reason,
        comments: session.comments,
        ...(reviewSummary ? { summary: reviewSummary } : {}),
        ...(session.base ? { base: session.base } : {}),
        ...(session.paths ? { paths: session.paths } : {}),
        ...(session.prMessage !== undefined
          ? { prMessage: session.prMessageEdit ?? session.prMessage, prMessageEdited: session.prMessageEdit !== undefined }
          : {}),
      };

      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (disconnectTimer) clearTimeout(disconnectTimer);
      if (watchDebounce) clearTimeout(watchDebounce);
      if (fileWatcher) {
        fileWatcher.close();
        fileWatcher = null;
      }

      for (const client of wss.clients) {
        client.close();
      }
      wss.close();

      httpServer.closeAllConnections();
      httpServer.close(() => resolveResult(result));
    }

    wss.on('connection', (ws: WebSocket) => {
      // Cancel any pending disconnect timer (tab refresh / reconnect)
      if (disconnectTimer) {
        clearTimeout(disconnectTimer);
        disconnectTimer = null;
      }

      send(ws, { type: 'init', data: session });

      ws.on('close', () => {
        if (submitted) return;
        const activeClients = [...wss.clients].filter((c) => c.readyState === c.OPEN);
        if (activeClients.length === 0) {
          disconnectTimer = setTimeout(() => {
            doSubmit('closed').catch((err) => process.stderr.write(`Submit error: ${err}\n`));
          }, DISCONNECT_GRACE);
        }
      });

      ws.on('message', async (raw: Buffer) => {
        if (submitted) return;

        let json: unknown;
        try {
          json = JSON.parse(raw.toString());
        } catch {
          return;
        }

        const parsed = ClientMessageSchema.safeParse(json);
        if (!parsed.success) return;
        const msg = parsed.data;

        switch (msg.type) {
          case 'add_comment': {
            const { filePath, line, endLine, side, kind, replacement } = msg.data;
            const body = msg.data.body.trim();
            let suggestion;
            if (kind === 'suggestion') {
              if (side !== 'new' || replacement === undefined || !findReviewedFile(filePath)) break;
              try {
                const content = await readTextFile(session.repoPath, filePath);
                suggestion = buildSuggestion(filePath, content, line, endLine ?? line, replacement);
              } catch (err) {
                send(ws, { type: 'error', data: { message: `Could not save suggestion: ${errorMessage(err)}` } });
                break;
              }
            } else if (!body) {
              break;
            }
            const comment: Comment = {
              id: randomUUID(),
              ...(suggestion ? { kind: 'suggestion' as const } : {}),
              filePath,
              line,
              ...(endLine && endLine !== line ? { endLine } : {}),
              side,
              body,
              ...(suggestion ? { suggestion } : {}),
              createdAt: new Date().toISOString(),
              resolved: false,
            };
            session.comments.push(comment);
            await saveSession(session);
            broadcast(wss, { type: 'comment_added', data: comment });
            break;
          }

          case 'edit_comment': {
            const { id, replacement } = msg.data;
            const body = msg.data.body.trim();
            const comment = session.comments.find((c) => c.id === id);
            if (!comment || comment.resolved) break;
            if (comment.suggestion && replacement !== undefined) {
              // Keep the original text captured when the suggestion was made
              try {
                const content = await readTextFile(session.repoPath, comment.filePath);
                const fresh = buildSuggestion(comment.filePath, content, comment.line, comment.endLine ?? comment.line, replacement);
                comment.suggestion = fresh.original === comment.suggestion.original
                  ? fresh
                  : { ...comment.suggestion, replacement: fresh.replacement };
              } catch {
                comment.suggestion = { ...comment.suggestion, replacement };
              }
            } else if (!body) {
              break;
            }
            comment.body = body;
            await saveSession(session);
            broadcast(wss, { type: 'comment_edited', data: comment });
            break;
          }

          case 'delete_comment': {
            const { id } = msg.data;
            const comment = session.comments.find((c) => c.id === id);
            if (!comment || comment.resolved) break;
            session.comments = session.comments.filter((c) => c.id !== id);
            await saveSession(session);
            broadcast(wss, { type: 'comment_deleted', data: { id } });
            break;
          }

          case 'submit_review': {
            if (msg.data?.summary) {
              reviewSummary = msg.data.summary;
            }
            await doSubmit('submitted');
            break;
          }

          case 'request_file_content': {
            const { filePath } = msg.data;
            const file = findReviewedFile(filePath);
            if (!file) break;

            // Old version from the base (absent for new files), new version from the working tree (absent if deleted)
            const oldContent = await getBaseContent(session.repoPath, file.oldPath ?? file.path, session.baseCommit);
            let newContent: string | null = null;
            try {
              newContent = await readTextFile(session.repoPath, file.path);
            } catch {
              // deleted, or too large
            }

            send(ws, { type: 'file_content', data: { filePath, oldContent, newContent } });
            break;
          }

          case 'set_pr_message': {
            if (session.prMessage === undefined) break;
            const { text } = msg.data;
            if (text === session.prMessage) delete session.prMessageEdit;
            else session.prMessageEdit = text;
            await saveSession(session);
            broadcast(wss, { type: 'pr_message_updated', data: { prMessageEdit: session.prMessageEdit ?? null } });
            break;
          }

          case 'request_file_diff': {
            const { filePath } = msg.data;
            const file = findReviewedFile(filePath);
            if (!file) break;
            try {
              const diff = await getFileDiff(session.repoPath, file, session.baseCommit);
              send(ws, { type: 'file_diff', data: { filePath: file.path, diff } });
            } catch (err) {
              send(ws, { type: 'error', data: { message: `Could not load diff for ${filePath}: ${errorMessage(err)}` } });
            }
            break;
          }
        }
      });
    });

    httpServer.listen(port, '127.0.0.1', () => {
      const addr = httpServer.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : port;

      // Start the overall timeout
      timeoutTimer = setTimeout(() => {
        doSubmit('timeout').catch((err) => process.stderr.write(`Submit error: ${err}\n`));
      }, timeout);

      // Watch for file changes and update diff live
      try {
        fileWatcher = watch(session.repoPath, { recursive: true }, (_event, filename) => {
          if (submitted) return;
          if (typeof filename === 'string' && (filename === '.git' || filename.startsWith('.git/') || filename.includes('/node_modules/') || filename.startsWith('node_modules/'))) return;
          if (watchDebounce) clearTimeout(watchDebounce);
          watchDebounce = setTimeout(async () => {
            try {
              const changes = await collectChanges(session.repoPath, limits, session.baseCommit, session.paths);
              if (changes.fingerprint === fingerprint) return;
              fingerprint = changes.fingerprint;
              session.diff = changes.diff;
              session.files = changes.files;
              session.skipped = changes.skipped;
              broadcast(wss, {
                type: 'diff_updated',
                data: { diff: changes.diff, files: changes.files, skipped: changes.skipped },
              });
            } catch {
              // getDiff may fail transiently (e.g. mid-write); ignore and retry on next event
            }
          }, 500);
        });
      } catch {
        // fs.watch may not be available; proceed without live updates
      }

      resolveServer({
        port: actualPort,
        url: `http://127.0.0.1:${actualPort}/${session.id}`,
        result: resultPromise,
      });
    });
  });
}
