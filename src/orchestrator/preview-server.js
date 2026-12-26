/**
 * Separate-origin read-only HTTP listener for project workspace previews.
 *
 * Serves ONLY GET/HEAD /preview/:projectId/* (or /preview/:projectId/t/:token/*
 * when auth is enabled) via tryHandleSeparateOriginPreview with zero operator
 * API routes, zero session/cookie auth, and no Set-Cookie. Every other path
 * (including /api/*) returns 404.
 *
 * A07/A08/A09: validates short-lived project-scoped HMAC tokens when auth is
 * enabled and restricts frame-ancestors to configured control-plane origins.
 * A09: binds strictly using resolveListenArgs(previewPort, bindHost); 0 disables.
 * A12: close() resolves cleanly after shutting down the listener.
 */

import { createServer } from 'node:http';
import { formatListenHost, resolveListenArgs } from '../bind-host.js';
import { createLogger } from '../logger.js';
import { PREVIEW_CODES, tryHandleSeparateOriginPreview } from './project-preview-static.js';

function json(res, data, status = 200) {
  if (res.headersSent || res.writableEnded) return;
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(JSON.stringify(data));
}

export function createPreviewServer({
  stateManager,
  config = {},
  log = createLogger('preview-server'),
  auth = null,
  frameAncestors = null,
  requireToken = null,
  getSecret = null,
  verifyToken = null,
} = {}) {
  const configuredPort = config?.server?.previewPort ?? 0;
  const bindHost = config?.server?.bindHost ?? null;
  const enabled = Number.isInteger(configuredPort) && configuredPort > 0;

  let server = null;
  let boundPort = null;
  let boundOrigin = null;
  let startPromise = null;

  function resolveFrameAncestors(req) {
    if (typeof frameAncestors === 'function') return frameAncestors(req);
    if (Array.isArray(frameAncestors) || typeof frameAncestors === 'string') return frameAncestors;
    if (Array.isArray(config?.server?.previewFrameAncestors)) return config.server.previewFrameAncestors;
    return config?.server?.publicOrigin ? [config.server.publicOrigin] : [];
  }

  function resolveRequireToken() {
    if (typeof requireToken === 'boolean') return requireToken;
    if (typeof requireToken === 'function') return Boolean(requireToken());
    if (typeof auth?.isEnabled === 'function') return Boolean(auth.isEnabled());
    return false;
  }

  function resolveSecret() {
    if (typeof getSecret === 'function') return getSecret();
    if (typeof auth?.getToken === 'function') return auth.getToken();
    return null;
  }

  function buildServer() {
    const instance = createServer((req, res) => {
      try {
        const handled = tryHandleSeparateOriginPreview(req, res, {
          stateManager,
          json,
          frameAncestors: resolveFrameAncestors(req),
          requireToken: resolveRequireToken(),
          getSecret: resolveSecret,
          verifyToken,
        });
        if (!handled && !res.headersSent && !res.writableEnded) {
          json(res, { error: 'Not found', code: PREVIEW_CODES.PREVIEW_NOT_FOUND }, 404);
        }
      } catch (err) {
        log?.warn?.('preview server request error', { error: err?.message || String(err) });
        if (!res.headersSent && !res.writableEnded) {
          json(res, { error: 'Internal server error', code: PREVIEW_CODES.PREVIEW_FAILED }, 500);
        } else if (!res.writableEnded) {
          res.destroy();
        }
      }
    });
    instance.keepAliveTimeout = config?.server?.keepAliveTimeoutMs || 65000;
    instance.headersTimeout = config?.server?.headersTimeoutMs || 66000;
    instance.requestTimeout = config?.server?.requestTimeoutMs || 30000;
    instance.timeout = config?.server?.socketTimeoutMs || 120000;
    return instance;
  }

  function start() {
    if (!enabled) {
      return Promise.resolve({ port: null, origin: null });
    }
    if (startPromise) return startPromise;

    const listenArgs = resolveListenArgs(configuredPort, bindHost);
    const instance = buildServer();
    server = instance;

    startPromise = new Promise((resolve, reject) => {
      const onStartupError = (err) => {
        if (server === instance) {
          server = null;
          boundPort = null;
          boundOrigin = null;
          startPromise = null;
        }
        reject(err);
      };
      instance.once('error', onStartupError);
      instance.listen(...listenArgs, () => {
        instance.removeListener('error', onStartupError);
        instance.on('error', (err) => {
          log?.warn?.('preview server error', { error: err?.message || String(err) });
        });
        const addr = instance.address();
        boundPort = typeof addr === 'object' && addr ? addr.port : configuredPort;
        boundOrigin = `http://${formatListenHost(bindHost)}:${boundPort}`;
        log?.info?.('preview server started', { url: boundOrigin, port: boundPort });
        resolve({ port: boundPort, origin: boundOrigin });
      });
    });

    return startPromise;
  }

  function close() {
    const active = server;
    if (!active) {
      boundPort = null;
      boundOrigin = null;
      startPromise = null;
      return Promise.resolve();
    }
    server = null;
    boundPort = null;
    boundOrigin = null;
    startPromise = null;

    if (!active.listening) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      active.close((err) => {
        if (err && err.code !== 'ERR_SERVER_NOT_RUNNING') {
          reject(err);
          return;
        }
        resolve();
      });
      active.closeAllConnections?.();
    });
  }

  return {
    start,
    close,
    get port() {
      return boundPort;
    },
    get origin() {
      return boundOrigin;
    },
  };
}
