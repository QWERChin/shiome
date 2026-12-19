import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import type { ApiErrorResponse } from '@shiome/shared';
import {
  DomainConflictError,
  DomainNotFoundError,
  DomainValidationError,
} from '../db/index.js';
import { InstanceLockError } from '../lock.js';
import { registerApiRoutes, type ApiRouteDeps } from './routes.js';
import {
  AuthPrivateNetworkOnlyError,
  isAuthRouteUrl,
  redactSensitiveText,
  redactSensitiveValue,
} from './security.js';

export interface CreateFastifyServerOptions {
  deps: ApiRouteDeps;
  webDistDir?: string;
  logger?: boolean;
}

function resolveWebDistDir(explicitDir?: string): string | null {
  const candidates: string[] = [];
  if (explicitDir) {
    candidates.push(path.resolve(explicitDir));
  }
  if (process.env.SHIOME_WEB_DIST) {
    candidates.push(path.resolve(process.env.SHIOME_WEB_DIST));
  }

  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  candidates.push(path.resolve(currentDir, '../../../web/dist'));
  candidates.push(path.resolve(currentDir, '../../web/dist'));

  for (const dir of candidates) {
    try {
      if (
        fs.existsSync(dir) &&
        fs.statSync(dir).isDirectory() &&
        fs.existsSync(path.join(dir, 'index.html'))
      ) {
        return dir;
      }
    } catch {
      // Ignore inaccessible candidate paths
    }
  }
  return null;
}

function hasStatusCode(err: unknown): err is {
  statusCode: number;
  code?: string;
  message: string;
  details?: Record<string, unknown>;
} {
  return (
    typeof err === 'object' &&
    err !== null &&
    'statusCode' in err &&
    typeof (err as { statusCode: unknown }).statusCode === 'number'
  );
}

export async function createFastifyServer(
  options: CreateFastifyServerOptions,
): Promise<FastifyInstance> {
  const app = Fastify({
    logger: options.logger
      ? {
          redact: {
            paths: [
              'req.headers.cookie',
              'req.headers.authorization',
              'req.headers["proxy-authorization"]',
              'req.headers["x-api-key"]',
              'res.headers["set-cookie"]',
              '*.password',
              '*.cookie',
              '*.cookies',
              '*.token',
              '*.api_hash',
              '*.session',
              '*.session_string',
              '*.secret',
              '*.input',
            ],
            censor: '[REDACTED]',
          },
        }
      : false,
  });

  app.addContentTypeParser(
    'application/json',
    { parseAs: 'string' },
    (req, body, done) => {
      const text = typeof body === 'string' ? body.trim() : '';
      if (text.length === 0) {
        done(null, undefined);
        return;
      }
      try {
        done(null, JSON.parse(text));
      } catch (err) {
        const message = isAuthRouteUrl(req.url)
          ? 'JSON 解析失败'
          : err instanceof Error
            ? `JSON 解析失败：${redactSensitiveText(err.message)}`
            : 'JSON 解析失败';
        const parseErr = Object.assign(new Error(message), {
          statusCode: 400,
          code: 'INVALID_JSON',
        });
        done(parseErr);
      }
    },
  );

  app.setErrorHandler((err: FastifyError | Error, _req, reply) => {
    if (err instanceof AuthPrivateNetworkOnlyError) {
      const payload: ApiErrorResponse = {
        error: {
          code: err.code,
          message: err.message,
          details: err.details,
        },
      };
      return reply.code(403).send(payload);
    }

    if (err instanceof DomainValidationError) {
      const payload: ApiErrorResponse = {
        error: {
          code: err.code,
          message: redactSensitiveText(err.message),
          ...(err.details
            ? {
                details: redactSensitiveValue(err.details) as Record<
                  string,
                  unknown
                >,
              }
            : {}),
        },
      };
      return reply.code(400).send(payload);
    }

    if (err instanceof DomainNotFoundError) {
      const payload: ApiErrorResponse = {
        error: {
          code: err.code,
          message: redactSensitiveText(err.message),
          ...(err.details
            ? {
                details: redactSensitiveValue(err.details) as Record<
                  string,
                  unknown
                >,
              }
            : {}),
        },
      };
      return reply.code(404).send(payload);
    }

    if (err instanceof DomainConflictError) {
      const payload: ApiErrorResponse = {
        error: {
          code: err.code,
          message: redactSensitiveText(err.message),
          ...(err.details
            ? {
                details: redactSensitiveValue(err.details) as Record<
                  string,
                  unknown
                >,
              }
            : {}),
        },
      };
      return reply.code(409).send(payload);
    }

    if (err instanceof InstanceLockError) {
      const payload: ApiErrorResponse = {
        error: {
          code: err.code,
          message: redactSensitiveText(err.message),
        },
      };
      return reply.code(409).send(payload);
    }

    if (hasStatusCode(err) && err.statusCode >= 400 && err.statusCode < 500) {
      const payload: ApiErrorResponse = {
        error: {
          code: err.code ?? (err.statusCode === 404 ? 'NOT_FOUND' : 'BAD_REQUEST'),
          message: redactSensitiveText(err.message),
          ...(err.details
            ? {
                details: redactSensitiveValue(err.details) as Record<
                  string,
                  unknown
                >,
              }
            : {}),
        },
      };
      return reply.code(err.statusCode).send(payload);
    }

    const payload: ApiErrorResponse = {
      error: {
        code: 'INTERNAL_ERROR',
        message:
          err instanceof Error
            ? redactSensitiveText(err.message)
            : '服务器内部错误',
      },
    };
    return reply.code(500).send(payload);
  });

  registerApiRoutes(app, options.deps);

  const webDistDir = resolveWebDistDir(options.webDistDir);
  if (webDistDir) {
    await app.register(fastifyStatic, {
      root: webDistDir,
      prefix: '/',
      wildcard: false,
      index: 'index.html',
    });
  }

  app.setNotFoundHandler((req, reply) => {
    const pathname = req.url.split('?')[0] ?? req.url;
    if (pathname === '/api' || pathname.startsWith('/api/')) {
      const payload: ApiErrorResponse = {
        error: {
          code: 'NOT_FOUND',
          message: `接口不存在：${req.method} ${pathname}`,
        },
      };
      return reply.code(404).send(payload);
    }

    if (webDistDir && req.method === 'GET') {
      return reply.sendFile('index.html');
    }

    const payload: ApiErrorResponse = {
      error: {
        code: 'NOT_FOUND',
        message: '资源不存在',
      },
    };
    return reply.code(404).send(payload);
  });

  return app;
}
